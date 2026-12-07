/**
 * tesser (https://tesser.sh) boxes through tesser's public API with `fetch`, and commands and files
 * over SSH with the system OpenSSH client (boxes take only post-quantum key exchanges, which no
 * JavaScript SSH library speaks). Source: docs/openapi.yaml in
 * github.com/tesser-sh/tesser, retrieved 2026-12-04; every behaviour the adapter leans on was checked
 * against the live API, last on 2026-12-06.
 *
 * One plane, `https://api.tesser.sh/v1/{orgId}`, with an org API token as a bearer. The adapter adds an
 * SSH key to the token's account (`PUT /account/key`), then creates and wakes boxes with `?wait=`, which
 * answers once the box is awake and has installed that key, so the first SSH connection succeeds.
 *
 * tesser keeps no name, label or metadata on a box, so the adapter's marker file inside each box is
 * the only record of what the SDK made: a sandbox (with its key and labels) or a snapshot. A sleeping
 * box's marker can be read only by waking it.
 */
import { createHash, randomUUID } from "node:crypto";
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
  parseMembership,
  parsePublicLink,
  stateOf,
  type Box,
  type Marker,
} from "./api.js";
import { fail, mapError, provider as name } from "./errors.js";
import { envFile, execFrame, killCommand, launcher, setupCommand, writeCommand } from "./exec.js";
import { collect, connect, keyFile, type Connection, type KeyFile, type Remote } from "./ssh.js";

export type TesserCapability = "pause" | "snapshot" | "snapshot-delete" | "size";

export interface TesserOptions {
  /** An org API token (`tesser member token create`). Defaults to TESSER_TOKEN. */
  token?: string;
  /** The org, `org_` and 12 hex digits (`tesser org` prints it). Defaults to TESSER_ORG. */
  orgId?: string;
  /** The API host. Default: https://api.tesser.sh. */
  baseUrl?: string;
  /**
   * The unencrypted OpenSSH private key the adapter signs in to boxes with. Default: one ed25519 key
   * per process, shared by every provider instance and added to the token's account on first use
   * (tesser keeps an account's newest 32 keys).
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

/** How long a timed-out command's kill may take, every attempt included. */
const killDeadlineMs = 15_000;

/** Sleeping boxes a keyed lookup wakes at once to read their markers. */
const wakeBatch = 4;

/** Sleeping boxes `connect` reported, remembered for the keyed lookup that usually follows. */
const sleeperLimit = 64;

const isGone = (cause: unknown) => cause instanceof SandboxError && cause.code === "not_found";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `marker` is the sandbox marker the SDK wrote in box `id` itself (a fork's names its source). */
const isSandboxMarker = (marker: Marker | undefined, id: string): marker is Marker =>
  marker?.kind === "sandbox" && marker.id === id;

/** Waits for `work`, or rejects `aborted` as soon as `signal` fires; `work` keeps running. */
function within<T>(work: Promise<T>, signal: AbortSignal | undefined, sandboxId?: string) {
  if (!signal) return work;

  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      void work.catch(() => undefined);
      reject(fail("the call was cancelled", "aborted", { sandboxId }));
    };

    if (signal.aborted) {
      cancel();

      return;
    }

    signal.addEventListener("abort", cancel, { once: true });
    work.finally(() => signal.removeEventListener("abort", cancel)).then(resolve, reject);
  });
}

/**
 * Keys added to an account in this process, by API host, org, token and public key, so provider
 * instances made per request send one `PUT /account/key` between them.
 */
const registrations = new Map<string, Promise<void>>();

