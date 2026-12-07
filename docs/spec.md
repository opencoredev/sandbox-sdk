# Sandbox SDK 1.0 spec

The pitch: "Sandboxes for your agents and your users. Any provider, one line."

The library must be simple to start with and powerful when you need more. It talks directly to each provider's own SDK with your keys. There is no hosted middleman and no daemon installed in the sandbox.

This spec is the single source of truth for the rewrite. If an implementation choice isn't covered here, pick the simplest option that keeps the stated guarantees, and note it in your PR.

## 0. Ground rules

- **Package.** Single package, `@opencoredev/sandbox-sdk`, version `1.0.0`, ESM only, Node 22+ and Bun 1.3+. Each provider is a subpath export. Where a provider's API works over `fetch`, the adapter calls it directly and needs no other package: installing `@opencoredev/sandbox-sdk` is the whole install. Providers whose protocol `fetch` can't carry (bidirectional gRPC, a local runtime) keep their SDK as an optional peer dependency, imported dynamically on first use. Each provider page says which kind it is.
- **Peer guarantees.** The build keeps an explicit list of provider and framework packages external (`packages/sdk/scripts/externals.ts`), never derived from `peerDependencies`, and fails if any `node_modules` code lands in `dist`. Removing a peer can never bundle a dev-installed SDK. The types follow the same rule: no declaration imports a package that is not a declared peer of that subpath, so a consumer with no peers installed typechecks with `skipLibCheck` on or off. `smoke:consumer:nopeers` proves both from the packed tarball on Node 22 and Bun.
- **Core size.** Core has zero runtime dependencies (no zod). The root entry stays under 8 KB minified, enforced by a size check in CI.
- **One obvious way.** No aliases, no `run`/`exec`/`execute` trio, and options are objects with explicit units (`timeoutMs`, `maxOutputBytes`). Root exports stay at about 25 names or fewer.
- **Errors.** A non-zero exit code is a result, never a throw. The SDK throws only when the sandbox, the provider, or the request itself fails, and it always throws `SandboxError` (section 9).
- **No lying.** Methods for optional capabilities exist on the type only when the provider supports them. At runtime, `box.capabilities` lists the same set. When a requested option can't be enforced (network policy, size), creation fails and does not silently ignore it.
- **Defaults stop footguns:**
  - every command has a timeout;
  - stdin is closed;
  - non-interactive env vars are set;
  - output is capped;
  - the default working directory is `/workspace`;
  - `cd` and `export` never carry over between calls.
- Follow `~/.agents/skills/typescript-best-practices/SKILL.md`.

## 1. Getting a sandbox

```ts
import {
  createSandbox,
  connectSandbox,
  listSandboxes,
  reapSandboxes,
} from "@opencoredev/sandbox-sdk";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";

await using box = await createSandbox(e2b({ template: "base" }), {
  key: `user:${userId}`, // optional. get-or-create. box.created tells you which.
  size: "small", // "small" | "medium" | "large" | { cpu, memoryMb, diskGb }
  env: { NODE_ENV: "development" },
  secrets: { GITHUB_TOKEN: token }, // injected as env, redacted from every output/log/error
  network: "all", // "all" | "none" | { allow: ["registry.npmjs.org", ...] }
  ports: [3000], // declared up front where the provider routes only declared ports
  idleTimeoutMs: 15 * 60_000, // auto-stop/pause when idle (native where supported)
  timeoutMs: 60 * 60_000, // hard max lifetime
  labels: { app: "builder", userId },
  signal, // abort creation; a sandbox that arrives late gets destroyed
});
```

