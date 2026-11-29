// fix: 6c5be9d9
// "fix(sdk): bound buffered Daytona downloads by requestTimeoutMs": download() opened the bulk-download
// stream with no overall deadline, so a body that stalled after its headers hung past requestTimeoutMs.
import { expect, test } from "vitest";

import { daytonaHttp } from "../../src/providers/daytona/api.js";
import * as fc from "./fc.js";

const boundary = "sdk-boundary";

// Like fetch, aborting the request's signal errors a body that is still being read.
function stalledDownload(chunks: Uint8Array[], signal: AbortSignal | null | undefined): Response {
  const head = new TextEncoder().encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(head);

      for (const chunk of chunks) controller.enqueue(chunk);

      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  });

  return new Response(body, {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
}

function settlesWithin<T>(work: Promise<T>, ms: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("still pending"), ms);

    void work.then(
      () => resolve("resolved"),
      () => resolve("rejected"),
    );
    void work.finally(() => clearTimeout(timer)).catch(() => {});
  });
}

test("a buffered download whose body stalls rejects within requestTimeoutMs", async () => {
  const sent = fc.array(fc.uint8Array({ minLength: 1, maxLength: 16 }), { maxLength: 4 });

  await fc.assert(
    fc.property(fc.tuple(fc.integer({ min: 20, max: 120 }), sent), async ([timeoutMs, chunks]) => {
      const api = daytonaHttp({
        baseUrl: () => "https://daytona.test/api",
        credentials: () => ({ apiKey: "key" }),
        requestTimeoutMs: timeoutMs,
        secrets: () => [],
        fetch: async (input, init) =>
          input.includes("/toolbox-proxy-url")
            ? Response.json({ url: "https://proxy.daytona.test/toolbox" })
            : stalledDownload(chunks, init.signal),
      });

      const outcome = await settlesWithin(
        api.toolbox("sbx-1").fs.download("/workspace/f"),
        timeoutMs + 400,
      );

      expect(outcome).toBe("rejected");
    }),
    { numRuns: 15 },
  );
});
