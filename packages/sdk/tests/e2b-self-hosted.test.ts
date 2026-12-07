import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSandbox } from "../src/index.js";
import {
  e2b,
  resolveConfig,
  type E2BClientInit,
  type E2BSandboxInit,
} from "../src/providers/e2b/index.js";

const envKeys = ["E2B_API_KEY", "E2B_DOMAIN", "E2B_API_URL", "E2B_SANDBOX_URL", "E2B_DEBUG"];

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
}

function mockSelfHostedFetch(
  options: { domain?: string | null; trafficAccessToken?: string } = {},
) {
  const requests: RecordedRequest[] = [];

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    requests.push({ url, method, headers });

    const parsed = new URL(url);

    if (method === "POST" && parsed.pathname === "/v2/sandboxes") {
      return Response.json({
        sandboxID: "sbx-embed-1",
        envdVersion: "0.3.0",
        envdAccessToken: "envd-tok-1",
        trafficAccessToken: options.trafficAccessToken,
        domain: options.domain === undefined ? null : options.domain,
      });
    }

    if (method === "GET" && parsed.pathname === "/sandboxes/sbx-embed-1") {
      return Response.json({
        sandboxID: "sbx-embed-1",
        metadata: { "sandbox-sdk": "1" },
        state: "running",
        startedAt: new Date().toISOString(),
        allowInternetAccess: true,
        network: { allowPublicTraffic: options.trafficAccessToken === undefined },
      });
    }

    if (method === "DELETE" && parsed.pathname === "/sandboxes/sbx-embed-1") {
      return new Response(null, { status: 204 });
    }

    if (parsed.pathname === "/filesystem.Filesystem/Stat") {
      return Response.json({
        entry: { name: "workspace", type: "FILE_TYPE_DIRECTORY", path: "/workspace" },
      });
    }

    if (parsed.pathname === "/healthz") {
      if (
        headers.get("e2b-sandbox-id") === "sbx-embed-1" &&
        headers.get("e2b-sandbox-port") === "8080"
      )
        return new Response("ok", { status: 200 });

      return new Response("missing routing headers", { status: 400 });
    }

    return Response.json({}, { status: 200 });
  });

  return requests;
}

