# tesser provider

Import `tesser` from `@opencoredev/sandbox-sdk/tesser`. The adapter calls
tesser's public API (`docs/openapi.yaml` in the tesser repo) with `fetch` at
`https://api.tesser.sh/v1/{orgId}` with an org API token as a bearer, and runs
commands and file calls over SSH with the system OpenSSH client. There is no
peer package, but `ssh` (OpenSSH 9.0 or newer) must be on `PATH`: boxes offer
only `mlkem768x25519-sha256` and `sntrup761x25519-sha512` key exchanges, which
no JavaScript SSH library speaks. `box.native` is a `NativeApi` on the API
(placeholder `{boxId}`); the provider's `api` property makes org-level calls.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { tesser } from "@opencoredev/sandbox-sdk/tesser";

await using box = await createSandbox(tesser(), { size: "small" });
await box.files.write("hello.txt", "hello\n");
console.log((await box.run("cat hello.txt")).stdout);
```

Everything below was checked against the live API on 2026-12-04.

## Endpoints

| Step     | Call                                               |
| -------- | -------------------------------------------------- |
| Key      | `PUT /account/key` once per provider instance      |
| Create   | `POST /boxes?wait=60` (`class: workbench`, `size`) |
| Wake     | `POST /box/{boxId}/touch?wait=60`                  |
| Read     | `GET /boxes/{boxId}`, `GET /boxes`                 |
| Pause    | `POST /boxes/{boxId}/sleep`                        |
| Snapshot | `POST /boxes/{boxId}/fork` then sleep the copy     |
| Destroy  | `POST /boxes/{boxId}/rm`                           |
| Preview  | `POST /boxes/{boxId}/share/public` (`port`)        |

`wait` holds the answer until the box is awake and has installed the account's
SSH keys, including one added just before, so the first SSH connection
succeeds without polling. A wait that runs out answers `409
box_asleep_waking`; the adapter asks again (a create with the same
`idempotency-key`, which returns the same box) up to three times.

## Commands and files

- One OpenSSH `ControlMaster` connection per box, pinned to the box's
  `hostKeys`, opened after a create or a wake; every command and file call is
  an `ssh` process multiplexed on it, at most eight at once.
- Commands run as `ubuntu` (passwordless `sudo`) under `setsid`, with the
  group's PID in `/tmp/.sandbox-sdk/exec/<tag>`. A timeout or abort writes a
  cancel marker and kills the group as `ubuntu` and through `sudo`, and
  settles only once `kill -0` says the group is gone.
- `ssh` exits 255 for its own failures, so a 255 counts as the command's only
  while the master connection still answers `-O check`.
- The create's `env` lives in `/var/lib/sandbox-sdk/env`, sourced by every
  command, so a second client sees it too.

## Keys, labels and forks

The marker `/var/lib/sandbox-sdk/tesser.json` holds the box's own ID, the key
and the labels, written last at create. A fork copies the disk, so a copy's
marker names another box: such a box is never listed or found as a sandbox,
and a restore accepts only a box whose marker is a snapshot naming itself. An
asleep box's marker cannot be read without waking it, so `list` and `find`
read only awake boxes (the adapter sets `readsMetadataOnlyWhenRunning`).

## Not supported

Network policy, `timeoutMs`, `idleTimeoutMs` (the org's sleep-after applies),
`diskGb`, terminals and template builds fail with `unsupported`.
