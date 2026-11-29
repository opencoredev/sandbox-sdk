// fix: 1185278f
// "fix(sdk): bound the same-realm key cache and forget destroyed sandboxes": a keyed sandbox stayed in
// the realm's key cache after destroy, so the next create under that key first tried to reconnect to
// the dead sandbox.
import { expect, test } from "vitest";

import { createSandbox } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import * as fc from "./fc.js";

test("creating under a key never reconnects to a sandbox this realm destroyed", async () => {
  const step = fc.tuple(fc.constantFrom("a", "b", "c"), fc.boolean());

  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
      const provider = memory();
      const { connect } = provider;
      const destroyed = new Set<string>();
      const reconnected: string[] = [];
      const live = new Map<string, Awaited<ReturnType<typeof createSandbox>>>();

      provider.connect = async (id) => {
        if (destroyed.has(id)) reconnected.push(id);

        return connect(id);
      };

      for (const [name, destroy] of steps) {
        const key = `fix-props-${name}`;
        const box = live.get(key) ?? (await createSandbox(provider, { key }));

        live.set(key, box);

        if (destroy) {
          await box.destroy();
          destroyed.add(box.id);
          live.delete(key);
        }
      }

      for (const box of live.values()) await box.destroy();

      expect(reconnected).toEqual([]);
    }),
    { numRuns: 80 },
  );
});
