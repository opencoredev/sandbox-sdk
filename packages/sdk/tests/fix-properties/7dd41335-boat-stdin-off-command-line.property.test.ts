// fix: 7dd41335
// "fix(boat,sandboxer): keep stdin and file bytes out of commands": short stdin rode base64-encoded in
// the command text (printf ... | base64 -d), where Boat's command history and the process list keep it.
import { afterEach, expect, test, vi } from "vitest";

import { boat } from "../../src/providers/boat/index.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("no command Boat receives carries the stdin bytes, raw or base64", async () => {
  const stdin = fc
    .tuple(
      fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789"), {
        minLength: 12,
        maxLength: 24,
      }),
      fc.unicodeString({ maxLength: 12 }),
    )
    .map(([word, rest]) => `stdin-${word}${rest}`);

  await fc.assert(
    fc.property(stdin, async (text) => {
      const commands: string[] = [];

      vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
        const body = String(init?.body ?? "");

        if (String(url).includes("/commands")) commands.push(body);

        return Response.json({
          exitCode: 0,
          processId: 7,
          sandbox: { id: "sbx-1", name: "sbx", status: "running" },
        });
      });

      const provider = boat({
        apiKey: "key",
        baseUrl: "http://boat.invalid/api/v1",
        requestTimeoutMs: 2_000,
      });

      await provider
        .exec("sbx-1", {
          command: "cat",
          cwd: "/workspace",
          env: {},
          stdin: text,
          timeoutMs: 1_000,
          onChunk: () => {},
        })
        .catch(() => undefined);

      const encoded = Buffer.from(text).toString("base64");

      expect(commands.length).toBeGreaterThan(0);

      for (const command of commands) {
        expect(command).not.toContain(text);
        expect(command).not.toContain(encoded);
      }
    }),
    { numRuns: 60 },
  );
});
