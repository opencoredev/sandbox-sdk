// fix: 462978e6
// "fix(sdk): keep Upstash Box and Ephemeral Box discovery separate": connect took a box of the other
// product (durable vs ephemeral), so a handle could promise capabilities its box does not have.
import { afterEach, expect, test, vi } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { upstash } from "../../src/providers/upstash/index.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("connect refuses a box of the other Upstash product as unsupported", async () => {
  const run = fc.tuple3(
    fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789-"), { minLength: 4, maxLength: 24 }),
    fc.boolean(),
    fc.constantFrom("running", "paused", "creating"),
  );

  await fc.assert(
    fc.property(run, async ([id, ephemeralMode, status]) => {
      const listed = {
        id,
        status,
        labels: ["sandbox-sdk"],
        created_at: 1_700_000_000,
        ephemeral: !ephemeralMode,
      };

      vi.stubGlobal("fetch", async (url: string | URL | Request) =>
        new URL(String(url)).pathname.endsWith("/v2/box")
          ? Response.json([listed])
          : Response.json({ error: "not found" }, { status: 404 }),
      );

      const provider = ephemeralMode
        ? upstash({ apiKey: "key", ephemeral: true })
        : upstash({ apiKey: "key" });

      const outcome = await provider.connect(id).then(
        () => "connected",
        (error: Error) => (error instanceof SandboxError ? error.code : error.message),
      );

      expect(outcome).toBe("unsupported");
    }),
    { numRuns: 80 },
  );
});
