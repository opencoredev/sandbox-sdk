/** Tuist's sandbox API answers, read defensively: every field the adapter relies on is checked. */
import { SandboxError, type ErrorCode } from "../../errors.js";
import type { FailedRequest, HttpFailure } from "../../http.js";
import type { SandboxInfo } from "../../provider.js";
import { isJsonObject, type JsonValue } from "../../shared/json.js";
import { isNumber, isString } from "../../shared/narrow.js";

export const provider = "tuist";

/** An error this adapter writes itself. The message never holds text from Tuist. */
export function fail(
  message: string,
  code: ErrorCode = "provider",
  options: { sandboxId?: string; retryable?: boolean; cause?: unknown } = {},
) {
  return new SandboxError(`Tuist: ${message}`, { code, provider, ...options });
}

/** Tuist's sandbox states (`Tuist.Sandboxes.Sandbox.states/0`). */
export type TuistState =
  | "creating"
  | "running"
  | "resuming"
  | "pausing"
  | "paused"
  | "archived"
  | "error";

/** The fields of Tuist's `Sandbox` schema the adapter reads. */
export interface TuistSandbox {
  id: string;
  state: string;
  platform: "linux" | "darwin";
  /** Set when an integration (an Amp Orb, a Claude session, an agent environment) owns the sandbox. */
  integration: boolean;
  insertedAt: number;
}

export interface TuistCommand {
  id: string;
  status: "running" | "exited" | "timed_out" | "cancelled" | "lost" | string;
  exitCode: number | null;
}

function unreadable(what: string, sandboxId?: string): never {
  throw fail(`the ${what} answer could not be read`, "provider", { sandboxId });
}

export function parseSandbox(raw: JsonValue | undefined): TuistSandbox {
  if (!isJsonObject(raw)) unreadable("sandbox");
  const { id, state, platform, inserted_at } = raw;

  if (!isString(id) || !isString(state) || !isString(inserted_at)) unreadable("sandbox");
  const insertedAt = Date.parse(inserted_at);

  if (Number.isNaN(insertedAt)) unreadable("sandbox", id);

  return {
    id,
    state,
    platform: platform === "darwin" ? "darwin" : "linux",
    integration: ["amp_orb_id", "agent_environment_id", "anthropic_session_id"].some(
      (field) => raw[field] !== null && raw[field] !== undefined,
    ),
    insertedAt,
  };
}

export function parseSandboxPage(raw: JsonValue | undefined) {
  if (!isJsonObject(raw) || !Array.isArray(raw.sandboxes)) unreadable("sandbox list");
  const meta = raw.pagination_metadata;

  return {
    sandboxes: raw.sandboxes.map(parseSandbox),
    next: isJsonObject(meta) && meta.has_next_page === true,
  };
}

export function parseCommand(raw: JsonValue | undefined, sandboxId: string): TuistCommand {
  if (!isJsonObject(raw)) unreadable("command", sandboxId);
  const { id, status, exit_code } = raw;

  if (!isString(id) || !isString(status)) unreadable("command", sandboxId);

  return { id, status, exitCode: isNumber(exit_code) ? exit_code : null };
}

export interface ExecAnswer {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export function parseExec(raw: JsonValue | undefined, sandboxId: string): ExecAnswer {
  if (!isJsonObject(raw)) unreadable("exec", sandboxId);
  const { exit_code, stdout, stderr } = raw;

  if (!isString(stdout) || !isString(stderr)) unreadable("exec", sandboxId);

  return { exitCode: isNumber(exit_code) ? exit_code : null, stdout, stderr };
}

/** The SDK's state for a Tuist state. `undefined` for one the SDK cannot use. */
export function stateOf(state: string): SandboxInfo["state"] | undefined {
  switch (state) {
    case "creating":
    case "running":
    case "resuming":
      return "running";
    case "pausing":
    case "paused":
    case "archived":
      return "paused";
    case "error":
      return "stopped";
    default:
      return undefined;
  }
}

// Tuist's stable error codes (`Tuist.Sandboxes.Query.error_codes/0`), grouped by what the SDK reports.
const quota = new Set([
  "account_limit",
  "member_limit",
  "allowance_exhausted",
  "rate_limited",
  "platform_not_enabled",
]);

/** Refusals Tuist answers before anything ran: no host had room, or the sandbox or node was busy. */
export const refusals: ReadonlySet<string> = new Set([
  "fleet_busy",
  "no_node",
  "account_busy",
  "sandbox_busy",
  "locked",
  "host_busy_ci",
  "host_busy_full",
  "host_busy_no_grant",
  "host_not_connected",
  "node_not_connected",
  "archived_image_no_room",
  "archived_image_downloading",
  "archive_unavailable",
]);

const invalid = new Set([
  "invalid_parameters",
  "invalid_request",
  "invalid_command",
  "invalid_cwd",
  "invalid_port",
  "no_lifetime",
]);

const unsupported = new Set(["ports_unsupported", "devices_unsupported"]);

/** The SDK's code for one of Tuist's error codes, or `undefined` to keep the status mapping. */
export function codeOf(code: string | undefined): ErrorCode | undefined {
  if (code === undefined) return undefined;

  if (code === "not_found") return "not_found";

  if (code === "forbidden") return "auth";

  if (quota.has(code)) return "quota";

  if (refusals.has(code)) return "unavailable";

  if (invalid.has(code)) return "invalid_argument";

  if (unsupported.has(code)) return "unsupported";

  return undefined;
}

/**
 * The HTTP client's error hook. A write answered with a 5xx that is not one of Tuist's refusals
 * (`node_timeout`, `node_disconnected`, `internal_error`) may have taken effect: `outcome_unknown`.
 */
export function mapError(failure: HttpFailure, request: FailedRequest): ErrorCode | undefined {
  if (failure.kind !== "status") return undefined;
  const code = failure.body.code;

  if (
    (request.method === "POST" || request.method === "PATCH") &&
    failure.status >= 500 &&
    (code === undefined || !refusals.has(code))
  )
    return "outcome_unknown";

  return codeOf(code);
}
