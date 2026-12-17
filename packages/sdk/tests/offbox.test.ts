// The Offbox adapter over plain HTTP: the request each method sends, the streamed command protocol
// and its faults, file transfers, and how API failures map to SandboxError. Everything runs
// against http-fake, so each fault is scripted rather than timed.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ExecInput, OutputChunk } from "../src/provider.js";
import type { ExecEvent } from "../src/providers/offbox/api.js";
import { createOffboxProvider, resolveConfig } from "../src/providers/offbox/provider.js";
import { fakeServer, pieces, type FakeServer } from "./http-fake.js";
import { rejection } from "./rejection.js";

let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer();
});

afterEach(async () => {
  await server.close();
});

const id = "ws_1";
const execRoute = "POST /v1/workspaces/{id}/exec";
const fileRoute = "/v1/workspaces/{id}/files";
const line = (event: ExecEvent) => JSON.stringify(event) + "\n";

const exit = (exitCode = 0, timedOut = false) =>
  line({ type: "exit", exit_code: exitCode, timed_out: timedOut });

const ndjson = { "content-type": "application/x-ndjson" };

const workspace = (status = "running") => ({
  id,
  name: "sb-test",
  project: "sandbox-sdk",
  status,
  guest_connected: status === "running",
  created_at: "2026-12-15T00:00:00Z",
});

const offbox = (token: string | undefined = "htt_test") =>
  createOffboxProvider({ apiUrl: server.url, token, readyTimeoutMs: 2_000 });

function input(overrides: Partial<ExecInput> = {}): ExecInput & { chunks: OutputChunk[] } {
  const chunks: OutputChunk[] = [];

  return {
    command: "true",
    cwd: "/workspace",
    env: {},
    timeoutMs: 5_000,
    onChunk: (c) => chunks.push(c),
    chunks,
    ...overrides,
  };
}

/** The workspace name the adapter gives a keyed sandbox: its prefix and six random characters. */
async function keyedName(key: string): Promise<string> {
  const { createHash } = await import("node:crypto");

  return `sb-k${createHash("sha256").update(key).digest("hex").slice(0, 24)}-abc123`;
}

const sent = (route: string, index = 0) => JSON.parse(server.calls(route)[index]!.body.toString());

describe("config", () => {
  test("reads the environment, with production defaults", () => {
    expect(resolveConfig({}, {})).toMatchObject({
      apiUrl: "https://app.offbox.sh",
      token: undefined,
      project: "sandbox-sdk",
    });
    expect(
      resolveConfig(
        {},
        { OFFBOX_TOKEN: "t", OFFBOX_API_URL: "http://x", OFFBOX_PROJECT: "p", OFFBOX_POOL: "mine" },
      ),
    ).toMatchObject({
      apiUrl: "http://x",
      token: "t",
      project: "p",
      pool: "mine",
    });
  });

  test("a missing token is an auth error before any request", async () => {
    const error = await rejection(offbox("").exec(id, input()));

    expect(error.code).toBe("auth");
    expect(server.requests).toHaveLength(0);
  });
});

