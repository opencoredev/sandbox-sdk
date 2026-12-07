import { describe, expect, test } from "vitest";
import { createSandbox, SandboxError, validateCreateOptions } from "../src/index.js";
import type { Provider } from "../src/provider.js";

function noIoProvider(overrides: Partial<Provider> = {}) {
  let calls = 0;

  async function unexpected(): Promise<never> {
    calls += 1;
    throw new Error("Unexpected provider call");
  }

  const provider: Provider = {
    name: "no-io-fixture",
    keyMode: "best-effort",
    capabilities: new Set(),
    create: unexpected,
    find: unexpected,
    connect: unexpected,
    list: unexpected,
    destroy: unexpected,
    exec: unexpected,
    previewUrl: unexpected,
    native: unexpected,
    files: {
      read: unexpected,
      write: unexpected,
      list: unexpected,
      stat: unexpected,
      remove: unexpected,
      mkdir: unexpected,
    },
    ...overrides,
  };

  return { provider, calls: () => calls };
}

describe("validateCreateOptions (#36)", () => {
  test("accepts valid options and makes zero provider calls", () => {
    const { provider, calls } = noIoProvider();

    expect(validateCreateOptions(provider)).toBeUndefined();
    expect(validateCreateOptions(provider, { ports: [3100], timeoutMs: 60_000 })).toBeUndefined();
    expect(calls()).toBe(0);
  });

  test("rejects invalid options with the same SandboxError codes as createSandbox and zero provider calls", () => {
    const { provider, calls } = noIoProvider();

    const cases = [
      { options: { ports: [0] }, code: "invalid_argument" },
      { options: { ports: [70_000] }, code: "invalid_argument" },
      { options: { timeoutMs: 0 }, code: "invalid_argument" },
      { options: { idleTimeoutMs: -5 }, code: "invalid_argument" },
      { options: { env: { "BAD-NAME": "1" } }, code: "invalid_argument" },
      { options: { size: "small" as const }, code: "unsupported" },
      { options: { network: "none" as const }, code: "unsupported" },
      { options: { from: "snap-1" }, code: "unsupported" },
      { options: { key: "k", keyMode: "exact" as const }, code: "unsupported" },
    ];

    for (const entry of cases) {
      let failure: unknown;

      try {
        validateCreateOptions(provider, entry.options);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(SandboxError);
      expect(failure).toMatchObject({ code: entry.code, provider: "no-io-fixture" });
    }

    expect(calls()).toBe(0);
  });

  test("rejects mismatched adapter capabilities without calling the provider", () => {
    const { provider, calls } = noIoProvider({
      deleteTemplate: async () => false,
    });

    expect(() => validateCreateOptions(provider)).toThrow(SandboxError);

    try {
      validateCreateOptions(provider);
    } catch (error) {
      expect(error).toMatchObject({ code: "provider", provider: "no-io-fixture" });
    }

    expect(calls()).toBe(0);
  });

  test("positive control: valid options still reach provider.create() via createSandbox", async () => {
    let created = 0;

    const { provider } = noIoProvider({
      async create() {
        created += 1;
        throw new SandboxError("reached create", { code: "unavailable" });
      },
    });

    validateCreateOptions(provider, { ports: [3100] });
    expect(created).toBe(0);

    await expect(createSandbox(provider, { ports: [3100] })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(created).toBe(1);
  });
});
