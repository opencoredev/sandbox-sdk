// fix: 2b642277
// "fix(sdk): normalize bundled CommonJS peers": a bundler that splits chunks gives import() of a
// CommonJS package a namespace whose only export is `default`, so named exports were undefined.
import { expect, test } from "vitest";

import { loadPeer } from "../../src/peer.js";
import * as fc from "./fc.js";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const exportName = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 10 },
);

let loads = 0;

test("every named export of a bundled CommonJS peer is reachable after loadPeer", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(fc.array(exportName, { minLength: 1, maxLength: 5 }), fc.boolean()),
      async ([names, splitChunks]) => {
        const exports = Object.fromEntries(names.map((name, index) => [name, `value-${index}`]));
        const namespace = splitChunks ? { default: exports } : { ...exports, default: exports };
        const loaded = await loadPeer(`fake-cjs-${++loads}`, "fake", async () => namespace);

        const reachable = new Map(Object.entries(loaded));

        for (const [name, value] of Object.entries(exports))
          expect(reachable.get(name)).toBe(value);
      },
    ),
    { numRuns: 150 },
  );
});