- **Get-or-create.** `createSandbox(provider, { key })` finds the sandbox by key or creates it.
  - Each provider adapter declares `keyMode: "exact" | "best-effort"`. Exact means the provider enforces unique names: Vercel named sandboxes, Modal sandbox names within an App, Baseten sandbox names, Docker container names, memory. Best-effort means lookup by tag or metadata (E2B, Daytona) and can race.
  - Pass `locator: { get(key), set(key, id), delete?(key) }` to cache key-to-ID lookups in any KV store and recover from stale IDs. A two-function locator cannot enforce uniqueness across hosts, because `get` then `set` is not atomic.
  - For exact mode on a best-effort provider, pass `keyMode: "exact"` and add `locator.withLock(key, action)`, backed by a distributed lock or transaction. Without `withLock`, `createSandbox` rejects exact mode with `unsupported`.
  - A stale stored ID gets recreated transparently.
- **Validation.** `validateCreateOptions(provider, options?)` runs `createSandbox`'s local option and capability checks without allocating a sandbox or calling the provider.
- **Lookup and cleanup.**
  - `connectSandbox(provider, id)` reattaches by native ID.
  - `listSandboxes(provider, { labels? })` returns `{ id, key?, labels, state, createdAt }[]`, covering only sandboxes this SDK created, which carry the `sandbox-sdk` label.
  - `reapSandboxes(provider, { olderThanMs?, labels?, idleOnly? })` destroys matching sandboxes and returns the count.
- **Closing vs destroying.**
  - `box.close()` detaches local resources and leaves the sandbox running.
  - `box.destroy()` kills it.
  - `await using` / `[Symbol.asyncDispose]` calls `close()` when a `key` was given, otherwise `destroy()`.
- **Machine size.** Each adapter maps `size` presets to native settings and documents the mapping. A size the provider can't honor makes creation fail with `unsupported`, naming what the provider allows.

## 2. Running commands

```ts
const r = await box.run("pnpm test", {
  cwd: "app",
  env: {},
  timeoutMs: 120_000,
  stdin: "y\n",
});
// r: { ok, exitCode, stdout, stderr, output, durationMs, truncated, timedOut, cwd, command }

for await (const chunk of box.run("pnpm install")) ui.write(chunk.stream, chunk.text);
// RunHandle is both PromiseLike<RunResult> and AsyncIterable<OutputChunk>

await box.$`git clone ${url} app`; // tagged template, every interpolation shell-escaped
await box.$`ls ${dir}`.cwd("/workspace"); // same RunHandle, chainable .cwd/.env/.timeout
```

**Defaults:**

- `timeoutMs` 120 000.
- `maxOutputBytes` 1 MB kept per stream in `RunResult`. Beyond that, keep the head and tail, set `truncated: true`, and put a marker in the middle.
- stdin closed unless given.
- Env always includes `CI=1 PAGER=cat GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive TERM=dumb NO_COLOR=1`.

**Results:**

- `output` is stdout and stderr interleaved in arrival order.
- `cwd` is the resolved absolute path.
- On timeout or abort, the SDK kills the whole remote process group and returns `{ timedOut: true, exitCode: null, ok: false }` with the partial output. It does not throw.
- `signal` aborts both the call and the remote process.

## 3. Background processes and previews

```ts
const dev = await box.start("pnpm dev --port 3000", {
  name: "dev", // unique per sandbox; reattach by name
  cwd: "app",
  ready:
    | { port: 3000, from?: "preview" | "sandbox" }
    | { http: { port: 3000, path: "/" }, from?: "preview" | "sandbox" }
    | { log: /Local:/ },
  readyTimeoutMs: 60_000,
});
dev.url; // preview URL when ready included a port, verified to answer
dev.status; // "starting" | "running" | "exited" | "failed"
for await (const line of dev.lines({ after: cursor })) {
} // line: { text, stream, cursor }
const page = await dev.logs({ after: cursor, maxBytes: 16_384 }); // { text, nextCursor, truncated }
await dev.stop(); // SIGTERM, then SIGKILL after graceMs; idempotent
await dev.restart();
const exit = await dev.wait(); // { exitCode, signal }

box.process("dev"); // reattach from anywhere: works after the app server restarted
await box.processes(); // [{ name, command, status, pid, ports, startedAt, exitCode }]
const p = await box.preview(3000, { path: "/", waitMs: 10_000 }); // { url, headers?, expiresAt? }
```

