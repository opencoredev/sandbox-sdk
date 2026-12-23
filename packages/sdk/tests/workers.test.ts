// Runs the SDK in the real Workers runtime against a local E2B. The guide's Workers come from the docs page,
// so what the page tells people to deploy is what runs here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeE2B, type FakeE2B } from "./e2b-fake.js";
import { startWorker, type WorkerOptions } from "./workerd.js";

const guide = readFileSync(
  join(import.meta.dirname, "../../../apps/docs/content/integrations/cloudflare-workers.mdx"),
  "utf8",
);

/** The code block with this title on the Workers page. */
function example(title: string): string {
  const code = guide.split(`title="${title}"\n`)[1]?.split("\n```")[0];

  if (code === undefined) throw new Error(`The Workers page has no ${title}`);

  return code;
}

/** Changes one piece of an example, and fails when the page no longer contains it. */
function changed(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) throw new Error(`Expected one "${from}" in the example`);

  return source.replace(from, to);
}

const app = readFileSync(join(import.meta.dirname, "workerd-app.ts"), "utf8");
const create = "POST /v2/sandboxes";

const dates: [string, Pick<WorkerOptions, "compatibilityDate" | "compatibilityFlags">][] = [
  [
    "2024-09-23 with nodejs_compat",
    { compatibilityDate: "2024-09-23", compatibilityFlags: ["nodejs_compat"] },
  ],
  ["2026-08-04 without flags", { compatibilityDate: "2026-08-04" }],
];

let fake: FakeE2B;

beforeEach(async () => {
  fake = await fakeE2B();
});

afterEach(() => fake.close());

const startApp = (
  options: Pick<WorkerOptions, "compatibilityDate" | "compatibilityFlags" | "stubs">,
) => startWorker({ source: app, env: { API_KEY: "mock" }, egress: fake.fetch(fetch), ...options });

describe.each(dates)("Workers at %s", (_label, options) => {
  test("runs an E2B sandbox from create to destroy", { timeout: 30_000 }, async () => {
    await using worker = await startApp(options);

    expect(await (await worker.fetch("/lifecycle")).json()).toEqual({
      stdout: "héllo\n",
      exitCode: 7,
      streamed: "one\ntwo\n",
      timedOut: true,
      logs: "up\n",
      page: "page",
      bytes: 7,
      listed: [true],
      afterDestroy: "not_found",
    });
    expect(fake.machines.size).toBe(0);
  });

  test("runs the memory provider", async () => {
    await using worker = await startApp(options);
    expect(await (await worker.fetch("/memory")).json()).toBe("hello/workspace\n");
  });
});

describe("local file transfer on Workers", () => {
  const onlyFiles = {
    uploadDirectory: "unsupported",
    downloadDirectory: "unsupported",
    uploadFile: "ok",
    downloadFile: "ok",
    uploadMissing: "file_not_found",
    read: "from the worker",
  };

  const nothing = {
    uploadDirectory: "unsupported",
    downloadDirectory: "unsupported",
    uploadFile: "unsupported",
    downloadFile: "unsupported",
    uploadMissing: "unsupported",
  };

  const older = (compatibilityDate: string, stubs: WorkerOptions["stubs"] = []) => ({
    compatibilityDate,
    compatibilityFlags: ["nodejs_compat"],
    stubs,
  });

  test.each([
    ["moves files but not directories", { compatibilityDate: "2026-08-04" }, onlyFiles],
    ["moves files without child_process", older("2025-09-15"), onlyFiles],
    [
      "moves files with Wrangler's child_process stub",
      older("2025-09-15", ["node:child_process"]),
      onlyFiles,
    ],
    ["is unsupported without a filesystem", older("2024-09-23"), nothing],
    [
      "is unsupported with Wrangler's filesystem stub",
      older("2024-09-23", ["node:fs", "node:os", "node:child_process"]),
      nothing,
    ],
  ])("%s", async (_label, options, expected) => {
    await using worker = await startApp(options);
    expect(await (await worker.fetch("/transfer")).json()).toEqual(expected);
  });
});

test("Instabox reaches its API from a Worker and refuses a redirect", async () => {
  const requests: string[] = [];

  await using worker = await startWorker({
    source: app,
    env: { API_KEY: "ibk_test" },
    compatibilityDate: "2026-08-04",
    egress: async (input) => {
      requests.push(String(input));

      return requests.length === 1
        ? Response.json({ machines: [] })
        : new Response(null, { status: 302, headers: { location: "https://example.invalid/" } });
    },
  });

  expect(await (await worker.fetch("/instabox")).json()).toBe("ok");
  expect(await (await worker.fetch("/instabox")).json()).toBe("unavailable");
  expect(requests.map((url) => new URL(url).host)).toEqual(["api.instabox.sh", "api.instabox.sh"]);
});

