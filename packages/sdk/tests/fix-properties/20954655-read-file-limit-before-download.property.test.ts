// fix: 20954655
// "fix(tools): check read_file's size limit before downloading the file": an agent's read_file of an
// oversized file downloaded all of it before refusing, so one call could move gigabytes.
import { expect, test } from "vitest";

import { createSandbox } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import { createSandboxTools } from "../../src/tools.js";
import * as fc from "./fc.js";

test("read_file never transfers more than maxReadBytes + 1 and refuses only files over the limit", async () => {
  const provider = memory();
  const { read, readRange } = provider.files;
  let transferred = 0;

  provider.files.read = async (id, path) => {
    const data = await read(id, path);

    transferred += data.length;

    return data;
  };

  if (readRange)
    provider.files.readRange = async (id, path, range) => {
      const data = await readRange(id, path, range);

      transferred += data.length;

      return data;
    };

  const box = await createSandbox(provider);

  try {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(fc.nat(4096), fc.integer({ min: 1, max: 2048 })),
        async ([size, maxReadBytes]) => {
          await box.files.write("big.txt", "x".repeat(size));
          transferred = 0;

          const tools = createSandboxTools(box, { limits: { read_file: { maxReadBytes } } });
          const readFile = tools.find((tool) => tool.name === "read_file");
          const outcome = await readFile?.execute({ path: "big.txt" });

          expect(transferred).toBeLessThanOrEqual(maxReadBytes + 1);
          expect(outcome?.text.startsWith("FAILED")).toBe(size > maxReadBytes);
        },
      ),
      { numRuns: 120 },
    );
  } finally {
    await box.destroy();
  }
});
