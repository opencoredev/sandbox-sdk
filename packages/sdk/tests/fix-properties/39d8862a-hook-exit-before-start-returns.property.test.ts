// fix: 39d8862a
// "fix(sdk): native process hooks get the same exit check in start()": a command that exited while a
// native process hook launched it was reported as still running.
import { expect, test } from "vitest";

import { createSandbox } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import * as fc from "./fc.js";

test("a background command that exits at once is never reported as running", async () => {
  const box = await createSandbox(memory());

  try {
    await fc.assert(
      fc.asyncProperty(fc.tuple(fc.nat(5), fc.nat(1_000_000)), async ([exitCode, id]) => {
        const handle = await box.start(`exit ${exitCode}`, { name: `quick-${id}` });

        expect(handle.status).toBe(exitCode === 0 ? "exited" : "failed");
      }),
      { numRuns: 40 },
    );
  } finally {
    await box.destroy();
  }
});