describe("exec", () => {
  test("streams output in order and returns the exit code", async () => {
    server.on(execRoute, {
      headers: ndjson,
      stream: [
        line({ type: "stdout", data: "a\n" }),
        line({ type: "ping" }),
        line({ type: "stderr", data: "b\n" }),
        exit(3),
      ],
    });
    const run = input({ command: "echo a", env: { A: "1" }, stdin: "in" });

    expect(await offbox().exec(id, run)).toEqual({ exitCode: 3, timedOut: false });
    expect(run.chunks).toEqual([
      { stream: "stdout", text: "a\n" },
      { stream: "stderr", text: "b\n" },
    ]);

    const request = server.calls(execRoute)[0]!;
    const body = sent(execRoute);

    expect(request.headers.authorization).toBe("Bearer htt_test");
    expect(request.headers.accept).toBe("application/x-ndjson");
    expect(body.command).toBe("cd '/workspace' || exit 1; echo a");
    expect(body.env).toMatchObject({ A: "1" });
    expect(body.stdin).toBe("in");
    expect(body.timeout_ms).toBe(5_000);
  });

  test("lines and characters split across chunks are put back together", async () => {
    const text = line({ type: "stdout", data: "héllo wörld ✓" }) + exit();

    server.on(execRoute, { headers: ndjson, stream: pieces(text, 3) });
    const run = input();

    await offbox().exec(id, run);
    expect(run.chunks.map((c) => c.text).join("")).toBe("héllo wörld ✓");
  });

  test("a command Offbox stopped at its timeout is timedOut, and what it left is reaped", async () => {
    server.on(
      execRoute,
      { headers: ndjson, stream: [exit(-1, true)] },
      { headers: ndjson, stream: [exit()] },
    );

    expect(await offbox().exec(id, input({ command: "sleep 60" }))).toEqual({
      exitCode: null,
      timedOut: true,
    });
    expect(server.calls(execRoute)).toHaveLength(2);
    expect(sent(execRoute, 1).command).toContain("kill -KILL");
  });

  test("a timeout longer than Offbox takes is refused, not cut short", async () => {
    const error = await rejection(offbox().exec(id, input({ timeoutMs: 9 * 3_600_000 })));

    expect(error.code).toBe("invalid_argument");
    expect(server.requests).toHaveLength(0);
  });

  test("a timeout whose command could not be confirmed stopped is an unknown outcome", async () => {
    server.on(
      execRoute,
      { headers: ndjson, stream: [exit(-1, true)] },
      { status: 503, json: { detail: "no guest" } },
    );
    expect((await rejection(offbox().exec(id, input()))).code).toBe("outcome_unknown");
  });

  test("an abort closes the request and reports a timeout", async () => {
    server.on(
      execRoute,
      { headers: ndjson, stream: [line({ type: "stdout", data: "x" })], hold: true },
      { headers: ndjson, stream: [exit()] },
    );
    const stop = new AbortController();
    const run = input({ signal: stop.signal, onChunk: () => stop.abort() });

    const closed = server.closed();

    expect(await offbox().exec(id, run)).toEqual({ exitCode: null, timedOut: true });
    await closed;
  });

  test("an already aborted signal sends nothing", async () => {
    expect(await offbox().exec(id, input({ signal: AbortSignal.abort() }))).toEqual({
      exitCode: null,
      timedOut: true,
    });
    expect(server.requests).toHaveLength(0);
  });

  test("a stream that ends without an exit is an unknown outcome", async () => {
    server.on(execRoute, {
      headers: ndjson,
      stream: [line({ type: "stdout", data: "x" })],
      cut: true,
    });
    expect((await rejection(offbox().exec(id, input()))).code).toBe("outcome_unknown");
  });

  test("an error line is an unknown outcome with Offbox's reason", async () => {
    server.on(execRoute, {
      headers: ndjson,
      stream: [line({ type: "error", status: 503, detail: "the connection was lost" })],
    });
    const error = await rejection(offbox().exec(id, input()));

    expect(error.code).toBe("outcome_unknown");
    expect(error.message).toContain("the connection was lost");
  });

  test("a 5xx may have come after the command started: an unknown outcome, never sent again", async () => {
    server.on(execRoute, { status: 503, json: { detail: "no guest" } });
    const error = await rejection(offbox().exec(id, input()));

    expect(error.code).toBe("outcome_unknown");
    expect(error.retryable).toBe(false);
    // The second request kills what may have started; the command itself is never sent again.
    expect(server.calls(execRoute)).toHaveLength(2);
    expect(sent(execRoute, 1).command).toContain("kill -KILL");
  });

  test.each([
    [401, "auth"],
    [403, "auth"],
    [404, "not_found"],
    [400, "invalid_argument"],
    [409, "provider"],
    [402, "quota"],
    [429, "quota"],
  ])("HTTP %i maps to %s", async (status, code) => {
    server.on(execRoute, { status, json: { title: "nope", detail: "because" } });
    const error = await rejection(offbox().exec(id, input()));

    expect(error.code).toBe(code);
    expect(error.message).toContain("because");
  });
});

