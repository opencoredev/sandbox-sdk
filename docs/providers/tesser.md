# tesser provider

Import `tesser` from `@opencoredev/sandbox-sdk/tesser`. The adapter calls
tesser's public API (`docs/openapi.yaml` in the tesser repo) with `fetch` at
`https://api.tesser.sh/v1/{orgId}` with an org API token as a bearer, for
boxes, commands and files alike. There is no peer package and no system
dependency. `box.native` is a `NativeApi` on the API (placeholder `{boxId}`);
the provider's `api` property makes org-level calls.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { tesser } from "@opencoredev/sandbox-sdk/tesser";

await using box = await createSandbox(tesser(), { size: "small" });
await box.files.write("hello.txt", "hello\n");
console.log((await box.run("cat hello.txt")).stdout);
```

## Endpoints

| Step     | Call                                               |
| -------- | -------------------------------------------------- |
| Account  | `GET /account` (the token's membership)            |
| Create   | `POST /boxes?wait=60` (`class: workbench`, `size`) |
| Wake     | `POST /box/{boxId}/touch?wait=60`                  |
| Run      | `POST /box/{boxId}/exec`                           |
| Read     | `GET /boxes/{boxId}`, `GET /boxes`                 |
| Pause    | `POST /boxes/{boxId}/sleep`                        |
| Snapshot | `POST /boxes/{boxId}/fork`, touch, sleep the copy  |
| Destroy  | `POST /boxes/{boxId}/rm`                           |
| Preview  | `POST /boxes/{boxId}/share/public` (`port`)        |

A `wait` that runs out answers `409 box_asleep_waking`; the adapter asks again
(a create with the same `idempotency-key`, which returns the same box) up to
three times.

## Commands and files

- Each command is one `exec` call: `{ command, cwd, env, stdin, timeoutMs }`.
  The call's variables are `export` lines at the head of `command`, since
  `env` refuses names that can run code (`PAGER`, `EDITOR`, `GIT_*`, ...); `env`
  carries only the run tag.
  tesser runs it under `bash -lc` as `ubuntu` (passwordless `sudo`) in a
  process group of its own, kills the group at `timeoutMs`, and answers when it
  exits with its exit code and output. A command whose background child keeps
  stdout open answers a second after it exits, so `nohup … &` starts work.
- Output is buffered, not streamed: `onChunk` gets stdout, then stderr, when the
  command ends. Each stream is capped at 256 KiB; a cut stream adds a line to
  stderr saying so.
- `timeoutMs` is at most 300,000 (5 minutes); a longer one is `unsupported`.
  Start longer work with `box.process()`.
- A sleeping box answers `409 box_asleep_waking` before running anything; the
  adapter wakes it and sends the command again. Any other failure after the
  request left (a dropped connection, a 5xx) is `outcome_unknown` and never
  retried, since the command may have run.
- One deadline covers the wake and the command; a timeout or abort before the
  command is sent settles the call without sending it. After it is sent, the
  adapter kills every process group holding a process tagged with the
  command's `SANDBOX_SDK_TESSER_RUN` id, read from `/proc/*/environ` through
  `sudo`, and settles once none is left. The kill first leaves a file named by
  that id in `/tmp/.sandbox-sdk/killed`, so a command the guest had not started
  yet exits without running. Output that arrives within 5 seconds of the kill
  still reaches `onChunk`. A kill it cannot confirm within 15 seconds is
  `outcome_unknown`.
- A command over 60,000 characters, or stdin over 256 KiB, is written to a
  0600 file under `/tmp/.sandbox-sdk/stage` first and removed by the command.
- Files move as base64 over `exec` stdin and stdout, 180 KiB per call, four
  calls at once. `files.write` writes into an exclusive temporary file next to
  the target and renames it over the target. A directory, a symlink to one, a
  symlink loop or another non-regular file is `invalid_argument`; an existing
  file keeps its mode unless `mode` is given; the temporary file is removed on
  every failure. A file with other hard links is rewritten in place after its
  space is allocated, so a full disk fails the write and leaves the file as it
  was. `files.read` of a device or pipe is `invalid_argument`.
- The create's `env` lives in `/var/lib/sandbox-sdk/env.sh` (0600), which
  every command sources before its own `env`, so a second client sees it too
  and it wins over what the login shell set, such as `PATH`.
- An own-AWS org's box answers exec with 403, and a box whose boxd predates
  exec with 400; both are `unsupported`, the second naming
  `POST /box/{boxId}/boxd/update`.

## Keys, labels and forks

The marker `/var/lib/sandbox-sdk/tesser.json` holds the box's own ID, the key
and the labels, written last at create. tesser keeps no name, label or
metadata on a box (checked 2026-12-06: create ignores such fields and no route
sets them), so the marker is the only record. Code in the box runs as `ubuntu`
with passwordless sudo and can rewrite it, so the marker carries an
HMAC-SHA256 over the ID, kind, key and labels, under a key derived from
`markerSecret` (default: the token), the API host and the org. The guest never
sees that secret, and a marker whose MAC does not match counts as none: a
sandbox can't claim another's key or labels, or pass itself off as a snapshot.
A box signed under another secret is not this SDK's, so a token rotation
without a fixed `markerSecret` leaves earlier sandboxes out of `find`, `list`
and `connect`. A fork copies the disk, so a copy's marker names another box:
such a box is never listed or found as a sandbox, and a restore accepts only a
box whose marker is a snapshot naming itself. Only boxes the token's
membership owns are read.

A sleeping box's marker cannot be read without waking it. The adapter sets
`readsMetadataOnlyWhenRunning`, and:

- `list` reads awake boxes only, so it and reaping never wake anything.
- `connect` reports a sleeping box as `paused` without waking it. The first
  command, file call or `resume` on a box this process did not make wakes it
  and reads its marker; a box that is not an SDK sandbox (a snapshot, a fork,
  a box made outside the SDK) is put back to sleep and refused.
- `find(key)` returns the oldest awake sandbox with the key. Without one it
  wakes sleeping boxes to read their markers: first the box this process last
  saw under the key and boxes `connect` just reported asleep (the core's
  stored-ID path), one at a time, then the rest four at a time, oldest first.
  It returns the first match and puts every other box it woke back to sleep,
  except one a command is running in from another provider instance in the
  process. Lookups take turns per org across every instance in the process;
  separate processes do not coordinate. With many paused sandboxes, a
  `locator` keeps lookups to one wake.
- `list` fails when an awake box can't be read, rather than leave it out, so
  reaping never skips a live sandbox unseen.
- `pause` waits for a wake still running (a timed-out command's, say) before
  it sends `/sleep`, so that wake can't wake the box after.
- `deleteSnapshot(id)` removes a snapshot this process made directly. For any
  other ID it wakes the box if it sleeps and reads its marker; only a marker
  that names the box itself as a snapshot lets it remove the box. Any other
  box is put back to sleep and the call fails with `invalid_argument`. A box
  that is gone or being removed resolves `false`.

## Not supported

Network policy, `timeoutMs`, `idleTimeoutMs` (the org's sleep-after applies),
`diskGb`, commands longer than 5 minutes, live output streaming, terminals and
template builds fail with `unsupported` or are not offered. Own-AWS orgs can't
run commands over the API.
