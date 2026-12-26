/**
 * Cathedral (https://cathedral.computer) confidential sandboxes (AMD SEV-SNP) through its
 * REST API, with `fetch` and no peer package.
 *
 * Default template is `sealed-4x8` (4 vCPU, 8 GiB RAM, 50 GiB disk, $0.02/hr) on `amd_sev_snp`,
 * matching the 4 vCPU / 8 GiB benchmark track. All six catalog sealed sizes (`sealed-1x2` through
 * `sealed-12x24`) are supported via `size` or `template`.
 */
import { randomUUID } from "node:crypto";
import { SandboxError } from "../../errors.js";
import {
  createDeadline,
  createHttpClient,
  httpStatus,
  neverSent,
  type Fetch,
  type HttpRequest,
} from "../../http.js";
import { createNativeApi, type NativeApi } from "../../native.js";
import type {
  CreateInput,
  ExecInput,
  ExecResult,
  Labels,
  Preview,
  Provider,
  ProviderFiles,
} from "../../provider.js";
import { files as guestFiles, type Guest } from "../../shared/guest.js";
import type { JsonObject } from "../../shared/json.js";
import { isString } from "../../shared/narrow.js";
import { quote } from "../../shared/shell.js";
import {
  allocLabel,
  coming,
  ending,
  keyLabel,
  leakPatterns,
  parseAsyncExec,
  parseOpenedPort,
  parseSandbox,
  parseSandboxAnswer,
  parseSandboxList,
  parseSyncExec,
  parseUsageMetrics,
  toInfo,
  type CathedralSandbox,
  type SandboxAnswer,
  type SyncExecAnswer,
} from "./api.js";
import { fail, mapError, provider as name, refusals } from "./errors.js";
import {
  discardCommand,
  execDir,
  inlineBytes,
  joinCommand,
  killCommand,
  readChunkBytes,
  readCommand,
  trailerPrefix,
  wrappedCommand,
  writeChunkBytes,
  writeCommand,
} from "./exec.js";

/** Cathedral's API surface: `control` (`/v1` on `https://cathedral.computer`). */
export type CathedralPlane = "control";

export type CathedralCapability = "pause" | "network-policy" | "size";

export interface CathedralOptions {
  /** Defaults to CATHEDRAL_API_KEY. */
  apiKey?: string;
  /** The Cathedral API host. Default: CATHEDRAL_API_URL, else https://cathedral.computer. */
  baseUrl?: string;
  /**
   * The confidential sandbox size template to use when `size` is omitted.
   * Default: `sealed-4x8` (4 vCPU, 8 GiB RAM, 50 GiB disk, $0.02/hr).
   */
  template?: string;
  /** Optional public OCI image (e.g. `docker.io/library/node:22-bookworm`). */
  image?: string;
  /**
   * Default sandbox lifetime in ms when `CreateInput.timeoutMs` is omitted.
   * 60 seconds to 24 hours. Default: 1 hour (3,600,000 ms).
   */
  timeoutMs?: number;
  /**
   * Maximum spend cap in USD for created sandboxes (`max_spend_usd`).
   * Default: computed automatically from template rate and lifetime with safety headroom.
   */
  maxSpendUsd?: string | number;
  /** How long a preview port link lives (60s to 1h). Default: 1 hour. */
  previewTtlMs?: number;
  /** Deadline for each control-plane request, retries included. Default: 60 seconds. */
  requestTimeoutMs?: number;
  /** For tests. */
  fetch?: Fetch;
}

/** Resolved connection settings for Cathedral. */
export interface CathedralConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/** `box.native`: Cathedral's API with this adapter's key, `{id}` bound to the sandbox. */
export type CathedralNative = NativeApi<CathedralPlane>;

export type CathedralProvider = Provider<CathedralNative, CathedralCapability> & {
  /** Account-level calls, such as `api.request("GET", "/sandboxes/catalog")`. */
  readonly api: NativeApi<CathedralPlane>;
};

/** Cathedral's confidential sandbox sizes (`GET /v1/sandboxes/catalog`). */
const tiers = [
  { template: "sealed-1x2", cpu: 1, memoryMb: 2048, hourlyUsd: 0.005 },
  { template: "sealed-2x4", cpu: 2, memoryMb: 4096, hourlyUsd: 0.01 },
  { template: "sealed-4x8", cpu: 4, memoryMb: 8192, hourlyUsd: 0.02 },
  { template: "sealed-6x12", cpu: 6, memoryMb: 12288, hourlyUsd: 0.03 },
  { template: "sealed-8x16", cpu: 8, memoryMb: 16384, hourlyUsd: 0.04 },
  { template: "sealed-12x24", cpu: 12, memoryMb: 24576, hourlyUsd: 0.06 },
] as const;

