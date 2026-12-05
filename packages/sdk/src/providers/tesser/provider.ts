/**
 * tesser (https://tesser.sh) boxes through tesser's public API with `fetch`, and commands and files
 * over SSH with the system OpenSSH client (boxes take only post-quantum key exchanges, which no
 * JavaScript SSH library speaks). Source: docs/openapi.yaml in
 * github.com/tesser-sh/tesser, retrieved 2026-12-04; every behaviour the adapter leans on was checked
 * against the live API the same day.
 *
 * One plane, `https://api.tesser.sh/v1/{orgId}`, with an org API token as a bearer. The adapter adds an
 * SSH key to the token's account (`PUT /account/key`), then creates and wakes boxes with `?wait=`, which
 * answers once the box is awake and has installed that key, so the first SSH connection succeeds.
 */
import { randomUUID } from "node:crypto";
import { SandboxError } from "../../errors.js";
import { createHttpClient, httpStatus, type Fetch } from "../../http.js";
import { createNativeApi, type NativeApi } from "../../native.js";
import type {
  CreateInput,
  ExecInput,
  ExecResult,
  Labels,
  Provider,
  ProviderFiles,
  SandboxInfo,
} from "../../provider.js";
import { files as guestFiles, type Guest } from "../../shared/guest.js";
import { isJsonObject } from "../../shared/json.js";
import { isString } from "../../shared/narrow.js";
import { quote } from "../../shared/shell.js";
import {
  markerPath,
  parseBoxAnswer,
  parseBoxList,
  parseFork,
  parseMarker,
  parsePublicLink,
  stateOf,
  type Box,
  type Marker,
} from "./api.js";
import { fail, mapError, provider as name } from "./errors.js";
import { envFile, killCommand, setupCommand, wrappedCommand } from "./exec.js";
import { collect, connect, keyFile, type Connection, type KeyFile } from "./ssh.js";

export type TesserCapability = "pause" | "snapshot" | "snapshot-delete" | "size";

export interface TesserOptions {
  /** An org API token (`tesser member token create`). Defaults to TESSER_TOKEN. */
  token?: string;
  /** The org, `org_` and 12 hex digits (`tesser org` prints it). Defaults to TESSER_ORG. */
  orgId?: string;
  /** The API host. Default: https://api.tesser.sh. */
  baseUrl?: string;
  /**
   * The OpenSSH private key the adapter signs in to boxes with. Default: a new ed25519 key per
   * provider instance, added to the token's account on first use (tesser keeps the newest 32).
   */
  privateKey?: string;
  /** Deadline for each API request, retries included. Default: 60 seconds. */
  requestTimeoutMs?: number;
  /** For tests. */
  fetch?: Fetch;
}

/** `box.native`: tesser's API under `/v1/{orgId}` with this adapter's token, `{boxId}` bound to the box. */
export type TesserNative = NativeApi<"api">;

export type TesserProvider = Provider<TesserNative, TesserCapability> & {
  /** Org-level calls, such as `api.request("GET", "/boxes")`. */
  readonly api: NativeApi<"api">;
};

/** tesser's sizes: vCPU and MiB. */
const sizes = [
  { name: "small", cpu: 1, memoryMb: 4096 },
  { name: "standard", cpu: 2, memoryMb: 8192 },
  { name: "large", cpu: 4, memoryMb: 16384 },
  { name: "xlarge", cpu: 8, memoryMb: 32768 },
] as const;

const presets = { small: "small", medium: "standard", large: "large" } as const;

/** tesser's size for the SDK's, else `unsupported`. */
function sizeOf(size: CreateInput["size"]): string | undefined {
  if (size === undefined) return undefined;

  if (isString(size)) return presets[size];

  if (size.diskGb !== undefined)
    throw fail("every box has a 40 GB disk; omit diskGb", "unsupported");
  const found = sizes.find((s) => s.cpu === size.cpu && s.memoryMb === size.memoryMb);

  if (!found)
    throw fail(
      `no size has ${size.cpu} vCPU and ${size.memoryMb} MiB; choose 1/4096 (small), 2/8192 (standard), 4/16384 (large) or 8/32768 (xlarge)`,
      "unsupported",
    );

  return found.name;
}

/** The longest `?wait=` tesser takes, in seconds. */
const waitSeconds = 60;

/** How many times a wait that ran out is asked again before the box is reported as not waking. */
const waitRounds = 3;

