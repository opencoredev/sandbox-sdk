# tesser provider

Import `tesser` from `@opencoredev/sandbox-sdk/tesser`. The adapter calls
tesser's public API (`docs/openapi.yaml` in the tesser repo) with `fetch` at
`https://api.tesser.sh/v1/{orgId}` with an org API token as a bearer, and runs
commands and file calls over SSH with the system OpenSSH client. There is no
peer package, but `ssh` (OpenSSH 9.0 or newer) must be on `PATH`: boxes offer
only the `mlkem768x25519-sha256`, `sntrup761x25519-sha512` and
`sntrup761x25519-sha512@openssh.com` key exchanges, which no JavaScript SSH
library speaks. OpenSSH clients offer the sntrup761 exchange by default from
9.0, so older clients fail with a key exchange error naming the minimum.
`ssh` missing from `PATH` fails with `unavailable` and the same hint. `box.native` is a `NativeApi` on the API
(placeholder `{boxId}`); the provider's `api` property makes org-level calls.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { tesser } from "@opencoredev/sandbox-sdk/tesser";

await using box = await createSandbox(tesser(), { size: "small" });
await box.files.write("hello.txt", "hello\n");
console.log((await box.run("cat hello.txt")).stdout);
```

Everything below was checked against the live API on 2026-12-04, and again on
2026-12-06 (a box's sshd is OpenSSH 10.6; its KEXINIT lists the three key
exchanges above and nothing else).

## Endpoints

| Step     | Call                                               |
| -------- | -------------------------------------------------- |
| Key      | `PUT /account/key` once per process and account    |
| Account  | `GET /account` (the token's membership)            |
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
  an `ssh` process multiplexed on it, at most eight at once, plus two sessions
  kept for the adapter's kills so a timeout never waits behind the commands it
  stops (sshd's default `MaxSessions` is 10). The address, port and host keys
  the API gives are checked before they reach `ssh` or `known_hosts`. The
  control sockets, `known_hosts` files and key live in one 0700 directory per
  process under `TMPDIR`, or `/tmp` when `TMPDIR` is long or holds whitespace,
  `%` or `~`, so a socket path stays under OpenSSH's limit.
- Every command's `ssh` argument is the same fixed launcher (`python3 -I -S`).
  The command, its `env` (secrets included) and its stdin follow on the
  channel's stdin as a length-prefixed JSON header and then the raw stdin, so
  none of them shows in the local process list or the box's
  `/proc/<pid>/cmdline`, and a large command or environment never meets the
  argument limit. A command over 64 KiB runs from a 0600 file. Without
  `stdin` the command reads `/dev/null`.
- The launcher runs each command in a new session, with the group's PID in
  `/tmp/.sandbox-sdk/exec/<tag>`. One deadline covers the wake, the
  connection, the wait for a session and the command; a timeout or abort
  before the command starts settles the call without starting it. After it
  starts, the adapter writes a cancel marker and kills the group as `ubuntu`
  and through `sudo`, and settles only once `kill -0` says the group is gone.
  A kill it cannot confirm within 15 seconds is `outcome_unknown`.
- `files.write` streams into an exclusive temporary file next to the target
  and renames it over the target. A directory, a symlink to one, a symlink
  loop or another non-regular file is `invalid_argument`; an existing file
  keeps its mode unless `mode` is given; the temporary file is removed on
  every failure.
- `ssh` exits 255 for its own failures, so a 255 counts as the command's only
  while the master connection still answers `-O check`. A connection that drops
  while a command runs is `outcome_unknown`, never retryable, since the command
  may have had effects; the adapter kills its group on a fresh connection.
- A connection idle 2 seconds is checked with `-O check` before its next call,
  and one idle 100 seconds (the master exits at 120) is reopened through a
  wake, so a box that fell asleep under an idle connection wakes for the next
  command instead of failing it.
- The create's `env` lives in `/var/lib/sandbox-sdk/env.json` (0600), read
  by every command, so a second client sees it too.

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
and `connect`. A fork copies the disk, so a
copy's marker names another box: such a box is never listed or found as a
sandbox, and a restore accepts only a box whose marker is a snapshot naming
itself. Only boxes the token's membership owns are read, since only they take
its key.

An asleep box's marker cannot be read without waking it (an asleep box has no
address). The adapter sets `readsMetadataOnlyWhenRunning`, and:

- `list` reads awake boxes only, so it and reaping never wake anything.
- `connect` reports an asleep box as `paused` without waking it. The first
  command, file call or `resume` on a box this process did not make wakes it
  and reads its marker; a box that is not an SDK sandbox (a snapshot, a fork,
  a box made outside the SDK) is put back to sleep and refused.
- `find(key)` returns the oldest awake sandbox with the key. Without one it
  wakes asleep boxes to read their markers: first the box this process last
  saw under the key and boxes `connect` just reported asleep (the core's
  stored-ID path), one at a time, then the rest four at a time, oldest first.
  It returns the first match and puts every other box it woke back to sleep,
  except one another provider instance in the process holds a connection to.
  Lookups take turns per org across every instance in the process; separate
  processes do not coordinate. With many paused sandboxes, a `locator` keeps
  lookups to one wake.
- `list` fails when an awake box can't be read, rather than leave it out, so
  reaping never skips a live sandbox unseen.
- `pause` waits for a connection still opening (a timed-out command's, say)
  before it sends `/sleep`, so nothing that open started wakes the box after.
- `deleteSnapshot(id)` removes a snapshot this process made directly. For any
  other ID it wakes the box if it sleeps and reads its marker; only a marker
  that names the box itself as a snapshot lets it remove the box. Any other
  box is put back to sleep and the call fails with `invalid_argument`. A box
  that is gone or being removed resolves `false`.

The default SSH key is one ed25519 key per process, shared by every provider
instance and registered once per account, so creating `tesser()` per request
does not push older keys out of the account's newest 32. When an SSH
connection is refused, the adapter registers the key again before it retries.

## Not supported

Network policy, `timeoutMs`, `idleTimeoutMs` (the org's sleep-after applies),
`diskGb`, terminals and template builds fail with `unsupported`.
