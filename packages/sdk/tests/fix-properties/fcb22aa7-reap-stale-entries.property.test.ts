// fix: fcb22aa7
// "fix: tolerate stale discovery entries": a sandbox the provider still listed but had already
// deleted made reapSandboxes throw not_found and stop, leaving the rest unreaped.
import { expect, test } from "vitest";

import { createSandbox, reapSandboxes, SandboxError } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import * as fc from "./fc.js";

test("reaping counts every listed sandbox, including ones already deleted behind the list", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async (gone) => {
      const provider = memory();
      const { destroy } = provider;

      const boxes = await Promise.all(
        gone.map(() => createSandbox(provider, { labels: { suite: "reap" } })),
      );

      const vanished = new Set(boxes.filter((_box, index) => gone[index]).map((box) => box.id));

      provider.destroy = async (id) => {
        if (vanished.has(id)) {
          await destroy(id);

          throw new SandboxError("Sandbox not found", {
            code: "not_found",
            provider: "memory",
            sandboxId: id,
          });
        }

        return destroy(id);
      };

      expect(await reapSandboxes(provider, { labels: { suite: "reap" } })).toBe(gone.length);
    }),
    { numRuns: 60 },
  );
});
