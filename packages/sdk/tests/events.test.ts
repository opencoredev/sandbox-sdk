import { describe, expect, test } from "vitest";
import { connectSandbox, createSandbox, SandboxError, type SandboxEvent } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { CreateInput, Provider } from "../src/provider.js";

describe("client-level onEvent lifecycle telemetry", () => {
  test("emits redacted events across the full sandbox lifecycle", async () => {
    const events: SandboxEvent[] = [];
    const secret = "sk_live_telemetry_secret_987654321";
    const provider = memory();

    const box = await createSandbox(provider, {
      secrets: { API_KEY: secret },
      onEvent: (event) => {
        events.push(event);
      },
    });

    await box.files.write("hello.txt", "hello");
    await box.files.append("hello.txt", " world");
    await box.files.copy("hello.txt", "copy.txt");
    await box.files.move("copy.txt", "moved.txt");
    await box.files.chmod("moved.txt", 0o600);
    await box.files.edit("moved.txt", { find: "world", replace: "sandbox" });
    expect(await box.files.read("moved.txt")).toBe("hello sandbox");

    // Lazy RunHandle must not emit until actually executed.
    const countBefore = events.length;
    const handle = box.run(`echo ${secret}`);
    expect(events.length).toBe(countBefore);
    const result = await handle;
    expect(result.ok).toBe(true);

    const proc = await box.start("sleep 5", { name: "worker" });
    await proc.stop();
    await box.preview(3000);
    await box.destroy();

    const types = events.map((event) => event.type);
    expect(types).toContain("sandbox.create");
    expect(types).toContain("sandbox.run");
    expect(types).toContain("sandbox.start");
    expect(types).toContain("sandbox.preview");
    expect(types).toContain("sandbox.destroy");

    const fileOps = events.flatMap((event) =>
      event.type === "sandbox.file" ? [event.operation] : [],
    );

    expect(fileOps).toEqual(["write", "append", "copy", "move", "chmod", "edit", "read"]);

    const runEvent = events.find((event) => event.type === "sandbox.run");
    expect(runEvent).toBeDefined();

    if (runEvent?.type === "sandbox.run") {
      expect(runEvent.outcome).toBe("ok");
      expect(runEvent.ok).toBe(true);
      expect(runEvent.exitCode).toBe(0);
      expect(runEvent.command).not.toContain(secret);
      expect(runEvent.command).toContain("[REDACTED]");
    }

    // Secrets must never appear anywhere in serialized events.
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  test("omits provider-supplied IDs while lazy secret recovery is pending on connect and keyed reuse", async () => {
    const provider = memory();

    const original = await createSandbox(provider, {
      key: "team:alpha",
      secrets: { TOKEN: "tok_secret_value_123456" },
    });

    await original.close();

    // Keyed reuse via createSandbox: created=false, lazy recovery pending.
    const reuseEvents: SandboxEvent[] = [];

    const reused = await createSandbox(provider, {
      key: "team:alpha",
      onEvent: (event) => reuseEvents.push(event),
    });

    await reused.close();

    expect(reuseEvents[0]?.type).toBe("sandbox.create");

    if (reuseEvents[0]?.type === "sandbox.create") {
      expect(reuseEvents[0].created).toBe(false);
      expect(reuseEvents[0].sandboxId).toBeUndefined();
      expect(reuseEvents[0].key).toBeUndefined();
    }

    const closeBeforeRecover = reuseEvents.find((event) => event.type === "sandbox.close");
    expect(closeBeforeRecover?.sandboxId).toBeUndefined();

    // connectSandbox with default recoverSecrets: true omits ID on connect, then exposes it after recovery runs.
    const connectEvents: SandboxEvent[] = [];

    const connected = await connectSandbox(provider, original.id, {
      onEvent: (event) => connectEvents.push(event),
    });

    expect(connectEvents[0]?.type).toBe("sandbox.connect");
    expect(connectEvents[0]?.sandboxId).toBeUndefined();

    await connected.run("echo hi");
    const runEvt = connectEvents.find((event) => event.type === "sandbox.run");
    expect(runEvt?.sandboxId).toBe(original.id);

    await connected.destroy();
    const destroyEvt = connectEvents.find((event) => event.type === "sandbox.destroy");
    expect(destroyEvt?.sandboxId).toBe(original.id);
  });

  test("emits sandbox.run once for non-zero exit, timeout, and streaming handles", async () => {
    const events: SandboxEvent[] = [];

    await using box = await createSandbox(memory(), {
      onEvent: (event) => events.push(event),
    });

    const failed = await box.run("exit 7");
    expect(failed.ok).toBe(false);
    expect(failed.exitCode).toBe(7);

    const timedOut = await box.run("sleep 5", { timeoutMs: 25 });
    expect(timedOut.timedOut).toBe(true);

    const streamed = box.run("echo one && echo two");
    const chunks: string[] = [];

    for await (const chunk of streamed) chunks.push(chunk.text);
    await streamed;

    const runs = events.filter((event) => event.type === "sandbox.run");
    expect(runs).toHaveLength(3);
    expect(runs[0]).toMatchObject({ outcome: "ok", ok: false, exitCode: 7, timedOut: false });
    expect(runs[1]).toMatchObject({ outcome: "ok", ok: false, exitCode: null, timedOut: true });
    expect(runs[2]).toMatchObject({ outcome: "ok", ok: true, exitCode: 0, timedOut: false });
  });

  test("swallows sync throws and async rejections from onEvent and strips onEvent from provider.create", async () => {
    const base = memory();
    let seenInput: CreateInput | undefined;

    const wrapped: Provider = {
      ...base,
      create: async (input) => {
        seenInput = input;

        return base.create(input);
      },
    };

    let count = 0;

    await using box = await createSandbox(wrapped, {
      onEvent: () => {
        count++;

        if (count % 2 === 1) throw new Error("sync telemetry boom");

        return Promise.reject(new Error("async telemetry boom"));
      },
    });

    expect("onEvent" in (seenInput ?? {})).toBe(false);
    const result = await box.run("echo ok");
    expect(result.stdout).toBe("ok\n");
    expect(count).toBeGreaterThanOrEqual(2);
  });

  test("emits pause, resume, snapshot, and error events", async () => {
    const events: SandboxEvent[] = [];
    const base = memory();

    const provider: Provider<unknown, "pause" | "snapshot" | "network-policy"> = {
      ...base,
      capabilities: new Set(["pause", "snapshot", "network-policy"]),
      async pause() {},
      async resume() {},
      async snapshot() {
        return { id: "snap_123" };
      },
    };

    const box = await createSandbox(provider, { onEvent: (event) => events.push(event) });
    await box.pause();
    await box.resume();
    const snap = await box.snapshot();
    expect(snap.id).toBe("snap_123");

    await expect(box.files.read("missing.txt")).rejects.toBeInstanceOf(SandboxError);
    await box.destroy();

    expect(events.map((event) => `${event.type}:${event.outcome}`)).toEqual([
      "sandbox.create:ok",
      "sandbox.pause:ok",
      "sandbox.resume:ok",
      "sandbox.snapshot:ok",
      "sandbox.file:error",
      "sandbox.destroy:ok",
    ]);

    const fileErr = events.find((event) => event.type === "sandbox.file");
    expect(fileErr?.errorCode).toBe("file_not_found");
  });

  test("emits sandbox.run only after activity cleanup completes and supports >32-bit timeoutMs", async () => {
    const base = memory();
    let releaseCleanup!: () => void;
    let cleanupFinished = false;

    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = () => {
        cleanupFinished = true;
        resolve();
      };
    });

    const gated: Provider = {
      ...base,
      inlineActivity: false,
      procActivity: false,
      exec: async () => ({ exitCode: null, timedOut: true }),
      files: {
        ...base.files,
        remove: async (id, path, opts) => {
          if (path.startsWith("/tmp/.sandbox-sdk/runs/")) {
            await cleanupGate;
          }

          return base.files.remove(id, path, opts);
        },
      },
    };

    let eventSawCleanupDone: boolean | undefined;
    let runDurationMs: number | undefined;

    await using box = await createSandbox(gated, {
      onEvent: (event) => {
        if (event.type === "sandbox.run") {
          eventSawCleanupDone = cleanupFinished;
          runDurationMs = event.durationMs;
        }
      },
    });

    // Trigger non-completed exit (>=128 or timeout) so finally runs awaited marker cleanup.
    // Start the lazy RunHandle explicitly before waiting on the cleanup gate.
    const running = Promise.resolve(box.run("sleep 5", { timeoutMs: 20 }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Cleanup is still gated; sandbox.run must NOT have fired yet (#13).
    expect(eventSawCleanupDone).toBeUndefined();
    releaseCleanup();
    await running;
    expect(eventSawCleanupDone).toBe(true);
    // Reported event duration includes awaited cleanup (#15).
    expect(runDurationMs).toBeGreaterThanOrEqual(50);

    // timeoutMs > 2_147_483_647 (32-bit signed max) must not collapse to 1ms (#19).
    await using fastBox = await createSandbox(memory());
    const longRes = await fastBox.run("echo still-works", { timeoutMs: 2_147_483_648 });
    expect(longRes.ok).toBe(true);
    expect(longRes.timedOut).toBe(false);
    expect(longRes.stdout).toBe("still-works\n");
  });
});
