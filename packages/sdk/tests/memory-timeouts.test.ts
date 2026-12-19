import { expect, test } from "vitest";
import { createSandbox, listSandboxes } from "../src/index.js";
import { memory } from "../src/memory.js";

for (const field of ["timeoutMs", "idleTimeoutMs"] as const) {
  test(`memory keeps a sandbox alive when ${field} exceeds the runtime timer limit`, async () => {
    const provider = memory();
    const box = await createSandbox(provider, { [field]: 2_147_483_648 });

    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect((await listSandboxes(provider)).map((info) => info.id)).toEqual([box.id]);
    } finally {
      await box.destroy();
    }
  });
}
