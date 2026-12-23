import { setImmediate } from "node:timers/promises";
import { expect, test } from "vitest";
import { connectSandbox, createSandbox, reapSandboxes, SandboxError } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { activityScanCommand } from "../src/run.js";
import { shellProvider } from "./shell-provider.js";

function gate() {
  let open = () => {};

  const pending = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { pending, open };
}

test("idleOnly skips a launch that completes after the process scan", async () => {
  const base = memory();
  const scanned = gate();
  const markers = gate();

  const provider: Provider = {
    ...base,
    files: {
      ...base.files,
      async list(id, path) {
        if (path.endsWith("/runs")) await markers.pending;

        try {
          return await base.files.list(id, path);
        } finally {
          if (path.endsWith("/procs")) scanned.open();
        }
      },
    },
  };

  await using box = await createSandbox(provider);
  const sweep = reapSandboxes(provider, { idleOnly: true });
  await scanned.pending;
  const task = await box.start("sleep 30", { name: "busy" });
  markers.open();
  expect(await sweep).toBe(0);
  expect(await box.processes()).toMatchObject([{ name: "busy", status: "running" }]);
  await task.stop();
  expect(await reapSandboxes(provider, { idleOnly: true })).toBe(1);
});

test("idleOnly discards a scan if a run finishes before its reply", async () => {
  const base = await shellProvider();
  const scanned = gate();
  const reply = gate();

  const provider: Provider = {
    ...base,
    procActivity: true,
    async exec(id, input) {
      if (input.command !== activityScanCommand) return base.exec(id, input);
      scanned.open();
      await reply.pending;

      return { exitCode: 0, timedOut: false };
    },
  };

  await using box = await createSandbox(provider);
  const sweep = reapSandboxes(provider, { idleOnly: true });
  await scanned.pending;
  // The command shell can finish while a tagged descendant remains alive.
  const result = await box.run("sleep .2 >/dev/null 2>&1 &");
  reply.open();
  expect(result.ok).toBe(true);
  expect(await sweep).toBe(0);
});

test("a transient launch record read failure preserves the process exit and logs", async () => {
  const base = memory();
  let interrupted = false;

  const provider: Provider = {
    ...base,
    files: {
      ...base.files,
      async read(id, path) {
        if (!interrupted && path.endsWith("/spec.json")) {
          interrupted = true;
          throw new SandboxError("Read unavailable", { code: "unavailable", retryable: true });
        }

        return base.files.read(id, path);
      },
    },
  };

  await using box = await createSandbox(provider);
  const task = await box.start("echo finished", { name: "task" });
  await expect(task.wait({ timeoutMs: 1500 })).resolves.toMatchObject({ exitCode: 0 });
  expect(interrupted).toBe(true);
  expect((await task.logs()).text).toContain("finished");
  const next = await box.start("true", { name: "task" });
  await expect(next.wait({ timeoutMs: 1500 })).resolves.toMatchObject({ exitCode: 0 });
});

for (const code of [0, 1]) {
  test(`a fresh lookup reports a worker's terminal status (exit=${code})`, async () => {
    const provider = memory();
    const finish = gate();
    let runs = 0;

    provider.register("worker", async () => {
      runs++;
      await finish.pending;

      return code;
    });

    await using box = await createSandbox(provider);
    const name = "worker";
    await box.start("worker", { name });
    finish.open();
    await setImmediate();
    expect(box.process(name).status).toBe(code === 0 ? "exited" : "failed");

    if (box.process(name).status === "failed") await box.process(name).restart();
    expect(runs).toBe(code === 0 ? 1 : 2);
  });
}

for (const reuseName of [false, true]) {
  test(`a second client stops the current worker by name (reuseName=${reuseName})`, async () => {
    const provider = memory();
    const nextJob = gate();
    const finished = gate();

    provider.register("watch-builds", async ({ signal, files }) => {
      try {
        const cancelled = gate();
        signal.addEventListener("abort", cancelled.open, { once: true });
        await Promise.race([nextJob.pending, cancelled.pending]);

        if (signal.aborted) return 143;
        await files.write("published.txt", "new build");

        return 0;
      } finally {
        finished.open();
      }
    });

    await using client = await createSandbox(provider);
    await using deploy = await connectSandbox(provider, client.id);
    const name = "builder";

    try {
      if (reuseName) {
        const old = await client.start("true", { name });
        expect(await old.wait({ timeoutMs: 1000 })).toEqual({ exitCode: 0, signal: null });
      }

      const active = await deploy.start("watch-builds", { name });
      expect(await client.processes()).toMatchObject([
        { command: "watch-builds", status: "running" },
      ]);
      await client.process(name).stop({ graceMs: 10 });
      expect(await active.wait({ timeoutMs: 1000 })).toEqual({ exitCode: 143, signal: "SIGTERM" });
      nextJob.open();
      await finished.pending;
      expect(await deploy.files.exists("published.txt")).toBe(false);
    } finally {
      nextJob.open();
    }
  });
}

