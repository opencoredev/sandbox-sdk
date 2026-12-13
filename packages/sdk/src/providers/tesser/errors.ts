import { SandboxError, type ErrorCode } from "../../errors.js";
import type { FailedRequest, HttpFailure } from "../../http.js";

export const provider = "tesser";

/** An error this adapter writes itself. The message never holds text from tesser. */
export function fail(
  message: string,
  code: ErrorCode = "provider",
  options: { sandboxId?: string; retryable?: boolean; cause?: unknown } = {},
) {
  return new SandboxError(`tesser: ${message}`, { code, provider, ...options });
}

// tesser's error codes (docs/openapi.yaml in github.com/tesser-sh/tesser), grouped by what the SDK reports.
const auth = new Set(["unauthorized", "forbidden"]);
const quota = new Set(["credit_exhausted", "plan_limit", "box_limit"]);
const missing = new Set(["box_not_found", "org_not_found"]);
const invalid = new Set(["invalid_request"]);

/**
 * Answers tesser gives before anything took effect: the box is waking or moving, the request was cut
 * off before it ran, or no machine had room. Any other 5xx on a write may have taken effect.
 */
const refusals: ReadonlySet<string> = new Set([
  "box_asleep_waking",
  "box_moving",
  "request_interrupted",
  "overloaded",
  "fleet_full",
  "vcpu_quota",
]);

/** The SDK's code for one of tesser's error codes, or undefined to keep the status mapping. */
export function codeOf(code: string | undefined): ErrorCode | undefined {
  if (code === undefined) return undefined;

  if (auth.has(code)) return "auth";

  if (quota.has(code)) return "quota";

  if (missing.has(code)) return "not_found";

  if (refusals.has(code)) return "unavailable";

  if (invalid.has(code)) return "invalid_argument";

  if (code === "box_unbootable") return "provider";

  return undefined;
}

/**
 * The HTTP client's error hook. A create, fork or command answered with a 5xx tesser does not name as
 * a refusal may have taken effect, so it is `outcome_unknown`; a read-only command turns it back into
 * `unavailable`. Sleep, touch and rm can be sent again.
 */
export function mapError(failure: HttpFailure, request: FailedRequest): ErrorCode | undefined {
  if (failure.kind !== "status") return undefined;
  const code = failure.body.code;

  // Exec refuses own-AWS boxes (403) and boxes whose boxd predates it (400 "… too old …").
  if (
    request.operation.endsWith("/exec") &&
    (failure.status === 403 ||
      (failure.status === 400 && /too old/.test(failure.body.message ?? "")))
  )
    return "unsupported";

  if (
    request.method === "POST" &&
    /\/boxes$|\/fork$|\/exec$/.test(request.operation) &&
    failure.status >= 500 &&
    (code === undefined || !refusals.has(code))
  )
    return "outcome_unknown";

  return codeOf(code);
}
