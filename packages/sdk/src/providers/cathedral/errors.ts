import { SandboxError, type ErrorCode } from "../../errors.js";
import type { ErrorBody, FailedRequest, HttpFailure } from "../../http.js";
import { isJsonObject } from "../../shared/json.js";
import { isString } from "../../shared/narrow.js";

export const provider = "cathedral";

/** An error this adapter writes itself. The message never holds text from Cathedral. */
export function fail(
  message: string,
  code: ErrorCode = "provider",
  options: { sandboxId?: string; retryable?: boolean; cause?: unknown } = {},
) {
  return new SandboxError(`Cathedral: ${message}`, { code, provider, ...options });
}

const auth = new Set([
  "invalid_api_key",
  "key_expired",
  "key_revoked",
  "insufficient_scope",
  "sandbox_outside_key_budget",
  "unauthorized",
]);

const quota = new Set([
  "insufficient_credits",
  "insufficient_balance",
  "key_budget_exceeded",
  "sealed_room_limit_reached",
  "snapshot_limit_reached",
  "login_rate_limited",
  "rate_limited",
  "sandbox_spend_limit_exceeded",
]);

const missing = new Set(["sandbox_not_found", "exec_not_found", "port_not_open", "not_found"]);

const missingFile = new Set(["file_not_found"]);

const invalid = new Set([
  "validation_failed",
  "unknown_sealed_template",
  "lifetime_too_long",
  "max_spend_below_lifetime_cost",
  "max_spend_usd_required",
  "idempotency_key_required",
  "invalid_label_filter",
  "exec_too_long_for_sync",
  "exec_start_rejected",
  "plaintext_requires_opt_out",
  "file_too_large",
  "upload_too_large",
  "part_too_large",
  "unsupported_on_sealed_pool",
  "idempotency_key_reused_with_different_request",
]);

/**
 * Answers Cathedral gives before anything took effect: sold-out pool, throttled creates,
 * overloaded control plane, or an exec provably not started. Any other 5xx on a write may
 * have taken effect.
 */
export const refusals: ReadonlySet<string> = new Set([
  "sealed_capacity_unavailable",
  "sealed_pool_throttled",
  "sealed_pool_unavailable",
  "exec_not_started",
  "api_overloaded",
  "snapshot_hotel_unavailable",
  "snapshot_runtime_busy",
  "image_build_capacity",
  "sandbox_create_receipt_pending",
  "sealed_port_urls_disabled",
]);

/** Codes Cathedral explicitly marks as ambiguous outcomes. */
export const unknownOutcomeCodes: ReadonlySet<string> = new Set([
  "exec_outcome_unknown",
  "booking_unconfirmed",
  "sealed_pool_unreachable",
]);

/** Extract Cathedral's machine error code from `detail.error`, `error`, or `code`. */
export function errorCodeOf(body: ErrorBody): string | undefined {
  if (isJsonObject(body.json)) {
    const detail = body.json.detail;

    if (isJsonObject(detail) && isString(detail.error) && detail.error.length > 0)
      return detail.error;

    if (isString(body.json.error) && body.json.error.length > 0) return body.json.error;
  }

  return body.code;
}

const writes = new Set(["POST", "PATCH", "PUT"]);

/** The SDK's code for one of Cathedral's error codes, or undefined to keep the status mapping. */
export function codeOf(code: string | undefined): ErrorCode | undefined {
  if (code === undefined) return undefined;

  if (auth.has(code)) return "auth";

  if (quota.has(code)) return "quota";

  if (missingFile.has(code)) return "file_not_found";

  if (missing.has(code)) return "not_found";

  if (refusals.has(code)) return "unavailable";

  if (unknownOutcomeCodes.has(code)) return "outcome_unknown";

  if (invalid.has(code)) return "invalid_argument";

  return undefined;
}

/**
 * The HTTP client's error hook. A write answered with a 5xx Cathedral does not document as a
 * pre-execution refusal may have taken effect, so it is `outcome_unknown`.
 */
export function mapError(failure: HttpFailure, request: FailedRequest): ErrorCode | undefined {
  if (failure.kind !== "status") return undefined;
  const code = errorCodeOf(failure.body);

  if (
    writes.has(request.method) &&
    failure.status >= 500 &&
    (code === undefined || !refusals.has(code))
  )
    return "outcome_unknown";

  if (failure.status === 402) return "quota";

  return codeOf(code);
}