for (const reattach of [false, true]) {
  test(`stopping a finished handle leaves its replacement running (reattach=${reattach})`, async () => {
    const provider = memory();
    await using client = await createSandbox(provider);
    await using deploy = await connectSandbox(provider, client.id);
    const name = "builder";
    const first = await client.start("true", { name });
    const old = reattach ? deploy.process(name) : first;
    await old.wait({ timeoutMs: 1000 });
    const active = await deploy.start("sleep 30", { name });

    try {
      await old.stop({ graceMs: 0 });
      expect(await deploy.processes()).toMatchObject([{ status: "running", exitCode: null }]);
      expect(await old.wait({ timeoutMs: 1000 })).toEqual({ exitCode: 0, signal: null });
    } finally {
      await active.stop({ graceMs: 0 });
    }
  });
}

for (const action of ["wait", "stop"] as const) {
  test(`a delayed ${action} reply cannot finish a restarted worker on the same handle`, async () => {
    const base = memory();
    const captured = gate();
    const reply = gate();
    let delay = true;
    let runs = 0;
    let stopped = false;

    base.register("worker", async ({ signal }) => {
      if (++runs === 1) return 0;
      const cancelled = gate();
      signal.addEventListener("abort", cancelled.open, { once: true });
      await cancelled.pending;
      stopped = true;

      return 143;
    });

    await using owner = await createSandbox(base);
    const name = "builder";
    const first = await owner.start("worker", { name });
    await first.wait({ timeoutMs: 1500 });

    const provider: Provider = {
      ...base,
      files: {
        ...base.files,
        async read(id, path) {
          const bytes = await base.files.read(id, path);

          if (delay && path.endsWith("/exit")) {
            delay = false;
            captured.open();
            await reply.pending;
          }

          return bytes;
        },
      },
    };

    await using client = await connectSandbox(provider, owner.id);
    const handle = client.process(name);
    const pending = action === "wait" ? handle.wait({ timeoutMs: 3000 }) : handle.stop();

    try {
      await captured.pending;
      await handle.restart();
    } finally {
      reply.open();
    }

    const previous = await pending;

    if (action === "wait") expect(previous).toEqual({ exitCode: 0, signal: null });
    const status = handle.status;
    await handle.stop({ graceMs: 0 });
    expect({ status, runs, stopped }).toEqual({ status: "running", runs: 2, stopped: true });
    expect(await handle.wait({ timeoutMs: 1500 })).toEqual({ exitCode: 143, signal: "SIGTERM" });
    expect(await owner.processes()).toMatchObject([{ status: "failed", exitCode: 143 }]);
  });
}

test("a stopped stream worker reports the same status after a fresh lookup", async () => {
  await using box = await createSandbox(memory());
  const handle = await box.start("sleep 30", { name: "worker" });
  await handle.stop({ graceMs: 0 });
  expect([handle.status, box.process("worker").status]).toEqual(["failed", "failed"]);
  expect(await handle.wait({ timeoutMs: 1500 })).toEqual({ exitCode: 143, signal: "SIGTERM" });
});

test("a stop finishing during name reuse cannot record an exit for the replacement", async () => {
  const provider = memory();
  await using owner = await createSandbox(provider);
  await using client = await connectSandbox(provider, owner.id);
  const name = "builder";
  const old = await owner.start("sleep 30", { name });
  const stopping = client.process(name).stop({ graceMs: 250 });
  await old.wait({ timeoutMs: 1000 });
  const active = await owner.start("sleep 30", { name });

  try {
    await stopping;
    expect(await owner.processes()).toMatchObject([{ status: "running", exitCode: null }]);
  } finally {
    await active.stop({ graceMs: 0 });
  }
});

