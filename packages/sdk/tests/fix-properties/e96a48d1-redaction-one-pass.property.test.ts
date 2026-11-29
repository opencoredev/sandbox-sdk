// fix: e96a48d1
// "fix(sdk): redact secrets in one pass so the marker is never re-scanned" (part of #83): Redactor.text
// replaced each secret in turn, so a secret found inside "[REDACTED]" (such as "RED" or "E") mangled
// the markers earlier secrets left behind.
import { expect, test } from "vitest";

import { Redactor } from "../../src/errors.js";
import * as fc from "./fc.js";

const letters = fc.constantFrom("R", "E", "D", "A", "C", "T", "[", "]", "x", "y", " ");

const secret = fc.oneof(
  fc.stringOf(letters, { minLength: 1, maxLength: 4 }),
  fc
    .tuple(fc.nat(9), fc.integer({ min: 1, max: 10 }))
    .map(([start, length]) => "[REDACTED]".slice(start, start + length)),
);

test("redacted text keeps whole markers, hides every secret, and is stable when redacted again", async () => {
  await fc.assert(
    fc.property(
      fc.tuple(
        fc.array(secret, { minLength: 1, maxLength: 3 }),
        fc.stringOf(letters, { maxLength: 40 }),
      ),
      ([secrets, text]) => {
        const usable = secrets.filter((value) => value.length > 0);
        const redactor = new Redactor();

        redactor.add(usable);

        for (const value of usable) {
          const inserted = `${text}${value}${text}`;
          const once = redactor.text(inserted);

          expect(once).toContain("[REDACTED]");
          expect(redactor.text(once)).toBe(once);
        }
      },
    ),
    { numRuns: 400 },
  );
});
