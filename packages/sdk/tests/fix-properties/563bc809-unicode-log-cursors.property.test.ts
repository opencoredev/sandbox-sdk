// fix: 563bc809
// "fix(sdk): preserve Unicode across process log cursors": records split long lines on a surrogate
// pair, and cursor pages cut through a multi-byte code point, so paged logs grew U+FFFD.
import { expect, test } from "vitest";

import { decodePage, encodeChunk } from "../../src/logs.js";
import * as fc from "./fc.js";

type Stream = "stdout" | "stderr";

function readAll(chunks: { stream: Stream; text: string }[], budget: number): string {
  const bytes = Buffer.from(chunks.flatMap((chunk) => encodeChunk(chunk)).join(""));
  let text = "";

  for (let offset = 0; offset < bytes.length;) {
    const page = decodePage(bytes, offset, budget, 0);

    expect(page.offset).toBeGreaterThan(offset);

    for (const event of page.events) text += event.text;
    offset = page.offset;
  }

  return text;
}

const stream = fc.constantFrom<Stream>("stdout", "stderr");

test("paging short Unicode logs with any byte budget returns the text unchanged", async () => {
  const chunk = fc.tuple(
    stream,
    fc.stringOf(fc.oneof(fc.codePoint(), fc.constant("\n")), { maxLength: 40 }),
  );

  await fc.assert(
    fc.property(
      fc.tuple(fc.array(chunk, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 24 })),
      ([pairs, budget]) => {
        const chunks = pairs.map(([name, text]) => ({ stream: name, text }));

        expect(readAll(chunks, budget)).toBe(chunks.map((chunk) => chunk.text).join(""));
      },
    ),
    { numRuns: 300 },
  );
});

test("lines longer than one record keep their astral characters", async () => {
  const line = fc.tuple(
    fc.integer({ min: 8150, max: 8250 }),
    fc.unicodeString({ minLength: 1, maxLength: 8 }),
  );

  await fc.assert(
    fc.property(fc.tuple(stream, line), ([name, [length, unit]]) => {
      let text = "";

      while (text.length < length) text += unit;
      const chunks = [{ stream: name, text }];

      expect(readAll(chunks, 4096)).toBe(text);
    }),
    { numRuns: 60 },
  );
});
