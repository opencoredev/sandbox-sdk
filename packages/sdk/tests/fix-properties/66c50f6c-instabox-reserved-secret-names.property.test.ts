// fix: 66c50f6c
// "fix(security): close reconnect and error-redaction gaps in Instabox and boxd": Instabox created a
// machine for a secret under a reserved env name (SSH_*, INSTABOX_*), which a reconnect could not read
// back, so the secret was neither passed to commands nor redacted after reconnecting.
import { afterEach, expect, test, vi } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { createInstaboxProvider } from "../../src/providers/instabox/provider.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a secret under a reserved name is refused before any machine is requested", async () => {
  const suffix = fc.stringOf(charFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"), {
    minLength: 1,
    maxLength: 10,
  });

  const reserved = fc
    .tuple(fc.constantFrom("SSH_", "INSTABOX_"), suffix)
    .map(([prefix, rest]) => prefix + rest);

  const plain = suffix.map((rest) => `APP_${rest}`);

  await fc.assert(
    fc.property(
      fc.tuple3(
        reserved,
        fc.array(plain, { maxLength: 3 }),
        fc.string({ minLength: 1, maxLength: 16 }),
      ),
      async ([name, others, value]) => {
        const requests: string[] = [];

        vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
          requests.push(`${init?.method ?? "GET"} ${String(url)}`);

          return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
        });

        const env: Record<string, string> = {};

        for (const key of [...others, name]) env[key] = value;

        const outcome = await createInstaboxProvider({ apiKey: "key" })
          .create({ labels: {}, env, secretNames: [...others, name] })
          .then(
            () => "created",
            (error: Error) => (error instanceof SandboxError ? error.code : error.message),
          );

        expect(outcome).toBe("invalid_argument");
        expect(requests).toEqual([]);
      },
    ),
    { numRuns: 100 },
  );
});
