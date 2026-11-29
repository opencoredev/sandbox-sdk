// fix: 28ab56d7
// "fix(tenki): preserve BOM output": guest reads decoded stdout with a default TextDecoder, which
// silently drops a leading U+FEFF, so a file or output that starts with a BOM came back changed.
import type { Session } from "@tenkicloud/sandbox";
import { expect, test } from "vitest";

import { raw } from "../../src/providers/tenki/exec.js";
import * as fc from "./fc.js";

function session(stdout: Uint8Array): Session {
  const result = { exitCode: 0, stdout, stderr: new Uint8Array() };

  const fake: Pick<Session, "run"> = {
    run: () =>
      Object.assign(Promise.resolve(result), {
        pid: Promise.resolve(1),
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
        stdin: new WritableStream<Uint8Array>(),
        signal: async () => {},
        kill: async () => {},
      }),
  };

  // SAFETY: raw() calls only run() and reads exitCode, timedOut and stdout from its result.
  return fake as Session;
}

test("guest output decodes to exactly the text that was written, leading BOMs included", async () => {
  const text = fc.tuple(fc.nat(2), fc.unicodeString({ maxLength: 30 }));

  await fc.assert(
    fc.property(text, async ([boms, body]) => {
      const written = "\uFEFF".repeat(boms) + body;

      expect(await raw(session(new TextEncoder().encode(written)), ["cat", "/x"])).toBe(written);
    }),
    { numRuns: 200 },
  );
});
