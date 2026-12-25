/**
 * Parsers for Cathedral's confidential sandbox API (https://cathedral.computer/openapi.json).
 * Every parser validates parsed JSON and returns only the fields the adapter uses.
 */
import type { Labels, SandboxInfo } from "../../provider.js";
import { isJsonObject, type JsonValue } from "../../shared/json.js";
import { isBoolean, isNumber, isString } from "../../shared/narrow.js";
import { fail } from "./errors.js";

/** The label carrying the SDK's sandbox key. */
export const keyLabel = "sandbox_sdk_key";

/** The label naming the single create() call that made a sandbox. */
export const allocLabel = "sandbox_sdk_alloc";

export type CathedralState =
  | "creating"
  | "running"
  | "deleting"
  | "deleted"
  | "failed"
  | "stopped"
  | "stopping";

/** States of a sandbox that is gone or going: never listed, found or returned. */
export const ending: ReadonlySet<string> = new Set(["deleting", "deleted"]);

/** States on the way to `running`, which waits poll through. */
export const coming: ReadonlySet<string> = new Set(["creating"]);

const field = (raw: JsonValue | undefined, key: string): JsonValue | undefined =>
  isJsonObject(raw) ? raw[key] : undefined;

function labelsOf(raw: JsonValue | undefined): Labels {
  const labels: Labels = {};

  if (isJsonObject(raw))
    for (const [key, value] of Object.entries(raw)) if (isString(value)) labels[key] = value;

  return labels;
}

