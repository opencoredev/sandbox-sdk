/**
 * Tuist (https://tuist.dev) sandboxes through Tuist's REST API, with `fetch` and no other package. Linux
 * (Firecracker) and macOS (Apple Silicon VMs with Xcode) sandboxes share one API under
 * `/api/accounts/{account}/sandboxes`, authenticated with an account token that has the
 * `account:sandboxes:write` scope. Sources, retrieved 2026-12-07: Tuist's OpenAPI operations
 * (`TuistWeb.API.SandboxesController`, `SandboxPortsController`) and the sandbox context's guide
 * (`server/lib/tuist/sandboxes/AGENTS.md` in tuist/tuist). Behaviours below were checked against Tuist's
 * staging environment the same day.
 *
 * Tuist has no file API, no sandbox names, labels or metadata, and no user-facing snapshots, so:
 * - files move through the exec endpoint (base64 for small files) and presigned uploads (large ones);
 * - the SDK key and labels live in a marker file in the guest, read with one exec per running sandbox;
 * - commands run through Tuist's detached commands API, which streams output, takes stdin and cancels the
 *   command's whole process group.
 */
import { randomUUID } from "node:crypto";
import { SandboxError } from "../../errors.js";
import {
  createDeadline,
  createHttpClient,
  httpStatus,
  sleep,
  type Fetch,
  type HttpRequest,
} from "../../http.js";
import { createNativeApi, type NativeApi } from "../../native.js";
import type {
  CreateInput,
  ExecInput,
  ExecResult,
  Labels,
  NativeProcess,
  Provider,
  SandboxInfo,
} from "../../provider.js";
import { files as guestFiles, type Guest } from "../../shared/guest.js";
import { isJsonObject } from "../../shared/json.js";
import { parseMetadata } from "../../shared/metadata.js";
import { isNumber, isString } from "../../shared/narrow.js";
import { quote } from "../../shared/shell.js";
import { ndjson } from "../../streams.js";
import {
  codeOf,
  fail,
  mapError,
  parseCommand,
  parseExec,
  parseSandbox,
  parseSandboxPage,
  provider as name,
  refusals,
  stateOf,
  type TuistCommand,
  type TuistSandbox,
} from "./api.js";

export type TuistPlatform = "linux" | "darwin";

/** Portable features Tuist sandboxes support. */
export type TuistCapability = "pause" | "size";

/** Tuist's API surface: the account's sandboxes, `/api/accounts/{account}/sandboxes`. */
export type TuistPlane = "sandboxes";

/** `box.native`: the sandbox API with this adapter's token, `{sandbox_id}` bound to the sandbox. */
export type TuistNative = NativeApi<TuistPlane>;

export type TuistProvider = Provider<TuistNative, TuistCapability> & {
  /** Account-level calls, such as `api.request("GET", "/settings")`. */
  readonly api: NativeApi<TuistPlane>;
  readonly platform: TuistPlatform;
};

export interface TuistOptions {
  /** An account token with the `account:sandboxes:write` scope. Default: TUIST_TOKEN. */
  token?: string;
  /** The handle of the account (organization or user) that owns the sandboxes. Default: TUIST_ACCOUNT. */
  account?: string;
  /** Tuist's server. Default: TUIST_URL, else https://tuist.dev. */
  baseUrl?: string;
  /** `linux` (default) or `darwin`, a macOS VM with Xcode. One provider instance creates one platform. */
  platform?: TuistPlatform;
  /** Tuist's sandbox template. Default: the server's. */
  template?: string;
  /** macOS only: the exact Xcode version, such as `"26.1.1"`. Default: the server's default Xcode. */
  xcodeVersion?: string;
  /** macOS only: the macOS release, such as `"macos-26"`. Default: the release the Xcode image is on. */
  osVersion?: string;
  /**
   * Lifetime of a sandbox created without `timeoutMs` (Tuist's `lifetime_seconds`, 5 minutes to 24 hours),
   * counted again from each resume. Default: Tuist's, two hours.
   */
  timeoutMs?: number;
  /**
   * How long a create keeps asking again while Tuist answers that every host is busy (`fleet_busy`), 30
   * seconds apart. Default: 3 minutes. 0 fails at the first refusal.
   */
  capacityWaitMs?: number;
  /** Deadline for each API request, retries included. A create waits up to 25 seconds for a host and boots after it. Default: 120 seconds. */
  requestTimeoutMs?: number;
  /** For tests. */
  fetch?: Fetch;
}

