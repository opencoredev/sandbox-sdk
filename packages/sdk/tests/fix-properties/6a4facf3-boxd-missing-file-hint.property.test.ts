// fix: 6a4facf3
// "fix(boxd): point a missing file at the path, not the configuration": a file_not_found failure told
// the caller to check boxd configuration, when the path was what was wrong.
import { expect, test } from "vitest";

import type { ErrorCode } from "../../src/errors.js";
import { failure } from "../../src/providers/boxd/errors.js";
import * as fc from "./fc.js";

test("a boxd failure's advice matches its code", async () => {
  const code = fc.constantFrom<ErrorCode>(
    "file_not_found",
    "provider",
    "not_found",
    "invalid_argument",
    "unavailable",
    "timeout",
    "quota",
  );

  await fc.assert(
    fc.property(
      fc.tuple3(
        fc.unicodeString({ maxLength: 30 }),
        code,
        fc.option(fc.string({ minLength: 1, maxLength: 8 })),
      ),
      ([message, kind, id]) => {
        const error = failure(message, kind, id);

        expect(error.code).toBe(kind);
        expect(error.message.startsWith(message)).toBe(true);
        expect(error.message.endsWith(". Check the path.")).toBe(kind === "file_not_found");
        expect(error.message.includes("Check boxd configuration")).toBe(kind !== "file_not_found");
      },
    ),
    { numRuns: 200 },
  );
});