beforeEach(() => {
  for (const key of envKeys) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("E2B apiUrl and sandboxUrl options (#69)", () => {
  test("explicit apiUrl and sandboxUrl win over env vars and isolate multiple providers in one process", async () => {
    vi.stubEnv("E2B_API_URL", "http://env-api.invalid:3000");
    vi.stubEnv("E2B_SANDBOX_URL", "http://env-sandbox.invalid:3002");

    const requests = mockSelfHostedFetch();

    const embed = e2b({
      apiKey: "embed-key",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
    });

    const secondNode = e2b({
      apiKey: "node2-key",
      apiUrl: "https://node2.internal:4000",
      sandboxUrl: "https://node2.internal:4002",
    });

    const box1 = await createSandbox(embed);
    await box1.files.stat("/workspace");
    await box1.destroy();

    const box2 = await createSandbox(secondNode);
    await box2.files.stat("/workspace");
    await box2.destroy();

    expect(
      requests.some(
        (r) =>
          r.url === "http://127.0.0.1:3000/v2/sandboxes" &&
          r.headers.get("x-api-key") === "embed-key",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.url === "http://127.0.0.1:3002/filesystem.Filesystem/Stat" &&
          r.headers.get("x-access-token") === "envd-tok-1",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.url === "https://node2.internal:4000/v2/sandboxes" &&
          r.headers.get("x-api-key") === "node2-key",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.url === "https://node2.internal:4002/filesystem.Filesystem/Stat" &&
          r.headers.get("x-access-token") === "envd-tok-1",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) => r.url.includes("env-api.invalid") || r.url.includes("env-sandbox.invalid"),
      ),
    ).toBe(false);

    // Explicit non-loopback plain HTTP apiUrl is rejected by the transport's credential-origin check.
    await expect(
      createSandbox(e2b({ apiKey: "bad-key", apiUrl: "http://10.0.0.2:4000" })),
    ).rejects.toMatchObject({ code: "invalid_argument", provider: "e2b" });
  });

  test("resolveConfig returns apiUrl and optional sandboxUrl in option > env > domain order", () => {
    vi.stubEnv("E2B_API_URL", "http://env-api.invalid:3000");
    vi.stubEnv("E2B_SANDBOX_URL", "http://env-sandbox.invalid:3002");

    expect(resolveConfig({ apiKey: "k1" })).toEqual({
      apiKey: "k1",
      domain: "e2b.app",
      apiUrl: "http://env-api.invalid:3000",
      sandboxUrl: "http://env-sandbox.invalid:3002",
    });

    expect(
      resolveConfig({
        apiKey: "k1",
        apiUrl: "http://127.0.0.1:3000",
        sandboxUrl: "http://127.0.0.1:3002",
      }),
    ).toEqual({
      apiKey: "k1",
      domain: "e2b.app",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
    });
  });

  test("native.sdk() forwards explicit apiUrl when set on options", async () => {
    mockSelfHostedFetch();
    const seenClient: E2BClientInit[] = [];
    const seenSandbox: E2BSandboxInit[] = [];

    const provider = e2b({
      apiKey: "embed-key",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
    });

    await provider.api.sdk(async () => ({
      E2B: class {
        constructor(init: E2BClientInit) {
          seenClient.push(init);
        }
      },
    }));

    const box = await createSandbox(provider);

    try {
      await box.native.sdk(async () => ({
        Sandbox: class {
          constructor(init: E2BSandboxInit) {
            seenSandbox.push(init);
          }
        },
      }));
    } finally {
      await box.destroy();
    }

    expect(seenClient[0]?.apiUrl).toBe("http://127.0.0.1:3000");
    expect(seenClient[0]?.sandboxUrl).toBe("http://127.0.0.1:3002");
    expect(seenSandbox[0]?.apiUrl).toBe("http://127.0.0.1:3000");
    expect(seenSandbox[0]?.sandboxUrl).toBe("http://127.0.0.1:3002");
  });
});

describe("E2B previewUrl self-hosted routing (#70)", () => {
  test('previewUrl: "routing-headers" returns sandboxUrl with client-proxy routing headers and works with preview waitMs', async () => {
    mockSelfHostedFetch();

    const provider = e2b({
      apiKey: "embed-key",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
      previewUrl: "routing-headers",
    });

    const box = await createSandbox(provider);

    try {
      const preview = await box.preview(8080, { path: "/healthz", waitMs: 1_000 });
      expect(preview).toEqual({
        url: "http://127.0.0.1:3002/healthz",
        headers: {
          "e2b-sandbox-id": "sbx-embed-1",
          "e2b-sandbox-port": "8080",
        },
      });
    } finally {
      await box.destroy();
    }
  });

  test('previewUrl: "routing-headers" includes e2b-traffic-access-token when public: false', async () => {
    mockSelfHostedFetch({ trafficAccessToken: "traffic-secret" });

    const provider = e2b({
      apiKey: "embed-key",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
      public: false,
      previewUrl: "routing-headers",
    });

    const box = await createSandbox(provider);

    try {
      const preview = await box.preview(8080);
      expect(preview).toEqual({
        url: "http://127.0.0.1:3002",
        headers: {
          "e2b-sandbox-id": "sbx-embed-1",
          "e2b-sandbox-port": "8080",
          "e2b-traffic-access-token": "traffic-secret",
        },
      });
    } finally {
      await box.destroy();
    }
  });

  test('previewUrl: "routing-headers" rejects with invalid_argument when no sandboxUrl or shared-routing domain is configured', async () => {
    mockSelfHostedFetch({ domain: "custom.internal" });

    const provider = e2b({
      apiKey: "embed-key",
      domain: "custom.internal",
      previewUrl: "routing-headers",
    });

    const box = await createSandbox(provider);

    try {
      await expect(box.preview(8080)).rejects.toMatchObject({
        code: "invalid_argument",
        provider: "e2b",
      });
    } finally {
      await box.destroy();
    }
  });

  test("previewUrl custom hook builds custom URLs and merges traffic token when public: false", async () => {
    mockSelfHostedFetch({ trafficAccessToken: "traffic-secret" });

    const provider = e2b({
      apiKey: "embed-key",
      apiUrl: "http://127.0.0.1:3000",
      sandboxUrl: "http://127.0.0.1:3002",
      public: false,
      previewUrl: (sandboxId, port) => ({
        url: `http://proxy.internal/sbx/${sandboxId}/${port}`,
        headers: { "x-custom-proxy": "1" },
      }),
    });

    const box = await createSandbox(provider);

    try {
      const preview = await box.preview(3000);
      expect(preview).toEqual({
        url: "http://proxy.internal/sbx/sbx-embed-1/3000",
        headers: {
          "e2b-traffic-access-token": "traffic-secret",
          "x-custom-proxy": "1",
        },
      });
    } finally {
      await box.destroy();
    }
  });
});
