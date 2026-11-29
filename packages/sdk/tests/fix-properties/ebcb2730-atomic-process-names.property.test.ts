// fix: ebcb2730
// "fix(sdk): reserve a process name atomically before starting it": on a stream provider, two starts
// under one name could both pass the running check before either wrote its record, so both ran.
import { expect, test } from "vitest";

import { createSandbox, SandboxError } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import * as fc from "./fc.js";

test("concurrent starts under one name: exactly one runs, the rest are told it is running", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(fc.integer({ min: 2, max: 5 }), fc.constantFrom("web", "worker", "job-1")),
      async ([starts, name]) => {
        const box = await createSandbox(memory());

        try {
          const outcomes = await Promise.all(
            Array.from({ length: starts }, () =>
              box.start("sleep 30", { name }).then(
                () => "started",
                (error: Error) => (error instanceof SandboxError ? error.code : error.message),
              ),
            ),
          );

          expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
          expect(outcomes.filter((outcome) => outcome !== "started")).toEqual(
            Array.from({ length: starts - 1 }, () => "invalid_argument"),
          );
        } finally {
          await box.destroy();
        }
      },
    ),
    { numRuns: 15 },
  );
});
