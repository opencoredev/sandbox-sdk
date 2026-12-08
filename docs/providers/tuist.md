# Tuist provider

Import `tuist` from `@opencoredev/sandbox-sdk/tuist`. The adapter calls Tuist's sandbox REST API
(`/api/accounts/{account}/sandboxes`) with `fetch`; there is no peer package. Set `TUIST_TOKEN` to an
account token with the `account:sandboxes:write` scope (`tuist account tokens create <account> --scopes
account:sandboxes:write`) and `TUIST_ACCOUNT` to the account's handle, or pass `token` and `account`.
`baseUrl` falls back to `TUIST_URL`, then `https://tuist.dev`.

`tuist({ platform })` picks the platform for every sandbox the provider creates: `linux` (default, a
Firecracker VM on Ubuntu 24.04 with Node.js 22) or `darwin`, an Apple Silicon macOS VM with Xcode, the
only macOS sandboxes among the SDK's providers. `xcodeVersion` (such as `"26.1.1"`) and `osVersion`
(`"macos-26"`) pick the macOS image; `template` Tuist's template
(`createSandbox({ from })` fails `unsupported`, since Tuist has no snapshots).
`box.native` is a `NativeApi` on the plane `sandboxes`, with `{sandbox_id}` bound; `provider.api` is the
same plane for account-level calls such as `GET /settings`.

## Create

`POST /` with `platform`, the `size` as Tuist's shape and `timeoutMs` as `lifetime_seconds`.

- Sizes: Linux `small`, `medium`, `large` are 2/4, 4/8 and 8/16 vCPU/GiB; macOS ones are 8 vCPUs with 8,
  16 and 24 GiB. An exact `{ cpu, memoryMb }` must be one of those shapes; `diskGb` becomes
  `workspace_gb` (1 to 100). Anything else fails `unsupported` before a request.
- `timeoutMs` (or the factory's) is the lifetime, 5 minutes to 24 hours, counted again from each resume.
  When it ends Tuist cancels running commands and pauses, then archives the sandbox, keeping its files;
  it does not delete it. Default: Tuist's two hours.
- `idleTimeoutMs` and a `network` other than `"all"` fail `unsupported`: Tuist pauses idle sandboxes
  itself and has no egress policy. `ports` are exposed at create on macOS; Linux sandboxes accept and
  ignore them, as the SDK's providers without listed ports do, and `preview()` fails `unsupported` there.
- Tuist answers `503 fleet_busy` when no host had room within 25 seconds; nothing was created. The
  adapter asks again every 30 seconds for up to `capacityWaitMs` (3 minutes). A create is never sent
  again after any other failure: Tuist has no idempotency key for creates.
- Setup runs one exec: it writes the SDK's environment file and marker (below), checks `python3`, `tar`,
  `base64` and `curl`, and on macOS makes `/workspace`. macOS keeps `/` read-only, so `/workspace` is a
  synthetic link to `~/workspace`, added to `/etc/synthetic.conf` through the runner's passwordless
  `sudo` and stitched in at once with `apfs.util -t`. A failed setup deletes the sandbox.

## Keys, labels and environment

Tuist sandboxes have no name, labels or metadata, so the adapter keeps them in the guest:
`$HOME/.sandbox-sdk/metadata.json` (`{ version, key, labels, createdAt }`) and `$HOME/.sandbox-sdk/env`,
which every command sources. A variable there applies only when the command's own environment lacks it.

- `keyMode` is `"best-effort"` and `readsMetadataOnlyWhenRunning` is set. `list` and `find` page the
  account's sandboxes, skip integrations' (Amp Orbs, Claude sessions, agent environments), and read the
  marker of each running one, eight at a time. A paused or archived sandbox is not read, because the exec
  would resume it, so `find` misses a paused keyed sandbox and creates another one. Keys this client
  created or found are checked first. Each provider sees only sandboxes of its own platform, and
  `connect` answers `not_found` for the other platform's.
- When several running sandboxes carry a key, `find` takes the one Tuist created first; the marker's own
  `createdAt` is never trusted. Code running in any of the account's sandboxes can still write another
  key into its own marker and be found under it while the real one is paused, so bind keys to users in
  your app and give untrusted code its own account or token.
- A sandbox without the marker is not the SDK's: `list` and `reapSandboxes` never return it.

## Commands

Commands run through Tuist's detached commands API (`POST /{sandbox_id}/commands` with a client-chosen
`id`, so a replay never starts a second one), with the call's `env` (never stored by Tuist), `cwd` and
stdin (`POST .../stdin` with `offset`, closed after the data). Output streams as ND-JSON from
`GET .../logs`, reconnecting from the byte offsets it reached. Tuist runs each command with `bash -l` in a
session of its own; stdout and stderr arrive per poll, so their order within one poll is not kept.

On a timeout or abort the adapter calls `POST .../cancel`, which sends SIGTERM to the command's process
group and SIGKILL five seconds later, then waits until Tuist reports the command ended before settling
`timedOut`. A command Tuist reports `lost` (the guest restarted) is `outcome_unknown`. Tuist's own
deadline is set a minute past the caller's as a backstop.

Processes: Linux uses the core's shell process records. macOS lacks `/proc`, GNU `stat` and `setsid`, so
there the adapter sets `processMode: "stream"` and `startProcess` runs the process as a Tuist command,
whose process group leader is its `pid`. Tuist does not pause a sandbox while a command runs, but on
Linux it pauses an idle sandbox 20 seconds after its last command ends, background processes included;
the next command resumes it.

## Files

Tuist has no file API. Files of up to 64 KiB are written inline in one exec (`base64 -d`), and reads of up
to 512 KiB come back as base64 in one exec's stdout (capped at 1 MiB). Larger transfers use a presigned
upload (`POST .../uploads`): a write PUTs the bytes and the guest fetches them with `curl`; a read has
the guest PUT the file and the adapter GETs it. `list`, `stat`, `mkdir` and `remove` run the shared guest
helpers.

## Previews, lifecycle

`previewUrl()` is `PUT /{sandbox_id}/ports/{port}` on macOS: an HTTPS URL that a browser opens after
signing in to Tuist with access to the sandbox. No plain HTTP client reaches it, so readiness probes over
HTTP fail. Linux sandboxes expose no ports (`unsupported`).

`pause()` and `resume()` are `POST .../pause` and `.../resume`; a pause is refused with
`409 sandbox_busy` while an exec runs. `isStopped` reads `paused` or `archived`. `destroy` is
`DELETE /{sandbox_id}`; a 404 is gone. Snapshots, templates, terminals and network policies are not
offered: Tuist's API has none.
