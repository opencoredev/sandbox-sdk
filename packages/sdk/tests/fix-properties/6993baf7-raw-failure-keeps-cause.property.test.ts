// fix: 6993baf7
// "fix(sdk): keep a redacted cause on every provider error": a raw failure that reached the core,
// such as the TypeError a bundled peer throws, lost its text, so the error said nothing useful.
import { expect, test } from "vitest";

import { Redactor } from "../../src/errors.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyz";

const word = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 3, maxLength: 8 },
);

const token = fc.stringOf(
  fc.integer({ min: 0, max: 9 }).map((digit) => String(digit)),
  { minLength: 12, maxLength: 20 },
);

const leak = fc.constantFrom(
  (secret: string) => `Bearer ${secret}`,
  (secret: string) => `token=${secret}`,
  (secret: string) => `https://api.example.com/v1?key=${secret}`,
);

test("a raw failure keeps its scrubbed text as the cause, never its credentials", async () => {
  await fc.assert(
    fc.property(
      fc.tuple3(
        fc.array(word, { minLength: 1, maxLength: 4 }),
        token,
        fc.tuple(leak, fc.constantFrom(TypeError, Error, RangeError)),
      ),
      ([words, secret, [inText, Kind]]) => {
        const clue = words.join(" ");
        const raw = new Kind(`${clue} ${inText(secret)}`);
        const mapped = new Redactor().error(raw, "fake");

        expect(String(mapped.cause)).toContain(clue);
        expect(mapped.message).toContain(clue);
        expect(`${mapped.message} ${String(mapped.cause)} ${mapped.hint}`).not.toContain(secret);
      },
    ),
    { numRuns: 200 },
  );
});