type Tier = (typeof tiers)[number];

const presets: Record<"small" | "medium" | "large", Tier> = {
  small: tiers[1],
  medium: tiers[2],
  large: tiers[4],
};

const tierByTemplate = new Map<string, Tier>(tiers.map((tier) => [tier.template, tier]));

const validDiskGib = new Set([10, 20, 50, 100]);

const defaultTemplate = "sealed-4x8";
const defaultLifetimeMs = 3_600_000;
const minLifetimeSeconds = 60;
const maxLifetimeSeconds = 86_400;
const maxSyncExecSeconds = 45;
const maxAsyncExecSeconds = 14_400;
const maxSpendCapUsd = 1000;

/** Run once at create so `/workspace` and the exec supervisor directory exist. */
const setupCommand = [
  "set -e",
  `mkdir -p /workspace ${execDir}`,
  "command -v python3 setsid base64 tail head wc >/dev/null",
].join("; ");

const cleanupMs = 30_000;
const capacityBudgetMs = 120_000;
const runningWaitMs = 300_000;
const shellMs = 45_000;
const transferConcurrency = 4;
const tokenGraceMs = 300_000;

const backoffMs = (attempt: number) => Math.min(10_000, 500 * 2 ** attempt);

const isUnknown = (cause: unknown): cause is SandboxError =>
  cause instanceof SandboxError && cause.code === "outcome_unknown";

const isGone = (cause: unknown) => cause instanceof SandboxError && cause.code === "not_found";

const capacityCodes: ReadonlySet<string> = new Set([
  "sealed_capacity_unavailable",
  "sealed_pool_throttled",
  "sealed_pool_unavailable",
  "api_overloaded",
]);

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);

    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }

    signal?.addEventListener("abort", done, { once: true });
  });
}

async function pool<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  let failure: { readonly error: unknown } | undefined;

  const worker = async () => {
    for (const [index, item] of queue) {
      if (failure) return;

      try {
        results[index] = await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(transferConcurrency, items.length) }, worker));

  if (failure) throw failure.error;

  return results;
}

/** Resolve Cathedral credentials and endpoint from options or environment. */
export function resolveConfig(
  options: Pick<CathedralOptions, "apiKey" | "baseUrl"> = {},
): CathedralConfig {
  const apiKey = (options.apiKey ?? process.env.CATHEDRAL_API_KEY)?.trim();

  if (!apiKey)
    throw fail(
      "the API key is missing. Authentication is required. Set CATHEDRAL_API_KEY or pass apiKey",
      "auth",
    );

  const baseUrl = (options.baseUrl ?? process.env.CATHEDRAL_API_URL ?? "https://cathedral.computer")
    .trim()
    .replace(/\/+$/, "");

  return { apiKey, baseUrl };
}

interface ResolvedTierAndDisk {
  readonly template: string;
  readonly tier: Tier | undefined;
  readonly diskGib: number | undefined;
}

function resolveTierAndDisk(
  size: CreateInput["size"],
  fallbackTemplate: string,
): ResolvedTierAndDisk {
  if (size === undefined) {
    return {
      template: fallbackTemplate,
      tier: tierByTemplate.get(fallbackTemplate),
      diskGib: undefined,
    };
  }

  const wanted = isString(size) ? presets[size] : size;
  const tier = tiers.find((t) => t.cpu === wanted.cpu && t.memoryMb === wanted.memoryMb);

  if (!tier)
    throw fail(
      "size must be one of Cathedral's confidential sizes: 1/2, 2/4, 4/8, 6/12, 8/16 or 12/24 (vCPU / GiB)",
      "unsupported",
    );

  const diskGib = isString(size) ? undefined : size.diskGb;

  if (diskGib !== undefined && !validDiskGib.has(diskGib))
    throw fail("diskGb must be one of 10, 20, 50 or 100 GiB", "unsupported");

  return { template: tier.template, tier, diskGib };
}

function secondsInRange(ms: number, option: string, min: number, max: number): number {
  const value = Math.ceil(ms / 1000);

  if (!Number.isFinite(value) || value < min || value > max)
    throw fail(`${option} must be between ${min} and ${max} seconds`, "unsupported");

  return value;
}