export function createTesserProvider(options: TesserOptions = {}): TesserProvider {
  const rawToken = () => options.token ?? process.env.TESSER_TOKEN;

  const token = () => {
    const value = rawToken()?.trim();

    if (!value) throw fail("set TESSER_TOKEN to an org API token", "auth");

    return value;
  };

  const orgId = () => {
    const value = (options.orgId ?? process.env.TESSER_ORG)?.trim();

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
    secrets: () => [rawToken(), rawToken()?.trim()],
    credentialPatterns: [/tsr_api_[0-9a-f]{64}/g],
    idempotencyHeader: "idempotency-key",
    authHint: "Set TESSER_TOKEN to an org API token from `tesser member token create`.",
    mapError,
  });

  const api = createNativeApi<"api">({ http, placeholder: "boxId" });
  const natives = new Map<string, TesserNative>();

  const registrationOf = (pair: KeyFile) =>
    createHash("sha256").update([host, orgId(), token(), pair.publicKey].join("\n")).digest("hex");

  /** The adapter's key, added to the token's account once per process. Every wait after it installs the key. */
  async function key(signal?: AbortSignal): Promise<KeyFile> {
    const pair = keyFile(options.privateKey);
    const id = registrationOf(pair);
    let registered = registrations.get(id);

    if (!registered) {
      const sending = http
        .request({ method: "PUT", path: "/account/key", body: { publicKey: pair.publicKey } })
        .then(() => undefined);

      registered = sending;
      registrations.set(id, sending);
      sending.catch(() => {
        if (registrations.get(id) === sending) registrations.delete(id);
      });
    }

    await within(registered, signal);

    return pair;
  }

  /** Sends the key again on the next use: another client may have pushed it out of the account's 32. */
  function forgetRegistration() {
    const id = registrationOf(keyFile(options.privateKey));

    registrations.delete(id);
  }

  let membership: Promise<string> | undefined;

  /** The token's membership: only boxes it owns take the adapter's key. */
  function member(): Promise<string> {
    if (!membership) {
      const reading = http
        .json({ method: "GET", path: "/account" })
        .then((answer) => parseMembership(answer));

      membership = reading;
      reading.catch(() => {
        if (membership === reading) membership = undefined;
      });
    }

    return membership;
  }

  const boxPath = (id: string, suffix = "") => ({
    path: `/boxes/{boxId}${suffix}`,
    params: { boxId: id },
    sandboxId: id,
  });

  async function readBox(id: string, signal?: AbortSignal): Promise<Box> {
    const box = parseBoxAnswer(await http.json({ method: "GET", ...boxPath(id), signal }));

    if (box.power === "removing" || box.power === "gone")
      throw fail("the sandbox does not exist", "not_found", { sandboxId: id });

    return box;
  }

  /** Wakes a box and waits until it is awake with the adapter's key installed. */
  async function wake(id: string, signal?: AbortSignal): Promise<Box> {
    await key(signal);

    for (let round = 0; ; round++)
      try {
        const answer = await http.json({
          method: "POST",
          path: "/box/{boxId}/touch",
          params: { boxId: id },
          sandboxId: id,
          query: { wait: waitSeconds },
          readOnly: true,
          signal,
          timeoutMs: (waitSeconds + 15) * 1000,
        });

        // tesser's spec makes `box` optional on a touch answer; read the box when it is left out.
        const box =
          isJsonObject(answer) && answer.box !== undefined
            ? parseBoxAnswer(answer)
            : await readBox(id, signal);

        if (box.power === "removing" || box.power === "gone")
          throw fail("the sandbox does not exist", "not_found", { sandboxId: id });

        return box;
      } catch (error) {
        if (httpStatus(error)?.code === "box_asleep_waking" && round < waitRounds - 1) continue;
        throw error;
      }
  }

  /** Puts a box this adapter woke back to sleep, best effort, on a fresh short deadline. */
  async function putBack(id: string) {
    await http
      .cleanup({ method: "POST", ...boxPath(id, "/sleep"), readOnly: true })
      .catch(() => undefined);
  }

  // One SSH connection per box, opened on first use. `ready` holds boxes just answered awake with the key
  // installed (a create or a wake), so their first connection needs no touch.
  const connections = new Map<string, Promise<Connection>>();
  const ready = new Map<string, Box>();

  /** Boxes this instance made, or whose marker proved them an SDK sandbox: commands may run in them. */
  const trusted = new Set<string>();

  /** Snapshots this instance made: deleting one needs no wake to prove what it is. */
  const snapshots = new Set<string>();

  /** The sandbox last seen under each key, and sleeping boxes `connect` reported: a keyed lookup wakes these first. */
  const hints = new Map<string, string>();
  const sleepers = new Set<string>();

  function rememberSleeper(id: string) {
    sleepers.delete(id);
    sleepers.add(id);

    for (const old of sleepers) {
      if (sleepers.size <= sleeperLimit) break;
      sleepers.delete(old);
    }
  }

  function dial(box: Box, pair: KeyFile): Promise<Connection> {
    if (!box.ip || box.hostKeys.length === 0)
      return Promise.reject(
        fail("the box has no SSH address yet; try again", "unavailable", {
          sandboxId: box.id,
          retryable: true,
        }),
      );

    return connect({
      key: pair,
      target: { ip: box.ip, port: box.sshPort, hostKeys: box.hostKeys },
      sandboxId: box.id,
      redact: http.redact,
    });
  }

  /** Dials `box`, and closes the connection if it opens after `signal` fired. */
  async function dialWithin(box: Box, pair: KeyFile, signal: AbortSignal | undefined) {
    const dialing = dial(box, pair);

    try {
      return await within(dialing, signal, box.id);
    } catch (error) {
      void dialing.then(
        (late) => late.close(),
        () => undefined,
      );
      throw error;
    }
  }

  async function markerOf(conn: Connection, signal?: AbortSignal): Promise<Marker | undefined> {
    const result = await collect(
      conn,
      `p=${quote(markerPath)}; [ -e "$p" ] || exit 44; cat -- "$p"`,
      { signal },
    );

    if (result.exitCode === 44) return undefined;

    if (result.exitCode !== 0)
      throw fail("could not read the sandbox marker; try again", "unavailable", {
        retryable: true,
      });

    return parseMarker(Buffer.from(result.stdout).toString("utf8"));
  }

  const notSandbox = (id: string, marker: Marker | undefined) =>
    marker?.kind === "snapshot"
      ? fail(
          `${id} is a snapshot; restore it with createSandbox(provider, { from: "${id}" })`,
          "invalid_argument",
          { sandboxId: id },
        )
      : fail("the sandbox does not exist", "not_found", { sandboxId: id });

  /**
   * Opens a box's connection, waking it when it sleeps. A box this instance has not made or proved
   * runs nothing until its marker shows it is an SDK sandbox; one that is not (a snapshot, a fork,
   * someone else's box) is put back to sleep if this woke it, and refused.
   */
  async function open(id: string): Promise<Connection> {
    let woke = false;

    for (let attempt = 0; ; attempt++) {
      let box = ready.get(id);
      ready.delete(id);

      if (!box) {
        if (!trusted.has(id) && attempt === 0) woke = (await readBox(id)).power === "asleep";
        box = await wake(id);
      }

      let conn: Connection;

      try {
        conn = await dial(box, await key());
      } catch (error) {
        if (attempt >= 2 || (error instanceof SandboxError && !error.retryable)) {
          if (woke) await putBack(id);
          throw error;
        }

        // A refused key may have left the account's newest 32: the next wake installs it again.
        forgetRegistration();
        await delay(500 * (attempt + 1));
        continue;
      }

      if (trusted.has(id)) return conn;
      let marker: Marker | undefined;

      try {
        marker = await markerOf(conn);
      } catch (error) {
        conn.close();

        if (woke) await putBack(id);
        throw error;
      }

      if (isSandboxMarker(marker, id)) {
        trusted.add(id);

        return conn;
      }

      conn.close();

      if (woke) await putBack(id);
      throw notSandbox(id, marker);
    }
  }

  /** The box's shared connection. `signal` stops this caller's wait, not an open other callers share. */
  async function connection(id: string, signal?: AbortSignal): Promise<Connection> {
    const existing = connections.get(id);

    if (existing) {
      let live: Connection | undefined;

      try {
        live = await within(existing, signal, id);
      } catch (error) {
        // A failed open is opened again below; only this caller's own cancellation ends here.
        if (signal?.aborted) throw error;
      }

      if (live && !live.closed) return live;

      if (connections.get(id) === existing) connections.delete(id);
    }

    if (signal?.aborted) throw fail("the call was cancelled", "aborted", { sandboxId: id });
    const opening = open(id);
    connections.set(id, opening);
    opening.catch(() => {
      if (connections.get(id) === opening) connections.delete(id);
    });

    return within(opening, signal, id);
  }

  function forget(id: string) {
    ready.delete(id);
    natives.delete(id);
    const existing = connections.get(id);
    connections.delete(id);
    void existing?.then((c) => c.close()).catch(() => undefined);
  }

  /** Runs an adapter step; a non-zero exit is a failure. */
  async function shell(id: string, command: string, stdin?: Uint8Array) {
    const result = await collect(await connection(id), command, { stdin });

    if (result.exitCode !== 0)
      throw fail(`a guest step exited ${String(result.exitCode)}`, "provider", { sandboxId: id });

    return result.stdout;
  }

  const writeMarker = (id: string, marker: Marker) =>
    shell(
      id,
      `t=${quote(`${markerPath}.tmp`)}; cat > "$t" && mv -f "$t" ${quote(markerPath)}`,
      Buffer.from(JSON.stringify(marker)),
    );

  async function remove(id: string) {
    forget(id);
    trusted.delete(id);
    sleepers.delete(id);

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
  async function createBox(size: string | undefined, signal?: AbortSignal): Promise<Box> {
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
            signal,
            timeoutMs: (waitSeconds + 15) * 1000,
          }),
        );
      } catch (error) {
        if (httpStatus(error)?.code === "box_asleep_waking" && round < waitRounds - 1) continue;
        throw error;
      }
  }

  async function fork(id: string, signal?: AbortSignal): Promise<Box> {
    const answer = await http.json({
      method: "POST",
      ...boxPath(id, "/fork"),
      body: { count: 1 },
      signal,
      timeoutMs: 120_000,
    });

    const copy = parseFork(answer)[0];

    if (!copy) throw fail("the fork made no box", "provider", { sandboxId: id });

    return copy;
  }

  /** A box made by `snapshot()`, copied: the copy, awake, else `invalid_argument`. */
  async function restore(from: string, signal?: AbortSignal): Promise<Box> {
    let copy: Box;

    try {
      copy = await fork(from, signal);
    } catch (error) {
      if (isGone(error)) throw fail(`snapshot ${from} does not exist`, "not_found");
      throw error;
    }

    // The copy is this adapter's own box; its marker still names the snapshot until setup.
    trusted.add(copy.id);

    try {
      ready.set(copy.id, await wake(copy.id, signal));
      const marker = await markerOf(await connection(copy.id));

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

  /** An awake box's info when its marker proves it an SDK sandbox. A connection this opened is kept only then. */
  async function readAwake(
    box: Box,
    pair: KeyFile,
    signal: AbortSignal | undefined,
  ): Promise<SandboxInfo | undefined> {
    const existing = connections.get(box.id);

    if (existing) {
      const marker = await markerOf(await within(existing, signal, box.id), signal);

      return isSandboxMarker(marker, box.id) ? infoOf(box, marker) : undefined;
    }

    const conn = await dialWithin(box, pair, signal);
    let keep = false;

    try {
      const marker = await markerOf(conn, signal);

      if (!isSandboxMarker(marker, box.id)) return undefined;
      trusted.add(box.id);

      if (!connections.has(box.id)) {
        connections.set(box.id, Promise.resolve(conn));
        keep = true;
      }

      return infoOf(box, marker);
    } finally {
      if (!keep) conn.close();
    }
  }

  /**
   * The token's workbench boxes: the awake ones that prove to be SDK sandboxes, read on the address
   * the list gave, eight at a time, and the sleeping ones, unread. A box another member owns does not
   * take the adapter's key, so it is never this SDK's.
   */
  async function scan(
    signal?: AbortSignal,
  ): Promise<{ found: SandboxInfo[]; asleep: Box[]; error?: unknown }> {
    const pair = await key(signal);
    const me = await within(member(), signal);

    const boxes = parseBoxList(await http.json({ method: "GET", path: "/boxes", signal })).filter(
      (box) => box.boxClass === "workbench" && (box.owner === null || box.owner === me),
    );

    const awake = boxes.filter((box) => box.power === "awake");
    const found: SandboxInfo[] = [];
    let firstError: unknown;

    for (let i = 0; i < awake.length; i += 8) {
      const settled = await Promise.allSettled(
        awake.slice(i, i + 8).map((box) => readAwake(box, pair, signal)),
      );

      for (const entry of settled) {
        if (entry.status === "fulfilled") {
          if (entry.value) found.push(entry.value);
        } else if (!isGone(entry.reason)) firstError ??= entry.reason;
      }
    }

    if (signal?.aborted) throw fail("the lookup was cancelled", "aborted");

    return { found, asleep: boxes.filter((box) => box.power === "asleep"), error: firstError };
  }

  /**
   * Reads a box's marker on a connection of its own, waking it first if it sleeps. A failure puts back
   * to sleep a box this woke; on success the caller closes the connection or keeps it.
   */
  async function probe(box: Box, signal?: AbortSignal) {
    const woke = box.power === "asleep";

    try {
      const awake = box.power === "awake" ? box : await wake(box.id, signal);
      const conn = await dialWithin(awake, await key(signal), signal);

      try {
        return { marker: await markerOf(conn, signal), conn, awake, woke };
      } catch (error) {
        conn.close();
        throw error;
      }
    } catch (error) {
      if (woke) await putBack(box.id);
      throw error;
    }
  }

  const oldest = (infos: SandboxInfo[]) => infos.sort((a, b) => a.createdAt - b.createdAt)[0];

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    const timedOut: ExecResult = { exitCode: null, timedOut: true };

    // One deadline from the start: a timeout or abort while the box wakes, the connection opens or
    // the command waits for a session settles the call without starting the command.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), Math.min(input.timeoutMs, 2 ** 31 - 1));
    const relay = () => stop.abort();

    input.signal?.addEventListener("abort", relay, { once: true });

    if (input.signal?.aborted) stop.abort();

    try {
      if (stop.signal.aborted) return timedOut;
      let conn: Connection;
      let remote: Remote;
      const tag = randomUUID();
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

      const emit = (stream: "stdout" | "stderr", data: Uint8Array) => {
        const text = decoders[stream].decode(data, { stream: true });

        if (text) input.onChunk({ stream, text });
      };

      try {
        conn = await connection(id, stop.signal);
        remote = await conn.run(launcher, {
          stdin: execFrame({
            cwd: input.cwd,
            command: input.command,
            tag,
            env: input.env,
            stdin: input.stdin,
            activityPath: input.activityPath,
          }),
          signal: stop.signal,
          onStdout: (data) => emit("stdout", data),
          onStderr: (data) => emit("stderr", data),
        });
      } catch (error) {
        if (stop.signal.aborted) return timedOut;
        throw error;
      }

      const stopped = new Promise<"stopped">((resolve) => {
        if (stop.signal.aborted) resolve("stopped");
        else stop.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
      });

      const outcome = await Promise.race([remote.done, stopped]);

      if (outcome === "stopped") {
        if (!(await kill(id, tag, remote, input.activityPath)))
          throw fail(
            "a timed-out or cancelled command could not be confirmed stopped; it may still be running in the sandbox",
            "outcome_unknown",
            { sandboxId: id },
          );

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
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", relay);
    }
  }

  /**
   * Kills a started command's process group on the control lane, which user commands never fill, and
   * then the local ssh process: ending only the local process would leave the group running. True
   * once the guest confirms the group is gone, within {@link killDeadlineMs}.
   */
  async function kill(
    id: string,
    tag: string,
    remote: Remote,
    activityPath?: string,
  ): Promise<boolean> {
    const cleanup = AbortSignal.timeout(killDeadlineMs);
    let confirmed = false;

    try {
      for (let attempt = 0; attempt < 3 && !cleanup.aborted && !confirmed; attempt++) {
        if (attempt > 0) await delay(200);

        try {
          const conn = await connection(id, cleanup);

          const result = await collect(conn, killCommand(tag, activityPath), {
            lane: "control",
            signal: cleanup,
          });

          confirmed = result.exitCode === 0;
        } catch {
          // Try again on a fresh connection while the deadline lasts.
        }
      }
    } finally {
      remote.kill();
      await Promise.race([remote.done.catch(() => undefined), delay(5_000)]);
    }

    return confirmed;
  }

  function guest(id: string): Guest {
    return {
      name: "tesser",
      raw: async (command) => Buffer.from(await shell(id, command)).toString("utf8"),
      async upload(path, bytes, mode) {
        const result = await collect(await connection(id), writeCommand(path, mode), {
          stdin: bytes,
        });

        switch (result.exitCode) {
          case 0:
            return;
          case 44:
            throw fail("the parent directory does not exist", "file_not_found", { sandboxId: id });
          case 21:
            throw fail("the path is a directory", "invalid_argument", { sandboxId: id });
          case 22:
            throw fail("the path is a symlink loop", "invalid_argument", { sandboxId: id });
          case 23:
            throw fail("the path is not a regular file", "invalid_argument", { sandboxId: id });
          case 24:
            throw fail("a parent of the path is not a directory", "invalid_argument", {
              sandboxId: id,
            });
          default:
            throw fail("could not write the file", "provider", { sandboxId: id });
        }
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

        if (result.exitCode === 45)
          throw fail("the path is a directory", "invalid_argument", { sandboxId: id });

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

  // Serializes sleeping-box probing across concurrent find() calls so two lookups never wake the
  // same boxes and put each other's chosen sandbox back to sleep.
  let findLock: Promise<void> = Promise.resolve();

  const provider: TesserProvider = {
    name,
    keyMode: "best-effort",
    // The launcher maintains input.activityPath itself, so core skips shell wrapping and
    // post-timeout marker-removal RPCs.
    inlineActivity: true,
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
      const signal = input.signal;

      if (signal?.aborted) throw fail("creation aborted", "aborted");
      await key(signal);

      const box =
        input.from === undefined
          ? await createBox(size, signal)
          : await restore(input.from, signal);

      const id = box.id;

      trusted.add(id);

      try {
        if (input.from === undefined)
          ready.set(id, box.power === "awake" ? box : await wake(id, signal));

        if (signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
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

        if (signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
      } catch (error) {
        return abandon(id, error);
      }

      if (input.key !== undefined) hints.set(input.key, id);

      const info: SandboxInfo = {
        id,
        labels: { ...input.labels },
        state: "running",
        createdAt: box.createdAt || Date.now(),
      };

      if (input.key !== undefined) info.key = input.key;

      return info;
    },

    async find(key, findOptions) {
      const signal = findOptions?.signal;

      if (signal?.aborted) throw fail("the lookup was cancelled", "aborted");
      const previous = findLock;
      let releaseLock!: () => void;

      findLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      try {
        await within(previous, signal);
      } catch (error) {
        void previous.finally(releaseLock);
        throw error;
      }

      try {
        const { found, asleep, error: awakeError } = await scan(signal);
        const awake = oldest(found.filter((info) => info.key === key));

        if (awake) {
          hints.set(key, awake.id);

          return awake;
        }

        // A sleeping box's key is in its marker, on its disk, so finding a paused sandbox means waking
        // boxes to read them. The box last seen under this key and boxes `connect` just saw asleep go
        // first, one at a time; the rest wake a few at a time, oldest first. Each woken box that is not
        // this key's sandbox goes back to sleep.
        const candidates = asleep
          .filter((box) => !snapshots.has(box.id))
          .sort((a, b) => a.createdAt - b.createdAt);

        const hinted = candidates.filter(
          (box) => hints.get(key) === box.id || sleepers.has(box.id),
        );

        const rest = candidates.filter((box) => !hinted.includes(box));
        const batches = hinted.map((box) => [box]);

        for (let i = 0; i < rest.length; i += wakeBatch) batches.push(rest.slice(i, i + wakeBatch));

        let probeError: unknown = awakeError;

        for (const batch of batches) {
          if (signal?.aborted) throw fail("the lookup was cancelled", "aborted");

          const settled = await Promise.allSettled(batch.map((box) => probe(box, signal)));
          const reads = [];

          for (const entry of settled) {
            if (entry.status === "fulfilled") reads.push(entry.value);
            else if (!isGone(entry.reason)) probeError ??= entry.reason;
          }

          const chosen = reads.find(
            (read) => isSandboxMarker(read.marker, read.awake.id) && read.marker.key === key,
          );

          await Promise.all(
            reads.map(async (read) => {
              if (read === chosen) return;
              read.conn.close();

              if (read.woke && !connections.has(read.awake.id)) await putBack(read.awake.id);
            }),
          );

          if (chosen?.marker === undefined) continue;
          const id = chosen.awake.id;

          trusted.add(id);
          sleepers.delete(id);
          hints.set(key, id);

          if (connections.has(id)) chosen.conn.close();
          else connections.set(id, Promise.resolve(chosen.conn));

          return infoOf(chosen.awake, chosen.marker);
        }

        if (signal?.aborted) throw fail("the lookup was cancelled", "aborted");

        if (probeError !== undefined) throw probeError;

        return undefined;
      } finally {
        releaseLock();
      }
    },

    async connect(id) {
      const box = await readBox(id);

      // A sleeping box's marker can be read only by waking it: report it without one and wake nothing.
      // A keyed lookup through find usually follows, and wakes this box first.
      if (box.power === "asleep") {
        rememberSleeper(id);

        return infoOf(box, undefined);
      }

      const marker = await markerOf(await connection(id));

      if (!isSandboxMarker(marker, id)) {
        forget(id);
        throw notSandbox(id, marker);
      }

      return infoOf(box, marker);
    },

    async list(labels: Labels) {
      // Sleeping boxes are left out: proving one is this SDK's would wake it.
      return (await scan()).found.filter((info) =>
        Object.entries(labels).every(([k, v]) => info.labels[k] === v),
      );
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
      // Opening the connection wakes the box, and refuses one that is not an SDK sandbox.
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

      trusted.add(copy.id);

      try {
        ready.set(copy.id, await wake(copy.id));
        await writeMarker(copy.id, { id: copy.id, kind: "snapshot", labels: {} });
        forget(copy.id);
        trusted.delete(copy.id);
        await http.request({ method: "POST", ...boxPath(copy.id, "/sleep"), readOnly: true });
      } catch (error) {
        return abandon(copy.id, error);
      }

      snapshots.add(copy.id);

      return { id: copy.id };
    },

    async deleteSnapshot(snapshotId) {
      let box: Box;

      try {
        box = await readBox(snapshotId);
      } catch (error) {
        if (!isGone(error)) throw error;
        snapshots.delete(snapshotId);

        return false;
      }

      // tesser has no snapshot type: a snapshot is a box whose marker names it a snapshot, and only
      // that marker proves it, so a snapshot this instance did not make is woken to read it. Any other
      // box is put back to sleep if this woke it, and never removed.
      if (!snapshots.has(snapshotId)) {
        const proof = await probe(box);

        proof.conn.close();

        if (proof.marker?.kind !== "snapshot" || proof.marker.id !== snapshotId) {
          if (proof.woke) await putBack(snapshotId);
          throw fail(`${snapshotId} is not a snapshot`, "invalid_argument", {
            sandboxId: snapshotId,
          });
        }
      }

      forget(snapshotId);

      try {
        await http.request({ method: "POST", ...boxPath(snapshotId, "/rm") });
      } catch (error) {
        if (!isGone(error)) throw error;
        snapshots.delete(snapshotId);

        return false;
      }

      snapshots.delete(snapshotId);

      return true;
    },
  };

  return provider;
}
