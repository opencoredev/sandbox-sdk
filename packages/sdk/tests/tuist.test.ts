// The Tuist adapter against a scripted fetch: create's request body and refusals, the commands flow
// (start, stdin, the ND-JSON log stream, cancel on timeout), and which sandboxes list and find see.
import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { tuist, type TuistOptions } from "../src/providers/tuist/index.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../src/shared/json.js";
import { isString } from "../src/shared/narrow.js";

interface Call {
  method: string;
  path: string;
  /** The JSON request body, or an empty object when there is none. */
  body: JsonObject;
}

type Route = (call: Call, url: URL) => Response | Promise<Response>;

const json = (value: JsonValue, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A body field the test reads as text. */
const text = (body: JsonObject | undefined, field: string) => String(body?.[field]);

const sandbox = (id: string, fields: JsonObject = {}) => ({
  id,
  state: "running",
  platform: "linux",
  template: "default",
  vcpus: 16,
  memory_mb: 4096,
  workspace_gb: 10,
  inserted_at: "2026-12-07T15:00:00Z",
  updated_at: "2026-12-07T15:00:00Z",
  amp_orb_id: null,
  agent_environment_id: null,
  anthropic_session_id: null,
  ...fields,
});

/** A provider whose requests go to `routes`, keyed `METHOD /path` under the account's sandboxes. */
function fake(routes: Record<string, Route>, options: TuistOptions = {}) {
  const calls: Call[] = [];
  const prefix = "/api/accounts/acme/sandboxes";

  const provider = tuist({
    token: "tuist_test-token",
    account: "acme",
    baseUrl: "https://tuist.test",
    requestTimeoutMs: 5_000,
    ...options,
    fetch: async (input, init) => {
      const url = new URL(input);
      const raw: JsonValue | undefined = isString(init.body) ? JSON.parse(init.body) : undefined;

      const path = url.pathname.startsWith(prefix)
        ? url.pathname.slice(prefix.length) || "/"
        : url.href;

      const call = {
        method: init.method ?? "GET",
        path,
        body: isJsonObject(raw) ? raw : {},
      };

      calls.push(call);

      const route =
        routes[`${call.method} ${path}`] ??
        Object.entries(routes).find(([key]) => {
          const [method, pattern] = key.split(" ");

          return method === call.method && new RegExp(`^${pattern}$`).test(path);
        })?.[1];

      if (!route) return json({ code: "not_found", message: "no route" }, 404);

      return route(call, url);
    },
  });

  return { provider, calls };
}

/** Routes for one running sandbox whose exec answers `stdout` for any command. */
const setupRoutes = (id = "sbx-1") => ({
  "POST /": () => json(sandbox(id), 201),
  "GET /": () => json({ sandboxes: [], pagination_metadata: { has_next_page: false } }),
  [`POST /${id}/exec`]: () => json({ exit_code: 0, stdout: "", stderr: "" }),
  [`DELETE /${id}`]: () => new Response(null, { status: 204 }),
});

const ndjson = (lines: JsonValue[]) =>
  new Response(lines.map((line) => JSON.stringify(line) + "\n").join(""), {
    headers: { "content-type": "application/x-ndjson" },
  });

describe("create", () => {
  test("sends Tuist's shape, platform and lifetime, then writes the marker", async () => {
    const { provider, calls } = fake(setupRoutes(), { platform: "darwin", xcodeVersion: "26.1.1" });

    await createSandbox(provider, {
      key: "k",
      labels: { team: "ios" },
      size: "large",
      timeoutMs: 600_000,
      env: { FOO: "it's" },
    });

    // A keyed create looks the key up first.
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /",
      "POST /",
      "POST /sbx-1/exec",
    ]);
    expect(calls[1]).toMatchObject({
      body: {
        platform: "darwin",
        vcpus: 8,
        memory_mb: 24576,
        lifetime_seconds: 600,
        xcode_version: "26.1.1",
      },
    });
    const setup = text(calls[2]?.body, "command");

    expect(setup).toContain("/etc/synthetic.conf");

    // The marker and the environment travel base64-encoded, so quotes in values cannot break the script.
    const encoded = [...setup.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) =>
      Buffer.from(m[1]!, "base64").toString(),
    );

    expect(encoded).toContainEqual(expect.stringContaining(`"key":"k"`));
    expect(encoded).toContainEqual(`[ -n "\${FOO+x}" ] || export FOO='it'\\''s'`);
  });

  test("refuses what Tuist cannot honour before any request", async () => {
    const { provider, calls } = fake(setupRoutes());

    for (const options of [
      { idleTimeoutMs: 60_000 },
      { network: "none" as const },
      { size: { cpu: 3, memoryMb: 4096 } },
      { timeoutMs: 60_000 },
    ])
      await expect(createSandbox(provider, options)).rejects.toMatchObject({ code: "unsupported" });

    expect(calls).toEqual([]);
  });

  test("a missing token fails auth without a request", async () => {
    const { provider, calls } = fake(setupRoutes(), { token: " " });
    const saved = process.env.TUIST_TOKEN;

    delete process.env.TUIST_TOKEN;

    try {
      await expect(createSandbox(provider)).rejects.toMatchObject({ code: "auth" });
    } finally {
      if (saved !== undefined) process.env.TUIST_TOKEN = saved;
    }

    expect(calls).toEqual([]);
  });

  test("fleet_busy with no capacity wait left is unavailable, and nothing is deleted", async () => {
    const { provider, calls } = fake(
      {
        "POST /": () => json({ code: "fleet_busy", message: "busy" }, 503),
      },
      { capacityWaitMs: 0 },
    );

    await expect(createSandbox(provider)).rejects.toMatchObject({ code: "unavailable" });
    expect(calls.map((call) => call.method)).toEqual(["POST"]);
  });

  test("a failed setup deletes the sandbox", async () => {
    const { provider, calls } = fake({
      ...setupRoutes(),
      "POST /sbx-1/exec": () => json({ exit_code: 1, stdout: "", stderr: "no curl" }),
    });

    await expect(createSandbox(provider)).rejects.toMatchObject({ code: "provider" });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/sbx-1" });
  });
});