**Process records.**

- Process records and logs live inside the sandbox under `/tmp/.sandbox-sdk/procs/<name>/`, in `spec.json`, `pid`, `exit`, and `out.log`. Logs rotate at 10 MB.
- Native process APIs are used where a provider has them. The shell shim is the fallback.

**Readiness.**

- If the process exits before it's ready, `start` throws `SandboxError{ code: "process_exited" }` with the exit code and the last 50 log lines.
- If readiness times out, the process keeps running, the handle reports `ready: false`, and the error carries the log tail.

**Cursors and memory.**

- Cursors are opaque, serializable strings, so a different server process can resume reading.
- Host-side buffering per process is bounded at 1 MB.

**Previews.**

- `preview()` returns provider-correct access, including the Daytona token header and an expiry where relevant.
- The SDK checks the URL from outside before returning it when `waitMs` is set.

## 4. Files

```ts
await box.files.write("app/index.ts", code);                  // string | Uint8Array; creates dirs
await box.files.write({ "a.ts": "...", "b/c.ts": "..." });     // many at once
await box.files.append("logs/run.log", "line\n", { mode: 0o600 }); // atomic O_APPEND on POSIX
const text = await box.files.read("app/index.ts");             // string
const bytes = await box.files.read("logo.png", { as: "bytes" });
await box.files.edit("app/index.ts", { find: "foo()", replace: "bar()" }); // must match exactly once
await box.files.copy("app", "backup", { recursive: true, overwrite?: true });
await box.files.move("backup/a.ts", "backup/b.ts", { overwrite?: false });
await box.files.chmod("backup/b.ts", 0o640);                   // POSIX mode bits 0..0o7777
await box.files.list("app", { recursive?: true, glob?: "**/*.ts" }); // [{ path, type, size, modifiedAt }]
await box.files.stat(path); await box.files.exists(path); await box.files.remove(path, { recursive });
await box.files.upload("./starter", "app", { ignore: [".git", "node_modules"] }); // tar under the hood
await box.files.download("app/dist", "./out");
await box.files.search("TODO", { path: "app", glob: "*.ts", maxMatches: 200 }); // [{ path, line, text }]
const stop = box.files.watch("app", (e) => {}, { recursive: true }); // { type, path } events
const diff = await box.files.changes({ since: "start" });      // { added, modified, removed, patch }; needs createSandbox(p, { trackChanges: true })
```

- Relative paths resolve against `/workspace`.
- `append`, `copy`, `move`, and `chmod` reject symlinks and overlapping directory trees, use atomic guest helpers on POSIX guests (serialized per-handle read-modify-write for `append` on RPC-only providers), and map failures after a guest helper started to `outcome_unknown`.
- `watch` uses the adapter's native file events when it has the `files.watch` primitive (E2B's envd WatchDir) and polls `list` otherwise. A native watch that reports `unsupported` falls back to polling; any other failure goes to `onError` and the watch restarts after a second.
- `edit` fails with `edit_not_found` or `edit_not_unique`, including the line numbers of the matches.
- `changes` compares against `box.files.mark()` for a named checkpoint, or against a snapshot taken at create time when the sandbox was created with `trackChanges: true` (off by default, so creating a sandbox costs no extra round trips). It works on any provider by using git internally on a hidden index.

## 5. Git

```ts
await box.git.clone(url, { dir: "app", branch?, depth?, token? }); // token never in argv/history/logs
await box.git.status("app");  await box.git.diff("app");
await box.git.commit("app", { message, all: true, author? });
await box.git.push("app", { token?, remote?, branch? });
await box.git.checkout("app", { branch, create? });
```

These run through `run`, with credentials passed through a temporary credential helper.

## 6. Optional capabilities (type-gated)