describe("files", () => {
  test("write sends the raw bytes with the path and mode", async () => {
    server.on(`PUT ${fileRoute}`, { status: 204 });
    const data = new Uint8Array([0, 255, 10, 13]);

    await offbox().files.write(id, "/tmp/a b/x.bin", data, { mode: 0o600 });
    const request = server.calls(`PUT ${fileRoute}`)[0]!;

    expect(request.url).toBe("/v1/workspaces/ws_1/files?path=%2Ftmp%2Fa%20b%2Fx.bin&mode=600");
    expect(new Uint8Array(request.body)).toEqual(data);
  });

  test("read returns the bytes, and a 404 is file_not_found", async () => {
    server.on(
      `GET ${fileRoute}`,
      { body: new Uint8Array([1, 2, 3]) },
      { status: 404, json: { detail: "no file" } },
    );
    const provider = offbox();

    expect(await provider.files.read(id, "/x")).toEqual(new Uint8Array([1, 2, 3]));
    expect((await rejection(provider.files.read(id, "/x"))).code).toBe("file_not_found");
  });

  test("a transfer the control plane failed is sent again", async () => {
    server.on(`PUT ${fileRoute}`, { status: 503, json: { detail: "busy" } }, { status: 204 });
    await offbox().files.write(id, "/x", new Uint8Array([1]));
    expect(server.calls(`PUT ${fileRoute}`)).toHaveLength(2);
  });

  test("list parses entries, sorted by name", async () => {
    const out =
      [
        "f\t2\t1797348061.5\t600\tb.txt",
        "d\t4096\t1797348000.0\t755\ta dir",
        "l\t5\t1797348000.0\t777\tlink",
      ].join("\0") + "\0";

    server.on(execRoute, {
      headers: ndjson,
      stream: [line({ type: "stdout", data: out }), exit()],
    });
    expect(await offbox().files.list(id, "/tmp/x/")).toEqual([
      {
        path: "/tmp/x/a dir",
        type: "directory",
        size: 4096,
        modifiedAt: 1797348000000,
        mode: 0o755,
      },
      { path: "/tmp/x/b.txt", type: "file", size: 2, modifiedAt: 1797348061000, mode: 0o600 },
      { path: "/tmp/x/link", type: "symlink", size: 5, modifiedAt: 1797348000000, mode: 0o777 },
    ]);
  });

  test("stat parses one entry, and a missing path is file_not_found", async () => {
    server.on(
      execRoute,
      {
        headers: ndjson,
        stream: [line({ type: "stdout", data: "regular file\t2\t1797348061\t600" }), exit()],
      },
      { headers: ndjson, stream: [exit(44)] },
    );
    const provider = offbox();

    expect(await provider.files.stat(id, "/x")).toEqual({
      path: "/x",
      type: "file",
      size: 2,
      modifiedAt: 1797348061000,
      mode: 0o600,
    });
    expect((await rejection(provider.files.stat(id, "/x"))).code).toBe("file_not_found");
  });

  test("remove of a missing path is file_not_found", async () => {
    server.on(execRoute, { headers: ndjson, stream: [exit(44)] });
    expect((await rejection(offbox().files.remove(id, "/x", { recursive: false }))).code).toBe(
      "file_not_found",
    );
  });
});

