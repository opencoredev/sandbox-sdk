/**
 * tesser (https://tesser.sh) boxes through tesser's public API with `fetch`: boxes, commands
 * (`POST /box/{boxId}/exec`) and files (through exec, as base64). Source: docs/openapi.yaml and
 * protocol/src/http-api/box.ts in github.com/tesser-sh/tesser, retrieved 2026-12-07.
 *
 * One plane, `https://api.tesser.sh/v1/{orgId}`, with an org API token as a bearer. Exec runs one
 * command under `bash -lc` as `ubuntu` and answers when it exits, with each output stream buffered and
 * capped at 256 KiB. A sleeping box answers 409 `box_asleep_waking`; the adapter wakes it with
 * `?wait=` and sends the command again, which is safe because nothing ran.
 *
 * tesser keeps no name, label or metadata on a box, so the adapter's marker file inside each box is
 * the only record of what the SDK made: a sandbox (with its key and labels) or a snapshot. The guest
 * can rewrite that file, so each marker carries a MAC under a secret the guest never sees, and one
 * that does not verify counts as no marker. A sleeping box's marker can be read only by waking it.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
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
  markerKeyOf,
  markerPath,
  parseBoxAnswer,
  parseBoxList,
  parseExec,
  parseFork,
  parseMarker,
  parseMembership,
  parsePublicLink,
  sealMarker,
  stateOf,
  type Box,
  type ExecAnswer,
  type Marker,
} from "./api.js";
import { fail, mapError, provider as name } from "./errors.js";
import {
  chunkBytes,
  envPrefix,
  envScript,
  exportScript,
  killCommand,
  modeArg,
  readCommand,
  runTag,
  setupCommand,
  stageDir,
  writeCommand,
} from "./exec.js";

export type TesserCapability = "pause" | "snapshot" | "snapshot-delete" | "size";

export interface TesserOptions {
  /** An org API token (`tesser member token create`). Defaults to TESSER_TOKEN. */
  token?: string;
  /** The org, `org_` and 12 hex digits (`tesser org` prints it). Defaults to TESSER_ORG. */
  orgId?: string;
  /** The API host. Default: https://api.tesser.sh. */
  baseUrl?: string;
  /**
   * Signs the marker each box keeps its key and labels in, so code in one sandbox can't claim another
   * sandbox's key or labels. Default: the token. A box signed under another secret is not this SDK's:
   * `find`, `list` and `connect` skip it, so set a stable secret before you rotate tokens.
   */
  markerSecret?: string;
  /** Deadline for each API request other than a command, retries included. Default: 60 seconds. */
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

/** The longest command exec runs. */
const maxExecMs = 300_000;

/** The longest command text exec takes; a longer one is staged in a file first. */
const maxCommandChars = 60_000;

/** The most stdin exec takes, in bytes; more is staged in a file first. */
const maxStdinBytes = 256 * 1024;

/** How long past its own timeout a command's answer may take to arrive. */
const answerGraceMs = 30_000;

/** How long a cancelled command's kill may take, every attempt included. */
const killDeadlineMs = 15_000;

/** Exec calls one file transfer keeps in flight. */
const transferLanes = 4;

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

/** Runs `work` on each item, at most `lanes` at once, in order. */
async function inLanes<T, R>(items: T[], lanes: number, work: (item: T) => Promise<R>) {
  const queue = items.entries();
  const out: R[] = [];

  await Promise.all(
    Array.from({ length: Math.min(lanes, items.length) }, async () => {
      for (const [i, item] of queue) out[i] = await work(item);
    }),
  );

  return out;
}

/**
 * What every provider instance in this process shares for one org: keyed lookups take turns, and a
 * box any instance is running a command in is never put back to sleep by another instance's lookup.
 */
interface OrgState {
  lookups: Promise<void>;
  busy: Map<string, number>;
}

const orgs = new Map<string, OrgState>();

function orgState(host: string, org: string): OrgState {
  const id = `${host}\n${org}`;
  let state = orgs.get(id);

  if (!state) {
    state = { lookups: Promise.resolve(), busy: new Map() };
    orgs.set(id, state);
  }

  return state;
}