| Method                                     | Returns                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `box.pause()` / `box.resume()`             | `void`                                                                                              |
| `box.snapshot()`                           | `{ id }`, used as `createSandbox(provider, { from: snapshotId })`                                   |
| `box.terminal({ cols, rows, cwd?, env? })` | PTY handle with `write`, `resize`, `onData`, `close`, and `wait` when the provider reports the exit |

Provider-level capabilities gate root functions that need no sandbox:

| Function                                  | Capability          | Returns                                                   |
| ----------------------------------------- | ------------------- | --------------------------------------------------------- |
| `deleteSnapshot(provider, snapshotId)`    | `"snapshot-delete"` | `true` when deleted, `false` when already gone            |
| `buildTemplate(provider, spec, options?)` | `"templates"`       | `{ id, name, buildId? }` once ready; `id` works as `from` |
| `deleteTemplate(provider, templateId)`    | `"templates"`       | `true` when deleted, `false` when already gone            |

- `network` policy and `size` are creation-time options that fail closed when the provider can't enforce them.
- `box.capabilities` is a `ReadonlySet<"pause" | "snapshot" | "snapshot-delete" | "templates" | "terminal" | "network-policy" | "size">`.
- Passing a provider type without the capability to `deleteSnapshot` or `buildTemplate` is a type error; a provider typed as plain `Provider` throws `unsupported` before any request.
- `TemplateSpec` is portable: `{ name, image?, env?, workdir?, run?, size? }`. `env` and `workdir` apply to the build steps only. An adapter may widen it by typing its hook's `spec` parameter, and the root function's `spec` type follows the provider passed (E2B adds `fromTemplate`, `startCommand`, `readyCommand`, `tags`, `skipCache`). `timeoutMs` is one deadline for the whole build.

## 7. Other handle members

