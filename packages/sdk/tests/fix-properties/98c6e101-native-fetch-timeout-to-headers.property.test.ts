// fix: 98c6e101
// "fix(sdk): make native.fetch timeoutMs the time to headers": native.fetch applied timeoutMs to the
// whole exchange, so a caller reading a long body after fast headers had it cut off mid-stream.
import { expect, test } from "vitest";

import { createHttpClient } from "../../src/http.js";
import { createNativeApi } from "../../src/native.js";
import * as fc from "./fc.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("native.fetch bounds only the wait for headers, never the caller's body read", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 30, max: 60 }),
      ),
      async ([chunks, timeoutMs]) => {
        const http = createHttpClient({
          provider: "fake",
          label: "Fake",
          defaultPlane: "api",
          planes: { api: { baseUrl: "https://api.fake.invalid/v1" } },
          async fetch(_input, init) {
            const body = new ReadableStream<Uint8Array>({
              async start(controller) {
                init.signal?.addEventListener(
                  "abort",
                  () => controller.error(init.signal?.reason),
                  { once: true },
                );
                // The whole body arrives well after timeoutMs, in pieces.
                await delay(timeoutMs * 3);

                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            });

            return new Response(body);
          },
        });

        const native = createNativeApi({ http, placeholder: "sandboxId", sandboxId: "sb-1" });
        const response = await native.fetch("GET", "/logs", { timeoutMs });
        const received = new Uint8Array(await response.arrayBuffer());

        expect([...received]).toEqual(chunks.flatMap((chunk) => [...chunk]));
      },
    ),
    { numRuns: 8 },
  );
}, 30_000);