/** A command's exec request, before the box user and the API add their part. */
interface ExecRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
}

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

  const shared = () => orgState(host, orgId());

  const markerKey = () => markerKeyOf(options.markerSecret ?? token(), host, orgId());

  const api = createNativeApi<"api">({ http, placeholder: "boxId" });
  const natives = new Map<string, TesserNative>();

  let membership: Promise<string> | undefined;

  /** The token's membership: boxes another member owns are never this SDK's. */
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

  /** Wakes still in flight, by box: a pause waits them out so none wakes the box after it. */
  const waking = new Map<string, Set<Promise<unknown>>>();

  /** Wakes a box and waits until it is awake. */
  function wake(id: string, signal?: AbortSignal): Promise<Box> {
    const work = (async () => {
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
    })();

    const set = waking.get(id) ?? new Set();

    waking.set(id, set);
    set.add(work);
    void work
      .catch(() => undefined)
      .finally(() => {
        set.delete(work);

        if (set.size === 0 && waking.get(id) === set) waking.delete(id);
      });

    // A caller that stops waiting leaves the wake to finish: tesser wakes the box either way.
    return within(work, signal, id);
  }

  /** Resolves once every wake this instance sent for `id` has settled. */
  async function settled(id: string) {
    while (waking.get(id)?.size) await Promise.allSettled(waking.get(id) ?? []);
  }

  /** Puts a box this adapter woke back to sleep, best effort, unless a command runs in it in this process. */
  async function putBack(id: string) {
    if (shared().busy.get(id)) return;
    await http
      .cleanup({ method: "POST", ...boxPath(id, "/sleep"), readOnly: true })
      .catch(() => undefined);
  }

  /**
   * One exec call. A sleeping box is woken and the call sent again; nothing ran the first time. Any
   * other failure after the request left is not retried: unless `readOnly`, it is `outcome_unknown`.
   */
  async function call(
    id: string,
    request: ExecRequest,
    opts: {
      signal?: AbortSignal;
      readOnly?: boolean;
      /** Stops a wake and keeps the call from being sent; it never cuts off one already sent. */
      until?: AbortSignal;
      /** `sending` is true while a request is out, so a caller knows whether the command may run. */
      flight?: { sending: boolean };
    } = {},
  ): Promise<ExecAnswer> {
    const until = opts.until ?? opts.signal;
    const busy = shared().busy;

    busy.set(id, (busy.get(id) ?? 0) + 1);

    try {
      for (let round = 0; ; round++)
        try {
          if (until?.aborted || opts.signal?.aborted)
            throw fail("the call was cancelled", "aborted", { sandboxId: id });

          if (opts.flight) opts.flight.sending = true;

          return parseExec(
            await http
              .json({
                method: "POST",
                path: "/box/{boxId}/exec",
                params: { boxId: id },
                sandboxId: id,
                body: { ...request },
                readOnly: opts.readOnly,
                signal: opts.signal,
                timeoutMs: request.timeoutMs + answerGraceMs,
              })
              .finally(() => {
                if (opts.flight) opts.flight.sending = false;
              }),
          );
        } catch (error) {
          const status = httpStatus(error);

          if (
            (status?.code === "box_asleep_waking" || status?.code === "box_moving") &&
            round < waitRounds
          ) {
            await wake(id, until);
            continue;
          }

          // The error hook makes every unnamed 5xx on exec `outcome_unknown`; a read changes nothing.
          if (
            opts.readOnly &&
            error instanceof SandboxError &&
            error.code === "outcome_unknown" &&
            (status?.status ?? 0) >= 500
          )
            throw fail("tesser could not run a read-only step; try again", "unavailable", {
              sandboxId: id,
              retryable: true,
              cause: error,
            });

          const refused = error instanceof SandboxError && error.code === "unsupported";

          if (refused && status?.status === 403)
            throw fail(
              "tesser refused the command: exec runs only in boxes in tesser's cloud that the token may use (own-AWS orgs are not supported)",
              "unsupported",
              { sandboxId: id, cause: error },
            );

          if (refused && status?.status === 400)
            throw fail(
              `the box's agent is too old to run commands over the API; update it with POST /box/${id}/boxd/update`,
              "unsupported",
              { sandboxId: id, cause: error },
            );
          throw error;
        }
    } finally {
      const left = (busy.get(id) ?? 1) - 1;

      if (left > 0) busy.set(id, left);
      else busy.delete(id);
    }
  }

  /** Runs an adapter step; a non-zero exit or cut output is a failure. */
  async function step(
    id: string,
    command: string,
    opts: { stdin?: string; readOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<string> {
    const answer = await call(
      id,
      { command, stdin: opts.stdin, timeoutMs: 60_000 },
      { readOnly: opts.readOnly, signal: opts.signal },
    );

    if (answer.exitCode !== 0)
      throw fail(`a guest step exited ${String(answer.exitCode ?? answer.signal)}`, "provider", {
        sandboxId: id,
      });

    if (answer.stdoutTruncated)
      throw fail("a guest step printed more than 256 KiB", "provider", { sandboxId: id });

    return answer.stdout;
  }

  /** Boxes this instance made, or whose marker proved them an SDK sandbox: commands may run in them. */
  const trusted = new Set<string>();
  const proving = new Map<string, Promise<void>>();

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

  async function markerOf(id: string, signal?: AbortSignal): Promise<Marker | undefined> {
    const answer = await call(
      id,
      {
        command: `p=${quote(markerPath)}; [ -e "$p" ] || exit 44; cat -- "$p"`,
        timeoutMs: 30_000,
      },
      { readOnly: true, signal },
    );

    if (answer.exitCode === 44) return undefined;

    if (answer.exitCode !== 0)
      throw fail("could not read the sandbox marker; try again", "unavailable", {
        sandboxId: id,
        retryable: true,
      });

    return parseMarker(answer.stdout, markerKey());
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
   * Proves a box this instance has not made or proved is an SDK sandbox, waking it when it sleeps.
   * One that is not (a snapshot, a fork, someone else's box) is put back to sleep if this woke it,
   * and refused.
   */
  function prove(id: string): Promise<void> {
    if (trusted.has(id)) return Promise.resolve();
    let pending = proving.get(id);

    if (!pending) {
      pending = (async () => {
        const woke = (await readBox(id)).power === "asleep";
        let marker: Marker | undefined;

        try {
          if (woke) await wake(id);
          marker = await markerOf(id);
        } catch (error) {
          if (woke) await putBack(id);
          throw error;
        }

        if (isSandboxMarker(marker, id)) {
          trusted.add(id);

          return;
        }

        if (woke) await putBack(id);
        throw notSandbox(id, marker);
      })().finally(() => proving.delete(id));
      proving.set(id, pending);
    }

    return pending;
  }

  const writeMarker = (id: string, marker: Marker) =>
    step(id, `t=${quote(`${markerPath}.tmp`)}; cat > "$t" && mv -f "$t" ${quote(markerPath)}`, {
      stdin: sealMarker(marker, markerKey()),
    });

  async function remove(id: string) {
    natives.delete(id);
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

  /**
   * `POST /boxes?wait=`; a wait that runs out is sent again with the same idempotency key. It takes no
   * signal: a box allocated before a cancel must come back so the caller can remove it.
   */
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

  /** Copies a box. The fork itself ignores `signal`, so a copy made before a cancel is still removed. */
  async function fork(id: string, signal?: AbortSignal): Promise<Box> {
    if (signal?.aborted) throw fail("the call was cancelled", "aborted", { sandboxId: id });

    const answer = await http.json({
      method: "POST",
      ...boxPath(id, "/fork"),
      body: { count: 1 },
      timeoutMs: 120_000,
    });

    const copy = parseFork(answer)[0];

    if (!copy) throw fail("the fork made no box", "provider", { sandboxId: id });

    // A copy starts `launching` and fork has no `wait`, so exec would find no agent yet; a touch
    // waits until it is up.
    try {
      return await wake(copy.id, signal);
    } catch (error) {
      return abandon(copy.id, error);
    }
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
      const marker = await markerOf(copy.id, signal);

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

  /** An awake box's info when its marker proves it an SDK sandbox. */
  async function readAwake(box: Box, signal?: AbortSignal): Promise<SandboxInfo | undefined> {
    const marker = await markerOf(box.id, signal);

    if (!isSandboxMarker(marker, box.id)) return undefined;
    trusted.add(box.id);

    return infoOf(box, marker);
  }

  /**
   * The token's workbench boxes: the awake ones that prove to be SDK sandboxes, read eight at a time,
   * and the sleeping ones, unread. A box another member owns is never this SDK's.
   */
  async function scan(
    signal?: AbortSignal,
  ): Promise<{ found: SandboxInfo[]; asleep: Box[]; error?: unknown }> {
    const me = await within(member(), signal);

    const boxes = parseBoxList(await http.json({ method: "GET", path: "/boxes", signal })).filter(
      (box) => box.boxClass === "workbench" && (box.owner === null || box.owner === me),
    );

    const awake = boxes.filter((box) => box.power === "awake");
    const found: SandboxInfo[] = [];
    let firstError: unknown;

    for (let i = 0; i < awake.length; i += 8) {
      const settled = await Promise.allSettled(
        awake.slice(i, i + 8).map((box) => readAwake(box, signal)),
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

  /** Reads a box's marker, waking it first if it sleeps. A failure puts back to sleep a box this woke. */
  async function probe(box: Box, signal?: AbortSignal) {
    const woke = box.power === "asleep";

    try {
      const awake = box.power === "awake" ? box : await wake(box.id, signal);

      return { marker: await markerOf(box.id, signal), awake, woke };
    } catch (error) {
      if (woke) await putBack(box.id);
      throw error;
    }
  }

  const oldest = (infos: SandboxInfo[]) => infos.sort((a, b) => a.createdAt - b.createdAt)[0];

  /** Writes `bytes` to `path` on the box, atomically, one exec call per chunk past the first. */
  async function upload(id: string, path: string, bytes: Uint8Array, mode?: number) {
    const check = (answer: ExecAnswer) => {
      switch (answer.exitCode) {
        case 0:
          return answer;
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
        case 28:
          throw fail("the disk is full; the file was left as it was", "provider", {
            sandboxId: id,
          });
        default:
          throw fail("could not write the file", "provider", { sandboxId: id });
      }
    };

    const send = (command: string, data?: Uint8Array) =>
      call(id, {
        command,
        stdin: data === undefined ? undefined : Buffer.from(data).toString("base64"),
        timeoutMs: 60_000,
      }).then(check);

    if (bytes.length <= chunkBytes) {
      await send(writeCommand("put", path, modeArg(mode)), bytes);

      return;
    }

    const temp = (await send(writeCommand("begin", path))).stdout;

    try {
      const offsets: number[] = [];

      for (let at = 0; at < bytes.length; at += chunkBytes) offsets.push(at);
      await inLanes(offsets, transferLanes, (at) =>
        send(writeCommand("chunk", temp, String(at)), bytes.subarray(at, at + chunkBytes)),
      );
      await send(writeCommand("commit", path, temp, modeArg(mode)));
    } catch (error) {
      await call(id, { command: writeCommand("abort", temp), timeoutMs: 30_000 }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /** Reads `path` from the box, one exec call per chunk, a few at once. */
  async function download(id: string, path: string, range?: { offset: number; length: number }) {
    const offset = range?.offset ?? 0;
    const end = range === undefined ? Infinity : offset + range.length;

    const read = async (at: number, length: number) => {
      const answer = await call(
        id,
        { command: readCommand(path, at, length), timeoutMs: 60_000 },
        { readOnly: true },
      );

      if (answer.exitCode === 44)
        throw fail("the file does not exist", "file_not_found", { sandboxId: id });

      if (answer.exitCode === 45)
        throw fail("the path is a directory", "invalid_argument", { sandboxId: id });

      if (answer.exitCode === 46)
        throw fail("the path is not a regular file", "invalid_argument", { sandboxId: id });

      if (answer.exitCode !== 0 || answer.stdoutTruncated)
        throw fail("could not read the file", "provider", { sandboxId: id });
      const newline = answer.stdout.indexOf("\n");

      return {
        size: Number(answer.stdout.slice(0, newline)),
        bytes: Buffer.from(answer.stdout.slice(newline + 1), "base64"),
      };
    };

    const want = (at: number) => Math.min(chunkBytes, end - at);
    const first = await read(offset, want(offset));
    const parts = [first.bytes];
    let at = offset + first.bytes.length;

    if (first.bytes.length === want(offset) && at < end) {
      if (first.size > at) {
        const known = Math.min(end, first.size);
        const offsets: number[] = [];

        for (let o = at; o < known; o += chunkBytes) offsets.push(o);

        const rest = await inLanes(offsets, transferLanes, (o) =>
          read(o, Math.min(chunkBytes, known - o)),
        );

        for (const part of rest) parts.push(part.bytes);
      } else {
        // A file whose size the kernel does not report (/proc): read on until a short read.
        for (let n = want(at); n > 0; n = want(at)) {
          const more = await read(at, n);

          parts.push(more.bytes);
          at += more.bytes.length;

          if (more.bytes.length < n) break;
        }
      }
    }

    return new Uint8Array(Buffer.concat(parts));
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.timeoutMs > maxExecMs)
      throw fail(
        "a command runs for at most 5 minutes; start longer work in the background with box.process() and poll it",
        "unsupported",
        { sandboxId: id },
      );
    const timedOut: ExecResult = { exitCode: null, timedOut: true };

    const emit = (answer: ExecAnswer) => {
      if (answer.stdout) input.onChunk({ stream: "stdout", text: answer.stdout });

      if (answer.stdoutTruncated)
        input.onChunk({ stream: "stderr", text: "\ntesser: stdout passed 256 KiB and was cut\n" });

      if (answer.stderr) input.onChunk({ stream: "stderr", text: answer.stderr });

      if (answer.stderrTruncated)
        input.onChunk({ stream: "stderr", text: "\ntesser: stderr passed 256 KiB and was cut\n" });
    };

    // One deadline from the start: a timeout or abort before the command is sent (while the box wakes,
    // say) settles the call without sending it.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), input.timeoutMs);
    const relay = () => stop.abort();

    input.signal?.addEventListener("abort", relay, { once: true });

    if (input.signal?.aborted) stop.abort();
    const signal = stop.signal;

    try {
      if (signal.aborted) return timedOut;
      const tag = randomUUID();
      let stdin = input.stdin;
      let staged = "";
      let body = exportScript(input.env) + input.command;

      try {
        await within(prove(id), signal, id);

        // Text past the API's limits waits in files the command reads and removes.
        if (stdin !== undefined && Buffer.byteLength(stdin) > maxStdinBytes) {
          const path = `${stageDir}/${tag}.in`;

          await step(id, `mkdir -p ${stageDir}`, { signal });
          await within(upload(id, path, Buffer.from(stdin), 0o600), signal, id);
          staged = `exec 0<${path}; rm -f ${path}; `;
          stdin = undefined;
        }

        if (envPrefix.length + staged.length + body.length > maxCommandChars) {
          const path = `${stageDir}/${tag}.sh`;

          await step(id, `mkdir -p ${stageDir}`, { signal });
          await within(upload(id, path, Buffer.from(body), 0o600), signal, id);
          body = `sh ${path}; c=$?; rm -f ${path}; exit $c`;
        }
      } catch (error) {
        if (signal.aborted) return timedOut;
        throw error;
      }

      const request = new AbortController();
      const flight = { sending: false };

      const sending = call(
        id,
        {
          command: envPrefix + staged + body,
          cwd: input.cwd,
          env: { [runTag]: tag },
          stdin,
          timeoutMs: Math.max(1, Math.ceil(input.timeoutMs)),
        },
        { signal: request.signal, until: signal, flight },
      );

      const stopped = new Promise<"stopped">((resolve) => {
        if (signal.aborted) resolve("stopped");
        else signal.addEventListener("abort", () => resolve("stopped"), { once: true });
      });

      const outcome = await Promise.race([sending, stopped]);

      if (outcome === "stopped") {
        // Stopped while the box woke: the command was never sent, and now never will be.
        if (!flight.sending) {
          await sending.catch(() => undefined);

          return timedOut;
        }

        const killed = await kill(id, tag);

        // The answer follows the kill, with what the command printed; past a short wait it is dropped.
        const late = await Promise.race([
          sending.catch(() => undefined),
          delay(5_000).then(() => undefined),
        ]);

        request.abort();

        if (late) emit(late);

        if (!killed)
          throw fail(
            "a timed-out or cancelled command could not be confirmed stopped; it may still be running in the sandbox",
            "outcome_unknown",
            { sandboxId: id },
          );

        return timedOut;
      }

      emit(outcome);

      if (outcome.timedOut) return timedOut;

      if (outcome.exitCode === null) {
        const number = Object.entries(constants.signals).find(
          ([signalName]) => signalName === outcome.signal,
        )?.[1];

        return { exitCode: number === undefined ? null : 128 + number, timedOut: false };
      }

      return { exitCode: outcome.exitCode, timedOut: false };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", relay);
    }
  }

  /**
   * Kills a cancelled command's process groups, true once the guest confirms none is left. The kill
   * marks the run first, so a command that the guest had not started yet exits without running.
   */
  async function kill(id: string, tag: string): Promise<boolean> {
    const deadline = AbortSignal.timeout(killDeadlineMs);

    for (let attempt = 0; attempt < 3 && !deadline.aborted; attempt++) {
      if (attempt > 0) await delay(200);

      try {
        const answer = await call(
          id,
          { command: killCommand(tag), timeoutMs: 10_000 },
          { signal: deadline },
        );

        if (answer.exitCode === 0) return true;
      } catch {
        // Killing is idempotent: try again while the deadline lasts.
      }
    }

    return false;
  }

  function guest(id: string): Guest {
    return {
      name: "tesser",
      raw: async (command) => {
        await prove(id);

        return step(id, command);
      },
      async upload(path, bytes, mode) {
        await prove(id);
        await upload(id, path, bytes, mode);
      },
      async read(path, range) {
        await prove(id);

        return download(id, path, range);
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
    // Every exec shares the box's PID namespace and `ubuntu` reads any environ through sudo, so the
    // core tags commands instead of keeping activity files.
    procActivity: true,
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

      const box =
        input.from === undefined ? await createBox(size) : await restore(input.from, signal);

      const id = box.id;

      trusted.add(id);

      try {
        // A box that arrives after a cancel is removed here, since the core never learns its id.
        if (signal?.aborted) throw fail("creation aborted", "aborted", { sandboxId: id });
        const marker: Marker = { id, kind: "sandbox", labels: { ...input.labels } };

        if (input.key !== undefined) marker.key = input.key;

        await step(id, setupCommand, {
          stdin: JSON.stringify({
            env: envScript(input.env ?? {}),
            secretNames: input.secretNames === undefined ? null : JSON.stringify(input.secretNames),
            markerPath,
            marker: sealMarker(marker, markerKey()),
          }),
        });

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
      // Lookups in this process take turns per org, whichever provider instance makes them, so two
      // never wake the same boxes and put each other's chosen sandbox back to sleep.
      const state = shared();
      const previous = state.lookups;
      let releaseLock!: () => void;

      state.lookups = new Promise<void>((resolve) => {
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
              if (read !== chosen && read.woke) await putBack(read.awake.id);
            }),
          );

          if (chosen?.marker === undefined) continue;
          const id = chosen.awake.id;

          trusted.add(id);
          sleepers.delete(id);
          hints.set(key, id);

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

      const marker = await markerOf(id);

      if (!isSandboxMarker(marker, id)) throw notSandbox(id, marker);
      trusted.add(id);

      return infoOf(box, marker);
    },

    async list(labels: Labels) {
      // Sleeping boxes are left out: proving one is this SDK's would wake it. An awake box that could
      // not be read fails the list rather than drop out of it, so reaping never skips it unseen.
      const { found, error } = await scan();

      if (error !== undefined) throw error;

      return found.filter((info) => Object.entries(labels).every(([k, v]) => info.labels[k] === v));
    },

    destroy: (id) => remove(id),

    async close(id) {
      natives.delete(id);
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
      // A wake still in flight (a timed-out command's, say) would wake the box after the sleep.
      await settled(id);
      await http.request({ method: "POST", ...boxPath(id, "/sleep"), readOnly: true });
    },

    async resume(id) {
      // Proving a box wakes it, and refuses one that is not an SDK sandbox.
      await prove(id);
      await wake(id);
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
        await writeMarker(copy.id, { id: copy.id, kind: "snapshot", labels: {} });
        await settled(copy.id);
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

        if (proof.marker?.kind !== "snapshot" || proof.marker.id !== snapshotId) {
          if (proof.woke) await putBack(snapshotId);
          throw fail(`${snapshotId} is not a snapshot`, "invalid_argument", {
            sandboxId: snapshotId,
          });
        }
      }

      natives.delete(snapshotId);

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