function timestampMs(raw: JsonValue | undefined): number {
  if (isString(raw) && raw.length > 0) {
    const parsed = Date.parse(raw);

    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  if (isNumber(raw) && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? raw : raw * 1000;

  return 0;
}

export interface CathedralSandbox {
  id: string;
  state: string;
  paused: boolean;
  asleep: boolean;
  template: string | undefined;
  hardware: string | undefined;
  hotel: string | undefined;
  labels: Labels;
  createdAt: number;
  errorCode: string | undefined;
}

export function parseSandbox(raw: JsonValue | undefined): CathedralSandbox {
  const id = field(raw, "id");
  const state = field(raw, "state");

  if (!isString(id) || !id || !isString(state) || !state)
    throw fail("unexpected sandbox object from the API");

  const paused = field(raw, "paused");
  const asleep = field(raw, "asleep");
  const template = field(raw, "template");
  const hardware = field(raw, "hardware");
  const hotel = field(raw, "hotel");
  const errorCode = field(raw, "error_code");

  return {
    id,
    state,
    paused: paused === true,
    asleep: asleep === true,
    template: isString(template) ? template : undefined,
    hardware: isString(hardware) ? hardware : undefined,
    hotel: isString(hotel) ? hotel : undefined,
    labels: labelsOf(field(raw, "labels")),
    createdAt: timestampMs(field(raw, "created_at")),
    errorCode: isString(errorCode) ? errorCode : undefined,
  };
}

export type SandboxAnswer = { kind: "sandbox"; sandbox: CathedralSandbox } | { kind: "unreadable" };

export function parseSandboxAnswer(raw: JsonValue | undefined): SandboxAnswer {
  try {
    return { kind: "sandbox", sandbox: parseSandbox(raw) };
  } catch {
    return { kind: "unreadable" };
  }
}

export interface SandboxListPage {
  sandboxes: CathedralSandbox[];
  hasMore: boolean;
}

/** `GET /v1/sandboxes`: `{ sandboxes: [...], has_more: boolean }`. */
export function parseSandboxList(raw: JsonValue | undefined): SandboxListPage {
  const items = field(raw, "sandboxes");

  if (!Array.isArray(items)) throw fail("unexpected sandbox list from the API");

  const hasMore = field(raw, "has_more");

  return {
    sandboxes: items.map(parseSandbox),
    hasMore: hasMore === true,
  };
}

/** One `POST /v1/sandboxes/{id}/exec` synchronous answer. */
export interface SyncExecAnswer {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  roomAlive: boolean;
}

export function parseSyncExec(raw: JsonValue | undefined): SyncExecAnswer {
  const exitCode = field(raw, "exit_code");
  const stdout = field(raw, "stdout");
  const stderr = field(raw, "stderr");
  const stdoutTruncated = field(raw, "stdout_truncated");
  const stderrTruncated = field(raw, "stderr_truncated");
  const timedOut = field(raw, "timed_out");
  const roomAlive = field(raw, "room_alive");

  if (
    !isNumber(exitCode) ||
    !Number.isSafeInteger(exitCode) ||
    !isString(stdout) ||
    !isString(stderr) ||
    (stdoutTruncated !== undefined && stdoutTruncated !== null && !isBoolean(stdoutTruncated)) ||
    (stderrTruncated !== undefined && stderrTruncated !== null && !isBoolean(stderrTruncated)) ||
    (timedOut !== undefined && timedOut !== null && !isBoolean(timedOut))
  )
    throw fail("unexpected exec answer from the API");

  return {
    exitCode,
    stdout,
    stderr,
    truncated: stdoutTruncated === true || stderrTruncated === true,
    timedOut: timedOut === true,
    roomAlive: roomAlive !== false,
  };
}

/** `POST /v1/sandboxes/{id}/execs` or `GET /v1/sandboxes/{id}/execs/{exec_id}`. */
export interface AsyncExecStatus {
  execId: string;
  state: string;
  pollAfterS: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

export function parseAsyncExec(raw: JsonValue | undefined): AsyncExecStatus {
  const execId = field(raw, "exec_id");
  const state = field(raw, "state");

  if (!isString(execId) || !execId || !isString(state) || !state)
    throw fail("unexpected background exec answer from the API");

  const pollAfter = field(raw, "poll_after_s");
  const exitCode = field(raw, "exit_code");
  const stdout = field(raw, "stdout");
  const stderr = field(raw, "stderr");
  const stdoutTruncated = field(raw, "stdout_truncated");
  const stderrTruncated = field(raw, "stderr_truncated");
  const timedOut = field(raw, "timed_out");

  return {
    execId,
    state,
    pollAfterS: isNumber(pollAfter) && Number.isFinite(pollAfter) && pollAfter > 0 ? pollAfter : 2,
    exitCode: isNumber(exitCode) && Number.isSafeInteger(exitCode) ? exitCode : null,
    stdout: isString(stdout) ? stdout : "",
    stderr: isString(stderr) ? stderr : "",
    truncated: stdoutTruncated === true || stderrTruncated === true,
    timedOut: timedOut === true,
  };
}

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function urlOf(raw: JsonValue | undefined): string {
  if (isString(raw))
    try {
      const parsed = new URL(raw);

      const secure =
        parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && loopbackHosts.has(parsed.hostname));

      if (secure && !parsed.username && !parsed.password) return raw;
    } catch {
      // Falls through to failure below.
    }

  throw fail("unexpected URL in the API answer");
}

export interface OpenedPort {
  port: number;
  url: string;
  token: string | undefined;
  expiresAt: number | undefined;
}

/** `POST /v1/sandboxes/{id}/ports`. */
export function parseOpenedPort(raw: JsonValue | undefined): OpenedPort {
  const port = field(raw, "port");

  if (!isNumber(port) || !Number.isSafeInteger(port))
    throw fail("unexpected opened port answer from the API");

  const url = urlOf(field(raw, "url_hint") ?? field(raw, "url"));
  const token = field(raw, "port_token");
  const expires = timestampMs(field(raw, "expires_at"));

  return {
    port,
    url,
    token: isString(token) && token.length > 0 ? token : undefined,
    expiresAt: expires > 0 ? expires : undefined,
  };
}

/** Usage metrics extracted from `GET /v1/sandboxes/{id}/usage`. */
export type CathedralUsageMetrics = Record<string, number>;

/** Extract numeric usage fields from `GET /v1/sandboxes/{id}/usage`. */
export function parseUsageMetrics(raw: JsonValue | undefined) {
  if (!isJsonObject(raw)) throw fail("unexpected usage answer from the API");

  const entries: [string, number][] = [];

  for (const [key, value] of Object.entries(raw)) {
    if (isNumber(value) && Number.isFinite(value)) {
      entries.push([key, value]);
    } else if (isString(value) && /^\d+(?:\.\d+)?$/.test(value)) {
      const parsed = Number(value);

      if (Number.isFinite(parsed)) entries.push([key, parsed]);
    }
  }

  return Object.fromEntries(entries);
}

/** Cathedral API key and broker key patterns redacted from every error. */
export const leakPatterns: readonly RegExp[] = [/\b(?:ctk|ct_live|cdk)_[A-Za-z0-9_-]{8,}\b/g];

/** The SDK's view of a Cathedral sandbox: internal SDK markers are stripped from labels. */
export function toInfo(sandbox: CathedralSandbox): SandboxInfo {
  const { [keyLabel]: key, [allocLabel]: _alloc, ...labels } = sandbox.labels;

  const state: SandboxInfo["state"] =
    sandbox.state === "running"
      ? sandbox.paused || sandbox.asleep
        ? "paused"
        : "running"
      : coming.has(sandbox.state)
        ? "running"
        : "stopped";

  return key === undefined
    ? { id: sandbox.id, labels, state, createdAt: sandbox.createdAt }
    : { id: sandbox.id, key, labels, state, createdAt: sandbox.createdAt };
}
