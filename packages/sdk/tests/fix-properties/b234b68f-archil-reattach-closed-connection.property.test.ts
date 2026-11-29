// fix: b234b68f
// "fix(archil): reattach when Archil closes a process connection before the exit": a connection that
// closed before the exit event made execute report outcome_unknown for a command that had finished.
import { expect, test } from "vitest";

import {
  execute,
  type ArchilOutput,
  type ArchilProcess,
  type ArchilProcessResult,
} from "../../src/providers/archil/execute.js";
import * as fc from "./fc.js";

function connection(
  bytes: Uint8Array,
  from: number,
  to: number,
  onOutput: ((output: ArchilOutput) => void) | undefined,
  end: () => Promise<ArchilProcessResult>,
): ArchilProcess {
  if (to > from) onOutput?.({ stream: "stdout", offset: from, data: bytes.slice(from, to) });

  return {
    id: "proc-1",
    cursor: to,
    sendInput: async () => {},
    closeStdin: async () => {},
    resize: async () => {},
    kill: async () => {},
    disconnect: async () => {},
    wait: end,
  };
}

test("a command whose connection closes before its exit still returns all output and its exit", async () => {
  const run = fc.tuple3(
    fc.unicodeString({ maxLength: 40 }),
    fc.nat(1000),
    fc.integer({ min: 0, max: 3 }),
  );

  await fc.assert(
    fc.property(run, async ([text, cut, exitCode]) => {
      const bytes = new TextEncoder().encode(text);
      const split = bytes.length === 0 ? 0 : cut % (bytes.length + 1);
      let stdout = "";

      const runner = {
        run: async (_command: string, options: { onOutput?: (output: ArchilOutput) => void }) =>
          connection(bytes, 0, split, options.onOutput, async () => {
            throw new Error("process connection closed");
          }),
        attach: async (
          _id: string,
          options: { offset: number; onOutput?: (output: ArchilOutput) => void },
        ) =>
          connection(bytes, options.offset, bytes.length, options.onOutput, async () => ({
            status: exitCode === 0 ? "completed" : "failed",
            exitCode,
          })),
      };

      const result = await execute({
        runner,
        sandboxId: "sbx-1",
        input: {
          command: "cat big",
          cwd: "/workspace",
          env: {},
          timeoutMs: 5_000,
          onChunk: (chunk) => {
            if (chunk.stream === "stdout") stdout += chunk.text;
          },
        },
      });

      expect(result).toEqual({ exitCode, timedOut: false });
      expect(stdout).toBe(text);
    }),
    { numRuns: 120 },
  );
});
