// fix: eccfe703
// "fix(sdk): preserve Unicode in bounded output": the head and tail of truncated output were cut
// through a multi-byte code point, so bounded output gained U+FFFD and miscounted the cut bytes.
import { expect, test } from "vitest";

import { BufferCap } from "../../src/run.js";
import * as fc from "./fc.js";

const pieces = fc.array(fc.unicodeString({ maxLength: 30 }), { minLength: 1, maxLength: 12 });

test("bounded output keeps whole code points and counts exactly the bytes it cut", async () => {
  await fc.assert(
    fc.property(fc.tuple(pieces, fc.integer({ min: 1, max: 80 })), ([texts, limit]) => {
      const cap = new BufferCap(limit);

      for (const text of texts) cap.add(text);
      const full = texts.join("");
      const out = cap.text();

      expect(out).not.toContain("\uFFFD");

      if (Buffer.byteLength(full) <= limit) {
        expect(out).toBe(full);

        return;
      }

      const match = /\n\[(\d+) bytes cut\]\n/.exec(out);

      expect(match).not.toBeNull();
      const head = out.slice(0, match?.index);
      const tail = out.slice((match?.index ?? 0) + (match?.[0].length ?? 0));

      expect(full.startsWith(head)).toBe(true);
      expect(full.endsWith(tail)).toBe(true);
      expect(Number(match?.[1]) + Buffer.byteLength(head) + Buffer.byteLength(tail)).toBe(
        Buffer.byteLength(full),
      );
    }),
    { numRuns: 400 },
  );
});