function computeMaxSpendUsd(
  tier: Tier | undefined,
  lifetimeSeconds: number,
  diskGib: number | undefined,
  override: string | number | undefined,
): string {
  if (override !== undefined) {
    const numeric = Number(override);

    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > maxSpendCapUsd)
      throw fail("maxSpendUsd must be greater than 0 and at most 1000", "invalid_argument");

    return numeric.toFixed(2);
  }

  const hourly = tier?.hourlyUsd ?? 0.06;

  const extraDiskHourly =
    diskGib !== undefined && diskGib > 50 ? ((diskGib - 50) * 0.02) / (30 * 24) : 0;

  const holdUsd = (hourly + extraDiskHourly) * (lifetimeSeconds / 3600);
  // Add a small buffer (1.5x + $0.01) rounded up to cents so Cathedral's hold check always passes.
  const buffered = Math.min(maxSpendCapUsd, Math.ceil((holdUsd * 1.5 + 0.01) * 100) / 100);

  return Math.max(0.01, buffered).toFixed(2);
}

const execRefused = (cause: unknown) => {
  const status = httpStatus(cause);

  return (
    neverSent(cause) ||
    (status !== undefined &&
      status.status !== 504 &&
      cause instanceof SandboxError &&
      cause.code === "unavailable" &&
      (status.code === undefined || refusals.has(status.code)))
  );
};