/** The body of `POST /` (`Tuist.Sandboxes.Schemas.create/0`), as far as the adapter sends it. */
interface CreateBody {
  platform: TuistPlatform;
  template?: string;
  xcode_version?: string;
  os_version?: string;
  vcpus?: number;
  memory_mb?: number;
  workspace_gb?: number;
  lifetime_seconds?: number;
}

/** Tuist's machine sizes (`Tuist.Sandboxes.Schemas.shape/0`): vCPUs and MiB of memory per preset. */
const machines = {
  linux: { small: [2, 4096], medium: [4, 8192], large: [8, 16384] },
  darwin: { small: [8, 8192], medium: [8, 16384], large: [8, 24576] },
} as const;

/** Where the adapter keeps the SDK's key, labels and environment in the guest. */
const sdkDir = '"$HOME/.sandbox-sdk"';
const metadataFile = `${sdkDir}/metadata.json`;
const envFile = `${sdkDir}/env`;

/** Sources the sandbox's environment, so every command sees what `createSandbox({ env })` set. */
const prelude = `if [ -r ${envFile} ]; then . ${envFile}; fi\n`;

/** A command's own stdin write is at most 256 KiB (Tuist's `max_stdin_bytes`). */
const stdinChunk = 256 * 1024;

/**
 * Files up to this size travel inline in one exec: a Linux argument is at most 128 KiB, base64 adds a
 * third, and an exec's stdout is capped at 1 MiB. Larger ones go through a presigned upload.
 */
const inlineWrite = 64 * 1024;
const inlineRead = 512 * 1024;

const minLifetime = 300;
const maxLifetime = 86_400;

/** Tuist keeps a command for at most six hours (`timeout_ms`). */
const maxCommandMs = 21_600_000;

/** The deadline of a background process started on macOS, whose commands Tuist kills at this age. */
const processCommandMs = maxCommandMs;

const pidMarker = "\u001esandbox-sdk-pid:";

function lifetimeSeconds(ms: number) {
  const value = Math.ceil(ms / 1000);

  if (!Number.isFinite(value) || value < minLifetime || value > maxLifetime)
    throw fail(
      `timeoutMs must be between ${minLifetime} and ${maxLifetime} seconds (Tuist's lifetime_seconds)`,
      "unsupported",
    );

  return value;
}

/** Tuist's create fields for an SDK size on `platform`. */
function sizeFields(
  platform: TuistPlatform,
  size: NonNullable<CreateInput["size"]>,
): Pick<CreateBody, "vcpus" | "memory_mb" | "workspace_gb"> {
  if (isString(size)) {
    const [vcpus, memory] = machines[platform][size];

    return { vcpus, memory_mb: memory };
  }

  const match = Object.values(machines[platform]).find(
    ([cpu, memory]) => cpu === size.cpu && memory === size.memoryMb,
  );

  if (!match)
    throw fail(
      `a ${platform} sandbox is one of ${Object.values(machines[platform])
        .map(([cpu, memory]) => `${cpu} vCPU/${memory} MB`)
        .join(", ")}, not ${size.cpu} vCPU/${size.memoryMb} MB`,
      "unsupported",
    );
  const fields = { vcpus: match[0], memory_mb: match[1] };

  if (size.diskGb === undefined) return fields;

  if (!Number.isInteger(size.diskGb) || size.diskGb < 1 || size.diskGb > 100)
    throw fail(`diskGb must be a whole number from 1 to 100, not ${size.diskGb}`, "unsupported");

  return { ...fields, workspace_gb: size.diskGb };
}

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The guest env file: each variable applies only when the command's own environment lacks it. */
function envScript(env: Record<string, string>) {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!envName.test(key)) throw fail(`${key} is not a valid variable name`, "invalid_argument");

      return `[ -n "\${${key}+x}" ] || export ${key}=${quote(value)}`;
    })
    .join("\n");
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Writes `text` to `file` in the guest through base64, atomically. */
const writeFileScript = (file: string, text: string) =>
  `printf %s ${quote(base64(new TextEncoder().encode(text)))} | base64 -d > ${file}.tmp && mv ${file}.tmp ${file}`;

/**
 * macOS keeps `/` read-only, so `/workspace` is a synthetic link to `~/workspace`, stitched in at once by
 * `apfs.util -t` (no reboot) through the runner's passwordless sudo.
 */
const darwinWorkspace = [
  `if [ ! -d /workspace ]; then`,
  `  mkdir -p "$HOME/workspace"`,
  `  grep -qs '^workspace\t' /etc/synthetic.conf || printf 'workspace\\t%s\\n' "\${HOME#/}/workspace" | sudo -n tee -a /etc/synthetic.conf > /dev/null`,
  `  sudo -n /System/Library/Filesystems/apfs.fs/Contents/Resources/apfs.util -t > /dev/null 2>&1 || true`,
  `fi`,
].join("\n");

