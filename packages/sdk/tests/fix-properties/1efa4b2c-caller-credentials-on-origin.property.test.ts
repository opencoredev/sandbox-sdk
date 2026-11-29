// fix: 1efa4b2c
// "fix(http): keep caller credentials on-origin": credential headers a caller passed (authorization,
// cookie, *-token, *-key) were sent along to absolute URLs on other hosts, such as signed upload URLs.
import { expect, test } from "vitest";

import { createHttpClient } from "../../src/http.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyz";

const word = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 6 },
);

const credential = fc.oneof(
  fc.constantFrom("authorization", "proxy-authorization", "cookie", "x-api-key"),
  word.map((name) => `x-${name}-token`),
  word.map((name) => `x-${name}-key`),
);

const plain = fc.oneof(
  fc.constantFrom("accept", "idempotency-key", "x-amz-acl"),
  word.map((name) => `x-${name}`),
);

test("caller credential headers reach the plane's origin and nowhere else", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.tuple3(
        fc.array(credential, { minLength: 1, maxLength: 4 }),
        fc.array(plain, { maxLength: 3 }),
        fc.tuple(fc.boolean(), word),
      ),
      async ([secretNames, plainNames, [elsewhere, host]]) => {
        const plainOnly = plainNames.filter((name) => !secretNames.includes(name));
        const sent: Headers[] = [];

        const http = createHttpClient({
          provider: "fake",
          label: "Fake",
          defaultPlane: "api",
          planes: { api: { baseUrl: "https://api.fake.invalid/v1" } },
          async fetch(_input, init) {
            sent.push(new Headers(init.headers));

            return new Response("{}", { headers: { "content-type": "application/json" } });
          },
        });

        const headers: Record<string, string> = {};

        for (const name of secretNames) headers[name] = `secret-${name}-value`;

        for (const name of plainOnly) headers[name] = "plain";
        const path = elsewhere ? `https://${host}.uploads.invalid/put?sig=1` : "/things";

        await http.json({ method: "GET", path, headers });

        for (const name of secretNames) expect(sent[0]?.has(name)).toBe(!elsewhere);

        for (const name of plainOnly) expect(sent[0]?.get(name)).toBe("plain");
      },
    ),
    { numRuns: 200 },
  );
});
