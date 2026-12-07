import { describe, expect, test } from "vitest";
import { createSandbox, SandboxError } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";

describe("createSandbox preserves allocated sandboxId on post-create failures (#35)", () => {
  test.each([false, true])(
    "preserves allocated sandboxId when handle initialization fails (cleanupFails=%s)",
    async (cleanupFails) => {
      const backing = memory();
      let allocatedId: string | undefined;
      let cleanupAttempts = 0;

      const provider: Provider = {
        ...backing,
        capabilities: new Set([...backing.capabilities, "snapshot"]),
        snapshot: async () => ({ id: "fixture-snapshot" }),
        async create(input) {
          const { from: _from, ...rest } = input;
          const info = await backing.create(rest);
          allocatedId = info.id;

          return info;
        },
        files: { ...backing.files, writeCreatesParents: false },
        async exec() {
          throw new SandboxError("initialization failed", {
            code: "unavailable",
            hint: "repair initialization",
          });
        },
        async destroy(id) {
          cleanupAttempts += 1;

          if (cleanupFails) throw new SandboxError("cleanup failed", { code: "quota" });
          await backing.destroy(id);
        },
      };

      try {
        let failure: unknown;

        try {
          await createSandbox(provider, { from: "fixture-snapshot" });
        } catch (error) {
          failure = error;
        }

        expect(failure).toBeInstanceOf(SandboxError);

        if (!(failure instanceof SandboxError)) throw new Error("Expected SandboxError");

        expect(failure.code).toBe("unavailable");
        expect(failure.message).toBe("initialization failed");
        expect(failure.hint).toBe("repair initialization");
        expect(failure.provider).toBe("memory");
        expect(failure.sandboxId).toBe(allocatedId);
        expect(cleanupAttempts).toBe(1);
        expect((await backing.list({})).length).toBe(cleanupFails ? 1 : 0);
      } finally {
        if (allocatedId !== undefined) await backing.destroy(allocatedId);
      }
    },
  );

  test("preserves allocated sandboxId when aborted during post-create initialization and cleanup fails", async () => {
    const backing = memory();
    const controller = new AbortController();
    let allocatedId: string | undefined;

    const provider: Provider = {
      ...backing,
      async create(input) {
        const info = await backing.create(input);
        allocatedId = info.id;

        return info;
      },
      async destroy() {
        throw new SandboxError("cleanup failed", { code: "unavailable" });
      },
    };

    try {
      let failure: unknown;

      try {
        await createSandbox(provider, {
          key: "abort-after-create",
          locator: {
            get: async () => undefined,
            set: async () => {
              controller.abort();
            },
          },
          signal: controller.signal,
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(SandboxError);
      expect(failure).toMatchObject({
        code: "aborted",
        provider: "memory",
        sandboxId: allocatedId,
      });
    } finally {
      if (allocatedId !== undefined) await backing.destroy(allocatedId);
    }
  });
});
