// fix: 03f13c19
// "fix(vercel): ... map snapshot_not_found": Vercel answers a missing snapshot with 400 or 410 and the
// body code snapshot_not_found, which vercelError mapped by status to invalid_argument or provider.
import { expect, test } from "vitest";

import { vercelError } from "../../src/providers/vercel/errors.js";
import * as fc from "./fc.js";

test("a Vercel failure whose body code is snapshot_not_found is not_found, whatever its status", async () => {
  const failure = fc.tuple3(
    fc.constantFrom(400, 404, 409, 410, 422, 500, 503),
    fc.string({ maxLength: 40 }),
    fc.option(fc.string({ minLength: 1, maxLength: 12 })),
  );

  await fc.assert(
    fc.property(failure, ([status, message, sandboxId]) => {
      const cause = Object.assign(new Error(message), {
        response: new Response(null, { status }),
        json: { error: { code: "snapshot_not_found", message } },
      });

      const mapped = vercelError(cause, sandboxId);

      expect(mapped.code).toBe("not_found");
      expect(mapped.sandboxId).toBe(sandboxId);
    }),
    { numRuns: 200 },
  );
});
