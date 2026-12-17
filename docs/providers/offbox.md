# Offbox provider

Import `offbox` from `@opencoredev/sandbox-sdk/offbox`. The adapter calls
Offbox's public HTTP API (`api/openapi.yaml` in the Offbox repository) with
`fetch` at `https://app.offbox.sh/v1`, with an API token as a bearer, for
workspaces, commands and files alike. There is no peer package and no system
dependency. `box.native` is `{ workspaceId, name }`.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { offbox } from "@opencoredev/sandbox-sdk/offbox";

await using box = await createSandbox(offbox(), { size: "small" });
await box.files.write("hello.txt", "hello\n");
console.log((await box.run("cat hello.txt")).stdout);
```

## Endpoints

| Step    | Call                                                       |
| ------- | ---------------------------------------------------------- |
| Create  | `POST /v1/workspaces` (`project`, `spec`, optional `pool`) |
| Read    | `GET /v1/workspaces/{id}`, `GET /v1/workspaces?project=`   |
| Run     | `POST /v1/workspaces/{id}/exec`                            |
| Files   | `PUT` and `GET /v1/workspaces/{id}/files?path=&mode=`      |
| Pause   | `POST /v1/workspaces/{id}/sleep`                           |
| Resume  | `POST /v1/workspaces/{id}/start`                           |
| Preview | `POST /v1/workspaces/{id}/ports/{port}/shares`             |
| Destroy | `DELETE /v1/workspaces/{id}`                               |

A create answers at once with the workspace; the adapter polls the read until
the machine is `running` or `idle` with its guest connected, for
`readyTimeoutMs` (3 minutes). A poll answered with a 5xx is asked again. A
workspace that fails, or the wait running out, destroys the machine (up to
five tries) before the error is thrown.

## Commands and files

- Each command is one `exec` call: `{ command, env, stdin, timeout_ms }`, with
  `Accept: application/x-ndjson`. Offbox reads `cwd` relative to the checkout
  and the SDK's is absolute, so the adapter sends `cd <cwd> || exit 1;` at the
  head of the command instead.
- The answer is a stream of lines: `stdout` and `stderr` as they are written,
  `ping` while nothing is, then `exit` with the exit code and `timed_out`.
  `onChunk` gets each piece as it arrives.
- Offbox stops the command at `timeout_ms`, which the adapter caps at
  3,600,000 (one hour). A local timer 30 seconds past it covers a request that
  never answers. Closing the request (a timeout, an abort) ends the command on
  the machine.
- After a timeout or an abort the adapter runs one more command that kills
  every process carrying the command's `SANDBOX_SDK_EXEC_ID` in its
  environment, read from `/proc/*/environ`. A timeout is reported only once
  that kill ran; otherwise the command is `outcome_unknown`.
- A command is never retried. A refused request (a 4xx before any line) keeps
  its status mapping; a 5xx, an `error` line, an answer that ends without an
  `exit`, a line over 8 MiB, or a connection lost after the request left is
  `outcome_unknown`, and the command's processes are killed first.
- An exec on a sleeping machine wakes it first; Offbox does that, not the
  adapter.
- `files.write` is one `PUT` of the raw bytes, with `mode` as octal when
  given; Offbox writes beside the target and renames over it, and makes parent
  directories. `files.read` is one `GET`; a 404 is `file_not_found`. Both are
  sent again, up to three times, when the control plane failed (a 5xx or a
  429), since neither changes anything half way.
- `files.list`, `stat`, `mkdir` and `remove` are commands (`find -printf`,
  `stat --printf`, `mkdir -p`, `rm`), so they need GNU coreutils in the image.
  A listing over 16 MiB is refused (`invalid_argument`) rather than returned
  cut.

## Keys and labels

Offbox has no labels on a workspace, so the marker
`/tmp/.sandbox-sdk/offbox.json` holds the key and the labels, written last at
create with `sandbox-sdk: 1` added, after the secret-names record, so a client
that finds the sandbox already knows what to redact. It is not signed: code in the machine can
rewrite it. Every sandbox lives in one Offbox project (`sandbox-sdk` unless
`project` or `OFFBOX_PROJECT` says otherwise), and `list` reads only that
project.

A sleeping machine's marker cannot be read without waking it. The adapter
sets `readsMetadataOnlyWhenRunning`, and:

- `list` reads the marker of awake machines, and of sleeping ones this
  process created. A machine without a marker is left out, so it is never
  reaped; a marker that cannot be read fails the listing.
- `connect` reports a sleeping machine as `paused` without waking it and
  without its key or labels, unless this process created it.
- A keyed sandbox's workspace is named for a hash of its key
  (`sb-k<24 hex>-<random>`). `find(key)` reads the awake candidates' markers
  first, then wakes the sleeping candidates one by one, keeps the one whose
  marker holds the key and puts the others back to sleep. A marker it cannot
  read fails the call rather than answer "absent".

## Errors

| Status    | Code               |
| --------- | ------------------ |
| 400       | `invalid_argument` |
| 401, 403  | `auth`             |
| 402, 429  | `quota`            |
| 404       | `not_found`        |
| 5xx       | `unavailable`      |
| any other | `provider`         |

The message carries Offbox's `detail`, and the cause is `HTTP <status>` alone.
A 429 on a create is the plan's cap on machines on at once, or a rate limit;
a 402 is the plan's usage spent. A 5xx and a 429 are marked retryable; only
polls and file transfers are sent again by the adapter. A lifecycle request
that gets no answer, or whose answer is cut short, is `unavailable`, except a
create, which is `outcome_unknown` and is settled by looking the workspace up
by the name the adapter gave it. A destroy resolves once the workspace reads
`destroyed`; unconfirmed after 30 seconds it fails as retryable. The token is
sent only over HTTPS, or HTTP to localhost.

## Not supported

Network policy, `timeoutMs`, terminals and template builds fail with
`unsupported` or are not offered. Snapshots hold the machine's disk, not its
memory, so a machine started from one boots cold. Workspaces in a sealed pool and
runners refuse commands and files over the API.
