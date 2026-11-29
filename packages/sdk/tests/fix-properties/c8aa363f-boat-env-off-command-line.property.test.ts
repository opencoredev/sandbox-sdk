// fix: c8aa363f
// "fix(boat): keep environment secrets out of command history": exec put every env value into the
// command text (exec env KEY=value ...), which Boat records in its command history.
import { afterEach, expect, test, vi } from "vitest";

import { boat } from "../../src/providers/boat/index.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("no command Boat receives carries an env value", async () => {
  const name = fc
    .tuple(
      charFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
      fc.stringOf(charFrom("ABCDEFGHIJ_0123456789"), { maxLength: 8 }),
    )
    .map(([head, tail]) => `X${head}${tail}`);

  const value = fc
    .tuple(
      fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789"), {
        minLength: 12,
        maxLength: 24,
      }),
      fc.string({ maxLength: 8 }),
    )
    .map(([word, rest]) => `secret-${word}${rest}`);

  await fc.assert(
    fc.property(fc.array(fc.tuple(name, value), { minLength: 1, maxLength: 3 }), async (pairs) => {
      const env = Object.fromEntries(pairs);
      const commands: string[] = [];

      vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("/commands")) commands.push(String(init?.body ?? ""));

        return Response.json({
          exitCode: 0,
          processId: 7,
          sandbox: { id: "sbx-1", name: "sbx", status: "running" },
        });
      });

      const provider = boat({ apiKey: "key", baseUrl: "http://boat.invalid/api/v1" });

      await provider
        .exec("sbx-1", {
          command: "env",
          cwd: "/workspace",
          env,
          timeoutMs: 1_000,
          onChunk: () => {},
        })
        .catch(() => undefined);

      expect(commands.length).toBeGreaterThan(0);

      for (const secret of Object.values(env))
        for (const command of commands) expect(command).not.toContain(secret);
    }),
    { numRuns: 60 },
  );
});
