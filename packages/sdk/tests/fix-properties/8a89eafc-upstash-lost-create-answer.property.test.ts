// fix: 8a89eafc
// "fix(upstash): a lost or unreadable create answer is outcome_unknown": only a create timeout was
// outcome_unknown; a connection reset after the POST, or an unreadable 200 body, surfaced as an ordinary error.
import { afterEach, expect, test, vi } from "vitest";

import { SandboxError } from "../../src/errors.js";
import {
  createUpstashProvider,
  type UpstashBox,
  type UpstashEphemeralBox,
  type UpstashModule,
} from "../../src/providers/upstash/provider.js";
import * as fc from "./fc.js";

type Module = UpstashModule<UpstashBox, UpstashEphemeralBox>;

const unreachable = async () => {
  throw new Error("the create answer never named a box");
};

/** The members a create reaches before its answer names a box. */
interface CreateOnlyModule {
  Box: Pick<Module["Box"], "create" | "fromSnapshot" | "get" | "list">;
  EphemeralBox: Module["EphemeralBox"];
}

function module(): Module {
  const fake: CreateOnlyModule = {
    Box: { create: unreachable, fromSnapshot: unreachable, get: unreachable, list: unreachable },
    EphemeralBox: { create: unreachable, fromSnapshot: unreachable },
  };

  // SAFETY: a create whose answer is lost never constructs a Box or reaches any other member.
  return fake as Module;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

type Loss = { kind: "reset"; code: string } | { kind: "unreadable"; body: string };

test("a create whose answer may have been sent but was lost is outcome_unknown", async () => {
  const loss = fc.oneof<Loss>(
    fc
      .constantFrom("ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "ECONNABORTED")
      .map((code): Loss => ({ kind: "reset", code })),
    fc.tuple(fc.constantFrom("{", "[", '{"id":', "<html>"), fc.string({ maxLength: 12 })).map(
      ([open, rest]): Loss => ({
        kind: "unreadable",
        body: open + rest.replaceAll(/[\]}]/g, ""),
      }),
    ),
  );

  await fc.assert(
    fc.property(loss, async (lost) => {
      vi.stubGlobal("fetch", async () => {
        if (lost.kind === "unreadable")
          return new Response(lost.body, { headers: { "content-type": "application/json" } });

        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("socket"), { code: lost.code }),
        });
      });

      const provider = createUpstashProvider({ apiKey: "key" }, async () => module());

      const outcome = await provider.create({ labels: {} }).then(
        () => "created",
        (error: Error) => (error instanceof SandboxError ? error.code : error.message),
      );

      expect(outcome).toBe("outcome_unknown");
    }),
    { numRuns: 80 },
  );
});
