import { afterEach, describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { cathedral, resolveConfig } from "../src/providers/cathedral/index.js";
import { trailerPrefix } from "../src/providers/cathedral/exec.js";
import { isString } from "../src/shared/narrow.js";

interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeSandbox {
  id: string;
  state: string;
  paused: boolean;
  asleep: boolean;
  template: string;
  hardware: string;
  labels: Record<string, string>;
  created_at: string;
  files: Map<string, Uint8Array>;
}

/**
 * Pure-JS Cathedral API fake for hermetic cross-platform unit tests.
 * Simulates create, get, list, delete, pause, resume, ports, usage, sync exec, and async exec.
 */
function createCathedralFake() {
  const apiKey = "ctk_test_secret_key_0123456789";
  const requests: RecordedRequest[] = [];
  const sandboxes = new Map<string, FakeSandbox>();

  const asyncExecs = new Map<
    string,
    { polls: number; done: { exit_code: number; stdout: string; stderr: string } }
  >();

  let seq = 0;
  let capacityFailuresLeft = 0;

  function shellTokens(firstLine: string): string[] {
    const rest = firstLine.replace(/^set --\s+/, "");
    const tokens: string[] = [];

    for (const match of rest.matchAll(/'([^']*)'|(\S+)/g)) {
      tokens.push(match[1] ?? match[2] ?? "");
    }

    return tokens;
  }

  function makeTagExecResponse(command: string) {
    // Setup command or `true`
    if (command.startsWith("set -e; mkdir -p /workspace") || command === "true") {
      return { exit_code: 0, stdout: "", stderr: "", stdout_truncated: false, timed_out: false };
    }

    // Kill command
    if (command.includes("kill -KILL")) {
      return { exit_code: 0, stdout: "", stderr: "", stdout_truncated: false, timed_out: false };
    }

    // Supervised command: extract tag (the last UUID in `set -- ...`) and inner command
    if (command.includes(trailerPrefix)) {
      const uuids = [
        ...command.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g),
      ];

      const tag = uuids.at(-1)?.[0] ?? "00000000-0000-0000-0000-000000000000";

      if (command.includes("echo hello")) {
        const out = "hello\n";

        return {
          exit_code: 0,
          stdout: `${out}\n${trailerPrefix}${tag} 0 ${Buffer.byteLength(out)} 0\n`,
          stderr: "",
          stdout_truncated: false,
          timed_out: false,
        };
      }

      if (command.includes("exit 7")) {
        return {
          exit_code: 0,
          stdout: `\n${trailerPrefix}${tag} 7 0 0\n`,
          stderr: "boom\n",
          stdout_truncated: false,
          timed_out: false,
        };
      }

      if (command.includes("sleep 60")) {
        return {
          exit_code: 124,
          stdout: "",
          stderr: "",
          stdout_truncated: false,
          timed_out: true,
        };
      }

      return {
        exit_code: 0,
        stdout: `\n${trailerPrefix}${tag} 0 0 0\n`,
        stderr: "",
        stdout_truncated: false,
        timed_out: false,
      };
    }

    return { exit_code: 0, stdout: "", stderr: "", stdout_truncated: false, timed_out: false };
  }

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const body = isString(init?.body) ? init.body : "";

    requests.push({ method, url: input, path: url.pathname, headers, body });

    if (headers.authorization !== `Bearer ${apiKey}`) {
      return Response.json(
        { error: "invalid_api_key", detail: { error: "invalid_api_key" }, failed_by: "you" },
        { status: 401 },
      );
    }

    // POST /v1/sandboxes
    if (method === "POST" && url.pathname === "/v1/sandboxes") {
      if (!headers["idempotency-key"]) {
        return Response.json(
          { error: "idempotency_key_required", failed_by: "you" },
          { status: 422 },
        );
      }

      if (capacityFailuresLeft > 0) {
        capacityFailuresLeft--;

        return Response.json(
          { error: "sealed_capacity_unavailable", failed_by: "cathedral", retry_after_s: 1 },
          { status: 503 },
        );
      }

      const parsed = JSON.parse(body);
      const id = `sbx-${++seq}`;

      const sandbox: FakeSandbox = {
        id,
        state: "running",
        paused: false,
        asleep: false,
        template: parsed.template ?? "sealed-4x8",
        hardware: parsed.required_hardware ?? "amd_sev_snp",
        labels: parsed.labels ?? {},
        created_at: new Date().toISOString(),
        files: new Map(),
      };

      sandboxes.set(id, sandbox);

      return Response.json(sandbox, { status: 202 });
    }

    // GET /v1/sandboxes
    if (method === "GET" && url.pathname === "/v1/sandboxes") {
      const labelFilter = url.searchParams.get("label");
      let items = [...sandboxes.values()];

      if (labelFilter) {
        const idx = labelFilter.indexOf("=");
        const k = labelFilter.slice(0, idx);
        const v = labelFilter.slice(idx + 1);
        items = items.filter((s) => s.labels[k] === v);
      }

      return Response.json({ sandboxes: items, has_more: false });
    }

    // Match /v1/sandboxes/{id}...
    const match = /^\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(url.pathname);

    if (match) {
      const id = decodeURIComponent(match[1]!);
      const sub = match[2] ?? "";
      const sandbox = sandboxes.get(id);

      if (!sandbox) {
        return Response.json(
          { error: "sandbox_not_found", detail: { error: "sandbox_not_found" } },
          { status: 404 },
        );
      }

      if (method === "GET" && sub === "") return Response.json(sandbox);

      if (method === "DELETE" && sub === "") {
        if (!headers["idempotency-key"]) {
          return Response.json({ error: "idempotency_key_required" }, { status: 422 });
        }

        sandbox.state = "deleted";

        return Response.json({ id, state: "deleting" }, { status: 202 });
      }

      if (method === "POST" && sub === "/pause") {
        if (!headers["idempotency-key"]) {
          return Response.json({ error: "idempotency_key_required" }, { status: 422 });
        }

        sandbox.paused = true;

        return Response.json(sandbox);
      }

      if (method === "POST" && sub === "/resume") {
        if (!headers["idempotency-key"]) {
          return Response.json({ error: "idempotency_key_required" }, { status: 422 });
        }

        sandbox.paused = false;

        return Response.json(sandbox);
      }

      if (method === "POST" && sub === "/ports") {
        const parsed = JSON.parse(body);

        return Response.json(
          {
            port: parsed.port,
            url_hint: `https://${parsed.port}-${id}.cathedralusercontent.com/`,
            port_token: "ctport_secret_token_987654321",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            token_id: "tok_1",
          },
          { status: 201 },
        );
      }

      if (method === "GET" && sub === "/usage") {
        return Response.json({
          running_seconds: "12.50",
          cost_usd: "0.000069",
          estimated: false,
          state: sandbox.state,
        });
      }

      if (method === "POST" && sub === "/exec") {
        const parsed = JSON.parse(body);

        // Simulate file write/read/stat/list/mkdir/remove commands for unit tests
        const cmd = String(parsed.command ?? "");

        if (!cmd.includes(trailerPrefix) && cmd.includes("base64 -d >")) {
          // Single-chunk write: extract args from `set -- <file> <b64> <target> <mode>`
          const args = shellTokens(cmd.split("\n")[0] ?? "");
          const target = args[2] || args[0] || "";
          const bytes = Buffer.from(args[1] ?? "", "base64");
          sandbox.files.set(target, new Uint8Array(bytes));

          return Response.json({
            exit_code: 0,
            stdout: "",
            stderr: "",
            stdout_truncated: false,
            timed_out: false,
          });
        }

        if (cmd.includes("SDK_FILE_NOT_FOUND") && cmd.includes("base64 -w0")) {
          const args = shellTokens(cmd.split("\n")[0] ?? "");
          const target = args[0] ?? "";
          const offset = Number(args[1] ?? 0);
          const length = Number(args[2] ?? 0);
          const stored = sandbox.files.get(target);

          if (!stored) {
            return Response.json({
              exit_code: 0,
              stdout: "SDK_FILE_NOT_FOUND\n",
              stderr: "",
              stdout_truncated: false,
              timed_out: false,
            });
          }

          const slice = stored.subarray(offset, offset + length);

          return Response.json({
            exit_code: 0,
            stdout: `${stored.byteLength}\n${Buffer.from(slice).toString("base64")}`,
            stderr: "",
            stdout_truncated: false,
            timed_out: false,
          });
        }

        return Response.json(makeTagExecResponse(cmd));
      }

      if (method === "POST" && sub === "/execs") {
        if (!headers["idempotency-key"]) {
          return Response.json({ error: "idempotency_key_required" }, { status: 422 });
        }

        const parsed = JSON.parse(body);
        const execId = `exec-${++seq}`;
        const done = makeTagExecResponse(String(parsed.command ?? ""));
        asyncExecs.set(execId, { polls: 0, done });

        return Response.json(
          { exec_id: execId, state: "running", poll_after_s: 0.01 },
          { status: 202 },
        );
      }

      const execMatch = /^\/execs\/([^/]+)$/.exec(sub);

      if (execMatch) {
        const execId = decodeURIComponent(execMatch[1]!);
        const entry = asyncExecs.get(execId);

        if (!entry) return Response.json({ error: "exec_not_found" }, { status: 404 });

        if (method === "DELETE") {
          return Response.json({ exec_id: execId, state: "killed" });
        }

        if (method === "GET") {
          entry.polls++;

          if (entry.polls < 2) {
            return Response.json({ exec_id: execId, state: "running", poll_after_s: 0.01 });
          }

          return Response.json({
            exec_id: execId,
            state: "exited",
            exit_code: entry.done.exit_code,
            stdout: entry.done.stdout,
            stderr: entry.done.stderr,
            stdout_truncated: false,
            timed_out: false,
          });
        }
      }
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    apiKey,
    baseUrl: "https://cathedral.test",
    requests,
    sandboxes,
    fetch,
    failCapacity(times: number) {
      capacityFailuresLeft = times;
    },
  };
}

