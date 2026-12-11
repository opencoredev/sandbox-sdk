import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { createSandbox } from "../src/index.js";
import { bead } from "../src/providers/bead/index.js";
import type { E2BClientInit, E2BSandboxInit } from "../src/providers/e2b/index.js";
import { isString } from "../src/shared/narrow.js";
import { fakeE2B } from "./e2b-fake.js";

// bead's adapter is the E2B adapter, so create, commands and files run against the E2B fake. bead's own
// routes (/snapshots) are answered here.
const fake = await fakeE2B();
const e2bFetch = fake.fetch(globalThis.fetch);

type Answer = () => Response;

let routes: Record<string, Answer | Answer[]> = {};

let seen: { route: string; headers: Headers; body: unknown }[] = [];

/** A bead answer body: its snapshot details or error. */
type BeadBody = Record<string, string | number | boolean>;

const json = (status: number, body?: BeadBody) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(isString(input) ? input : input instanceof URL ? input.href : input.url);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const route = `${method} ${url.pathname}`;
  const answer = routes[route];

  if (url.hostname !== "api.bead.run" || !answer) return e2bFetch(input, init);

  seen.push({
    route,
    headers: new Headers(init?.headers),
    body: isString(init?.body) ? JSON.parse(init.body) : undefined,
  });

  return Array.isArray(answer) ? (answer.shift() ?? (() => json(500)))() : answer();
});

beforeEach(() => {
  routes = {};
  seen = [];
});

afterAll(async () => {
  await fake.close();
  vi.unstubAllGlobals();
});

test("bead's own settings are used whatever E2B_* variables are set", async () => {
  for (const name of ["E2B_API_KEY", "E2B_DOMAIN", "E2B_API_URL", "E2B_SANDBOX_URL"])
    vi.stubEnv(name, "https://e2b-elsewhere.invalid");

  try {
    const box = await createSandbox(bead({ apiKey: "mock" }));

    try {
      expect(fake.calls.at(-1)?.host).toBe("api.bead.run");
      // envd too: a file round trip reaches the machine's own host, not E2B_SANDBOX_URL.
      await box.files.write("bead.txt", "bead");
      expect(await box.files.read("bead.txt")).toBe("bead");
    } finally {
      await box.destroy();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a size is sent as bead's cpuCount; without one bead picks its default", async () => {
  for (const [size, cpuCount] of [
    ["medium", 4],
    [{ cpu: 8, memoryMb: 16384 }, 8],
    [undefined, undefined],
  ] as const) {
    const box = await createSandbox(bead({ apiKey: "mock" }), size ? { size } : {});

    try {
      expect(fake.calls.at(-1)?.body.cpuCount).toBe(cpuCount);
    } finally {
      await box.destroy();
    }
  }

  const before = fake.calls.length;

  await expect(
    createSandbox(bead({ apiKey: "mock" }), { size: { cpu: 3, memoryMb: 4096 } }),
  ).rejects.toMatchObject({ code: "unsupported", provider: "bead" });
  expect(fake.calls.length).toBe(before);
});

test("a snapshot is polled until it can be restored", async () => {
  routes["POST /snapshots"] = () =>
    json(202, { snapshotId: "snap-1", status: "capturing", localUsable: false });
  routes["GET /snapshots/snap-1"] = [
    () => json(200, { snapshotId: "snap-1", status: "publishing", localUsable: false }),
    () => json(200, { snapshotId: "snap-1", status: "publishing", localUsable: true }),
  ];

  await expect(bead({ apiKey: "mock" }).snapshot("sbx-1")).resolves.toEqual({ id: "snap-1" });
  expect(seen.map((s) => s.route)).toEqual([
    "POST /snapshots",
    "GET /snapshots/snap-1",
    "GET /snapshots/snap-1",
  ]);
  expect(seen[0]?.body).toEqual({ sourceSandboxId: "sbx-1", waitUntil: "localUsable" });
  expect(seen[0]?.headers.get("idempotency-key")).toBeTruthy();
});

test("a capture that can't be confirmed is deleted before the error, or named when that fails", async () => {
  routes["POST /snapshots"] = () =>
    json(202, { snapshotId: "snap-1", status: "capturing", localUsable: false });
  routes["GET /snapshots/snap-1"] = () =>
    json(200, { snapshotId: "snap-1", status: "failed", localUsable: false });
  routes["DELETE /snapshots/snap-1"] = () => json(204);

  await expect(bead({ apiKey: "mock" }).snapshot("sbx-1")).rejects.toMatchObject({
    code: "provider",
    provider: "bead",
  });
  expect(seen.at(-1)?.route).toBe("DELETE /snapshots/snap-1");

  routes["DELETE /snapshots/snap-1"] = () => json(400, { code: "invalid", message: "refused" });

  await expect(bead({ apiKey: "mock" }).snapshot("sbx-1")).rejects.toMatchObject({
    code: "outcome_unknown",
    retryable: false,
    message: expect.stringContaining("snap-1"),
  });
});

test("deleteSnapshot is false for a snapshot already gone", async () => {
  routes["DELETE /snapshots/snap-2"] = () =>
    json(404, { code: "not_found", message: "snapshot snap-2 not found" });

  await expect(bead({ apiKey: "mock" }).deleteSnapshot("snap-2")).resolves.toBe(false);
});

test("a rejected key names bead and BEAD_API_KEY", async () => {
  routes["POST /v2/sandboxes"] = () => json(401, { code: 401, message: "unauthorized" });

  await expect(createSandbox(bead({ apiKey: "wrong" }))).rejects.toMatchObject({
    code: "auth",
    provider: "bead",
    hint: expect.stringContaining("BEAD_API_KEY"),
  });
});

test("the e2b package gets bead's settings with debug off, and is refused while E2B_SANDBOX_URL is set", async () => {
  const inits: (E2BSandboxInit | E2BClientInit)[] = [];

  class Sandbox {
    constructor(init: E2BSandboxInit) {
      inits.push(init);
    }
  }

  class E2B {
    constructor(init: E2BClientInit) {
      inits.push(init);
    }
  }

  const provider = bead({ apiKey: "mock" });
  const box = await createSandbox(provider);

  try {
    await box.native.sdk(async () => ({ Sandbox }));
    await provider.api.sdk(async () => ({ E2B }));
    expect(inits).toMatchObject([
      { apiUrl: "https://api.bead.run", domain: "bead.run", debug: false, sandboxId: box.id },
      { apiUrl: "https://api.bead.run", domain: "bead.run", debug: false },
    ]);
    expect(inits[0]).not.toHaveProperty("sandboxUrl");

    vi.stubEnv("E2B_SANDBOX_URL", "https://e2b-elsewhere.invalid");
    await expect(box.native.sdk(async () => ({ Sandbox }))).rejects.toMatchObject({
      code: "invalid_argument",
      provider: "bead",
    });
    await expect(provider.api.sdk(async () => ({ E2B }))).rejects.toMatchObject({
      code: "invalid_argument",
      provider: "bead",
    });
    expect(inits.length).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    await box.destroy();
  }
});
