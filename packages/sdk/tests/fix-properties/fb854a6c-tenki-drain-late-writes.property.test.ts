// fix: fb854a6c
// "fix(tenki): drain native writes after their deadline": a native writeFile that outlived its 30 s
// deadline was left running while the caller already heard a timeout, so a late write escaped drains.
import type { Session } from "@tenkicloud/sandbox";
import { afterEach, expect, test, vi } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { files } from "../../src/providers/tenki/files.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

afterEach(() => {
  vi.useRealTimers();
});

function slowSession(lateMs: number, events: string[]): Session {
  const fake: Pick<Session, "writeFile"> = {
    writeFile: () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          events.push("native settled");
          resolve();
        }, lateMs);
      }),
  };

  // SAFETY: a write to a /home/tenki path calls only writeFile on the session.
  return fake as Session;
}

test("a native write past its deadline settles before the caller hears outcome_unknown", async () => {
  vi.useFakeTimers();

  const run = fc.tuple3(
    fc.integer({ min: 1, max: 60_000 }),
    fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789"), { minLength: 1, maxLength: 16 }),
    fc.uint8Array({ maxLength: 32 }),
  );

  await fc.assert(
    fc.property(run, async ([lateBy, name, data]) => {
      const events: string[] = [];
      const box = slowSession(30_000 + lateBy, events);

      const provider = files(
        async () => box,
        (_id, action) => action(),
        () => undefined,
        () => {},
      );

      const outcome = provider.write("sbx-1", `/home/tenki/${name}`, data).then(
        () => "written",
        (error: Error) => {
          events.push("caller settled");

          return error instanceof SandboxError ? error.code : error.message;
        },
      );

      await vi.advanceTimersByTimeAsync(30_000 + lateBy + 1);

      expect(await outcome).toBe("outcome_unknown");
      expect(events).toEqual(["native settled", "caller settled"]);
    }),
    { numRuns: 60 },
  );
});