- `box.id`, `box.key`, `box.provider` (a name string), `box.created`, `box.labels`.
- `box.usage()` returns `{ createdAt, runningMs, commands, bytesOut }`, plus the provider's newest metric sample under shared names (`cpuCount`, `cpuPercent`, `memoryBytes`, `memoryLimitBytes`, `diskBytes`, `diskLimitBytes`, `metricsAt`, each `undefined` without a sample), plus native cost fields if the provider exposes them. Core counters win over provider fields of the same name.
- `box.ext` holds provider-specific features by name (`box.ext.e2b.metrics()`), typed from the provider's third type parameter. Features a second provider could offer with the same shape become capabilities instead. Each extension binds lazily, checks the handle is open on every call and redacts its errors; returned values are provider data, as with `box.native`.
- `box.native` is the escape hatch for anything the SDK does not wrap. Its shape depends on the provider:
  - **Direct-HTTP providers** give a `NativeApi<Plane>` (exported from the root as a type):
    - `request<T>(method, path, options?)` calls any endpoint with the adapter's base URL, credentials, retries, error mapping and redaction, and returns the JSON body (`undefined` when empty).
    - `fetch(method, path, options?)` returns the raw `Response` for bytes and streams.
    - `sdk(load)` takes the official SDK module the caller imported (`box.native.sdk(() => import("@daytonaio/sdk"))`) and returns that SDK's object for this sandbox. The caller installs the SDK; it is not a dependency. Each provider types `load` with a structural constraint on the module (`M extends { Daytona: new (config) => { get(id): Promise<unknown> } }`) and derives the result from the caller's own module type, so no declaration of ours imports an optional package.
    - `options`: `plane` (a provider API surface such as Daytona's `"api"` or `"toolbox"`; default is the control plane), `params`, `query`, `body` (JSON unless it is a `BodyInit`), `headers`, `signal`, `timeoutMs`.
    - Placeholders: only the provider's sandbox placeholder (documented per provider, such as `{sandboxId}`) fills itself on `box.native`. Every other `{name}` must be in `params`, and a missing or unused one is `invalid_argument` before any request. Explicit `params` win.
    - Non-2xx responses throw `SandboxError`; native errors keep the provider's error message, scrubbed of credentials and URLs.
    - The factory's return type also carries `api: NativeApi<Plane>` with no sandbox bound, for account-level calls (`daytona().api.request("GET", "/snapshots")`). `api` is not on the shared `Provider` interface.
  - **SDK-backed providers** (Vercel, Modal, Baseten, Upstash, Railway, Luxor, boxd, and agentOS) give the SDK's own client or sandbox object, fully typed through the optional peer.
    Switching a provider from the second kind to the first is a breaking change for `box.native` users; the changelog and the provider page show the migration (`(await box.native.sdk(() => import("pkg"))).method()`).

## 8. Providers

| Factory              | Subpath         | Native API or SDK (optional peer) and notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local()`            | `/local`        | Docker Engine API, no peer. Real Linux; ports map to localhost URLs. Default image `node:22-bookworm` with git.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `memory()`           | `/memory`       | No peer. In-process fake for tests: files, a small shell subset, processes, fake preview URLs. No network.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `e2b(opts)`          | `/e2b`          | Direct HTTP to E2B's API and each sandbox's envd; no peer. Native commands and pause/snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `vercel(opts)`       | `/vercel`       | `@vercel/sandbox`. Named sandboxes, ports declared at create.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `modal(opts)`        | `/modal`        | `modal`. Modal's API is gRPC. Named sandboxes in one App, ports declared at create.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `baseten(opts)`      | `/baseten`      | `@basetenlabs/sandbox`. Named sandboxes; CPU follows memory; optional volume per sandbox. An exception to the `fetch` rule: the API is HTTP, but it trades the key for short-lived tokens and splits a control plane from each sandbox's own execution endpoint, which Baseten's SDK keeps current.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `beam(opts)`         | `/beam`         | `@beamcloud/beam-js`, for fresh creates only. An exception to the `fetch` rule: the gateway is HTTP and every other call goes to it directly (`box.native` is a `NativeApi` on it, placeholder `{containerId}`), but a fresh sandbox first needs its configuration prepared, an image build streamed from the gateway and a stub found by beam-js's preparation cache key, which Beam's SDK keeps current. beam-js keeps one global client, so one process can use one Beam token, workspace and gateway.                                                                                                                                                                                                                     |
| `archil(opts)`       | `/archil`       | `disk`. Archil runs processes over a WebSocket protocol, which fetch cannot carry; names are unique, so keys are exact; labels live in a marker file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `instabox(opts)`     | `/instabox`     | None. Calls Instabox's REST API with `fetch`; commands stream over server-sent events, and every lifecycle change is an operation the adapter long-polls. Pause suspends with memory; snapshots are kept until deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `maritime(opts)`     | `/maritime`     | None. Calls Maritime's REST API with `fetch` on two planes: the control plane (`/v1` on the API host, bearer key) and each sandbox's data plane (`dataPlaneUrl`, `X-Maritime-Token`). Commands stream over server-sent events and run under `setsid`, so a timeout or abort kills and confirms the whole group. Previews are private by URL token; pause has no resume route (a command wakes it); snapshots are named and kept until deleted.                                                                                                                                                                                                                                                                                |
| `buddy(opts)`        | `/buddy`        | None. Calls Buddy's REST API with `fetch` (`/workspaces/{workspace}/sandboxes`, bearer token). Keys are exact: a key becomes the workspace-unique identifier. Labels, the key, secret names and an allocation ID live in the note, written with the sandbox (also on restore). Adapter steps run on the unrecorded `POST /exec`; user commands on the recorded `POST /execs` under a `setsid` bridge, with env, stdin and long commands staged privately first and output framed and spooled. Previews are endpoints behind Basic auth; pause is stop and start; snapshots are kept until deleted.                                                                                                                            |
| `agent37(opts)`      | `/agent37`      | None. Calls Agent 37's Sandbox API with `fetch` on two planes with one workspace key: `control` (`/v1` on `api.agent37.com`, bearer key) and `exec` (`/v1` on `sandbox.agent37.app`, `X-Agent37-Key`). Exec answers once a command exits, so each command runs under `setsid` in its own process group, which the adapter kills itself; big output is read back from files. Keys and labels live in instance metadata (best-effort). Pause is sleep with memory; a snapshot is a stopped fork.                                                                                                                                                                                                                                |
| `tesser(opts)`       | `/tesser`       | None. Calls tesser's public API with `fetch` (`/v1/{orgId}` on `api.tesser.sh`, bearer org API token) and runs commands and file calls over SSH with the system OpenSSH client, because boxes accept only post-quantum key exchanges, which no JavaScript SSH library speaks. Creates and wakes use `?wait=`, which answers once the box is awake with the adapter's key installed. Keys and labels live in a marker file (best-effort); a sleeping box's marker is read only by waking it, so `find` wakes asleep boxes and puts back the ones that are not the key's. Pause is sleep with memory; a snapshot is a sleeping fork of the disk whose marker names it, which `deleteSnapshot` checks before it removes the box. |
| `styne(opts)`        | `/styne`        | None. Calls Styne's REST API with `fetch`; commands stream as NDJSON, and a timeout or abort kills the command's process group in the guest, since closing the stream does not. Pause keeps memory; snapshots are named and kept until deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `microsandbox(opts)` | `/microsandbox` | `microsandbox`, loaded before the first create sends anything. The control plane (create, list, start, stop, snapshots, Services, delete) is REST over `fetch`; commands and files go through the peer's `RemoteContext`, built with the adapter's own key and URL. `computeType` pins the tier and scopes list and find. A create carries a unique name and an allocation marker in its labels and is settled by name when its answer is lost. Previews are public Services the adapter owns; snapshots are disk snapshots of a stopped sandbox.                                                                                                                                                                             |
| `daytona(opts)`      | `/daytona`      | Direct HTTP to Daytona's API and toolbox; no peer. Labels, preview token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `upstash(opts)`      | `/upstash`      | `@upstash/box`. `ephemeral: true` selects the ephemeral product.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `railway(opts)`      | `/railway`      | `railway`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `boat(opts)`         | `/boat`         | Direct HTTP to Boat's API; no peer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sandboxer(opts)`    | `/sandboxer`    | Direct HTTP, through the same API client as `boat`; no peer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tenki(opts)`        | `/tenki`        | `@tenkicloud/sandbox`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `boxd(opts)`         | `/boxd`         | `@boxd-sh/sdk`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `freestyle(opts)`    | `/freestyle`    | Direct HTTP to Freestyle's API; no peer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `superserve(opts)`   | `/superserve`   | Direct HTTP to Superserve's API and sandbox data plane; no peer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `agentos(opts)`      | `/agentos`      | `@rivet-dev/agentos-core`. Embedded runtime with a native sidecar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Each adapter's key mode, capabilities, limits, and peer package range are listed once, in the docs' [capability matrix](../apps/docs/content/reference/capabilities.mdx). `apps/docs/scripts/check-capabilities.ts` checks that page against the adapters.

**Adapter contract.** Internal, exported from `/provider` for third parties. [adapters.md](./adapters.md) is the guide for writing one. Each adapter implements:

- `create(input)`
- `find(key)`
- `connect(id)`
- `list(labels)`
- `destroy(id)`
- `exec(id, { command, cwd, env, stdin, timeoutMs, signal, onChunk })`, returning `{ exitCode, timedOut }`
- `files` primitives: `read`, `write`, `list`, `stat`, `remove`, `mkdir`
- `previewUrl(id, port)`
- optional `pause`, `resume`, `snapshot`, `terminal`, `deleteSnapshot`, `buildTemplate`, `usage`, `files.watch`, and native process hooks
- optional `extensions` for provider-specific features (`box.ext`)
- `capabilities`
- `keyMode`

Everything else, including runs, processes, the `$` tag, edit, upload, search, changes, git, and readiness, lives once in core on top of these primitives.

**Adapters outside this repo.** `/provider` exports everything a built-in direct-HTTP adapter uses: `SandboxError` and the error helpers, the HTTP client, the native API helpers, and the Connect stream codec. The E2B adapter imports from nothing else (`tests/provider-boundary.test.ts`), so it can move to a package its provider maintains.

**Direct-HTTP adapters.** They share one transport from `/provider`: `createHttpClient` and `createNativeApi`, with the Connect envelope codec public and the NDJSON and server-sent event readers internal to the package. The transport guarantees:

- Every request carries `User-Agent: sandbox-sdk/<version>` unless a plane or request header overrides it. Raw provider calls outside the client (Docker, Railway, Upstash) send it too; requests that peer SDKs make themselves do not.
- Credentials attach only to the configured plane's origin. Absolute URLs, poll URLs, signed URLs and redirects to other origins get none.
- Retries (at most 2, jittered backoff, `Retry-After` up to 20 s and within the deadline) cover 429, 502, 503, 504 and network errors, and only GET, HEAD, PUT and DELETE, or a POST that carries a server-supported idempotency key. A streamed request body is never retried.
- A POST or PATCH that may have reached the server and then failed (a dropped connection after sending, a timeout, a 504) is `outcome_unknown`, never `unavailable`.
- One deadline covers credentials, every attempt, backoff, polling and the response body. Streams use a startup timeout until headers and an idle timeout between chunks instead. Cleanup after an abort uses a fresh, short deadline.
- Response bodies are cancelled before a retry and when a stream reader stops early. Streamed uploads use `duplex: "half"`.
- Error bodies are read up to 64 KB and stream frames up to 16 MiB.
- Redaction happens in the transport: credential header values, the provider's keys, signed URL query strings and credential-shaped text never reach a `SandboxError`. Adapter calls keep the HTTP status and the provider's error code, never response text.
- Providers refine the shared status mapping with a hook (a missing file versus a missing sandbox, a stale route).

## 9. Errors

```ts
class SandboxError extends Error {
  code:
    | "auth"
    | "not_found"
    | "quota"
    | "unavailable"
    | "unsupported"
    | "timeout"
    | "aborted"
    | "outcome_unknown"
    | "process_exited"
    | "port_not_ready"
    | "edit_not_found"
    | "edit_not_unique"
    | "file_not_found"
    | "invalid_argument"
    | "provider";
  retryable: boolean;
  hint: string;
  provider: string;
  sandboxId?: string;
  cause?: unknown;
}
```

The message format is "what happened. why. what to do next." Secrets are redacted from messages, causes, and logs. Native errors map to these codes in each adapter's `errors.ts`.

## 10. Agent tools

Each adapter is a subpath. `/ai` gives AI SDK tools, `/mastra` gives Mastra tools, and `/openai` gives OpenAI Agents SDK tools. Each one exports `sandboxTools(box, options?)`, which returns that framework's native tool map or array with no glue code needed.

**Default tools.** Flat parameters, one verb each, and a description that says when _not_ to use the tool:

| Tool            | Parameters                                                               |
| --------------- | ------------------------------------------------------------------------ |
| `run`           | `command`, `cwd?`, `timeoutMs?`                                          |
| `read_file`     | `path`, `offset?`, `limit?`. Returns numbered lines and a sha.           |
| `write_file`    | `path`, `content`                                                        |
| `edit_file`     | `path`, `find`, `replace`                                                |
| `start_process` | `name`, `command`, `cwd?`, `port?`. Waits for ready and returns the URL. |
| `process_logs`  | `name`, `cursor?`                                                        |
| `stop_process`  | `name`                                                                   |

**Optional tools:** `search`, `list_files`, `changes`, `preview`.

**Model-facing output:**

- It opens with a verdict line: `OK exit=0 1.2s cwd=/workspace` or `FAILED exit=1 ...`.
- After that come `output:` and the interleaved, ANSI-stripped output, capped at 16 KB as head plus tail with a "[N bytes cut, use process_logs]" marker.
- Errors use the section 9 format, and secrets never appear.

**Options:**

- `root` keeps paths inside it.
- `allow` and `deny` select tools.
- `beforeRun(command)` can deny or rewrite a command.
- Per-tool limits.
- `onEvent` streams full output to the UI while the model gets the compact result. For AI SDK this uses preliminary results and `toModelOutput`.

**Zero-dependency MCP server (`/mcp`) and CLI (`sandbox-sdk`):**

- `@opencoredev/sandbox-sdk/mcp` shares the zero-dependency `tool-core.ts` runtime with `/tools`, requiring no `zod` or `@modelcontextprotocol/sdk`. `createSandboxMcpServer(box, options?)` enforces fail-closed handle redaction, requires a single `initialize` handshake before `tools/list` or `tools/call`, locks the negotiated protocol version (`2025-06-18`, `2025-03-26`, or `2024-11-05`), and sets typed `isError` from structured tool outcomes.
- `serveMcpStdio(server, options?)` enforces `maxMessageBytes` (default 1 MiB) before buffering unbounded lines, bounds `maxInFlight` (16) and `maxQueued` (256) per individual request, applies output backpressure, handles `notifications/cancelled`, and aborts active requests when `signal` fires or stdout closes.
- The `sandbox-sdk` binary ships zero runtime dependencies with `doctor`, `providers`, `run`, `exec`, `list`, and `mcp` subcommands, probing optional peers without importing them, requiring `--secret-env NAME` instead of raw `--secret`, and scrubbing secrets across stdout, stderr, JSON, label keys, and errors.

## 11. Tests, conformance, benchmarks

- **Conformance.** `/testing` exports `runConformance(providerFactory, { live })`, one suite every provider must pass. It covers create/find-by-key, run (exit codes, stdin, timeout kill, abort kill, truncation, interleaving, non-interactive env), `$` escaping, processes (start/ready/logs/cursor/reattach after a new client/stop/exit-before-ready), files (all ops, upload/download, edit errors, changes), git (clone and commit against a local bare repo), preview, close vs destroy, reap, and capability gating.
- **Unit tests** run against `memory()` and provider mocks. Docker conformance runs locally and in CI. Each cloud provider's live tests (`packages/sdk/tests/*.live.test.ts`) skip unless its credentials are set, for example `E2B_API_KEY`, or `VERCEL_TOKEN` with a team and project.
- **Benchmarks.** `bench/` holds a runnable harness, `bun bench --providers e2b,vercel,... --runs 50`; [bench/README.md](../bench/README.md) documents its scenarios and flags. It measures, among others:
  - create to first command (cold);
  - command round trip;
  - file write and read (1 KB, 10 MB);
  - start a dev server until ready;
  - preview first byte;
  - destroy;
  - SDK overhead against the raw provider SDK, as CPU time (the original harness, `bun bench --v1`).

  It reports p50, p95, and p99 with the machine and region, writes JSON, a Markdown table and an HTML report, and never runs cloud providers without keys.

- Test commands must use timeouts and at most 4 workers.

## 12. Repo layout (branch from `v2`)

```
packages/sdk          the library (old src deleted, written fresh)
apps/web              landing page = current v2 apps/fumadocs home page, moved; docs routes removed
apps/docs             Blume docs (base /docs), ~15 pages, written fresh
bench/                benchmark harness
examples/             ai-app-builder (Next + AI SDK), coding-agent (CLI)
```

## 13. Docs (Blume, about 15 pages)

- Quickstart
- Concepts: sandboxes and keys, running commands, processes and previews, files and git, lifecycle and cleanup
- Guides: give your agent a sandbox (AI SDK / Mastra / OpenAI), build an AI app builder, testing with `memory()`, machine size and network
- Providers: overview table plus one page each
- Reference: generated from types
- Upgrade from 0.2

Writing follows the `doc-writing` skill. Every snippet gets type-checked in CI. One theme, matching the landing page tokens: Geist, JetBrains Mono, accent `#EFA43B`, bg `#0A0A0C`.
