import { posix } from "node:path";
import type { Provider, Preview, NativeProcess } from "./provider.js";
import type { Files } from "./files.js";
import { encodeChunk, decodePage, decodePrefixWindow } from "./logs.js";
import { parseLineCursor, parseProcessRecord, parseRestartRecord } from "./core/process-records.js";
import { SandboxError, invalid, isNotFound, waitDeadlineErrors, type Redactor } from "./errors.js";
import { setLongTimeout, withRetry } from "./retry.js";
import { defaults, pathOf, chunkRedactor } from "./run.js";
import { isString } from "./shared/narrow.js";
import { quote } from "./shared/shell.js";
import {
  detachedLaunchScript,
  logPageScript,
  maxLeftMarkerBytes,
  maxSecretLineBytes,
  recordExit,
  recordSetupScript,
  redactionSedScript,
  secretLinesText,
  supervisorScript,
} from "./shell/process-records.js";

export { waitDeadlineErrors };

/** A stable process name for a command: its program name plus a short FNV-1a hash of the full command. */
export function defaultProcessName(command: string): string {
  let hash = 0x811c9dc5;

  for (let index = 0; index < command.length; index++)
    hash = Math.imul(hash ^ command.charCodeAt(index), 0x01000193) >>> 0;

  const program =
    (command.trim().split(/\s+/)[0] ?? "")
      .split("/")
      .pop()
      ?.replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 48) || "process";

  return `${program}-${hash.toString(16).padStart(8, "0")}`;
}

export type Readiness =
  | { port: number; from?: "preview" | "sandbox" }
  | { http: { port: number; path?: string }; from?: "preview" | "sandbox" }
  | { log: RegExp };

/** `name` defaults to a stable name derived from the command, so the same command always maps to the same process. */
export interface StartOptions {
  name?: string;
  cwd?: string;
  env?: Record<string, string>;
  ready?: Readiness;
  readyTimeoutMs?: number;
  /** Abort startup or readiness wait. Stops this launch before rejecting with `aborted`.
   * A failed stop rejects with `outcome_unknown` instead. */
  signal?: AbortSignal;
}

export interface ProcessInfo {
  name: string;
  command: string;
  status: "starting" | "running" | "exited" | "failed";
  pid: number;
  ports: number[];
  startedAt: number;
  exitCode: number | null;
}

interface StreamLaunch {
  exit?: Pick<ProcessInfo, "exitCode" | "status">;
}

export interface ProcessHandle {
  readonly name: string;
  readonly url?: string;
  readonly ready: boolean;
  readonly status: ProcessInfo["status"];
  logs(options?: {
    after?: string;
    maxBytes?: number;
  }): Promise<{ text: string; nextCursor: string; truncated: boolean }>;
  lines(options?: {
    after?: string;
  }): AsyncIterable<{ text: string; stream: "stdout" | "stderr"; cursor: string }>;
  stop(options?: { graceMs?: number }): Promise<void>;
  restart(): Promise<void>;
  /**
   * Resolves `{ exitCode, signal }` once the process exits. Throws `timeout` after `timeoutMs`
   * (default 30 minutes) or `aborted` when `signal` fires; the process keeps running either way.
   */
  wait(options?: WaitOptions): Promise<{ exitCode: number | null; signal: string | null }>;
}

export interface WaitOptions {
  /** How long to wait for the exit before throwing `timeout`. Default: 30 minutes. */
  timeoutMs?: number;
  /** Stops waiting with an `aborted` error. The process is not stopped. */
  signal?: AbortSignal;
}

/** The default {@link ProcessHandle.wait} deadline. */
export const defaultWaitTimeoutMs = 30 * 60_000;
const waitPollMs = { first: 25, max: 1000 };

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves after `ms`, or as soon as `signal` fires. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    let cancelTimer: (() => void) | undefined;

    const done = () => {
      cancelTimer?.();
      signal?.removeEventListener("abort", done);
      resolve();
    };

    cancelTimer = setLongTimeout(done, ms);

    signal?.addEventListener("abort", done, { once: true });

    if (signal?.aborted) done();
  });
}

// A delayed wait can arrive between launches, or its exit write can still be
// in flight when a replacement starts. Serialize that write with record setup
// across handles, without holding the lock while waiting for readiness or exit.
const streamWrites = new Map<string, Promise<void>>();

async function updateStreamRecord(key: string, write: () => Promise<void>) {
  const previous = streamWrites.get(key) ?? Promise.resolve();
  const current = previous.then(write, write);
  streamWrites.set(key, current);

  try {
    await current;
  } finally {
    if (streamWrites.get(key) === current) streamWrites.delete(key);
  }
}

// Stream providers lack an atomic guest lock, so handles in the same runtime share reservations
// keyed by provider instance and sandbox id.
const streamReservations = new WeakMap<Provider, Map<string, Set<string>>>();

function reserveStreamName(
  provider: Provider,
  sandboxId: string,
  name: string,
): (() => void) | null {
  let bySandbox = streamReservations.get(provider);

  if (!bySandbox) {
    bySandbox = new Map();
    streamReservations.set(provider, bySandbox);
  }

  let names = bySandbox.get(sandboxId);

  if (!names) {
    names = new Set();
    bySandbox.set(sandboxId, names);
  }

  if (names.has(name)) return null;
  names.add(name);

  return () => {
    names.delete(name);

    if (names.size === 0) bySandbox.delete(sandboxId);
  };
}

