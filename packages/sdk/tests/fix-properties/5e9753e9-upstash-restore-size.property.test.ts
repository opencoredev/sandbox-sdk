// fix: 5e9753e9
// "fix(upstash): preserve snapshot source size on restore": a restore without an explicit size asked
// Upstash for its default (small) box, whatever size the snapshot's source box had.
import { afterEach, expect, test, vi } from "vitest";

import { upstash } from "../../src/providers/upstash/index.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a restore without a size asks for the size its snapshot was taken at", async () => {
  const run = fc.tuple3(
    fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789"), { minLength: 6, maxLength: 20 }),
    fc.constantFrom("small", "medium", "large"),
    fc.array(fc.stringOf(charFrom("abcdef0123456789"), { minLength: 6, maxLength: 12 }), {
      maxLength: 3,
    }),
  );

  await fc.assert(
    fc.property(run, async ([snapshotId, size, others]) => {
      const creates: string[] = [];

      const snapshots = [
        ...others.map((id) => ({ id: `other-${id}`, name: `sdk-v1-large-${id}` })),
        { id: snapshotId, name: `sdk-v1-${size}-${crypto.randomUUID()}`, box_id: "gone" },
      ];

      vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;

        if (path.endsWith("/v2/box/snapshots")) return Response.json({ snapshots });

        if (init?.method === "POST") creates.push(String(init.body ?? ""));

        return Response.json({ error: "stop here" }, { status: 400 });
      });

      await upstash({ apiKey: "key" })
        .create({ from: snapshotId, labels: {} })
        .catch(() => undefined);

      expect(creates.length).toBeGreaterThan(0);

      for (const body of creates) {
        const sent: { size?: string } = JSON.parse(body);

        expect(sent.size).toBe(size);
      }
    }),
    { numRuns: 60 },
  );
});