describe("lifecycle", () => {
  test("create asks for the size, waits for the guest and writes the ownership marker", async () => {
    server
      .on("POST /v1/workspaces", { json: workspace("pending") })
      .on("GET /v1/workspaces/{id}", { json: workspace("pending") }, { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit()] });

    const box = await offbox().create({
      key: "k",
      labels: { run: "t" },
      size: { cpu: 4, memoryMb: 16_384 },
      env: { A: "1" },
      idleTimeoutMs: 90_500,
    });

    const body = sent("POST /v1/workspaces");

    expect(box).toMatchObject({
      id,
      key: "k",
      state: "running",
      labels: { run: "t", "sandbox-sdk": "1" },
    });
    expect(body.project).toBe("sandbox-sdk");
    expect(body.spec).toMatchObject({
      resources: { cpus: 4, memory_mb: 16_384 },
      env: { A: "1" },
      idle_timeout_seconds: 91,
    });
    expect(sent(execRoute).command).toContain("/tmp/.sandbox-sdk/offbox.json");
  });

  test("a create refused for the account's cap is a quota error with the status, sent once", async () => {
    server.on("POST /v1/workspaces", {
      status: 429,
      json: {
        title: "Too Many Requests",
        detail: "the plan runs 10 machines at once, and 10 are on",
      },
    });

    const error = await rejection(offbox().create({ labels: {} }));

    expect(error.code).toBe("quota");
    expect(error.cause).toBe("HTTP 429");
    expect(error.message).toContain("10 machines at once");
    expect(server.calls("POST /v1/workspaces")).toHaveLength(1);
    expect(server.calls("DELETE /v1/workspaces/{id}")).toHaveLength(0);
  });

  test("a control plane that cannot be reached is unavailable, and an unanswered create unknown", async () => {
    const provider = createOffboxProvider({
      apiUrl: "http://127.0.0.1:1",
      token: "htt_test",
      readyTimeoutMs: 2_000,
    });

    const listed = await rejection(provider.list({}));
    const created = await rejection(provider.create({ labels: {} }));

    expect(listed).toMatchObject({ code: "unavailable", retryable: true });
    expect(created).toMatchObject({ code: "outcome_unknown", retryable: false });
  });

  test("a create whose answer was lost finds the workspace by its name instead of making another", async () => {
    server
      .on("POST /v1/workspaces", { status: 502, json: { detail: "bad gateway" } })
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit()] });

    const box = await offbox().create({ labels: {} });

    expect(box.id).toBe(id);
    expect(server.calls("POST /v1/workspaces")).toHaveLength(1);
    // The lookup is by the name the create sent, as Offbox takes a live workspace's name for its id.
    expect(server.calls("GET /v1/workspaces/{id}")[0]!.url).toContain(
      sent("POST /v1/workspaces").name,
    );
  });

  test("a create whose answer was lost and that made nothing keeps its retryable failure", async () => {
    server
      .on("POST /v1/workspaces", { status: 502, json: { detail: "bad gateway" } })
      .on("GET /v1/workspaces/{id}", { status: 404, json: { detail: "not found" } });

    expect(await rejection(offbox().create({ labels: {} }))).toMatchObject({
      code: "unavailable",
      retryable: true,
    });
  });

  test("a keyed create names the workspace for its key; one from a snapshot names no image", async () => {
    server
      .on("POST /v1/workspaces", { json: workspace() })
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit()] });

    await offbox().create({ labels: {}, key: "k", from: "snap_1" });
    const body = sent("POST /v1/workspaces");

    expect(body.name).toMatch(new RegExp(`^${(await keyedName("k")).slice(0, -6)}[a-z0-9]{6}$`));
    expect(body.name.length).toBeLessThanOrEqual(40);
    expect(body.snapshot).toBe("snap_1");
    expect(body.spec.image).toBeUndefined();
  });

  test("a snapshot whose answer was lost is found by its name and followed until ready", async () => {
    server
      .on("POST /v1/workspaces/{id}/snapshots", { status: 502, json: { detail: "bad gateway" } })
      .on(
        "GET /v1/snapshots/{id}",
        { json: { id: "snap_1", name: "n", state: "pending" } },
        { json: { id: "snap_1", name: "n", state: "ready" } },
      );

    expect(await offbox().snapshot!(id)).toEqual({ id: "snap_1" });
    const name = sent("POST /v1/workspaces/{id}/snapshots").name;

    expect(name).toMatch(/^sb-snap-[a-z0-9]{12}$/);
    expect(server.calls("GET /v1/snapshots/{id}")[0]!.url).toContain(name);
    expect(server.calls("POST /v1/workspaces/{id}/snapshots")).toHaveLength(1);
  });

  test("a create whose marker cannot be written destroys the machine", async () => {
    server
      .on("POST /v1/workspaces", { json: workspace() })
      .on("GET /v1/workspaces/{id}", { json: workspace() }, { json: workspace("destroyed") })
      .on(execRoute, { headers: ndjson, stream: [exit(1)] })
      .on("DELETE /v1/workspaces/{id}", { status: 202, json: workspace("destroying") });

    await expect(offbox().create({ labels: {} })).rejects.toThrow();
    expect(server.calls("DELETE /v1/workspaces/{id}")).toHaveLength(1);
  });

  test("what Offbox cannot do is unsupported, before any request", async () => {
    const provider = offbox();

    expect((await rejection(provider.create({ labels: {}, network: "none" }))).code).toBe(
      "unsupported",
    );
    expect((await rejection(provider.create({ labels: {}, timeoutMs: 1_000 }))).code).toBe(
      "unsupported",
    );
    expect(server.requests).toHaveLength(0);
  });

  test("pause sleeps the machine and waits; resume starts it and waits", async () => {
    server
      .on("POST /v1/workspaces/{id}/sleep", { status: 202, json: workspace("sleeping") })
      .on("POST /v1/workspaces/{id}/start", { status: 202, json: workspace("asleep") })
      .on(
        "GET /v1/workspaces/{id}",
        { json: workspace("sleeping") },
        { json: workspace("asleep") },
        { json: workspace() },
      );
    const provider = offbox();

    await provider.pause!(id);
    await provider.resume!(id);
    expect(server.calls("GET /v1/workspaces/{id}").length).toBeGreaterThanOrEqual(3);
  });

  test("destroy resolves once the workspace reads destroyed, not when it is acknowledged", async () => {
    server
      .on("DELETE /v1/workspaces/{id}", { status: 202, json: workspace("destroying") })
      .on(
        "GET /v1/workspaces/{id}",
        { json: workspace("destroying") },
        { json: workspace("destroyed") },
      );

    await offbox().destroy(id);
    expect(server.calls("GET /v1/workspaces/{id}")).toHaveLength(2);
  });

  test("destroying what is already gone succeeds", async () => {
    server.on("DELETE /v1/workspaces/{id}", { status: 404, json: { detail: "not found" } });
    await offbox().destroy(id);
  });

  test("a destroyed workspace cannot be connected to", async () => {
    server.on("GET /v1/workspaces/{id}", { json: workspace("destroyed") });
    expect((await rejection(offbox().connect(id))).code).toBe("not_found");
  });

  test("list returns only sandboxes that carry the SDK's marker", async () => {
    const marker = JSON.stringify({
      version: 1,
      key: "k",
      labels: { run: "t", "sandbox-sdk": "1" },
    });

    server
      .on("GET /v1/workspaces", {
        json: { workspaces: [workspace(), { ...workspace(), id: "ws_2", name: "other" }] },
      })
      .on(
        execRoute,
        { headers: ndjson, stream: [line({ type: "stdout", data: marker }), exit()] },
        { headers: ndjson, stream: [exit(3)] },
      );

    expect((await offbox().list({ run: "t" })).map((s) => s.id)).toEqual([id]);
    expect(server.calls("GET /v1/workspaces")[0]!.url).toContain("project=sandbox-sdk");
  });

  test("a marker that could not be read fails the listing rather than hide a sandbox", async () => {
    server
      .on("GET /v1/workspaces", { json: { workspaces: [workspace()] } })
      .on(execRoute, { headers: ndjson, stream: [exit(1)] });

    expect((await rejection(offbox().list({}))).code).toBe("unavailable");
  });

  test("find wakes a sleeping workspace named for the key, and returns it once its marker matches", async () => {
    const marker = JSON.stringify({ version: 1, key: "k", labels: { "sandbox-sdk": "1" } });
    const keyed = { ...workspace("asleep"), name: "sb-k" + "0".repeat(24) + "-abcdef" };

    server
      .on("GET /v1/workspaces", {
        json: {
          workspaces: [
            { ...workspace("asleep"), id: "ws_other", name: "sb-unrelated" },
            { ...keyed, name: await keyedName("k") },
          ],
        },
      })
      .on("POST /v1/workspaces/{id}/start", { status: 202, json: {} })
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [line({ type: "stdout", data: marker }), exit()] });

    expect((await offbox().find("k"))?.id).toBe(id);
    expect(server.calls("POST /v1/workspaces/{id}/start")).toHaveLength(1);
    expect(server.calls("POST /v1/workspaces/{id}/start")[0]!.url).toContain(id);
  });
});

