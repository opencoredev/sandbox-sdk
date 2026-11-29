// fix: 9988479c
// "fix(daytona): preserve sanitized native failure evidence": mapped Daytona errors dropped the native
// status, wire code, request id and operation, so callers had nothing to attribute a failure with.
import { expect, test } from "vitest";

import { daytonaError } from "../../src/providers/daytona/errors.js";
import * as fc from "./fc.js";

const hex = fc.nat(15).map((digit) => digit.toString(16));

function evidenceOf(cause: unknown): Map<string, string | number> {
  const fields = new Map<string, string | number>();

  if (!(cause instanceof Error)) return fields;
  const parsed: Record<string, string | number> = JSON.parse(cause.message);

  for (const [key, value] of Object.entries(parsed)) fields.set(key, value);

  return fields;
}

test("a mapped Daytona failure keeps its bounded status, code, request id and operation", async () => {
  const failure = fc.tuple3(
    fc.integer({ min: 400, max: 599 }),
    fc.option(fc.constantFrom("FILE_NOT_FOUND", "QUOTA_EXCEEDED")),
    fc.stringOf(hex, { minLength: 16, maxLength: 64 }),
  );

  const operation = fc.constantFrom(
    "create",
    "restore",
    "list",
    "connect",
    "destroy",
    "exec",
    "process",
    "preview",
    "snapshot",
  );

  await fc.assert(
    fc.property(fc.tuple(failure, operation), ([[statusCode, code, requestId], name]) => {
      const native = Object.assign(new Error(""), {
        statusCode,
        code,
        headers: { "x-request-id": requestId },
      });

      const evidence = evidenceOf(daytonaError(native, "sbx-1", false, name, "key").cause);

      expect(evidence.get("status")).toBe(statusCode);
      expect(evidence.get("providerCode")).toBe(code);
      expect(evidence.get("requestId")).toBe(requestId);
      expect(evidence.get("operation")).toBe(name);
    }),
    { numRuns: 200 },
  );
});
