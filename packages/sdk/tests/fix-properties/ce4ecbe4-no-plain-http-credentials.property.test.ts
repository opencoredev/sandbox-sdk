// fix: ce4ecbe4
// "fix(sdk): address review findings on the direct HTTP client": a plane with credentials and a plain
// http:// base URL on a public host sent the credentials unencrypted.
import { expect, test } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { createHttpClient } from "../../src/http.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyz";

const word = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 8 },
);

const host = fc.oneof(
  fc
    .tuple(word, fc.constantFrom("com", "io", "dev", "net"))
    .map(([name, tld]) => ({ name: `${name}.${tld}`, local: false })),
  fc
    .tuple(word, fc.constantFrom("test", "invalid", "example", "localhost"))
    .map(([name, tld]) => ({ name: `${name}.${tld}`, local: true })),
  fc.constantFrom({ name: "localhost", local: true }, { name: "127.0.0.1", local: true }),
);

test("credentials are sent over plain HTTP only to loopback and reserved test hosts", async () => {
  await fc.assert(
    fc.asyncProperty(fc.tuple(host, fc.constantFrom("http", "https")), async ([target, scheme]) => {
      let sent = 0;

      const http = createHttpClient({
        provider: "fake",
        label: "Fake",
        defaultPlane: "api",
        planes: {
          api: {
            baseUrl: `${scheme}://${target.name}/v1`,
            auth: () => ({ authorization: "Bearer plane-key-123456" }),
          },
        },
        async fetch() {
          sent++;

          return new Response("{}", { headers: { "content-type": "application/json" } });
        },
      });

      const outcome = await http.json({ method: "GET", path: "/things" }).then(
        () => "sent",
        (error: Error) => (error instanceof SandboxError ? error.code : error.message),
      );

      const refused = scheme === "http" && !target.local;

      expect(outcome).toBe(refused ? "invalid_argument" : "sent");
      expect(sent).toBe(refused ? 0 : 1);
    }),
    { numRuns: 200 },
  );
});