describe("lost and partial answers", () => {
  test("a line that never ends is an unknown outcome, and the command is reaped", async () => {
    server.on(
      execRoute,
      { headers: ndjson, stream: ["x".repeat(9 << 20)], hold: true },
      { headers: ndjson, stream: [exit()] },
    );

    expect(await rejection(offbox().exec(id, input()))).toMatchObject({ code: "outcome_unknown" });
    expect(sent(execRoute, 1).command).toContain("kill -KILL");
  });

  test.each([
    [
      "cut short",
      {
        status: 201,
        headers: { "content-type": "application/json" },
        stream: ['{"id":"ws_'],
        cut: true,
      },
    ],
    ["without an id", { status: 201, json: {} }],
  ])("a create answered %s finds the workspace by its name", async (_, reply) => {
    server
      .on("POST /v1/workspaces", reply)
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit()] });

    expect((await offbox().create({ labels: {} })).id).toBe(id);
    expect(server.calls("POST /v1/workspaces")).toHaveLength(1);
    expect(server.calls("GET /v1/workspaces/{id}")[0]!.url).toContain(
      sent("POST /v1/workspaces").name,
    );
  });

  test("a listing too large to hold is refused, not returned cut", async () => {
    const entry = "f\t1\t1797348000.0\t644\t" + "n".repeat(1000) + "\0";
    const chunk = line({ type: "stdout", data: entry.repeat(1024) });

    server.on(execRoute, { headers: ndjson, stream: [...Array(17).fill(chunk), exit()] });
    expect(await rejection(offbox().files.list(id, "/big"))).toMatchObject({
      code: "invalid_argument",
    });
  });

  test("a destroy not confirmed in time fails as retryable", async () => {
    server
      .on("DELETE /v1/workspaces/{id}", { status: 202, json: workspace("destroying") })
      .on("GET /v1/workspaces/{id}", { json: workspace("destroying") });

    expect(await rejection(offbox().destroy(id))).toMatchObject({
      code: "unavailable",
      retryable: true,
    });
  });

  test("a snapshot that can't be followed is deleted, not left behind", async () => {
    server
      .on("POST /v1/workspaces/{id}/snapshots", {
        status: 202,
        json: { id: "snap_1", name: "n", state: "pending" },
      })
      .on("GET /v1/snapshots/{id}", { status: 400, json: { detail: "bad" } })
      .on("DELETE /v1/snapshots/{id}", { status: 204 });

    expect(await rejection(offbox().snapshot!(id))).toMatchObject({ code: "unavailable" });
    expect(server.calls("DELETE /v1/snapshots/{id}")[0]!.url).toContain("snap_1");
  });

  test("find reports a marker it can't read after waking, rather than answer absent", async () => {
    server
      .on("GET /v1/workspaces", {
        json: { workspaces: [{ ...workspace("asleep"), name: await keyedName("k") }] },
      })
      .on("POST /v1/workspaces/{id}/start", { status: 202, json: {} })
      .on("POST /v1/workspaces/{id}/sleep", { status: 202, json: {} })
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit(1)] });

    expect(await rejection(offbox().find("k"))).toMatchObject({ code: "unavailable" });
    expect(server.calls("POST /v1/workspaces/{id}/sleep")).toHaveLength(1);
  });
});

