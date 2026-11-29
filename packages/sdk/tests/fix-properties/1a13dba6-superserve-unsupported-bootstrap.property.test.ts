// fix: 1a13dba6
// "fix(superserve): surface unsupported bootstrap errors from run": when the first run's bootstrap was
// refused (a template without Python), execute tried to cancel, and the caller got outcome_unknown.
import { expect, test } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { execute, type ExecutionGuest } from "../../src/providers/superserve/execute.js";
import * as fc from "./fc.js";

function refusingGuest(message: string, oneShot: boolean): ExecutionGuest {
  const refuse = async (): Promise<never> => {
    throw new SandboxError(message, { code: "unsupported", provider: "superserve" });
  };

  const guest: ExecutionGuest = { id: "sbx-1", exec: refuse, raw: refuse, read: refuse };

  if (oneShot) guest.run = refuse;

  return guest;
}

test("a refused bootstrap surfaces as unsupported with its own message", async () => {
  const run = fc.tuple3(
    fc.string({ minLength: 1, maxLength: 40 }),
    fc.boolean(),
    fc.tuple(fc.string({ minLength: 1, maxLength: 20 }), fc.option(fc.string({ maxLength: 10 }))),
  );

  await fc.assert(
    fc.property(run, async ([message, oneShot, [command, stdin]]) => {
      const outcome = await execute(refusingGuest(message, oneShot), {
        command,
        cwd: "/workspace",
        env: {},
        stdin,
        timeoutMs: 5_000,
        onChunk: () => {},
      }).then(
        () => ({ code: "resolved", message: "" }),
        (error: Error) => ({
          code: error instanceof SandboxError ? error.code : "thrown",
          message: error.message,
        }),
      );

      expect(outcome).toEqual({ code: "unsupported", message });
    }),
    { numRuns: 120 },
  );
});