describe("commands", () => {
  test("start with a client id, env and stdin; output and the exit code come from the log stream", async () => {
    let logs = 0;

    const { provider, calls } = fake({
      ...setupRoutes(),
      "POST /sbx-1/commands": (call) =>
        json({ id: text(call.body, "id"), status: "running", stdin: true }, 202),
      "POST /sbx-1/commands/[^/]+/stdin": () => json({ id: "c", status: "running" }),
      "GET /sbx-1/commands/[^/]+/logs": (_call, url) => {
        logs++;

        // The first stream drops after one line; the second resumes from the offsets it reached.
        if (logs === 1) return ndjson([{ type: "stdout", data: "hel", offset: 3 }]);

        expect(url.searchParams.get("stdout_offset")).toBe("3");

        return ndjson([
          { type: "stdout", data: "lo\n", offset: 6 },
          { type: "stderr", data: "warn\n", offset: 5 },
          { type: "exit", status: "exited", exit_code: 3 },
        ]);
      },
    });

    const box = await createSandbox(provider);
    const result = await box.run("cat; exit 3", { stdin: "hello\n", env: { A: "1" } });

    expect(result).toMatchObject({
      exitCode: 3,
      stdout: "hello\n",
      stderr: "warn\n",
      timedOut: false,
    });
    const start = calls.find((call) => call.path === "/sbx-1/commands")?.body;

    expect(start).toMatchObject({
      stdin: true,
      cwd: "/workspace",
      env: expect.objectContaining({ A: "1" }),
    });
    expect(text(start, "id")).toMatch(/^[0-9a-f-]{36}$/);

    const stdin = calls.find((call) => call.path.endsWith("/stdin"))?.body;

    expect(stdin).toEqual({
      data: Buffer.from("hello\n").toString("base64"),
      close: true,
      offset: 0,
    });
  });

  test("a timeout cancels the command's process group and settles only once Tuist reports it ended", async () => {
    const { provider, calls } = fake({
      ...setupRoutes(),
      "POST /sbx-1/commands": (call) =>
        json({ id: text(call.body, "id"), status: "running", stdin: false }, 202),
      // A stream that never ends until the reader goes away.
      "GET /sbx-1/commands/[^/]+/logs": () =>
        new Response(new ReadableStream({ start() {} }), {
          headers: { "content-type": "application/x-ndjson" },
        }),
      "POST /sbx-1/commands/[^/]+/cancel": () => json({ id: "c", status: "running", stdin: false }),
      "GET /sbx-1/commands/[^/]+": () =>
        json({ id: "c", status: "cancelled", stdin: false, exit_code: null }),
    });

    const box = await createSandbox(provider);
    const result = await box.run("sleep 60", { timeoutMs: 200 });

    expect(result).toMatchObject({ timedOut: true, exitCode: null });

    const order = calls.map(
      (call) => `${call.method} ${call.path.replace(/[0-9a-f-]{36}/, "{id}")}`,
    );

    const cancel = order.indexOf("POST /sbx-1/commands/{id}/cancel");

    expect(order.slice(cancel, cancel + 2)).toEqual([
      "POST /sbx-1/commands/{id}/cancel",
      "GET /sbx-1/commands/{id}",
    ]);
  });
});