export function createCathedralProvider(options: CathedralOptions = {}): CathedralProvider {
  const root = (options.baseUrl ?? process.env.CATHEDRAL_API_URL ?? "https://cathedral.computer")
    .trim()
    .replace(/\/+$/, "");

  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const previewTtlSeconds = Math.ceil((options.previewTtlMs ?? 3_600_000) / 1000);
  const defaultTemplateName = options.template ?? defaultTemplate;
  const defaultTimeoutMs = options.timeoutMs ?? defaultLifetimeMs;

  if (!Number.isFinite(previewTtlSeconds) || previewTtlSeconds < 60 || previewTtlSeconds > 3600)
    throw fail("previewTtlMs must be between 1 minute and 1 hour", "invalid_argument");

  if (options.timeoutMs !== undefined)
    secondsInRange(options.timeoutMs, "timeoutMs", minLifetimeSeconds, maxLifetimeSeconds);

  const natives = new Map<string, CathedralNative>();
  const tokens = new Map<string, number>();

  const prune = () => {
    const now = Date.now();

    for (const [old, until] of tokens) if (until <= now) tokens.delete(old);
  };

  const keep = (value: string, forMs: number) => {
    prune();
    tokens.set(value, Date.now() + forMs);
  };

  function apiKey() {
    return resolveConfig(options).apiKey;
  }

  const http = createHttpClient<CathedralPlane>({
    provider: name,
    label: "Cathedral",
    planes: {
      control: {
        baseUrl: `${root}/v1`,
        auth: () => ({ Authorization: `Bearer ${apiKey()}` }),
        headers: {
          "X-Cathedral-Unsealed": "1",
          "X-Cathedral-Client": "sandbox-sdk",
        },
        redirectWrites: false,
      },
    },
    defaultPlane: "control",
    fetch: options.fetch,
    timeoutMs: requestTimeoutMs,
    idempotencyHeader: "Idempotency-Key",
    secrets: () => {
      prune();

      return [options.apiKey ?? process.env.CATHEDRAL_API_KEY, ...tokens.keys()];
    },
    credentialPatterns: leakPatterns,
    authHint: "Set CATHEDRAL_API_KEY to a valid Cathedral API key.",
    mapError,
  });

  const api = createNativeApi<CathedralPlane>({ http, placeholder: "id" });

  const sandboxPath = (id: string, route = "") => ({
    plane: "control" as const,
    path: `/sandboxes/{id}${route}`,
    params: { id },
    sandboxId: id,
  });

  async function readSandbox(id: string, request: Partial<HttpRequest<CathedralPlane>> = {}) {
    return parseSandbox(await http.json({ method: "GET", ...sandboxPath(id), ...request }));
  }

  async function listAll(
    labels: Labels,
    request: Partial<HttpRequest<CathedralPlane>> = {},
  ): Promise<CathedralSandbox[]> {
    const matched: CathedralSandbox[] = [];
    const labelEntries = Object.entries(labels);

    const firstFilter =
      labelEntries.length === 1 ? `${labelEntries[0]![0]}=${labelEntries[0]![1]}` : undefined;

    for (let offset = 0; ; offset += 100) {
      const page = parseSandboxList(
        await http.json({
          method: "GET",
          path: "/sandboxes",
          query: { limit: 100, offset, label: firstFilter },
          ...request,
        }),
      );

      for (const sandbox of page.sandboxes) {
        if (ending.has(sandbox.state)) continue;

        if (labelEntries.every(([k, v]) => sandbox.labels[k] === v)) matched.push(sandbox);
      }

      if (!page.hasMore || page.sandboxes.length < 100) break;
    }

    return matched;
  }

  function forget(id: string) {
    natives.delete(id);
  }

  async function destroy(id: string, budgetMs?: number) {
    const deadline = budgetMs === undefined ? undefined : createDeadline(budgetMs);
    const request: Partial<HttpRequest<CathedralPlane>> = deadline ? { deadline } : {};
    const idempotencyKey = `del-${randomUUID()}`;

    try {
      let last: unknown;

      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await http.request({
            method: "DELETE",
            ...sandboxPath(id),
            idempotencyKey,
            ...request,
          });

          return;
        } catch (error) {
          if (isGone(error)) return;

          const retryable =
            (httpStatus(error)?.status ?? 500) >= 500 ||
            (error instanceof SandboxError && error.code === "unavailable");

          if (!retryable) throw error;
          last = error;
        }

        const wait = 500 * 2 ** attempt;

        if (deadline && deadline.remaining() <= wait) break;
        await delay(wait);
      }

      let sandbox: CathedralSandbox | undefined;

      try {
        sandbox = await readSandbox(id, request);
      } catch (error) {
        if (!isGone(error)) throw last;
      }

      if (sandbox !== undefined && !ending.has(sandbox.state)) throw last;
    } finally {
      forget(id);
    }
  }

  async function untilRunning(id: string, signal?: AbortSignal) {
    const end = Date.now() + runningWaitMs;

    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
      const sandbox = await readSandbox(id);

      if (sandbox.state === "running" && !sandbox.paused && !sandbox.asleep) return;

      if (sandbox.state === "failed")
        throw fail(
          sandbox.errorCode ? `sandbox failed (${sandbox.errorCode})` : "sandbox failed to start",
          "provider",
          { sandboxId: id },
        );

      if (!coming.has(sandbox.state) && sandbox.state !== "running")
        throw fail(`the sandbox is ${sandbox.state}, not running`, "provider", { sandboxId: id });

      if (Date.now() >= end)
        throw fail("the sandbox did not reach running state in time", "timeout", { sandboxId: id });

      await delay(Math.min(2000, 250 * 2 ** attempt), signal);
    }
  }

  /** Run a synchronous exec (<= 45s) on Cathedral with Idempotency-Key. */
  async function syncExecRequest(
    id: string,
    command: string,
    timeoutSeconds: number,
    idempotencyKey: string,
    signal: AbortSignal | undefined,
  ): Promise<SyncExecAnswer> {
    let refused = 0;

    for (;;) {
      if (signal?.aborted) throw fail("the command was cancelled", "aborted", { sandboxId: id });

      try {
        return parseSyncExec(
          await http.json({
            method: "POST",
            ...sandboxPath(id, "/exec"),
            body: {
              command,
              timeout_seconds: Math.max(1, Math.min(maxSyncExecSeconds, timeoutSeconds)),
            },
            idempotencyKey,
            signal,
            timeoutMs: Math.max(requestTimeoutMs, (timeoutSeconds + 15) * 1000),
          }),
        );
      } catch (error) {
        if (signal?.aborted) throw error;

        if (execRefused(error) && refused < 5) {
          await delay(backoffMs(refused++), signal);
          continue;
        }

        throw error;
      }
    }
  }

  /** Run a background exec (> 45s) and long-poll until it exits or signal aborts. */
  async function asyncExecRequest(
    id: string,
    command: string,
    timeoutSeconds: number,
    idempotencyKey: string,
    signal: AbortSignal | undefined,
  ): Promise<{ answer: SyncExecAnswer; execId: string }> {
    const started = parseAsyncExec(
      await http.json({
        method: "POST",
        ...sandboxPath(id, "/execs"),
        body: {
          command,
          timeout_seconds: Math.max(1, Math.min(maxAsyncExecSeconds, timeoutSeconds)),
        },
        idempotencyKey,
        signal,
      }),
    );

    const execId = started.execId;

    try {
      let current = started;

      while (current.state === "running" || current.state === "pending") {
        if (signal?.aborted) throw fail("the command was cancelled", "aborted", { sandboxId: id });

        current = parseAsyncExec(
          await http.json({
            method: "GET",
            path: "/sandboxes/{id}/execs/{execId}",
            params: { id, execId },
            query: { wait: 25 },
            sandboxId: id,
            signal,
            timeoutMs: 40_000,
          }),
        );

        if (current.state === "running" || current.state === "pending")
          await delay(Math.min(2000, current.pollAfterS * 1000), signal);
      }

      return {
        execId,
        answer: {
          exitCode: current.exitCode ?? (current.timedOut ? 124 : 1),
          stdout: current.stdout,
          stderr: current.stderr,
          truncated: current.truncated,
          timedOut: current.timedOut || current.state === "timed_out",
          roomAlive: true,
        },
      };
    } catch (error) {
      if (signal?.aborted) {
        await http
          .cleanup({
            method: "DELETE",
            path: "/sandboxes/{id}/execs/{execId}",
            params: { id, execId },
            sandboxId: id,
          })
          .catch(() => {});
      }

      throw error;
    }
  }

  /** Kills a command's process group in the guest on a fresh bounded deadline. */
  async function killGroup(id: string, tag: string) {
    const deadline = createDeadline(cleanupMs);
    let last: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const answer = await syncExecRequest(
          id,
          killCommand(tag),
          30,
          `kill-${randomUUID()}`,
          deadline.signal,
        );

        if (answer.exitCode === 0) return;
        last = fail("the kill command did not exit cleanly", "outcome_unknown", { sandboxId: id });
      } catch (error) {
        last = error;

        if (isGone(error)) {
          const gone = await readSandbox(id, { timeoutMs: cleanupMs }).then(
            (sandbox) => ending.has(sandbox.state),
            (cause: unknown) => isGone(cause),
          );

          if (gone) return;
        }
      }
    }

    throw fail(
      "the command was cancelled, but its process group could not be confirmed killed. Destroy the sandbox before retrying",
      "outcome_unknown",
      { sandboxId: id, cause: last instanceof SandboxError ? last.message : undefined },
    );
  }

  async function shell(id: string, command: string, signal?: AbortSignal) {
    const deadline = createDeadline(shellMs).signal;

    const answer = await syncExecRequest(
      id,
      command,
      45,
      `sh-${randomUUID()}`,
      signal ? AbortSignal.any([deadline, signal]) : deadline,
    );

    if (answer.truncated)
      throw fail("a guest command's output was cut short", "provider", { sandboxId: id });

    if (answer.exitCode !== 0)
      throw fail(`a guest command failed (exit ${answer.exitCode})`, "provider", { sandboxId: id });

    return answer.stdout;
  }

  async function readChunk(
    id: string,
    path: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ) {
    const text = await shell(id, readCommand(path, offset, length), signal);
    const newline = text.indexOf("\n");
    const head = (newline < 0 ? text : text.slice(0, newline)).trim();

    if (head === "SDK_FILE_NOT_FOUND")
      throw fail("File does not exist", "file_not_found", { sandboxId: id });

    if (head === "SDK_NOT_A_FILE")
      throw fail("the path is not a regular file", "invalid_argument", { sandboxId: id });

    const size = Number(head);

    if (!Number.isSafeInteger(size) || size < 0 || newline < 0)
      throw fail("unexpected file read answer", "provider", { sandboxId: id });

    return { size, bytes: new Uint8Array(Buffer.from(text.slice(newline + 1).trim(), "base64")) };
  }

  async function readFile(id: string, path: string, range?: { offset: number; length: number }) {
    const start = range?.offset ?? 0;

    const first = await readChunk(
      id,
      path,
      start,
      Math.min(readChunkBytes, range?.length ?? readChunkBytes),
    );

    const end = Math.min(first.size, range === undefined ? first.size : start + range.length);
    const offsets: number[] = [];

    for (let offset = start + first.bytes.byteLength; offset < end; offset += readChunkBytes)
      offsets.push(offset);

    const rest = await pool(offsets, async (offset) => {
      const chunk = await readChunk(id, path, offset, Math.min(readChunkBytes, end - offset));

      if (
        chunk.size !== first.size ||
        chunk.bytes.byteLength !== Math.min(readChunkBytes, end - offset)
      )
        throw fail("the file changed while it was read", "provider", { sandboxId: id });

      return chunk.bytes;
    });

    const parts = [first.bytes, ...rest];
    const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
    let at = 0;

    for (const part of parts) {
      out.set(part, at);
      at += part.byteLength;
    }

    return out;
  }

  async function writeFile(id: string, path: string, bytes: Uint8Array, mode?: number) {
    const staging = `${path}.sandbox-sdk-${randomUUID()}`;

    try {
      if (bytes.byteLength <= writeChunkBytes) {
        await shell(id, writeCommand({ file: staging, chunk: bytes, target: path, mode }));

        return;
      }

      const offsets: number[] = [];

      for (let offset = 0; offset < bytes.byteLength; offset += writeChunkBytes)
        offsets.push(offset);

      await pool(offsets, (offset) =>
        shell(
          id,
          writeCommand({
            file: `${staging}.${offset / writeChunkBytes}`,
            chunk: bytes.subarray(offset, offset + writeChunkBytes),
          }),
        ),
      );
      await shell(id, joinCommand({ staging, parts: offsets.length, target: path, mode }));
    } catch (error) {
      await shell(id, discardCommand(staging)).catch(() => {});
      throw error;
    }
  }

  async function drain(
    id: string,
    tag: string,
    stream: "stdout" | "stderr",
    onChunk: ExecInput["onChunk"],
    signal: AbortSignal,
  ) {
    const path = `${execDir}/${tag}.${stream === "stdout" ? "out" : "err"}`;
    const decoder = new TextDecoder();
    let offset = 0;

    for (;;) {
      let chunk: { size: number; bytes: Uint8Array } | undefined;

      for (let attempt = 0; !chunk; attempt++) {
        try {
          chunk = await readChunk(id, path, offset, readChunkBytes, signal);
        } catch (error) {
          if (
            signal.aborted ||
            !(error instanceof SandboxError) ||
            !error.retryable ||
            attempt >= 3
          )
            throw error;
          await delay(backoffMs(attempt), signal);
        }
      }

      offset += chunk.bytes.byteLength;
      const text = decoder.decode(chunk.bytes, { stream: true });

      if (text) onChunk({ stream, text });

      if (offset >= chunk.size || !chunk.bytes.byteLength) break;
    }

    const rest = decoder.decode();

    if (rest) onChunk({ stream, text: rest });
    await shell(id, `rm -f -- ${quote(path)}`, signal).catch(() => {});
  }

  const timedOutResult: ExecResult = { exitCode: null, timedOut: true };

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return timedOutResult;

    const tag = randomUUID();
    const stop = new AbortController();
    const cancel = () => stop.abort();
    const timer = setTimeout(cancel, Math.min(input.timeoutMs, 2 ** 31 - 1));
    input.signal?.addEventListener("abort", cancel, { once: true });

    const command = wrappedCommand({
      cwd: input.cwd,
      command: input.command,
      tag,
      env: input.env,
      stdin: input.stdin,
    });

    const timeoutSeconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));

    try {
      let answer: SyncExecAnswer;

      try {
        if (timeoutSeconds <= maxSyncExecSeconds) {
          answer = await syncExecRequest(id, command, timeoutSeconds, `exec-${tag}`, stop.signal);
        } else {
          const result = await asyncExecRequest(
            id,
            command,
            timeoutSeconds,
            `exec-${tag}`,
            stop.signal,
          );

          answer = result.answer;
        }
      } catch (error) {
        if (stop.signal.aborted) {
          await killGroup(id, tag);

          return timedOutResult;
        }

        if (isUnknown(error)) await killGroup(id, tag).catch(() => {});
        throw error;
      }

      if (answer.timedOut) {
        await killGroup(id, tag);

        return timedOutResult;
      }

      const trailer = new RegExp(`\\n${trailerPrefix}${tag} (-?\\d+) (-?\\d+) (-?\\d+)\\n$`).exec(
        answer.stdout,
      );

      if (!trailer) {
        if (answer.exitCode === 125 && answer.stderr.startsWith("sandbox-sdk:")) {
          input.onChunk({ stream: "stderr", text: answer.stderr });

          return { exitCode: 125, timedOut: false };
        }

        await killGroup(id, tag).catch(() => {});
        throw fail("the exec answer did not carry the command's result", "outcome_unknown", {
          sandboxId: id,
        });
      }

      const [, status = "", outSize = "", errSize = ""] = trailer;
      const stdout = answer.stdout.slice(0, trailer.index);

      try {
        if (Number(outSize) > inlineBytes)
          await drain(id, tag, "stdout", input.onChunk, stop.signal);
        else if (stdout) input.onChunk({ stream: "stdout", text: stdout });

        if (Number(errSize) > inlineBytes)
          await drain(id, tag, "stderr", input.onChunk, stop.signal);
        else if (answer.stderr) input.onChunk({ stream: "stderr", text: answer.stderr });
      } catch (error) {
        if (!stop.signal.aborted)
          throw fail(
            `the command ran and exited ${status}, but its output could not be read back; do not run it again to get it`,
            "provider",
            { sandboxId: id, retryable: false, cause: error },
          );
      }

      if (stop.signal.aborted) {
        let stray = "";

        try {
          await killGroup(id, tag);
          await shell(id, discardCommand(`${execDir}/${tag}`)).catch(() => {});
        } catch {
          stray = "; processes it left in the background could not be confirmed stopped";
        }

        throw fail(
          `the command ran and exited ${status}, but the run ended before its result was returned${stray}; do not run it again to get it`,
          "timeout",
          { sandboxId: id, retryable: false },
        );
      }

      return { exitCode: Number(status), timedOut: false };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
    }
  }

  const guest = (id: string): Guest => ({
    name,
    raw: (command) => shell(id, command),
    upload: (path, bytes, mode) => writeFile(id, path, bytes, mode),
    read: (path, range) => readFile(id, path, range),
  });

  const shared = guestFiles(
    async (id) => guest(id),
    async (_id, action) => action(),
  );

  const files: ProviderFiles = {
    writeCreatesParents: true,
    writeSupportsMode: true,
    listOrder: "directory",
    read: (id, path) => readFile(id, path),
    readRange: (id, path, range) => readFile(id, path, range),
    write: (id, path, bytes, writeOptions) => writeFile(id, path, bytes, writeOptions?.mode),
    list: shared.list,
    stat: shared.stat,
    mkdir: shared.mkdir,
    remove: shared.remove,
  };

  async function abandon(id: string, cause: unknown): Promise<never> {
    try {
      await destroy(id, cleanupMs);
    } catch {
      throw fail(
        `sandbox ${id} was created but did not finish setting up, and it could not be confirmed deleted. Delete it before retrying`,
        "outcome_unknown",
        { sandboxId: id },
      );
    }

    if (cause instanceof SandboxError) throw cause;
    throw fail("the sandbox did not finish setting up", "provider", { sandboxId: id });
  }

  function labelsOfInput(input: CreateInput, alloc: string): Labels {
    for (const label of Object.keys(input.labels ?? {}))
      if (label.startsWith("sandbox_sdk_"))
        throw fail(`the label ${label} is reserved for the SDK`, "invalid_argument");

    const labels: Labels = { ...input.labels, [allocLabel]: alloc };

    if (input.key !== undefined) labels[keyLabel] = input.key;

    return labels;
  }

  function networkFields(network: CreateInput["network"]): JsonObject {
    if (network === undefined || network === "all") return { network: "internet" };

    if (network === "none") return { network: "deny_all" };

    if (network.allow.length === 0) return { network: "deny_all" };

    if (network.allow.length > 32)
      throw fail("an allow list holds at most 32 hosts", "unsupported");

    return { network: "allowlist", egress_allowlist: network.allow };
  }

  function createBody(input: CreateInput, alloc: string): JsonObject {
    if (input.from !== undefined)
      throw fail("creating a sandbox from a snapshot is not supported yet", "unsupported");

    const { template, tier, diskGib } = resolveTierAndDisk(input.size, defaultTemplateName);

    const lifetimeSeconds = secondsInRange(
      input.timeoutMs ?? defaultTimeoutMs,
      "timeoutMs",
      minLifetimeSeconds,
      maxLifetimeSeconds,
    );

    const maxSpendUsd = computeMaxSpendUsd(tier, lifetimeSeconds, diskGib, options.maxSpendUsd);

    const body: JsonObject = {
      required_hardware: "amd_sev_snp",
      template,
      lifetime_seconds: lifetimeSeconds,
      max_spend_usd: maxSpendUsd,
      labels: labelsOfInput(input, alloc),
      ...networkFields(input.network),
    };

    if (diskGib !== undefined && tier !== undefined) {
      body.resources = {
        cpu: tier.cpu,
        memory_gib: tier.memoryMb / 1024,
        disk_gib: diskGib,
      };
    }

    if (options.image !== undefined) body.image = options.image;

    if (input.env !== undefined && Object.keys(input.env).length > 0) {
      if (Object.keys(input.env).length > 64)
        throw fail("Cathedral supports at most 64 environment variables", "unsupported");
      body.env_vars = input.env;
    }

    if (input.idleTimeoutMs !== undefined) {
      body.auto_sleep_seconds = secondsInRange(
        input.idleTimeoutMs,
        "idleTimeoutMs",
        300,
        maxLifetimeSeconds,
      );
    }

    return body;
  }

  async function reconcile(alloc: string, unknown: SandboxError): Promise<CathedralSandbox> {
    const end = Date.now() + cleanupMs;

    for (const wait of [0, 2000, 4000, 8000]) {
      if (Date.now() + wait >= end) break;
      await delay(wait);

      let found: CathedralSandbox[];

      try {
        found = await listAll(
          { [allocLabel]: alloc },
          { timeoutMs: Math.max(1000, end - Date.now()) },
        );
      } catch {
        continue;
      }

      if (found.length > 1) throw unknown;

      const [first] = found;

      if (first) return first;
    }

    throw unknown;
  }

  async function submitCreate(body: JsonObject, alloc: string, signal?: AbortSignal) {
    const capacityEnd = Date.now() + capacityBudgetMs;
    let idempotencyKey = `create-${alloc}`;

    for (let attempt = 0; ; attempt++) {
      let answer: SandboxAnswer;

      try {
        const response = await http.request({
          method: "POST",
          path: "/sandboxes",
          body,
          idempotencyKey,
        });

        try {
          answer = parseSandboxAnswer(response.json());
        } catch {
          answer = { kind: "unreadable" };
        }
      } catch (error) {
        const wait = backoffMs(attempt);
        const code = httpStatus(error)?.code;

        if (
          code !== undefined &&
          capacityCodes.has(code) &&
          Date.now() + wait < capacityEnd &&
          !signal?.aborted
        ) {
          await delay(wait, signal);

          if (signal?.aborted) throw fail("creation aborted", "aborted");
          // Cathedral docs: retry capacity refusal with a fresh Idempotency-Key.
          idempotencyKey = `create-${randomUUID()}`;
          continue;
        }

        if (!isUnknown(error)) throw error;

        return reconcile(alloc, error);
      }

      if (answer.kind === "unreadable")
        return reconcile(
          alloc,
          fail(
            "the create was answered but its answer could not be read, so a sandbox may exist",
            "outcome_unknown",
          ),
        );

      return answer.sandbox;
    }
  }

  const provider: CathedralProvider = {
    name,
    keyMode: "best-effort",
    capabilities: new Set<CathedralCapability>(["pause", "network-policy", "size"]),
    api,

    async create(input) {
      const alloc = randomUUID();
      const body = createBody(input, alloc);

      if (input.signal?.aborted) throw fail("creation aborted", "aborted");

      const sandbox = await submitCreate(body, alloc, input.signal);
      const id = sandbox.id;

      try {
        if (input.signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });

        if (sandbox.state !== "running") await untilRunning(id, input.signal);
        await shell(id, setupCommand);

        if (input.signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
      } catch (error) {
        return abandon(id, error);
      }

      return {
        id,
        key: input.key,
        labels: { ...input.labels },
        state: "running",
        createdAt: sandbox.createdAt || Date.now(),
      };
    },

    async find(key) {
      const first = (await listAll({ [keyLabel]: key })).find((s) => s.state !== "failed");

      return first ? toInfo(first) : undefined;
    },

    async connect(id) {
      const sandbox = await readSandbox(id);

      if (ending.has(sandbox.state)) {
        forget(id);
        throw fail("the sandbox does not exist", "not_found", { sandboxId: id });
      }

      return toInfo(sandbox);
    },

    async list(labels) {
      return (await listAll(labels)).map(toInfo);
    },

    destroy: (id) => destroy(id),

    async close(id) {
      forget(id);
    },

    exec,
    files,

    async previewUrl(id, port) {
      const opened = parseOpenedPort(
        await http.json({
          method: "POST",
          ...sandboxPath(id, "/ports"),
          body: { port, ttl_seconds: previewTtlSeconds },
          readOnly: true,
        }),
      );

      if (opened.token) keep(opened.token, previewTtlSeconds * 1000 + tokenGraceMs);

      const preview: Preview = { url: opened.url };

      if (opened.token) preview.headers = { "X-Cathedral-Port-Token": opened.token };

      if (opened.expiresAt !== undefined) preview.expiresAt = opened.expiresAt;

      return preview;
    },

    native(id) {
      let value = natives.get(id);

      if (!value) {
        value = createNativeApi<CathedralPlane>({ http, placeholder: "id", sandboxId: id });
        natives.set(id, value);
      }

      return value;
    },

    async usage(id) {
      return parseUsageMetrics(await http.json({ method: "GET", ...sandboxPath(id, "/usage") }));
    },

    async pause(id) {
      const idempotencyKey = `pause-${randomUUID()}`;

      for (let attempt = 0; ; attempt++) {
        try {
          await http.request({
            method: "POST",
            ...sandboxPath(id, "/pause"),
            idempotencyKey,
          });

          return;
        } catch (error) {
          const status = httpStatus(error);

          if ((status?.status === 409 || status?.status === 503) && attempt < 5) {
            const current = await readSandbox(id).catch(() => undefined);

            if (current?.paused) return;
            await delay(backoffMs(attempt));
            continue;
          }

          throw error;
        }
      }
    },

    async resume(id) {
      const idempotencyKey = `resume-${randomUUID()}`;

      for (let attempt = 0; ; attempt++) {
        try {
          await http.request({
            method: "POST",
            ...sandboxPath(id, "/resume"),
            idempotencyKey,
          });
          break;
        } catch (error) {
          const status = httpStatus(error);

          if ((status?.status === 409 || status?.status === 503) && attempt < 5) {
            await delay(backoffMs(attempt));
            continue;
          }

          throw error;
        }
      }

      await untilRunning(id);
      await shell(id, "true");
    },

    async isStopped(id) {
      const sandbox = await readSandbox(id);

      return (
        sandbox.paused ||
        sandbox.asleep ||
        sandbox.state === "deleted" ||
        sandbox.state === "failed" ||
        sandbox.state === "stopped"
      );
    },
  };

  return provider;
}
