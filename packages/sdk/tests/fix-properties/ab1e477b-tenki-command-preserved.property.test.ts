// fix: ab1e477b
// "fix(tenki): preserve user commands with durable process paths": execute rewrote every
// "/tmp/.sandbox-sdk/" in the user's command to a durable path, so commands ran changed.
import type { Session } from "@tenkicloud/sandbox";
import { expect, test } from "vitest";

import { execute } from "../../src/providers/tenki/exec.js";
import * as fc from "./fc.js";

/** A Session whose run() records what each call sent on stdin, then fails the transport. */
function recordingSession(specs: string[]): Session {
  const fake: Pick<Session, "run"> = {
    run: (_argv, options) => {
      const sent = options?.stdin ? new Response(options.stdin).text() : Promise.resolve("");

      return Object.assign(
        sent.then((text) => {
          specs.push(text);

          throw new Error("transport closed");
        }),
        {
          pid: Promise.resolve(1),
          stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
          stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
          stdin: new WritableStream<Uint8Array>(),
          signal: async () => {},
          kill: async () => {},
        },
      );
    },
  };

  // SAFETY: without a data plane, execute() calls only run() and reads its result and streams.
  return fake as Session;
}

test("the guest receives the user's command exactly, reserved paths included", async () => {
  const piece = fc.oneof(
    fc.string({ maxLength: 8 }),
    fc.constantFrom(
      "/tmp/.sandbox-sdk/",
      "/tmp/.sandbox-sdk/procs/p1/log",
      " > /tmp/.sandbox-sdk/out",
    ),
  );

  await fc.assert(
    fc.property(fc.array(piece, { minLength: 1, maxLength: 5 }), async (pieces) => {
      const command = pieces.join("");
      const specs: string[] = [];

      await execute(recordingSession(specs), {
        command,
        cwd: "/workspace",
        env: {},
        timeoutMs: 1_000,
        onChunk: () => {},
      }).catch(() => undefined);

      // The supervisor spec is the JSON object sent on stdin; helper calls send other input.
      const spec: { command?: string } = JSON.parse(
        specs.find((text) => text.startsWith("{")) ?? "{}",
      );

      expect(spec.command).toBe(command);
    }),
    { numRuns: 120 },
  );
});