export function makeProcesses(
  provider: Provider,
  id: string,
  files: Files,
  redactor: Redactor,
  env: Record<string, string>,
) {
  const root = provider.processRecordRoot ?? "/tmp/.sandbox-sdk/procs";
  const native = new Map<string, { launchId: string; hook: NativeProcess }>();
  const handles = new Map<string, ProcessHandle | "exited" | "failed">();
  // Stream providers run commands without a guest shell, so the core keeps their records with file calls.
  const streams = provider.processMode === "stream";

  const safe = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      throw redactor.error(error, provider.name, id);
    }
  };

  const nameOf = (name: string) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name))
      invalid("Process name must contain 1–128 letters, numbers, hyphens or underscores");

    return `${root}/${name}`;
  };

  const exec = (
    command: string,
    processEnv: Record<string, string> = {},
    stdin?: string,
    onStdout: (text: string) => void = () => {},
  ) =>
    provider.exec(id, {
      command,
      stdin,
      cwd: "/workspace",
      env: { ...env, ...processEnv, ...defaults },
      timeoutMs: 10_000,
      onChunk(chunk) {
        if (chunk.stream === "stdout") onStdout(chunk.text);
      },
    });

  // Without a native range read, read the whole log and keep the requested window.
  async function readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    if (provider.files.readRange) return provider.files.readRange(id, path, { offset, length });
    const bytes = await provider.files.read(id, path);

    return bytes.subarray(offset, offset + length);
  }

  // Some adapters report a missing path as a generic provider error; a stat confirms it.
  async function isAbsent(error: SandboxError, path: string): Promise<boolean> {
    if (isNotFound(error)) return true;

    return error.code === "provider" && !(await files.exists(path));
  }

  async function exitCode(dir: string): Promise<number | null> {
    try {
      return Number(await files.read(`${dir}/exit`));
    } catch (error) {
      if (error instanceof SandboxError && (await isAbsent(error, `${dir}/exit`))) return null;
      throw error;
    }
  }

  async function info(name: string): Promise<ProcessInfo> {
    return (await readProcess(name)).current;
  }

  async function readProcess(name: string) {
    const dir = nameOf(name);

    const [record, exit, pid] = await Promise.all([
      files.read(`${dir}/spec.json`),
      exitCode(dir),
      files.read(`${dir}/pid`),
    ]);

    const spec = parseProcessRecord(record);

    const current: ProcessInfo = {
      name,
      command: redactor.text(spec.command),
      status: exit === null ? "running" : exit === 0 ? "exited" : "failed",
      pid: Number(pid),
      ports: spec.port === undefined ? [] : [spec.port],
      startedAt: spec.startedAt,
      exitCode: exit,
    };

    return { current, launchId: spec.launchId };
  }

  async function preview(
    port: number,
    options: { path?: string; waitMs?: number } = {},
  ): Promise<Preview> {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      invalid("Port must be between 1 and 65535");
    // Copy the provider's result: some adapters cache it, and a path must not leak into later calls.
    const access = { ...(await provider.previewUrl(id, port)) };

    if (options.path) {
      const base = new URL(access.url);
      const target = new URL(options.path, base);

      // An absolute or protocol-relative path would hand the provider's headers to another host.
      if (target.origin !== base.origin) invalid("Preview path must stay on the preview's origin");

      // A provider that authenticates by query string (Maritime's `?token=`) keeps it on every path, and
      // a caller parameter of the same name never replaces it.
      for (const name of new Set(base.searchParams.keys())) {
        target.searchParams.delete(name);

        for (const value of base.searchParams.getAll(name)) target.searchParams.append(name, value);
      }

      access.url = target.toString();
    }

    if (options.waitMs !== undefined) {
      const end = Date.now() + options.waitMs;

      do {
        try {
          let url = access.url;
          const origin = new URL(url).origin;
          const headers = new Headers(access.headers);
          const cookies = new Map<string, string>();

          const remember = (pair: string) => {
            const value = pair.split(";")[0]?.trim() ?? "";
            const split = value.indexOf("=");

            if (split > 0) cookies.set(value.slice(0, split), value);
          };

          for (const pair of (headers.get("cookie") ?? "").split(";")) remember(pair);

          for (let redirect = 0; redirect < 5; redirect++) {
            const response = await fetch(url, {
              headers,
              redirect: "manual",
              signal: AbortSignal.timeout(Math.max(1, Math.min(1000, end - Date.now()))),
            });

            await response.body?.cancel();

            if (response.ok) return access;
            const location = response.headers.get("location");

            if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
            const next = new URL(location, url);

            // Provider credentials and auth cookies never follow another origin.
            if (next.origin !== origin) break;

            for (const cookie of response.headers.getSetCookie()) remember(cookie);

            if (cookies.size) headers.set("cookie", [...cookies.values()].join("; "));
            url = next.toString();

            if (Date.now() >= end) break;
          }
        } catch {
          // A refused or timed-out request means the port is not answering yet; poll again.
        }

        if (Date.now() >= end) break;
        await delay(Math.min(50, Math.max(1, end - Date.now())));
      } while (Date.now() <= end);

      throw new SandboxError(
        `Preview failed. Port ${port} did not answer. Check the process and its logs.`,
        { code: "port_not_ready" },
      );
    }

    return access;
  }

  function process(name: string): ProcessHandle {
    const dir = nameOf(name);
    const existing = handles.get(name);

    if (existing && !isString(existing)) return existing;
    let status: ProcessInfo["status"] = existing ?? "starting";
    let url: string | undefined;
    let ready = false;
    let launch: (() => Promise<void>) | undefined;
    // A restart reuses the handle. Keep pending operations bound to the launch they observed.
    let streamLaunch: StreamLaunch = {};

    // A fresh lookup keeps the last known status but must resolve the current launch by name.
    function finishStream(code: number) {
      status = code === 0 ? "exited" : "failed";
      streamLaunch.exit = { exitCode: code, status };

      if (handles.get(name) !== handle) return;
      native.delete(name);
      handles.set(name, status);
    }

    async function readEvents(options: { after?: string; maxBytes?: number } = {}) {
      const position = parseLineCursor(options.after).offset;

      const requested = position === undefined ? undefined : Number(position),
        max = options.maxBytes ?? 16384;

      if (
        (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 0)) ||
        !Number.isSafeInteger(max) ||
        max < 1 ||
        max > 1_048_576
      )
        invalid("Invalid log cursor or maxBytes");

      // A page includes a record-sized lookbehind/lookahead, never the full log.
      const budget = Math.min(max, 65_536),
        lookaround = 32_770;

      let base: number, start: number, size: number, bytes: Uint8Array;

      if (streams) {
        status = (await info(name)).status;
        base = Number(await files.read(`${dir}/base`));
        size = (await files.stat(`${dir}/out.log`)).size;
        start = Math.max(0, (requested ?? base) - base - lookaround);
        bytes = await readRange(`${dir}/out.log`, start, budget + lookaround * 2);
      } else {
        let wire = "";

        const result = await provider.exec(id, {
          command: logPageScript({
            dir,
            after: requested,
            lookbehind: lookaround,
            length: budget + lookaround * 2,
          }),
          cwd: "/workspace",
          env: { ...env, ...defaults },
          timeoutMs: 10_000,
          onChunk(chunk) {
            if (chunk.stream === "stdout") {
              wire += chunk.text;
              const separator = wire.indexOf("\0");

              if (separator >= 0 && Buffer.byteLength(wire.slice(separator + 1)) > 262_144)
                invalid("Oversized log page");
            }
          },
        });

        if (result.exitCode === recordExit.missing)
          throw new SandboxError(
            "Process record not found. This process has not been started. Check the process name.",
            { code: "file_not_found" },
          );

        if (result.timedOut || result.exitCode !== 0)
          throw new SandboxError("Log range read failed. Retry the log request.", {
            code: "provider",
          });
        const separator = wire.indexOf("\0");

        if (separator < 0) invalid("Invalid process record");
        // Validated only: a page from a corrupt record must fail like info() does.
        parseProcessRecord(wire.slice(0, separator));
        const newline = wire.indexOf("\n", separator + 1);
        const header = wire.slice(separator + 1, newline).split(" ");
        base = Number(header[0]);
        start = Number(header[1]);
        size = Number(header[2]);
        const code = header[3];

        if (code !== "running" && (code === undefined || !Number.isInteger(Number(code))))
          invalid("Invalid remote process status");
        status = code === "running" ? "running" : Number(code) === 0 ? "exited" : "failed";

        if (
          newline < 0 ||
          ![base, start, size].every((value) => Number.isSafeInteger(value) && value >= 0)
        )
          invalid("Invalid remote log page");
        bytes = Buffer.from(wire.slice(newline + 1), "base64");
      }

      const after = Math.max(base, requested ?? base);
      const relOffset = Math.max(0, after - base - start);

      const decoded = decodePage(
        bytes,
        relOffset,
        budget,
        base + start,
        start + bytes.length < size,
      );

      const offset = base + start + decoded.offset;
      const contextWindow = Math.min(16_384, Math.max(256, redactor.maxLength));

      // Decode bounded lookbehind (including any partial record ending at relOffset) and lookahead
      // from the already-fetched buffer so secrets spanning page or line boundaries are still scrubbed.
      const beforeText = relOffset > 0 ? decodePrefixWindow(bytes, relOffset, contextWindow) : "";

      const afterText =
        decoded.offset < bytes.length
          ? decodePage(
              bytes,
              decoded.offset,
              contextWindow,
              base + start,
              start + bytes.length < size,
            )
              .events.map((event) => event.text)
              .join("")
              .slice(0, contextWindow)
          : "";

      return {
        events: decoded.events,
        beforeText,
        afterText,
        nextCursor: String(offset),
        truncated: (requested ?? base) < base || offset < base + size,
      };
    }

    const handle: ProcessHandle = {
      name,
      get status() {
        return status;
      },
      get url() {
        return url;
      },
      get ready() {
        return ready;
      },
      logs: (options = {}) =>
        safe(async () => {
          const page = await readEvents(options);
          const pageText = page.events.map((event) => event.text).join("");

          return {
            text: redactor.redactWindow(page.beforeText, pageText, page.afterText),
            nextCursor: page.nextCursor,
            truncated: page.truncated,
          };
        }),
      async *lines(options = {}) {
        const position = parseLineCursor(options.after);
        let cursor = position.offset;
        const pending = position.pending;
        const recent = { stdout: "", stderr: "" };
        const contextWindow = Math.min(16_384, Math.max(256, redactor.maxLength));

        const remember = (stream: "stdout" | "stderr", raw: string) => {
          const next = recent[stream] + raw;
          recent[stream] =
            next.length > contextWindow ? next.slice(next.length - contextWindow) : next;
        };

        const clampPending = (stream: "stdout" | "stderr", value: string) => {
          const scrubbed = redactor.redactWindow(recent[stream], value, "");

          if (Buffer.byteLength(scrubbed) <= 65_536) return scrubbed;
          const tail = Buffer.from(scrubbed).subarray(-65_510);
          let start = 0;

          while (((tail[start] ?? 0) & 0xc0) === 0x80) start++;

          return "[line truncated]" + tail.subarray(start).toString();
        };

        const checkpoint = (offset: string) =>
          JSON.stringify({
            v: 1,
            offset,
            stdout: clampPending("stdout", pending.stdout),
            stderr: clampPending("stderr", pending.stderr),
          });

        do {
          const page = await safe(() => readEvents({ after: cursor, maxBytes: 1_048_576 }));
          cursor = page.nextCursor;

          if (!recent.stdout && !recent.stderr && page.beforeText) {
            remember("stdout", page.beforeText);
            remember("stderr", page.beforeText);
          }

          for (let index = 0; index < page.events.length; index++) {
            const event = page.events[index];

            if (!event) continue;
            pending[event.stream] += event.text;

            if (Buffer.byteLength(pending[event.stream]) > 65_536) {
              pending[event.stream] = clampPending(event.stream, pending[event.stream]);
            }

            if (pending[event.stream].endsWith("\n")) {
              const rawLine = pending[event.stream].slice(0, -1);
              let lookahead = "\n";

              for (let nextIndex = index + 1; nextIndex < page.events.length; nextIndex++) {
                const nextEvent = page.events[nextIndex];

                if (nextEvent?.stream !== event.stream) continue;
                lookahead += nextEvent.text;

                if (lookahead.length >= contextWindow) break;
              }

              if (lookahead.length < contextWindow && page.afterText)
                lookahead += page.afterText.slice(0, contextWindow - lookahead.length);
              const text = redactor.redactWindow(recent[event.stream], rawLine, lookahead);
              remember(event.stream, pending[event.stream]);
              pending[event.stream] = "";
              yield { text, stream: event.stream, cursor: checkpoint(event.cursor) };
            }
          }

          if (!page.truncated && status !== "running" && status !== "starting") {
            for (const stream of ["stdout", "stderr"] satisfies ("stdout" | "stderr")[])
              if (pending[stream]) {
                const text = redactor.redactWindow(recent[stream], pending[stream], page.afterText);
                remember(stream, pending[stream]);
                pending[stream] = "";
                yield { text, stream, cursor: checkpoint(cursor) };
              }

            break;
          }

          if (!page.truncated) await delay(25);
        } while (true);
      },
      stop: (options = {}) =>
        safe(async () => {
          if (streamLaunch.exit) {
            ready = false;

            return;
          }

          const stopping = streamLaunch;
          let { current, launchId } = await readProcess(name);

          // pid 0 with no exit: a start is between setup and launch. Give its launcher a moment to
          // record the pid so the kill below reaches it; a launcher that runs later sees the exit.
          for (
            let waited = 0;
            current.exitCode === null && current.pid === 0 && !native.get(name) && waited < 2000;
            waited += 100
          ) {
            await delay(100);
            ({ current, launchId } = await readProcess(name));
          }

          if (streamLaunch !== stopping || streamLaunch.exit) return;
          status = current.status;

          if (current.exitCode !== null) {
            if (streams) finishStream(current.exitCode);
            await provider.files
              .remove(id, `${dir}/redact.sed`, { recursive: false })
              .catch(() => {});
            await provider.files
              .remove(id, `${dir}/redact.txt`, { recursive: false })
              .catch(() => {});

            if (streamLaunch === stopping) ready = false;

            return;
          }

          const cached = native.get(name);
          const hook = cached && cached.launchId === launchId ? cached.hook : undefined;

          // A replacement can start during the grace period, even with the same command and pid.
          const replaced = async () =>
            parseProcessRecord(await files.read(`${dir}/spec.json`)).launchId !== launchId;

          if (hook) await hook.stop({ graceMs: options.graceMs ?? 1000 });
          // pid 0: no launcher recorded a process, so there is no group to signal.
          else if (current.pid > 0) {
            const term = await exec(`kill -TERM -${current.pid} || true`);

            if (term.timedOut || term.exitCode !== 0)
              throw new SandboxError(
                `Process stop outcome unknown. Could not confirm SIGTERM for ${name} (pid ${current.pid}). Check whether it is still running before retrying.`,
                { code: "outcome_unknown" },
              );

            await delay(options.graceMs ?? 1000);

            if (streams && (await replaced())) return;
            const killed = await exec(`kill -KILL -${current.pid} || true`);

            if (killed.timedOut || killed.exitCode !== 0)
              throw new SandboxError(
                `Process stop outcome unknown. Could not confirm SIGKILL for ${name} (pid ${current.pid}). Check whether it is still running before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          if (streams) {
            await updateStreamRecord(JSON.stringify([provider.name, id, dir]), async () => {
              if (await replaced()) return;
              const code = await exitCode(dir);

              if (code === null) await files.write(`${dir}/exit`, "143");

              finishStream(code ?? 143);
            });
          } else if (!(await files.exists(`${dir}/exit`))) await files.write(`${dir}/exit`, "143");
          await provider.files
            .remove(id, `${dir}/redact.sed`, { recursive: false })
            .catch(() => {});
          await provider.files
            .remove(id, `${dir}/redact.txt`, { recursive: false })
            .catch(() => {});

          if (!streams) status = "exited";

          if (streamLaunch === stopping) ready = false;
        }),
      restart: () =>
        safe(async () => {
          await handle.stop();

          if (!launch) {
            const current = await info(name);
            const record = parseRestartRecord(await files.read(`${dir}/restart.json`), name);

            // A reattached handle must follow its own explicit restart.
            if (streamLaunch.exit && current.exitCode !== null) handles.set(name, handle);
            await start(record.command ?? current.command, record.options);
          } else if (streams && provider.startProcess) {
            const release = reserveStreamName(provider, id, name);

            if (!release) invalid(`Process ${name} is already running`);

            try {
              if ((await files.exists(`${dir}/spec.json`)) && !(await files.exists(`${dir}/exit`)))
                invalid(`Process ${name} is already running`);

              await launch();
            } finally {
              release();
            }
          } else await launch();
        }),
      wait: (options = {}) => {
        const timeoutMs = options.timeoutMs ?? defaultWaitTimeoutMs;

        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
          invalid("wait timeoutMs must be a positive, finite number");

        const signal = options.signal;

        const makeAbortedError = () =>
          redactor.error(
            new SandboxError(
              `Process wait aborted. ${name} is still running. Call wait() again with a fresh signal, or stop() it.`,
              { code: "aborted" },
            ),
            provider.name,
            id,
          );

        const makeTimeoutError = () => {
          const error = redactor.error(
            new SandboxError(
              `Process wait timed out. ${name} did not exit within ${timeoutMs} ms and is still running. Call wait() again with a larger timeoutMs, or stop() it.`,
              { code: "timeout", retryable: true },
            ),
            provider.name,
            id,
          );

          waitDeadlineErrors.add(error);

          return error;
        };

        return new Promise((resolve, reject) => {
          let settled = false;
          let cancelTimer: (() => void) | undefined;

          const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;

            cancelTimer?.();
            signal?.removeEventListener("abort", onAbort);
            cb();
          };

          const onAbort = () => finish(() => reject(makeAbortedError()));

          if (signal?.aborted) {
            onAbort();

            return;
          }

          signal?.addEventListener("abort", onAbort, { once: true });
          cancelTimer = setLongTimeout(() => finish(() => reject(makeTimeoutError())), timeoutMs);

          const deadline = Date.now() + timeoutMs;

          void (async () => {
            try {
              const result = await safe(async () => {
                const waiting = streamLaunch;
                let pollMs = waitPollMs.first;

                while (!settled && !waiting.exit && !(await files.exists(`${dir}/exit`))) {
                  if (settled) return null;

                  const left = deadline - Date.now();

                  if (left <= 0) {
                    finish(() => reject(makeTimeoutError()));

                    return null;
                  }

                  await abortableDelay(Math.min(pollMs, left), signal);
                  pollMs = Math.min(pollMs * 2, waitPollMs.max);
                }

                if (settled) return null;

                const current = waiting.exit ?? (await info(name));

                if (settled) return null;

                if (streamLaunch === waiting && !waiting.exit) {
                  if (streams && current.exitCode !== null) finishStream(current.exitCode);
                  else status = current.status;
                }

                return {
                  exitCode: current.exitCode,
                  signal:
                    current.exitCode === 143
                      ? "SIGTERM"
                      : current.exitCode === 137
                        ? "SIGKILL"
                        : null,
                };
              });

              if (result !== null) finish(() => resolve(result));
            } catch (error) {
              finish(() => reject(error));
            }
          })();
        });
      },
    };

    handles.set(name, handle);
    // Private launch state stays outside the serializable record.
    controllers.set(handle, {
      state(value) {
        status = value;
      },
      access(value) {
        url = value;
      },
      ready(value) {
        ready = value;
      },
      launch(value) {
        launch = value;

        if (streamLaunch.exit) handles.set(name, handle);

        if (streams) streamLaunch = {};
      },
      finishStream,
    });

    return handle;
  }

  const controllers = new WeakMap<
    ProcessHandle,
    {
      state(status: ProcessInfo["status"]): void;
      access(url: string): void;
      ready(value: boolean): void;
      launch(fn: () => Promise<void>): void;
      finishStream(code: number): void;
    }
  >();

  async function start(command: string, input: StartOptions = {}): Promise<ProcessHandle> {
    const name = input.name ?? defaultProcessName(command);

    // Shell setup reserves the name in the guest. Stream records are separate file calls, so
    // two concurrent starts could both pass the running check before either writes spec.json.
    if (!streams || !provider.startProcess) return startRecord(command, input);

    const release = reserveStreamName(provider, id, name);

    if (!release) return safe(() => invalid(`Process ${name} is already running`));

    try {
      return await startRecord(command, input);
    } finally {
      release();
    }
  }

  function sandboxProbeCommand(port: number, httpPath: string | undefined): string {
    if (httpPath === undefined) {
      const py =
        'import socket,sys; s=socket.create_connection(("127.0.0.1",int(sys.argv[1])),1); s.close()';

      const js =
        'const s=require("net").connect({host:"127.0.0.1",port:+process.argv[1]});s.setTimeout(1000,()=>process.exit(1));s.on("connect",()=>{s.end();process.exit(0)});s.on("error",()=>process.exit(1))';

      return (
        `if command -v python3 >/dev/null 2>&1; then python3 -c ${quote(py)} ${port}; ` +
        `elif command -v node >/dev/null 2>&1; then node -e ${quote(js)} ${port}; ` +
        `elif command -v bash >/dev/null 2>&1; then bash -c 'exec 3<>/dev/tcp/127.0.0.1/$1' _ ${port}; ` +
        `elif command -v nc >/dev/null 2>&1; then nc -z 127.0.0.1 ${port}; ` +
        "else exit 127; fi"
      );
    }

    const target = new URL(httpPath, `http://127.0.0.1:${port}`).toString();

    const py =
      "import sys,urllib.parse as p,urllib.request as u\nclass R(u.HTTPRedirectHandler):\n def redirect_request(self,req,fp,code,msg,hdrs,newurl):\n  a,b=p.urlparse(req.full_url),p.urlparse(newurl)\n  return super().redirect_request(req,fp,code,msg,hdrs,newurl) if (a.scheme,a.netloc)==(b.scheme,b.netloc) else None\nop=u.build_opener(u.ProxyHandler({}),R)\ntry:\n r=op.open(sys.argv[1],timeout=1)\n sys.exit(0 if 200<=r.status<300 else 1)\nexcept Exception:\n sys.exit(1)";

    const js =
      'const base=new URL(process.argv[1]).origin;(async()=>{let u=process.argv[1];for(let i=0;i<5;i++){const r=await fetch(u,{redirect:"manual",signal:AbortSignal.timeout(1000)});await r.body?.cancel();if(r.ok)process.exit(0);const loc=r.headers.get("location");if(![301,302,303,307,308].includes(r.status)||!loc)process.exit(1);const n=new URL(loc,u);if(n.origin!==base)process.exit(1);u=n.toString();}process.exit(1);})().catch(()=>process.exit(1))';

    return (
      "unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY all_proxy ALL_PROXY; " +
      `if command -v python3 >/dev/null 2>&1; then python3 -c ${quote(py)} ${quote(target)}; ` +
      `elif command -v node >/dev/null 2>&1; then node -e ${quote(js)} ${quote(target)}; ` +
      `elif command -v curl >/dev/null 2>&1; then code=$(curl -sS --noproxy '*' --max-time 1 -o /dev/null -w '%{http_code}' ${quote(target)}) && [ "$code" -ge 200 ] && [ "$code" -lt 300 ]; ` +
      `elif command -v wget >/dev/null 2>&1; then wget --no-proxy -q --max-redirect=0 --timeout=1 -O /dev/null ${quote(target)}; ` +
      "else exit 127; fi"
    );
  }

  async function probeInsideSandbox(
    port: number,
    httpPath: string | undefined,
    remainingMs: number,
    signal: AbortSignal | undefined,
  ): Promise<"ready" | "not_ready" | "unsupported"> {
    try {
      const result = await provider.exec(id, {
        command: sandboxProbeCommand(port, httpPath),
        cwd: "/workspace",
        env: {
          ...env,
          ...defaults,
          http_proxy: "",
          HTTP_PROXY: "",
          https_proxy: "",
          HTTPS_PROXY: "",
          all_proxy: "",
          ALL_PROXY: "",
        },
        timeoutMs: Math.max(1_000, Math.min(5_000, remainingMs)),
        signal,
        onChunk() {},
      });

      if (!result.timedOut && result.exitCode === 0) return "ready";

      if (!result.timedOut && result.exitCode === 127) return "unsupported";

      return "not_ready";
    } catch (error) {
      if (signal?.aborted) throw error;

      return "not_ready";
    }
  }

  async function startRecord(command: string, input: StartOptions): Promise<ProcessHandle> {
    return safe(async () => {
      const options = { ...input, name: input.name ?? defaultProcessName(command) };

      if (options.signal?.aborted)
        throw new SandboxError("Process start aborted.", { code: "aborted" });

      if (provider.processMode === "unsupported")
        throw new SandboxError(
          "Background processes are unsupported. This runtime cannot run the SDK process-record shim. Use its native process API or another provider.",
          { code: "unsupported" },
        );

      if (options.ready && ("port" in options.ready || "http" in options.ready)) {
        const readyPort = "port" in options.ready ? options.ready.port : options.ready.http.port;

        if (!Number.isInteger(readyPort) || readyPort < 1 || readyPort > 65535)
          invalid("Port must be between 1 and 65535");

        if (
          options.ready.from !== undefined &&
          options.ready.from !== "preview" &&
          options.ready.from !== "sandbox"
        )
          invalid("Readiness source must be 'preview' or 'sandbox'");

        if (
          options.ready.from === "sandbox" &&
          "http" in options.ready &&
          options.ready.http.path !== undefined
        ) {
          let target: URL;

          try {
            target = new URL(options.ready.http.path, "http://127.0.0.1");
          } catch {
            invalid("Readiness path must stay on the local origin");
          }

          if (target.origin !== "http://127.0.0.1")
            invalid("Readiness path must stay on the local origin");
        }

        if (options.ready.from === "sandbox" && streams)
          throw new SandboxError(
            "In-sandbox readiness checks are unsupported on runtimes without a POSIX shell. Use preview or log readiness instead.",
            { code: "unsupported" },
          );
      }

      const dir = nameOf(options.name);
      const recordKey = JSON.stringify([provider.name, id, dir]);

      if (
        streams &&
        provider.startProcess &&
        (await files.exists(`${dir}/spec.json`)) &&
        !(await files.exists(`${dir}/exit`))
      )
        invalid(`Process ${options.name} is already running`);
      const handle = process(options.name);
      const controller = controllers.get(handle);

      const port =
        options.ready && "port" in options.ready
          ? options.ready.port
          : options.ready && "http" in options.ready
            ? options.ready.http.port
            : undefined;

      const launch = async (startSignal?: AbortSignal) => {
        const launchId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

        const spec = JSON.stringify({
          launchId,
          command: redactor.text(command),
          cwd: pathOf(options.cwd),
          env: Object.fromEntries(
            Object.entries(options.env ?? {}).map(([key, value]) => [key, redactor.text(value)]),
          ),
          startedAt: Date.now(),
          port,
          readiness:
            options.ready &&
            ("log" in options.ready
              ? { log: options.ready.log.source, flags: options.ready.log.flags }
              : options.ready),
          readyTimeoutMs: options.readyTimeoutMs,
        });

        const restart = JSON.stringify({
          command,
          cwd: pathOf(options.cwd),
          env: options.env,
          readiness:
            options.ready &&
            ("log" in options.ready
              ? { log: options.ready.log.source, flags: options.ready.log.flags }
              : options.ready),
          readyTimeoutMs: options.readyTimeoutMs,
        });

        const sedPath = `${dir}/redact.sed`;
        // false when setup found no working directory and recorded the failure itself.
        let launched = true;
        // An exit seen while launching, so start() does not report a finished command as running.
        let early: number | undefined;
        // A native hook reports its exit from its own stream, so waiting on it costs no provider call.
        let hookExit: Promise<unknown> | undefined;
        let ownedHook: Awaited<ReturnType<NonNullable<Provider["startProcess"]>>> | undefined;

        const isStillOwned = async (): Promise<boolean> => {
          try {
            // A native exit is reported only once. Retry the read, never the exit writes.
            const raw = await withRetry(() => files.read(`${dir}/spec.json`), {
              baseDelayMs: 50,
              maxDelayMs: 250,
            });

            return parseProcessRecord(raw).launchId === launchId;
          } catch {
            return false;
          }
        };

        if (streams && provider.startProcess) {
          controller?.state("starting");
          controller?.ready(false);

          try {
            await updateStreamRecord(recordKey, async () => {
              await files.write(`${dir}/spec.json`, spec);
              await files.write(`${dir}/restart.json`, restart, { mode: 0o600 });

              const priorBase = (await files.exists(`${dir}/base`))
                ? Number(await files.read(`${dir}/base`)) +
                  (await files.stat(`${dir}/out.log`)).size
                : 0;

              await files.write(`${dir}/out.log`, "");
              await files.write(`${dir}/base`, String(priorBase));

              if (await files.exists(`${dir}/exit`)) await files.remove(`${dir}/exit`);
            });
          } catch (error) {
            controller?.state("failed");
            controller?.ready(false);
            await provider.files
              .remove(id, `${dir}/spec.json`, { recursive: false })
              .catch(() => {});
            throw error;
          }
        } else {
          let result: Awaited<ReturnType<typeof exec>>;

          try {
            result = await exec(
              recordSetupScript({ dir, cwd: pathOf(options.cwd) }),
              {},
              Buffer.from(spec).toString("base64") +
                "\n" +
                Buffer.from(restart).toString("base64") +
                "\n",
            );
          } catch (error) {
            controller?.state("failed");
            controller?.ready(false);
            throw error;
          }

          if (result.exitCode === recordExit.running)
            invalid(`Process ${options.name} is already running`);

          // The working directory is missing. Its cd error is already the process log.
          if (result.exitCode === recordExit.badCwd) {
            launched = false;
            controller?.state("failed");
            controller?.ready(false);
          } else if (result.timedOut || result.exitCode !== 0) {
            controller?.state("failed");
            controller?.ready(false);
            throw new SandboxError(
              "Process setup failed. Could not prepare durable records. Check that /tmp is writable and retry.",
              { code: "provider" },
            );
          } else {
            controller?.state("starting");
            controller?.ready(false);
          }
        }

        controller?.launch(() => launch(undefined));

        if (startSignal?.aborted) {
          if (launched && (await isStillOwned())) {
            controller?.state("failed");
            await provider.files
              .remove(id, `${dir}/spec.json`, { recursive: false })
              .catch(() => {});
          }

          throw new SandboxError("Process start aborted.", { code: "aborted" });
        }

        if (launched && streams && provider.startProcess) {
          let writing: Promise<void> | undefined;
          let queued: string[] = [];
          let queuedBytes = 0;
          let discarded = 0;

          const drain = () =>
            (writing ??= (async () => {
              while (queued.length || discarded) {
                const records = queued;
                queued = [];
                queuedBytes = 0;
                const lost = discarded;
                discarded = 0;
                let before = await files.read(`${dir}/out.log`, { as: "bytes" });
                let base = Number(await files.read(`${dir}/base`));

                if (lost) {
                  base += before.length + lost;
                  before = new Uint8Array();
                }

                let combined = Buffer.concat([before, Buffer.from(records.join(""))]);

                if (combined.length > 10_485_760) {
                  const cut = combined.indexOf(10, combined.length - 5_242_880) + 1;
                  base += cut;
                  combined = combined.subarray(cut);
                }

                await files.write(`${dir}/base`, String(base));
                await files.write(`${dir}/out.log`, combined);
              }
            })().finally(() => {
              writing = undefined;
            }));

          const filter = chunkRedactor(redactor, (chunk) => {
            for (const record of encodeChunk(chunk)) {
              queued.push(record);
              queuedBytes += Buffer.byteLength(record);

              while (queuedBytes > 1_048_576 && queued.length > 1) {
                const removed = queued.shift() ?? "";
                queuedBytes -= Buffer.byteLength(removed);
                discarded += Buffer.byteLength(removed);
              }
            }

            // A log write failure has no caller to reach; the process reports it as failed.
            void drain().catch(() => controller?.state("failed"));
          });

          let hook: Awaited<ReturnType<NonNullable<Provider["startProcess"]>>>;

          try {
            hook = await provider.startProcess(id, {
              command,
              cwd: pathOf(options.cwd),
              env: { ...env, ...options.env, ...defaults },
              onChunk: (chunk) => filter.push(chunk),
            });
          } catch (error) {
            controller?.state("failed");
            await provider.files
              .remove(id, `${dir}/spec.json`, { recursive: false })
              .catch(() => {});
            throw error;
          }

          ownedHook = hook;
          native.set(options.name, { launchId, hook });

          try {
            await files.write(`${dir}/pid`, String(hook.pid));
          } catch (error) {
            native.delete(options.name);
            controller?.state("failed");
            await hook.stop({ graceMs: 0 }).catch(() => {});
            await provider.files
              .remove(id, `${dir}/spec.json`, { recursive: false })
              .catch(() => {});
            throw error;
          }

          const exited = hook.wait();
          // Only a race signal for start(); the chain below records a failed wait.
          hookExit = exited.then(
            (result) => {
              early = result.exitCode ?? 137;
            },
            () => {},
          );
          void exited
            .then(async (result) => {
              early = result.exitCode ?? 137;
              await updateStreamRecord(recordKey, async () => {
                if (!(await isStillOwned())) return;
                filter.flush();
                await drain();
                await files.write(`${dir}/exit`, String(result.exitCode ?? 137));
                controller?.finishStream(result.exitCode ?? 137);
              });
            })
            .catch(() => {
              // Do not write a synthetic exit code on a watch/transport error: the process may
              // still be alive in the sandbox and must stay stoppable via stop().
            });
        } else if (launched) {
          // No resident daemon: a detached process group writes durable records itself.
          // Keep the in-sandbox sed/awk scripts on the registered values only, so derived
          // encodings do not widen guest chunk-boundary holdback; the host redactor still
          // scrubs all derived printed forms when logs are read back.
          const guestSecrets = redactor.registeredSecrets;
          const maxLineBytes = maxSecretLineBytes(guestSecrets);
          const maxLeftBytes = maxLeftMarkerBytes(guestSecrets);
          const secretsPath = maxLineBytes > 512 ? `${dir}/redact.txt` : undefined;

          const wrapper = supervisorScript({
            dir,
            cwd: pathOf(options.cwd),
            command,
            sedPath,
            holdBytes: maxLineBytes > 512 ? maxLineBytes + maxLeftBytes + 16 : 0,
            secretsPath,
          });

          // Set while the launch call is in flight, whose lost reply may hide a running supervisor.
          let launching = false;

          try {
            const sed = redactionSedScript(guestSecrets);

            if (!provider.files.writeSupportsMode) {
              await files.write(sedPath, sed, { mode: 0o600 });

              if (secretsPath) {
                await files.write(secretsPath, secretLinesText(guestSecrets), { mode: 0o600 });
              }
            } else {
              await provider.files.write(id, sedPath, new TextEncoder().encode(sed), {
                mode: 0o600,
              });

              if (secretsPath) {
                await provider.files.write(
                  id,
                  secretsPath,
                  new TextEncoder().encode(secretLinesText(guestSecrets)),
                  { mode: 0o600 },
                );
              }
            }

            launching = true;

            if (provider.startProcess) {
              const hook = await provider.startProcess(id, {
                command: wrapper,
                cwd: "/workspace",
                env: { ...env, ...options.env, ...defaults },
                onChunk() {},
              });

              launching = false;
              ownedHook = hook;
              native.set(options.name, { launchId, hook });

              try {
                await files.write(`${dir}/pid`, String(hook.pid));
              } catch (error) {
                // The supervisor runs; stop it so a retry cannot start a second copy.
                native.delete(options.name);
                controller?.state("failed");
                await hook.stop({ graceMs: 0 }).catch(() => {});
                throw error;
              }

              const exited = hook.wait().then((result) => {
                early = result.exitCode ?? 137;

                return result;
              });

              // Only a race signal for start(); the chain below records a failed wait.
              hookExit = exited.catch(() => {});
              void exited
                .then(async (result) => {
                  if (!(await files.exists(`${dir}/exit`)))
                    await files.write(`${dir}/exit`, String(result.exitCode ?? 137));
                })
                .catch(() => {
                  // Do not write a synthetic exit code on a watch/transport error: the process may
                  // still be alive in the sandbox and must stay stoppable via stop().
                });
            } else {
              // Without readiness, wait up to ~100 ms in the guest for a command that exits at once.
              let wire = "";

              const launchResult = await exec(
                detachedLaunchScript({ dir, supervisor: wrapper, waitForExit: !options.ready }),
                options.env,
                undefined,
                (text) => {
                  wire += text;
                },
              );

              if (launchResult.timedOut || launchResult.exitCode !== 0) {
                throw new SandboxError(
                  "Process launch failed. Could not start the background supervisor.",
                  { code: "provider" },
                );
              }

              if (/^\d+$/.test(wire.trim())) early = Number(wire.trim());
            }
          } catch (error) {
            native.delete(options.name);

            // The supervisor may be running, so its records stay: a retry under this name then
            // reports it as running instead of starting a second copy, and stop() clears them.
            if (launching && error instanceof SandboxError && error.code === "outcome_unknown")
              throw error;

            controller?.state("failed");
            await provider.files.remove(id, sedPath, { recursive: false }).catch(() => {});

            if (secretsPath) {
              await provider.files.remove(id, secretsPath, { recursive: false }).catch(() => {});
            }

            await provider.files
              .remove(id, `${dir}/spec.json`, { recursive: false })
              .catch(() => {});
            throw error;
          }
        }

        // Stop what this call launched, unless a replacement start already owns the record.
        const abortOwned = async (): Promise<never> => {
          try {
            await withRetry(
              async () => {
                if (launched && (await isStillOwned())) await handle.stop({ graceMs: 1000 });
                else if (ownedHook) await ownedHook.stop({ graceMs: 1000 });
              },
              // The stream name stays reserved throughout startup. A shell PID may be reused.
              { attempts: streams ? 2 : 1 },
            );
          } catch (cause) {
            throw new SandboxError(
              `Process start cancelled. Could not confirm that ${options.name} stopped. Check processes() before retrying.`,
              { code: "outcome_unknown", cause },
            );
          }

          throw new SandboxError("Process start aborted.", { code: "aborted" });
        };

        const raceStartAbort = async <T>(work: Promise<T>): Promise<T | "aborted"> => {
          if (!startSignal) return work;

          if (startSignal.aborted) return "aborted";
          let onAbort = () => {};

          const aborted = new Promise<"aborted">((resolve) => {
            onAbort = () => resolve("aborted");
            startSignal.addEventListener("abort", onAbort, { once: true });
          });

          try {
            return await Promise.race([work, aborted]);
          } finally {
            startSignal.removeEventListener("abort", onAbort);
          }
        };

        if (startSignal?.aborted) await abortOwned();

        if (!options.ready) {
          // Native hooks get the same ~100 ms window the shell launcher checks in the guest.
          if (early === undefined && hookExit)
            await raceStartAbort(Promise.race([hookExit, delay(100)]));

          if (startSignal?.aborted) await abortOwned();
          const code = launched ? early : 1;
          controller?.state(code === undefined ? "running" : code === 0 ? "exited" : "failed");
          controller?.ready(code === undefined || code === 0);

          return;
        }

        if (launched) controller?.state("running");
        const end = Date.now() + (options.readyTimeoutMs ?? 60_000);
        let readyCursor: string | undefined;
        let readyTail = "";
        let exited = false;
        const lastLines = () => readyTail.replace(/\n$/, "").split("\n").slice(-50).join("\n");

        do {
          if (startSignal?.aborted) await abortOwned();

          const pageOutcome = await raceStartAbort(
            handle.logs({ after: readyCursor, maxBytes: 1_048_576 }),
          );

          if (pageOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
          const page = pageOutcome;
          readyCursor = page.nextCursor;
          readyTail = Buffer.from(readyTail + page.text)
            .subarray(-262_144)
            .toString();
          exited = await files.exists(`${dir}/exit`);

          if (startSignal?.aborted) await abortOwned();

          if (exited && page.truncated) continue;

          if (exited) {
            const current = await info(options.name);
            controller?.state(current.status);
            throw new SandboxError(
              `Process exited before readiness. Exit ${current.exitCode}. Check the last logs: ${lastLines()}`,
              { code: "process_exited" },
            );
          }

          if ("log" in options.ready) {
            options.ready.log.lastIndex = 0;

            if (options.ready.log.test(readyTail)) {
              controller?.ready(true);

              return;
            }
          } else if (port) {
            if (options.ready.from === "sandbox") {
              const httpPath =
                "http" in options.ready ? (options.ready.http.path ?? "/") : undefined;

              const probeOutcome = await raceStartAbort(
                probeInsideSandbox(port, httpPath, Math.max(1, end - Date.now()), startSignal),
              );

              if (probeOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

              if (probeOutcome === "unsupported")
                throw new SandboxError(
                  "In-sandbox readiness check failed. None of python3, node, bash, nc, curl, or wget are available in the sandbox. Install one or use preview/log readiness.",
                  { code: "unsupported" },
                );

              if (probeOutcome === "ready") {
                const accessOutcome = await raceStartAbort(preview(port).catch(() => undefined));

                if (accessOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

                if (await files.exists(`${dir}/exit`)) {
                  exited = true;
                  continue;
                }

                if (accessOutcome !== undefined) controller?.access(accessOutcome.url);
                controller?.ready(true);

                return;
              }
            } else {
              try {
                // Placeholder previews are never served, so issuing the URL is the readiness signal.
                const previewOutcome = await raceStartAbort(
                  preview(
                    port,
                    provider.previewMode === "placeholder"
                      ? {}
                      : {
                          path: "http" in options.ready ? options.ready.http.path : undefined,
                          waitMs: Math.max(1, Math.min(5000, end - Date.now())),
                        },
                  ),
                );

                // Let cleanup errors escape the preview catch without stopping a second time.
                if (previewOutcome === "aborted" || startSignal?.aborted) return abortOwned();
                const access = previewOutcome;
                controller?.access(access.url);
                controller?.ready(true);

                return;
              } catch (error) {
                if (startSignal?.aborted) await abortOwned();

                if (!(error instanceof SandboxError) || error.code !== "port_not_ready")
                  throw error;
              }
            }
          }

          if (Date.now() >= end) break;
          await raceStartAbort(delay(25));
        } while (exited || Date.now() <= end);

        if (startSignal?.aborted) await abortOwned();

        throw new SandboxError(
          `Process is still running but readiness timed out. No readiness signal arrived. Inspect logs: ${lastLines()}`,
          { code: "timeout" },
        );
      };

      await launch(options.signal);

      return handle;
    });
  }

  return {
    start,
    process,
    preview: (port: number, options?: { path?: string; waitMs?: number }) =>
      safe(() => preview(port, options)),
    processes: () =>
      safe(async () => {
        let entries;

        try {
          entries = await files.list(root);
        } catch (error) {
          if (error instanceof SandboxError && (await isAbsent(error, root))) return [];
          throw error;
        }

        const result: ProcessInfo[] = [];
        const directories = entries.filter((entry) => entry.type === "directory");

        // Four records at a time keeps provider calls bounded on sandboxes with many processes.
        for (let offset = 0; offset < directories.length; offset += 4) {
          const batch = directories.slice(offset, offset + 4);
          const names = batch.map((entry) => posix.basename(entry.path));

          const settled = await Promise.all(
            names.map(async (name) => {
              try {
                return await info(name);
              } catch (error) {
                if (
                  error instanceof SandboxError &&
                  (await isAbsent(error, `${root}/${name}/spec.json`))
                )
                  return undefined;
                throw error;
              }
            }),
          );

          for (const entry of settled) if (entry) result.push(entry);
        }

        return result;
      }),
  };
}
