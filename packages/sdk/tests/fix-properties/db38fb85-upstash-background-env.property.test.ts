// fix: db38fb85
// "fix(upstash): keep background secrets out of process arguments": startProcess put every env value
// into the durable wrapper's command line, where the guest's process list and history could read it.
import { expect, test } from "vitest";

import type { UpstashBox } from "../../src/providers/upstash/provider.js";
import { startProcess } from "../../src/providers/upstash/exec.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

const name = fc
  .tuple(
    charFrom("ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
    fc.stringOf(charFrom("ABCDEFGHIJ_0123456789"), { maxLength: 8 }),
  )
  .map(([head, tail]) => head + tail);

const value = fc
  .tuple(
    fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz0123456789"), { minLength: 10, maxLength: 20 }),
    fc.string({ maxLength: 6 }),
  )
  .map(([word, extra]) => `secret-${word}${extra}`);

function box(commands: string[]): UpstashBox {
  const fake: Pick<UpstashBox, "id" | "pause"> & {
    exec: Pick<UpstashBox["exec"], "command">;
    files: Pick<UpstashBox["files"], "read" | "write" | "mkdir" | "remove">;
  } = {
    id: "box-1",
    exec: {
      command: async (command) => {
        commands.push(command);

        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    files: {
      read: async (path) => (path.endsWith("/pid") ? "4242" : "0"),
      write: async () => {},
      mkdir: async () => {},
      remove: async () => {},
    },
    pause: async () => {},
  };

  // SAFETY: startProcess uses only exec.command and these file calls on a launch that succeeds.
  return fake as UpstashBox;
}

test("no env value reaches a guest command line", async () => {
  await fc.assert(
    fc.property(fc.array(fc.tuple(name, value), { minLength: 1, maxLength: 4 }), async (pairs) => {
      const env = Object.fromEntries(pairs);
      const commands: string[] = [];

      const handle = await startProcess(
        box(commands),
        { command: "sleep 1", cwd: "/workspace", env, onChunk: () => {} },
        async () => {},
      );

      expect(handle.pid).toBe(4242);
      expect(await handle.wait()).toEqual({ exitCode: 0, signal: null });

      for (const secret of Object.values(env))
        for (const command of commands) expect(command).not.toContain(secret);
    }),
    { numRuns: 100 },
  );
});
