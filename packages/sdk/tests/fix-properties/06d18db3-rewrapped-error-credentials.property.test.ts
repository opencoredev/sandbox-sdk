// fix: 06d18db3
// "fix(errors): scrub credentials from SandboxError message, hint and cause": an adapter's own
// SandboxError passed through the core with a bearer token or key=value secret still in its text.
import { expect, test } from "vitest";

import { Redactor, SandboxError } from "../../src/errors.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const alnum = fc
  .integer({ min: 0, max: alphabet.length - 1 })
  .map((index) => alphabet.charAt(index));

const words = fc.stringOf(fc.constantFrom("a", "b", "c", " ", "\n"), { maxLength: 20 });

const token = fc
  .stringOf(alnum, { minLength: 12, maxLength: 24 })
  .filter((value) => !"[REDACTED]".includes(value));

const leak = fc.constantFrom(
  (secret: string) => `Authorization: Bearer ${secret}`,
  (secret: string) => `api_key=${secret}`,
  (secret: string) => `password: ${secret}`,
);

test("a rewrapped adapter error never carries a credential in its message or hint", async () => {
  await fc.assert(
    fc.property(
      fc.tuple3(fc.tuple(words, words), token, fc.tuple(leak, leak)),
      ([[before, after], secret, [inMessage, inHint]]) => {
        const adapterError = new SandboxError(`${before}${inMessage(secret)}${after}`, {
          code: "provider",
          hint: `${before}${inHint(secret)}`,
        });

        const mapped = new Redactor().error(adapterError, "fake");

        expect(mapped.message).not.toContain(secret);
        expect(mapped.hint).not.toContain(secret);
      },
    ),
    { numRuns: 300 },
  );
});
