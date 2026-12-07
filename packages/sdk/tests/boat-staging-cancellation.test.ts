import { afterEach, describe, expect, test, vi } from "vitest";
import { SandboxError } from "../src/index.js";
import { boat } from "../src/providers/boat/index.js";
import { isObject, isString } from "../src/shared/narrow.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;

  const promise = new Promise<void>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

interface ParsedCommandBody {
  command?: string;
  detached: boolean;
}

function parseCommandBody(raw: BodyInit | null | undefined): ParsedCommandBody {
  const parsed: unknown = JSON.parse(String(raw ?? "{}"));

  if (!isObject(parsed)) return { detached: false };

  const command = "command" in parsed && isString(parsed.command) ? parsed.command : undefined;
  const detached = "detached" in parsed && parsed.detached === true;

  return { command, detached };
}

function abortableWait(signal: AbortSignal | null | undefined, gate: Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

      return;
    }

    const onAbort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });

    gate.then(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

describe("Boat exec cancellation and deadline propagation through staging (#37)", () => {
  test("aborting during per-run env preparation aborts the staging fetch, skips PUT/launch, runs cleanup, and resolves timedOut", async () => {
    const calls: { method: string; command?: string; detached?: boolean }[] = [];
    const entered = deferred();
    const release = deferred();
    let firstSignal: AbortSignal | null | undefined;

    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const body = parseCommandBody(init?.body);
      const method = init?.method ?? "GET";
      calls.push({ method, command: body.command, detached: body.detached });

      if (calls.length === 1) {
        firstSignal = init?.signal;
        entered.resolve();
        await abortableWait(init?.signal, release.promise);
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const controller = new AbortController();
    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });

    const pending = provider.exec("probe-vm", {
      command: "printf target",
      cwd: "/tmp",
      env: { PROBE: "synthetic" },
      timeoutMs: 5_000,
      signal: controller.signal,
      onChunk() {},
    });

    await entered.promise;
    controller.abort();

    expect(await pending).toEqual({ exitCode: null, timedOut: true });
    expect(firstSignal?.aborted).toBe(true);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(calls.some((call) => call.detached)).toBe(false);
    expect(
      calls.some((call) => call.command?.startsWith("rm -rf -- '/tmp/.sandbox-sdk/env-")),
    ).toBe(true);
  });

  test("timeout during stdin preparation POST keeps outcome_unknown while skipping PUT/launch and running cleanup", async () => {
    const calls: { method: string; command?: string; detached?: boolean }[] = [];
    const entered = deferred();
    const release = deferred();
    let firstSignal: AbortSignal | null | undefined;

    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const body = parseCommandBody(init?.body);
      const method = init?.method ?? "GET";
      calls.push({ method, command: body.command, detached: body.detached });

      if (calls.length === 1) {
        firstSignal = init?.signal;
        entered.resolve();
        await abortableWait(init?.signal, release.promise);
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });

    const pending = provider.exec("probe-vm", {
      command: "cat",
      cwd: "/tmp",
      env: {},
      stdin: "synthetic",
      timeoutMs: 40,
      onChunk() {},
    });

    await entered.promise;

    let failure: unknown;

    try {
      await pending;
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(SandboxError);

    if (!(failure instanceof SandboxError)) throw new Error("Expected SandboxError");

    expect(failure.code).toBe("outcome_unknown");
    expect(firstSignal?.aborted).toBe(true);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(calls.some((call) => call.detached)).toBe(false);
    expect(
      calls.some((call) => call.command?.startsWith("rm -rf -- '/tmp/.sandbox-sdk/stdin-")),
    ).toBe(true);
  });

  test("timing out during an idempotent stdin PUT aborts the upload, skips launch, cleans up, and resolves timedOut", async () => {
    const calls: { method: string; command?: string; detached?: boolean }[] = [];
    const putEntered = deferred();
    const releasePut = deferred();
    let putSignal: AbortSignal | null | undefined;

    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = parseCommandBody(init?.body);
      calls.push({ method, command: body.command, detached: body.detached });

      if (method === "PUT") {
        putSignal = init?.signal;
        putEntered.resolve();
        await abortableWait(init?.signal, releasePut.promise);
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });

    const pending = provider.exec("probe-vm", {
      command: "cat",
      cwd: "/tmp",
      env: {},
      stdin: "synthetic",
      timeoutMs: 40,
      onChunk() {},
    });

    await putEntered.promise;

    expect(await pending).toEqual({ exitCode: null, timedOut: true });
    expect(putSignal?.aborted).toBe(true);
    expect(calls.some((call) => call.detached)).toBe(false);
    expect(
      calls.some((call) => call.command?.startsWith("rm -rf -- '/tmp/.sandbox-sdk/stdin-")),
    ).toBe(true);
  });

  test("aborting after the first multipart stdin PUT prevents subsequent parts and launch", async () => {
    const calls: { method: string; detached?: boolean }[] = [];
    const controller = new AbortController();

    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const body = parseCommandBody(init?.body);
      const method = init?.method ?? "GET";
      calls.push({ method, detached: body.detached });

      if (method === "PUT") {
        controller.abort();
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });
    // > 4 MiB forces 2 stdin staging parts.
    const largeStdin = "a".repeat(4 * 1024 * 1024 + 16);

    expect(
      await provider.exec("probe-vm", {
        command: "wc -c",
        cwd: "/tmp",
        env: {},
        stdin: largeStdin,
        timeoutMs: 5_000,
        signal: controller.signal,
        onChunk() {},
      }),
    ).toEqual({ exitCode: null, timedOut: true });

    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(calls.some((call) => call.detached)).toBe(false);
  });

  test("aborting the first caller during shared sandbox env preparation does not cancel a second concurrent caller", async () => {
    const envEntered = deferred();
    const releaseEnv = deferred();
    let firstEnvSignal: AbortSignal | null | undefined;
    let firstEnvPutSeen = false;

    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = parseCommandBody(init?.body);

      if (method === "POST" && body.command?.includes("node -e")) {
        firstEnvSignal = init?.signal;
        envEntered.resolve();
        await releaseEnv.promise;

        return Response.json({ stdout: "", stderr: "", exitCode: 0 });
      }

      if (method === "PUT") {
        firstEnvPutSeen = true;

        return Response.json({});
      }

      if (method === "POST" && body.detached) {
        return Response.json({ processId: 42 });
      }

      if (method === "GET") {
        return new Response(
          '{"type":"attached"}\n{"type":"exit","exitCode":0,"timedOut":false}\n',
          {
            headers: { "content-type": "application/x-ndjson" },
          },
        );
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });
    const firstController = new AbortController();

    const run1 = provider.exec("probe-vm", {
      command: "echo first",
      cwd: "/tmp",
      env: { SHARED: "1" },
      envMode: "sandbox",
      timeoutMs: 5_000,
      signal: firstController.signal,
      onChunk() {},
    });

    await envEntered.promise;

    const run2 = provider.exec("probe-vm", {
      command: "echo second",
      cwd: "/tmp",
      env: { SHARED: "1" },
      envMode: "sandbox",
      timeoutMs: 5_000,
      onChunk() {},
    });

    firstController.abort();
    expect(await run1).toEqual({ exitCode: null, timedOut: true });
    expect(firstEnvSignal?.aborted).toBe(false);

    releaseEnv.resolve();
    expect(await run2).toEqual({ exitCode: 0, timedOut: false });
    expect(firstEnvPutSeen).toBe(true);
  });

  test("fractional timeoutMs values are accepted cleanly without throwing RangeError", async () => {
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = parseCommandBody(init?.body);

      if (method === "POST" && body.detached) return Response.json({ processId: 7 });

      if (method === "GET") {
        return new Response(
          '{"type":"attached"}\n{"type":"exit","exitCode":0,"timedOut":false}\n',
          {
            headers: { "content-type": "application/x-ndjson" },
          },
        );
      }

      return Response.json({ stdout: "", stderr: "", exitCode: 0 });
    });

    const provider = boat({ apiKey: "synthetic-only", baseUrl: "https://mock.invalid/api/v1" });

    expect(
      await provider.exec("probe-vm", {
        command: "echo ok",
        cwd: "/tmp",
        env: {},
        timeoutMs: 123.45,
        onChunk() {},
      }),
    ).toEqual({ exitCode: 0, timedOut: false });
  });
});