describe("the guide's Worker with one sandbox per request", () => {
  const source = example("src/index.ts");

  const start = (code: string) =>
    startWorker({
      source: code,
      env: { E2B_API_KEY: "mock" },
      compatibilityDate: "2026-08-04",
      egress: fake.fetch(fetch),
    });

  const creating = () => vi.waitFor(() => expect(fake.count(create)).toBe(1), { timeout: 5_000 });

  test("answers and destroys its sandbox", async () => {
    await using worker = await start(source);
    const response = await worker.fetch("/");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, output: expect.stringMatching(/^Linux /) });
    expect(fake.machines.size).toBe(0);
  });

  test("destroys the sandbox when the client leaves during a slow create", async () => {
    fake.createDelayMs = 1_000;
    await using worker = await start(source);
    await worker.disconnect("/", creating);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1), { timeout: 5_000 });
    await vi.waitFor(() => expect(fake.count("DELETE /sandboxes/{id}")).toBe(1), {
      timeout: 5_000,
    });
    expect(fake.machines.size).toBe(0);
  });

  test("would leave that sandbox running without waitUntil", async () => {
    fake.createDelayMs = 500;
    await using worker = await start(changed(source, "    ctx.waitUntil(work);\n", ""));
    await worker.disconnect("/", creating);
    await vi.waitFor(() => expect(fake.machines.size).toBe(1), { timeout: 5_000 });
    await new Promise((done) => setTimeout(done, 1_000));
    expect(fake.machines.size).toBe(1);
  });
});

describe("the guide's Worker with one sandbox per project", () => {
  // The page waits 10 seconds for the lock. The rest of the example runs unchanged.
  const source = changed(
    example("src/project.ts"),
    "waiting.abort(), 10_000",
    "waiting.abort(), 400",
  );

  const start = () =>
    startWorker({
      source,
      env: { E2B_API_KEY: "mock" },
      durableObjects: { PROJECTS: "ProjectSandbox" },
      compatibilityDate: "2026-08-04",
      egress: fake.fetch(fetch),
    });

  const request = { method: "POST", body: JSON.stringify({ command: "echo hi" }) };

  test("gives simultaneous requests for a project the same sandbox", async () => {
    await using worker = await start();

    const replies = await Promise.all(
      Array.from({ length: 4 }, async () =>
        (await worker.fetch("/projects/demo/run", request)).json(),
      ),
    );

    const [id] = fake.machines.keys();
    expect(fake.count(create)).toBe(1);
    expect(replies).toEqual(
      Array.from({ length: 4 }, () => ({
        kind: "result",
        sandboxId: id,
        ok: true,
        output: "hi\n",
      })),
    );
  });

  test("a waiter gives up without a second create, and a slow create still finishes", async () => {
    fake.createDelayMs = 1_500;
    await using worker = await start();
    const holder = worker.fetch("/projects/demo/run", request);
    await vi.waitFor(() => expect(fake.count(create)).toBe(1), { timeout: 5_000 });

    const waiter = await worker.fetch("/projects/demo/run", request);
    expect(waiter.status).toBe(503);
    expect(await waiter.json()).toMatchObject({ kind: "error", code: "aborted" });
    expect(fake.machines.size).toBe(0);

    // The holder outlived its own 400 ms timer, which only bounds the wait for the lock.
    expect(await (await holder).json()).toMatchObject({ kind: "result", ok: true });
    const [id] = fake.machines.keys();
    const later = await worker.fetch("/projects/demo/run", request);
    expect(await later.json()).toMatchObject({ kind: "result", sandboxId: id });
    expect(fake.count(create)).toBe(1);
  });

  test("a client that leaves during a slow create does not cause a second one", async () => {
    fake.createDelayMs = 1_000;
    await using worker = await start();

    await worker.disconnect(
      "/projects/demo/run",
      () => vi.waitFor(() => expect(fake.count(create)).toBe(1), { timeout: 5_000 }),
      request.body,
    );
    await vi.waitFor(() => expect(fake.machines.size).toBe(1), { timeout: 5_000 });
    const [id] = fake.machines.keys();
    const next = await worker.fetch("/projects/demo/run", request);
    expect(await next.json()).toMatchObject({ kind: "result", sandboxId: id });
    expect(fake.count(create)).toBe(1);
  });
});
