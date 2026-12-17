/** Offbox (offbox.sh): Firecracker microVMs on AWS. Official reference: api/openapi.yaml in the
 * Offbox repository.
 *
 * Everything goes through the HTTP API with an API token: the workspace's lifecycle, commands
 * (`POST /exec`, streamed as lines) and files (`PUT` and `GET /files`, raw bytes). Offbox has no labels, so each sandbox carries a
 * marker file with its key and labels (as the Railway adapter does), and every sandbox lives in
 * one project (`sandbox-sdk` by default) so list() reads only those.
 */
import type {
  ExecInput,
  ExecResult,
  FileInfo,
  Labels,
  Provider,
  SandboxInfo,
} from "../../provider.js";
import { createHash } from "node:crypto";
import { SandboxError } from "../../errors.js";
import { quote } from "../../shared/shell.js";
import { parseMetadata, type MetadataPart } from "../../shared/metadata.js";
import {
  createApi,
  redeemShare,
  type CreateBody,
  type ExecBody,
  type ExecEvent,
  type OffboxConfig,
  type Resources,
  type Snapshot,
  type Workspace,
} from "./api.js";

export type { OffboxConfig } from "./api.js";

export type OffboxOptions = Partial<OffboxConfig>;

/** The image `offbox` uses when offbox.yaml names none: Ubuntu with git, Node and Python. */
const defaultImage = "public.ecr.aws/z3p7f1w8/workspace:latest";

export function resolveConfig(options: OffboxOptions = {}, env = process.env): OffboxConfig {
  return {
    apiUrl: options.apiUrl ?? env.OFFBOX_API_URL ?? "https://app.offbox.sh",
    token: options.token ?? env.OFFBOX_TOKEN,
    image: options.image ?? env.OFFBOX_IMAGE ?? defaultImage,
    pool: options.pool ?? env.OFFBOX_POOL,
    project: options.project ?? env.OFFBOX_PROJECT ?? "sandbox-sdk",
    readyTimeoutMs: options.readyTimeoutMs ?? 180_000,
  };
}

const provider = "offbox";
const marker = "/tmp/.sandbox-sdk/offbox.json";
const secretNamesPath = "/tmp/.sandbox-sdk/secret-names.json";
const execTag = "SANDBOX_SDK_EXEC_ID";

/** The longest timeout Offbox takes for one command. */
const maxTimeoutMs = 3_600_000;

/** How long after a command's own timeout the adapter still waits for Offbox to say so. */
const localGraceMs = 30_000;

/** The longest line of an exec answer the adapter holds while it waits for the newline. */
const maxLineChars = 8 << 20;

/** The most output the adapter's own commands keep (a directory listing is the largest). */
const maxRunChars = 16 << 20;

const reapCommand = (token: string) =>
  `for f in $(grep -lzx ${quote(`${execTag}=${token}`)} /proc/[0-9]*/environ 2>/dev/null); do p=\${f#/proc/}; kill -KILL "\${p%/environ}" 2>/dev/null; done; true`;

type Metadata = { version: 1; key?: string; labels: Labels };

function metadata(text: string): Metadata {
  const invalid: (part: MetadataPart) => never = (part) => {
    throw new SandboxError(`Invalid Offbox sandbox ${part}`, { code: "provider", provider });
  };

  const { key, labels, version } = parseMetadata(text, invalid);

  if (version !== 1 || key === null) invalid("metadata");

  return { version: 1, key, labels };
}

const awake = (ws: Workspace) =>
  (ws.status === "running" || ws.status === "idle") && ws.guest_connected === true;

const gone = (ws: Workspace) =>
  ws.status === "destroyed" || ws.status === "destroying" || ws.desired_state === "destroyed";

const asleep = (ws: Workspace) => ws.status === "asleep" || ws.status === "stopped";

function state(ws: Workspace): SandboxInfo["state"] {
  if (asleep(ws)) return "paused";

  if (ws.status === "running" || ws.status === "idle") return "running";

  return "stopped";
}

function info(ws: Workspace, data: Metadata): SandboxInfo {
  return {
    id: ws.id,
    key: data.key,
    labels: data.labels,
    state: state(ws),
    createdAt: Date.parse(ws.created_at),
  };
}