describe("list and find", () => {
  const marker = (key: string | null, labels: Record<string, string>) =>
    JSON.stringify({ version: 1, key, labels, createdAt: 1 });

  test("only running sandboxes with the SDK's marker, never integrations' or paused ones", async () => {
    const markers = new Map([
      ["a", marker("ka", { run: "x" })],
      ["b", ""],
      ["orb", marker("ko", { run: "x" })],
    ]);

    const { provider, calls } = fake({
      "GET /": (_call, url) =>
        json({
          sandboxes:
            url.searchParams.get("page") === "1"
              ? [sandbox("a"), sandbox("b"), sandbox("orb", { amp_orb_id: "T-1" })]
              : [sandbox("paused", { state: "paused" })],
          pagination_metadata: { has_next_page: url.searchParams.get("page") === "1" },
        }),
      "POST /(a|b|orb|paused)/exec": (call) =>
        json({
          exit_code: 0,
          stdout: markers.get(call.path.split("/")[1] ?? "") ?? "",
          stderr: "",
        }),
    });

    expect((await provider.list({ run: "x" })).map((info) => info.id)).toEqual(["a"]);
    expect(await provider.find("ka")).toMatchObject({ id: "a", key: "ka", labels: { run: "x" } });
    expect(await provider.find("ko")).toBeUndefined();
    // No command ever ran in the integration's or the paused sandbox.
    expect(calls.filter((call) => /^\/(orb|paused)\//.test(call.path))).toEqual([]);
  });
});

describe("review fixes", () => {
  test("`from` fails unsupported before any request", async () => {
    const { provider, calls } = fake(setupRoutes());

    await expect(createSandbox(provider, { from: "tpl" })).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(calls).toEqual([]);
  });

  test("a key held by the other platform's sandbox is not found, and connect refuses it", async () => {
    const markerText = JSON.stringify({ version: 1, key: "k", labels: {}, createdAt: 0 });

    const { provider } = fake(
      {
        "GET /": () =>
          json({
            sandboxes: [sandbox("lin", { platform: "linux" })],
            pagination_metadata: { has_next_page: false },
          }),
        "GET /lin": () => json(sandbox("lin", { platform: "linux" })),
        "POST /lin/exec": () => json({ exit_code: 0, stdout: markerText, stderr: "" }),
      },
      { platform: "darwin" },
    );

    expect(await provider.find("k")).toBeUndefined();
    await expect(provider.connect("lin")).rejects.toMatchObject({ code: "not_found" });
  });

  test("the guest marker's createdAt never picks which sandbox holds a key", async () => {
    const markers = new Map([
      ["old", JSON.stringify({ version: 1, key: "k", labels: {}, createdAt: 99e12 })],
      ["forged", JSON.stringify({ version: 1, key: "k", labels: {}, createdAt: 0 })],
    ]);

    const { provider } = fake({
      "GET /": () =>
        json({
          sandboxes: [
            sandbox("forged", { inserted_at: "2026-12-07T16:00:00Z" }),
            sandbox("old", { inserted_at: "2026-12-07T15:00:00Z" }),
          ],
          pagination_metadata: { has_next_page: false },
        }),
      "POST /(old|forged)/exec": (call) =>
        json({
          exit_code: 0,
          stdout: markers.get(call.path.split("/")[1] ?? "") ?? "",
          stderr: "",
        }),
    });

    expect(await provider.find("k")).toMatchObject({ id: "old" });
  });

  test("a keyed sandbox deleted elsewhere is a cache miss, so a keyed create makes a new one", async () => {
    const { tuistFake } = await import("./tuist-fake.js");
    const server = await tuistFake();

    try {
      const provider = tuist(server.options);
      const first = await createSandbox(provider, { key: "worker:17" });

      await tuist(server.options).destroy(first.id);
      const second = await createSandbox(provider, { key: "worker:17" });

      expect(second.id).not.toBe(first.id);
      await second.destroy();
    } finally {
      await server.close();
    }
  });

  test("a failed large write keeps the old file; an unreadable file fails the read", async () => {
    const { tuistFake } = await import("./tuist-fake.js");
    const server = await tuistFake();

    try {
      const box = await createSandbox(tuist(server.options));
      const big = "x".repeat(200 * 1024);

      await box.files.write("data.txt", "old contents", { mode: 0o640 });
      server.failDownloads = true;
      await expect(box.files.write("data.txt", big)).rejects.toBeDefined();
      server.failDownloads = false;
      expect(await box.files.read("data.txt")).toBe("old contents");
      expect((await box.run("ls -A /workspace")).stdout.trim()).toBe("data.txt");

      // An existing file's mode survives a large overwrite without `mode`.
      await box.files.write("data.txt", big);
      expect(await box.files.read("data.txt")).toBe(big);
      expect(
        (
          await box.run(
            "stat -c %a /workspace/data.txt 2>/dev/null || stat -f %Lp /workspace/data.txt",
          )
        ).stdout.trim(),
      ).toBe("640");

      // A large write to a directory fails and leaves nothing inside it.
      await box.run("mkdir -p /workspace/dir");
      await expect(box.files.write("dir", big)).rejects.toBeDefined();
      expect((await box.run("ls -A /workspace/dir")).stdout.trim()).toBe("");

      if (process.getuid?.() !== 0) {
        await box.run("echo secret > /workspace/locked && chmod 000 /workspace/locked");
        await expect(box.files.read("locked")).rejects.toMatchObject({ code: "provider" });
      }

      await box.destroy();
    } finally {
      await server.close();
    }
  });

  test("a failed stdin write cancels the command it started", async () => {
    const { provider, calls } = fake({
      ...setupRoutes(),
      "POST /sbx-1/commands": (call) =>
        json({ id: text(call.body, "id"), status: "running", stdin: true }, 202),
      "POST /sbx-1/commands/[^/]+/stdin": () => json({ code: "bad", message: "bad" }, 400),
      "POST /sbx-1/commands/[^/]+/cancel": () => json({ id: "c", status: "cancelled" }),
    });

    const box = await createSandbox(provider);

    await expect(box.run("cat", { stdin: "hi" })).rejects.toBeDefined();
    expect(calls.some((call) => /\/commands\/[^/]+\/cancel$/.test(call.path))).toBe(true);
  });
});
