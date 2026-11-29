// fix: 7066c8c4
// "fix(sdk): map native errors by stable signals in bundles": the published build is minified, so
// Node printed an uncaught SandboxError under its mangled class name, without its code.
import { inspect } from "node:util";

import { expect, test } from "vitest";

import { SandboxError, type ErrorCode } from "../../src/errors.js";
import * as fc from "./fc.js";

const code = fc.constantFrom<ErrorCode>(
  "auth",
  "not_found",
  "quota",
  "unavailable",
  "timeout",
  "provider",
  "invalid_argument",
  "file_not_found",
);

test("Node prints a SandboxError by name and code, whatever its message", async () => {
  await fc.assert(
    fc.property(fc.tuple(code, fc.string({ minLength: 1, maxLength: 40 })), ([kind, message]) => {
      const error = new SandboxError(message, { code: kind, provider: "fake" });

      expect(SandboxError.name).toBe("SandboxError");
      expect(inspect(error).startsWith(`SandboxError [${kind}]: ${message}`)).toBe(true);
    }),
    { numRuns: 200 },
  );
});
