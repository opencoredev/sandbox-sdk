import { afterEach, describe, expect, test, vi } from "vitest";
import { deleteTemplate } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { e2b } from "../src/providers/e2b/index.js";
import { createModalProvider } from "../src/providers/modal/provider.js";
import { modalMock } from "./modal-mock.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("deleteTemplate (#72)", () => {
  test("E2B deletes a template via DELETE /templates/{id} and returns false on 404", async () => {
    const seen: { method: string; url: string; apiKey: string | null }[] = [];

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seen.push({ method, url, apiKey: headers.get("x-api-key") });

      if (url.endsWith("/templates/tpl-exists")) return new Response(null, { status: 204 });

      return Response.json({ code: 404, message: "not found" }, { status: 404 });
    });

    const provider = e2b({ apiKey: "e2b-test-key" });

    expect(await deleteTemplate(provider, "tpl-exists")).toBe(true);
    expect(await deleteTemplate(provider, "tpl-missing")).toBe(false);
    await expect(deleteTemplate(provider, "")).rejects.toMatchObject({
      code: "invalid_argument",
      provider: "e2b",
    });

    expect(seen).toEqual([
      { method: "DELETE", url: "https://api.e2b.app/templates/tpl-exists", apiKey: "e2b-test-key" },
      {
        method: "DELETE",
        url: "https://api.e2b.app/templates/tpl-missing",
        apiKey: "e2b-test-key",
      },
    ]);
  });

  test("Modal deletes a built template image and returns false when already deleted", async () => {
    const mock = await modalMock();

    try {
      const provider = createModalProvider(mock.load);

      const built = await provider.buildTemplate?.(
        { name: "tpl-modal", image: "node:22-bookworm" },
        {},
      );

      expect(built?.id).toBeTruthy();

      if (!built) throw new Error("Expected built template");

      expect(await deleteTemplate(provider, built.id)).toBe(true);
      expect(await deleteTemplate(provider, built.id)).toBe(false);
    } finally {
      await mock.dispose();
    }
  });

  test("providers without templates capability fail closed with unsupported", async () => {
    const plain: Provider = memory();

    await expect(deleteTemplate(plain, "tpl-1")).rejects.toMatchObject({
      code: "unsupported",
      provider: "memory",
    });

    // Type check: calling deleteTemplate on memory() directly is a compile-time error.
    const checkType = async () => {
      // @ts-expect-error memory() lacks the "templates" capability
      await deleteTemplate(memory(), "tpl-1");
    };

    expect(checkType).toBeDefined();
  });

  test("a provider declaring templates without deleteTemplate fails closed with unsupported", async () => {
    const base = memory();

    const partial: Provider = {
      ...base,
      capabilities: new Set(["templates"]),
      buildTemplate: async (spec) => ({ id: "tpl-1", name: spec.name }),
    };

    await expect(deleteTemplate(partial, "tpl-1")).rejects.toMatchObject({
      code: "unsupported",
      provider: "memory",
    });
  });
});
