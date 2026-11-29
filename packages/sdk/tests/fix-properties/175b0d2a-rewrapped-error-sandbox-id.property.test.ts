// fix: 175b0d2a
// "fix(errors): keep an adapter's sandbox ID when the core rewraps its error": create paths pass
// no ID, so the core dropped the one the adapter named, such as a box it could not delete.
import { expect, test } from "vitest";

import { Redactor, SandboxError } from "../../src/errors.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const alnum = fc
  .integer({ min: 0, max: alphabet.length - 1 })
  .map((index) => alphabet.charAt(index));

const id = fc.stringOf(alnum, { minLength: 1, maxLength: 16 });

test("rewrapping keeps the caller's sandbox ID, or else the adapter's", async () => {
  await fc.assert(
    fc.property(fc.tuple(fc.option(id), fc.option(id)), ([outer, inner]) => {
      const adapterError = new SandboxError("Could not delete the sandbox", {
        code: "provider",
        sandboxId: inner,
      });

      expect(new Redactor().error(adapterError, "fake", outer).sandboxId).toBe(outer ?? inner);
    }),
    { numRuns: 200 },
  );
});
