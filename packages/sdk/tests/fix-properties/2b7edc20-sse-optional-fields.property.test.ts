// fix: 2b7edc20
// "fix(sdk): keep optional fields absent where they were before": parsed SSE events carried
// `id: undefined` and `retry: undefined` keys when the stream never set them.
import { expect, test } from "vitest";

import { sse } from "../../src/streams.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

const word = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 6 },
);

const frame = fc.tuple(
  fc.tuple(fc.option(word), fc.array(fc.string({ maxLength: 12 }), { minLength: 1, maxLength: 3 })),
  fc.tuple(fc.option(word), fc.option(fc.nat(60_000))),
);

interface ExpectedEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

function body(bytes: Uint8Array, cuts: number[]): ReadableStream<Uint8Array> {
  const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((a, b) => a - b);

  return new ReadableStream({
    start(controller) {
      let from = 0;

      for (const point of [...points, bytes.length]) {
        controller.enqueue(bytes.slice(from, point));
        from = point;
      }

      controller.close();
    },
  });
}

test("parsed events have exactly the fields the stream set, however the bytes are chunked", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(
        fc.array(frame, { minLength: 1, maxLength: 5 }),
        fc.array(fc.nat(400), { maxLength: 6 }),
      ),
      async ([frames, cuts]) => {
        let text = "";
        let lastId: string | undefined;
        const expected: ExpectedEvent[] = [];

        for (const [[name, data], [id, retry]] of frames) {
          if (name !== undefined) text += `event: ${name}\n`;

          for (const line of data) text += `data: ${line}\n`;

          if (id !== undefined) text += `id: ${id}\n`;

          if (retry !== undefined) text += `retry: ${retry}\n`;
          text += "\n";
          lastId = id ?? lastId;
          const event: ExpectedEvent = { event: name ?? "message", data: data.join("\n") };

          if (lastId !== undefined) event.id = lastId;

          if (retry !== undefined) event.retry = retry;
          expected.push(event);
        }

        const events = [];

        for await (const event of sse(body(new TextEncoder().encode(text), cuts), {
          provider: "fake",
        }))
          events.push(event);

        expect(events).toStrictEqual(expected);
      },
    ),
    { numRuns: 300 },
  );
});
