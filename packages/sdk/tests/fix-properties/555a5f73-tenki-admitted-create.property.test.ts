// fix: 555a5f73
// "fix(tenki): mark admitted create failures for verified cleanup": a create that failed after Tenki had
// admitted the session carried no admittedByThisCall mark, so cleanup could not tell it owned the session.
import { expect, test } from "vitest";

import { createError, type CreateStage } from "../../src/providers/tenki/errors.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

const hex = (length: number) =>
  fc.stringOf(charFrom("0123456789abcdef"), { minLength: length, maxLength: length });

const uuid = fc
  .tuple3(hex(8), fc.tuple(hex(4), hex(4)), fc.tuple(hex(4), hex(12)))
  .map(([a, [b, c], [d, e]]) => `${a}-${b}-${c}-${d}-${e}`);

function evidenceOf(cause: unknown): Map<string, string | number | boolean> {
  const fields = new Map<string, string | number | boolean>();

  if (!(cause instanceof Error)) return fields;
  const parsed: Record<string, string | number | boolean> = JSON.parse(cause.message);

  for (const [key, value] of Object.entries(parsed)) fields.set(key, value);

  return fields;
}

test("every create failure after admission is marked as this call's session", async () => {
  const context = fc.tuple3(
    uuid,
    fc.constantFrom("RUNNING", "STARTING", "FAILED", "TERMINATED"),
    fc.constantFrom<CreateStage>("waitReady", "validate", "prepare"),
  );

  const native = fc.tuple(
    fc.option(fc.integer({ min: 400, max: 599 })),
    fc.string({ maxLength: 20 }),
  );

  await fc.assert(
    fc.property(fc.tuple(context, native), ([[id, state, stage], [status, message]]) => {
      const cause = Object.assign(new Error(message), { status });
      const evidence = evidenceOf(createError(cause, { id, state, stage }, []).cause);

      expect(evidence.get("operation")).toBe("create");
      expect(evidence.get("admittedByThisCall")).toBe(true);
      expect(evidence.get("stage")).toBe(stage);
      expect(evidence.get("sandboxId")).toBe(id);
      expect(evidence.get("state")).toBe(state);
    }),
    { numRuns: 200 },
  );
});
