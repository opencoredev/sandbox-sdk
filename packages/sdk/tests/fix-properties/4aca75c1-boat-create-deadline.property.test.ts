// fix: 4aca75c1
// "fix(boat): one deadline across create attempts, backoff and rename": each create attempt got a fresh
// request timeout and a fixed backoff, so requestTimeoutMs 10 still took ~760 ms over three 503s.
import { afterEach, expect, test, vi } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { boat } from "../../src/providers/boat/index.js";
import * as fc from "./fc.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a create that only sees unavailable answers gives up within requestTimeoutMs", async () => {
  const run = fc.tuple(fc.integer({ min: 20, max: 100 }), fc.constantFrom(500, 502, 503, 504));

  await fc.assert(
    fc.property(run, async ([requestTimeoutMs, status]) => {
      vi.stubGlobal("fetch", async () => Response.json({ error: "unavailable" }, { status }));

      const provider = boat({
        apiKey: "key",
        baseUrl: "http://boat.invalid/api/v1",
        requestTimeoutMs,
      });

      const started = performance.now();

      const outcome = await provider.create({ labels: {} }).then(
        () => "created",
        (error: Error) => (error instanceof SandboxError ? error.code : error.message),
      );

      expect(outcome).toBe("outcome_unknown");
      expect(performance.now() - started).toBeLessThan(requestTimeoutMs + 300);
    }),
    { numRuns: 15 },
  );
});
