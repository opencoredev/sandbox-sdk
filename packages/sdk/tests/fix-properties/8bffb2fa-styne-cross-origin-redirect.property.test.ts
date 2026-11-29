// fix: 8bffb2fa
// "fix(sdk,bench): harden redirects ... for Microsandbox, Styne": Styne followed a redirect off its own
// origin, so a create's or an upload's request was replayed to whatever host the redirect named.
import { expect, test } from "vitest";

import { createStyneProvider } from "../../src/providers/styne/provider.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

const origin = "https://styne.test";

test("a write or create that Styne redirects to another origin never reaches that origin", async () => {
  const host = fc
    .stringOf(charFrom("abcdefghijklmnopqrstuvwxyz"), { minLength: 1, maxLength: 12 })
    .map((name) => `https://${name}.elsewhere.test`);

  const run = fc.tuple3(
    fc.constantFrom(301, 302, 303, 307, 308),
    host,
    fc.tuple(fc.boolean(), fc.string({ minLength: 1, maxLength: 24 })),
  );

  await fc.assert(
    fc.property(run, async ([status, target, [upload, secret]]) => {
      const foreign: string[] = [];

      const provider = createStyneProvider({
        apiKey: "key",
        baseUrl: origin,
        fetch: async (url) => {
          if (!url.startsWith(origin)) {
            foreign.push(url);

            return Response.json({ id: "sbx-1" });
          }

          return new Response(null, { status, headers: { location: `${target}/landing` } });
        },
      });

      const work = upload
        ? provider.files.write("sbx-1", "/workspace/data", new TextEncoder().encode(secret))
        : provider.create({ labels: {}, env: { TOKEN: secret } });

      await work.then(
        () => undefined,
        () => undefined,
      );

      expect(foreign).toEqual([]);
    }),
    { numRuns: 80 },
  );
});