const matches = (info: SandboxInfo, labels: Labels) =>
  Object.entries(labels).every(([key, value]) => info.labels[key] === value);

export function createTuistProvider(options: TuistOptions = {}): TuistProvider {
  const platform = options.platform ?? "linux";

  if (platform !== "linux" && platform !== "darwin")
    throw fail(`platform must be "linux" or "darwin", not ${String(platform)}`, "invalid_argument");

  const root = (options.baseUrl ?? process.env.TUIST_URL ?? "https://tuist.dev").replace(
    /\/+$/,
    "",
  );

  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  const capacityWaitMs = options.capacityWaitMs ?? 180_000;
  /** Keys this client created or found, so a keyed lookup checks one sandbox before listing them all. */
  const known = new Map<string, string>();

  function token() {
    const value = (options.token ?? process.env.TUIST_TOKEN)?.trim();

    if (!value)
      throw fail(
        "the account token is missing. Set TUIST_TOKEN or pass token (an account token with the account:sandboxes:write scope)",
        "auth",
      );

    return value;
  }

  function account() {
    const value = (options.account ?? process.env.TUIST_ACCOUNT)?.trim();

    if (!value)
      throw fail(
        "the account is missing. Set TUIST_ACCOUNT or pass account (the handle that owns the sandboxes)",
        "invalid_argument",
      );

    return value;
  }

  const http = createHttpClient<TuistPlane>({
    provider: name,
    label: "Tuist",
    planes: {
      sandboxes: {
        baseUrl: () => `${root}/api/accounts/${encodeURIComponent(account())}/sandboxes`,
        auth: () => ({ Authorization: `Bearer ${token()}` }),
        redirectWrites: false,
      },
    },
    defaultPlane: "sandboxes",
    fetch: options.fetch,
    timeoutMs: requestTimeoutMs,
    secrets: () => [options.token ?? process.env.TUIST_TOKEN],
    credentialPatterns: [/tuist_[0-9a-f-]{36}_[A-Za-z0-9+/=]+/g],
    authHint:
      "Set TUIST_TOKEN to an account token with the account:sandboxes:write scope (tuist account tokens create).",
    mapError,
  });

  const api = createNativeApi<TuistPlane>({ http, placeholder: "sandbox_id" });

  const at = (id: string, route = "") => ({
    path: `/{sandbox_id}${route}`,
    params: { sandbox_id: id },
    sandboxId: id,
  });

  async function read(id: string): Promise<TuistSandbox> {
    return parseSandbox(await http.json({ method: "GET", ...at(id) }));
  }

  /** One buffered `bash -lc` in the guest (Tuist's exec endpoint), resuming a paused sandbox. */
  async function shell(
    id: string,
    command: string,
    request: Partial<HttpRequest<TuistPlane>> = {},
  ) {
    return parseExec(
      await http.json({
        method: "POST",
        ...at(id, "/exec"),
        body: { command: prelude + command, timeout_ms: 120_000 },
        ...request,
      }),
      id,
    );
  }

  /** `shell`, requiring exit 0, and its stdout. Guest output stays out of the error. */
  async function raw(id: string, command: string) {
    const result = await shell(id, command);

    if (result.exitCode !== 0)
      throw fail(`a guest command failed with exit code ${result.exitCode}`, "provider", {
        sandboxId: id,
      });

    return result.stdout;
  }

  /** The SDK's key and labels, from the guest's marker; `undefined` when it has none or it can't be read. */
  async function markerOf(id: string) {
    const text = await raw(id, `cat ${metadataFile} 2>/dev/null || true`);

    if (!text.trim()) return undefined;

    return parseMetadata(text, () => {
      throw fail("the sandbox's SDK metadata could not be read", "provider", { sandboxId: id });
    });
  }

  /** The sandbox as the SDK sees it, and whether it carries the SDK's marker (read only when running). */
  async function infoOf(sandbox: TuistSandbox) {
    const state = stateOf(sandbox.state);

    if (state === undefined) return undefined;
    const info: SandboxInfo = { id: sandbox.id, labels: {}, state, createdAt: sandbox.insertedAt };

    // Reading the marker runs a command, which would resume a paused sandbox: only a running one is read.
    if (sandbox.state !== "running") return { info, marked: false };
    const marker = await markerOf(sandbox.id);

    if (!marker) return { info, marked: false };

    // Code in the guest can rewrite the marker, so its time never decides which sandbox holds a key:
    // the creation time is always Tuist's.
    info.labels = marker.labels;

    if (isString(marker.key)) info.key = marker.key;

    return { info, marked: true };
  }

  /** Every running sandbox of this provider's platform the SDK created, with its key and labels. */
  async function sdkSandboxes(): Promise<SandboxInfo[]> {
    const candidates: TuistSandbox[] = [];

    for (let page = 1; page <= 100; page++) {
      const { sandboxes, next } = parseSandboxPage(
        await http.json({ method: "GET", path: "/", query: { page, page_size: 100 } }),
      );

      // Integrations' sandboxes (Amp Orbs, Claude sessions) are never the SDK's, and their guests are
      // admin-only. Both platforms share the account's list; a provider sees only its own platform.
      candidates.push(
        ...sandboxes.filter(
          (box) => !box.integration && box.state === "running" && box.platform === platform,
        ),
      );

      if (!next) break;
    }

    const found: SandboxInfo[] = [];

    // Eight marker reads at a time. A sandbox the token may not enter, or that is busy, is not counted.
    for (let i = 0; i < candidates.length; i += 8) {
      const infos = await Promise.all(
        candidates.slice(i, i + 8).map((box) => infoOf(box).catch(() => undefined)),
      );

      // Only sandboxes with the SDK's marker: the account's other sandboxes are never listed or reaped.
      for (const found_ of infos) if (found_?.marked) found.push(found_.info);
    }

    return found;
  }

  /**
   * Tuist refuses a delete with `409 locked` while another operation on the sandbox runs, such as a
   * second client's delete, so a 409 is asked again for up to a minute. A 404 means it is gone.
   */
  async function destroy(id: string, signal?: AbortSignal) {
    const deadline = createDeadline(60_000, signal);

    for (;;) {
      try {
        await http.request({ method: "DELETE", ...at(id), signal });

        return;
      } catch (error) {
        if (error instanceof SandboxError && error.code === "not_found") return;

        if (httpStatus(error)?.status !== 409 || deadline.remaining() < 2_000) throw error;
        await sleep(2_000, deadline, name);
      }
    }
  }

  async function setup(id: string, input: CreateInput) {
    const metadata = JSON.stringify({
      version: 1,
      key: input.key ?? null,
      labels: input.labels,
      createdAt: Date.now(),
    });

    const script = [
      "set -e",
      `mkdir -p ${sdkDir}`,
      writeFileScript(envFile, envScript(input.env ?? {})),
      platform === "darwin" ? darwinWorkspace : "mkdir -p /workspace",
      "[ -d /workspace ] && [ -w /workspace/ ]",
      "command -v python3 tar base64 curl > /dev/null",
      // Last: a sandbox without its marker is never found by key.
      writeFileScript(metadataFile, metadata),
    ].join("\n");

    // The script only writes the same files again, so a node that dropped mid-exec (`503
    // node_disconnected`, an `outcome_unknown` write) is asked twice more.
    let result: Awaited<ReturnType<typeof shell>> | undefined;

    for (let attempt = 0; !result; attempt++) {
      try {
        result = await shell(id, script, { signal: input.signal });
      } catch (error) {
        const retry =
          error instanceof SandboxError &&
          ["outcome_unknown", "unavailable"].includes(error.code) &&
          !input.signal?.aborted &&
          attempt < 2;

        if (!retry) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }

    if (result.exitCode !== 0)
      throw fail(`preparing the sandbox failed with exit code ${result.exitCode}`, "provider", {
        sandboxId: id,
      });
  }

  /**
   * `fleet_busy` (and the other refusals in `refusals`) are answered before anything was created, after
   * Tuist already waited 25 seconds for a host. Macs are shared with CI, which frees them within minutes,
   * so the create is sent again every 30 seconds until `capacityWaitMs` runs out.
   */
  async function createWithCapacityWait(body: CreateBody, signal?: AbortSignal) {
    const deadline = createDeadline(capacityWaitMs, signal);

    for (;;) {
      try {
        // Not abortable: Tuist may allocate the VM before it answers, and only its answer's ID lets the
        // caller's abort delete it. The waits between refusals are abortable.
        return await http.json({ method: "POST", path: "/", body });
      } catch (error) {
        const status = httpStatus(error);
        // A create over the account's rate (10 a minute) is refused before anything ran too, with its
        // own `retry-after`.
        const limited = status?.status === 429 && status.code === "rate_limited";

        const busy =
          status?.status === 503 && status.code !== undefined && refusals.has(status.code);

        const wait =
          limited && error instanceof SandboxError ? (error.retryAfterMs ?? 30_000) : 30_000;

        if (!(limited || busy) || deadline.remaining() < wait) throw error;
        await sleep(wait, deadline, name);
      }
    }
  }

  async function create(input: CreateInput): Promise<SandboxInfo> {
    if (input.network !== undefined && input.network !== "all")
      throw fail("Tuist sandboxes have no network policy", "unsupported");

    if (input.idleTimeoutMs !== undefined)
      throw fail(
        "Tuist pauses idle sandboxes itself and takes no idle timeout; use timeoutMs for the lifetime",
        "unsupported",
      );

    const body: CreateBody = { platform };
    const lifetime = input.timeoutMs ?? options.timeoutMs;

    if (lifetime !== undefined) body.lifetime_seconds = lifetimeSeconds(lifetime);

    if (input.size !== undefined) Object.assign(body, sizeFields(platform, input.size));

    if (options.template !== undefined) body.template = options.template;

    if (platform === "darwin") {
      if (options.xcodeVersion !== undefined) body.xcode_version = options.xcodeVersion;

      if (options.osVersion !== undefined) body.os_version = options.osVersion;
    } else if (options.xcodeVersion !== undefined || options.osVersion !== undefined) {
      throw fail("xcodeVersion and osVersion apply to darwin sandboxes only", "invalid_argument");
    }

    const sandbox = parseSandbox(await createWithCapacityWait(body, input.signal));

    try {
      if (input.signal?.aborted)
        throw new SandboxError("Sandbox creation aborted.", {
          code: "aborted",
          provider: name,
          sandboxId: sandbox.id,
        });
      await setup(sandbox.id, input);

      // macOS serves ports; on Linux `preview()` fails `unsupported` instead.
      if (platform === "darwin")
        for (const port of input.ports ?? []) await expose(sandbox.id, port);
    } catch (error) {
      // A sandbox that is not set up is never found by key: end it on its own deadline.
      await destroy(sandbox.id, createDeadline(30_000).signal).catch(() => {});
      throw error;
    }

    if (input.key !== undefined) known.set(input.key, sandbox.id);

    const info: SandboxInfo = {
      id: sandbox.id,
      labels: input.labels,
      state: "running",
      createdAt: sandbox.insertedAt,
    };

    if (input.key !== undefined) info.key = input.key;

    return info;
  }

  async function expose(id: string, port: number) {
    const answer = await http.json({ method: "PUT", ...at(id, `/ports/${port}`) });

    if (!isJsonObject(answer) || !isString(answer.url))
      throw fail("the exposed port answer could not be read", "provider", { sandboxId: id });

    return answer.url;
  }

  // ---- Commands -------------------------------------------------------------------------------------

  interface Started {
    commandId: string;
    /** Resolves with the command's end, or rejects when its stream fails. */
    done: Promise<TuistCommand>;
    /** Stops reading output; the command keeps running. */
    detach(): void;
    /** Sends SIGTERM to the command's process group, then SIGKILL after five seconds, and waits for its end. */
    cancel(): Promise<TuistCommand>;
    /** Stops reading and asks Tuist to cancel the command, without waiting for its end or failing. */
    abandon(): Promise<void>;
  }

  async function startCommand(
    id: string,
    input: Omit<ExecInput, "timeoutMs"> & { timeoutMs: number; pid?: (pid: number) => void },
  ): Promise<Started> {
    const commandId = randomUUID();
    const stdin = input.stdin;
    const script = input.pid ? `printf '${pidMarker}%s\\n' "$PPID" >&2\n` : "";

    const commandPath = (route = "") => ({
      path: `/{sandbox_id}/commands/{command_id}${route}`,
      params: { sandbox_id: id, command_id: commandId },
      sandboxId: id,
    });

    const cancelRequest = async () =>
      parseCommand(
        await http.json({
          method: "POST",
          ...commandPath("/cancel"),
          idempotencyKey: `${commandId}:cancel`,
          timeoutMs: 60_000,
        }),
        id,
      );

    /** After a failure once the command may have started: the caller never gets its handle, so cancel it. */
    const abandon = async () => {
      await cancelRequest().catch(() => {});
    };

    // The client-chosen `id` makes the start idempotent: a replay answers the command the first one started.
    // A start that timed out or was answered with a 5xx may have launched it, so a failure cancels it.
    try {
      await http.json({
        method: "POST",
        ...at(id, "/commands"),
        body: {
          id: commandId,
          command: script + prelude + input.command,
          env: input.env,
          cwd: input.cwd,
          stdin: stdin !== undefined,
          timeout_ms: Math.min(maxCommandMs, Math.max(1, input.timeoutMs)),
        },
        idempotencyKey: commandId,
        signal: input.signal,
      });

      if (stdin !== undefined) {
        const bytes = new TextEncoder().encode(stdin);
        let offset = 0;

        do {
          const chunk = bytes.subarray(offset, offset + stdinChunk);
          const last = offset + chunk.length >= bytes.length;

          // `offset` makes a replayed write append once.
          await http.json({
            method: "POST",
            ...commandPath("/stdin"),
            body: { data: base64(chunk), close: last, offset },
            idempotencyKey: `${commandId}:${offset}`,
          });
          offset += chunk.length;
        } while (offset < bytes.length);
      }
    } catch (error) {
      await abandon();
      throw error;
    }

    const reader = new AbortController();
    const offsets = { stdout: 0, stderr: 0 };
    let pending: string | undefined = input.pid ? "" : undefined;

    const emitStderr = (text: string) => {
      if (pending === undefined) return input.onChunk({ stream: "stderr", text });
      pending += text;
      const end = pending.indexOf("\n");

      if (end < 0) return;
      const line = pending.slice(0, end);
      const rest = pending.slice(end + 1);
      pending = undefined;

      if (line.startsWith(pidMarker)) input.pid?.(Number(line.slice(pidMarker.length)));
      else input.onChunk({ stream: "stderr", text: `${line}\n` });

      if (rest) input.onChunk({ stream: "stderr", text: rest });
    };

    async function follow(): Promise<TuistCommand> {
      let failures = 0;

      for (;;) {
        try {
          const response = await http.stream({
            method: "GET",
            ...commandPath("/logs"),
            query: { stdout_offset: offsets.stdout, stderr_offset: offsets.stderr },
            signal: reader.signal,
            startupTimeoutMs: requestTimeoutMs,
            // Tuist reads the guest in 25-second waits and sends nothing while there is no output.
            idleTimeoutMs: 120_000,
          });

          for await (const line of ndjson(response.body!, {
            provider: name,
            sandboxId: id,
            signal: reader.signal,
          })) {
            if (!isJsonObject(line) || !isString(line.type)) continue;
            failures = 0;

            if (line.type === "stdout" || line.type === "stderr") {
              if (isString(line.data) && line.data) {
                if (line.type === "stdout") input.onChunk({ stream: "stdout", text: line.data });
                else emitStderr(line.data);
              }

              if (isNumber(line.offset)) offsets[line.type] = line.offset;
            } else if (line.type === "exit") {
              return parseCommand(
                { id: commandId, status: line.status ?? null, exit_code: line.exit_code ?? null },
                id,
              );
            } else if (line.type === "error") {
              throw fail(
                "the command's log stream failed",
                (isString(line.code) ? codeOf(line.code) : undefined) ?? "unavailable",
                { sandboxId: id },
              );
            }
          }
          // The server ends a stream after about 50 minutes without an exit: read on from the offsets.
        } catch (error) {
          if (reader.signal.aborted) throw error;

          if (
            !(error instanceof SandboxError) ||
            !["unavailable", "timeout"].includes(error.code) ||
            ++failures > 3
          )
            throw error;
        }
      }
    }

    const done = follow();
    // A detached reader rejects with `aborted`; whoever awaits `done` handles that.
    done.catch(() => {});

    async function settle(): Promise<TuistCommand> {
      for (let i = 0; i < 12; i++) {
        const command = parseCommand(
          await http.json({ method: "GET", ...commandPath(), query: { wait_seconds: 10 } }),
          id,
        );

        if (command.status !== "running") return command;
      }

      throw fail(
        "the command's end could not be confirmed after cancelling it",
        "outcome_unknown",
        {
          sandboxId: id,
        },
      );
    }

    return {
      commandId,
      done,
      detach: () => reader.abort(),
      async cancel() {
        reader.abort();
        const command = await cancelRequest();

        return command.status === "running" ? settle() : command;
      },
      async abandon() {
        reader.abort();
        await abandon();
      },
    };
  }

  const resultOf = (command: TuistCommand, id: string, killed: boolean): ExecResult => {
    if (command.status === "exited") return { exitCode: command.exitCode, timedOut: false };

    if (command.status === "timed_out" || command.status === "cancelled" || killed)
      return { exitCode: null, timedOut: true };

    throw fail(
      `the command ended without an exit code (${command.status === "lost" ? "lost: the guest restarted" : "unknown status"})`,
      "outcome_unknown",
      { sandboxId: id },
    );
  };

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted)
      throw new SandboxError("Command aborted before it started.", {
        code: "aborted",
        provider: name,
        sandboxId: id,
      });

    // Tuist's own deadline is a backstop a minute after ours, so the adapter's cancel decides the result.
    // The start is not abortable: Tuist may launch the command before it answers, and only a started
    // command's id can cancel it. An abort that lands meanwhile cancels it right after.
    const started = await startCommand(id, {
      ...input,
      signal: undefined,
      timeoutMs: input.timeoutMs + 60_000,
    });

    let killed = false;
    let stop: () => void = () => {};

    const stopped = new Promise<"stop">((resolve) => {
      stop = () => resolve("stop");
    });

    const timer = setTimeout(stop, input.timeoutMs);
    input.signal?.addEventListener("abort", stop, { once: true });

    if (input.signal?.aborted) stop();

    try {
      let first: TuistCommand | "stop";

      try {
        first = await Promise.race([started.done, stopped]);
      } catch (error) {
        // The log stream failed for good: the command may still run, and `run` rejecting leaves the
        // caller nothing to stop it with.
        await started.abandon();
        throw error;
      }

      if (first !== "stop") return resultOf(first, id, false);
      killed = true;

      return resultOf(await started.cancel(), id, killed);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", stop);
    }
  }

  /** macOS: background processes are Tuist commands, which keep the sandbox awake while they run. */
  async function startProcess(
    id: string,
    input: Omit<ExecInput, "timeoutMs">,
  ): Promise<NativeProcess> {
    let resolvePid: (pid: number) => void = () => {};

    const pid = new Promise<number>((resolve) => {
      resolvePid = resolve;
    });

    const started = await startCommand(id, {
      ...input,
      timeoutMs: processCommandMs,
      pid: (value) => resolvePid(value),
    });

    let ended: Promise<TuistCommand> = started.done;

    const result = await Promise.race([
      pid,
      started.done.then(
        () => 0,
        () => 0,
      ),
    ]);

    return {
      pid: result,
      async wait() {
        const command = await ended;

        if (command.status === "exited") return { exitCode: command.exitCode, signal: null };

        return { exitCode: 143, signal: "SIGTERM" };
      },
      async stop() {
        ended = started.cancel();
        await ended;
      },
    };
  }

  // ---- Files ----------------------------------------------------------------------------------------

  async function presigned(id: string) {
    const answer = await http.json({ method: "POST", ...at(id, "/uploads") });

    if (!isJsonObject(answer) || !isString(answer.upload_url) || !isString(answer.download_url))
      throw fail("the upload answer could not be read", "provider", { sandboxId: id });

    return { upload: answer.upload_url, download: answer.download_url };
  }

  function guest(id: string): Guest {
    return {
      name: "Tuist",
      raw: (command) => raw(id, command),
      async upload(path, bytes, mode) {
        const file = quote(path);
        const chmod = mode === undefined ? "" : ` && chmod ${mode.toString(8)} ${file}`;
        const parents = `mkdir -p "$(dirname ${file})"`;

        if (bytes.length <= inlineWrite) {
          await raw(
            id,
            `${parents} && printf %s ${quote(base64(bytes))} | base64 -d > ${file}${chmod}`,
          );

          return;
        }

        const urls = await presigned(id);

        await http.request({
          method: "PUT",
          path: urls.upload,
          body: bytes,
          auth: false,
          headers: { "content-type": "application/octet-stream" },
        });
        // Downloaded beside the destination and renamed over it only once complete, so a failed download
        // (a full disk) leaves the old file whole. Without `mode`, an existing file keeps its own.
        const keepMode = `{ [ ! -e ${file} ] || chmod "$(stat -c %a ${file} 2>/dev/null || stat -f %Lp ${file})" "$t"; }`;

        const setMode = mode === undefined ? keepMode : `chmod ${mode.toString(8)} "$t"`;

        await raw(
          id,
          [
            `${parents}`,
            // `mv` would move the file into a directory instead of failing, as the inline write does.
            `[ ! -d ${file} ]`,
            `t="$(dirname ${file})/.sandbox-sdk-upload.$$"`,
            `curl -fsS -o "$t" ${quote(urls.download)} && ${setMode} && mv -f "$t" ${file} || { rm -f "$t"; exit 1; }`,
          ].join(" && "),
        );
      },
      async read(path, range) {
        const file = quote(path);

        const slice = range
          ? `tail -c +${range.offset + 1} ${file} | head -c ${range.length}`
          : `cat ${file}`;

        const size = range
          ? `$(( s - ${range.offset} < ${range.length} ? s - ${range.offset} : ${range.length} ))`
          : "$s";

        const text = await raw(
          id,
          [
            `[ -e ${file} ] || { echo SDK_FILE_NOT_FOUND; exit 0; }`,
            `[ -d ${file} ] && { echo SDK_IS_DIRECTORY; exit 0; }`,
            // Otherwise the size reads as 0 and the pipeline below base64-encodes nothing: an empty file.
            `[ -r ${file} ] || { echo SDK_UNREADABLE; exit 0; }`,
            `s=$(wc -c < ${file} | tr -d ' ')`,
            `if [ ${size} -le ${inlineRead} ]; then echo SDK_INLINE; ${slice} | base64; else echo SDK_LARGE; fi`,
          ].join("\n"),
        );

        const [head, ...rest] = text.split("\n");

        if (head === "SDK_FILE_NOT_FOUND")
          throw fail("the file does not exist", "file_not_found", { sandboxId: id });

        if (head === "SDK_IS_DIRECTORY")
          throw fail("the path is a directory", "invalid_argument", { sandboxId: id });

        if (head === "SDK_UNREADABLE")
          throw fail("the sandbox's user may not read the file (permission denied)", "provider", {
            sandboxId: id,
          });

        if (head === "SDK_INLINE") return new Uint8Array(Buffer.from(rest.join(""), "base64"));

        if (head !== "SDK_LARGE")
          throw fail("the file read answer could not be read", "provider", { sandboxId: id });
        const urls = await presigned(id);

        await raw(id, `${slice} | curl -fsS -X PUT --data-binary @- ${quote(urls.upload)}`);

        const response = await http.request({
          method: "GET",
          path: urls.download,
          auth: false,
          maxBytes: 2 ** 31 - 1,
        });

        return response.body;
      },
    };
  }

  const shared = guestFiles(
    async (id) => guest(id),
    async (_id, action) => action(),
  );

  const provider: TuistProvider = {
    name,
    platform,
    keyMode: "best-effort",
    readsMetadataOnlyWhenRunning: true,
    capabilities: new Set<TuistCapability>(["pause", "size"]),
    api,
    create,
    async find(key) {
      const cached = known.get(key);

      if (cached !== undefined) {
        let found: Awaited<ReturnType<typeof infoOf>>;

        try {
          const sandbox = await read(cached);

          if (sandbox.platform === platform) found = await infoOf(sandbox).catch(() => undefined);
        } catch (error) {
          // Deleted elsewhere: a cache miss. Any other failure is the caller's to see.
          if (!(error instanceof SandboxError && error.code === "not_found")) throw error;
        }

        if (found?.info.key === key) return found.info;
        known.delete(key);
      }

      const found = (await sdkSandboxes())
        .filter((info) => info.key === key)
        .sort((a, b) => a.createdAt - b.createdAt)[0];

      if (found) known.set(key, found.id);

      return found;
    },
    async connect(id) {
      const sandbox = await read(id);

      // A Linux handle cannot drive a Mac, nor the reverse; to this provider the sandbox is not there.
      if (sandbox.platform !== platform)
        throw fail(`the sandbox is a ${sandbox.platform} sandbox, not ${platform}`, "not_found", {
          sandboxId: id,
        });
      const found = await infoOf(sandbox);

      if (!found) throw fail("the sandbox is not available", "not_found", { sandboxId: id });

      return found.info;
    },
    async list(labels) {
      return (await sdkSandboxes()).filter((info) => matches(info, labels));
    },
    async destroy(id) {
      for (const [key, value] of known) if (value === id) known.delete(key);
      await destroy(id);
    },
    exec,
    files: { ...shared, writeSupportsMode: true },
    async previewUrl(id, port) {
      if (platform !== "darwin")
        throw fail("Tuist exposes ports only on macOS sandboxes", "unsupported", { sandboxId: id });

      // Members-only: a browser signs in to Tuist with access to this sandbox. Not a public link.
      return { url: await expose(id, port) };
    },
    native: (id) => createNativeApi<TuistPlane>({ http, placeholder: "sandbox_id", sandboxId: id }),
    async pause(id) {
      await http.json({ method: "POST", ...at(id, "/pause") });
    },
    async resume(id) {
      await http.json({ method: "POST", ...at(id, "/resume") });
    },
    async isStopped(id) {
      const state = (await read(id)).state;

      return state === "paused" || state === "archived";
    },
  };

  // The shell process fallback needs Linux's /proc, GNU stat and setsid; macOS runs processes as Tuist
  // commands instead, through startProcess.
  return platform === "darwin" ? { ...provider, processMode: "stream", startProcess } : provider;
}
