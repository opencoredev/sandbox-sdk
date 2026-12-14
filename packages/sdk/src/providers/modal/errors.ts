import { SandboxError, describeNative, reason, redacting, type ErrorCode } from "../../errors.js";
import { decodeNative, type NativeError } from "../../shared/native-error.js";
import { isNumber } from "../../shared/narrow.js";

/**
 * Modal's own error classes, by `name`. The SDK sets each name as a string literal, so the mapping
 * survives a minifier that renames the classes.
 */
const byName: ReadonlyMap<string, ErrorCode> = new Map([
  ["NotFoundError", "not_found"],
  ["SandboxFilesystemNotFoundError", "file_not_found"],
  ["SandboxFilesystemNotADirectoryError", "invalid_argument"],
  ["SandboxFilesystemIsADirectoryError", "invalid_argument"],
  ["SandboxFilesystemDirectoryNotEmptyError", "invalid_argument"],
  ["SandboxFilesystemPathAlreadyExistsError", "invalid_argument"],
  ["SandboxFilesystemFileTooLargeError", "invalid_argument"],
  ["SandboxFilesystemPermissionError", "invalid_argument"],
  ["AlreadyExistsError", "invalid_argument"],
  ["ConflictError", "invalid_argument"],
  ["InvalidError", "invalid_argument"],
  ["ResourceExhaustedError", "quota"],
  ["InternalFailure", "unavailable"],
  ["TimeoutError", "timeout"],
  ["SandboxTimeoutError", "timeout"],
  ["AbortError", "aborted"],
  // floo-sandbox throws these names for the same failures (its API is Modal-shaped).
  ["AuthError", "auth"],
  ["ConnectionError", "unavailable"],
  ["RemoteError", "provider"],
  ["ImageBuildError", "provider"],
]);

/** gRPC status codes, as nice-grpc's `ClientError.code` carries them. */
const byGrpcStatus: ReadonlyMap<number, ErrorCode> = new Map([
  [1, "aborted"],
  [3, "invalid_argument"],
  [4, "timeout"],
  [5, "not_found"],
  [7, "auth"],
  [8, "quota"],
  [14, "unavailable"],
  [16, "auth"],
]);

function errorCode(native: NativeError): ErrorCode {
  // Modal answers a malformed or unknown sandbox ID with INVALID_ARGUMENT; no such sandbox can exist.
  if (/is not a valid sandbox ID/.test(native.message)) return "not_found";

  const named = byName.get(native.name);

  if (named) return named;

  const status = isNumber(native.code) ? byGrpcStatus.get(native.code) : undefined;

  if (status) return status;

  if (/token|credential|unauthenticated/i.test(native.message)) return "auth";

  return "provider";
}

/**
 * Error mapping for a Modal-shaped client: Modal itself, or floo-sandbox, whose
 * errors carry Modal's names. `name` is the provider name errors report, `label`
 * its display name, and `secretEnv` the environment variables whose values are
 * redacted from native messages.
 */
export function createModalErrors(
  name: string,
  label: string,
  secretEnv: readonly string[],
): {
  modalError(cause: unknown, sandboxId?: string): SandboxError;
  unsupported(message: string): never;
  invalid(message: string): never;
} {
  function modalError(cause: unknown, sandboxId?: string): SandboxError {
    if (cause instanceof SandboxError) return cause;

    const native = decodeNative(cause);
    const code = errorCode(native);

    // Native messages can echo request fields; describeNative keeps only scrubbed, bounded text.
    const kept = describeNative(cause, {
      code,
      status: isNumber(native.code) ? `gRPC ${native.code}` : undefined,
      redact: redacting(secretEnv.map((name) => process.env[name])),
    });

    return new SandboxError(
      `${label} request failed: ${reason(code, kept.detail)}. Check credentials, resource limits, and the sandbox state before retrying.`,
      {
        code,
        provider: name,
        sandboxId,
        retryable: code === "quota" || code === "unavailable",
        cause: kept.cause,
      },
    );
  }

  function unsupported(message: string): never {
    throw new SandboxError(
      `${message}. ${label} cannot enforce this request. Use the supported ${label} settings or another provider.`,
      { code: "unsupported", provider: name },
    );
  }

  function invalid(message: string): never {
    throw new SandboxError(message, { code: "invalid_argument", provider: name });
  }
  return { modalError, unsupported, invalid };
}

export const { modalError, unsupported, invalid } = createModalErrors("modal", "Modal", [
  "MODAL_TOKEN_ID",
  "MODAL_TOKEN_SECRET",
]);
