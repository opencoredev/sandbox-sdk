// Maritime tests that wait out the adapter's real retries of a failing end, about 10 s and 15 s. Each
// has a fake of its own, so they wait side by side.
import { describe, expect, test } from "vitest";
import { SandboxError } from "../src/errors.js";
import type { Fetch } from "../src/http.js";
import { maritime } from "../src/providers/maritime/index.js";
import { fakeServer } from "./http-fake.js";
import { maritimeFake } from "./maritime-fake.js";

const apiKey = "fake-key";

const isCommand = (url: string, init: RequestInit) =>
  init.method === "POST" && /\/dp\/[^/]+\/v1\/commands$/.test(new URL(url).pathname);

describe.concurrent("maritime create", () => {
  test("a failed setup ends the sandbox; an unconfirmed end is outcome_unknown naming it", async ({
    onTestFinished,
  }) => {
    const fake = await maritimeFake();
    onTestFinished(() => fake.close());

    const failing: Fetch = async (url, init) => {
      if (isCommand(url, init))
        return new Response(JSON.stringify({ code: "invalid_request" }), { status: 400 });

      return fetch(url, init);
    };

    await expect(
      maritime({ apiKey, baseUrl: fake.url, requestTimeoutMs: 10_000, fetch: failing }).create({
        labels: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect([...fake.sandboxes.values()].every((s) => s.state === "ended")).toBe(true);

    const stuck: Fetch = async (url, init) => {
      if (isCommand(url, init))
        return new Response(JSON.stringify({ code: "invalid_request" }), { status: 400 });

      if (init.method === "DELETE") throw new TypeError("fetch failed");

      return fetch(url, init);
    };

    const error = await maritime({
      apiKey,
      baseUrl: fake.url,
      requestTimeoutMs: 10_000,
      fetch: stuck,
    })
      .create({ labels: {} })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(SandboxError);
    expect(error).toMatchObject({ code: "outcome_unknown" });
    expect(error instanceof SandboxError && error.message).toMatch(/sbx-/);
  }, 30_000);
});

describe.concurrent("maritime live findings, 2026-11-23", () => {
  test("an end that keeps failing is confirmed only by an ended read", async ({
    onTestFinished,
  }) => {
    const server = await fakeServer();
    onTestFinished(() => server.close());

    server.on("GET /v1/sandboxes/{id}", {
      json: {
        id: "sbx-l",
        state: "ended",
        metadata: {},
        createdAt: "2026-11-23T20:46:00Z",
        dataPlaneUrl: `${server.url}/dp/sbx-l/v1`,
        secret: "mst_live_secret_0123456789",
      },
    });
    server.on("DELETE /v1/sandboxes/{id}", { status: 500, json: { code: "internal_error" } });

    const scripted = () => maritime({ apiKey, baseUrl: server.url, requestTimeoutMs: 5000 });

    await expect(scripted().destroy("sbx-l")).resolves.toBeUndefined();
    expect(server.calls("DELETE /v1/sandboxes/{id}")).toHaveLength(4);

    server.on("GET /v1/sandboxes/{id}", {
      json: { id: "sbx-l", state: "running", metadata: {}, createdAt: "2026-11-23T20:46:00Z" },
    });
    await expect(scripted().destroy("sbx-l")).rejects.toBeInstanceOf(SandboxError);
  }, 20_000);
});
