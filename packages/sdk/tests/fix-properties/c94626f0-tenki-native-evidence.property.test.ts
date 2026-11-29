// fix: c94626f0
// "fix(tenki): preserve sanitized native error evidence": tenkiError dropped the native cause chain, so
// the status, RPC code and request id of a wrapped ConnectError never reached the mapped error.
import { expect, test } from "vitest";

import { tenkiError } from "../../src/providers/tenki/errors.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));
const upper = charFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
const word = charFrom("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-");

function evidenceOf(cause: unknown): Map<string, string | number> {
  const fields = new Map<string, string | number>();

  if (!(cause instanceof Error)) return fields;
  const parsed: Record<string, string | number> = JSON.parse(cause.message);

  for (const [key, value] of Object.entries(parsed)) fields.set(key, value);

  return fields;
}

test("bounded status, code and request id survive up to three wrapping causes", async () => {
  const rpcCode = fc.oneof<number | string>(
    fc.integer({ min: 0, max: 16 }).map((value): number | string => value),
    fc
      .tuple(upper, fc.stringOf(upper, { maxLength: 12 }))
      .map(([head, tail]): number | string => head + tail),
  );

  const native = fc.tuple3(
    fc.integer({ min: 100, max: 599 }),
    rpcCode,
    fc.stringOf(word, { minLength: 1, maxLength: 40 }),
  );

  const operation = fc.constantFrom<"exec" | "files" | "create" | "connect" | "snapshot">(
    "exec",
    "files",
    "create",
    "connect",
    "snapshot",
  );

  await fc.assert(
    fc.property(
      fc.tuple3(native, fc.nat(3), operation),
      ([[status, code, requestId], depth, name]) => {
        let error: Error = Object.assign(new Error("rpc failed"), { status, code, requestId });

        for (let level = 0; level < depth; level++) error = new Error("wrapped", { cause: error });

        const evidence = evidenceOf(tenkiError(error, "sbx-1", name).cause);

        expect(evidence.get("operation")).toBe(name);
        expect(evidence.get("status")).toBe(status);
        expect(evidence.get("providerCode")).toBe(code);
        expect(evidence.get("requestId")).toBe(requestId);
      },
    ),
    { numRuns: 200 },
  );
});
