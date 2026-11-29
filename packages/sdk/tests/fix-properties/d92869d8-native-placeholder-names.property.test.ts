// fix: d92869d8
// "fix(native): fill several sandbox placeholder names": a provider whose docs name the sandbox two
// ways ({vmId} and {vmIdOrSlug}) got only one of them filled from box.native.
import { expect, test } from "vitest";

import { createHttpClient } from "../../src/http.js";
import { createNativeApi } from "../../src/native.js";
import * as fc from "./fc.js";

const names = ["vmId", "vmIdOrSlug"];

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-";

const segment = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 8 },
);

const piece = fc.oneof(segment, fc.constantFrom("{vmId}", "{vmIdOrSlug}"));

test("box.native fills every placeholder name the path uses that the caller left out", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple3(
        fc.array(piece, { minLength: 1, maxLength: 6 }),
        segment,
        fc.tuple(fc.option(segment), fc.option(segment)),
      ),
      async ([pieces, sandboxId, [givenVmId, givenSlug]]) => {
        const urls: string[] = [];

        const http = createHttpClient({
          provider: "fake",
          label: "Fake",
          defaultPlane: "api",
          planes: { api: { baseUrl: "https://fake.invalid/v1" } },
          async fetch(input) {
            urls.push(String(input));

            return new Response("{}", { headers: { "content-type": "application/json" } });
          },
        });

        const path = `/${pieces.join("/")}`;
        const params: Record<string, string> = {};

        if (givenVmId !== undefined && path.includes("{vmId}")) params.vmId = givenVmId;

        if (givenSlug !== undefined && path.includes("{vmIdOrSlug}")) params.vmIdOrSlug = givenSlug;

        const native = createNativeApi({ http, placeholder: names, sandboxId });

        await native.request("GET", path, { params });

        const expected = pieces.map((part) =>
          names.includes(part.slice(1, -1)) ? (params[part.slice(1, -1)] ?? sandboxId) : part,
        );

        expect(new URL(urls[0] ?? "https://none.invalid").pathname).toBe(
          `/v1/${expected.join("/")}`,
        );
      },
    ),
    { numRuns: 300 },
  );
});