for (const reconnect of [false, true]) {
  test(`a delayed exit cannot stop a replacement (reconnect=${reconnect})`, async () => {
    const base = memory();
    const reply = gate();
    let launches = 0;
    let stops = 0;

    const provider: Provider = {
      ...base,
      async startProcess(id, input) {
        if (!base.startProcess) throw new Error("Expected a native process");
        const hook = await base.startProcess(id, input);
        const first = ++launches === 1;

        return {
          ...hook,
          async wait() {
            const result = await hook.wait();

            if (first) await reply.pending;

            return result;
          },
          async stop(options) {
            stops++;
            await hook.stop(options);
          },
        };
      },
    };

    await using box = await createSandbox(provider);
    const first = await box.start("sleep 30", { name: "task" });
    await first.stop();
    const client = reconnect ? await connectSandbox(provider, box.id) : box;

    try {
      const next = await client.start("sleep 30", { name: "task" });
      reply.open();
      // Allow the in-memory wait continuation and its file operations to settle.
      await setImmediate();
      const after = await client.processes();
      await next.stop();
      expect(stops).toBe(2);
      expect(after).toMatchObject([{ name: "task", status: "running" }]);
    } finally {
      if (reconnect) await client.close();
    }
  });
}

for (const persistent of [false, true]) {
  test(`aborted launch retries a transient stop and reports uncertainty (persistent=${persistent})`, async () => {
    const base = memory();
    const controller = new AbortController();
    let attempts = 0;

    const provider: Provider = {
      ...base,
      async startProcess(id, input) {
        if (!base.startProcess) throw new Error("Expected a native process");
        const hook = await base.startProcess(id, input);
        controller.abort();

        return {
          ...hook,
          async stop(options) {
            attempts++;

            if (persistent || attempts === 1)
              throw new SandboxError("Stop unavailable", { code: "unavailable", retryable: true });
            await hook.stop(options);
          },
        };
      },
    };

    await using box = await createSandbox(provider);
    const start = box.start("sleep 30", { name: "task", signal: controller.signal });
    await expect(start).rejects.toMatchObject({ code: persistent ? "outcome_unknown" : "aborted" });
    expect(attempts).toBe(2);
    expect(await box.processes()).toMatchObject([{ status: persistent ? "running" : "failed" }]);
  });
}

test("usage counts streamed output once even when the command rejects", async () => {
  const received = gate();

  const provider: Provider = {
    ...memory(),
    async exec(_id, input) {
      input.onChunk({ stream: "stdout", text: "hi\n" });
      input.onChunk({ stream: "stderr", text: "€" });
      await received.pending;
      throw new SandboxError("Stream dropped", { code: "unavailable" });
    },
  };

  await using box = await createSandbox(provider);
  const run = box.run("example");
  const output = run[Symbol.asyncIterator]();
  expect((await output.next()).value).toEqual({ stream: "stdout", text: "hi\n" });
  expect((await output.next()).value).toEqual({ stream: "stderr", text: "€" });
  received.open();
  await expect(Promise.resolve(run)).rejects.toMatchObject({ code: "unavailable" });
  await expect(output.next()).rejects.toMatchObject({ code: "unavailable" });
  expect((await box.usage()).bytesOut).toBe(6);
});

test("replacement cannot race an old exit write already in flight", async () => {
  const base = memory();
  const notify = gate();
  const write = gate();
  let delaying = false;

  const provider: Provider = {
    ...base,
    files: {
      ...base.files,
      async write(id, path, data, options) {
        if (delaying && path.endsWith("/exit")) await write.pending;
        await base.files.write(id, path, data, options);
      },
    },
    async startProcess(id, input) {
      if (!base.startProcess) throw new Error("Expected a native process");
      const hook = await base.startProcess(id, input);

      return {
        ...hook,
        async wait() {
          const result = await hook.wait();
          await notify.pending;

          return result;
        },
      };
    },
  };

  await using box = await createSandbox(provider);
  const task = await box.start("sleep 30", { name: "task" });
  await task.stop();
  delaying = true;
  notify.open();
  await setImmediate();
  const replacement = box.start("sleep 30", { name: "task" });
  await setImmediate();
  write.open();
  const next = await replacement;
  expect(await box.processes()).toMatchObject([{ status: "running" }]);
  await next.stop();
});

test("cancelling preview readiness does not retry a non-retryable stop", async () => {
  const base = memory();
  const controller = new AbortController();
  let attempts = 0;

  const provider: Provider = {
    ...base,
    async previewUrl(id, port) {
      controller.abort();

      return base.previewUrl(id, port);
    },
    async startProcess(id, input) {
      if (!base.startProcess) throw new Error("Expected a native process");
      const hook = await base.startProcess(id, input);

      return {
        ...hook,
        async stop() {
          attempts++;
          throw new SandboxError("Stop refused", { code: "auth" });
        },
      };
    },
  };

  await using box = await createSandbox(provider);
  const start = box.start("sleep 30", { ready: { port: 8080 }, signal: controller.signal });
  await expect(start).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(attempts).toBe(1);
});
