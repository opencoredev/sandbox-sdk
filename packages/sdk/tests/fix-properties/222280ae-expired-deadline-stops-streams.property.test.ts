// fix: 222280ae
// "fix(sdk): stop streams on an already-expired shared deadline": a stream given a deadline that had
// already passed never fired its abort listener, so it read on with no bound.
import { expect, test } from "vitest";

import { createDeadline, createHttpClient } from "../../src/http.js";
import * as fc from "./fc.js";

function settlesWithin<T>(work: Promise<T>, ms: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("still pending"), ms);

    work.then(
      () => resolve("resolved"),
      () => resolve("rejected"),
    );
    work.finally(() => clearTimeout(timer)).catch(() => {});
  });
}

test("a stream on an expired shared deadline stops instead of reading on", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(
        fc.boolean(),
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 8 }), { maxLength: 3 }),
      ),
      async ([viaParent, chunks]) => {
        const http = createHttpClient({
          provider: "fake",
          label: "Fake",
          defaultPlane: "api",
          planes: { api: { baseUrl: "https://api.fake.invalid/v1" } },
          async fetch(_input, init) {
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                init.signal?.addEventListener(
                  "abort",
                  () => controller.error(init.signal?.reason),
                  { once: true },
                );
              },
            });

            return new Response(body);
          },
        });

        const parent = new AbortController();
        const deadline = viaParent ? createDeadline(60_000, parent.signal) : createDeadline(0);

        if (viaParent) parent.abort();
        else await new Promise((resolve) => setTimeout(resolve, 5));

        const read = (async () => {
          const response = await http.stream({ method: "GET", path: "/events", deadline });

          await response.arrayBuffer();
        })();

        expect(await settlesWithin(read, 1_000)).toBe("rejected");
      },
    ),
    { numRuns: 20 },
  );
});
