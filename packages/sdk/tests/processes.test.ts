import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { connectSandbox, createSandbox, SandboxError } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { redactionSedScript, stopOwnedScript } from "../src/shell/process-records.js";
import { shellProvider } from "./shell-provider.js";

test("start() with a missing cwd reports failed and logs the shell's cd error", async () => {
  const box = await createSandbox(await shellProvider());

  try {
    const process = await box.start("sleep 30", { name: "bad-cwd", cwd: "nope" });
    expect(process.status).toBe("failed");
    expect(process.ready).toBe(false);
    expect((await process.logs()).text).toMatch(/cd.*nope/);
    const lines = [];

    for await (const line of process.lines()) lines.push(line);
    expect(lines).toEqual([
      expect.objectContaining({ stream: "stderr", text: expect.stringMatching(/cd.*nope/) }),
    ]);
    expect((await process.wait()).exitCode).not.toBe(0);
    expect(await box.processes()).toEqual([
      expect.objectContaining({ name: "bad-cwd", status: "failed" }),
    ]);
    // The failed record does not block a corrected start under the same name.
    await box.run("mkdir nope");
    const fixed = await box.start("sleep 30", { name: "bad-cwd", cwd: "nope" });
    expect(fixed.status).toBe("running");
    await fixed.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("start() with a missing cwd and ready fails fast with the cd error in the log tail", async () => {
  const box = await createSandbox(await shellProvider());

  try {
    const started = Date.now();

    const pending = box.start("sleep 30", {
      name: "bad-ready",
      cwd: "nope",
      ready: { port: 5173 },
      readyTimeoutMs: 20_000,
    });

    await expect(pending).rejects.toBeInstanceOf(SandboxError);
    await expect(pending).rejects.toMatchObject({
      code: "process_exited",
      message: expect.stringMatching(/Exit [1-9]\d*\. Check the last logs: .*cd.*nope/),
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    await box.destroy();
  }
});

test("start() reports a command that already exited as failed or exited, not running", async () => {
  const provider = await shellProvider();
  // Run quick launches in the foreground: the exit record then exists before the
  // launcher's own check, which keeps this test independent of host speed.
  const exec = provider.exec.bind(provider);
  provider.exec = (id, input) =>
    exec(
      id,
      input.command.includes("nohup setsid") && !input.command.includes("sleep 30")
        ? {
            ...input,
            command: input.command.replace(" < /dev/null & echo $!", " < /dev/null; echo $!"),
          }
        : input,
    );
  const box = await createSandbox(provider);

  try {
    const failing = await box.start("exit 3", { name: "quick" });
    expect(failing.status).toBe("failed");
    expect(failing.ready).toBe(false);
    const ok = await box.start("true", { name: "quick-ok" });
    expect(ok.status).toBe("exited");
    const running = await box.start("sleep 30", { name: "slow" });
    expect(running.status).toBe("running");
    await running.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("start() on a stream-mode provider reports a command that exits at once", async () => {
  const box = await createSandbox(memory());

  try {
    expect((await box.start("true", { name: "ok" })).status).toBe("exited");
    const failed = await box.start("exit 3", { name: "bad" });
    expect(failed.status).toBe("failed");
    expect(failed.ready).toBe(false);
    expect((await box.start("sleep 5", { name: "long" })).status).toBe("running");
  } finally {
    await box.destroy();
  }
});

test("line cursors preserve other-stream fragments across serialized resume", async () => {
  const provider = memory({
    handlers: {
      fragments({ stdout, stderr }) {
        stdout("hel");
        stderr("error\n");
        stdout("lo\n");

        return 0;
      },
    },
  });

  const box = await createSandbox(provider);

  try {
    const proc = await box.start("fragments", { name: "fragments" });
    await proc.wait();
    const iterator = proc.lines()[Symbol.asyncIterator]();
    const first = await iterator.next();
    await iterator.return?.();
    expect(first.value?.text).toBe("error");
    const resumed = [];

    for await (const line of proc.lines({ after: JSON.parse(JSON.stringify(first.value?.cursor)) }))
      resumed.push(line.text);
    expect(resumed).toEqual(["hello"]);

    for (const after of [
      '{"v":1,"offset":"0","pending":{"stdout":1,"stderr":""}}',
      '{"v":2}',
      "NaN",
    ]) {
      await expect(proc.lines({ after })[Symbol.asyncIterator]().next()).rejects.toMatchObject({
        code: "invalid_argument",
      });
    }
  } finally {
    await box.destroy();
  }
});

test("line cursors remain resumable for large escaped pending fragments", async () => {
  const provider = memory({
    handlers: {
      large({ stdout, stderr }) {
        stdout("\u0001".repeat(190_000));
        stderr("checkpoint\n");
        stdout("tail\n");

        return 0;
      },
    },
  });

  const box = await createSandbox(provider);

  try {
    const proc = await box.start("large", { name: "large" });
    await proc.wait();
    const iterator = proc.lines()[Symbol.asyncIterator]();
    const first = await iterator.next();
    await iterator.return?.();
    expect(Buffer.byteLength(first.value?.cursor ?? "")).toBeLessThanOrEqual(1_048_576);
    const resumed = [];

    for await (const line of proc.lines({ after: first.value?.cursor })) resumed.push(line.text);
    expect(resumed[0]).toContain("tail");
  } finally {
    await box.destroy();
  }
});

test.each(["exit", "timeout"])(
  "readiness %s errors retain the last 50 lines across empty pages",
  async (mode) => {
    const provider = memory({
      handlers: {
        async early({ stdout }) {
          stdout(Array.from({ length: 70 }, (_, n) => `diagnostic-${n + 1}\n`).join(""));
          await new Promise((resolve) => setTimeout(resolve, mode === "exit" ? 120 : 400));

          return 7;
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      let failure: unknown;

      try {
        await box.start("early", { name: "early", ready: { log: /NEVER/ }, readyTimeoutMs: 220 });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(SandboxError);

      if (!(failure instanceof SandboxError)) throw new Error("Expected readiness failure");
      expect(failure.code).toBe(mode === "exit" ? "process_exited" : "timeout");
      expect(failure.message).toContain("diagnostic-21\n");
      expect(failure.message).toContain("diagnostic-70");
      expect(failure.message).not.toContain("diagnostic-20\n");
    } finally {
      await box.destroy();
    }
  },
);

test("exit-before-ready diagnostics drain remaining bounded pages", async () => {
  const box = await createSandbox(
    memory({
      handlers: {
        pages({ stdout }) {
          stdout("x".repeat(100_000) + "\nlast-diagnostic\n");

          return 7;
        },
      },
    }),
  );

  try {
    await expect(
      box.start("pages", { name: "pages", ready: { log: /NEVER/ }, readyTimeoutMs: 1000 }),
    ).rejects.toMatchObject({
      code: "process_exited",
      message: expect.stringContaining("last-diagnostic"),
    });
  } finally {
    await box.destroy();
  }
});

test("HTTP readiness allows a cloud handshake longer than 100ms", async () => {
  const box = await createSandbox(await shellProvider());

  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 150);
      init?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });

    return new Response("ok");
  });

  try {
    const process = await box.start("sleep 5", {
      name: "http",
      ready: { http: { port: 3000 } },
      readyTimeoutMs: 600,
    });

    expect(process.ready).toBe(true);
    await process.stop();
  } finally {
    fetcher.mockRestore();
    await box.destroy();
  }
});

test("concurrent start() calls with one name launch only one process", async () => {
  const provider = await shellProvider();
  const exec = provider.exec.bind(provider);
  // Widen the gap between setup's running check and its record writes, so both calls
  // reach the check before either writes spec.json unless setup reserves the name.
  provider.exec = (id, input) =>
    exec(id, {
      ...input,
      command: input.command.replace("then exit 73; fi;", "then exit 73; fi; sleep 0.3;"),
    });
  const box = await createSandbox(provider);

  try {
    const results = await Promise.allSettled([
      box.start("sleep 30", { name: "twin" }),
      box.start("sleep 30", { name: "twin" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      expect.objectContaining({
        reason: expect.objectContaining({
          code: "invalid_argument",
          message: expect.stringContaining("already running"),
        }),
      }),
    ]);
    await box.process("twin").stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("concurrent start() calls with one name on a stream-mode provider launch only one process", async () => {
  const box = await createSandbox(memory());

  try {
    const results = await Promise.allSettled([
      box.start("sleep 5", { name: "twin" }),
      box.start("sleep 5", { name: "twin" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      expect.objectContaining({
        reason: expect.objectContaining({ code: "invalid_argument" }),
      }),
    ]);
    await box.process("twin").stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("a lost launch reply keeps the records, so a retry cannot start a second copy", async () => {
  const provider = await shellProvider();
  const exec = provider.exec.bind(provider);
  let lose = true;
  // The launcher runs, then its reply is lost, as when a provider drops the response.
  provider.exec = async (id, input) => {
    const result = await exec(id, input);

    if (lose && input.command.includes("nohup setsid")) {
      lose = false;
      throw new SandboxError("Launch reply lost", { code: "outcome_unknown" });
    }

    return result;
  };

  const box = await createSandbox(provider);

  try {
    await expect(box.start("sleep 30", { name: "lost" })).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    await expect(box.start("sleep 30", { name: "lost" })).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringContaining("already running"),
    });

    const original = box.process("lost");
    expect(await box.processes()).toEqual([
      expect.objectContaining({ name: "lost", status: "running", pid: expect.any(Number) }),
    ]);
    expect((await box.processes())[0]?.pid).toBeGreaterThan(0);
    await original.stop({ graceMs: 100 });

    const retried = await box.start("sleep 30", { name: "lost" });
    expect(retried.status).toBe("running");
    await retried.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("stop() during a pending start keeps the stopped command from launching", async () => {
  const provider = await shellProvider();
  const exec = provider.exec.bind(provider);
  let reachLauncher = () => {};

  const atLauncher = new Promise<void>((resolve) => {
    reachLauncher = resolve;
  });

  let releaseLauncher = () => {};

  const launcherReleased = new Promise<void>((resolve) => {
    releaseLauncher = resolve;
  });

  // Hold the launcher after setup so stop() lands between the two.
  provider.exec = async (id, input) => {
    if (input.command.includes("nohup setsid")) {
      reachLauncher();
      await launcherReleased;
    }

    return exec(id, input);
  };

  const box = await createSandbox(provider);

  try {
    const pending = box.start("sleep 30", { name: "raced" });
    await atLauncher;
    await box.process("raced").stop({ graceMs: 100 });
    releaseLauncher();

    const started = await pending;
    expect(started.status).not.toBe("running");
    expect(await box.processes()).toEqual([
      expect.objectContaining({ name: "raced", status: "failed", exitCode: 143, pid: 0 }),
    ]);
  } finally {
    releaseLauncher();
    await box.destroy();
  }
});

test("stop() clears a lost launch that never ran without signalling a pid", async () => {
  const provider = await shellProvider();
  const exec = provider.exec.bind(provider);
  const commands: string[] = [];
  let lose = true;
  // The launch request never reaches the guest, yet its outcome is unknown to the SDK.
  provider.exec = async (id, input) => {
    commands.push(input.command);

    if (lose && input.command.includes("nohup setsid")) {
      lose = false;
      throw new SandboxError("Launch reply lost", { code: "outcome_unknown" });
    }

    return exec(id, input);
  };

  const box = await createSandbox(provider);

  try {
    await expect(box.start("sleep 30", { name: "never" })).rejects.toMatchObject({
      code: "outcome_unknown",
    });

    const record = box.process("never");
    expect(await box.processes()).toEqual([
      expect.objectContaining({ name: "never", status: "running", pid: 0 }),
    ]);
    await record.stop({ graceMs: 100 });
    expect(commands.some((command) => command.startsWith("kill "))).toBe(false);

    const retried = await box.start("sleep 30", { name: "never" });
    expect(retried.status).toBe("running");
    await retried.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

/** Poll a process's log until it contains `text`. */
async function waitForLog(process: { logs(): Promise<{ text: string }> }, text: string) {
  const end = Date.now() + 10_000;

  while (!(await process.logs()).text.includes(text)) {
    if (Date.now() > end) throw new Error(`Log never showed ${text}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The pid of a process that has already exited. */
async function deadPid(): Promise<number> {
  const { spawn } = await import("node:child_process");
  const child = spawn("true");
  await new Promise((resolve) => child.on("exit", resolve));

  if (child.pid === undefined) throw new Error("Missing child pid");

  return child.pid;
}

test("logs() recovers a record lock abandoned by a killed writer", async () => {
  const box = await createSandbox(await shellProvider());

  try {
    const process = await box.start("echo first; sleep 30", { name: "wedged" });
    await waitForLog(process, "first");

    // An owner killed between its mkdir and its owner entry leaves an empty lock.
    await box.run("mkdir /tmp/.sandbox-sdk/procs/wedged/lock");
    expect((await process.logs()).text).toContain("first");

    // A writer killed inside its critical section leaves its own pid as the owner.
    await box.run(`mkdir /tmp/.sandbox-sdk/procs/wedged/lock`);
    await box.run(`touch /tmp/.sandbox-sdk/procs/wedged/lock/${await deadPid()}`);
    expect((await process.logs()).text).toContain("first");

    // The next run under the name can take the lock and append.
    await process.stop({ graceMs: 100 });
    await box.run(`mkdir /tmp/.sandbox-sdk/procs/wedged/lock`);
    await box.run(`touch /tmp/.sandbox-sdk/procs/wedged/lock/${await deadPid()}`);
    const next = await box.start("echo second; sleep 30", { name: "wedged" });
    await waitForLog(next, "second");
    await next.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
}, 30_000);

test("logs() waits for a record lock whose owner is alive", async () => {
  const provider = await shellProvider();
  const box = await createSandbox(provider);

  try {
    const process = await box.start("echo first; sleep 30", { name: "held" });
    await waitForLog(process, "first");
    // This test runner stands in for a live writer that holds the lock for a moment.
    await box.run(`mkdir /tmp/.sandbox-sdk/procs/held/lock`);
    await box.run(`touch /tmp/.sandbox-sdk/procs/held/lock/${globalThis.process.pid}`);
    const released = Date.now() + 500;

    // Straight to the transport: the handle may queue this behind the waiting log read.
    setTimeout(() => {
      void provider.files.remove(box.id, "/tmp/.sandbox-sdk/procs/held/lock", {
        recursive: true,
      });
    }, 500);

    expect((await process.logs()).text).toContain("first");
    expect(Date.now()).toBeGreaterThanOrEqual(released);
    await process.stop({ graceMs: 100 });
  } finally {
    await box.destroy();
  }
});

test("wait() gives up at its deadline or on abort instead of polling forever", async () => {
  await using box = await createSandbox(memory());
  const process = await box.start("sleep 30", { name: "never-exits" });

  const started = Date.now();
  await expect(process.wait({ timeoutMs: 150 })).rejects.toMatchObject({
    code: "timeout",
    retryable: true,
    message: expect.stringContaining("still running"),
  });
  expect(Date.now() - started).toBeLessThan(2_000);

  const controller = new AbortController();
  const waiting = process.wait({ signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await expect(waiting).rejects.toMatchObject({ code: "aborted" });

  await expect(process.wait({ timeoutMs: 0 })).rejects.toMatchObject({
    code: "invalid_argument",
  });

  // Neither error stopped the process.
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/never-exits/exit")).toBe(false);
  await process.stop({ graceMs: 0 });
  expect(await process.wait({ timeoutMs: 5_000 })).toMatchObject({ exitCode: 143 });
});

test("the guest copy of the redaction program is removed when the process exits", async () => {
  await using box = await createSandbox(await shellProvider(), {
    secrets: { TOKEN: "s3cr3t-token" },
  });

  const sed = "/tmp/.sandbox-sdk/procs/print-token/redact.sed";

  const process = await box.start("echo $TOKEN", { name: "print-token" });
  await process.wait({ timeoutMs: 10_000 });

  expect((await process.logs()).text).toBe("[REDACTED]\n");
  expect(await box.files.exists(sed)).toBe(false);
});

test("wait() bounds stalled secret recovery and redacts secrets in wait errors", async () => {
  const provider = memory();

  await using box = await createSandbox(provider, { secrets: { TOKEN: "s3cr3t-wait-name" } });
  const running = await box.start("sleep 30", { name: "s3cr3t-wait-name" });

  try {
    let timedErr: unknown;

    try {
      await running.wait({ timeoutMs: 10 });
    } catch (error) {
      timedErr = error;
    }

    expect(timedErr).toMatchObject({
      code: "timeout",
      provider: provider.name,
      sandboxId: box.id,
    });
    expect(String(timedErr)).not.toContain("s3cr3t-wait-name");

    const attached = await connectSandbox(provider, box.id);
    provider.readSecretEnvironment = () => new Promise(() => {});

    try {
      const reattachedProc = attached.process("s3cr3t-wait-name");
      const started = Date.now();
      let reattachedTimed: unknown;

      try {
        await reattachedProc.wait({ timeoutMs: 25 });
      } catch (error) {
        reattachedTimed = error;
      }

      expect(reattachedTimed).toMatchObject({ code: "timeout" });
      expect(String(reattachedTimed)).not.toContain("s3cr3t-wait-name");
      expect(Date.now() - started).toBeLessThan(1_000);

      let reattachedAborted: unknown;

      try {
        await reattachedProc.wait({ signal: AbortSignal.abort() });
      } catch (error) {
        reattachedAborted = error;
      }

      expect(reattachedAborted).toMatchObject({ code: "aborted" });
      expect(String(reattachedAborted)).not.toContain("s3cr3t-wait-name");
    } finally {
      await attached.close();
    }
  } finally {
    await running.stop({ graceMs: 0 });
  }
});

test("wait() handles delays >= 2^31 ms without timer overflow and shares stream start reservations across handles", async () => {
  const provider = memory();
  await using box = await createSandbox(provider);
  const running = await box.start("sleep 30", { name: "long-wait" });

  try {
    const controller = new AbortController();
    const pending = running.wait({ timeoutMs: 2 ** 31, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });

    const secondHandle = await connectSandbox(provider, box.id);

    try {
      const results = await Promise.allSettled([
        box.start("sleep 30", { name: "shared-stream" }),
        secondHandle.start("sleep 30", { name: "shared-stream" }),
      ]);

      expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    } finally {
      await secondHandle.close();
    }
  } finally {
    await running.stop({ graceMs: 0 });
  }
});

test("Redactor blocks marker-boundary secret bypasses and redacts error metadata", async () => {
  const provider = memory();

  await using box = await createSandbox(provider, {
    secrets: {
      OVERLAP: "TED]XYZ",
      PROV: provider.name,
    },
  });

  const baseExec = provider.exec.bind(provider);

  provider.exec = async () => {
    throw new SandboxError("native failure: [REDACTED]XYZ", { code: "provider" });
  };

  let caught: unknown;

  try {
    await box.run("echo hi");
  } catch (error) {
    caught = error;
  } finally {
    provider.exec = baseExec;
  }

  if (!(caught instanceof SandboxError)) throw new Error("expected SandboxError");

  expect(caught.message).not.toContain("TED]XYZ");
  expect(caught.provider).toBe("[REDACTED]");
});

test("fresh-handle wait preserves provider timeouts, closed errors, and withholds unrecovered failures", async () => {
  const provider = memory();

  await using box = await createSandbox(provider, {
    secrets: { SECRET_WAIT: "secret-wait-value" },
  });

  const running = await box.start("sleep 30", { name: "wait-edge" });

  try {
    // 1. Provider timeout during polling is preserved instead of rewritten as wait deadline expiry.
    const connected = await connectSandbox(provider, box.id);
    const proc = connected.process("wait-edge");
    const baseStat = provider.files.stat.bind(provider.files);
    let statCalls = 0;

    provider.files.stat = async (id: string, path: string) => {
      statCalls += 1;

      if (statCalls >= 2)
        throw new SandboxError("provider stat HTTP timeout", { code: "timeout", retryable: true });

      return baseStat(id, path);
    };

    try {
      let caught: unknown;

      try {
        await proc.wait({ timeoutMs: 600_000 });
      } catch (error) {
        caught = error;
      }

      if (!(caught instanceof SandboxError)) throw new Error("expected SandboxError");

      expect(caught).toMatchObject({ code: "timeout" });
      expect(caught.message).not.toContain("did not exit within 600000 ms");
    } finally {
      provider.files.stat = baseStat;
      await connected.close();
    }

    // 2. Closed handle error before recovery is rethrown directly, not disguised as recovery failure.
    const closedHandle = await connectSandbox(provider, box.id);
    const closedProc = closedHandle.process("wait-edge");
    await closedHandle.close();

    await expect(closedProc.wait({ timeoutMs: 1_000 })).rejects.toMatchObject({
      code: "not_found",
      message: expect.stringContaining("Sandbox handle is closed"),
    });

    // 3. Unrecovered secret-recovery failure is withheld with provider "unknown" and no sandboxId.
    const failing = await connectSandbox(provider, box.id);
    const failingProc = failing.process("wait-edge");
    const baseReadSecret = provider.readSecretEnvironment?.bind(provider);

    provider.readSecretEnvironment = async () => {
      throw new SandboxError("raw failure leaking secret-wait-value", {
        code: "unavailable",
        retryable: true,
        provider: provider.name,
        sandboxId: box.id,
      });
    };

    try {
      let withheld: unknown;

      try {
        await failingProc.wait({ timeoutMs: 1_000 });
      } catch (error) {
        withheld = error;
      }

      if (!(withheld instanceof SandboxError)) throw new Error("expected SandboxError");

      expect(withheld).toMatchObject({ code: "unavailable", provider: "unknown" });
      expect(withheld.sandboxId).toBeUndefined();
      expect(withheld.message).not.toContain("secret-wait-value");
    } finally {
      provider.readSecretEnvironment = baseReadSecret;
      await failing.close();
    }
  } finally {
    await running.stop({ graceMs: 0 });
  }
});

test("restart() shares cross-handle stream reservations with concurrent start()", async () => {
  const provider = memory();
  await using box1 = await createSandbox(provider);
  const proc = await box1.start("sleep 30", { name: "restart-race" });
  const box2 = await connectSandbox(provider, box1.id);

  try {
    await proc.stop({ graceMs: 0 });

    const results = await Promise.allSettled([
      proc.restart(),
      box2.start("sleep 30", { name: "restart-race" }),
    ]);

    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
  } finally {
    await box1
      .process("restart-race")
      .stop({ graceMs: 0 })
      .catch(() => {});
    await box2.close();
  }
});

test("redactionSedScript redacts overlapping, marker-substring, and control-byte secrets through real sed", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-sdk-sed-"));

  try {
    const runSed = (secrets: string[], input: string) => {
      const scriptPath = join(dir, "redact.sed");
      writeFileSync(scriptPath, redactionSedScript(secrets), "utf8");

      return execFileSync("sed", ["-f", scriptPath], { input, encoding: "utf8" });
    };

    expect(runSed(["D", "R", "]["], "alpha D beta R gamma ][ [REDACTED]")).toBe(
      "alpha [REDACTED] beta [REDACTED] gamma [REDACTED] [REDACTED]",
    );
    expect(runSed(["TOKEN1", "ACT"], "x TOKEN1 y ACT z [REDACTED]")).toBe(
      "x [REDACTED] y [REDACTED] z [REDACTED]",
    );
    expect(runSed(["ED]Z", "hunter2"], "a hunter2Z b [REDACTED]Z c")).toBe(
      "a [REDACTED] b [REDACTED] c",
    );
    expect(runSed(["D]x"], "[REDACTED]x")).toBe("[REDACTED]");
    expect(runSed(["]["], "[REDACTED][x")).toBe("[REDACTED]x");
    expect(runSed(["A[REDACTED]"], "A[REDACTED]")).toBe("[REDACTED]");
    expect(runSed(["short", "short\nlonger-secret"], "longer-secret")).toBe("[REDACTED]");
    expect(runSed(["R"], "keep\u001eR\u001eend")).toBe("keep\u001e[REDACTED]\u001eend");
    expect(runSed(["R", "x\u001ey"], "pre [REDACTED] x\u001ey R post")).toBe(
      "pre [REDACTED] [REDACTED] [REDACTED] post",
    );
    expect(runSed(["]["], "[REDACTED][REDACTED]")).toBe("[REDACTED]");
    expect(runSed(["A[REDACTED]B[REDACTED]C"], "x A[REDACTED]B[REDACTED]C y")).toBe(
      "x [REDACTED] y",
    );
    expect(runSed(["A[REDACTED]B[REDACTED]C"], "x A[REDACTED]B\n[REDACTED]C y")).toBe(
      "x [REDACTED]\n[REDACTED] y",
    );
    expect(runSed(["a|b"], "x a|b y")).toBe("x [REDACTED] y");
    expect(runSed(["sk-abc|def"], "token sk-abc|def end")).toBe("token [REDACTED] end");
    expect(runSed(["|"], "a|b")).toBe("a[REDACTED]b");
    expect(runSed(["A|B[REDACTED]C"], "qA|B[REDACTED]Cq")).toBe("q[REDACTED]q");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stream-mode failed start cleans up spec.json for retry and processes() ignores empty leftover dirs", async () => {
  const provider = memory();
  await using box = await createSandbox(provider);

  const originalStart = provider.startProcess?.bind(provider);
  let failOnce = true;

  provider.startProcess = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("boom");
    }

    if (!originalStart) throw new Error("missing startProcess");

    return originalStart(...args);
  };

  await expect(box.start("sleep 30", { name: "retry-stream" })).rejects.toThrow("boom");
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/retry-stream/spec.json")).toBe(false);
  expect(await box.processes()).toEqual([]);

  const proc = await box.start("sleep 30", { name: "retry-stream" });

  try {
    expect((await box.processes()).map((entry) => entry.name)).toEqual(["retry-stream"]);
  } finally {
    await proc.stop({ graceMs: 0 });
  }
});

test("non-stream startProcess stops hook, clears native entry, and marks status failed on launch failure", async () => {
  const base = await shellProvider();

  let stopped = 0;
  let failPidOnce = true;
  let failStartOnce = false;

  const provider = {
    ...base,
    files: { ...base.files },
    async startProcess() {
      if (failStartOnce) {
        failStartOnce = false;
        throw new Error("start-launch-failed");
      }

      let resolveWait!: (value: { exitCode: number; signal: string | null }) => void;

      const done = new Promise<{ exitCode: number; signal: string | null }>((resolve) => {
        resolveWait = resolve;
      });

      return {
        pid: process.pid,
        async stop() {
          stopped += 1;
          resolveWait({ exitCode: 0, signal: null });
        },
        wait: () => done,
      };
    },
  };

  const originalExec = provider.exec.bind(provider);

  provider.exec = async (sandboxId, input) => {
    if (
      failPidOnce &&
      input.command.includes("/pid-fail/pid") &&
      input.command.includes(String(process.pid))
    ) {
      failPidOnce = false;
      throw new Error("pid-write-failed");
    }

    return originalExec(sandboxId, input);
  };

  await using box = await createSandbox(provider);

  await expect(box.start("sleep 30", { name: "pid-fail" })).rejects.toThrow("pid-write-failed");
  expect(stopped).toBe(1);
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/pid-fail/spec.json")).toBe(false);

  const retry = await box.start("sleep 30", { name: "pid-fail" });

  try {
    expect((await box.processes()).map((entry) => entry.name)).toEqual(["pid-fail"]);

    failStartOnce = true;
    await expect(retry.restart()).rejects.toThrow("start-launch-failed");
    expect(retry.status).toBe("failed");
  } finally {
    await retry.stop({ graceMs: 0 }).catch(() => {});
  }
});

test("detached process logs redact secrets longer than 512 bytes split across 4 KB reader chunks", async () => {
  const secret = "LONG_" + "S".repeat(590) + "MIDDLE" + "Q".repeat(590) + "_END";
  const provider = await shellProvider();

  await using box = await createSandbox(provider, { secrets: { BIG: secret } });

  const proc = await box.start(
    `node -e "process.stdout.write('x'.repeat(3500) + process.env.BIG + 'y'.repeat(200) + '\\n')"`,
    { name: "big-secret-split" },
  );

  await proc.wait();

  const full = await proc.logs();
  const paged = await proc.logs({ maxBytes: 4100 });
  const rawLog = await box.files.read("/tmp/.sandbox-sdk/procs/big-secret-split/out.log");

  expect(full.text).toContain("[REDACTED]");
  expect(full.text).not.toContain("LONG_SSSS");
  expect(full.text).not.toContain("QQQQ_END");
  expect(paged.text).not.toContain("LONG_SSSS");
  expect(paged.text).not.toContain("QQQQ_END");
  expect(rawLog).not.toContain("LONG_SSSS");
  expect(rawLog).not.toContain("QQQQ_END");
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/big-secret-split/redact.txt")).toBe(false);
});

test("detached process with >512-byte secret flushes non-secret partial lines immediately for log readiness", async () => {
  const secret = "S600_" + "Z".repeat(595);
  const provider = await shellProvider();

  await using box = await createSandbox(provider, { secrets: { BIG: secret } });

  const startedAt = Date.now();

  const proc = await box.start("printf 'Listening on :3000'; sleep 10", {
    name: "big-secret-ready",
    ready: { log: /Listening on :3000/ },
    readyTimeoutMs: 5_000,
  });

  try {
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    const logs = await proc.logs();
    expect(logs.text).toContain("Listening on :3000");
  } finally {
    await proc.stop({ graceMs: 0 }).catch(() => {});
  }

  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/big-secret-ready/redact.txt")).toBe(false);
});

test("detached process redacts >512-byte secret overlapping shorter secret and left-marker secret across 4 KiB boundary", async () => {
  const shortSecret = "OVERLAP_SHORT_KEY";
  const longSecret = `${shortSecret}_${"L".repeat(1180)}_TAIL`;
  const markerSecret = "LEADX[REDACTED]TAILY";
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { SHORT: shortSecret, LONG: longSecret, MARKER: markerSecret },
  });

  const pad = "A".repeat(4096 - 300);

  const proc = await box.start(
    `printf '%s' "${pad}${longSecret}" && printf '\\n' && printf '%s' "${"B".repeat(4096 - 305)}LEADX${longSecret}TAILY"`,
    { name: "overlap-boundary" },
  );

  await proc.wait();

  const full = await proc.logs();
  const rawLog = await box.files.read("/tmp/.sandbox-sdk/procs/overlap-boundary/out.log");

  expect(full.text).toContain("[REDACTED]");
  expect(full.text).not.toContain("OVERLAP_SHORT_KEY");
  expect(full.text).not.toContain("LLLLLLLL");
  expect(full.text).not.toContain("_TAIL");
  expect(full.text).not.toContain("LEADX");
  expect(full.text).not.toContain("TAILY");
  expect(rawLog).not.toContain("OVERLAP_SHORT_KEY");
  expect(rawLog).not.toContain("LLLLLLLL");
  expect(rawLog).not.toContain("LEADX");
  expect(rawLog).not.toContain("TAILY");

  // Calling stop() on an already-exited process still cleans leftover redact artifacts.
  await box.files.write("/tmp/.sandbox-sdk/procs/overlap-boundary/redact.sed", "dummy");
  await box.files.write("/tmp/.sandbox-sdk/procs/overlap-boundary/redact.txt", "dummy");
  await proc.stop();
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/overlap-boundary/redact.sed")).toBe(false);
  expect(await box.files.exists("/tmp/.sandbox-sdk/procs/overlap-boundary/redact.txt")).toBe(false);
});

test("streaming redactor holds longer secret raw when an inner shorter secret appears across chunks", async () => {
  const shortSecret = "a_";
  const longSecret = "c-bXZ1-_X0-0ZYa_Z";
  const prefixShort = "PREF_SHORT";
  const prefixLong = "PREF_SHORT_EXTENDED_SECRET";
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: {
      SHORT: shortSecret,
      LONG: longSecret,
      PSHORT: prefixShort,
      PLONG: prefixLong,
      AB: "AB",
      BA: "BA",
      MARK: "X[REDACTED]Y",
      INNER: "ab",
      OUTER: "abC",
    },
  });

  // Nested shorter secret inside a longer secret split right before the final byte.
  const nested = await box.run(`printf 'lead c-bXZ1-_X0-0ZYa_'; sleep 0.05; printf 'Z tail\\n'`);

  expect(nested.stdout).toBe("lead [REDACTED] tail\n");
  expect(nested.output).toBe("lead [REDACTED] tail\n");

  // Strict prefix secret split before the longer secret's tail.
  const strictPref = await box.run(`printf 'PREF_SHORT'; sleep 0.05; printf '_EXTENDED_SECRET\\n'`);

  expect(strictPref.stdout).toBe("[REDACTED]\n");
  expect(strictPref.output).toBe("[REDACTED]\n");

  // Complete match overlapping the start of another secret must not split or leak.
  const overlapPair = await box.run(`printf 'AB'; sleep 0.05; printf '!\\n'`);
  expect(overlapPair.stdout).toBe("[REDACTED]!\n");

  // Marker-adjacent prefix before a held raw nested secret must not emit early and leak X[REDACTED]Y.
  const markerNested = await box.run(`printf 'Xab'; sleep 0.05; printf 'Y\\n'`);
  expect(markerNested.stdout).toBe("[REDACTED]\n");
});

test("streaming redaction matches single-chunk output across overlapping marker-around secrets", async () => {
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { A: "[REDACTED]bab", B: "Y[REDACTED]Y" },
  });

  const one = await box.run(`printf 'Y[REDACTED]Y[REDACTED]babY'`);
  const two = await box.run(`printf 'Y[REDACTED]Y'; sleep 0.05; printf '[REDACTED]babY'`);

  expect(one.stdout).toBe("[REDACTED]");
  expect(two.stdout).toBe("[REDACTED]");
  expect(two.output).toBe("[REDACTED]");
});

test("detached process redacts >512-byte secrets wrapped across newlines", async () => {
  const longSecret = `W${"K".repeat(1198)}Z`;
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { LONG: longSecret },
  });

  // Single write split 600 + "\n" + 600.
  await box.files.write(
    "/workspace/wrap1.txt",
    `${longSecret.slice(0, 600)}\n${longSecret.slice(600)}\n`,
  );

  const p1 = await box.start("cat /workspace/wrap1.txt", { name: "wrap-one-write" });
  await p1.wait();
  const l1 = await p1.logs();

  expect(l1.text).toBe("[REDACTED]\n[REDACTED]\n");
  expect(l1.text).not.toContain("KKKKKK");

  // Two separate writes split across a newline.
  await box.files.write("/workspace/wrap2a.txt", `${longSecret.slice(0, 600)}\n`);
  await box.files.write("/workspace/wrap2b.txt", `${longSecret.slice(600)}\n`);

  const p2 = await box.start("cat /workspace/wrap2a.txt; sleep 0.1; cat /workspace/wrap2b.txt", {
    name: "wrap-two-writes",
  });

  await p2.wait();
  const l2 = await p2.logs();

  expect(l2.text).toBe("[REDACTED]\n[REDACTED]\n");
  expect(l2.text).not.toContain("KKKKKK");
});

test("detached process bounds repeated left-marker carry and paginates logs cleanly", async () => {
  const longSecret = `W${"k".repeat(1100)}V`;
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { MARKER: "LEADX[REDACTED]TAILY", LONG: longSecret },
  });

  const payload = "LEADX".repeat(20_000) + longSecret.slice(0, 500);
  await box.files.write("/workspace/a.bin", payload);
  await box.files.write("/workspace/b.bin", "!\nafter\n");

  const startedAt = Date.now();

  const proc = await box.start("cat /workspace/a.bin; sleep 0.1; cat /workspace/b.bin", {
    name: "bounded-carry",
  });

  await proc.wait();
  expect(Date.now() - startedAt).toBeLessThan(10_000);

  // Paging must always advance and terminate without stalling on an oversized record.
  let cursor: string | undefined;
  let combined = "";
  let pages = 0;

  while (pages < 50) {
    const page = await proc.logs({ after: cursor, maxBytes: 16_384 });
    pages += 1;
    combined += page.text;

    if (!page.truncated) break;
    expect(page.nextCursor).not.toBe(cursor);
    cursor = page.nextCursor;
  }

  expect(pages).toBeLessThan(50);
  expect(combined).toContain("after\n");
  expect(combined.length).toBeGreaterThan(90_000);
});

test("non-stream restart sets handle status to failed when setup exec throws", async () => {
  const base = await shellProvider();
  const originalExec = base.exec.bind(base);
  let failNextSetup = false;

  const provider = {
    ...base,
    exec: async (...args: Parameters<typeof base.exec>) => {
      if (failNextSetup && args[1].command.includes("spec.json")) {
        failNextSetup = false;
        throw new Error("setup-exec-boom");
      }

      return originalExec(...args);
    },
  };

  await using box = await createSandbox(provider);
  const proc = await box.start("echo hi", { name: "setup-throw" });
  await proc.wait();
  expect(proc.status).toBe("exited");

  failNextSetup = true;
  await expect(proc.restart()).rejects.toThrow("setup-exec-boom");
  expect(proc.ready).toBe(false);
  expect(proc.status).toBe("failed");
});

test("carry-window detached reader preserves standalone blank lines when a secret exceeds 512 bytes", async () => {
  const longSecret = `BLANK${"K".repeat(590)}TAIL`;
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { LONG: longSecret },
  });

  const proc = await box.start(`printf 'a\\n'; sleep 0.1; printf '\\n'; sleep 0.1; printf 'b\\n'`, {
    name: "blank-lines",
  });

  await proc.wait();
  const logs = await proc.logs();
  expect(logs.text).toBe("a\n\nb\n");
});

test("carry-window detached reader redacts repetitive >512B secrets wrapped across 3+ lines without trailing newline", async () => {
  const periodic = Array.from(
    { length: 1200 },
    (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789"[i % 36],
  ).join("");

  const constant = "k".repeat(1200);
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { PERIODIC: periodic, CONSTANT: constant },
  });

  const procPeriodic = await box.start(`printf '%s' "$PERIODIC" | fold -w 80`, {
    name: "wrap-periodic",
  });

  await procPeriodic.wait();
  const periodicLogs = await procPeriodic.logs();
  expect(periodicLogs.text).toContain("[REDACTED]");
  expect(periodicLogs.text.replaceAll("\n", "")).not.toContain(periodic.slice(0, 80));
  expect(periodicLogs.text.replaceAll("\n", "")).not.toContain(periodic.slice(400, 480));

  const procConstant = await box.start(`printf '%s' "$CONSTANT" | fold -w 80`, {
    name: "wrap-constant",
  });

  await procConstant.wait();
  const constantLogs = await procConstant.logs();
  expect(constantLogs.text).toContain("[REDACTED]");
  expect(constantLogs.text.replaceAll("\n", "")).not.toContain("k".repeat(80));
});

test("carry-window detached reader holds prefixed >512B wrapped secrets across separate writes", async () => {
  const secret = Array.from({ length: 1200 }, (_, i) => "0123456789abcdef"[i % 16]).join("");
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { PREFIXED: secret },
  });

  // Case A: single starting line whose non-secret prefix + secret prefix exceeds holdBytes (1199).
  const p600 = "P".repeat(600);
  const s1 = secret.slice(0, 650);
  const s2 = secret.slice(650);

  const procA = await box.start(
    `printf '%s%s\\n' '${p600}' '${s1}'; sleep 0.15; printf '%s\\n' '${s2}'`,
    { name: "wrap-prefixed-a" },
  );

  await procA.wait();
  const logsA = await procA.logs();
  expect(logsA.text).toContain(p600);
  expect(logsA.text).toContain("[REDACTED]");
  expect(logsA.text.replaceAll("\n", "")).not.toContain(secret.slice(0, 80));
  expect(logsA.text.replaceAll("\n", "")).not.toContain(secret.slice(650, 730));

  // Case B: 100-byte log prefix + 1200-byte secret wrapped in 15 lines of 80 bytes split across two writes.
  const l100 = "L".repeat(100);

  const first14 = Array.from({ length: 14 }, (_, i) => secret.slice(i * 80, (i + 1) * 80)).join(
    "\\n",
  );

  const lastLine = secret.slice(14 * 80);

  const procB = await box.start(
    `printf '%s${first14}\\n' '${l100}'; sleep 0.15; printf '${lastLine}\\n'`,
    { name: "wrap-prefixed-b" },
  );

  await procB.wait();
  const logsB = await procB.logs();
  expect(logsB.text).toContain(l100);
  expect(logsB.text).toContain("[REDACTED]");
  expect(logsB.text.replaceAll("\n", "")).not.toContain(secret.slice(0, 80));
  expect(logsB.text.replaceAll("\n", "")).not.toContain(lastLine);
});

test("carry-window detached reader redacts >512B secrets emitted as final partial line without newline", async () => {
  const repeated = "q".repeat(600);
  const multiLine = `${"C".repeat(600)}\n${"D".repeat(600)}`;
  const overlapEnds = `abc${"x".repeat(594)}abc`;
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { REPEATED: repeated, MULTI: multiLine, OVERLAP: overlapEnds },
  });

  const procRepeated = await box.start(`printf '%s' "$REPEATED"`, { name: "eof-repeated" });

  await procRepeated.wait();
  const repeatedLogs = await procRepeated.logs();
  const repeatedRaw = await box.files.read("/tmp/.sandbox-sdk/procs/eof-repeated/out.log");

  expect(repeatedLogs.text).toBe("[REDACTED]");
  expect(repeatedRaw).toContain("[REDACTED]");
  expect(repeatedRaw).not.toContain("q".repeat(16));

  const procMulti = await box.start(`printf '%s' '${"D".repeat(600)}'`, { name: "eof-multi" });

  await procMulti.wait();
  const multiLogs = await procMulti.logs();
  const multiRaw = await box.files.read("/tmp/.sandbox-sdk/procs/eof-multi/out.log");

  expect(multiLogs.text).toBe("[REDACTED]");
  expect(multiRaw).toContain("[REDACTED]");
  expect(multiRaw).not.toContain("D".repeat(16));

  const procOverlap = await box.start(`printf 'pre:%s' "$OVERLAP"`, { name: "eof-overlap" });

  await procOverlap.wait();
  const overlapLogs = await procOverlap.logs();
  const overlapRaw = await box.files.read("/tmp/.sandbox-sdk/procs/eof-overlap/out.log");

  expect(overlapLogs.text).toBe("pre:[REDACTED]");
  expect(overlapRaw).toContain("[REDACTED]");
  expect(overlapRaw).not.toContain("x".repeat(16));
});

test("carry-window detached reader preserves clean boundaries for back-to-back periodic and self-overlapping >512B secrets", async () => {
  const repeated = "q".repeat(600);
  const periodic = "ab".repeat(300);
  const a100 = "A".repeat(100);
  const b400 = "B".repeat(400);
  const selfOverlap = `${a100}${b400}${a100}`;
  const provider = await shellProvider();

  await using box = await createSandbox(provider, {
    secrets: { REPEATED: repeated, PERIODIC: periodic, SELF: selfOverlap },
  });

  const procBackToBack = await box.start(`printf '%s%s' "$REPEATED" "$REPEATED"`, {
    name: "b2b-repeated",
  });

  await procBackToBack.wait();
  const b2bLogs = await procBackToBack.logs();
  const b2bRaw = await box.files.read("/tmp/.sandbox-sdk/procs/b2b-repeated/out.log");

  expect(b2bLogs.text).toBe("[REDACTED][REDACTED]");
  expect(b2bRaw).not.toContain("q".repeat(16));

  const procPeriodic = await box.start(`printf '%s%s' "$PERIODIC" "$PERIODIC"`, {
    name: "b2b-periodic",
  });

  await procPeriodic.wait();
  const periodicLogs = await procPeriodic.logs();
  const periodicRaw = await box.files.read("/tmp/.sandbox-sdk/procs/b2b-periodic/out.log");

  expect(periodicLogs.text).toBe("[REDACTED][REDACTED]");
  expect(periodicRaw).not.toContain("ab".repeat(8));

  const procCross4k = await box.start(
    `printf '%s%s%s\\n' '${"X".repeat(3000)}' "$REPEATED" "$REPEATED"`,
    { name: "b2b-cross-4k" },
  );

  await procCross4k.wait();
  const crossLogs = await procCross4k.logs();
  const crossRaw = await box.files.read("/tmp/.sandbox-sdk/procs/b2b-cross-4k/out.log");

  expect(crossLogs.text).toBe(`${"X".repeat(3000)}[REDACTED][REDACTED]\n`);
  expect(crossRaw).not.toContain("q".repeat(16));

  const procSelf = await box.start(
    `printf '%s%s%s%s%s%s%s' '${a100}' '${b400}' '${a100}' '${b400}' '${a100}' '${b400}' '${a100}'`,
    { name: "b2b-self-overlap" },
  );

  await procSelf.wait();
  const selfLogs = await procSelf.logs();
  const selfRaw = await box.files.read("/tmp/.sandbox-sdk/procs/b2b-self-overlap/out.log");

  expect(selfLogs.text).toBe(`[REDACTED]${b400}[REDACTED]`);
  expect(selfRaw).not.toContain(a100);
});

test("no-awk detached fallback holds incomplete lines whole so secrets across 4 KiB cutpoints never split", async () => {
  const { promises: fs } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  const binDir = await fs.mkdtemp(join(tmpdir(), "sdk-noawk-bin-"));

  try {
    const tools = [
      "sh",
      "sed",
      "dd",
      "od",
      "tail",
      "head",
      "wc",
      "base64",
      "date",
      "tr",
      "grep",
      "cut",
      "ln",
      "mkfifo",
      "setsid",
      "nohup",
      "rm",
      "rmdir",
      "mkdir",
      "chmod",
      "cat",
      "sleep",
      "mv",
      "touch",
      "true",
      "false",
      "printf",
    ];

    for (const tool of tools) {
      try {
        const resolved = execFileSync("which", [tool], { encoding: "utf8" }).trim();

        if (resolved) await fs.symlink(resolved, join(binDir, tool));
      } catch {
        // Optional helper not installed at top level (e.g. shell builtin printf/true/false).
      }
    }

    const longPlain = `BEGIN_${"Q".repeat(600)}_END`;
    const shortSecret = "SHORT_SECRET_123";
    const nestedInner = "NESTED_INNER_KEY";
    const nestedOuter = `HEAD_${"A".repeat(100)}_${nestedInner}_${"B".repeat(500)}_TAIL`;
    const repeated = "q".repeat(600);
    const provider = await shellProvider();

    await using box = await createSandbox(provider, {
      env: { PATH: binDir },
      secrets: {
        LONG: longPlain,
        SHORT: shortSecret,
        INNER: nestedInner,
        OUTER: nestedOuter,
        REP: repeated,
      },
    });

    const awkCheck = await box.run("command -v awk || echo NO_AWK");

    expect(awkCheck.stdout.trim()).toBe("NO_AWK");

    const procCut = await box.start(
      `printf '%s%s%s\\n' '${"P".repeat(3200)}' "$LONG" '${"Z".repeat(301)}'`,
      { name: "noawk-cut-long" },
    );

    await procCut.wait();
    const cutLogs = await procCut.logs();
    const cutRaw = await box.files.read("/tmp/.sandbox-sdk/procs/noawk-cut-long/out.log");

    expect(cutLogs.text).toBe(`${"P".repeat(3200)}[REDACTED]${"Z".repeat(301)}\n`);
    expect(cutRaw).not.toContain("BEGIN_QQQQ");
    expect(cutRaw).not.toContain("QQQQ_END");

    const procShort = await box.start(
      `printf '%s%s%s\\n' '${"P".repeat(3462)}' "$SHORT" '${"Z".repeat(650)}'`,
      { name: "noawk-cut-short" },
    );

    await procShort.wait();
    const shortLogs = await procShort.logs();
    const shortRaw = await box.files.read("/tmp/.sandbox-sdk/procs/noawk-cut-short/out.log");

    expect(shortLogs.text).toBe(`${"P".repeat(3462)}[REDACTED]${"Z".repeat(650)}\n`);
    expect(shortRaw).not.toContain("SHORT_SE");
    expect(shortRaw).not.toContain("CRET_123");

    const procNested = await box.start(
      `printf '%s%s%s\\n' '${"P".repeat(3200)}' "$OUTER" '${"Z".repeat(300)}'`,
      { name: "noawk-cut-nested" },
    );

    await procNested.wait();
    const nestedLogs = await procNested.logs();
    const nestedRaw = await box.files.read("/tmp/.sandbox-sdk/procs/noawk-cut-nested/out.log");

    expect(nestedLogs.text).toBe(`${"P".repeat(3200)}[REDACTED]${"Z".repeat(300)}\n`);
    expect(nestedRaw).not.toContain("HEAD_AAAA");
    expect(nestedRaw).not.toContain("BBBB_TAIL");

    const procB2b = await box.start(`printf '%s%s' "$REP" "$REP"`, { name: "noawk-b2b" });

    await procB2b.wait();
    const b2bLogs = await procB2b.logs();
    const b2bRaw = await box.files.read("/tmp/.sandbox-sdk/procs/noawk-b2b/out.log");

    expect(b2bLogs.text).toBe("[REDACTED][REDACTED]");
    expect(b2bRaw).not.toContain("q".repeat(16));

    // >64 KiB line without awk must stay cleanly paged across 64 KiB log pages without dropping newlines or merging lines.
    const bigLine = "x".repeat(70_000);

    const procBig = await box.start(
      `printf '%s\\nsecond\\n' '${bigLine}'; printf 'err-two\\n' >&2; printf 'third\\n'`,
      { name: "noawk-big-line" },
    );

    await procBig.wait();

    // Verify 64 KiB paging reconstructs the exact 70,000-byte line, newline, and following lines without corruption.
    let paged = "";
    let nextCursor: string | undefined;

    for (let pageCount = 0; pageCount < 8; pageCount++) {
      const page = await procBig.logs(
        nextCursor ? { after: nextCursor, maxBytes: 65_536 } : { maxBytes: 65_536 },
      );

      paged += page.text;
      nextCursor = page.nextCursor;

      if (!page.truncated) break;
    }

    expect(paged).toContain(`${bigLine}\nsecond\n`);
    expect(paged).toContain("err-two\n");
    expect(paged).toContain("third\n");

    const bigLines: { stream: string; text: string }[] = [];

    for await (const line of procBig.lines()) {
      bigLines.push({ stream: line.stream, text: line.text });
    }

    expect(bigLines).toContainEqual({
      stream: "stdout",
      text: `[line truncated]${"x".repeat(65_509)}`,
    });
    expect(bigLines).toContainEqual({ stream: "stdout", text: "second" });
    expect(bigLines).toContainEqual({ stream: "stderr", text: "err-two" });
    expect(bigLines).toContainEqual({ stream: "stdout", text: "third" });

    // >1 MiB line with a secret straddling the 1,052,672-byte drop point must suppress the entire
    // oversized line to `[REDACTED]` (leaking zero bytes of the secret suffix) while preserving the next line.
    const procOverflow = await box.start(
      `dd if=/dev/zero bs=100 count=10524 2>/dev/null | tr '\\0' 'a'; printf '%s\\nafter-overflow\\n' "$LONG"`,
      { name: "noawk-overflow-drop" },
    );

    await procOverflow.wait();
    const overflowLogs = await procOverflow.logs();
    const overflowRaw = await box.files.read("/tmp/.sandbox-sdk/procs/noawk-overflow-drop/out.log");

    expect(overflowLogs.text).toBe("[REDACTED]\nafter-overflow\n");
    expect(overflowRaw).not.toContain("BEGIN_QQQQ");
    expect(overflowRaw).not.toContain("QQQQ_END");
    expect(overflowRaw).not.toContain("Q".repeat(16));

    // Wrapped <=512B and >512B secrets must also be redacted in real no-awk mode, including split writes.
    const periodic1200 = "0123456789abcdef".repeat(75);
    const short200 = `S200_${"M".repeat(190)}_E200`;

    await using boxWrap = await createSandbox(provider, {
      env: { PATH: binDir },
      secrets: { WRAP1200: periodic1200, SHORT16: shortSecret, SHORT200: short200 },
    });

    const l100 = "L".repeat(100);

    const first14 = Array.from({ length: 14 }, (_, i) =>
      periodic1200.slice(i * 80, (i + 1) * 80),
    ).join("\\n");

    const last80 = periodic1200.slice(14 * 80);

    const procNoAwkWrap = await boxWrap.start(
      `printf '%s${first14}\\n' '${l100}'; sleep 0.15; printf '${last80}\\n'; printf '%s\\n%s\\n' '${shortSecret.slice(0, 8)}' '${shortSecret.slice(8)}'; printf '%s\\n%s\\n' '${short200.slice(0, 100)}' '${short200.slice(100)}'`,
      { name: "noawk-wrapped-all" },
    );

    await procNoAwkWrap.wait();
    const wrapLogs = await procNoAwkWrap.logs();
    const wrapRaw = await boxWrap.files.read("/tmp/.sandbox-sdk/procs/noawk-wrapped-all/out.log");

    expect(wrapLogs.text).toContain(l100);
    expect(wrapLogs.text).toContain("[REDACTED]");
    expect(wrapLogs.text).not.toContain("0123456789abcdef");
    expect(wrapRaw).not.toContain("0123456789abcdef");
    expect(wrapLogs.text).not.toContain("SHORT_SE");
    expect(wrapLogs.text).not.toContain("CRET_123");
    expect(wrapRaw).not.toContain("SHORT_SE");
    expect(wrapLogs.text).not.toContain("S200_MMMM");
    expect(wrapRaw).not.toContain("MMMM_E200");

    // Large newline-terminated line under no-awk (256 KiB) must finish fast without per-read wc -c forks.
    const t256 = performance.now();

    const proc256 = await boxWrap.start(
      `dd if=/dev/zero bs=1024 count=256 2>/dev/null | tr '\\0' 'a'; printf '\\ndone-256k\\n'`,
      { name: "noawk-256k-fast" },
    );

    await proc256.wait();
    const dt256 = performance.now() - t256;
    const logs256Tail = await proc256.logs({ after: "250000", maxBytes: 65_536 });

    expect(logs256Tail.text).toContain("done-256k\n");
    expect(dt256).toBeLessThan(5_000);

    // Secrets that are substrings of repeated `[REDACTED][REDACTED]` markers (e.g. `][` or `D][R`)
    // must not hang `scrub_wrapped_sh` when wrapped secrets produce adjacent markers in no-awk mode.
    await using boxAdj = await createSandbox(provider, {
      env: { PATH: binDir },
      secrets: { LONG: "A".repeat(600), BRACKETS: "][", ADJ: "D][R" },
    });

    const tAdj = performance.now();

    const procAdj = await boxAdj.start(
      `printf '%s\\n%s\\nDONE_ADJ\\n' '${"A".repeat(300)}' '${"A".repeat(300)}'`,
      { name: "noawk-repeated-marker" },
    );

    await procAdj.wait();
    const dtAdj = performance.now() - tAdj;
    const adjLogs = await procAdj.logs();
    const adjRaw = await boxAdj.files.read("/tmp/.sandbox-sdk/procs/noawk-repeated-marker/out.log");

    expect(dtAdj).toBeLessThan(5_000);
    expect(adjLogs.text).toContain("DONE_ADJ\n");
    expect(adjLogs.text).not.toContain("A".repeat(16));
    expect(adjRaw).not.toContain("A".repeat(16));
  } finally {
    await fs.rm(binDir, { recursive: true, force: true });
  }
}, 30_000);

test("lines() resume cursor redacts pending secrets when reattaching with newly registered secrets", async () => {
  const secret = "sk-live-0123456789abcdef";
  const provider = await shellProvider();

  await using box = await createSandbox(provider);

  const started = await box.start(
    `printf 'tok=%s' '${secret}' >&2; printf 'ready\\n'; sleep 0.2; printf '\\n' >&2`,
    { name: "cursor-redact" },
  );

  await started.wait();

  const attached = await connectSandbox(provider, box.id, { secrets: { S: secret } });
  const proc = await attached.process("cursor-redact");
  const yielded: { stream: string; text: string; cursor: string }[] = [];

  for await (const line of proc.lines()) {
    yielded.push({ stream: line.stream, text: line.text, cursor: line.cursor });
  }

  expect(yielded.length).toBeGreaterThanOrEqual(2);

  for (const item of yielded) {
    expect(item.text).not.toContain(secret);
    expect(item.cursor).not.toContain(secret);
  }

  expect(yielded.some((item) => item.stream === "stderr" && item.text === "tok=[REDACTED]")).toBe(
    true,
  );
});

test("logs() redacts 20 KiB hex-encoded secrets across 1 KiB pages and last close drops detached native hooks", async () => {
  const secret = "S0123456789abcdef".repeat(1200).slice(0, 20_480);
  const hex = Buffer.from(secret, "utf8").toString("hex");
  const baseProvider = await shellProvider();

  await using box = await createSandbox(baseProvider, { secrets: { BIG_SECRET: secret } });

  const proc = await box.start(
    `node -e "process.stdout.write(Buffer.from(process.env.BIG_SECRET || '').toString('hex'))"`,
    { name: "hex-big" },
  );

  await proc.wait();
  const page = await proc.logs({ maxBytes: 1024 });
  expect(page.text).not.toContain(hex.slice(0, 64));
  expect(page.text).toContain("[REDACTED]");

  // Closing the last handle on a provider whose close() detaches native monitors must drop
  // the detached hook so a reattached handle's stop() does not hang on the dead hook.
  let detached = false;
  let staleStops = 0;

  const daytonaLike = {
    ...baseProvider,
    close: async () => {
      detached = true;
    },
    startProcess: async () => ({
      pid: 999_999,
      wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
      stop: async () => {
        staleStops++;

        if (detached) await new Promise(() => {});
      },
    }),
  };

  const first = await createSandbox(daytonaLike);
  await first.start("sleep 60", { name: "reattach-stop" });
  await first.close();
  expect(detached).toBe(true);

  await using reattached = await connectSandbox(daytonaLike, first.id);
  await reattached.process("reattach-stop").stop({ graceMs: 0 });
  expect(staleStops).toBe(0);

  // Reattaching DURING an in-flight provider.close() must still drop the detached pre-close hook.
  let releaseClose!: () => void;

  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });

  let closeStarted!: () => void;

  const closeEntered = new Promise<void>((resolve) => {
    closeStarted = resolve;
  });

  let midDetached = false;
  let midStaleStops = 0;

  const midCloseProvider = {
    ...baseProvider,
    close: async () => {
      closeStarted();
      await closeGate;
      midDetached = true;
    },
    startProcess: async () => ({
      pid: 999_998,
      wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
      stop: async () => {
        midStaleStops++;

        if (midDetached) await new Promise(() => {});
      },
    }),
  };

  const midFirst = await createSandbox(midCloseProvider);
  await midFirst.start("sleep 60", { name: "mid-close-stop" });
  const closingFirst = midFirst.close();
  await closeEntered;

  await using midReattached = await connectSandbox(midCloseProvider, midFirst.id);
  releaseClose();
  await closingFirst;
  expect(midDetached).toBe(true);
  await midReattached.process("mid-close-stop").stop({ graceMs: 0 });
  expect(midStaleStops).toBe(0);

  // Providers without provider.close (like memory) keep live stream hooks across last close + reconnect.
  let memoryHandlerAborted = false;

  const mem = memory({
    handlers: {
      "hold-signal": async (ctx) => {
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            memoryHandlerAborted = true;
            resolve();

            return;
          }

          ctx.signal.addEventListener(
            "abort",
            () => {
              memoryHandlerAborted = true;
              resolve();
            },
            { once: true },
          );
        });

        return 143;
      },
    },
  });

  const memFirst = await createSandbox(mem);
  await memFirst.start("hold-signal", { name: "mem-svc" });
  await memFirst.close();

  await using memReattached = await connectSandbox(mem, memFirst.id);
  await memReattached.process("mem-svc").stop({ graceMs: 0 });
  expect(memoryHandlerAborted).toBe(true);

  // A start() already in flight when the last close() runs must not leave a detached hook installed.
  let releaseFlightStart!: () => void;

  const flightStartGate = new Promise<void>((resolve) => {
    releaseFlightStart = resolve;
  });

  let flightEntered!: () => void;

  const flightStarted = new Promise<void>((resolve) => {
    flightEntered = resolve;
  });

  let releaseFlightClose!: () => void;

  const flightCloseGate = new Promise<void>((resolve) => {
    releaseFlightClose = resolve;
  });

  let flightCloseEntered!: () => void;

  const flightCloseStarted = new Promise<void>((resolve) => {
    flightCloseEntered = resolve;
  });

  let flightDetached = false;
  let flightStaleStops = 0;

  const flightCloseProvider = {
    ...baseProvider,
    close: async () => {
      flightDetached = true;
      flightCloseEntered();
      await flightCloseGate;
    },
    startProcess: async () => {
      flightEntered();
      await flightStartGate;

      return {
        pid: 999_997,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          flightStaleStops++;

          if (flightDetached) await new Promise(() => {});
        },
      };
    },
  };

  const fBox = await createSandbox(flightCloseProvider);
  const pendingStart = fBox.start("sleep 60", { name: "inflight-close" });
  await flightStarted;

  const pendingClose = fBox.close();
  await flightCloseStarted;
  releaseFlightStart();
  await pendingStart;
  releaseFlightClose();
  await pendingClose;

  await using fReattached = await connectSandbox(flightCloseProvider, fBox.id);
  await fReattached.process("inflight-close").stop({ graceMs: 0 });
  expect(flightStaleStops).toBe(0);

  // Shell launch resolving AFTER the last close() completes must not falsely reject with
  // "aborted by stop()" and must not install a detached hook for a subsequent reattach.
  let releaseAfterStart!: () => void;

  const afterStartGate = new Promise<void>((resolve) => {
    releaseAfterStart = resolve;
  });

  let afterEntered!: () => void;

  const afterStarted = new Promise<void>((resolve) => {
    afterEntered = resolve;
  });

  let afterDetached = false;
  let afterStaleStops = 0;

  const afterCloseProvider = {
    ...baseProvider,
    close: async () => {
      afterDetached = true;
    },
    startProcess: async () => {
      afterEntered();
      await afterStartGate;

      return {
        pid: 999_996,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          afterStaleStops++;

          if (afterDetached) await new Promise(() => {});
        },
      };
    },
  };

  const aBox = await createSandbox(afterCloseProvider);
  const aPendingStart = aBox.start("sleep 60", { name: "after-close-resolve" });
  await afterStarted;
  await aBox.close();
  releaseAfterStart();
  await aPendingStart;

  await using aReattached = await connectSandbox(afterCloseProvider, aBox.id);
  await aReattached.process("after-close-resolve").stop({ graceMs: 0 });
  expect(afterStaleStops).toBe(0);

  // Stream launch resolving after last close() also skips installing a detached hook.
  let releaseStreamStart!: () => void;

  const streamStartGate = new Promise<void>((resolve) => {
    releaseStreamStart = resolve;
  });

  let streamEntered!: () => void;

  const streamStarted = new Promise<void>((resolve) => {
    streamEntered = resolve;
  });

  let streamDetached = false;
  let streamStaleStops = 0;
  const baseMem = memory();

  const streamCloseProvider = {
    ...baseMem,
    close: async () => {
      streamDetached = true;
    },
    startProcess: async () => {
      streamEntered();
      await streamStartGate;

      return {
        pid: 999_995,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          streamStaleStops++;

          if (streamDetached) await new Promise(() => {});
        },
      };
    },
  };

  const sBox = await createSandbox(streamCloseProvider);
  const sPendingStart = sBox.start("sleep 60", { name: "stream-after-close" });
  await streamStarted;
  await sBox.close();
  releaseStreamStart();
  await sPendingStart;

  await using sReattached = await connectSandbox(streamCloseProvider, sBox.id);
  await expect(
    sReattached.process("stream-after-close").stop({ graceMs: 0 }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });
  expect(streamStaleStops).toBe(0);

  // Stream launch paused in initial files.exists() during close() still captures the pre-close epoch
  // and does not retain a detached hook after reattach.
  let releaseExists!: () => void;

  const existsGate = new Promise<void>((resolve) => {
    releaseExists = resolve;
  });

  let existsEntered!: () => void;

  const existsHit = new Promise<void>((resolve) => {
    existsEntered = resolve;
  });

  let pausedDetached = false;
  let pausedStaleStops = 0;
  let blockFirstExists = true;

  const pausedStreamProvider = {
    ...baseMem,
    files: {
      ...baseMem.files,
      stat: async (id: string, path: string) => {
        if (blockFirstExists && path.endsWith("/paused-exists/spec.json")) {
          blockFirstExists = false;
          existsEntered();
          await existsGate;
        }

        return baseMem.files.stat(id, path);
      },
    },
    close: async () => {
      pausedDetached = true;
    },
    startProcess: async () => ({
      pid: 999_994,
      wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
      stop: async () => {
        pausedStaleStops++;

        if (pausedDetached) await new Promise(() => {});
      },
    }),
  };

  const pBox = await createSandbox(pausedStreamProvider);
  const pPendingStart = pBox.start("sleep 60", { name: "paused-exists" });
  await existsHit;
  await pBox.close();
  releaseExists();
  await pPendingStart;

  await using pReattached = await connectSandbox(pausedStreamProvider, pBox.id);
  await expect(pReattached.process("paused-exists").stop({ graceMs: 0 })).rejects.toMatchObject({
    code: "outcome_unknown",
  });
  expect(pausedStaleStops).toBe(0);

  // Stream launch paused in files.exists() resuming DURING an in-flight provider.close() must wait
  // for close() to commit and never let a reattached handle invoke the detached hook.
  let releaseMidExists!: () => void;

  const midExistsGate = new Promise<void>((resolve) => {
    releaseMidExists = resolve;
  });

  let midExistsEntered!: () => void;

  const midExistsHit = new Promise<void>((resolve) => {
    midExistsEntered = resolve;
  });

  let releaseMidClose2!: () => void;

  const midCloseGate2 = new Promise<void>((resolve) => {
    releaseMidClose2 = resolve;
  });

  let midCloseEntered2!: () => void;

  const midCloseHit2 = new Promise<void>((resolve) => {
    midCloseEntered2 = resolve;
  });

  let midExistsDetached = false;
  let midExistsStaleStops = 0;
  let blockMidExists = true;
  let midExistsStartEntered!: () => void;

  const midExistsStarted = new Promise<void>((resolve) => {
    midExistsStartEntered = resolve;
  });

  const midPausedStreamProvider = {
    ...baseMem,
    files: {
      ...baseMem.files,
      stat: async (id: string, path: string) => {
        if (blockMidExists && path.endsWith("/mid-paused-exists/spec.json")) {
          blockMidExists = false;
          midExistsEntered();
          await midExistsGate;
        }

        return baseMem.files.stat(id, path);
      },
    },
    close: async () => {
      midExistsDetached = true;
      midCloseEntered2();
      await midCloseGate2;
    },
    startProcess: async () => {
      midExistsStartEntered();

      return {
        pid: 999_993,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          midExistsStaleStops++;

          if (midExistsDetached) await new Promise(() => {});
        },
      };
    },
  };

  const mpBox = await createSandbox(midPausedStreamProvider);
  const mpPendingStart = mpBox.start("sleep 60", { name: "mid-paused-exists" });
  await midExistsHit;

  const mpPendingClose = mpBox.close();
  await midCloseHit2;
  releaseMidExists();
  await midExistsStarted;

  await using mpReattached = await connectSandbox(midPausedStreamProvider, mpBox.id);

  const mpStopCheck = expect(
    mpReattached.process("mid-paused-exists").stop({ graceMs: 0 }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  releaseMidClose2();
  await mpPendingClose;
  await mpPendingStart;
  await mpStopCheck;
  expect(midExistsStaleStops).toBe(0);

  // Shell startProcess whose hook is detached while PID stays 0 must reject stop() with
  // outcome_unknown and never falsely record exit 143 while the command is still alive.
  let zeroPidDetached = false;
  let zeroPidStaleStops = 0;

  const zeroPidProvider = {
    ...baseProvider,
    close: async () => {
      zeroPidDetached = true;
    },
    startProcess: async () => ({
      pid: 0,
      wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
      stop: async () => {
        zeroPidStaleStops++;

        if (zeroPidDetached) await new Promise(() => {});
      },
    }),
  };

  const zBox = await createSandbox(zeroPidProvider);
  await zBox.start("sleep 60", { name: "zero-pid-detached" });
  await zBox.close();

  await using zReattached = await connectSandbox(zeroPidProvider, zBox.id);
  await expect(zReattached.process("zero-pid-detached").stop({ graceMs: 0 })).rejects.toMatchObject(
    { code: "outcome_unknown" },
  );
  expect(zeroPidStaleStops).toBe(0);

  const zInfo = (await zReattached.processes()).find((item) => item.name === "zero-pid-detached");
  expect(zInfo?.status).toBe("running");
  expect(zInfo?.exitCode).toBeNull();

  // Shell startProcess whose hook is detached while launch is in flight AND PID is 0 must also
  // reject stop() with outcome_unknown rather than writing exit 143 while the command runs.
  let releaseZeroFlight!: () => void;

  const zeroFlightGate = new Promise<void>((resolve) => {
    releaseZeroFlight = resolve;
  });

  let zeroFlightEntered!: () => void;

  const zeroFlightHit = new Promise<void>((resolve) => {
    zeroFlightEntered = resolve;
  });

  let zeroFlightDetached = false;

  const zeroFlightProvider = {
    ...baseProvider,
    close: async () => {
      zeroFlightDetached = true;
    },
    startProcess: async () => {
      zeroFlightEntered();
      await zeroFlightGate;

      return {
        pid: 0,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          if (zeroFlightDetached) await new Promise(() => {});
        },
      };
    },
  };

  const zfBox = await createSandbox(zeroFlightProvider);
  const zfStart = zfBox.start("sleep 60", { name: "zero-flight-detached" });
  await zeroFlightHit;
  await zfBox.close();

  await using zfReattached = await connectSandbox(zeroFlightProvider, zfBox.id);

  const zfStopCheck = expect(
    zfReattached.process("zero-flight-detached").stop({ graceMs: 0 }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  const zfStartCheck = expect(zfStart).rejects.toMatchObject({ code: "outcome_unknown" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  releaseZeroFlight();
  await zfStartCheck;
  await zfStopCheck;

  const zfInfo = (await zfReattached.processes()).find(
    (item) => item.name === "zero-flight-detached",
  );

  expect(zfInfo?.status).toBe("running");
  expect(zfInfo?.exitCode).toBeNull();

  // A stream process that exits normally during stop() must resolve cleanly rather than throwing
  // outcome_unknown when exitRecorded deletes the native hook before stop() reads native.get().
  let resolveNormalExit!: (value: { exitCode: number | null; signal: string | null }) => void;

  const normalExitWait = new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolve) => {
      resolveNormalExit = resolve;
    },
  );

  let holdStopInfo = false;
  let releaseStopInfo!: () => void;

  const stopInfoGate = new Promise<void>((resolve) => {
    releaseStopInfo = resolve;
  });

  let stopInfoHitResolve!: () => void;

  const stopInfoHit = new Promise<void>((resolve) => {
    stopInfoHitResolve = resolve;
  });

  const normalExitStreamProvider = {
    ...baseMem,
    files: {
      ...baseMem.files,
      read: async (id: string, path: string) => {
        if (holdStopInfo && path.endsWith("/normal-exit-stream/spec.json")) {
          holdStopInfo = false;
          stopInfoHitResolve();
          await stopInfoGate;
        }

        return baseMem.files.read(id, path);
      },
    },
    startProcess: async () => ({
      pid: 999_992,
      wait: () => normalExitWait,
      stop: async () => {
        resolveNormalExit({ exitCode: 143, signal: "SIGTERM" });
      },
    }),
  };

  await using neBox = await createSandbox(normalExitStreamProvider);
  const neProc = await neBox.start("echo done", { name: "normal-exit-stream" });
  holdStopInfo = true;
  const neStop = neProc.stop({ graceMs: 0 });
  await stopInfoHit;
  resolveNormalExit({ exitCode: 0, signal: null });
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseStopInfo();
  await neStop;
  const neInfo = (await neBox.processes()).find((item) => item.name === "normal-exit-stream");
  expect(neInfo?.exitCode).toBe(0);
  expect(neProc.status).toBe("exited");

  // A detached shell launch stopped while in flight must never write PID outside the locked
  // launchId-verified stopOwnedScript, so a replacement launch's PID can never be overwritten.
  let singlePidWrites = 0;
  let releaseSingleFlight!: () => void;

  const singleFlightGate = new Promise<void>((resolve) => {
    releaseSingleFlight = resolve;
  });

  let singleFlightEntered!: () => void;

  const singleFlightHit = new Promise<void>((resolve) => {
    singleFlightEntered = resolve;
  });

  const singlePidProvider = {
    ...baseProvider,
    close: async () => {},
    files: {
      ...baseProvider.files,
      write: async (id: string, path: string, data: Uint8Array, options?: { mode?: number }) => {
        if (path.endsWith("/single-pid-write/pid")) singlePidWrites++;

        return baseProvider.files.write(id, path, data, options);
      },
    },
    startProcess: async () => {
      singleFlightEntered();
      await singleFlightGate;

      return {
        pid: 999_991,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const spBox = await createSandbox(singlePidProvider);
  const spStart = spBox.start("sleep 60", { name: "single-pid-write" });
  await singleFlightHit;
  await spBox.close();

  await using spReattached = await connectSandbox(singlePidProvider, spBox.id);
  const spStop = spReattached.process("single-pid-write").stop({ graceMs: 0 });
  const spStartCheck = expect(spStart).rejects.toMatchObject({ code: "aborted" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  releaseSingleFlight();
  await spStartCheck;
  await spStop;
  expect(singlePidWrites).toBe(0);

  // A delayed detached startProcess reply from launch A after launch B reused the name must not
  // overwrite launch B's PID record.
  let releaseDelayedA!: () => void;

  const delayedAGate = new Promise<void>((resolve) => {
    releaseDelayedA = resolve;
  });

  let delayedAHitResolve!: () => void;

  const delayedAHit = new Promise<void>((resolve) => {
    delayedAHitResolve = resolve;
  });

  let delayedCalls = 0;

  const delayedReplaceProvider = {
    ...baseProvider,
    close: async () => {},
    startProcess: async () => {
      delayedCalls++;

      if (delayedCalls === 1) {
        delayedAHitResolve();
        await delayedAGate;

        return {
          pid: 999_901,
          wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
          stop: async () => {},
        };
      }

      return {
        pid: 999_902,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const drBox = await createSandbox(delayedReplaceProvider);
  const drStartA = drBox.start("sleep 60", { name: "delayed-replace" });
  await delayedAHit;
  await drBox.close();

  // Launch A exits on guest, then launch B starts under the same name with PID 999902.
  await using drBoxB = await connectSandbox(delayedReplaceProvider, drBox.id);
  await drBoxB.files.write("/tmp/.sandbox-sdk/procs/delayed-replace/exit", "0");
  await drBoxB.start("sleep 60", { name: "delayed-replace" });
  expect((await drBoxB.files.read("/tmp/.sandbox-sdk/procs/delayed-replace/pid")).trim()).toBe(
    "999902",
  );

  // Now launch A's delayed startProcess reply returns with PID 999901; B's PID must stay 999902.
  const drStartACheck = expect(drStartA).rejects.toMatchObject({ code: "aborted" });
  releaseDelayedA();
  await drStartACheck;
  expect((await drBoxB.files.read("/tmp/.sandbox-sdk/procs/delayed-replace/pid")).trim()).toBe(
    "999902",
  );

  // restart() must balance activeStarts so a concurrent launch paused in initial spec lookup
  // keeps its live hook across close+reconnect.
  let releasePeerStat!: () => void;

  const peerStatGate = new Promise<void>((resolve) => {
    releasePeerStat = resolve;
  });

  let peerStatEntered!: () => void;

  const peerStatHit = new Promise<void>((resolve) => {
    peerStatEntered = resolve;
  });

  let blockPeerStat = true;
  let peerStopped = false;
  let restartCalls = 0;

  const restartBalanceProvider = {
    ...baseMem,
    files: {
      ...baseMem.files,
      stat: async (id: string, path: string) => {
        if (blockPeerStat && path.endsWith("/rb-peer/spec.json")) {
          blockPeerStat = false;
          peerStatEntered();
          await peerStatGate;
        }

        return baseMem.files.stat(id, path);
      },
    },
    startProcess: async (_id: string, input: { command: string }) => {
      if (input.command === "peer-cmd") {
        return {
          pid: 999_990,
          wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
          stop: async () => {
            peerStopped = true;
          },
        };
      }

      restartCalls++;

      return {
        pid: 999_980 + restartCalls,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const rbBox = await createSandbox(restartBalanceProvider);
  const rbMain = await rbBox.start("main-cmd", { name: "rb-main" });
  const rbPeer = rbBox.start("peer-cmd", { name: "rb-peer" });
  await peerStatHit;
  await rbMain.restart();
  await rbMain.stop({ graceMs: 0 });
  await rbBox.close();
  releasePeerStat();
  await rbPeer;

  await using rbReattached = await connectSandbox(restartBalanceProvider, rbBox.id);
  await rbReattached.process("rb-peer").stop({ graceMs: 0 });
  expect(peerStopped).toBe(true);

  // A stalled PID write on a live shell startProcess hook must not block stop() from invoking
  // the live hook immediately, and once resumed must not overwrite a replacement launch's PID.
  let releaseStalledPid!: () => void;

  const stalledPidGate = new Promise<void>((resolve) => {
    releaseStalledPid = resolve;
  });

  let stalledPidHitResolve!: () => void;

  const stalledPidHit = new Promise<void>((resolve) => {
    stalledPidHitResolve = resolve;
  });

  let stalledLiveStopped = false;
  let blockStalledPid = true;
  let stalledCalls = 0;

  const stalledPidProvider = {
    ...baseProvider,
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        blockStalledPid &&
        input.command.includes("/stalled-pid-live/pid") &&
        input.command.includes("999989")
      ) {
        blockStalledPid = false;
        stalledPidHitResolve();
        await stalledPidGate;
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      stalledCalls++;

      if (stalledCalls === 1) {
        return {
          pid: 999_989,
          wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
          stop: async () => {
            stalledLiveStopped = true;
          },
        };
      }

      return {
        pid: 999_988,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  await using stBox = await createSandbox(stalledPidProvider);
  const stStart = stBox.start("sleep 60", { name: "stalled-pid-live" });
  await stalledPidHit;
  await stBox.process("stalled-pid-live").stop({ graceMs: 0 });
  expect(stalledLiveStopped).toBe(true);

  // Start replacement B under the same name while A's PID write is still stalled.
  await stBox.start("sleep 60", { name: "stalled-pid-live" });
  expect((await stBox.files.read("/tmp/.sandbox-sdk/procs/stalled-pid-live/pid")).trim()).toBe(
    "999988",
  );

  // Releasing A's stalled PID write must NOT overwrite B's PID 999988.
  const stStartCheck = expect(stStart).rejects.toMatchObject({ code: "aborted" });
  releaseStalledPid();
  await stStartCheck;
  expect((await stBox.files.read("/tmp/.sandbox-sdk/procs/stalled-pid-live/pid")).trim()).toBe(
    "999988",
  );

  // Stop requested while detached writeOwnedPidScript is in flight must not invoke stale hook.
  let releaseDetachedPid!: () => void;

  const detachedPidGate = new Promise<void>((resolve) => {
    releaseDetachedPid = resolve;
  });

  let detachedPidHitResolve!: () => void;

  const detachedPidHit = new Promise<void>((resolve) => {
    detachedPidHitResolve = resolve;
  });

  let dpStaleStops = 0;
  let blockDetachedPid = true;

  const detachedPidStopProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        blockDetachedPid &&
        input.command.includes("/detached-pid-stop/pid") &&
        input.command.includes("999987")
      ) {
        blockDetachedPid = false;
        detachedPidHitResolve();
        await detachedPidGate;
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));

      return {
        pid: 999_987,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          dpStaleStops++;
        },
      };
    },
  };

  const dpBox = await createSandbox(detachedPidStopProvider);
  const dpStart = dpBox.start("sleep 60", { name: "detached-pid-stop" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await dpBox.close();
  await detachedPidHit;

  await using dpReattached = await connectSandbox(detachedPidStopProvider, dpBox.id);
  const dpStop = dpReattached.process("detached-pid-stop").stop({ graceMs: 0 });
  const dpStartCheck = expect(dpStart).rejects.toMatchObject({ code: "aborted" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseDetachedPid();
  await dpStartCheck;
  await dpStop;
  expect(dpStaleStops).toBe(0);

  // Transient detached stop exec failure must persist hook.pid so a retry stop() succeeds.
  let failDetachedStopOnce = true;
  let releaseRetryFlight!: () => void;

  const retryFlightGate = new Promise<void>((resolve) => {
    releaseRetryFlight = resolve;
  });

  let retryFlightHitResolve!: () => void;

  const retryFlightHit = new Promise<void>((resolve) => {
    retryFlightHitResolve = resolve;
  });

  const transientDetachedStopProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        failDetachedStopOnce &&
        input.command.includes("/retry-detached-stop/pid") &&
        input.command.includes("kill -TERM")
      ) {
        failDetachedStopOnce = false;
        throw new SandboxError("transient stop failure", { code: "unavailable" });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      retryFlightHitResolve();
      await retryFlightGate;

      return {
        pid: 999_986,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const tdBox = await createSandbox(transientDetachedStopProvider);
  const tdStart = tdBox.start("sleep 60", { name: "retry-detached-stop" });
  await retryFlightHit;
  await tdBox.close();

  await using tdReattached = await connectSandbox(transientDetachedStopProvider, tdBox.id);
  const tdFirstStop = tdReattached.process("retry-detached-stop").stop({ graceMs: 0 });
  const tdStartCheck = expect(tdStart).rejects.toMatchObject({ code: "outcome_unknown" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  releaseRetryFlight();
  await tdStartCheck;
  await tdFirstStop;
  expect(
    (await tdReattached.files.read("/tmp/.sandbox-sdk/procs/retry-detached-stop/pid")).trim(),
  ).toBe("999986");

  // Rejected detached PID write retains hook.pid so a subsequent stop() succeeds cleanly.
  let failDetachedPidWriteOnce = true;
  let releasePidWriteFlight!: () => void;

  const pidWriteFlightGate = new Promise<void>((resolve) => {
    releasePidWriteFlight = resolve;
  });

  let pidWriteFlightHitResolve!: () => void;

  const pidWriteFlightHit = new Promise<void>((resolve) => {
    pidWriteFlightHitResolve = resolve;
  });

  const rejectedDetachedPidProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        failDetachedPidWriteOnce &&
        input.command.includes("/rejected-detached-pid/pid") &&
        input.command.includes("999985")
      ) {
        failDetachedPidWriteOnce = false;
        throw new SandboxError("transient pid write failure", { code: "unavailable" });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      pidWriteFlightHitResolve();
      await pidWriteFlightGate;

      return {
        pid: 999_985,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const rdpBox = await createSandbox(rejectedDetachedPidProvider);
  const rdpStart = rdpBox.start("sleep 60", { name: "rejected-detached-pid" });
  await pidWriteFlightHit;
  await rdpBox.close();
  const rdpStartCheck = expect(rdpStart).rejects.toMatchObject({ code: "outcome_unknown" });
  releasePidWriteFlight();
  await rdpStartCheck;

  await using rdpReattached = await connectSandbox(rejectedDetachedPidProvider, rdpBox.id);
  await rdpReattached.process("rejected-detached-pid").stop({ graceMs: 0 });
  expect(
    (await rdpReattached.files.read("/tmp/.sandbox-sdk/procs/rejected-detached-pid/pid")).trim(),
  ).toBe("999985");

  // Timed-out detached stop retains hook.pid so a subsequent stop() succeeds cleanly.
  let timeoutDetachedStopOnce = true;
  let releaseTimeoutFlight!: () => void;

  const timeoutFlightGate = new Promise<void>((resolve) => {
    releaseTimeoutFlight = resolve;
  });

  let timeoutFlightHitResolve!: () => void;

  const timeoutFlightHit = new Promise<void>((resolve) => {
    timeoutFlightHitResolve = resolve;
  });

  const timeoutDetachedStopProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        timeoutDetachedStopOnce &&
        input.command.includes("/timeout-detached-stop/pid") &&
        input.command.includes("kill -TERM")
      ) {
        timeoutDetachedStopOnce = false;

        return { exitCode: 124, timedOut: true };
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      timeoutFlightHitResolve();
      await timeoutFlightGate;

      return {
        pid: 999_984,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const toBox = await createSandbox(timeoutDetachedStopProvider);
  const toStart = toBox.start("sleep 60", { name: "timeout-detached-stop" });
  await timeoutFlightHit;
  await toBox.close();

  await using toReattached = await connectSandbox(timeoutDetachedStopProvider, toBox.id);
  const toStop = toReattached.process("timeout-detached-stop").stop({ graceMs: 0 });
  const toStartCheck = expect(toStart).rejects.toMatchObject({ code: "outcome_unknown" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  releaseTimeoutFlight();
  await toStartCheck;
  await toStop;
  expect(
    (await toReattached.files.read("/tmp/.sandbox-sdk/procs/timeout-detached-stop/pid")).trim(),
  ).toBe("999984");

  // A grep error (exit >= 2) inside writeOwnedPidScript must fail start() instead of acting like exit 42.
  let grepErrStopped = false;

  const grepErrorProvider = {
    ...baseProvider,
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (input.command.includes("/grep-err-pid/pid") && input.command.includes("999983")) {
        return baseProvider.exec(id, {
          ...input,
          command: `grep() { return 2; }; ${input.command}`,
        });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => ({
      pid: 999_983,
      wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
      stop: async () => {
        grepErrStopped = true;
      },
    }),
  };

  await using geBox = await createSandbox(grepErrorProvider);
  await expect(geBox.start("sleep 60", { name: "grep-err-pid" })).rejects.toMatchObject({
    code: "provider",
  });
  expect(grepErrStopped).toBe(true);

  // A stop returning { exitCode: 0, timedOut: true } must keep the remembered fallback PID so
  // the retry stop() succeeds instead of failing with guest PID 0.
  let failPidForTimeoutRetry = true;
  let returnZeroTimedOutOnce = true;
  let releaseZeroToFlight!: () => void;

  const zeroToFlightGate = new Promise<void>((resolve) => {
    releaseZeroToFlight = resolve;
  });

  let zeroToFlightHitResolve!: () => void;

  const zeroToFlightHit = new Promise<void>((resolve) => {
    zeroToFlightHitResolve = resolve;
  });

  const zeroTimedOutProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        failPidForTimeoutRetry &&
        input.command.includes("/zero-timedout-stop/pid") &&
        input.command.includes("999982")
      ) {
        failPidForTimeoutRetry = false;
        throw new SandboxError("transient pid write failure", { code: "unavailable" });
      }

      if (
        returnZeroTimedOutOnce &&
        input.command.includes("/zero-timedout-stop/pid") &&
        input.command.includes("kill -TERM")
      ) {
        returnZeroTimedOutOnce = false;

        return { exitCode: 0, timedOut: true };
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      zeroToFlightHitResolve();
      await zeroToFlightGate;

      return {
        pid: 999_982,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const ztBox = await createSandbox(zeroTimedOutProvider);
  const ztStart = ztBox.start("sleep 60", { name: "zero-timedout-stop" });
  await zeroToFlightHit;
  await ztBox.close();
  const ztStartCheck = expect(ztStart).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseZeroToFlight();
  await ztStartCheck;

  await using ztReattached = await connectSandbox(zeroTimedOutProvider, ztBox.id);
  await expect(
    ztReattached.process("zero-timedout-stop").stop({ graceMs: 0 }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  // Retry succeeds using the retained fallback PID 999982.
  await ztReattached.process("zero-timedout-stop").stop({ graceMs: 0 });
  expect(
    (await ztReattached.files.read("/tmp/.sandbox-sdk/procs/zero-timedout-stop/pid")).trim(),
  ).toBe("999982");

  // Neither a delayed detached PID-write rejection from launch A, nor a delayed processes() read
  // of launch A, nor a torn info() read pairing A's exit with B's spec may overwrite or evict
  // launch B's fallback PID.
  let releaseStartA!: () => void;

  const startAGate = new Promise<void>((resolve) => {
    releaseStartA = resolve;
  });

  let startAHitResolve!: () => void;

  const startAHit = new Promise<void>((resolve) => {
    startAHitResolve = resolve;
  });

  let releaseDelayedRejectA!: () => void;

  const delayedRejectAGate = new Promise<void>((resolve) => {
    releaseDelayedRejectA = resolve;
  });

  let delayedRejectAHitResolve!: () => void;

  const delayedRejectAHit = new Promise<void>((resolve) => {
    delayedRejectAHitResolve = resolve;
  });

  let releaseStaleRead!: () => void;

  const staleReadGate = new Promise<void>((resolve) => {
    releaseStaleRead = resolve;
  });

  let staleReadHitResolve!: () => void;

  const staleReadHit = new Promise<void>((resolve) => {
    staleReadHitResolve = resolve;
  });

  let staleExitDoneResolve!: () => void;

  const staleExitDone = new Promise<void>((resolve) => {
    staleExitDoneResolve = resolve;
  });

  let releaseTornSpecRead!: () => void;

  const tornSpecGate = new Promise<void>((resolve) => {
    releaseTornSpecRead = resolve;
  });

  let tornSpecHitResolve!: () => void;

  const tornSpecHit = new Promise<void>((resolve) => {
    tornSpecHitResolve = resolve;
  });

  let tornExitDoneResolve!: () => void;

  const tornExitDone = new Promise<void>((resolve) => {
    tornExitDoneResolve = resolve;
  });

  let releaseStartB!: () => void;

  const startBGate = new Promise<void>((resolve) => {
    releaseStartB = resolve;
  });

  let startBHitResolve!: () => void;

  const startBHit = new Promise<void>((resolve) => {
    startBHitResolve = resolve;
  });

  let blockStaleSpecRead = false;
  let watchStaleExitRead = false;
  let blockTornSpecBeforeRead = false;
  let watchTornExitRead = false;
  let failPidBOnce = true;
  let raceCalls = 0;

  const fallbackRaceProvider = {
    ...baseProvider,
    close: async () => {},
    files: {
      ...baseProvider.files,
      read: async (id: string, path: string) => {
        if (blockTornSpecBeforeRead && path.endsWith("/fallback-race/spec.json")) {
          blockTornSpecBeforeRead = false;
          tornSpecHitResolve();
          await tornSpecGate;
        }

        const result = await baseProvider.files.read(id, path);

        if (watchStaleExitRead && path.endsWith("/fallback-race/exit")) {
          watchStaleExitRead = false;
          staleExitDoneResolve();
        } else if (watchTornExitRead && path.endsWith("/fallback-race/exit")) {
          watchTornExitRead = false;
          tornExitDoneResolve();
        }

        if (blockStaleSpecRead && path.endsWith("/fallback-race/spec.json")) {
          blockStaleSpecRead = false;
          staleReadHitResolve();
          await staleReadGate;
        }

        return result;
      },
    },
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (input.command.includes("/fallback-race/pid") && input.command.includes("999971")) {
        delayedRejectAHitResolve();
        await delayedRejectAGate;
        throw new SandboxError("delayed A pid write failed", { code: "unavailable" });
      }

      if (
        failPidBOnce &&
        input.command.includes("/fallback-race/pid") &&
        input.command.includes("999972")
      ) {
        failPidBOnce = false;
        throw new SandboxError("B pid write failed", { code: "unavailable" });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      raceCalls++;

      if (raceCalls === 1) {
        startAHitResolve();
        await startAGate;
      }

      if (raceCalls === 2) {
        startBHitResolve();
        await startBGate;
      }

      const pid = raceCalls === 1 ? 999_971 : 999_972;

      return {
        pid,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  // Detach A BEFORE A reaches writeOwnedPidScript so A genuinely hits the detached rememberKnownPid path.
  const frBoxA = await createSandbox(fallbackRaceProvider);
  const frStartA = frBoxA.start("sleep 60", { name: "fallback-race" });
  await startAHit;
  await frBoxA.close();
  releaseStartA();
  await delayedRejectAHit;

  // Start two readers while A has exited on disk:
  // 1) staleProcessesPromise pauses AFTER reading A's spec.
  // 2) tornProcessesPromise pauses BEFORE reading spec.json (while exitCode already read A's exit=0),
  //    so once released after B starts it pairs A's exit=0 with B's spec.json.
  const frBoxReader = await connectSandbox(fallbackRaceProvider, frBoxA.id);
  await frBoxReader.files.write("/tmp/.sandbox-sdk/procs/fallback-race/exit", "0");
  blockStaleSpecRead = true;
  watchStaleExitRead = true;
  const staleProcessesPromise = frBoxReader.processes();
  await Promise.all([staleReadHit, staleExitDone]);

  blockTornSpecBeforeRead = true;
  watchTornExitRead = true;
  const tornProcessesPromise = frBoxReader.processes();
  await Promise.all([tornSpecHit, tornExitDone]);

  // Start replacement B, close all handles so B's hook detaches, then fail B's PID write -> B caches 999972.
  const frBoxB = await connectSandbox(fallbackRaceProvider, frBoxA.id);
  const frStartB = frBoxB.start("sleep 60", { name: "fallback-race" });
  await startBHit;
  await frBoxReader.close();
  await frBoxB.close();
  const frStartBCheck = expect(frStartB).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseStartB();
  await frStartBCheck;

  // Now A's delayed detached PID rejection, the stale processes() read, AND the torn info() read all complete!
  const frStartACheck = expect(frStartA).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseDelayedRejectA();
  await frStartACheck;
  releaseStaleRead();
  await staleProcessesPromise;
  releaseTornSpecRead();
  await tornProcessesPromise;

  // Reattach and stop B: must still succeed with B's fallback PID 999972!
  await using frReattached = await connectSandbox(fallbackRaceProvider, frBoxA.id);
  await frReattached.process("fallback-race").stop({ graceMs: 0 });
  expect((await frReattached.files.read("/tmp/.sandbox-sdk/procs/fallback-race/pid")).trim()).toBe(
    "999972",
  );

  // A call stalled before recordSetupScript reaches the guest must allocate its generation
  // after setup succeeds, so it still caches its own fallback PID after an intervening launch exits.
  let releaseStalledSetup!: () => void;

  const stalledSetupGate = new Promise<void>((resolve) => {
    releaseStalledSetup = resolve;
  });

  let stalledSetupHitResolve!: () => void;

  const stalledSetupHit = new Promise<void>((resolve) => {
    stalledSetupHitResolve = resolve;
  });

  let releaseSetupOrderStartA!: () => void;

  const setupOrderStartAGate = new Promise<void>((resolve) => {
    releaseSetupOrderStartA = resolve;
  });

  let setupOrderStartAHitResolve!: () => void;

  const setupOrderStartAHit = new Promise<void>((resolve) => {
    setupOrderStartAHitResolve = resolve;
  });

  let releaseSetupOrderStartB!: () => void;

  const setupOrderStartBGate = new Promise<void>((resolve) => {
    releaseSetupOrderStartB = resolve;
  });

  let setupOrderStartBHitResolve!: () => void;

  const setupOrderStartBHit = new Promise<void>((resolve) => {
    setupOrderStartBHitResolve = resolve;
  });

  let setupOrderStarts = 0;
  let blockFirstSetup = true;
  let failSetupPidBOnce = true;
  let failSetupPidAOnce = true;

  const setupOrderProvider = {
    ...baseProvider,
    close: async () => {},
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        blockFirstSetup &&
        input.command.includes("/setup-order/spec.json") &&
        input.command.includes("base64 -d")
      ) {
        blockFirstSetup = false;
        stalledSetupHitResolve();
        await stalledSetupGate;
      }

      if (
        failSetupPidBOnce &&
        input.command.includes("/setup-order/pid") &&
        input.command.includes("999961")
      ) {
        failSetupPidBOnce = false;
        throw new SandboxError("B pid write failed", { code: "unavailable" });
      }

      if (
        failSetupPidAOnce &&
        input.command.includes("/setup-order/pid") &&
        input.command.includes("999962")
      ) {
        failSetupPidAOnce = false;
        throw new SandboxError("A pid write failed", { code: "unavailable" });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      setupOrderStarts++;

      if (setupOrderStarts === 1) {
        setupOrderStartBHitResolve();
        await setupOrderStartBGate;

        return {
          pid: 999_961,
          wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
          stop: async () => {},
        };
      }

      setupOrderStartAHitResolve();
      await setupOrderStartAGate;

      return {
        pid: 999_962,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const soBoxA = await createSandbox(setupOrderProvider);
  const soStartA = soBoxA.start("sleep 60", { name: "setup-order" });
  await stalledSetupHit;

  // Launch B overtakes A, detaches, fails PID write (caches 999961), and exits on guest.
  const soBoxB = await connectSandbox(setupOrderProvider, soBoxA.id);
  const soStartB = soBoxB.start("sleep 60", { name: "setup-order" });
  await setupOrderStartBHit;
  await soBoxB.close();
  await soBoxA.close();
  const soStartBCheck = expect(soStartB).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseSetupOrderStartB();
  await soStartBCheck;

  const soBoxExit = await connectSandbox(setupOrderProvider, soBoxA.id);
  await soBoxExit.files.write("/tmp/.sandbox-sdk/procs/setup-order/exit", "0");
  await soBoxExit.close();

  // Now A resumes setup, takes ownership, detaches, fails PID write -> must cache A's 999962.
  const soStartACheck = expect(soStartA).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseStalledSetup();
  await setupOrderStartAHit;
  releaseSetupOrderStartA();
  await soStartACheck;

  await using soReattached = await connectSandbox(setupOrderProvider, soBoxA.id);
  await soReattached.process("setup-order").stop({ graceMs: 0 });
  expect((await soReattached.files.read("/tmp/.sandbox-sdk/procs/setup-order/pid")).trim()).toBe(
    "999962",
  );

  // A delayed badCwd setup reply (even if its ownership read already saw A's spec.json before B
  // started) must not evict a replacement launch's cached fallback PID.
  let releaseBadCwdSpecRead!: () => void;

  const badCwdSpecReadGate = new Promise<void>((resolve) => {
    releaseBadCwdSpecRead = resolve;
  });

  let badCwdSpecReadHitResolve!: () => void;

  const badCwdSpecReadHit = new Promise<void>((resolve) => {
    badCwdSpecReadHitResolve = resolve;
  });

  let releaseBadCwdB!: () => void;

  const badCwdBGate = new Promise<void>((resolve) => {
    releaseBadCwdB = resolve;
  });

  let badCwdBHitResolve!: () => void;

  const badCwdBHit = new Promise<void>((resolve) => {
    badCwdBHitResolve = resolve;
  });

  let delayBadCwdSpecOnce = true;
  let failBadCwdPidBOnce = true;

  const badCwdRaceProvider = {
    ...baseProvider,
    close: async () => {},
    files: {
      ...baseProvider.files,
      read: async (id: string, path: string) => {
        const result = await baseProvider.files.read(id, path);

        if (delayBadCwdSpecOnce && path.endsWith("/badcwd-race/spec.json")) {
          delayBadCwdSpecOnce = false;
          badCwdSpecReadHitResolve();
          await badCwdSpecReadGate;
        }

        return result;
      },
    },
    exec: async (id: string, input: Parameters<typeof baseProvider.exec>[1]) => {
      if (
        failBadCwdPidBOnce &&
        input.command.includes("/badcwd-race/pid") &&
        input.command.includes("999955")
      ) {
        failBadCwdPidBOnce = false;
        throw new SandboxError("B pid write failed", { code: "unavailable" });
      }

      return baseProvider.exec(id, input);
    },
    startProcess: async () => {
      badCwdBHitResolve();
      await badCwdBGate;

      return {
        pid: 999_955,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  const bcBoxA = await createSandbox(badCwdRaceProvider);

  const bcStartA = bcBoxA.start("sleep 60", {
    name: "badcwd-race",
    cwd: "/definitely-missing-dir",
    ready: { log: /ready/ },
  });

  // Pause A's isStillOwned() AFTER it has already read A's spec.json!
  await badCwdSpecReadHit;

  // Replacement B launches cleanly, detaches, and fails PID write -> caches 999955.
  const bcBoxB = await connectSandbox(badCwdRaceProvider, bcBoxA.id);
  const bcStartB = bcBoxB.start("sleep 60", { name: "badcwd-race" });
  await badCwdBHit;
  await bcBoxB.files.write("/tmp/.sandbox-sdk/procs/badcwd-race/out.log", "Oready\n");
  await bcBoxB.close();
  await bcBoxA.close();
  const bcStartBCheck = expect(bcStartB).rejects.toMatchObject({ code: "outcome_unknown" });
  releaseBadCwdB();
  await bcStartBCheck;

  // Now A's delayed isStillOwned() returns true with A's stale spec.json; A must reject aborted
  // (never matching B's readiness log) and B's PID 999955 must survive!
  const bcStartACheck = expect(bcStartA).rejects.toMatchObject({ code: "aborted" });
  releaseBadCwdSpecRead();
  await bcStartACheck;

  await using bcReattached = await connectSandbox(badCwdRaceProvider, bcBoxA.id);
  await bcReattached.process("badcwd-race").stop({ graceMs: 0 });
  expect((await bcReattached.files.read("/tmp/.sandbox-sdk/procs/badcwd-race/pid")).trim()).toBe(
    "999955",
  );
}, 30_000);

test("readiness polling aborts when a replacement starts after polling has begun", async () => {
  // 1. Same-provider replacement while A's stale log reply (carrying A's failed exit status)
  // is delayed in flight: A must abort without overwriting B's running handle status.
  const base = await shellProvider();
  let releaseLogReply!: () => void;
  let logReplyHit!: () => void;
  let pausedOnce = false;

  const logReplyGate = new Promise<void>((resolve) => {
    releaseLogReply = resolve;
  });

  const logReplyPaused = new Promise<void>((resolve) => {
    logReplyHit = resolve;
  });

  const raceProvider: Provider = {
    ...base,
    exec: async (sandboxId, input) => {
      const isLogRead =
        input.command.includes("/tmp/.sandbox-sdk/procs/mid-ready") &&
        input.command.includes("printf '\\000'");

      let captured = "";

      const result = await base.exec(
        sandboxId,
        isLogRead
          ? {
              ...input,
              onChunk(chunk) {
                if (chunk.stream === "stdout") captured += chunk.text;
                input.onChunk(chunk);
              },
            }
          : input,
      );

      if (!pausedOnce && isLogRead && captured.includes(" 7\n")) {
        pausedOnce = true;
        logReplyHit();
        await logReplyGate;
      }

      return result;
    },
  };

  await using box = await createSandbox(raceProvider);

  const startA = box.start("while [ ! -f exit-a ]; do sleep 0.01; done; exit 7", {
    name: "mid-ready",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  while (box.process("mid-ready").status !== "running") {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  await box.files.write("exit-a", "1");
  await logReplyPaused;

  const procB = await box.start("printf 'ready\\n'; sleep 60", {
    name: "mid-ready",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  expect(procB.status).toBe("running");

  const startACheck = expect(startA).rejects.toMatchObject({ code: "aborted" });
  releaseLogReply();
  await startACheck;

  expect(procB.status).toBe("running");
  expect(procB.ready).toBe(true);
  await procB.stop({ graceMs: 0 });

  // 2. Cross-provider replacement (running + matching ready log) while A polls.
  const crossBase = await shellProvider();
  let releaseCrossLog!: () => void;
  let crossLogHit!: () => void;
  let crossPausedOnce = false;

  const crossLogGate = new Promise<void>((resolve) => {
    releaseCrossLog = resolve;
  });

  const crossLogPaused = new Promise<void>((resolve) => {
    crossLogHit = resolve;
  });

  const providerA: Provider = {
    ...crossBase,
    exec: async (sandboxId, input) => {
      if (
        !crossPausedOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/cross-ready") &&
        input.command.includes("printf '\\000'")
      ) {
        crossPausedOnce = true;
        crossLogHit();
        await crossLogGate;
      }

      return crossBase.exec(sandboxId, input);
    },
  };

  const providerB: Provider = { ...crossBase };
  await using boxA = await createSandbox(providerA);

  const crossStartA = boxA.start("sleep 60", {
    name: "cross-ready",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  await crossLogPaused;

  await using boxB = await connectSandbox(providerB, boxA.id);
  await boxB.process("cross-ready").stop({ graceMs: 0 });

  const crossProcB = await boxB.start("printf 'ready\\n'; sleep 60", {
    name: "cross-ready",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  const crossACheck = expect(crossStartA).rejects.toMatchObject({ code: "aborted" });
  releaseCrossLog();
  await crossACheck;

  expect(crossProcB.status).toBe("running");
  expect(crossProcB.ready).toBe(true);
  await crossProcB.stop({ graceMs: 0 });

  // 3. Cross-provider replacement that exits with its own exit code and logs while A polls:
  // A must reject with code "aborted", never "process_exited" with B's exit code/logs.
  const exitBase = await shellProvider();
  let releaseExitLog!: () => void;
  let exitLogHit!: () => void;
  let exitPausedOnce = false;

  const exitLogGate = new Promise<void>((resolve) => {
    releaseExitLog = resolve;
  });

  const exitLogPaused = new Promise<void>((resolve) => {
    exitLogHit = resolve;
  });

  const exitProviderA: Provider = {
    ...exitBase,
    exec: async (sandboxId, input) => {
      if (
        !exitPausedOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/cross-exit") &&
        input.command.includes("printf '\\000'")
      ) {
        exitPausedOnce = true;
        exitLogHit();
        await exitLogGate;
      }

      return exitBase.exec(sandboxId, input);
    },
  };

  const exitProviderB: Provider = { ...exitBase };
  await using exitBoxA = await createSandbox(exitProviderA);

  const exitStartA = exitBoxA.start("sleep 60", {
    name: "cross-exit",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  await exitLogPaused;

  await using exitBoxB = await connectSandbox(exitProviderB, exitBoxA.id);
  await exitBoxB.process("cross-exit").stop({ graceMs: 0 });
  const exitProcB = await exitBoxB.start("printf 'B crash\\n'; exit 7", { name: "cross-exit" });
  expect((await exitProcB.wait()).exitCode).toBe(7);

  const exitACheck = expect(exitStartA).rejects.toMatchObject({ code: "aborted" });
  releaseExitLog();
  await exitACheck;

  // 4. Delayed "running" log reply cannot undo a completed shell stop().
  const stopBase = await shellProvider();
  let releaseRunningLog!: () => void;
  let runningLogHit!: () => void;
  let runningLogPausedOnce = false;

  const runningLogGate = new Promise<void>((resolve) => {
    releaseRunningLog = resolve;
  });

  const runningLogPaused = new Promise<void>((resolve) => {
    runningLogHit = resolve;
  });

  const stopRaceProvider: Provider = {
    ...stopBase,
    exec: async (sandboxId, input) => {
      const result = await stopBase.exec(sandboxId, input);

      if (
        !runningLogPausedOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/stop-log-race") &&
        input.command.includes("printf '\\000'")
      ) {
        runningLogPausedOnce = true;
        runningLogHit();
        await runningLogGate;
      }

      return result;
    },
  };

  await using stopBox = await createSandbox(stopRaceProvider);
  const stopProc = await stopBox.start("sleep 60", { name: "stop-log-race" });
  const staleLogs = stopProc.logs();
  await runningLogPaused;

  await stopProc.stop({ graceMs: 0 });
  expect(stopProc.status).toBe("exited");

  releaseRunningLog();
  await staleLogs;
  expect(stopProc.status).toBe("exited");

  // 5. wait() seeing A's exit file just before replacement B starts must keep waiting for B
  // rather than resolving with { exitCode: null, signal: null } while B is running.
  const waitBase = await shellProvider();
  let releaseWaitExists!: () => void;
  let waitExistsHit!: () => void;
  let armWaitPause = false;
  let waitPausedOnce = false;

  const waitExistsGate = new Promise<void>((resolve) => {
    releaseWaitExists = resolve;
  });

  const waitExistsPaused = new Promise<void>((resolve) => {
    waitExistsHit = resolve;
  });

  const waitRaceProvider: Provider = {
    ...waitBase,
    files: {
      ...waitBase.files,
      stat: async (sandboxId, path) => {
        const info = await waitBase.files.stat(sandboxId, path);

        if (armWaitPause && !waitPausedOnce && path === "/tmp/.sandbox-sdk/procs/wait-race/exit") {
          waitPausedOnce = true;
          waitExistsHit();
          await waitExistsGate;
        }

        return info;
      },
    },
  };

  await using waitBox = await createSandbox(waitRaceProvider);
  await waitBox.start("exit 3", { name: "wait-race" });

  while (!(await waitBox.files.exists("/tmp/.sandbox-sdk/procs/wait-race/exit"))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  armWaitPause = true;
  const waitPromise = waitBox.process("wait-race").wait({ timeoutMs: 5_000 });
  await waitExistsPaused;

  await waitBox.start("while [ ! -f exit-wait-b ]; do sleep 0.01; done; exit 9", {
    name: "wait-race",
  });

  let settledEarly = false;
  void waitPromise.then(() => {
    settledEarly = true;
  });

  releaseWaitExists();
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(settledEarly).toBe(false);

  await waitBox.files.write("exit-wait-b", "1");
  expect(await waitPromise).toEqual({ exitCode: 9, signal: null });

  // 6. Transient readiness ownership verification error surfaces outcome_unknown (not aborted).
  const errBase = await shellProvider();
  let failCheckOnce = true;

  const errProvider: Provider = {
    ...errBase,
    exec: async (sandboxId, input) => {
      if (
        failCheckOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/spec-err/spec.json") &&
        input.command.includes("printf 'exited'")
      ) {
        failCheckOnce = false;
        throw new SandboxError("transient ownership check error", { code: "provider" });
      }

      return errBase.exec(sandboxId, input);
    },
  };

  await using errBox = await createSandbox(errProvider);

  await expect(
    errBox.start("printf 'ready\\n'; sleep 60", {
      name: "spec-err",
      ready: { log: /ready/ },
      readyTimeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  await errBox.process("spec-err").stop({ graceMs: 0 });

  // 7. If a process exits while readiness ownership verification is pending, start()
  // must reject with process_exited rather than publishing ready: true for a dead process.
  const deadBase = await shellProvider();
  let releaseDeadCheck!: () => void;
  let deadCheckHit!: () => void;
  let deadPausedOnce = false;

  const deadCheckGate = new Promise<void>((resolve) => {
    releaseDeadCheck = resolve;
  });

  const deadCheckPaused = new Promise<void>((resolve) => {
    deadCheckHit = resolve;
  });

  const deadProvider: Provider = {
    ...deadBase,
    exec: async (sandboxId, input) => {
      if (
        !deadPausedOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/dead-ready/spec.json") &&
        input.command.includes("printf 'exited'")
      ) {
        deadPausedOnce = true;
        deadCheckHit();
        await deadCheckGate;
      }

      return deadBase.exec(sandboxId, input);
    },
  };

  await using deadBox = await createSandbox(deadProvider);

  const deadStart = deadBox.start(
    "printf 'ready\\n'; while [ ! -f kill-dead ]; do sleep 0.01; done; exit 11",
    {
      name: "dead-ready",
      ready: { log: /ready/ },
      readyTimeoutMs: 5_000,
    },
  );

  await deadCheckPaused;
  await deadBox.files.write("kill-dead", "1");

  while (!(await deadBox.files.exists("/tmp/.sandbox-sdk/procs/dead-ready/exit"))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const deadCheck = expect(deadStart).rejects.toMatchObject({ code: "process_exited" });
  releaseDeadCheck();
  await deadCheck;
}, 30_000);

test("readiness ownership handles overlapping log replies, cross-client port replacement, failed stat, and malformed spec bytes", async () => {
  // 1. An older "running" log reply resolving BEFORE a newer "failed" log reply must not
  // suppress the newer "failed" status update.
  const orderBase = await shellProvider();
  let releaseSecondLog!: () => void;
  let secondLogHit!: () => void;
  let logCalls = 0;

  const secondLogGate = new Promise<void>((resolve) => {
    releaseSecondLog = resolve;
  });

  const secondLogPaused = new Promise<void>((resolve) => {
    secondLogHit = resolve;
  });

  const orderProvider: Provider = {
    ...orderBase,
    exec: async (sandboxId, input) => {
      const isLog =
        input.command.includes("/tmp/.sandbox-sdk/procs/obs-order") &&
        input.command.includes("printf '\\000'");

      if (!isLog) return orderBase.exec(sandboxId, input);
      logCalls++;

      if (logCalls === 1) {
        return orderBase.exec(sandboxId, input);
      }

      const result = await orderBase.exec(sandboxId, input);

      if (logCalls === 2) {
        secondLogHit();
        await secondLogGate;
      }

      return result;
    },
  };

  await using orderBox = await createSandbox(orderProvider);

  const orderProc = await orderBox.start("while [ ! -f fail-obs ]; do sleep 0.01; done; exit 7", {
    name: "obs-order",
  });

  // Start call 1 while running (will resolve first), then exit and start call 2 (paused).
  let releaseFirstLog!: () => void;
  let firstLogHit!: () => void;

  const firstLogGate = new Promise<void>((resolve) => {
    releaseFirstLog = resolve;
  });

  const firstLogPaused = new Promise<void>((resolve) => {
    firstLogHit = resolve;
  });

  const origExec = orderProvider.exec;

  orderProvider.exec = async (sandboxId, input) => {
    const isLog =
      input.command.includes("/tmp/.sandbox-sdk/procs/obs-order") &&
      input.command.includes("printf '\\000'");

    if (isLog && logCalls === 0) {
      logCalls++;
      const res = await orderBase.exec(sandboxId, input);
      firstLogHit();
      await firstLogGate;

      return res;
    }

    return origExec(sandboxId, input);
  };

  const firstLogs = orderProc.logs();
  await firstLogPaused;

  await orderBox.files.write("fail-obs", "1");

  while (!(await orderBox.files.exists("/tmp/.sandbox-sdk/procs/obs-order/exit"))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const secondLogs = orderProc.logs();
  await secondLogPaused;

  // Release call 1 ("running") FIRST, then call 2 ("failed"): final status MUST be "failed".
  releaseFirstLog();
  await firstLogs;
  expect(orderProc.status).toBe("running");

  releaseSecondLog();
  await secondLogs;
  expect(orderProc.status).toBe("failed");

  // 2. Cross-client replacement during final port readiness check rejects original launch aborted.
  const portBase = await shellProvider();
  let releasePortCheck!: () => void;
  let portCheckHit!: () => void;
  let portPausedOnce = false;

  const portCheckGate = new Promise<void>((resolve) => {
    releasePortCheck = resolve;
  });

  const portCheckPaused = new Promise<void>((resolve) => {
    portCheckHit = resolve;
  });

  const portProviderA: Provider = {
    ...portBase,
    previewMode: "placeholder",
    exec: async (sandboxId, input) => {
      if (
        !portPausedOnce &&
        input.command.includes("/tmp/.sandbox-sdk/procs/port-race/spec.json") &&
        input.command.includes("printf 'exited'")
      ) {
        portPausedOnce = true;
        portCheckHit();
        await portCheckGate;
      }

      return portBase.exec(sandboxId, input);
    },
  };

  const portProviderB: Provider = { ...portBase, previewMode: "placeholder" };
  await using portBoxA = await createSandbox(portProviderA);

  const portStartA = portBoxA.start("sleep 60", {
    name: "port-race",
    ready: { port: 3000 },
    readyTimeoutMs: 5_000,
  });

  await portCheckPaused;

  await using portBoxB = await connectSandbox(portProviderB, portBoxA.id);
  await portBoxB.process("port-race").stop({ graceMs: 0 });
  const portProcB = await portBoxB.start("sleep 60", { name: "port-race", ready: { port: 3000 } });

  const portCheckA = expect(portStartA).rejects.toMatchObject({ code: "aborted" });
  releasePortCheck();
  await portCheckA;

  expect(portProcB.status).toBe("running");
  await portProcB.stop({ graceMs: 0 });

  // 3. Stream mode: failed ownership read followed by failed stat returns outcome_unknown (not
  // provider), and malformed "aborted" spec bytes return outcome_unknown without stopping hook.
  const streamBase1 = memory();
  let armSpecFail1 = false;
  let failStat1 = false;

  const streamErrProvider: Provider = {
    ...streamBase1,
    processMode: "stream",
    files: {
      ...streamBase1.files,
      readRange: async (sandboxId, path, range) => {
        const bytes = await streamBase1.files.readRange!(sandboxId, path, range);

        if (
          path === "/tmp/.sandbox-sdk/procs/stat-fail/out.log" &&
          new TextDecoder().decode(bytes).includes("ready")
        )
          armSpecFail1 = true;

        return bytes;
      },
      read: async (sandboxId, path) => {
        if (armSpecFail1 && path === "/tmp/.sandbox-sdk/procs/stat-fail/spec.json") {
          armSpecFail1 = false;
          failStat1 = true;
          throw new SandboxError("transient read", { code: "provider" });
        }

        return streamBase1.files.read(sandboxId, path);
      },
      stat: async (sandboxId, path) => {
        if (failStat1 && path === "/tmp/.sandbox-sdk/procs/stat-fail/spec.json") {
          failStat1 = false;
          throw new SandboxError("transient stat", { code: "provider" });
        }

        return streamBase1.files.stat(sandboxId, path);
      },
    },
    startProcess: async (_sandboxId, input) => {
      input.onChunk({ stream: "stdout", text: "ready\n" });

      return {
        pid: 2001,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  await using streamErrBox = await createSandbox(streamErrProvider);

  await expect(
    streamErrBox.start("sleep 60", {
      name: "stat-fail",
      ready: { log: /ready/ },
      readyTimeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  await streamErrBox.process("stat-fail").stop({ graceMs: 0 });

  const streamBase2 = memory();
  let armMalformed2 = false;
  let stoppedMalformed = false;

  const malformedProvider: Provider = {
    ...streamBase2,
    processMode: "stream",
    files: {
      ...streamBase2.files,
      readRange: async (sandboxId, path, range) => {
        const bytes = await streamBase2.files.readRange!(sandboxId, path, range);

        if (
          path === "/tmp/.sandbox-sdk/procs/malformed-spec/out.log" &&
          new TextDecoder().decode(bytes).includes("ready")
        )
          armMalformed2 = true;

        return bytes;
      },
      read: async (sandboxId, path) => {
        if (armMalformed2 && path === "/tmp/.sandbox-sdk/procs/malformed-spec/spec.json") {
          armMalformed2 = false;

          return new TextEncoder().encode("aborted");
        }

        return streamBase2.files.read(sandboxId, path);
      },
    },
    startProcess: async (_sandboxId, input) => {
      input.onChunk({ stream: "stdout", text: "ready\n" });

      return {
        pid: 2002,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          stoppedMalformed = true;
        },
      };
    },
  };

  await using malformedBox = await createSandbox(malformedProvider);

  await expect(
    malformedBox.start("sleep 60", {
      name: "malformed-spec",
      ready: { log: /ready/ },
      readyTimeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: "outcome_unknown" });

  expect(stoppedMalformed).toBe(false);
}, 30_000);

test("stream exit during ownership read, shell JSON validation, out-of-order log execution, and abort during isAbsent", async () => {
  // 1. Stream readiness: exit file written during ownership read while monitor is pending
  // must reject with process_exited rather than publishing ready: true.
  const streamExitBase = memory();
  let armExitWrite = false;

  const streamExitProvider: Provider = {
    ...streamExitBase,
    processMode: "stream",
    files: {
      ...streamExitBase.files,
      readRange: async (sandboxId, path, range) => {
        const bytes = await streamExitBase.files.readRange!(sandboxId, path, range);

        if (
          path === "/tmp/.sandbox-sdk/procs/stream-exit-race/out.log" &&
          new TextDecoder().decode(bytes).includes("ready")
        )
          armExitWrite = true;

        return bytes;
      },
      read: async (sandboxId, path) => {
        if (armExitWrite && path === "/tmp/.sandbox-sdk/procs/stream-exit-race/spec.json") {
          armExitWrite = false;
          await streamExitBase.files.write(
            sandboxId,
            "/tmp/.sandbox-sdk/procs/stream-exit-race/exit",
            new TextEncoder().encode("7"),
          );
        }

        return streamExitBase.files.read(sandboxId, path);
      },
    },
    startProcess: async (_sandboxId, input) => {
      input.onChunk({ stream: "stdout", text: "ready\n" });

      return {
        pid: 3001,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  await using streamExitBox = await createSandbox(streamExitProvider);

  await expect(
    streamExitBox.start("sleep 60", {
      name: "stream-exit-race",
      ready: { log: /ready/ },
      readyTimeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: "process_exited" });

  // 2. Shell locked check parses real JSON: truncated JSON with own or foreign launchId returns
  // outcome_unknown (never ready or aborted), while whitespace-formatted valid JSON succeeds.
  const jsonBase = await shellProvider();
  let jsonMode: "truncate-own" | "truncate-other" | "whitespace" = "truncate-own";
  let savedSpecBytes: Uint8Array | undefined;

  const jsonProvider: Provider = {
    ...jsonBase,
    exec: async (sandboxId, input) => {
      if (
        input.command.includes("/tmp/.sandbox-sdk/procs/json-check/spec.json") &&
        input.command.includes("printf 'exited'")
      ) {
        const raw = await jsonBase.files.read(
          sandboxId,
          "/tmp/.sandbox-sdk/procs/json-check/spec.json",
        );

        savedSpecBytes = raw;
        const parsed = JSON.parse(new TextDecoder().decode(raw));

        if (jsonMode === "truncate-own") {
          await jsonBase.files.write(
            sandboxId,
            "/tmp/.sandbox-sdk/procs/json-check/spec.json",
            new TextEncoder().encode(`{"launchId":"${parsed.launchId}"`),
          );
        } else if (jsonMode === "truncate-other") {
          await jsonBase.files.write(
            sandboxId,
            "/tmp/.sandbox-sdk/procs/json-check/spec.json",
            new TextEncoder().encode(`{"launchId":"other-launch"`),
          );
        } else {
          // Include a newline after the colon to verify multi-line JSON formatting works for stop().
          const multiline = JSON.stringify(parsed, null, 2).replace(
            '"launchId": ',
            '"launchId":\n  ',
          );

          await jsonBase.files.write(
            sandboxId,
            "/tmp/.sandbox-sdk/procs/json-check/spec.json",
            new TextEncoder().encode(multiline),
          );
        }
      }

      return jsonBase.exec(sandboxId, input);
    },
  };

  await using jsonBox = await createSandbox(jsonProvider);

  for (const mode of ["truncate-own", "truncate-other"] as const) {
    jsonMode = mode;
    savedSpecBytes = undefined;

    try {
      await expect(
        jsonBox.start("printf 'ready\\n'; sleep 60", {
          name: "json-check",
          ready: { log: /ready/ },
          readyTimeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
    } finally {
      if (savedSpecBytes) {
        await jsonBox.files.write("/tmp/.sandbox-sdk/procs/json-check/spec.json", savedSpecBytes);
      }

      await jsonBox.process("json-check").stop({ graceMs: 0 });
    }
  }

  jsonMode = "whitespace";

  const wsProc = await jsonBox.start("printf 'ready\\n'; sleep 60", {
    name: "json-check",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
  });

  expect(wsProc.ready).toBe(true);
  await wsProc.stop({ graceMs: 0 });
  expect(await jsonBox.files.exists("/tmp/.sandbox-sdk/procs/json-check/exit")).toBe(true);

  // 3. Out-of-order execution of overlapping proc.logs(): request A starts first but waits before
  // executing; request B executes while running and holds its reply; process exits 7; A executes
  // and sets "failed"; releasing B's older "running" snapshot must keep status "failed", while a
  // cross-client replacement (new launchId) can still move status back to "running".
  const oooBase = await shellProvider();
  let oooCall = 0;
  let releaseReqA!: () => void;
  let reqAHit!: () => void;
  let releaseReqB!: () => void;
  let reqBHit!: () => void;

  const reqAGate = new Promise<void>((resolve) => {
    releaseReqA = resolve;
  });

  const reqAPaused = new Promise<void>((resolve) => {
    reqAHit = resolve;
  });

  const reqBGate = new Promise<void>((resolve) => {
    releaseReqB = resolve;
  });

  const reqBPaused = new Promise<void>((resolve) => {
    reqBHit = resolve;
  });

  const oooProviderA: Provider = {
    ...oooBase,
    exec: async (sandboxId, input) => {
      const isLog =
        input.command.includes("/tmp/.sandbox-sdk/procs/ooo-logs") &&
        input.command.includes("printf '\\000'");

      if (!isLog) return oooBase.exec(sandboxId, input);
      oooCall++;

      if (oooCall === 1) {
        reqAHit();
        await reqAGate;

        return oooBase.exec(sandboxId, input);
      }

      if (oooCall === 2) {
        const res = await oooBase.exec(sandboxId, input);
        reqBHit();
        await reqBGate;

        return res;
      }

      return oooBase.exec(sandboxId, input);
    },
  };

  const oooProviderB: Provider = { ...oooBase };
  await using oooBoxA = await createSandbox(oooProviderA);

  const oooProc = await oooBoxA.start("while [ ! -f exit-ooo ]; do sleep 0.01; done; exit 7", {
    name: "ooo-logs",
  });

  const reqA = oooProc.logs();
  await reqAPaused;

  const reqB = oooProc.logs();
  await reqBPaused;

  await oooBoxA.files.write("exit-ooo", "1");

  while (!(await oooBoxA.files.exists("/tmp/.sandbox-sdk/procs/ooo-logs/exit"))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  releaseReqA();
  await reqA;
  expect(oooProc.status).toBe("failed");

  releaseReqB();
  await reqB;
  expect(oooProc.status).toBe("failed");

  await using oooBoxB = await connectSandbox(oooProviderB, oooBoxA.id);
  const oooRepl = await oooBoxB.start("sleep 60", { name: "ooo-logs" });
  await oooProc.logs();
  expect(oooProc.status).toBe("running");
  await oooRepl.stop({ graceMs: 0 });

  // 4. Stream mode: if startSignal aborts while isAbsent() awaits stat after a failed spec read,
  // abortOwned() must stop the launched process and reject with code "aborted".
  const cancelBase = memory();
  let armCancelFail = false;
  let failCancelStat = false;
  let cancelStatHit!: () => void;
  let releaseCancelStat!: () => void;
  let cancelHookStopped = false;

  const cancelStatPaused = new Promise<void>((resolve) => {
    cancelStatHit = resolve;
  });

  const cancelStatGate = new Promise<void>((resolve) => {
    releaseCancelStat = resolve;
  });

  const cancelProvider: Provider = {
    ...cancelBase,
    processMode: "stream",
    files: {
      ...cancelBase.files,
      readRange: async (sandboxId, path, range) => {
        const bytes = await cancelBase.files.readRange!(sandboxId, path, range);

        if (
          path === "/tmp/.sandbox-sdk/procs/cancel-absent/out.log" &&
          new TextDecoder().decode(bytes).includes("ready")
        )
          armCancelFail = true;

        return bytes;
      },
      read: async (sandboxId, path) => {
        if (armCancelFail && path === "/tmp/.sandbox-sdk/procs/cancel-absent/spec.json") {
          armCancelFail = false;
          failCancelStat = true;
          throw new SandboxError("transient read", { code: "provider" });
        }

        return cancelBase.files.read(sandboxId, path);
      },
      stat: async (sandboxId, path) => {
        if (failCancelStat && path === "/tmp/.sandbox-sdk/procs/cancel-absent/spec.json") {
          failCancelStat = false;
          cancelStatHit();
          await cancelStatGate;
        }

        return cancelBase.files.stat(sandboxId, path);
      },
    },
    startProcess: async (_sandboxId, input) => {
      input.onChunk({ stream: "stdout", text: "ready\n" });

      return {
        pid: 3002,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          cancelHookStopped = true;
        },
      };
    },
  };

  await using cancelBox = await createSandbox(cancelProvider);
  const ac = new AbortController();

  const cancelStart = cancelBox.start("sleep 60", {
    name: "cancel-absent",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
    signal: ac.signal,
  });

  await cancelStatPaused;
  const cancelCheck = expect(cancelStart).rejects.toMatchObject({ code: "aborted" });
  ac.abort();
  await cancelCheck;
  releaseCancelStat();
  expect(cancelHookStopped).toBe(true);

  // 5. Stream mode: if abortOwned() fails to stop the hook after aborting during isAbsent(),
  // start() must surface outcome_unknown rather than swallowing it as aborted.
  const failStopBase = memory();
  let armFailStop = false;
  let pauseFailStat = false;
  let failStatHit!: () => void;
  let releaseFailStat!: () => void;

  const failStatPaused = new Promise<void>((resolve) => {
    failStatHit = resolve;
  });

  const failStatGate = new Promise<void>((resolve) => {
    releaseFailStat = resolve;
  });

  const failStopProvider: Provider = {
    ...failStopBase,
    processMode: "stream",
    files: {
      ...failStopBase.files,
      readRange: async (sandboxId, path, range) => {
        const bytes = await failStopBase.files.readRange!(sandboxId, path, range);

        if (
          path === "/tmp/.sandbox-sdk/procs/cancel-fail-stop/out.log" &&
          new TextDecoder().decode(bytes).includes("ready")
        )
          armFailStop = true;

        return bytes;
      },
      read: async (sandboxId, path) => {
        if (armFailStop && path === "/tmp/.sandbox-sdk/procs/cancel-fail-stop/spec.json") {
          armFailStop = false;
          pauseFailStat = true;
          throw new SandboxError("transient read", { code: "provider" });
        }

        return failStopBase.files.read(sandboxId, path);
      },
      stat: async (sandboxId, path) => {
        if (pauseFailStat && path === "/tmp/.sandbox-sdk/procs/cancel-fail-stop/spec.json") {
          pauseFailStat = false;
          failStatHit();
          await failStatGate;
        }

        return failStopBase.files.stat(sandboxId, path);
      },
    },
    startProcess: async (_sandboxId, input) => {
      input.onChunk({ stream: "stdout", text: "ready\n" });

      return {
        pid: 3003,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {
          throw new Error("stop transport down");
        },
      };
    },
  };

  await using failStopBox = await createSandbox(failStopProvider);
  const failAc = new AbortController();

  const failStopStart = failStopBox.start("sleep 60", {
    name: "cancel-fail-stop",
    ready: { log: /ready/ },
    readyTimeoutMs: 5_000,
    signal: failAc.signal,
  });

  await failStatPaused;
  const failStopCheck = expect(failStopStart).rejects.toMatchObject({ code: "outcome_unknown" });
  failAc.abort();
  await failStopCheck;
  releaseFailStat();

  // 6. Stream mode: a torn concurrent logs() (on a separate attached handle or same client)
  // whose predecessor exit reply arrives AFTER replacement B has finished starting must not leave
  // the handle stuck at "failed" on subsequent fresh logs() calls.
  const tearBase = memory();
  let tearLaunches = 0;
  let releaseExitRemove!: () => void;
  let exitRemoveHit!: () => void;
  let pauseExitRemove = false;
  let releaseDelayedExitRead!: () => void;
  let delayedExitReadHit!: () => void;
  let pauseDelayedExitRead = false;

  const exitRemoveGate = new Promise<void>((resolve) => {
    releaseExitRemove = resolve;
  });

  const exitRemovePaused = new Promise<void>((resolve) => {
    exitRemoveHit = resolve;
  });

  const delayedExitReadGate = new Promise<void>((resolve) => {
    releaseDelayedExitRead = resolve;
  });

  const delayedExitReadPaused = new Promise<void>((resolve) => {
    delayedExitReadHit = resolve;
  });

  const tearProvider: Provider = {
    ...tearBase,
    processMode: "stream",
    files: {
      ...tearBase.files,
      read: async (sandboxId, path) => {
        const result = await tearBase.files.read(sandboxId, path);

        if (pauseDelayedExitRead && path === "/tmp/.sandbox-sdk/procs/stream-tear/exit") {
          pauseDelayedExitRead = false;
          delayedExitReadHit();
          await delayedExitReadGate;
        }

        return result;
      },
      remove: async (sandboxId, path, options) => {
        if (pauseExitRemove && path === "/tmp/.sandbox-sdk/procs/stream-tear/exit") {
          pauseExitRemove = false;
          exitRemoveHit();
          await exitRemoveGate;
        }

        return tearBase.files.remove(sandboxId, path, options);
      },
    },
    startProcess: async () => {
      tearLaunches++;

      return {
        pid: 4000 + tearLaunches,
        wait: () => new Promise<{ exitCode: number | null; signal: string | null }>(() => {}),
        stop: async () => {},
      };
    },
  };

  // Separate provider instance sharing the same underlying store simulates a cross-client
  // connected handle whose logs() reads replacement B's spec.json and predecessor A's exit.
  const tearWatcherProvider: Provider = {
    ...tearProvider,
  };

  await using tearBox = await createSandbox(tearProvider);
  await using tearWatcher = await connectSandbox(tearWatcherProvider, tearBox.id);
  const tearA = await tearBox.start("sleep 60", { name: "stream-tear" });
  await tearA.stop({ graceMs: 0 });

  pauseExitRemove = true;
  const tearBStart = tearBox.start("sleep 60", { name: "stream-tear" });
  await exitRemovePaused;

  // Watcher reads B's spec.json and predecessor A's exit=143, delaying the exit reply until
  // AFTER B has completely finished starting and left inFlightLaunches.
  pauseDelayedExitRead = true;
  const watcherProc = tearWatcher.process("stream-tear");
  const tornWatcherLogs = watcherProc.logs();
  await delayedExitReadPaused;

  // Same-client concurrent logs() while B is still in inFlightLaunches must also stay running.
  const sameClientLogs = tearBox.process("stream-tear").logs();

  releaseExitRemove();
  const tearB = await tearBStart;
  await sameClientLogs;
  expect(tearB.status).toBe("running");

  releaseDelayedExitRead();
  await tornWatcherLogs;

  // A fresh logs() call on the watcher handle must recover to "running" (never stuck at "failed").
  await watcherProc.logs();
  expect(watcherProc.status).toBe("running");

  // 7. Legacy stopOwnedScript must exit 1 (not proceed) if `tr` fails without output.
  const trDir = mkdtempSync(join(tmpdir(), "sdk-tr-fail-"));

  try {
    writeFileSync(
      join(trDir, "spec.json"),
      JSON.stringify({
        launchId: "new-launch",
        command: "sleep 60",
        cwd: "/workspace",
        startedAt: 1,
      }),
    );
    const script = `tr() { return 1; }; ${stopOwnedScript({ dir: trDir, graceMs: 0, signalPid: false })}`;
    const res = spawnSync("sh", ["-c", script]);

    expect(res.status).toBe(1);
  } finally {
    rmSync(trDir, { recursive: true, force: true });
  }
}, 30_000);
