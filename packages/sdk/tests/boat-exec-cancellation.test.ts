import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { ExecInput } from "../src/provider.js";
import { boat } from "../src/providers/boat/index.js";
import { fileChunkBytes } from "../src/providers/boat-api/exec.js";
import { isString } from "../src/shared/narrow.js";

afterEach(() => vi.unstubAllGlobals());

type Phase = "prepare" | "upload" | "cleanup" | "launch" | "follow";

function deferred<T>() {
  let resolve = (_value: T) => {};

  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function fakeExec(intercept: (phase: Phase, signal: AbortSignal) => Promise<void>) {
  const phases: Phase[] = [];

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body: { detached?: boolean; command?: string } =
      init.method === "POST" && isString(init.body) ? JSON.parse(init.body) : {};

    const phase =
      init.method === "GET"
        ? "follow"
        : init.method === "PUT"
          ? "upload"
          : body.detached
            ? "launch"
            : body.command?.startsWith("rm -rf -- ")
              ? "cleanup"
              : "prepare";

    if (!init.signal) throw new Error("Expected a request signal");
    phases.push(phase);
    await intercept(phase, init.signal);

    if (phase === "launch") return Response.json({ processId: 7 });

    if (phase === "follow")
      return new Response(
        '{"type":"attached","processId":7,"stdoutOffset":0,"stderrOffset":0}\n' +
          '{"type":"exit","status":"exited","exitCode":0,"signal":null}\n',
      );

    return Response.json({ stdout: "", stderr: "", exitCode: 0 });
  });

  const provider = boat({ apiKey: "test-key", baseUrl: "https://mock.invalid/api/v1" });

  const exec = (options: Partial<ExecInput>) =>
    provider.exec("bx_1", {
      command: "echo target",
      cwd: "/workspace",
      env: {},
      timeoutMs: 5_000,
      onChunk: () => {},
      ...options,
    });

  return { exec, phases };
}

test("aborting env preparation blocks uploads after a late response and joins cleanup", async () => {
  const preparing = deferred<AbortSignal>();
  const prepared = deferred<void>();
  const cleaning = deferred<AbortSignal>();
  const cleaned = deferred<void>();

  const { exec, phases } = fakeExec(async (phase, signal) => {
    if (phase === "prepare") {
      preparing.resolve(signal);
      await prepared.promise;
    }

    if (phase === "cleanup") {
      cleaning.resolve(signal);
      await cleaned.promise;
    }
  });

  const abort = new AbortController();
  let settled = false;

  const markSettled = () => {
    settled = true;
  };

  const run = exec({ env: { EXAMPLE: "value" }, signal: abort.signal });
  void run.then(markSettled, markSettled);
  const stagingSignal = await preparing.promise;
  abort.abort();

  try {
    await setImmediate();
    expect(phases).toEqual(["prepare"]);
    expect(settled).toBe(false);
    prepared.resolve();
    expect((await cleaning.promise).aborted).toBe(false);
    expect(settled).toBe(false);
  } finally {
    prepared.resolve();
    cleaned.resolve();
    await Promise.allSettled([run]);
  }

  expect(stagingSignal.aborted).toBe(true);
  expect(phases).toEqual(["prepare", "cleanup"]);
  await expect(run).rejects.toMatchObject({ code: "aborted" });
});

test.each([
  { name: "env upload", phase: "upload", options: { env: { EXAMPLE: "value" } }, code: "aborted" },
  { name: "stdin prepare", phase: "prepare", options: { stdin: "input" }, code: "outcome_unknown" },
  { name: "stdin upload", phase: "upload", options: { stdin: "input" }, code: "timeout" },
] as const)("$name follows the run's cancellation", async ({ phase: blocked, options, code }) => {
  const abort = new AbortController();

  const { exec, phases } = fakeExec(async (phase, signal) => {
    if (phase !== blocked) return;

    if (code === "aborted") abort.abort();
    else {
      const wait = AbortSignal.any([signal, AbortSignal.timeout(600)]);

      await new Promise<void>((resolve) => {
        if (wait.aborted) resolve();
        else wait.addEventListener("abort", () => resolve(), { once: true });
      });
    }

    signal.throwIfAborted();
  });

  await expect(
    exec({ ...options, timeoutMs: code === "aborted" ? 5_000 : 150.5, signal: abort.signal }),
  ).rejects.toMatchObject({ code });
  expect(phases).toEqual(
    blocked === "prepare" ? ["prepare", "cleanup"] : ["prepare", "upload", "cleanup"],
  );
});

test("aborting a multipart stdin upload prevents the next part after a late acknowledgement", async () => {
  const abort = new AbortController();
  const signals: AbortSignal[] = [];

  const { exec, phases } = fakeExec(async (phase, signal) => {
    signals.push(signal);

    if (phase === "upload") abort.abort();
  });

  await expect(
    exec({ stdin: "x".repeat(fileChunkBytes + 1), signal: abort.signal }),
  ).rejects.toMatchObject({ code: "aborted" });
  expect(phases).toEqual(["prepare", "upload", "cleanup"]);
  expect(signals[0]).toBe(signals[1]);
  expect(signals[2]).not.toBe(signals[1]);
});

test("a cancelled cached-env waiter does not abort the run preparing the shared file", async () => {
  const preparing = deferred<AbortSignal>();
  const prepared = deferred<void>();

  const { exec, phases } = fakeExec(async (phase, signal) => {
    if (phase !== "prepare") return;

    preparing.resolve(signal);
    await prepared.promise;
  });

  const options = { env: { EXAMPLE: "value" }, envMode: "sandbox" } as const;
  const owner = exec(options);
  const ownerSignal = await preparing.promise;
  const abort = new AbortController();
  const waiter = exec({ ...options, signal: abort.signal });
  abort.abort();

  try {
    expect(await Promise.race([waiter, setImmediate("pending")])).toEqual({
      exitCode: null,
      timedOut: true,
    });
    expect(ownerSignal.aborted).toBe(false);
    expect(phases).toEqual(["prepare"]);
  } finally {
    prepared.resolve();
    await Promise.allSettled([owner, waiter]);
  }

  expect(await owner).toEqual({ exitCode: 0, timedOut: false });
  expect(phases).toEqual(["prepare", "upload", "launch", "follow"]);
});
