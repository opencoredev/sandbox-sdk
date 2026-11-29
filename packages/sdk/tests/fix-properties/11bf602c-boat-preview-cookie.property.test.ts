// fix: 11bf602c
// "fix(boat): return preview cookie authentication": a protected preview URL carried its _token in the
// query, which Boat only turns into a _port_auth cookie on a browser redirect, so server fetches failed.
import { afterEach, expect, test, vi } from "vitest";

import { boat } from "../../src/providers/boat/index.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a preview token moves from the URL into a _port_auth cookie", async () => {
  const preview = fc.tuple3(
    fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~-"), {
      minLength: 8,
      maxLength: 40,
    }),
    fc.integer({ min: 1024, max: 65535 }),
    fc.option(fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz"), { minLength: 1, maxLength: 8 })),
  );

  await fc.assert(
    fc.property(preview, async ([token, port, extra]) => {
      const query = new URLSearchParams({ _token: token });

      if (extra !== undefined) query.set("view", extra);
      const url = `https://p${port}-sbx-1.boat.test/path?${query}`;

      vi.stubGlobal("fetch", async () =>
        Response.json({
          url,
          isProtected: true,
          access: "private",
          sandbox: { id: "sbx-1", name: "sbx", status: "running" },
        }),
      );

      const result = await boat({
        apiKey: "key",
        baseUrl: "http://boat.invalid/api/v1",
      }).previewUrl?.("sbx-1", port);

      const returned = new URL(result?.url ?? "https://missing.test");

      expect(returned.searchParams.has("_token")).toBe(false);
      expect(returned.searchParams.get("view") ?? undefined).toBe(extra);
      expect(result?.headers).toEqual({ Cookie: `_port_auth=${token}` });
    }),
    { numRuns: 100 },
  );
});