function size(
  input: NonNullable<Parameters<Provider["create"]>[0]["size"]>,
): Partial<CreateBody["spec"]> {
  if (input === "small") return { size: "small" };

  if (input === "medium") return { size: "standard" };

  if (input === "large") return { size: "large" };

  const resources: Resources = { cpus: input.cpu, memory_mb: input.memoryMb };

  if (input.diskGb !== undefined) resources.disk_gb = input.diskGb;

  return { resources };
}

function random(length: number): string {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));

  return Array.from(bytes, (b) => letters[b % letters.length]).join("");
}

/** The name prefix of a keyed sandbox's workspace: a sleeping one's marker can't be read, so its
 * name is what lets `find` wake only the workspaces that may hold the key. */
const keyedPrefix = (key: string) =>
  `sb-k${createHash("sha256").update(key).digest("hex").slice(0, 24)}-`;

/** Offbox names are DNS labels of at most 40 characters: 34 here with a key, 13 without. */
const workspaceName = (key: string | undefined) =>
  key === undefined ? `sb-${random(10)}` : `${keyedPrefix(key)}${random(6)}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const notFound = (cause: unknown) => cause instanceof SandboxError && cause.code === "not_found";

const isUnknown = (cause: unknown) =>
  cause instanceof SandboxError && cause.code === "outcome_unknown";

/** A read sent again while the control plane, not the answer, is the problem. */
async function settle<T>(read: () => Promise<T>, first?: SandboxError): Promise<T> {
  let last: SandboxError | undefined = first;

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0 || first !== undefined) await sleep(500 * (attempt + 1));

    try {
      return await read();
    } catch (cause) {
      if (!(cause instanceof SandboxError && cause.retryable)) throw cause;
      last = cause;
    }
  }

  throw last!;
}

/** `find -printf` and `stat --printf` fields, tab separated: type, size, mtime (seconds), mode (octal). */
const findFormat = "%y\\t%s\\t%T@\\t%m\\t%f\\0";
const statFormat = "%F\\t%s\\t%Y\\t%a";

function fileInfo(path: string, type: string, size: string, mtime: string, mode: string): FileInfo {
  return {
    path,
    type:
      type === "l" || type === "symbolic link"
        ? "symlink"
        : type === "d" || type === "directory"
          ? "directory"
          : "file",
    size: Number(size),
    modifiedAt: Math.floor(Number(mtime)) * 1000,
    mode: parseInt(mode, 8),
  };
}

/** A port's preview access, and when its share link (and so its cookie) stops working. */
type Share = {
  access: Promise<{ url: string; headers: Record<string, string> }>;
  expiresAt?: number;
};

export type OffboxNative = { workspaceId: string; name: string };

export type OffboxProvider = Provider<
  OffboxNative,
  "pause" | "size" | "snapshot" | "snapshot-delete"
>;

export function createOffboxProvider(options: OffboxOptions = {}): OffboxProvider {
  const config = resolveConfig(options);
  const api = createApi(config);
  const names = new Map<string, string>();
  const owned = new Map<string, Metadata>();
  const shares = new Map<string, Share>();

  async function waitFor(id: string, done: (ws: Workspace) => boolean, signal?: AbortSignal) {
    const deadline = Date.now() + config.readyTimeoutMs;

    for (;;) {
      let ws: Workspace;

      try {
        ws = await api.get(id);
      } catch (cause) {
        // A load balancer's 502 during a poll says nothing about the machine: poll again.
        if (!(cause instanceof SandboxError && cause.retryable) || Date.now() > deadline)
          throw cause;
        await sleep(500);
        continue;
      }

      if (done(ws)) return ws;

      if (ws.status === "failed" || gone(ws))
        throw new SandboxError(`Offbox workspace ${ws.name} is ${ws.status}`, {
          code: "provider",
          provider,
          sandboxId: id,
        });

      if (signal?.aborted)
        throw new SandboxError("Creation aborted.", { code: "aborted", provider, sandboxId: id });

      if (Date.now() > deadline)
        throw new SandboxError(`Offbox workspace ${ws.name} was not ready in time (${ws.status})`, {
          code: "timeout",
          provider,
          sandboxId: id,
          retryable: true,
        });
      await sleep(200);
    }
  }

  /** Read a streamed exec answer line by line. The reader is released however the caller stops,
   * so a command's response never stays open. */
  async function* events(id: string, response: Response): AsyncGenerator<ExecEvent> {
    const reader = response.body!.getReader();
    const text = new TextDecoder();
    let rest = "";

    try {
      for (;;) {
        const { done, value } = await reader.read();

        if (done) return;
        rest += text.decode(value, { stream: true });

        for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
          const line = rest.slice(0, end);
          rest = rest.slice(end + 1);

          if (!line) continue;

          // SAFETY: each line of an exec answer is one ExecEvent (api/openapi.yaml, POST /exec).
          const event = JSON.parse(line) as ExecEvent;

          yield event;
        }

        // Offbox splits output into small lines; one this long is not an answer to keep reading.
        if (rest.length > maxLineChars)
          throw unknown(id, `an answer line passed ${maxLineChars >> 20} MiB`);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  const unknown = (id: string, why: string, cause?: unknown) =>
    new SandboxError(`Command outcome unknown: ${why}`, {
      code: "outcome_unknown",
      provider,
      sandboxId: id,
      cause,
    });

  async function execute(id: string, input: ExecInput, cleanup = true): Promise<ExecResult> {
    if (input.timeoutMs > maxTimeoutMs)
      throw new SandboxError(
        `Offbox runs one command for at most an hour; ${input.timeoutMs} ms was asked. Split the work, or run it in the background.`,
        { code: "invalid_argument", provider, sandboxId: id },
      );

    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const token = crypto.randomUUID();
    // Offbox stops the command at timeout_ms; the local timer only covers a request that never
    // answers. Either way the stream closing is what ends the command on the machine.
    const stop = new AbortController();
    const abort = () => stop.abort();
    const timer = setTimeout(abort, input.timeoutMs + localGraceMs);
    input.signal?.addEventListener("abort", abort, { once: true });

    // A timeout is reported only once the command is known to be gone; otherwise it may still run.
    const timedOut = async (): Promise<ExecResult> => {
      if (cleanup && !(await reap(id, token)))
        throw unknown(id, "the command timed out and could not be confirmed stopped");

      return { exitCode: null, timedOut: true };
    };

    try {
      const body: ExecBody = {
        command: `cd ${quote(input.cwd)} || exit 1; ${input.command}`,
        env: { ...input.env, [execTag]: token },
        timeout_ms: Math.max(Math.ceil(input.timeoutMs), 1),
      };

      if (input.stdin !== undefined) body.stdin = input.stdin;

      const response = await api.exec(id, body, stop.signal);

      for await (const event of events(id, response)) {
        if (event.type === "stdout" || event.type === "stderr") {
          if (event.data) input.onChunk({ stream: event.type, text: event.data });
        } else if (event.type === "exit") {
          return event.timed_out
            ? await timedOut()
            : { exitCode: event.exit_code, timedOut: false };
        } else if (event.type === "error") {
          throw unknown(
            id,
            event.detail ?? event.title ?? "the connection to the machine was lost",
          );
        }
      }

      throw unknown(id, "the answer ended without an exit");
    } catch (cause) {
      if (stop.signal.aborted) return await timedOut();

      const error =
        cause instanceof SandboxError ? cause : unknown(id, "the request failed", cause);

      // A command whose answer was lost may still run: stop it, so it can't act after the caller moves on.
      if (cleanup && error.code === "outcome_unknown") await reap(id, token);
      throw error;
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
    }
  }

  /** Kill every process of one command; true once that ran on the machine. */
  async function reap(id: string, token: string): Promise<boolean> {
    try {
      const result = await execute(
        id,
        { command: reapCommand(token), cwd: "/", env: {}, timeoutMs: 15_000, onChunk() {} },
        false,
      );

      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  async function run(
    id: string,
    command: string,
  ): Promise<{ code: number | null; stdout: string; overflow: boolean }> {
    let stdout = "";
    let overflow = false;

    const result = await execute(id, {
      command,
      cwd: "/",
      env: {},
      timeoutMs: 30_000,
      onChunk: (c) => {
        if (c.stream !== "stdout") return;

        // The adapter's own commands print little; a flood is guest code, not an answer, and a
        // caller that needs all of it is told it was cut.
        if (stdout.length + c.text.length > maxRunChars) overflow = true;
        else stdout += c.text;
      },
    });

    return { code: result.exitCode, stdout, overflow };
  }

  /** Send a file request again when the control plane, not the file, was the problem. */
  async function again<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (cause) {
        const transient =
          cause instanceof SandboxError ? cause.retryable : cause instanceof TypeError;

        if (!transient || attempt === 2) throw cause;
        await sleep(250 * (attempt + 1));
      }
    }
  }

  const missing = (id: string, path: string, cause?: unknown) =>
    new SandboxError(`No such file: ${path}`, {
      code: "file_not_found",
      provider,
      sandboxId: id,
      cause,
    });

  /** The sandbox's key and labels, or undefined when it has no marker (not the SDK's). Guest code
   * can rewrite the file, so only a small regular file is read, and briefly. */
  async function readMarker(id: string): Promise<Metadata | undefined> {
    const m = quote(marker);

    const { code, stdout } = await run(
      id,
      `[ -f ${m} ] && [ ! -L ${m} ] || exit 3; timeout 5 head -c 65536 -- ${m}`,
    );

    if (code === 3) return undefined;

    if (code !== 0)
      throw new SandboxError(`Offbox sandbox ${id}'s marker could not be read`, {
        code: "unavailable",
        provider,
        sandboxId: id,
        retryable: true,
      });

    return metadata(stdout);
  }

  /** A keyed workspace found asleep, woken to read its marker; put back to sleep unless it holds
   * the key. */
  async function wakeAndRead(ws: Workspace, key: string): Promise<SandboxInfo | undefined> {
    await api.start(ws.id);
    const ready = await waitFor(ws.id, awake);
    let data: Metadata | undefined;

    try {
      data = await readMarker(ws.id);
    } catch (cause) {
      // Unread is not a mismatch: answering "absent" would let the caller make a second sandbox
      // for the key. Put the machine back to sleep and report the failure.
      await api.sleep(ws.id).catch(() => {});
      throw cause;
    }

    if (data?.key === key && data.labels["sandbox-sdk"] === "1") {
      owned.set(ws.id, data);

      return info(ready, data);
    }

    await api.sleep(ws.id).catch(() => {});

    return undefined;
  }

  /** Wait until a destroyed workspace reads `destroyed` or is gone, for at most 30 s (or the ready
   * timeout, if shorter). Unconfirmed
   * by then, the destroy is reported as failed and retryable: success would drop the caller's
   * record of a machine that may still be on. */
  async function destroyed(id: string) {
    const window = Math.min(30_000, config.readyTimeoutMs);
    const deadline = Date.now() + window;
    let last = "not read";

    for (let delay = 100; Date.now() < deadline; delay = Math.min(1000, delay * 2)) {
      const ws = await api.get(id).catch((cause: unknown) => {
        if (cause instanceof SandboxError && cause.code === "not_found") return undefined;

        return null;
      });

      if (ws === undefined || ws?.status === "destroyed") return;

      if (ws) last = ws.status;
      await sleep(delay);
    }

    throw new SandboxError(
      `Offbox accepted the destroy of ${id}, but it was not confirmed gone in ${Math.round(window / 1000)} s (${last}). Destroy it again.`,
      { code: "unavailable", provider, sandboxId: id, retryable: true },
    );
  }

  /** Create a workspace. Offbox has no idempotency key, so when the answer is lost the workspace is
   * looked up by its name, which this call chose: found, it is used; surely absent, the failure
   * stands and may be retried; unknown, the outcome is unknown and must not be retried. */
  async function createOnce(body: CreateBody): Promise<Workspace> {
    try {
      return await api.create(body);
    } catch (cause) {
      const lost =
        cause instanceof SandboxError &&
        (cause.code === "outcome_unknown" || cause.code === "unavailable");

      if (!lost) throw cause;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const ws = await api.get(body.name);

          if (!gone(ws)) return ws;
          break;
        } catch (lookup) {
          if (lookup instanceof SandboxError && lookup.code === "not_found") throw cause;
          await sleep(250 * (attempt + 1));
        }
      }

      throw new SandboxError(
        `Offbox did not answer the create of ${body.name}, and it could not be looked up. It may exist; list before creating again.`,
        { code: "outcome_unknown", provider, cause },
      );
    }
  }

  async function forget(id: string) {
    for (const k of shares.keys()) if (k.startsWith(`${id}:`)) shares.delete(k);
  }

  const self: OffboxProvider = {
    name: provider,
    keyMode: "best-effort",
    capabilities: new Set(["pause", "size", "snapshot", "snapshot-delete"] as const),
    readsMetadataOnlyWhenRunning: true,
    recordsSecretNames: true,

    async create(input) {
      if (input.network !== undefined && input.network !== "all")
        throw new SandboxError("Offbox machines always have outbound internet access", {
          code: "unsupported",
          provider,
        });

      if (input.timeoutMs !== undefined)
        throw new SandboxError("Offbox has no hard sandbox lifetime; idle machines sleep instead", {
          code: "unsupported",
          provider,
        });

      // A machine from a snapshot takes the snapshot's image; naming another is refused.
      const spec: CreateBody["spec"] =
        input.from === undefined
          ? { image: config.image, agent: { kind: "claude" } }
          : { agent: { kind: "claude" } };

      if (input.size !== undefined) Object.assign(spec, size(input.size));

      if (input.env && Object.keys(input.env).length) spec.env = input.env;

      // An idle machine sleeps, with its memory; the next command or request wakes it.
      if (input.idleTimeoutMs !== undefined)
        spec.idle_timeout_seconds = Math.max(1, Math.ceil(input.idleTimeoutMs / 1000));

      const body: CreateBody = { name: workspaceName(input.key), project: config.project, spec };

      if (config.pool) body.pool = config.pool;

      // The machine boots cold from the snapshot's disk, in its shape unless a size is given.
      if (input.from !== undefined) body.snapshot = input.from;

      const ws = await createOnce(body);

      names.set(ws.id, ws.name);

      try {
        const ready = await waitFor(ws.id, awake, input.signal);

        const data: Metadata = {
          version: 1,
          key: input.key,
          labels: { ...input.labels, "sandbox-sdk": "1" },
        };

        // The secret names go first: once the marker is there another client can find the
        // sandbox, and its first command must already know which values to redact. Each file is
        // written beside its target and renamed over it, so neither is ever read half written.
        const write = (path: string, text: string) =>
          `printf %s ${quote(text)} > ${quote(`${path}.tmp`)} && mv -f ${quote(`${path}.tmp`)} ${quote(path)}`;

        const { code } = await run(
          ws.id,
          `sudo install -d -o "$(id -u)" -g "$(id -g)" /workspace && mkdir -p /tmp/.sandbox-sdk && ${write(secretNamesPath, JSON.stringify(input.secretNames ?? []))} && ${write(marker, JSON.stringify(data))}`,
        );

        // The core's default working directory is /workspace, as on the other adapters.
        if (code !== 0)
          throw new Error("Offbox workspace directory or ownership marker could not be written");

        owned.set(ws.id, data);

        return info(ready, data);
      } catch (cause) {
        // A machine left behind costs money: try the destroy a few times.
        for (let i = 0; i < 5; i++) {
          try {
            await self.destroy(ws.id);
            break;
          } catch {
            await sleep(1000 * (i + 1));
          }
        }

        throw cause;
      }
    },

    async find(key) {
      const prefix = keyedPrefix(key);
      const candidates = (await api.list()).filter((ws) => ws.name.startsWith(prefix) && !gone(ws));

      for (const ws of candidates) {
        names.set(ws.id, ws.name);
        const data = owned.get(ws.id) ?? (awake(ws) ? await readMarker(ws.id) : undefined);

        if (data?.key === key && data.labels["sandbox-sdk"] === "1") {
          owned.set(ws.id, data);

          return info(ws, data);
        }
      }

      // Only a sleeping machine's marker is left unread: wake those that may hold the key.
      for (const ws of candidates) {
        if (!asleep(ws) || owned.has(ws.id)) continue;
        const found = await wakeAndRead(ws, key);

        if (found) return found;
      }

      return undefined;
    },

    async connect(id) {
      const ws = await api.get(id);

      if (gone(ws))
        throw new SandboxError(`Offbox sandbox ${id} was not found. It has been destroyed.`, {
          code: "not_found",
          provider,
          sandboxId: id,
        });
      names.set(id, ws.name);
      const data = owned.get(id) ?? (awake(ws) ? await readMarker(id) : undefined);

      if (awake(ws) && !data)
        throw new SandboxError(`Offbox workspace ${ws.name} is not a Sandbox SDK sandbox`, {
          code: "not_found",
          provider,
          sandboxId: id,
        });

      if (data) owned.set(id, data);

      return info(ws, data ?? { version: 1, labels: {} });
    },

    async list(labels) {
      const result: SandboxInfo[] = [];

      for (const ws of await api.list()) {
        if (gone(ws)) continue;
        names.set(ws.id, ws.name);
        let data = owned.get(ws.id);

        // A marker that can't be read fails the listing: dropping the sandbox would hide it from reaping.
        if (!data && awake(ws)) data = await readMarker(ws.id);

        // A sandbox whose ownership cannot be proven is never listed, so never reaped.
        if (!data || data.labels["sandbox-sdk"] !== "1") continue;

        if (Object.entries(labels).every(([k, v]) => data.labels[k] === v))
          result.push(info(ws, data));
      }

      return result;
    },

    async destroy(id) {
      await forget(id);

      try {
        await api.destroy(id);
        // Offbox acknowledges a destroy (202) and tears the machine down in about a second:
        // resolve once it is gone, so a caller that looks right after sees it gone.
        await destroyed(id);
      } catch (cause) {
        if (!(cause instanceof SandboxError && cause.code === "not_found")) throw cause;
      }

      names.delete(id);
      owned.delete(id);
    },

    close: forget,

    native(id) {
      const name = names.get(id);

      if (!name)
        throw new SandboxError("Sandbox client is detached. Connect first.", {
          code: "not_found",
          provider,
          sandboxId: id,
        });

      return { workspaceId: id, name };
    },

    exec: (id, input) => execute(id, input),

    files: {
      writeSupportsMode: true,
      writeCreatesParents: true,
      listOrder: "name",
      async read(id, path) {
        try {
          return await again(() => api.readFile(id, path));
        } catch (cause) {
          if (cause instanceof SandboxError && cause.code === "not_found")
            throw missing(id, path, cause);
          throw cause;
        }
      },
      write: (id, path, data, settings) =>
        again(() => api.writeFile(id, path, data, settings?.mode)),
      async list(id, path) {
        const p = quote(path);

        const { code, stdout, overflow } = await run(
          id,
          `[ -d ${p} ] || exit 44; find ${p}/ -mindepth 1 -maxdepth 1 -printf ${quote(findFormat)}`,
        );

        if (code === 44) throw missing(id, path);

        if (code !== 0) throw new Error(`Offbox list failed: ${path}`);

        // A cut listing would be returned as complete, its last entry perhaps half a name.
        if (overflow)
          throw new SandboxError(
            `Directory listing of ${path} is over ${maxRunChars >> 20} MiB. List it with a command (find) instead.`,
            { code: "invalid_argument", provider, sandboxId: id },
          );
        const dir = path.replace(/\/$/, "");

        return stdout
          .split("\0")
          .filter(Boolean)
          .map((entry) => {
            const [type, size, mtime, mode, ...name] = entry.split("\t");

            return fileInfo(`${dir}/${name.join("\t")}`, type!, size!, mtime!, mode!);
          })
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      },
      async stat(id, path) {
        const p = quote(path);

        const { code, stdout } = await run(
          id,
          `[ -e ${p} ] || [ -L ${p} ] || exit 44; stat --printf=${quote(statFormat)} -- ${p}`,
        );

        if (code === 44) throw missing(id, path);
        const [type, size, mtime, mode] = stdout.trimEnd().split("\t");

        if (code !== 0 || mode === undefined) throw new Error(`Offbox stat failed: ${path}`);

        return fileInfo(path, type!, size!, mtime!, mode);
      },
      async mkdir(id, path) {
        const { code } = await run(id, `mkdir -p -- ${quote(path)}`);

        if (code !== 0) throw new Error(`Offbox mkdir failed: ${path}`);
      },
      async remove(id, path, opts) {
        const p = quote(path);

        const { code } = await run(
          id,
          `[ -e ${p} ] || [ -L ${p} ] || exit 44; ${opts.recursive ? `rm -rf -- ${p}` : `if [ -d ${p} ] && [ ! -L ${p} ]; then rmdir -- ${p}; else rm -f -- ${p}; fi`}`,
        );

        if (code === 44) throw missing(id, path);

        if (code !== 0) throw new Error(`Offbox remove failed: ${path}`);
      },
    },

    // Making a share link revokes the port's previous one, so one is made per port and reused
    // until a minute before it expires; callers waiting on one being made share it.
    previewUrl(id, port) {
      const k = `${id}:${port}`;
      const cached = shares.get(k);

      if (cached && (cached.expiresAt === undefined || Date.now() < cached.expiresAt - 60_000))
        return cached.access;

      const entry: Share = {
        access: api.share(id, port).then(async (made) => {
          const expiresAt = Date.parse(made.expires_at);

          if (!Number.isNaN(expiresAt)) entry.expiresAt = expiresAt;

          return redeemShare(made.url);
        }),
      };

      shares.set(k, entry);
      entry.access.catch(() => {
        if (shares.get(k) === entry) shares.delete(k);
      });

      return entry.access;
    },

    async pause(id) {
      await forget(id);
      await api.sleep(id);
      await waitFor(id, asleep);
    },

    async resume(id) {
      await api.start(id);
      await waitFor(id, awake);
    },

    isStopped: async (id) => asleep(await api.get(id)),

    async snapshot(id, settings) {
      if (settings?.expiresInMs)
        throw new SandboxError(
          "Offbox keeps snapshots until you delete them. Omit expiresInMs, or pass 0.",
          { code: "unsupported", provider, sandboxId: id },
        );
      const name = `sb-snap-${random(12)}`;
      let snap: Snapshot;

      try {
        snap = await api.takeSnapshot(id, name);
      } catch (cause) {
        // The answer was lost, not the snapshot: it is found by the name this call gave it.
        if (!(cause instanceof SandboxError) || (!cause.retryable && !isUnknown(cause)))
          throw cause;

        try {
          snap = await settle(() => api.snapshot(name), cause);
        } catch (lookup) {
          // Not found means it was never made; anything else leaves it possibly made, under this name.
          if (notFound(lookup)) throw cause;
          throw new SandboxError(
            `Offbox did not answer the snapshot of ${id}, and ${name} could not be looked up. It may exist; delete it with deleteSnapshot("${name}").`,
            { code: "outcome_unknown", provider, sandboxId: id, cause: lookup },
          );
        }
      }

      // A copy longer than the server waits comes back pending: follow it, for at most ten minutes.
      const deadline = Date.now() + 600_000;

      try {
        while (snap.state === "pending" && Date.now() < deadline) {
          await sleep(500);
          snap = await settle(() => api.snapshot(snap.id));
        }
      } catch (cause) {
        // Unfollowed, it may still become ready and be kept unseen: delete it, and if that can't
        // be confirmed, name it so the caller can.
        const removed = await api.deleteSnapshot(snap.id).then(() => true, notFound);

        throw new SandboxError(
          removed
            ? `Offbox snapshot ${name} of ${id} could not be followed, and was deleted.`
            : `Offbox snapshot ${name} (${snap.id}) of ${id} could not be followed or deleted. Delete it with deleteSnapshot("${snap.id}").`,
          { code: "unavailable", provider, sandboxId: id, retryable: removed, cause },
        );
      }

      if (snap.state !== "ready") {
        // One given up on while pending would be kept, unseen, until someone deletes it.
        if (snap.state === "pending") await api.deleteSnapshot(snap.id).catch(() => {});
        throw new SandboxError(`Offbox snapshot of ${id} ${snap.state}: ${snap.message ?? ""}`, {
          code: snap.state === "pending" ? "timeout" : "provider",
          provider,
          sandboxId: id,
        });
      }

      return { id: snap.id };
    },

    async deleteSnapshot(snapshotId) {
      try {
        await api.deleteSnapshot(snapshotId);

        return true;
      } catch (cause) {
        if (cause instanceof SandboxError && cause.code === "not_found") return false;
        throw cause;
      }
    },
  };

  return self;
}
