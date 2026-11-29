// fix: c3e10b0f
// "fix(daytona): reject reflected secrets in error evidence": unknown wire codes and request ids that
// reflected a secret the adapter knew (an env value, not the API key) were copied into the error cause.
import { expect, test } from "vitest";

import { daytonaError } from "../../src/providers/daytona/errors.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));
const hex = charFrom("0123456789abcdef");
const upper = charFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
const knownCodes = new Set(["FILE_NOT_FOUND", "QUOTA_EXCEEDED"]);

function evidenceOf(cause: unknown): Map<string, string | number> {
  const fields = new Map<string, string | number>();

  if (!(cause instanceof Error)) return fields;
  const parsed: Record<string, string | number> = JSON.parse(cause.message);

  for (const [key, value] of Object.entries(parsed)) fields.set(key, value);

  return fields;
}

test("evidence never carries an unknown wire code or a request id holding a known secret", async () => {
  const secret = fc.stringOf(hex, { minLength: 16, maxLength: 64 });

  const wireCode = fc
    .tuple(upper, fc.stringOf(fc.oneof(upper, fc.constant("_")), { maxLength: 20 }))
    .map(([head, tail]) => head + tail)
    .filter((value) => !knownCodes.has(value));

  const status = fc.constantFrom(400, 401, 403, 404, 409, 429, 500, 503);

  await fc.assert(
    fc.property(fc.tuple3(secret, wireCode, status), ([token, code, statusCode]) => {
      const native = Object.assign(new Error(""), {
        statusCode,
        code,
        source: "DAYTONA_API",
        headers: { "x-request-id": token, "x-daytona-request-id": token },
      });

      const mapped = daytonaError(native, "sbx-1", false, "exec", "not-the-secret", [token]);
      const evidence = evidenceOf(mapped.cause);

      expect(evidence.get("status")).toBe(statusCode);
      expect(evidence.get("providerCode")).toBeUndefined();
      expect(evidence.get("requestId")).toBeUndefined();
      expect(mapped.message).not.toContain(token);
    }),
    { numRuns: 200 },
  );
});
