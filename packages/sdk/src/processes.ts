import { posix } from "node:path";
import type { Provider, Preview, NativeProcess } from "./provider.js";
import type { Files } from "./files.js";
import { encodeChunk, decodePage, decodePrefixWindow } from "./logs.js";
import { parseLineCursor, parseProcessRecord, parseRestartRecord } from "./core/process-records.js";
import { SandboxError, invalid, isNotFound, waitDeadlineErrors, type Redactor } from "./errors.js";
import { setLongTimeout } from "./retry.js";
import { defaults, pathOf, chunkRedactor } from "./run.js";
import { isObject, isString } from "./shared/narrow.js";
import { quote } from "./shared/shell.js";
import {
  checkOwnedStateScript,
  detachedLaunchScript,
  logPageScript,
  maxLeftMarkerBytes,
  maxSecretLineBytes,
  recordExit,
  recordSetupScript,
  redactionSedScript,
  secretLinesText,
  stopOwnedScript,
  supervisorScript,
  writeOwnedPidScript,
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
  /** Abort startup or readiness wait. If this call already launched the process, it is stopped before rejecting with `aborted`. */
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

// Share native process stop hooks, stream operation locks, launch generations, and in-flight
// launches across handles for the same (provider, sandboxId) so a reconnected handle serializes
// start/stop/log/exit mutations against the original handle instead of racing on a per-handle lock.
interface NativeEntry {
  hook: NativeProcess;
  launchId: string;
  closeSeq: number;
}

interface PendingCloseToken {
  readonly mark: number;
  readonly promise: Promise<void>;
  resolve: () => void;
}

interface SharedProcessState {
  native: Map<string, NativeEntry>;
  streamOpQueues: Map<string, Promise<void>>;
  activeGeneration: Map<string, number>;
  nextGeneration: number;
  inFlightLaunches: Map<string, InFlightLaunch>;
  openHandles: number;
  activeStarts: number;
  closeSeq: number;
  closedThrough: number;
  pendingCloses: Set<PendingCloseToken>;
  knownPids: Map<string, { launchId: string; pid: number; gen: number }>;
}

interface InFlightLaunch {
  launchId: string;
  gen: number;
  closeSeq: number;
  stopRequested: boolean;
  stopGraceMs: number;
  hookPromise: Promise<NativeProcess | undefined>;
  resolveHook: (hook: NativeProcess | undefined) => void;
  stopPromise?: Promise<void>;
  postStopGen?: number;
}

const sharedProcessStates = new WeakMap<Provider, Map<string, SharedProcessState>>();

function processStateFor(provider: Provider, sandboxId: string): SharedProcessState {
  let bySandbox = sharedProcessStates.get(provider);

  if (!bySandbox) {
    bySandbox = new Map();
    sharedProcessStates.set(provider, bySandbox);
  }

  let state = bySandbox.get(sandboxId);

  if (!state) {
    state = {
      native: new Map(),
      streamOpQueues: new Map(),
      activeGeneration: new Map(),
      nextGeneration: 0,
      inFlightLaunches: new Map(),
      openHandles: 0,
      activeStarts: 0,
      closeSeq: 0,
      closedThrough: 0,
      pendingCloses: new Set(),
      knownPids: new Map(),
    };
    bySandbox.set(sandboxId, state);
  }

  return state;
}

function clearProcessState(
  provider: Provider,
  sandboxId: string,
  state: SharedProcessState,
  forceAll = false,
) {
  const wipe = (target: SharedProcessState) => {
    target.native.clear();
    target.activeGeneration.clear();
    target.inFlightLaunches.clear();
    target.streamOpQueues.clear();
    target.knownPids.clear();
  };

  wipe(state);
  const bySandbox = sharedProcessStates.get(provider);
  const current = bySandbox?.get(sandboxId);

  if (current && (forceAll || current === state)) {
    if (current !== state) wipe(current);
    bySandbox?.delete(sandboxId);

    if (bySandbox?.size === 0) sharedProcessStates.delete(provider);
  }
}

function pruneProcessStateIfIdle(provider: Provider, sandboxId: string, state: SharedProcessState) {
  if (
    state.openHandles > 0 ||
    state.activeStarts > 0 ||
    state.native.size > 0 ||
    state.inFlightLaunches.size > 0 ||
    state.streamOpQueues.size > 0 ||
    state.pendingCloses.size > 0 ||
    state.knownPids.size > 0
  )
    return;
  clearProcessState(provider, sandboxId, state);
}

export function makeProcesses(
  provider: Provider,
  id: string,
  files: Files,
  redactor: Redactor,
  env: Record<string, string>,
) {
  const root = provider.processRecordRoot ?? "/tmp/.sandbox-sdk/procs";
  const shared = processStateFor(provider, id);
  shared.openHandles++;
  let disposed = false;
  const native = shared.native;
  const handles = new Map<string, ProcessHandle>();
  const activeGeneration = shared.activeGeneration;
  const nextGen = () => ++shared.nextGeneration;
  const streamOpQueues = shared.streamOpQueues;
  const inFlightLaunches = shared.inFlightLaunches;

  type NativeHook = NativeProcess;

  const deleteNativeHook = (name: string, hook: NativeHook) => {
    if (native.get(name)?.hook === hook) {
      native.delete(name);
      pruneProcessStateIfIdle(provider, id, shared);
    }
  };

  const getKnownPid = (name: string, launchId: string | undefined): number | undefined => {
    if (launchId === undefined) return undefined;
    const entry = shared.knownPids.get(name);

    return entry?.launchId === launchId ? entry.pid : undefined;
  };

  const clearKnownPid = (name: string, launchId?: string) => {
    const entry = shared.knownPids.get(name);

    if (!entry) return;

    if (launchId !== undefined && entry.launchId !== launchId) return;
    shared.knownPids.delete(name);
    pruneProcessStateIfIdle(provider, id, shared);
  };

  const clearKnownPidBefore = (name: string, gen: number) => {
    const entry = shared.knownPids.get(name);

    if (!entry || entry.gen >= gen) return;
    shared.knownPids.delete(name);
    pruneProcessStateIfIdle(provider, id, shared);
  };

  const rememberKnownPid = (name: string, launchId: string, gen: number, hook: NativeHook) => {
    if (hook.pid <= 0) return;

    if (gen < (activeGeneration.get(name) ?? 0)) return;
    const existing = shared.knownPids.get(name);

    if (existing && existing.gen > gen) return;
    shared.knownPids.set(name, { launchId, pid: hook.pid, gen });
    void hook.wait().then(
      () => clearKnownPid(name, launchId),
      () => {},
    );
  };

  const beginProviderClose = (): PendingCloseToken => {
    const mark = ++shared.closeSeq;
    let resolve!: () => void;

    const promise = new Promise<void>((done) => {
      resolve = done;
    });

    const token: PendingCloseToken = { mark, promise, resolve };
    shared.pendingCloses.add(token);

    return token;
  };

  const cancelProviderClose = (token: PendingCloseToken) => {
    shared.pendingCloses.delete(token);
    token.resolve();
  };

  const awaitPendingClosesAfter = async (epoch: number) => {
    while (true) {
      const blocking: Promise<void>[] = [];

      for (const token of shared.pendingCloses) {
        if (epoch < token.mark) blocking.push(token.promise);
      }

      if (blocking.length === 0) return;
      await Promise.all(blocking);
    }
  };

  const dispose = (force: boolean, closeToken?: PendingCloseToken) => {
    handles.clear();

    if (!disposed) {
      disposed = true;
      shared.openHandles = Math.max(0, shared.openHandles - 1);
    }

    if (force) {
      if (closeToken) {
        shared.pendingCloses.delete(closeToken);
        closeToken.resolve();
      }

      clearProcessState(provider, id, shared, true);
    } else {
      if (closeToken) {
        shared.closedThrough = Math.max(shared.closedThrough, closeToken.mark);

        for (const [name, entry] of native) {
          if (entry.closeSeq < shared.closedThrough) {
            native.delete(name);
          }
        }

        shared.pendingCloses.delete(closeToken);
        closeToken.resolve();
      }

      pruneProcessStateIfIdle(provider, id, shared);
    }
  };

  const beginFlight = (
    name: string,
    launchId: string,
    gen: number,
    closeSeq: number,
  ): InFlightLaunch => {
    let resolveHook!: (hook: NativeHook | undefined) => void;

    const hookPromise = new Promise<NativeHook | undefined>((resolve) => {
      resolveHook = resolve;
    });

    const flight: InFlightLaunch = {
      launchId,
      gen,
      closeSeq,
      stopRequested: false,
      stopGraceMs: 1000,
      hookPromise,
      resolveHook,
    };

    inFlightLaunches.set(name, flight);

    return flight;
  };

  const finishFlight = (name: string, flight: InFlightLaunch, hook: NativeHook | undefined) => {
    if (inFlightLaunches.get(name) === flight) {
      inFlightLaunches.delete(name);
      pruneProcessStateIfIdle(provider, id, shared);
    }

    flight.resolveHook(hook);
  };

  const stopFlightHook = (
    name: string,
    flight: InFlightLaunch,
    hook: NativeHook,
  ): Promise<void> => {
    if (!flight.stopPromise) {
      flight.stopPromise = (async () => {
        await hook.stop({ graceMs: flight.stopGraceMs });

        deleteNativeHook(name, hook);

        if (activeGeneration.get(name) === flight.gen) {
          const bumped = nextGen();
          activeGeneration.set(name, bumped);
          flight.postStopGen = bumped;
        }
      })();
    }

    return flight.stopPromise;
  };

  const withStreamLock = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const prev = streamOpQueues.get(name) ?? Promise.resolve();
    const next = prev.then(fn, fn);

    const tail = next.then(
      () => {},
      () => {},
    );

    streamOpQueues.set(name, tail);

    void tail.finally(() => {
      if (streamOpQueues.get(name) === tail) {
        streamOpQueues.delete(name);
        pruneProcessStateIfIdle(provider, id, shared);
      }
    });

    return next;
  };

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
    timeoutMs = 10_000,
  ) =>
    provider.exec(id, {
      command,
      stdin,
      cwd: "/workspace",
      env: { ...env, ...processEnv, ...defaults },
      timeoutMs,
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

  async function readInfo(name: string): Promise<{ info: ProcessInfo; launchId: string }> {
    const dir = nameOf(name);

    const readPid = async (): Promise<string> => {
      try {
        return await files.read(`${dir}/pid`);
      } catch (error) {
        if (error instanceof SandboxError && (await isAbsent(error, `${dir}/pid`))) {
          const liveHook = native.get(name)?.hook;

          return liveHook ? String(liveHook.pid) : "0";
        }

        throw error;
      }
    };

    const [record, rawExit, pid, inFlightBefore] = streams
      ? await (async () => {
          // Read spec.json before exit in stream mode so a replacement cannot be paired with its
          // predecessor's exit file.
          const specText = await files.read(`${dir}/spec.json`);
          let specLaunchId: string | undefined;

          try {
            const parsed = JSON.parse(specText);

            if (isObject(parsed) && "launchId" in parsed && isString(parsed.launchId))
              specLaunchId = parsed.launchId;
          } catch {}

          const wasInFlight =
            specLaunchId !== undefined && inFlightLaunches.get(name)?.launchId === specLaunchId;

          const [exitVal, pidVal] = await Promise.all([
            wasInFlight ? Promise.resolve(null) : exitCode(dir),
            readPid(),
          ]);

          return [specText, exitVal, pidVal, wasInFlight] as const;
        })()
      : ([
          ...(await Promise.all([files.read(`${dir}/spec.json`), exitCode(dir), readPid()])),
          false,
        ] as const);

    const spec = parseProcessRecord(record);
    let recordLaunchId: string | undefined;

    try {
      const parsed = JSON.parse(record);

      if (isObject(parsed) && "launchId" in parsed && isString(parsed.launchId))
        recordLaunchId = parsed.launchId;
    } catch {}

    // In stream mode, a launch still in inFlightLaunches has not finished setup/startProcess yet,
    // so any exit file present belongs to its predecessor rather than this launch.
    const exit =
      streams &&
      (inFlightBefore ||
        (recordLaunchId !== undefined && inFlightLaunches.get(name)?.launchId === recordLaunchId))
        ? null
        : rawExit;

    const cached = shared.knownPids.get(name);

    if (cached) {
      if (exit !== null && recordLaunchId === cached.launchId) {
        if (streams) {
          clearKnownPid(name, cached.launchId);
        } else {
          // Verify exit atomically under the guest record lock so a torn parallel read pairing an
          // earlier launch's exit file with a replacement's spec.json never evicts the replacement's PID.
          const confirmed = await exec(
            stopOwnedScript({
              dir,
              launchId: cached.launchId,
              graceMs: 0,
              signalPid: false,
              onlyIfExited: true,
              keepRedact: true,
            }),
          ).catch(() => undefined);

          if (confirmed && !confirmed.timedOut && confirmed.exitCode === 0) {
            clearKnownPid(name, cached.launchId);
          }
        }
      }
    }

    return {
      launchId: recordLaunchId ?? "",
      info: {
        name,
        command: redactor.text(spec.command),
        status: exit === null ? "running" : exit === 0 ? "exited" : "failed",
        pid: Number(pid),
        ports: spec.port === undefined ? [] : [spec.port],
        startedAt: spec.startedAt,
        exitCode: exit,
      },
    };
  }

  async function info(name: string): Promise<ProcessInfo> {
    return (await readInfo(name)).info;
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

    if (existing) return existing;
    let status: ProcessInfo["status"] = "starting";
    let statusEpoch = 0;
    let obsSeq = 0;
    let appliedObsSeq = 0;
    let completedClock = 0;
    let observedLaunchId: string | undefined;
    let terminalLaunchId: string | undefined;
    let terminalClock = 0;
    let url: string | undefined;
    let ready = false;

    const setStatus = (value: ProcessInfo["status"]) => {
      status = value;
      statusEpoch++;
      appliedObsSeq = ++obsSeq;
      completedClock++;
      observedLaunchId = undefined;
      terminalLaunchId = undefined;
      terminalClock = 0;
    };

    const beginObservation = () => ({
      seenGen: activeGeneration.get(name),
      seenEpoch: statusEpoch,
      myObsSeq: ++obsSeq,
      startClock: completedClock,
    });

    const observeStatus = (
      obs: {
        seenGen: number | undefined;
        seenEpoch: number;
        myObsSeq: number;
        startClock: number;
      },
      value: ProcessInfo["status"],
      launchKey: string,
    ) => {
      if (statusEpoch !== obs.seenEpoch || activeGeneration.get(name) !== obs.seenGen) return;

      const isTerminal = value === "exited" || value === "failed";

      if (!isTerminal && terminalLaunchId === launchKey && obs.startClock < terminalClock) return;

      const upgradesSameLaunch = isTerminal && observedLaunchId === launchKey;

      if (obs.myObsSeq <= appliedObsSeq && !upgradesSameLaunch) return;

      status = value;

      if (obs.myObsSeq > appliedObsSeq) appliedObsSeq = obs.myObsSeq;
      completedClock++;
      observedLaunchId = launchKey;

      if (isTerminal) {
        terminalLaunchId = launchKey;
        terminalClock = completedClock;
      } else {
        terminalLaunchId = undefined;
        terminalClock = 0;
      }
    };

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
      // Scale lookaround above the 32,770-byte default only when a large registered secret's
      // derived form (such as hex/base64 of a >16 KiB secret) requires wider page context.
      const contextWindow =
        redactor.secrets.length > 0 ? Math.min(1_048_576, Math.max(256, redactor.maxLength)) : 256;

      const budget = Math.min(max, 65_536);

      const lookaround =
        contextWindow <= 16_384
          ? 32_770
          : Math.min(1_572_864, Math.ceil(contextWindow * 1.5) + 4_096);

      const wireLimit =
        lookaround === 32_770 ? 262_144 : Math.ceil(((budget + lookaround * 2) * 4) / 3) + 65_536;

      let base: number, start: number, size: number, bytes: Uint8Array;
      const obs = beginObservation();

      if (streams) {
        const snapshot = await readInfo(name);

        observeStatus(obs, snapshot.info.status, snapshot.launchId);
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

              if (separator >= 0 && Buffer.byteLength(wire.slice(separator + 1)) > wireLimit)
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
        const rawSpec = wire.slice(0, separator);
        parseProcessRecord(rawSpec);
        const parsedSpec = JSON.parse(rawSpec);

        const observedLaunchKey =
          isObject(parsedSpec) && "launchId" in parsedSpec && isString(parsedSpec.launchId)
            ? parsedSpec.launchId
            : "";

        const newline = wire.indexOf("\n", separator + 1);
        const header = wire.slice(separator + 1, newline).split(" ");
        base = Number(header[0]);
        start = Number(header[1]);
        size = Number(header[2]);
        const code = header[3];

        if (code !== "running" && (code === undefined || !Number.isInteger(Number(code))))
          invalid("Invalid remote process status");

        observeStatus(
          obs,
          code === "running" ? "running" : Number(code) === 0 ? "exited" : "failed",
          observedLaunchKey,
        );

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

    const stopFor = (options: { graceMs?: number } = {}, pinnedLaunchId?: string) =>
      safe(async () => {
        const readRecordLaunchId = async (strict = false): Promise<string | undefined> => {
          try {
            const parsed = JSON.parse(await files.read(`${dir}/spec.json`));

            return isObject(parsed) && "launchId" in parsed && isString(parsed.launchId)
              ? parsed.launchId
              : undefined;
          } catch (error) {
            if (strict) throw error;

            return undefined;
          }
        };

        const targetLaunchId =
          pinnedLaunchId ??
          inFlightLaunches.get(name)?.launchId ??
          native.get(name)?.launchId ??
          (await readRecordLaunchId(true));

        const targetGen = activeGeneration.get(name);

        const isReplaced = () => {
          const curFlight = inFlightLaunches.get(name);

          if (curFlight && curFlight.launchId !== targetLaunchId) return true;

          const curNative = native.get(name);

          if (curNative && curNative.launchId !== targetLaunchId) return true;

          return false;
        };

        const runStopScript = async (
          script: string,
          failureMessage: string,
          timeoutMs?: number,
        ): Promise<Awaited<ReturnType<typeof exec>>> => {
          try {
            return await exec(script, {}, undefined, undefined, timeoutMs);
          } catch (error) {
            throw new SandboxError(failureMessage, {
              code: "outcome_unknown",
              cause: redactor.error(error, provider.name, id),
            });
          }
        };

        let current = await info(name);

        if (isReplaced()) return;

        // Always consult an active in-flight native launch first (before trusting any recorded pid
        // or stale exit file from a prior run on same-name restarts).
        let stoppedHook = false;
        let expectedGen = targetGen;

        const knownPid = getKnownPid(name, targetLaunchId);

        for (
          let waited = 0;
          !native.get(name) &&
          (inFlightLaunches.has(name) ||
            (current.exitCode === null && current.pid === 0 && !(knownPid && knownPid > 0))) &&
          waited < 2000;
        ) {
          if (isReplaced()) return;

          const flight = inFlightLaunches.get(name);

          if (flight) {
            if (flight.launchId !== targetLaunchId) return;

            flight.stopRequested = true;
            flight.stopGraceMs = options.graceMs ?? 1000;
            const remaining = Math.max(0, 2000 - waited);

            const arrived = await Promise.race([
              flight.hookPromise.then((hook) => ({ done: true as const, hook })),
              delay(remaining).then(() => ({ done: false as const, hook: undefined })),
            ]);

            if (!arrived.done) {
              throw new SandboxError(
                `Process stop outcome unknown for ${name}. Launch is still in flight; termination will run when it arrives. Check status or call stop() again.`,
                { code: "outcome_unknown" },
              );
            }

            if (arrived.hook) {
              if (flight.closeSeq < shared.closeSeq) {
                await awaitPendingClosesAfter(flight.closeSeq);
              }

              if (flight.closeSeq < shared.closedThrough) {
                deleteNativeHook(name, arrived.hook);
              } else {
                await stopFlightHook(name, flight, arrived.hook);

                if (flight.postStopGen !== undefined) expectedGen = flight.postStopGen;
                stoppedHook = true;
                break;
              }
            }

            // Launch failed, aborted, or had its native hook detached by provider.close().
            try {
              current = await info(name);
            } catch (error) {
              if (error instanceof SandboxError && error.code === "file_not_found") {
                if (activeGeneration.get(name) === targetGen) {
                  setStatus("exited");
                  ready = false;
                }

                return;
              }

              throw error;
            }

            // On shell-backed providers, keep waiting for the guest supervisor to record its PID
            // before falling through to stopOwnedScript so we never finalize while pid is still 0.
            const liveKnownPid = getKnownPid(name, targetLaunchId);

            if (
              !streams &&
              current.exitCode === null &&
              current.pid === 0 &&
              !(liveKnownPid && liveKnownPid > 0)
            ) {
              await delay(50);
              waited += 50;
              current = await info(name);
              continue;
            }

            break;
          }

          if (!streams) {
            const liveId = await readRecordLaunchId();

            if (liveId !== targetLaunchId) return;
          }

          await delay(100);
          waited += 100;
          current = await info(name);
        }

        if (isReplaced()) return;

        // Already exited with no native hook: avoid signalling or running a guest shell exec when
        // no redaction files exist, and always verify launchId + generation before mutating state.
        if (!stoppedHook && current.exitCode !== null && !native.get(name)) {
          if (!streams) {
            const hasRedact =
              (await files.exists(`${dir}/redact.sed`)) ||
              (await files.exists(`${dir}/redact.txt`));

            const hasKnownPid = getKnownPid(name, targetLaunchId) !== undefined;

            if (hasRedact || hasKnownPid) {
              const cleanRes = await runStopScript(
                stopOwnedScript({
                  dir,
                  launchId: targetLaunchId,
                  graceMs: 0,
                  signalPid: false,
                  onlyIfExited: true,
                }),
                `Process stop outcome unknown for ${name}. Could not clean up exited process records.`,
              );

              if (!cleanRes.timedOut && cleanRes.exitCode === 42) {
                return;
              }

              if (cleanRes.timedOut || cleanRes.exitCode !== 43) {
                if (cleanRes.timedOut || cleanRes.exitCode !== 0) {
                  throw new SandboxError(
                    `Process stop outcome unknown for ${name}. Could not clean up exited process records.`,
                    { code: "outcome_unknown" },
                  );
                }

                clearKnownPid(name, targetLaunchId);

                if (activeGeneration.get(name) === targetGen) {
                  setStatus(current.status);
                  ready = false;
                }

                return;
              }
            } else {
              if (targetLaunchId !== undefined) {
                if ((await readRecordLaunchId()) !== targetLaunchId) return;
              } else if (
                // Legacy exited record (no launchId): verify no replacement with a launchId or
                // without an exit file has taken over before updating handle state.
                (await readRecordLaunchId()) !== undefined ||
                !(await files.exists(`${dir}/exit`))
              ) {
                return;
              }

              if (activeGeneration.get(name) === targetGen) {
                setStatus(current.status);
                ready = false;
              }

              return;
            }
          } else {
            await withStreamLock(name, async () => {
              const liveLaunchId = await readRecordLaunchId();

              if (targetLaunchId !== undefined) {
                if (liveLaunchId !== targetLaunchId) return;
              } else if (liveLaunchId !== undefined || !(await files.exists(`${dir}/exit`))) {
                return;
              }

              await provider.files
                .remove(id, `${dir}/redact.sed`, { recursive: false })
                .catch(() => {});
              await provider.files
                .remove(id, `${dir}/redact.txt`, { recursive: false })
                .catch(() => {});

              if (activeGeneration.get(name) === targetGen) {
                setStatus(current.status);
                ready = false;
              }
            });

            return;
          }
        }

        // Shell-backed providers without a native hook run atomically under the guest record lock
        // across launchId verification, signalling, exit recording, and redaction file removal.
        if (!stoppedHook && !streams && !native.get(name) && !inFlightLaunches.has(name)) {
          const graceMs = options.graceMs ?? 1000;
          const requirePid = Boolean(provider.startProcess);
          const fallbackPid = getKnownPid(name, targetLaunchId);

          const stopRes = await runStopScript(
            stopOwnedScript({
              dir,
              launchId: targetLaunchId,
              graceMs,
              requirePid,
              pid: fallbackPid,
            }),
            `Process stop outcome unknown for ${name}. Termination of PID ${fallbackPid ?? current.pid} could not be confirmed.`,
            Math.max(10_000, graceMs + 5_000),
          );

          if (!stopRes.timedOut && (stopRes.exitCode === 0 || stopRes.exitCode === 42)) {
            clearKnownPid(name, targetLaunchId);
          }

          if (stopRes.exitCode === 42) return;

          if (stopRes.timedOut || stopRes.exitCode !== 0)
            throw new SandboxError(
              `Process stop outcome unknown for ${name}. Termination of PID ${fallbackPid ?? current.pid} could not be confirmed.`,
              { code: "outcome_unknown" },
            );

          if (activeGeneration.get(name) === targetGen) {
            setStatus("exited");
            ready = false;
          }

          return;
        }

        if (!stoppedHook) {
          const flight = inFlightLaunches.get(name);

          if (flight && !native.get(name)) {
            if (flight.launchId !== targetLaunchId) return;

            flight.stopRequested = true;
            flight.stopGraceMs = options.graceMs ?? 1000;
            throw new SandboxError(
              `Process stop outcome unknown for ${name}. Launch is still in flight; termination will run when it arrives. Check status or call stop() again.`,
              { code: "outcome_unknown" },
            );
          }

          let entry = native.get(name);

          if (entry && entry.closeSeq < shared.closeSeq) {
            await awaitPendingClosesAfter(entry.closeSeq);
            entry = native.get(name);
          }

          if (entry) {
            if (entry.launchId !== targetLaunchId) return;

            await entry.hook.stop({ graceMs: options.graceMs ?? 1000 });

            deleteNativeHook(name, entry.hook);

            if (activeGeneration.get(name) === targetGen) {
              expectedGen = nextGen();
              activeGeneration.set(name, expectedGen);
            }
          } else if (streams) {
            if (isReplaced()) return;

            const latest = await info(name);

            if (latest.exitCode === null) {
              throw new SandboxError(
                `Process stop outcome unknown for ${name}. No active native monitor is available to stop this process. Check process status or destroy the sandbox.`,
                { code: "outcome_unknown" },
              );
            }

            if (targetLaunchId !== undefined && (await readRecordLaunchId()) !== targetLaunchId)
              return;

            if (activeGeneration.get(name) === targetGen) {
              setStatus(latest.status);
              ready = false;
            }

            return;
          } else {
            // A pre-close native hook was detached while awaiting an in-flight provider.close():
            // stop via the guest shell path with requirePid so PID 0 never falsely records exit 143.
            const graceMs = options.graceMs ?? 1000;
            const requirePid = Boolean(provider.startProcess);
            const fallbackPid = getKnownPid(name, targetLaunchId);

            const stopRes = await runStopScript(
              stopOwnedScript({
                dir,
                launchId: targetLaunchId,
                graceMs,
                requirePid,
                pid: fallbackPid,
              }),
              `Process stop outcome unknown for ${name}. Termination of PID ${fallbackPid ?? current.pid} could not be confirmed.`,
              Math.max(10_000, graceMs + 5_000),
            );

            if (!stopRes.timedOut && (stopRes.exitCode === 0 || stopRes.exitCode === 42)) {
              clearKnownPid(name, targetLaunchId);
            }

            if (stopRes.exitCode === 42) return;

            if (stopRes.timedOut || stopRes.exitCode !== 0)
              throw new SandboxError(
                `Process stop outcome unknown for ${name}. Termination of PID ${fallbackPid ?? current.pid} could not be confirmed.`,
                { code: "outcome_unknown" },
              );

            if (activeGeneration.get(name) === targetGen) {
              setStatus("exited");
              ready = false;
            }

            return;
          }
        }

        // Finalize exit code, redaction cleanup, and handle state under the matching lock.
        if (!streams) {
          const finalRes = await runStopScript(
            stopOwnedScript({ dir, launchId: targetLaunchId, graceMs: 0, signalPid: false }),
            `Process stop outcome unknown for ${name}. Could not finalize exit record.`,
          );

          if (finalRes.exitCode === 42) return;

          if (finalRes.timedOut || finalRes.exitCode !== 0)
            throw new SandboxError(
              `Process stop outcome unknown for ${name}. Could not finalize exit record.`,
              { code: "outcome_unknown" },
            );

          if (activeGeneration.get(name) === expectedGen) {
            setStatus("exited");
            ready = false;
          }

          return;
        }

        await withStreamLock(name, async () => {
          const liveLaunchId = await readRecordLaunchId();

          if (targetLaunchId !== undefined) {
            if (liveLaunchId !== targetLaunchId) return;
          } else if (liveLaunchId !== undefined) {
            return;
          }

          if (!(await files.exists(`${dir}/exit`))) {
            try {
              await files.write(`${dir}/exit`, "143");
            } catch (error) {
              throw new SandboxError(
                `Process stop outcome unknown for ${name}. Could not finalize exit record.`,
                { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
              );
            }
          }

          await provider.files
            .remove(id, `${dir}/redact.sed`, { recursive: false })
            .catch(() => {});
          await provider.files
            .remove(id, `${dir}/redact.txt`, { recursive: false })
            .catch(() => {});

          if (activeGeneration.get(name) === expectedGen) {
            setStatus("exited");
            ready = false;
          }
        });
      });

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

        const contextWindow =
          redactor.secrets.length > 0
            ? Math.min(1_048_576, Math.max(256, redactor.maxLength))
            : 256;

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
      stop: (options = {}) => stopFor(options, undefined),
      restart: () =>
        safe(async () => {
          await handle.stop();
          const current = await info(name);
          const record = parseRestartRecord(await files.read(`${dir}/restart.json`), name);
          await start(record.command ?? current.command, record.options);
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
                let pollMs = waitPollMs.first;

                while (!settled) {
                  if (await files.exists(`${dir}/exit`)) {
                    if (settled) return null;

                    const obs = beginObservation();
                    const snapshot = await readInfo(name);
                    const current = snapshot.info;

                    if (settled) return null;

                    observeStatus(obs, current.status, snapshot.launchId);

                    if (current.exitCode !== null) {
                      return {
                        exitCode: current.exitCode,
                        signal:
                          current.exitCode === 143
                            ? "SIGTERM"
                            : current.exitCode === 137
                              ? "SIGKILL"
                              : null,
                      };
                    }
                  }

                  if (settled) return null;

                  const left = deadline - Date.now();

                  if (left <= 0) {
                    finish(() => reject(makeTimeoutError()));

                    return null;
                  }

                  await abortableDelay(Math.min(pollMs, left), signal);
                  pollMs = Math.min(pollMs * 2, waitPollMs.max);
                }

                return null;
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
    controllers.set(name, {
      state(value) {
        setStatus(value);
      },
      access(value) {
        url = value;
      },
      ready(value) {
        ready = value;
      },
      stopLaunch(options, pinnedLaunchId) {
        return stopFor(options, pinnedLaunchId);
      },
    });

    return handle;
  }

  const controllers = new Map<
    string,
    {
      state(status: ProcessInfo["status"]): void;
      access(url: string): void;
      ready(value: boolean): void;
      stopLaunch(options: { graceMs?: number } | undefined, pinnedLaunchId?: string): Promise<void>;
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

      const launchCloseSeq = shared.closeSeq;
      const dir = nameOf(options.name);
      shared.activeStarts++;

      try {
        if (streams && provider.startProcess) {
          try {
            if ((await files.exists(`${dir}/spec.json`)) && !(await files.exists(`${dir}/exit`)))
              invalid(`Process ${options.name} is already running`);
          } catch (error) {
            if (options.signal?.aborted)
              throw new SandboxError("Process start aborted.", { code: "aborted" });
            throw error;
          }
        }

        const handle = process(options.name);
        const controller = controllers.get(options.name);

        const port =
          options.ready && "port" in options.ready
            ? options.ready.port
            : options.ready && "http" in options.ready
              ? options.ready.http.port
              : undefined;

        let pinnedLaunchId: string | undefined;

        const launch = async (startSignal?: AbortSignal, closeSeq = shared.closeSeq) => {
          shared.activeStarts++;

          try {
            await launchInner(startSignal, closeSeq);
          } finally {
            shared.activeStarts = Math.max(0, shared.activeStarts - 1);
            pruneProcessStateIfIdle(provider, id, shared);
          }
        };

        const launchInner = async (
          startSignal: AbortSignal | undefined,
          launchCloseSeq: number,
        ) => {
          const priorGen = activeGeneration.get(options.name);
          let gen = 0;
          const launchId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          const ownsController = () => gen > 0 && activeGeneration.get(options.name) === gen;

          const canUpdatePreClaim = () =>
            ownsController() ||
            (activeGeneration.get(options.name) === priorGen &&
              handle.status !== "running" &&
              handle.status !== "starting");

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
          let hookFailed = false;
          // A native hook reports its exit from its own stream, so waiting on it costs no provider call.
          let hookExit: Promise<unknown> | undefined;
          let exitRecorded: Promise<void> | undefined;
          let ownedHook: Awaited<ReturnType<NonNullable<Provider["startProcess"]>>> | undefined;

          const isStillOwned = async (): Promise<boolean> => {
            try {
              const raw = await files.read(`${dir}/spec.json`);
              const parsed = JSON.parse(raw);

              return isObject(parsed) && "launchId" in parsed && parsed.launchId === launchId;
            } catch {
              return false;
            }
          };

          let streamFlight: InFlightLaunch | undefined;

          if (streams && provider.startProcess) {
            gen = nextGen();
            activeGeneration.set(options.name, gen);
            pinnedLaunchId = launchId;
            controller?.state("starting");
            controller?.ready(false);
            streamFlight = beginFlight(options.name, launchId, gen, launchCloseSeq);

            try {
              await withStreamLock(options.name, async () => {
                await files.write(`${dir}/spec.json`, spec);

                if (await files.exists(`${dir}/exit`)) await files.remove(`${dir}/exit`);
                await files.write(`${dir}/restart.json`, restart, { mode: 0o600 });

                const priorBase = (await files.exists(`${dir}/base`))
                  ? Number(await files.read(`${dir}/base`)) +
                    (await files.stat(`${dir}/out.log`)).size
                  : 0;

                await files.write(`${dir}/out.log`, "");
                await files.write(`${dir}/base`, String(priorBase));

                if (await files.exists(`${dir}/pid`)) await files.remove(`${dir}/pid`);
              });
            } catch (error) {
              finishFlight(options.name, streamFlight, undefined);
              streamFlight = undefined;

              if (ownsController()) {
                controller?.state("failed");
                controller?.ready(false);
              }

              if (await isStillOwned()) {
                await provider.files
                  .remove(id, `${dir}/spec.json`, { recursive: false })
                  .catch(() => {});
              }

              if (startSignal?.aborted)
                throw new SandboxError("Process start aborted.", { code: "aborted" });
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
              if (canUpdatePreClaim()) {
                controller?.state("failed");
                controller?.ready(false);
              }

              if (startSignal?.aborted)
                throw new SandboxError("Process start aborted.", { code: "aborted" });
              throw error;
            }

            if (result.exitCode === recordExit.running)
              invalid(`Process ${options.name} is already running`);

            // The working directory is missing. Its cd error is already the process log.
            if (result.exitCode === recordExit.badCwd) {
              launched = false;
              const seenGen = activeGeneration.get(options.name);

              if ((await isStillOwned()) && activeGeneration.get(options.name) === seenGen) {
                gen = nextGen();
                activeGeneration.set(options.name, gen);
                pinnedLaunchId = launchId;
                controller?.state("failed");
                controller?.ready(false);
              } else {
                throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
              }
            } else if (result.timedOut || result.exitCode !== 0) {
              if (canUpdatePreClaim()) {
                controller?.state("failed");
                controller?.ready(false);
              }

              throw new SandboxError(
                "Process setup failed. Could not prepare durable records. Check that /tmp is writable and retry.",
                { code: "provider" },
              );
            } else {
              gen = nextGen();
              clearKnownPidBefore(options.name, gen);
              activeGeneration.set(options.name, gen);
              pinnedLaunchId = launchId;
              controller?.state("starting");
              controller?.ready(false);
            }
          }

          // Launch runs directly via start()'s pinned handle or from restart.json via process(name).

          if (startSignal?.aborted) {
            if (streamFlight) {
              finishFlight(options.name, streamFlight, undefined);
              streamFlight = undefined;
            }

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
                  if (!ownsController()) {
                    queued = [];
                    queuedBytes = 0;
                    discarded = 0;

                    return;
                  }

                  const records = queued;
                  queued = [];
                  queuedBytes = 0;
                  const lost = discarded;
                  discarded = 0;

                  const stillOwned = await withStreamLock(options.name, async () => {
                    if (!ownsController() || !(await isStillOwned())) return false;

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

                    return true;
                  });

                  if (!stillOwned) {
                    queued = [];
                    queuedBytes = 0;
                    discarded = 0;

                    return;
                  }
                }
              })().finally(() => {
                writing = undefined;
              }));

            const filter = chunkRedactor(redactor, (chunk) => {
              if (!ownsController()) return;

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
              void drain().catch(() => {
                if (ownsController()) controller?.state("failed");
              });
            });

            let hook: Awaited<ReturnType<NonNullable<Provider["startProcess"]>>>;
            const flight = streamFlight ?? beginFlight(options.name, launchId, gen, launchCloseSeq);
            streamFlight = undefined;

            if (flight.stopRequested) {
              finishFlight(options.name, flight, undefined);

              await withStreamLock(options.name, async () => {
                if (await isStillOwned()) {
                  if (!(await files.exists(`${dir}/exit`)))
                    await files.write(`${dir}/exit`, "143").catch(() => {});
                }

                if (
                  ownsController() ||
                  (flight.postStopGen !== undefined &&
                    activeGeneration.get(options.name) === flight.postStopGen)
                ) {
                  controller?.state("exited");
                  controller?.ready(false);
                }
              });

              throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
            }

            try {
              hook = await provider.startProcess(id, {
                command,
                cwd: pathOf(options.cwd),
                env: { ...env, ...options.env, ...defaults },
                onChunk: (chunk) => {
                  if (ownsController()) filter.push(chunk);
                },
              });
            } catch (error) {
              finishFlight(options.name, flight, undefined);

              if (ownsController()) controller?.state("failed");

              if (await isStillOwned()) {
                await provider.files
                  .remove(id, `${dir}/spec.json`, { recursive: false })
                  .catch(() => {});
              }

              if (startSignal?.aborted)
                throw new SandboxError("Process start aborted.", { code: "aborted" });
              throw error;
            }

            let streamHookDetached = launchCloseSeq < shared.closedThrough;

            if (streamHookDetached) {
              finishFlight(options.name, flight, undefined);
            } else {
              ownedHook = hook;
              native.set(options.name, { hook, launchId, closeSeq: launchCloseSeq });
              finishFlight(options.name, flight, hook);
            }

            if (flight.stopRequested) {
              if (launchCloseSeq < shared.closeSeq) {
                await awaitPendingClosesAfter(launchCloseSeq);
                streamHookDetached = launchCloseSeq < shared.closedThrough;
              }

              if (streamHookDetached) {
                deleteNativeHook(options.name, hook);
                throw new SandboxError(
                  `Process stop outcome unknown for ${options.name}. The provider monitor was detached before termination could be confirmed. Check process status or destroy the sandbox.`,
                  { code: "outcome_unknown" },
                );
              }

              try {
                await stopFlightHook(options.name, flight, hook);
              } catch (stopError) {
                throw new SandboxError(
                  "Process stop was requested during launch, and stopping the arrived process failed. Check process status or call stop() before retrying.",
                  { code: "outcome_unknown", cause: redactor.error(stopError, provider.name, id) },
                );
              }

              await withStreamLock(options.name, async () => {
                if (await isStillOwned()) {
                  if (!(await files.exists(`${dir}/exit`)))
                    await files.write(`${dir}/exit`, "143").catch(() => {});
                }

                if (
                  ownsController() ||
                  (flight.postStopGen !== undefined &&
                    activeGeneration.get(options.name) === flight.postStopGen)
                ) {
                  controller?.state("exited");
                  controller?.ready(false);
                }
              });

              throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
            }

            try {
              await files.write(`${dir}/pid`, String(hook.pid));
            } catch (error) {
              await awaitPendingClosesAfter(launchCloseSeq);

              if (streamHookDetached || launchCloseSeq < shared.closedThrough) {
                deleteNativeHook(options.name, hook);
                throw new SandboxError(
                  "Process start failed while recording PID, and the provider monitor was detached before termination could be confirmed. Check process status or destroy the sandbox.",
                  { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
                );
              }

              try {
                await hook.stop({ graceMs: 0 });
              } catch (stopError) {
                // Keep the process record and native stop handle intact when termination cannot be confirmed,
                // so a retry cannot launch a second copy under the same name.
                throw new SandboxError(
                  "Process start failed while recording PID, and stopping the launched process also failed. Check process status or call stop() before retrying.",
                  { code: "outcome_unknown", cause: redactor.error(stopError, provider.name, id) },
                );
              }

              deleteNativeHook(options.name, hook);

              if (ownsController()) controller?.state("failed");

              if (await isStillOwned()) {
                await provider.files
                  .remove(id, `${dir}/spec.json`, { recursive: false })
                  .catch(() => {});
              }

              if (startSignal?.aborted)
                throw new SandboxError("Process start aborted.", { code: "aborted" });
              throw error;
            }

            const exited = hook.wait();
            // Only a race signal for start(); the chain below records a failed wait.
            hookExit = exited.then(
              (result) => {
                early = result.exitCode ?? 137;
              },
              () => {
                hookFailed = true;
              },
            );
            exitRecorded = exited
              .then(async (result) => {
                early = result.exitCode ?? 137;

                if (!ownsController()) return;

                filter.flush();
                await drain();

                await withStreamLock(options.name, async () => {
                  if (!ownsController() || !(await isStillOwned())) return;

                  await files.write(`${dir}/exit`, String(result.exitCode ?? 137));

                  deleteNativeHook(options.name, hook);

                  if (ownsController())
                    controller?.state(result.exitCode === 0 ? "exited" : "failed");
                });
              })
              .catch(() => {
                // Monitor wait() rejection does not prove the process exited; keep the durable
                // record and native stop hook intact until stop() confirms termination.
                hookFailed = true;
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
            let stoppedByFlight = false;
            let detachedShellHook = false;
            let activeFlight: InFlightLaunch | undefined;

            try {
              if (provider.startProcess) {
                activeFlight = beginFlight(options.name, launchId, gen, launchCloseSeq);
              }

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

              if (provider.startProcess && activeFlight) {
                const flight = activeFlight;

                if (flight.stopRequested) {
                  stoppedByFlight = true;

                  let preRes: Awaited<ReturnType<typeof exec>>;

                  try {
                    preRes = await exec(
                      stopOwnedScript({ dir, launchId, graceMs: 0, signalPid: false }),
                    );
                  } catch (preError) {
                    finishFlight(options.name, flight, undefined);
                    activeFlight = undefined;
                    throw new SandboxError(
                      "Process stop was requested before launch, and finalizing the stopped process record failed. Check process status or call stop() before retrying.",
                      {
                        code: "outcome_unknown",
                        cause: redactor.error(preError, provider.name, id),
                      },
                    );
                  }

                  finishFlight(options.name, flight, undefined);
                  activeFlight = undefined;

                  if (preRes.timedOut || (preRes.exitCode !== 0 && preRes.exitCode !== 42)) {
                    throw new SandboxError(
                      "Process stop was requested before launch, and finalizing the stopped process record could not be confirmed. Check process status or call stop() before retrying.",
                      { code: "outcome_unknown" },
                    );
                  }

                  if (
                    ownsController() ||
                    (flight.postStopGen !== undefined &&
                      activeGeneration.get(options.name) === flight.postStopGen)
                  ) {
                    controller?.state("exited");
                    controller?.ready(false);
                  }

                  throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
                }

                let hook: NativeHook;

                try {
                  hook = await provider.startProcess(id, {
                    command: wrapper,
                    cwd: "/workspace",
                    env: { ...env, ...options.env, ...defaults },
                    onChunk() {},
                  });
                } catch (launchError) {
                  finishFlight(options.name, flight, undefined);
                  activeFlight = undefined;
                  throw launchError;
                }

                launching = false;

                if (flight.stopRequested && launchCloseSeq < shared.closeSeq) {
                  await awaitPendingClosesAfter(launchCloseSeq);
                }

                const hookDetached = launchCloseSeq < shared.closedThrough;

                if (hookDetached) {
                  detachedShellHook = true;

                  const rememberDetachedPid = async () => {
                    if (hook.pid <= 0) return;
                    rememberKnownPid(options.name, launchId, gen, hook);

                    const persisted = await exec(
                      writeOwnedPidScript({ dir, launchId, pid: hook.pid }),
                    ).catch(() => undefined);

                    if (
                      persisted &&
                      !persisted.timedOut &&
                      (persisted.exitCode === 0 || persisted.exitCode === 42)
                    ) {
                      clearKnownPid(options.name, launchId);
                    }
                  };

                  const runDetachedFlightStop = async (): Promise<never> => {
                    stoppedByFlight = true;
                    let finalRes: Awaited<ReturnType<typeof exec>>;

                    try {
                      finalRes = await exec(
                        stopOwnedScript({
                          dir,
                          launchId,
                          graceMs: flight.stopGraceMs,
                          signalPid: true,
                          requirePid: true,
                          pid: hook.pid,
                        }),
                      );
                    } catch (finalError) {
                      await rememberDetachedPid();
                      finishFlight(options.name, flight, undefined);
                      activeFlight = undefined;
                      throw new SandboxError(
                        "Process stop was requested during launch, and finalizing the stopped process record failed. Check process status or call stop() before retrying.",
                        {
                          code: "outcome_unknown",
                          cause: redactor.error(finalError, provider.name, id),
                        },
                      );
                    }

                    if (
                      finalRes.timedOut ||
                      (finalRes.exitCode !== 0 && finalRes.exitCode !== 42)
                    ) {
                      await rememberDetachedPid();
                      finishFlight(options.name, flight, undefined);
                      activeFlight = undefined;
                      throw new SandboxError(
                        "Process stop was requested during launch, and finalizing the stopped process record could not be confirmed. Check process status or call stop() before retrying.",
                        { code: "outcome_unknown" },
                      );
                    }

                    clearKnownPid(options.name, launchId);
                    finishFlight(options.name, flight, undefined);
                    activeFlight = undefined;

                    if (
                      ownsController() ||
                      (flight.postStopGen !== undefined &&
                        activeGeneration.get(options.name) === flight.postStopGen)
                    ) {
                      controller?.state("exited");
                      controller?.ready(false);
                    }

                    throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
                  };

                  if (flight.stopRequested) {
                    await runDetachedFlightStop();
                  }

                  let pidRes: Awaited<ReturnType<typeof exec>>;

                  try {
                    pidRes = await exec(writeOwnedPidScript({ dir, launchId, pid: hook.pid }));
                  } catch (error) {
                    rememberKnownPid(options.name, launchId, gen, hook);
                    finishFlight(options.name, flight, undefined);
                    activeFlight = undefined;
                    throw new SandboxError(
                      "Process start failed while recording PID, and the provider monitor was detached before termination could be confirmed. Check process status or call stop() before retrying.",
                      {
                        code: "outcome_unknown",
                        cause: redactor.error(error, provider.name, id),
                      },
                    );
                  }

                  if (pidRes.timedOut || (pidRes.exitCode !== 0 && pidRes.exitCode !== 42)) {
                    rememberKnownPid(options.name, launchId, gen, hook);
                    finishFlight(options.name, flight, undefined);
                    activeFlight = undefined;
                    throw new SandboxError(
                      "Process start failed while recording PID, and the provider monitor was detached before termination could be confirmed. Check process status or call stop() before retrying.",
                      { code: "outcome_unknown" },
                    );
                  }

                  // Re-check stopRequested in case stop() arrived while writeOwnedPidScript was in flight;
                  // never fall through to the live-hook stopFlightHook path for a detached hook.
                  if (flight.stopRequested) {
                    await runDetachedFlightStop();
                  }

                  finishFlight(options.name, flight, undefined);
                  activeFlight = undefined;
                } else {
                  // Live hook: publish native entry and complete the flight immediately so a stalled
                  // PID write never blocks stop() from invoking the live hook.
                  if (ownsController()) {
                    ownedHook = hook;
                    native.set(options.name, { hook, launchId, closeSeq: launchCloseSeq });
                    finishFlight(options.name, flight, hook);
                  } else {
                    finishFlight(options.name, flight, undefined);
                  }

                  activeFlight = undefined;

                  if (flight.stopRequested) {
                    stoppedByFlight = true;

                    if (launchCloseSeq < shared.closeSeq) {
                      await awaitPendingClosesAfter(launchCloseSeq);
                    }

                    const detachedNow = launchCloseSeq < shared.closedThrough;

                    if (detachedNow) {
                      detachedShellHook = true;
                      deleteNativeHook(options.name, hook);
                    } else {
                      try {
                        await stopFlightHook(options.name, flight, hook);
                      } catch (stopError) {
                        throw new SandboxError(
                          "Process stop was requested during launch, and stopping the arrived process failed. Check process status or call stop() before retrying.",
                          {
                            code: "outcome_unknown",
                            cause: redactor.error(stopError, provider.name, id),
                          },
                        );
                      }
                    }

                    let finalRes: Awaited<ReturnType<typeof exec>>;

                    try {
                      finalRes = await exec(
                        stopOwnedScript({
                          dir,
                          launchId,
                          graceMs: detachedNow ? flight.stopGraceMs : 0,
                          signalPid: detachedNow,
                          requirePid: detachedNow,
                          pid: detachedNow ? hook.pid : undefined,
                        }),
                      );
                    } catch (finalError) {
                      if (detachedNow && hook.pid > 0) {
                        rememberKnownPid(options.name, launchId, gen, hook);

                        const persisted = await exec(
                          writeOwnedPidScript({ dir, launchId, pid: hook.pid }),
                        ).catch(() => undefined);

                        if (
                          persisted &&
                          !persisted.timedOut &&
                          (persisted.exitCode === 0 || persisted.exitCode === 42)
                        ) {
                          clearKnownPid(options.name, launchId);
                        }
                      }

                      throw new SandboxError(
                        "Process stop was requested during launch, and finalizing the stopped process record failed. Check process status or call stop() before retrying.",
                        {
                          code: "outcome_unknown",
                          cause: redactor.error(finalError, provider.name, id),
                        },
                      );
                    }

                    if (
                      finalRes.timedOut ||
                      (finalRes.exitCode !== 0 && finalRes.exitCode !== 42)
                    ) {
                      if (detachedNow && hook.pid > 0) {
                        rememberKnownPid(options.name, launchId, gen, hook);

                        const persisted = await exec(
                          writeOwnedPidScript({ dir, launchId, pid: hook.pid }),
                        ).catch(() => undefined);

                        if (
                          persisted &&
                          !persisted.timedOut &&
                          (persisted.exitCode === 0 || persisted.exitCode === 42)
                        ) {
                          clearKnownPid(options.name, launchId);
                        }
                      }

                      throw new SandboxError(
                        "Process stop was requested during launch, and finalizing the stopped process record could not be confirmed. Check process status or call stop() before retrying.",
                        { code: "outcome_unknown" },
                      );
                    }

                    if (
                      ownsController() ||
                      (flight.postStopGen !== undefined &&
                        activeGeneration.get(options.name) === flight.postStopGen)
                    ) {
                      controller?.state("exited");
                      controller?.ready(false);
                    }

                    throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
                  }

                  if (ownsController()) {
                    try {
                      const pidRes = await exec(
                        writeOwnedPidScript({ dir, launchId, pid: hook.pid }),
                      );

                      if (pidRes.timedOut || (pidRes.exitCode !== 0 && pidRes.exitCode !== 42)) {
                        throw new SandboxError(
                          `Failed to record PID for process ${options.name}.`,
                          { code: "provider" },
                        );
                      }
                    } catch (error) {
                      if (!ownsController()) throw error;

                      await awaitPendingClosesAfter(launchCloseSeq);

                      if (launchCloseSeq < shared.closedThrough) {
                        detachedShellHook = true;
                        rememberKnownPid(options.name, launchId, gen, hook);
                        deleteNativeHook(options.name, hook);
                        throw new SandboxError(
                          "Process start failed while recording PID, and the provider monitor was detached before termination could be confirmed. Check process status or call stop() before retrying.",
                          {
                            code: "outcome_unknown",
                            cause: redactor.error(error, provider.name, id),
                          },
                        );
                      }

                      try {
                        await hook.stop({ graceMs: 0 });
                      } catch (stopError) {
                        // Keep the process record and native stop handle intact when termination cannot be confirmed.
                        throw new SandboxError(
                          "Process start failed while recording PID, and stopping the launched process also failed. Check process status or call stop() before retrying.",
                          {
                            code: "outcome_unknown",
                            cause: redactor.error(stopError, provider.name, id),
                          },
                        );
                      }

                      deleteNativeHook(options.name, hook);

                      if (ownsController()) controller?.state("failed");

                      if (startSignal?.aborted)
                        throw new SandboxError("Process start aborted.", { code: "aborted" });
                      throw error;
                    }
                  }
                }

                const exited = hook.wait().then((result) => {
                  early = result.exitCode ?? 137;

                  return result;
                });

                // Only a race signal for start(); the chain below records a failed wait.
                hookExit = exited.catch(() => {
                  hookFailed = true;
                });
                exitRecorded = exited
                  .then(async (result) => {
                    if (!ownsController()) return;

                    const recRes = await exec(
                      stopOwnedScript({
                        dir,
                        launchId,
                        graceMs: 0,
                        signalPid: false,
                        exitCode: result.exitCode ?? 137,
                        keepRedact: true,
                      }),
                    );

                    if (recRes.timedOut || (recRes.exitCode !== 0 && recRes.exitCode !== 42)) {
                      hookFailed = true;

                      return;
                    }

                    deleteNativeHook(options.name, hook);
                  })
                  .catch(() => {
                    // Monitor wait() rejection does not prove the process exited; keep the durable
                    // record and native stop hook intact until stop() confirms termination.
                    hookFailed = true;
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
              if (activeFlight) finishFlight(options.name, activeFlight, undefined);

              if (stoppedByFlight) throw error;

              // The supervisor or native hook may still be running, so keep its records and stop
              // handle intact: a retry reports it as running and box.process(name).stop() still works.
              if (
                (launching || ownedHook || detachedShellHook) &&
                error instanceof SandboxError &&
                error.code === "outcome_unknown"
              )
                throw error;

              if (ownedHook) deleteNativeHook(options.name, ownedHook);

              if (ownsController()) controller?.state("failed");

              if (ownsController() && (await isStillOwned())) {
                await provider.files.remove(id, sedPath, { recursive: false }).catch(() => {});

                if (secretsPath) {
                  await provider.files
                    .remove(id, secretsPath, { recursive: false })
                    .catch(() => {});
                }

                await provider.files
                  .remove(id, `${dir}/spec.json`, { recursive: false })
                  .catch(() => {});
              }

              if (startSignal?.aborted)
                throw new SandboxError("Process start aborted.", { code: "aborted" });
              throw error;
            }
          }

          let abortCleaned = false;

          const abortOwned = async (): Promise<never> => {
            if (launched && !abortCleaned) {
              abortCleaned = true;

              let activeOwnedHook = ownedHook;

              if (activeOwnedHook && launchCloseSeq < shared.closeSeq) {
                await awaitPendingClosesAfter(launchCloseSeq);

                if (launchCloseSeq < shared.closedThrough) {
                  deleteNativeHook(options.name, activeOwnedHook);
                  activeOwnedHook = undefined;
                }
              }

              if (activeOwnedHook) {
                try {
                  await activeOwnedHook.stop({ graceMs: 1000 });
                } catch (stopError) {
                  // Stop could not confirm the provider process terminated; keep the process record intact
                  // so retries cannot launch a duplicate and callers see outcome_unknown.
                  throw new SandboxError(
                    "Process start aborted, but stopping the launched process failed. Check process status or call stop() before retrying.",
                    {
                      code: "outcome_unknown",
                      cause: redactor.error(stopError, provider.name, id),
                    },
                  );
                }

                deleteNativeHook(options.name, activeOwnedHook);

                if (!streams) {
                  let finalResult: Awaited<ReturnType<typeof exec>>;

                  try {
                    finalResult = await exec(
                      stopOwnedScript({ dir, launchId, graceMs: 0, signalPid: false }),
                    );
                  } catch (stopError) {
                    throw new SandboxError(
                      "Process start aborted, but finalizing the stopped process record failed. Check process status or call stop() before retrying.",
                      {
                        code: "outcome_unknown",
                        cause: redactor.error(stopError, provider.name, id),
                      },
                    );
                  }

                  if (
                    finalResult.timedOut ||
                    (finalResult.exitCode !== 0 && finalResult.exitCode !== 42)
                  ) {
                    throw new SandboxError(
                      "Process start aborted, but finalizing the stopped process record could not be confirmed. Check process status or call stop() before retrying.",
                      { code: "outcome_unknown" },
                    );
                  }

                  if (ownsController()) {
                    controller?.state("exited");
                    controller?.ready(false);
                    activeGeneration.set(options.name, nextGen());
                  }
                } else {
                  await withStreamLock(options.name, async () => {
                    if (await isStillOwned()) {
                      if (!(await files.exists(`${dir}/exit`)))
                        await files.write(`${dir}/exit`, "143").catch(() => {});
                      await provider.files
                        .remove(id, `${dir}/redact.sed`, { recursive: false })
                        .catch(() => {});
                      await provider.files
                        .remove(id, `${dir}/redact.txt`, { recursive: false })
                        .catch(() => {});
                    }

                    // Check in-memory generation synchronously with no await before mutating the handle.
                    if (ownsController()) {
                      controller?.state("exited");
                      controller?.ready(false);
                      activeGeneration.set(options.name, nextGen());
                    }
                  });
                }
              } else if (streams) {
                throw new SandboxError(
                  `Process start aborted, but no active native monitor is available to stop ${options.name}. Check process status or destroy the sandbox.`,
                  { code: "outcome_unknown" },
                );
              } else {
                // Atomically verify launchId and stop under the guest record lock so a
                // replacement started after this launch exited can never be signalled.
                let stopResult: Awaited<ReturnType<typeof exec>>;

                try {
                  stopResult = await exec(
                    stopOwnedScript({
                      dir,
                      launchId,
                      graceMs: 1000,
                      requirePid: Boolean(provider.startProcess),
                    }),
                  );
                } catch (stopError) {
                  throw new SandboxError(
                    "Process start aborted, but stopping the launched process failed. Check process status or call stop() before retrying.",
                    {
                      code: "outcome_unknown",
                      cause: redactor.error(stopError, provider.name, id),
                    },
                  );
                }

                if (
                  stopResult.timedOut ||
                  (stopResult.exitCode !== 0 && stopResult.exitCode !== 42)
                ) {
                  throw new SandboxError(
                    "Process start aborted, but stopping the launched process could not be confirmed. Check process status or call stop() before retrying.",
                    { code: "outcome_unknown" },
                  );
                }

                // Update the shared handle ONLY if no newer launch has taken ownership in memory.
                if (ownsController()) {
                  controller?.state("exited");
                  controller?.ready(false);
                }
              }
            }

            throw new SandboxError("Process start aborted.", { code: "aborted" });
          };

          const raceStartAbort = async <T>(promise: Promise<T>): Promise<T | "aborted"> => {
            if (!startSignal) return promise;

            if (startSignal.aborted) return "aborted";

            let onAbort: (() => void) | undefined;

            const aborted = new Promise<"aborted">((resolve) => {
              onAbort = () => resolve("aborted");
              startSignal.addEventListener("abort", onAbort, { once: true });
            });

            try {
              return await Promise.race([promise, aborted]);
            } finally {
              if (onAbort) startSignal.removeEventListener("abort", onAbort);
            }
          };

          const assertOwned = () => {
            if (!ownsController())
              throw new SandboxError("Process start aborted by stop().", { code: "aborted" });
          };

          const parseOwnedLaunchId = (raw: string): string => {
            try {
              parseProcessRecord(raw);
              const parsed: unknown = JSON.parse(raw);

              if (isObject(parsed) && "launchId" in parsed && isString(parsed.launchId))
                return parsed.launchId;
            } catch (error) {
              throw new SandboxError(
                `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
              );
            }

            throw new SandboxError(
              `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
              { code: "outcome_unknown" },
            );
          };

          const assertReadyOwned = async (): Promise<"running" | "exited"> => {
            assertOwned();

            if (!streams) {
              let wire = "";
              let oversized = false;
              let checkOutcome: Awaited<ReturnType<typeof exec>> | "aborted";

              try {
                checkOutcome = await raceStartAbort(
                  exec(checkOwnedStateScript({ dir }), {}, undefined, (text) => {
                    if (Buffer.byteLength(wire) + Buffer.byteLength(text) > 1_048_576) {
                      oversized = true;
                    } else {
                      wire += text;
                    }
                  }),
                );
              } catch (error) {
                if (startSignal?.aborted) return await abortOwned();

                throw new SandboxError(
                  `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                  { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
                );
              }

              if (checkOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

              if (checkOutcome.exitCode === 42)
                throw new SandboxError("Process start aborted by stop().", { code: "aborted" });

              if (checkOutcome.timedOut || checkOutcome.exitCode !== 0 || oversized) {
                throw new SandboxError(
                  `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                  { code: "outcome_unknown" },
                );
              }

              const separator = wire.indexOf("\0");

              if (separator < 0) {
                throw new SandboxError(
                  `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                  { code: "outcome_unknown" },
                );
              }

              const state = wire.slice(separator + 1);

              if (state !== "running" && state !== "exited") {
                throw new SandboxError(
                  `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                  { code: "outcome_unknown" },
                );
              }

              const recordLaunchId = parseOwnedLaunchId(wire.slice(0, separator));

              if (recordLaunchId !== launchId)
                throw new SandboxError("Process start aborted by stop().", { code: "aborted" });

              assertOwned();

              if (state === "exited") return "exited";

              if (hookFailed && early === undefined) {
                throw new SandboxError(
                  `Process readiness outcome unknown for ${options.name}. The provider monitor failed before readiness was confirmed. Check process status or call stop().`,
                  { code: "outcome_unknown" },
                );
              }

              return early !== undefined ? "exited" : "running";
            }

            let rawOutcome: { text: string } | "aborted";

            try {
              rawOutcome = await raceStartAbort(
                files.read(`${dir}/spec.json`).then((text) => ({ text })),
              );
            } catch (error) {
              if (startSignal?.aborted) return await abortOwned();

              let absentOutcome: { v: boolean } | "aborted" | undefined;

              if (error instanceof SandboxError) {
                try {
                  absentOutcome = await raceStartAbort(
                    isAbsent(error, `${dir}/spec.json`).then((v) => ({ v })),
                  );
                } catch {}
              }

              if (absentOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

              if (absentOutcome?.v)
                throw new SandboxError("Process start aborted by stop().", { code: "aborted" });

              throw new SandboxError(
                `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
              );
            }

            if (rawOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

            const recordLaunchId = parseOwnedLaunchId(rawOutcome.text);

            if (recordLaunchId !== launchId)
              throw new SandboxError("Process start aborted by stop().", { code: "aborted" });

            let exitOutcome: { v: boolean } | "aborted";

            try {
              exitOutcome = await raceStartAbort(files.exists(`${dir}/exit`).then((v) => ({ v })));
            } catch (error) {
              if (startSignal?.aborted) return await abortOwned();

              throw new SandboxError(
                `Process readiness outcome unknown for ${options.name}. Could not verify process ownership; the process may still be running. Check process status or call stop().`,
                { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
              );
            }

            if (exitOutcome === "aborted" || startSignal?.aborted) return await abortOwned();

            assertOwned();

            if (hookFailed && early === undefined && !exitOutcome.v) {
              throw new SandboxError(
                `Process readiness outcome unknown for ${options.name}. The provider monitor failed before readiness was confirmed. Check process status or call stop().`,
                { code: "outcome_unknown" },
              );
            }

            return early !== undefined || exitOutcome.v ? "exited" : "running";
          };

          try {
            if (startSignal?.aborted) return await abortOwned();

            if (!options.ready) {
              // Native hooks get the same ~100 ms window the shell launcher checks in the guest.
              if (early === undefined && hookExit)
                await raceStartAbort(Promise.race([hookExit, delay(100)]));

              if (startSignal?.aborted) return await abortOwned();

              assertOwned();
              const code = launched ? early : 1;
              controller?.state(code === undefined ? "running" : code === 0 ? "exited" : "failed");
              controller?.ready(code === undefined || code === 0);

              return;
            }

            assertOwned();

            if (launched) controller?.state("running");
            const end = Date.now() + (options.readyTimeoutMs ?? 60_000);
            let readyCursor: string | undefined;
            let readyTail = "";
            let exited = false;
            const lastLines = () => readyTail.replace(/\n$/, "").split("\n").slice(-50).join("\n");

            do {
              if (startSignal?.aborted) return await abortOwned();
              assertOwned();

              if (early !== undefined && exitRecorded) {
                const recOutcome = await raceStartAbort(exitRecorded);

                if (recOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
                assertOwned();
              }

              const pageOutcome = await raceStartAbort(
                handle.logs({ after: readyCursor, maxBytes: 1_048_576 }),
              );

              if (pageOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
              assertOwned();
              const page = pageOutcome;
              readyCursor = page.nextCursor;
              readyTail = Buffer.from(readyTail + page.text)
                .subarray(-262_144)
                .toString();

              const exitedOutcome = await raceStartAbort(files.exists(`${dir}/exit`));

              if (exitedOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
              assertOwned();
              exited = exitedOutcome || early !== undefined;

              if (exited && page.truncated) continue;

              if (exited) {
                if (early !== undefined && exitRecorded) {
                  const recOutcome = await raceStartAbort(exitRecorded);

                  if (recOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
                }

                await assertReadyOwned();

                // Drain any log bytes flushed by exitRecorded after the earlier page read.
                let finalPage: { text: string; nextCursor: string; truncated: boolean };

                do {
                  const drainOutcome = await raceStartAbort(
                    handle.logs({ after: readyCursor, maxBytes: 1_048_576 }),
                  );

                  if (drainOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
                  assertOwned();
                  finalPage = drainOutcome;
                  readyCursor = finalPage.nextCursor;

                  if (finalPage.text) {
                    readyTail = Buffer.from(readyTail + finalPage.text)
                      .subarray(-262_144)
                      .toString();
                  }
                } while (finalPage.truncated);

                const infoOutcome = await raceStartAbort(info(options.name));

                if (infoOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
                await assertReadyOwned();
                controller?.state(infoOutcome.status);
                throw new SandboxError(
                  `Process exited before readiness. Exit ${infoOutcome.exitCode}. Check the last logs: ${lastLines()}`,
                  { code: "process_exited" },
                );
              }

              if ("log" in options.ready) {
                options.ready.log.lastIndex = 0;

                if (options.ready.log.test(readyTail)) {
                  if ((await assertReadyOwned()) === "exited") {
                    exited = true;
                    continue;
                  }

                  controller?.ready(true);

                  return;
                }
              } else if (port) {
                if (
                  options.ready &&
                  ("port" in options.ready || "http" in options.ready) &&
                  options.ready.from === "sandbox"
                ) {
                  const httpPath =
                    "http" in options.ready ? (options.ready.http.path ?? "/") : undefined;

                  const probeOutcome = await raceStartAbort(
                    probeInsideSandbox(port, httpPath, Math.max(1, end - Date.now()), startSignal),
                  );

                  if (probeOutcome === "aborted" || startSignal?.aborted) return await abortOwned();
                  assertOwned();

                  if (probeOutcome === "unsupported")
                    throw new SandboxError(
                      "In-sandbox readiness check failed. None of python3, node, bash, nc, curl, or wget are available in the sandbox. Install one or use preview/log readiness.",
                      { code: "unsupported" },
                    );

                  if (probeOutcome === "ready") {
                    const accessOutcome = await raceStartAbort(
                      preview(port).catch(() => undefined),
                    );

                    if (accessOutcome === "aborted" || startSignal?.aborted)
                      return await abortOwned();
                    assertOwned();

                    if ((await assertReadyOwned()) === "exited") {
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

                    if (previewOutcome === "aborted" || startSignal?.aborted)
                      return await abortOwned();
                    assertOwned();

                    // Re-check native exit before publishing readiness so an immediate boot crash is
                    // never masked by a placeholder preview or an exit arriving during the port probe.
                    if (
                      early === undefined &&
                      !hookFailed &&
                      hookExit &&
                      provider.previewMode === "placeholder"
                    ) {
                      const settleOutcome = await raceStartAbort(
                        Promise.race([hookExit, delay(50)]),
                      );

                      if (settleOutcome === "aborted" || startSignal?.aborted)
                        return await abortOwned();
                      assertOwned();
                    }

                    if ((await assertReadyOwned()) === "exited") {
                      exited = true;
                      continue;
                    }

                    const access = previewOutcome;
                    controller?.access(access.url);
                    controller?.ready(true);

                    return;
                  } catch (error) {
                    if (startSignal?.aborted) return await abortOwned();

                    if (!(error instanceof SandboxError) || error.code !== "port_not_ready")
                      throw error;
                  }
                }
              }

              if (Date.now() >= end) break;
              await raceStartAbort(delay(25));
              assertOwned();
            } while (exited || Date.now() <= end);

            if (startSignal?.aborted) return await abortOwned();
            await assertReadyOwned();

            throw new SandboxError(
              `Process is still running but readiness timed out. No readiness signal arrived. Inspect logs: ${lastLines()}`,
              { code: "timeout" },
            );
          } catch (error) {
            if (
              error instanceof SandboxError &&
              (error.code === "aborted" || error.code === "outcome_unknown")
            )
              throw error;

            if (startSignal?.aborted) return await abortOwned();
            throw error;
          }
        };

        await launch(options.signal, launchCloseSeq);

        // Pin the handle returned by start() to its claimed launchId so a delayed stop() never
        // kills a replacement started under the same name, while box.process(name) stays live.
        return {
          name: handle.name,
          get status() {
            return handle.status;
          },
          get url() {
            return handle.url;
          },
          get ready() {
            return handle.ready;
          },
          logs: (logOptions) => handle.logs(logOptions),
          lines: (lineOptions) => handle.lines(lineOptions),
          wait: (waitOptions) => handle.wait(waitOptions),
          stop: (stopOptions) =>
            controller
              ? controller.stopLaunch(stopOptions, pinnedLaunchId)
              : handle.stop(stopOptions),
          restart: () =>
            safe(async () => {
              if (controller) await controller.stopLaunch({}, pinnedLaunchId);
              else await handle.stop();

              if (streams && provider.startProcess) {
                const release = reserveStreamName(provider, id, options.name);

                if (!release) invalid(`Process ${options.name} is already running`);
                const restartCloseSeq = shared.closeSeq;
                shared.activeStarts++;

                try {
                  if (
                    (await files.exists(`${dir}/spec.json`)) &&
                    !(await files.exists(`${dir}/exit`))
                  )
                    invalid(`Process ${options.name} is already running`);

                  await launch(undefined, restartCloseSeq);
                } finally {
                  shared.activeStarts = Math.max(0, shared.activeStarts - 1);
                  pruneProcessStateIfIdle(provider, id, shared);
                  release();
                }
              } else await launch(undefined, shared.closeSeq);
            }),
        };
      } finally {
        shared.activeStarts = Math.max(0, shared.activeStarts - 1);
        pruneProcessStateIfIdle(provider, id, shared);
      }
    });
  }

  return {
    start,
    process,
    dispose,
    beginProviderClose,
    cancelProviderClose,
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