describe("Cathedral adapter", () => {
  afterEach(() => {
    delete process.env.CATHEDRAL_API_KEY;
  });

  test("defaults to sealed-4x8 on amd_sev_snp with X-Cathedral-Unsealed and Idempotency-Key", async () => {
    const fake = createCathedralFake();
    const p = cathedral({ apiKey: fake.apiKey, baseUrl: fake.baseUrl, fetch: fake.fetch });

    await using box = await createSandbox(p, { labels: { suite: "smoke" } });

    const createReq = fake.requests.find((r) => r.method === "POST" && r.path === "/v1/sandboxes");
    expect(createReq).toBeDefined();
    expect(createReq?.headers["x-cathedral-unsealed"]).toBe("1");
    expect(createReq?.headers["idempotency-key"]).toMatch(/^create-/);

    const payload = JSON.parse(createReq!.body);
    expect(payload).toMatchObject({
      required_hardware: "amd_sev_snp",
      template: "sealed-4x8",
      network: "internet",
      lifetime_seconds: 3600,
    });
    expect(Number(payload.max_spend_usd)).toBeGreaterThanOrEqual(0.02);
    expect(payload.labels.suite).toBe("smoke");
    expect(box.id).toBe("sbx-1");
  });

  test("maps sizes, disk, network policy, env vars, and idle timeout cleanly and refuses invalid inputs", async () => {
    const fake = createCathedralFake();
    const p = cathedral({ apiKey: fake.apiKey, baseUrl: fake.baseUrl, fetch: fake.fetch });

    await expect(createSandbox(p, { size: { cpu: 3, memoryMb: 6144 } })).rejects.toMatchObject({
      code: "unsupported",
    });

    await expect(
      createSandbox(p, { size: { cpu: 4, memoryMb: 8192, diskGb: 35 } }),
    ).rejects.toMatchObject({ code: "unsupported" });

    await expect(createSandbox(p, { from: "snap_123" })).rejects.toMatchObject({
      code: "unsupported",
    });

    expect(fake.requests.filter((r) => r.path === "/v1/sandboxes")).toHaveLength(0);

    await using _box = await createSandbox(p, {
      size: { cpu: 2, memoryMb: 4096, diskGb: 100 },
      network: { allow: ["pypi.org", "github.com"] },
      env: { FOO: "bar" },
      idleTimeoutMs: 600_000,
      timeoutMs: 1_800_000,
    });

    const createReq = fake.requests.find((r) => r.method === "POST" && r.path === "/v1/sandboxes");
    expect(JSON.parse(createReq!.body)).toMatchObject({
      required_hardware: "amd_sev_snp",
      template: "sealed-2x4",
      resources: { cpu: 2, memory_gib: 4, disk_gib: 100 },
      network: "allowlist",
      egress_allowlist: ["pypi.org", "github.com"],
      env_vars: { FOO: "bar" },
      auto_sleep_seconds: 600,
      lifetime_seconds: 1800,
    });
  });

  test("runs sync exec (<=45s), async exec (>45s), file write/read, pause/resume, previewUrl, and usage", async () => {
    const fake = createCathedralFake();
    const p = cathedral({ apiKey: fake.apiKey, baseUrl: fake.baseUrl, fetch: fake.fetch });

    await using box = await createSandbox(p);

    // Sync exec (<= 45s)
    const syncRes = await box.run("echo hello", { timeoutMs: 10_000 });
    expect(syncRes.exitCode).toBe(0);
    expect(syncRes.stdout).toBe("hello\n");
    expect(
      fake.requests.some((r) => r.method === "POST" && r.path === `/v1/sandboxes/${box.id}/exec`),
    ).toBe(true);

    // Async exec (> 45s)
    const asyncRes = await box.run("echo hello", { timeoutMs: 60_000 });
    expect(asyncRes.exitCode).toBe(0);
    expect(asyncRes.stdout).toBe("hello\n");
    expect(
      fake.requests.some((r) => r.method === "POST" && r.path === `/v1/sandboxes/${box.id}/execs`),
    ).toBe(true);

    // Non-zero exit code
    const errRes = await box.run("exit 7", { timeoutMs: 10_000 });
    expect(errRes.exitCode).toBe(7);
    expect(errRes.stderr).toBe("boom\n");

    // File write + read round-trip
    await box.files.write("hello.txt", "sealed-sev-snp");
    expect(await box.files.read("hello.txt")).toBe("sealed-sev-snp");

    // Pause + isStopped + resume
    await box.pause();
    expect(await p.isStopped?.(box.id)).toBe(true);
    expect((await p.connect(box.id)).state).toBe("paused");
    await box.resume();
    expect(await p.isStopped?.(box.id)).toBe(false);
    expect((await p.connect(box.id)).state).toBe("running");

    // Preview URL returns X-Cathedral-Port-Token header
    const preview = await p.previewUrl(box.id, 8000);
    expect(preview.url).toBe(`https://8000-${box.id}.cathedralusercontent.com/`);
    expect(preview.headers).toEqual({ "X-Cathedral-Port-Token": "ctport_secret_token_987654321" });
    expect(preview.expiresAt).toBeGreaterThan(Date.now());

    // Usage endpoint
    const metrics = await p.usage?.(box.id);
    expect(metrics).toMatchObject({ running_seconds: 12.5, cost_usd: 0.000069 });
  });

  test("retries capacity refusals with a fresh Idempotency-Key", async () => {
    const fake = createCathedralFake();
    // Exhaust the HTTP client's built-in 2 retries (3 total) so submitCreate rotates the key.
    fake.failCapacity(3);
    const p = cathedral({ apiKey: fake.apiKey, baseUrl: fake.baseUrl, fetch: fake.fetch });

    await using box = await createSandbox(p);
    expect(box.id).toBe("sbx-1");

    const createReqs = fake.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    );

    expect(createReqs).toHaveLength(4);
    expect(createReqs[0]?.headers["idempotency-key"]).not.toBe(
      createReqs[3]?.headers["idempotency-key"],
    );
  });

  test("a missing API key is an auth error and resolveConfig trims options", async () => {
    const fake = createCathedralFake();
    delete process.env.CATHEDRAL_API_KEY;

    await expect(
      createSandbox(cathedral({ baseUrl: fake.baseUrl, fetch: fake.fetch })),
    ).rejects.toMatchObject({ code: "auth" });

    expect(
      resolveConfig({ apiKey: ` ${fake.apiKey} `, baseUrl: "https://cathedral.computer///" }),
    ).toEqual({
      apiKey: fake.apiKey,
      baseUrl: "https://cathedral.computer",
    });
  });
});