describe("secrets and previews", () => {
  test("create records the secret names before the marker that makes it findable", async () => {
    server
      .on("POST /v1/workspaces", { json: workspace() })
      .on("GET /v1/workspaces/{id}", { json: workspace() })
      .on(execRoute, { headers: ndjson, stream: [exit()] });

    await offbox().create({ labels: {}, secretNames: ["API_KEY"] });
    const command: string = sent(execRoute).command;

    expect(offbox().recordsSecretNames).toBe(true);
    expect(command).toContain('["API_KEY"]');
    expect(command.indexOf("secret-names.json")).toBeGreaterThan(-1);
    expect(command.indexOf("secret-names.json")).toBeLessThan(command.indexOf("offbox.json"));
  });

  test("a preview whose share is about to expire is made again", async () => {
    const share = (expires: number) => ({
      json: { url: `${server.url}/s/t`, expires_at: new Date(expires).toISOString() },
    });

    server
      .on(
        "POST /v1/workspaces/{id}/ports/{port}/shares",
        share(Date.now() + 30_000),
        share(Date.now() + 86_400_000),
      )
      .on("GET /s/t", {
        status: 302,
        headers: { location: "https://p.example/", "set-cookie": "ht_share=c; Path=/" },
      });

    const provider = offbox();

    await provider.previewUrl!(id, 3000);
    await provider.previewUrl!(id, 3000);
    await provider.previewUrl!(id, 3000);
    expect(server.calls("POST /v1/workspaces/{id}/ports/{port}/shares")).toHaveLength(2);
  });

  test("a token is never sent in the clear to another host", async () => {
    const provider = createOffboxProvider({ apiUrl: "http://example.com", token: "htt_test" });

    expect(await rejection(provider.create({ labels: {} }))).toMatchObject({
      code: "invalid_argument",
    });
  });
});
