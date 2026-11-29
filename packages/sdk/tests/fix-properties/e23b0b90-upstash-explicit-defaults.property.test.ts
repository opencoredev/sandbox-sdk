// fix: e23b0b90
// "fix(sdk/upstash): preserve sandbox state after ambiguous exec responses": the buffered launcher put
// every non-interactive default into the command's env, even ones core had not supplied for that run.
import { expect, test } from "vitest";

import type { UpstashBox } from "../../src/providers/upstash/provider.js";
import { bufferedExecute } from "../../src/providers/upstash/buffered.js";
import { defaults } from "../../src/run.js";
import * as fc from "./fc.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function box(commands: string[]): UpstashBox {
  const fake: Pick<UpstashBox, "id" | "exec"> = {
    id: "box-1",
    exec: {
      command: async (command) => {
        commands.push(command);

        return { exitCode: 0, stdout: "R:0:0:0\n", stderr: "" };
      },
      session: () => Promise.reject(new Error("no sessions")),
    },
  };

  // SAFETY: bufferedExecute reads only id and exec.command when the launch reports no spill.
  return fake as UpstashBox;
}

test("the launch command carries exactly the defaults core supplied", async () => {
  const entries = Object.entries(defaults);

  const env = fc.tuple(
    fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
    fc.string({ maxLength: 8 }),
  );

  await fc.assert(
    fc.property(env, async ([chosen, value]) => {
      const supplied: Record<string, string> = {};

      for (const [index, [key]] of entries.entries()) if (chosen[index]) supplied[key] = value;
      const commands: string[] = [];

      const result = await bufferedExecute(box(commands), {
        command: "true",
        cwd: "/workspace",
        env: supplied,
        timeoutMs: 5_000,
        onChunk: () => {},
      });

      expect(result).toEqual({ exitCode: 0, timedOut: false });
      const [launch = ""] = commands;
      const prefix = launch.slice(0, launch.indexOf(" python3"));

      for (const [key, fixed] of entries)
        expect(prefix.includes(quote(`${key}=${fixed}`))).toBe(key in supplied);
    }),
    { numRuns: 150 },
  );
});