const isGone = (cause: unknown) => cause instanceof SandboxError && cause.code === "not_found";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTesserProvider(options: TesserOptions = {}): TesserProvider {
  const token = () => {
    const value = options.token ?? process.env.TESSER_TOKEN;

    if (!value) throw fail("set TESSER_TOKEN to an org API token", "auth");

    return value;
  };

  const orgId = () => {
    const value = options.orgId ?? process.env.TESSER_ORG;

    if (!value || !/^org_[0-9a-f]{12}$/.test(value))
      throw fail("set TESSER_ORG to your org id (`tesser org` prints it)", "invalid_argument");

    return value;
  };

  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const host = (options.baseUrl ?? "https://api.tesser.sh").replace(/\/+$/, "");

  const http = createHttpClient<"api">({
    provider: name,
    label: "tesser",
    planes: {
      api: {
        baseUrl: () => `${host}/v1/${orgId()}`,
        auth: () => ({ Authorization: `Bearer ${token()}` }),
        crossOriginRedirects: false,
      },
    },
    defaultPlane: "api",
    fetch: options.fetch,
    timeoutMs: requestTimeoutMs,
    secrets: () => [options.token ?? process.env.TESSER_TOKEN],
    credentialPatterns: [/tsr_api_[0-9a-f]{64}/g],
    idempotencyHeader: "idempotency-key",
    authHint: "Set TESSER_TOKEN to an org API token from `tesser member token create`.",
    mapError,
  });

  const api = createNativeApi<"api">({ http, placeholder: "boxId" });
  const natives = new Map<string, TesserNative>();

  let keys: Promise<KeyFile> | undefined;

  async function register() {
    try {
      const pair = keyFile(options.privateKey);

      await http.request({
        method: "PUT",
        path: "/account/key",
        body: { publicKey: pair.publicKey },
      });

      return pair;
    } catch (error) {
      keys = undefined;
      throw error;
    }
  }

  /** The adapter's key, added to the token's account once. Every wait after it installs the key. */
  function key() {
    keys ??= register();

    return keys;
  }

  const boxPath = (id: string, suffix = "") => ({
    path: `/boxes/{boxId}${suffix}`,
    params: { boxId: id },
    sandboxId: id,
  });

  async function readBox(id: string): Promise<Box> {
    const box = parseBoxAnswer(await http.json({ method: "GET", ...boxPath(id) }));

    if (box.power === "removing" || box.power === "gone")
      throw fail("the sandbox does not exist", "not_found", { sandboxId: id });

    return box;
  }

  /** Wakes a box and waits until it is awake with the adapter's key installed. */
  async function wake(id: string): Promise<Box> {
    await key();

    for (let round = 0; ; round++)
      try {
        const answer = await http.json({
          method: "POST",
          path: "/box/{boxId}/touch",
          params: { boxId: id },
          sandboxId: id,
          query: { wait: waitSeconds },
          readOnly: true,
          timeoutMs: (waitSeconds + 15) * 1000,
        });

        // tesser's spec makes `box` optional on a touch answer; read the box when it is left out.
        const box =
          isJsonObject(answer) && answer.box !== undefined
            ? parseBoxAnswer(answer)
            : await readBox(id);

        if (box.power === "removing" || box.power === "gone")
          throw fail("the sandbox does not exist", "not_found", { sandboxId: id });

        return box;
      } catch (error) {
        if (httpStatus(error)?.code === "box_asleep_waking" && round < waitRounds - 1) continue;
        throw error;
      }
  }

  // One SSH connection per box, opened on first use. `ready` holds boxes just answered awake with the key
  // installed (a create or a wake), so their first connection needs no touch.
  const connections = new Map<string, Promise<Connection>>();
  const ready = new Map<string, Box>();

  async function dial(box: Box, pair: KeyFile) {
    if (!box.ip || box.hostKeys.length === 0)
      throw fail("the box has no SSH address yet; try again", "unavailable", {
        sandboxId: box.id,
        retryable: true,
      });

    return connect(pair, { ip: box.ip, port: box.sshPort, hostKeys: box.hostKeys }, box.id);
  }

  async function open(id: string): Promise<Connection> {
    const pair = await key();

    for (let attempt = 0; ; attempt++) {
      const box = ready.get(id) ?? (await wake(id));
      ready.delete(id);

      try {
        return await dial(box, pair);
      } catch (error) {
        if (attempt >= 2) throw error;
        await delay(500 * (attempt + 1));
      }
    }
  }

  async function connection(id: string): Promise<Connection> {
    const existing = connections.get(id);

    if (existing) {
      const live = await existing.catch(() => undefined);

      if (live && !live.closed) return live;

      if (connections.get(id) === existing) connections.delete(id);
    }

    const opening = open(id);
    connections.set(id, opening);
    opening.catch(() => {
      if (connections.get(id) === opening) connections.delete(id);
    });

    return opening;
  }

  function forget(id: string) {
    ready.delete(id);
    const existing = connections.get(id);
    connections.delete(id);
    void existing?.then((c) => c.close()).catch(() => undefined);
  }

  /** Runs an adapter step; a non-zero exit is a failure. */
  async function shell(id: string, command: string, stdin?: Uint8Array) {
    const result = await collect(await connection(id), command, stdin);

    if (result.exitCode !== 0)
      throw fail(`a guest step exited ${String(result.exitCode)}`, "provider", { sandboxId: id });

    return result.stdout;
  }

  async function markerOf(connectionOf: Promise<Connection>): Promise<Marker | undefined> {
    const result = await collect(await connectionOf, `cat -- ${quote(markerPath)}`);

    return result.exitCode === 0
      ? parseMarker(Buffer.from(result.stdout).toString("utf8"))
      : undefined;
  }

  const writeMarker = (id: string, marker: Marker) =>
    shell(
      id,
      `t=${quote(`${markerPath}.tmp`)}; cat > "$t" && mv -f "$t" ${quote(markerPath)}`,
      Buffer.from(JSON.stringify(marker)),
    );

  async function remove(id: string) {
    forget(id);

    try {
      await http.request({ method: "POST", ...boxPath(id, "/rm") });
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }

  /** Removes a box a failed create or snapshot made, then rethrows what failed. */
  async function abandon(id: string, cause: unknown): Promise<never> {
    await remove(id).catch(() => undefined);
    throw cause;
  }

  /** `POST /boxes?wait=`; a wait that runs out is sent again with the same idempotency key. */
  async function createBox(size: string | undefined): Promise<Box> {
    const idempotencyKey = randomUUID();

    for (let round = 0; ; round++)
      try {
        return parseBoxAnswer(
          await http.json({
            method: "POST",
            path: "/boxes",
            query: { wait: waitSeconds },
            body: size === undefined ? { class: "workbench" } : { class: "workbench", size },
            idempotencyKey,
            timeoutMs: (waitSeconds + 15) * 1000,
          }),
        );
      } catch (error) {
        if (httpStatus(error)?.code === "box_asleep_waking" && round < waitRounds - 1) continue;
        throw error;
      }
  }

  async function fork(id: string): Promise<Box> {
    const answer = await http.json({
      method: "POST",
      ...boxPath(id, "/fork"),
      body: { count: 1 },
      timeoutMs: 120_000,
    });

    const copy = parseFork(answer)[0];

    if (!copy) throw fail("the fork made no box", "provider", { sandboxId: id });

    return copy;
  }

  /** A box made by `snapshot()`, copied: the copy, awake, else `invalid_argument`. */
  async function restore(from: string): Promise<Box> {
    let copy: Box;

    try {
      copy = await fork(from);
    } catch (error) {
      if (isGone(error)) throw fail(`snapshot ${from} does not exist`, "not_found");
      throw error;
    }

    try {
      ready.set(copy.id, await wake(copy.id));
      const marker = await markerOf(connection(copy.id));

      if (marker?.kind !== "snapshot" || marker.id !== from)
        throw fail("from must be a snapshot ID from snapshot()", "invalid_argument");

      return copy;
    } catch (error) {
      return abandon(copy.id, error);
    }
  }

  function infoOf(box: Box, marker: Marker | undefined): SandboxInfo {
    const info: SandboxInfo = {
      id: box.id,
      labels: { ...marker?.labels },
      state: stateOf(box.power),
      createdAt: box.createdAt,
    };

    if (marker?.key !== undefined) info.key = marker.key;

    return info;
  }

  /** The SDK's awake sandboxes and their markers. Boxes it cannot sign in to (a teammate's) are not its own. */
  async function scan(): Promise<SandboxInfo[]> {
    const pair = await key();

    const boxes = parseBoxList(await http.json({ method: "GET", path: "/boxes" })).filter(
      (box) => box.boxClass === "workbench" && box.power === "awake",
    );

    const found: SandboxInfo[] = [];

    // Eight marker reads at a time, on the address the list gave: a lookup never touches a box.
    for (let i = 0; i < boxes.length; i += 8)
      await Promise.all(
        boxes.slice(i, i + 8).map(async (box) => {
          let dialed = connections.get(box.id);

          if (!dialed) {
            dialed = dial(box, pair);
            dialed.then(
              (c) => {
                if (!connections.has(box.id)) connections.set(box.id, Promise.resolve(c));
                else c.close();
              },
              () => undefined,
            );
          }

          const marker = await markerOf(dialed).catch(() => undefined);

          if (marker?.kind === "sandbox" && marker.id === box.id) found.push(infoOf(box, marker));
        }),
      );

    return found;
  }

  const matches = (info: SandboxInfo, labels: Labels) =>
    Object.entries(labels).every(([k, v]) => info.labels[k] === v);

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    const timedOut: ExecResult = { exitCode: null, timedOut: true };

    if (input.signal?.aborted) return timedOut;
    const conn = await connection(id);
    const tag = randomUUID();
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

    const emit = (stream: "stdout" | "stderr", data: Uint8Array) => {
      const text = decoders[stream].decode(data, { stream: true });

      if (text) input.onChunk({ stream, text });
    };

    const remote = await conn.run(
      wrappedCommand({ cwd: input.cwd, command: input.command, tag, env: input.env }),
      {
        stdin: input.stdin === undefined ? undefined : Buffer.from(input.stdin, "utf8"),
        onStdout: (data) => emit("stdout", data),
        onStderr: (data) => emit("stderr", data),
      },
    );

    let cancel!: () => void;

    const stopped = new Promise<"stopped">((resolve) => {
      cancel = () => resolve("stopped");
    });

    const timer = setTimeout(cancel, Math.min(input.timeoutMs, 2 ** 31 - 1));

    input.signal?.addEventListener("abort", cancel, { once: true });
    let outcome: number | null | "stopped";

    try {
      outcome = await Promise.race([remote.done, stopped]);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
    }

    if (outcome === "stopped") {
      // Kill the group before settling: ending the local ssh process would leave it running.
      for (let attempt = 0; ; attempt++) {
        const killed = await collect(conn, killCommand(tag)).catch(() => undefined);

        if (killed?.exitCode === 0) break;

        if (attempt >= 2)
          throw fail("could not stop a timed-out command; it may still run", "provider", {
            sandboxId: id,
          });
        await delay(200);
      }

      remote.kill();
      await Promise.race([remote.done.catch(() => undefined), delay(5_000)]);

      return timedOut;
    }

    for (const stream of ["stdout", "stderr"] as const) {
      const rest = decoders[stream].decode();

      if (rest) input.onChunk({ stream, text: rest });
    }

    // ssh exits 255 for its own failures too: a command's 255 holds only while the connection does.
    if (outcome === null || (outcome === 255 && !(await conn.alive())))
      throw fail("the SSH connection closed before the command finished", "unavailable", {
        sandboxId: id,
        retryable: true,
      });

    return { exitCode: outcome, timedOut: false };
  }

  function guest(id: string): Guest {
    return {
      name: "tesser",
      raw: async (command) => Buffer.from(await shell(id, command)).toString("utf8"),
      async upload(path, bytes, mode) {
        const chmod = mode === undefined ? "" : ` && chmod ${(mode & 0o7777).toString(8)} "$t"`;

        const result = await collect(
          await connection(id),
          `p=${quote(path)}; [ -d "$(dirname -- "$p")" ] || exit 44; t="$p.sdk-$$"; cat > "$t"${chmod} && mv -f -- "$t" "$p"`,
          bytes,
        );

        if (result.exitCode === 44)
          throw fail("the parent directory does not exist", "file_not_found", { sandboxId: id });

        if (result.exitCode !== 0)
          throw fail("could not write the file", "provider", { sandboxId: id });
      },
      async read(path, range) {
        const body =
          range === undefined
            ? `cat -- "$p"`
            : `tail -c +${range.offset + 1} -- "$p" | head -c ${range.length}`;

        const result = await collect(
          await connection(id),
          `p=${quote(path)}; [ -e "$p" ] || exit 44; [ -d "$p" ] && exit 45; ${body}`,
        );

        if (result.exitCode === 44)
          throw fail("the file does not exist", "file_not_found", { sandboxId: id });

        if (result.exitCode !== 0)
          throw fail("could not read the file", "provider", { sandboxId: id });

        return Uint8Array.from(result.stdout);
      },
    };
  }

  const files: ProviderFiles = {
    ...guestFiles(
      async (id) => guest(id),
      (_id, action) => action(),
    ),
    writeSupportsMode: true,
  };

  const provider: TesserProvider = {
    name,
    keyMode: "best-effort",
    readsMetadataOnlyWhenRunning: true,
    recordsSecretNames: true,
    capabilities: new Set<TesserCapability>(["pause", "snapshot", "snapshot-delete", "size"]),
    api,

    async create(input) {
      if (input.network !== undefined && input.network !== "all")
        throw fail("boxes have no network policy; omit network", "unsupported");

      if (input.timeoutMs !== undefined)
        throw fail(
          "boxes have no hard lifetime; omit timeoutMs and destroy the sandbox",
          "unsupported",
        );

      if (input.idleTimeoutMs !== undefined)
        throw fail(
          "idle boxes fall asleep after the org's sleep-after (`tesser org sleep-after`); omit idleTimeoutMs",
          "unsupported",
        );
      const size = sizeOf(input.size);

      if (input.from !== undefined && size !== undefined)
        throw fail("a restored snapshot keeps its size; omit size", "unsupported");
      await key();

      if (input.signal?.aborted) throw fail("creation aborted", "aborted");
      const box = input.from === undefined ? await createBox(size) : await restore(input.from);
      const id = box.id;

      try {
        if (input.from === undefined) ready.set(id, box.power === "awake" ? box : await wake(id));

        if (input.signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
        const marker: Marker = { id, kind: "sandbox", labels: { ...input.labels } };

        if (input.key !== undefined) marker.key = input.key;

        await shell(
          id,
          setupCommand,
          Buffer.from(
            JSON.stringify({
              env: envFile(input.env ?? {}),
              secretNames:
                input.secretNames === undefined ? null : JSON.stringify(input.secretNames),
              markerPath,
              marker: JSON.stringify(marker),
            }),
          ),
        );

        if (input.signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
      } catch (error) {
        return abandon(id, error);
      }

      const info: SandboxInfo = {
        id,
        labels: { ...input.labels },
        state: "running",
        createdAt: box.createdAt || Date.now(),
      };

      if (input.key !== undefined) info.key = input.key;

      return info;
    },

    async find(key) {
      const all = (await scan()).filter((info) => info.key === key);

      return all.sort((a, b) => a.createdAt - b.createdAt)[0];
    },

    async connect(id) {
      const box = await readBox(id);

      // A sleeping box's marker can be read only by waking it: report it without one.
      if (box.power === "asleep") return infoOf(box, undefined);
      const marker = await markerOf(connection(id));

      if (marker?.kind !== "sandbox" || marker.id !== id) {
        forget(id);
        throw fail("the sandbox does not exist", "not_found", { sandboxId: id });
      }

      return infoOf(box, marker);
    },

    async list(labels) {
      return (await scan()).filter((info) => matches(info, labels));
    },

    destroy: (id) => remove(id),

    async close(id) {
      forget(id);
    },

    exec,
    files,

    async previewUrl(id, port) {
      return parsePublicLink(
        await http.json({ method: "POST", ...boxPath(id, "/share/public"), body: { port } }),
      );
    },

    native(id) {
      let value = natives.get(id);

      if (!value) {
        value = createNativeApi<"api">({ http, placeholder: "boxId", sandboxId: id });
        natives.set(id, value);
      }

      return value;
    },

    async pause(id) {
      forget(id);
      await http.request({ method: "POST", ...boxPath(id, "/sleep"), readOnly: true });
    },

    async resume(id) {
      ready.set(id, await wake(id));
      await shell(id, "true");
    },

    async isStopped(id) {
      return parseBoxAnswer(await http.json({ method: "GET", ...boxPath(id) })).power === "asleep";
    },

    async snapshot(id, snapshotOptions) {
      if (snapshotOptions?.expiresInMs)
        throw fail("snapshots are kept until deleted; omit expiresInMs", "unsupported", {
          sandboxId: id,
        });
      // A snapshot is a copy of the box's disk, asleep so it bills nothing. Its marker names itself as
      // a snapshot, so restoring from any other box is refused.
      const copy = await fork(id);

      try {
        ready.set(copy.id, await wake(copy.id));
        await writeMarker(copy.id, { id: copy.id, kind: "snapshot", labels: {} });
        forget(copy.id);
        await http.request({ method: "POST", ...boxPath(copy.id, "/sleep"), readOnly: true });
      } catch (error) {
        return abandon(copy.id, error);
      }

      return { id: copy.id };
    },

    async deleteSnapshot(snapshotId) {
      let box: Box;

      try {
        box = await readBox(snapshotId);
      } catch (error) {
        if (isGone(error)) return false;
        throw error;
      }

      // Snapshots sleep; an awake box is a sandbox, which deleteSnapshot never removes.
      if (box.power !== "asleep")
        throw fail(`${snapshotId} is not a snapshot`, "invalid_argument", {
          sandboxId: snapshotId,
        });
      await remove(snapshotId);

      return true;
    },
  };

  return provider;
}
