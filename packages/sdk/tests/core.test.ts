import { describe, test, expect } from "vitest";
import { createSandbox, connectSandbox, reapSandboxes, SandboxError } from "../src/index.js";
import { memory } from "../src/memory.js";
import { BufferCap, OutputBus } from "../src/run.js";
import { toolOutputFilter } from "../src/tool-security.js";
import type { Provider } from "../src/provider.js";
import type { Files } from "../src/files.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Activity markers left in the guest; none when nothing has made the runs directory yet. */
async function activeRuns(box: { files: Files }) {
  if (!(await box.files.exists("/tmp/.sandbox-sdk/runs"))) return [];

  return box.files.list("/tmp/.sandbox-sdk/runs");
}

describe("core safety guarantees", () => {
  test("secrets stay redacted across chunks, streams, causes and reconnects", async () => {
    const token = "secret-value";

    const provider = memory({
      handlers: {
        chunks({ stdout, stderr }) {
          stdout("sec");
          stderr("ERROR ");
          stdout("ret-value sec");
          stdout("ret-value");

          return 0;
        },
        fail() {
          throw new Error(`failure ${token}`, { cause: { nested: token } });
        },
      },
    });

    const box = await createSandbox(provider, { secrets: { TOKEN: token } });

    try {
      const result = await box.run("chunks");
      expect(result.stdout).toBe("[REDACTED] [REDACTED]");
      expect(result.output).not.toContain(token);
      const chunks: string[] = [];

      for await (const chunk of box.run("chunks")) chunks.push(chunk.text);
      expect(chunks.join("")).not.toContain(token);
      const connected = await connectSandbox(provider, box.id);
      expect((await connected.run("printenv TOKEN")).stdout).toBe("[REDACTED]\n");
      await expect(box.run("fail")).rejects.toMatchObject({
        message:
          "failure [REDACTED]. Provider request failed. Check the provider settings and retry.",
        code: "provider",
      });
    } finally {
      await box.destroy();
    }
  });
  test("background logs redact secrets split across native chunks", async () => {
    const provider = memory({
      handlers: {
        split({ stdout }) {
          stdout("abc");
          stdout("def\n");

          return 0;
        },
      },
    });

    const box = await createSandbox(provider, { secrets: { TOKEN: "abcdef" } });

    try {
      const process = await box.start("split", { name: "split" });
      await process.wait();
      expect((await process.logs()).text).toBe("[REDACTED]\n");
    } finally {
      await box.destroy();
    }
  });
  test("locator stale IDs recreate and concurrent keyed callers share a sandbox", async () => {
    const provider = memory();
    const entries = new Map([["key", "stale-id"]]);

    const locator = {
      get: async (key: string) => entries.get(key),
      set: async (key: string, id: string) => {
        entries.set(key, id);
      },
      delete: async (key: string) => {
        entries.delete(key);
      },
    };

    const boxes = await Promise.all(
      Array.from({ length: 10 }, () => createSandbox(provider, { key: "key", locator })),
    );

    expect(new Set(boxes.map((box) => box.id)).size).toBe(1);
    expect(boxes.filter((box) => box.created).length).toBe(1);
    await boxes[0]?.destroy();
    expect(entries.size).toBe(0);
  });
  test("best-effort exact keys require an explicit locator", async () => {
    const provider: Provider = { ...memory(), keyMode: "best-effort" };
    await expect(createSandbox(provider, { key: "x", keyMode: "exact" })).rejects.toMatchObject({
      code: "unsupported",
    });
  });
  test("late-arriving creations are destroyed after cancellation", async () => {
    const base = memory();
    const controller = new AbortController();
    let lateId = "";

    const provider: Provider = {
      ...base,
      async create(input) {
        await pause(40);
        const info = await base.create(input);
        lateId = info.id;

        return info;
      },
    };

    const pending = createSandbox(provider, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await pause(60);
    await expect(base.connect(lateId)).rejects.toMatchObject({ code: "not_found" });
  });
  test("invalid options throw SandboxError and failed streams reject", async () => {
    const provider = memory({
      handlers: {
        broken() {
          throw new Error("broken provider");
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      await expect(box.run("true", { timeoutMs: 0 })).rejects.toBeInstanceOf(SandboxError);
      await expect(
        (async () => {
          for await (const chunk of box.run("broken")) void chunk;
        })(),
      ).rejects.toBeInstanceOf(SandboxError);
      const abort = new AbortController();
      abort.abort();
      expect(await box.run("echo never", { signal: abort.signal })).toMatchObject({
        timedOut: true,
        output: "",
      });
    } finally {
      await box.destroy();
    }
  });
  test("interpolated shell operators remain data", async () => {
    const box = await createSandbox(memory());

    try {
      for (const value of [
        "x > /tmp/injected",
        "a && false",
        "$(false)",
        "a'b",
        "a\nb",
        "",
        '"quotes"',
        "a\\b",
      ])
        expect((await box.$`printf '%s' ${value}`).stdout).toBe(value);
    } finally {
      await box.destroy();
    }
  });
  test("idleOnly preserves a running process and reaps it after stop", async () => {
    const provider = memory();
    const box = await createSandbox(provider);
    await box.start("sleep 5", { name: "busy" });
    expect(await reapSandboxes(provider, { idleOnly: true })).toBe(0);
    await box.process("busy").stop();
    expect(await reapSandboxes(provider, { idleOnly: true })).toBe(1);
  });
  test("logs rotate at 10 MB with a resumable stale cursor", async () => {
    const provider = memory({
      handlers: {
        noisy({ stdout }) {
          stdout("a".repeat(6_000_000));
          stdout("b".repeat(6_000_000));

          return 0;
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      const process = await box.start("noisy", { name: "noisy" });
      await process.wait();
      expect(
        (await box.files.stat("/tmp/.sandbox-sdk/procs/noisy/out.log")).size,
      ).toBeLessThanOrEqual(10_485_760);
      expect(await process.logs({ after: "0", maxBytes: 16 })).toMatchObject({
        truncated: true,
        text: "b".repeat(16),
      });
    } finally {
      await box.destroy();
    }
  });
  test("process lines preserve stderr and cursors resume each line", async () => {
    const provider = memory({
      handlers: {
        streams({ stdout, stderr }) {
          stdout("first\nsecond\n");
          stderr("error\n");

          return 0;
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      const process = await box.start("streams", { name: "streams" });
      await process.wait();
      const lines = [];

      for await (const line of process.lines()) lines.push(line);
      expect(lines.map(({ text, stream }) => ({ text, stream }))).toEqual([
        { text: "first", stream: "stdout" },
        { text: "second", stream: "stdout" },
        { text: "error", stream: "stderr" },
      ]);
      const resumed = [];

      for await (const line of process.lines({ after: lines[0]?.cursor })) resumed.push(line.text);
      expect(resumed).toEqual(["second", "error"]);
    } finally {
      await box.destroy();
    }
  });
  test("fresh-client restart preserves cwd, env and readiness", async () => {
    const provider = memory({
      handlers: {
        inspect({ cwd, env, stdout }) {
          stdout(`${cwd}:${env.CUSTOM}\n`);

          return 0;
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      await box.files.write("app/file", "");

      const first = await box.start("inspect", {
        name: "restart",
        cwd: "app",
        env: { CUSTOM: "value" },
      });

      await first.wait();
      const second = (await connectSandbox(provider, box.id)).process("restart");
      await second.restart();
      await second.wait();
      expect((await second.logs()).text).toBe("/workspace/app:value\n");
    } finally {
      await box.destroy();
    }
  });
  test("idle reaping leaves an in-flight command alone", async () => {
    const provider = memory();
    const box = await createSandbox(provider);
    const running = Promise.resolve(box.run("sleep 0.1"));
    await pause(20);
    expect(await reapSandboxes(provider, { idleOnly: true })).toBe(0);
    await running;
    expect(await reapSandboxes(provider, { idleOnly: true })).toBe(1);
  });

  test("compound secret restart inputs survive reattachment", async () => {
    const provider = memory({
      handlers: {
        compound({ env, stdout }) {
          stdout(env.CUSTOM ?? "missing");

          return 0;
        },
      },
    });

    const box = await createSandbox(provider, { secrets: { TOKEN: "secret-value" } });

    try {
      const first = await box.start("compound", {
        name: "compound",
        env: { CUSTOM: "prefix-secret-value-suffix" },
      });

      await first.wait();
      const second = (await connectSandbox(provider, box.id)).process("compound");
      await second.restart();
      await second.wait();
      expect((await second.logs()).text).toBe("prefix-[REDACTED]-suffix");
    } finally {
      await box.destroy();
    }
  });
  test("unfinished process lines retain at most 1 MB", async () => {
    const provider = memory({
      handlers: {
        async long({ stdout }) {
          for (let i = 0; i < 40; i++) {
            stdout("x".repeat(65536));
            await pause(1);
          }

          return 0;
        },
      },
    });

    const box = await createSandbox(provider);

    try {
      const process = await box.start("long", { name: "long" });
      const lines = [];

      for await (const line of process.lines()) lines.push(line);
      expect(Buffer.byteLength(lines[0]?.text ?? "")).toBeLessThanOrEqual(1_048_576);
      expect(lines[0]?.text).toContain("line truncated");
    } finally {
      await box.destroy();
    }
  });
  test("native exact-name races preserve created flags across adapter clients", async () => {
    const base = memory();

    const [first, second] = await Promise.all([
      createSandbox({ ...base }, { key: "race" }),
      createSandbox({ ...base }, { key: "race" }),
    ]);

    expect(first.id).toBe(second.id);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    await first.destroy();
  });
  test("memory honors hard lifetime", async () => {
    const provider = memory();
    const box = await createSandbox(provider, { timeoutMs: 20 });
    await pause(40);
    await expect(provider.connect(box.id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("streaming redaction stays linear for long self-repeating secrets", async () => {
    const secret = `${"H".repeat(200_000)}END`;
    const prefix = secret.slice(0, 180_000);

    const provider = memory({
      handlers: {
        emit: ({ stdout }) => {
          for (let offset = 0; offset < prefix.length; offset += 65_536) {
            stdout(prefix.slice(offset, offset + 65_536));
          }

          stdout("tail\n");

          return 0;
        },
      },
    });

    await using box = await createSandbox(provider, { secrets: { REPEAT: secret } });
    const started = performance.now();
    const result = await box.run("emit");
    const elapsedMs = performance.now() - started;

    expect(result.truncated).toBe(false);
    expect(result.stdout.length).toBe(prefix.length + 5);
    expect(result.stdout.endsWith("tail\n")).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });

  test("redaction merges overlapping secrets across single-chunk and split-chunk streams", async () => {
    const longKey = `ABCDE${"0123456789".repeat(5)}FGHIJxyz`;

    const provider = memory({
      handlers: {
        single: ({ stdout }) => {
          stdout(`pre xyz${longKey} post\n`);
          stdout("id=tok-12345678901234567890;\n");
          stdout("same=abcabcabdxy;\n");

          return 0;
        },
        split: ({ stdout }) => {
          stdout("pre xyzAB");
          stdout(`${longKey.slice(2)} post\n`);
          stdout("id=tok-12");
          stdout("345678901234567890;\n");
          stdout("same=abcabc");
          stdout("abdxy;\n");

          return 0;
        },
      },
    });

    await using box = await createSandbox(provider, {
      secrets: {
        SHORT1: "xyzAB",
        LONG1: longKey,
        SHORT2: "tok-12",
        LONG2: "12345678901234567890",
        SAME1: "abcabc",
        SAME2: "cabdxy",
      },
    });

    const single = await box.run("single");
    const split = await box.run("split");
    const expected = "pre [REDACTED] post\nid=[REDACTED];\nsame=[REDACTED];\n";

    expect(single.stdout).toBe(expected);
    expect(split.stdout).toBe(expected);
  });

  test("streaming keeps raw held segments so marker-prefixed secrets match single-chunk output", async () => {
    const marker = "[REDACTED]";
    const s0 = `${marker}ba`;
    const s1 = `${marker.repeat(3)}b`;
    const payload = `${s0}${s1}${s0}`;

    const provider = memory({
      handlers: {
        single: ({ stdout }) => {
          stdout(payload);

          return 0;
        },
        oneChar: ({ stdout }) => {
          for (const ch of payload) stdout(ch);

          return 0;
        },
        prefixedOneChar: ({ stdout }) => {
          for (const ch of `pre ${payload} post`) stdout(ch);

          return 0;
        },
      },
    });

    await using box = await createSandbox(provider, { secrets: { S0: s0, S1: s1 } });
    const single = await box.run("single");
    const oneChar = await box.run("oneChar");
    const prefixed = await box.run("prefixedOneChar");

    expect(single.stdout).toBe(marker.repeat(3));
    expect(oneChar.stdout).toBe(marker.repeat(3));
    expect(prefixed.stdout).toBe(`pre ${marker.repeat(3)} post`);
  });
});

test("reaping tolerates deletion after listing and still surfaces auth failures", async () => {
  const backing = memory();
  await createSandbox(backing, { labels: { run: "race" } });

  const provider: Provider = {
    ...backing,
    destroy: async () => {
      throw new SandboxError("Already gone", { code: "not_found", provider: "memory" });
    },
  };

  expect(await reapSandboxes(provider, { labels: { run: "race" } })).toBe(1);
  await expect(
    reapSandboxes({
      ...provider,
      destroy: async () => {
        throw new SandboxError("Denied", { code: "auth", provider: "memory" });
      },
    }),
  ).rejects.toMatchObject({ code: "auth" });
});

describe("core hot paths", () => {
  for (const transport of ["memory", "shell"]) {
    // Memory answers recovery through its hook; a shell provider spends one exec on it.
    const recovery = transport === "memory" ? "recover" : "exec";

    test(`${transport} reconnect recovers many secrets lazily in one call and no file RPCs`, async () => {
      const provider =
        transport === "memory"
          ? memory()
          : await (await import("./shell-provider.js")).shellProvider();

      const box = await createSandbox(provider, {
        secrets: { FIRST: "one=value\nsecond line\n", SECOND: "another-value", EMPTY: "" },
        env: { PUBLIC: "public-value" },
      });

      const calls: string[] = [];
      const exec = provider.exec;
      const recover = provider.readSecretEnvironment;
      const read = provider.files.read;
      const stat = provider.files.stat;
      provider.exec = (id, input) => {
        calls.push("exec");

        return exec(id, input);
      };

      if (recover)
        provider.readSecretEnvironment = (id) => {
          calls.push("recover");

          return recover(id);
        };

      provider.files.read = (id, path) => {
        calls.push("read");

        return read(id, path);
      };

      provider.files.stat = (id, path) => {
        calls.push("stat");

        return stat(id, path);
      };

      try {
        const connected = await connectSandbox(provider, box.id);
        expect(calls).toEqual([]);
        expect((await connected.run("printf '%s' \"$FIRST\"")).stdout).toBe("[REDACTED]");
        expect(calls).toEqual([recovery, "exec"]);
        expect((await connected.run("printf '%s' \"$SECOND\"")).stdout).toBe("[REDACTED]");
        expect((await connected.run("printf '%s' \"$PUBLIC\"")).stdout).toBe("public-value");
        expect((await connected.run("printf '%s' \"$EMPTY\"")).stdout).toBe("");
      } finally {
        await box.destroy();
      }
    });
    test(`${transport} empty reconnect uses one call without reading files`, async () => {
      const provider =
        transport === "memory"
          ? memory()
          : await (await import("./shell-provider.js")).shellProvider();

      const box = await createSandbox(provider);
      const calls: string[] = [];
      const exec = provider.exec;
      const recover = provider.readSecretEnvironment;
      const read = provider.files.read;
      provider.exec = (id, input) => {
        calls.push("exec");

        return exec(id, input);
      };

      if (recover)
        provider.readSecretEnvironment = (id) => {
          calls.push("recover");

          return recover(id);
        };

      provider.files.read = (id, path) => {
        calls.push("read");

        return read(id, path);
      };

      try {
        const connected = await connectSandbox(provider, box.id);
        expect(calls).toEqual([]);
        await connected.files.exists("anything");
        await connected.run("true");
        expect(calls).toEqual([recovery, "exec"]);
      } finally {
        await box.destroy();
      }
    });
  }

  test("recovery rejects malformed records without exposing their content", async () => {
    const provider = memory();
    const box = await createSandbox(provider);

    try {
      for (const record of ["invalid-secret-record", '["TOKEN; echo injected"]', "{}"]) {
        await box.files.write("/tmp/.sandbox-sdk/secret-names.json", record);
        const connected = await connectSandbox(provider, box.id);
        await expect(connected.run("true")).rejects.toMatchObject({
          code: record === "invalid-secret-record" ? "provider" : "invalid_argument",
          message: expect.not.stringContaining(record),
        });
      }
    } finally {
      await box.destroy();
    }
  });
  test("native parent-creating writes and edits never mkdir", async () => {
    const provider = memory();
    const box = await createSandbox(provider);
    provider.files.mkdir = async () => {
      throw new Error("Unnecessary mkdir");
    };

    try {
      await box.files.write({ "nested/a": "before", "nested/b": "other" });
      await box.files.edit("nested/a", { find: "before", replace: "after" });
      expect(await box.files.read("nested/a")).toBe("after");
    } finally {
      await box.destroy();
    }
  });
  test("shell logs obtain status and a page in one exec without file RPCs", async () => {
    const provider = await (await import("./shell-provider.js")).shellProvider();
    const box = await createSandbox(provider);

    try {
      const process = await box.start("echo READY", { name: "page" });
      await process.wait();
      const calls: string[] = [];
      const exec = provider.exec;
      const recover = provider.readSecretEnvironment;
      const read = provider.files.read;
      const stat = provider.files.stat;
      provider.exec = (id, input) => {
        calls.push("exec");

        return exec(id, input);
      };

      if (recover)
        provider.readSecretEnvironment = (id) => {
          calls.push("recover");

          return recover(id);
        };

      provider.files.read = (id, path) => {
        calls.push("read");

        return read(id, path);
      };

      provider.files.stat = (id, path) => {
        calls.push("stat");

        return stat(id, path);
      };

      expect((await process.logs()).text).toBe("READY\n");
      expect(process.status).toBe("exited");
      expect(calls).toEqual(["exec"]);
    } finally {
      await box.destroy();
    }
  });
  test("reaping never recovers secrets and avoids existence checks for present records", async () => {
    const provider = memory();
    const box = await createSandbox(provider, { secrets: { TOKEN: "secret-value" } });
    const process = await box.start("true", { name: "finished" });
    await process.wait();
    await box.run("true");
    const calls: string[] = [];
    const exec = provider.exec;
    const stat = provider.files.stat;
    provider.exec = (id, input) => {
      calls.push("exec");

      return exec(id, input);
    };

    provider.files.stat = (id, path) => {
      calls.push(`stat:${path}`);

      return stat(id, path);
    };

    expect(await reapSandboxes(provider, { idleOnly: true })).toBe(1);
    expect(calls).not.toContain("exec");
    expect(calls).not.toContain("stat:/tmp/.sandbox-sdk/procs");
    expect(calls).not.toContain("stat:/tmp/.sandbox-sdk/runs");
  });
});

describe("anonymous-pipe activity wrapper", () => {
  test("preserves stdin, exit, exec, traps, streams and the guest umask", async () => {
    const provider = await (await import("./shell-provider.js")).shellProvider();
    const box = await createSandbox(provider);

    try {
      let rawMask = "";
      await provider.exec(box.id, {
        command: "umask",
        cwd: "/workspace",
        env: {},
        timeoutMs: 1000,
        onChunk(chunk) {
          rawMask += chunk.text;
        },
      });
      expect((await box.run("umask")).stdout).toBe(rawMask);
      expect(await box.run("cat; printf err >&2; exit 7", { stdin: "input\n" })).toMatchObject({
        stdout: "input\n",
        stderr: "err",
        exitCode: 7,
      });
      expect(await box.run("exec sh -c 'printf replaced; exit 9'")).toMatchObject({
        stdout: "replaced",
        exitCode: 9,
      });
      expect(await box.run("trap 'printf trapped' EXIT; exit 3 # comment")).toMatchObject({
        stdout: "trapped",
        exitCode: 3,
      });
      expect(await box.files.list("/tmp/.sandbox-sdk/runs")).toEqual([]);
    } finally {
      await box.destroy();
    }
  });

  for (const stream of ["stdout", "stderr"]) {
    test(`keeps the guest marker until a background child's ${stream} closes`, async () => {
      const provider = await (await import("./shell-provider.js")).shellProvider();
      const box = await createSandbox(provider);

      try {
        const redirect = stream === "stderr" ? ">&2" : "";
        // The child outlives the poll below by far, so a slow shell cannot finish first.
        const running = Promise.resolve(box.run(`(sleep 1; printf LATE ${redirect}) & exit 7`));
        await expect.poll(async () => (await activeRuns(box)).length, { timeout: 900 }).toBe(1);
        // Different provider name bypasses this realm's run registry, like a second client.
        expect(
          await reapSandboxes({ ...provider, name: "independent-client" }, { idleOnly: true }),
        ).toBe(0);
        expect(await running).toMatchObject({ [stream]: "LATE", exitCode: 7 });
        expect(await box.files.list("/tmp/.sandbox-sdk/runs")).toEqual([]);
      } finally {
        await box.destroy();
      }
    });
  }

  for (const cancel of ["timeout", "abort"]) {
    test(`${cancel} kills descendants and clears activity`, async () => {
      const provider = await (await import("./shell-provider.js")).shellProvider();
      const box = await createSandbox(provider);

      try {
        const controller = new AbortController();

        const running = Promise.resolve(
          box.run("(sleep 0.2; echo escaped > escaped) & wait", {
            timeoutMs: cancel === "timeout" ? 40 : 1000,
            signal: controller.signal,
          }),
        );

        if (cancel === "abort") setTimeout(() => controller.abort(), 40);
        expect(await running).toMatchObject({ timedOut: true, exitCode: null });
        await pause(240);
        expect(await box.files.exists("escaped")).toBe(false);
        // A kill can land before the wrapper made the runs directory at all.
        expect(await activeRuns(box)).toEqual([]);
      } finally {
        await box.destroy();
      }
    });
  }
});

test("authenticated git setup uses one exec and always removes both private files", async () => {
  const provider = await (await import("./shell-provider.js")).shellProvider();
  const box = await createSandbox(provider);

  try {
    await box.run("git init --bare /tmp/sdk-bare");
    const calls: string[] = [];
    const exec = provider.exec;
    const write = provider.files.write;
    const mkdir = provider.files.mkdir;
    const remove = provider.files.remove;
    provider.exec = (id, input) => {
      calls.push(`exec:${input.command}`);

      return exec(id, input);
    };

    provider.files.write = (id, path, data) => {
      calls.push("write");

      return write(id, path, data);
    };

    provider.files.mkdir = (id, path) => {
      calls.push("mkdir");

      return mkdir(id, path);
    };

    provider.files.remove = (id, path, options) => {
      calls.push("remove");

      return remove(id, path, options);
    };

    expect((await box.git.clone("/tmp/sdk-bare", { token: "private-token" })).ok).toBe(true);
    expect(calls.filter((call) => call.startsWith("exec:")).length).toBe(2);
    expect(calls.filter((call) => call === "remove").length).toBe(2);
    expect(calls).not.toContain("write");
    expect(calls).not.toContain("mkdir");
    expect(calls.join("")).not.toContain("private-token");
    expect(
      (await box.files.list("/tmp/.sandbox-sdk")).some((entry) =>
        entry.path.includes("credential-"),
      ),
    ).toBe(false);
  } finally {
    await box.destroy();
  }
});

test("missing process logs and lines fail promptly and malformed records still fail", async () => {
  const provider = await (await import("./shell-provider.js")).shellProvider();
  const box = await createSandbox(provider);

  try {
    const started = Date.now();
    await expect(box.process("missing").logs()).rejects.toMatchObject({ code: "file_not_found" });
    await expect(
      (async () => {
        for await (const line of box.process("missing").lines()) void line;
      })(),
    ).rejects.toMatchObject({ code: "file_not_found" });
    expect(Date.now() - started).toBeLessThan(2000);
    const process = await box.start("true", { name: "invalid" });
    await process.wait();
    await box.files.write("/tmp/.sandbox-sdk/procs/invalid/spec.json", "{}");
    await expect(process.logs()).rejects.toMatchObject({ code: "invalid_argument" });
  } finally {
    await box.destroy();
  }
});

test("shell process setup uses two execs and one upload, preserving UTF-8 and duplicate restart inputs", async () => {
  const provider = await (await import("./shell-provider.js")).shellProvider();
  const box = await createSandbox(provider, { secrets: { TOKEN: "private-token" } });

  try {
    const calls: string[] = [];
    const exec = provider.exec;
    provider.exec = (id, input) => {
      calls.push(input.command);

      return exec(id, input);
    };

    const { read, write, mkdir, stat, remove } = provider.files;
    provider.files.read = (id, path) => {
      calls.push("file:read");

      return read(id, path);
    };

    provider.files.write = (id, path, data) => {
      calls.push("file:write");

      return write(id, path, data);
    };

    provider.files.mkdir = (id, path) => {
      calls.push("file:mkdir");

      return mkdir(id, path);
    };

    provider.files.stat = (id, path) => {
      calls.push("file:stat");

      return stat(id, path);
    };

    provider.files.remove = (id, path, options) => {
      calls.push("file:remove");

      return remove(id, path, options);
    };

    const process = await box.start("printf '%s' \"$CUSTOM\"", {
      name: "utf8-start",
      env: { CUSTOM: "héllo😀\nlast-private-token" },
    });

    expect(calls).toHaveLength(3);
    expect(calls.filter((call) => call === "file:write")).toHaveLength(1);
    expect(calls.join("")).not.toContain("private-token");
    await process.wait();
    expect((await process.logs()).text).toBe("héllo😀\nlast-[REDACTED]");
    const cursor = (await process.logs()).nextCursor;
    await process.restart();
    await process.wait();
    expect((await process.logs({ after: cursor })).text).toBe("héllo😀\nlast-[REDACTED]");
    // It must still be running for the duplicate start below, even on a loaded host.
    const running = await box.start("echo ORIGINAL; sleep 2", { name: "duplicate" });
    await expect(box.start("true", { name: "duplicate" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(running.status).toBe("running");
    await running.restart();
    await running.wait();
    expect((await running.logs()).text).toBe("ORIGINAL\n");
  } finally {
    await box.destroy();
  }
}, 30_000);

test("createSandbox passes its signal to find and stops waiting on a hung lookup", async () => {
  const provider = memory();
  const signals: (AbortSignal | undefined)[] = [];

  provider.find = (_key, options) => {
    signals.push(options?.signal);

    // A lookup that never settles on its own.
    return new Promise(() => {});
  };

  const controller = new AbortController();
  const pending = createSandbox(provider, { key: "hung-find", signal: controller.signal });
  setTimeout(() => controller.abort(), 50);

  await expect(pending).rejects.toMatchObject({ code: "aborted" });
  expect(signals).toEqual([controller.signal]);
  expect(await provider.list({})).toEqual([]);
});

test("streaming redaction preserves exact chunk-split parity on replacement-created right suffixes and previous-span boundaries", async () => {
  const cases: { secrets: Record<string, string>; inputs: string[]; expected: string[] }[] = [
    {
      secrets: { A: "b", B: "[REDACTED]ba" },
      inputs: ["bba", "bbba", "bbbbbbba", "bbc", "pre bba post"],
      expected: [
        "[REDACTED]",
        "[REDACTED][REDACTED]",
        "[REDACTED]".repeat(6),
        "[REDACTED][REDACTED]c",
        "pre [REDACTED] post",
      ],
    },
    {
      secrets: { A: "[REDa[RED", B: "[REDTED]" },
      inputs: ["[REDa[REDa[REDTED]"],
      expected: ["[REDACTED]a[REDACTED]"],
    },
  ];

  for (const entry of cases) {
    for (let idx = 0; idx < entry.inputs.length; idx++) {
      const text = entry.inputs[idx];
      const expected = entry.expected[idx];

      if (!text || !expected) continue;

      const splits: string[][] = [
        [text],
        [...text],
        ...Array.from({ length: Math.max(0, text.length - 1) }, (_, cut) => [
          text.slice(0, cut + 1),
          text.slice(cut + 1),
        ]),
      ];

      for (const chunks of splits) {
        await using box = await createSandbox(
          memory({
            handlers: {
              emit({ stdout }) {
                for (const part of chunks) stdout(part);

                return 0;
              },
            },
          }),
          { secrets: entry.secrets },
        );

        const res = await box.run("emit");
        expect(res.stdout).toBe(expected);
        expect(res.output).toBe(expected);

        const proc = box.run("emit");
        let streamed = "";

        for await (const chunk of proc) streamed += chunk.text;
        expect(streamed).toBe(expected);
      }
    }
  }
});

test("streaming redaction scales linearly on long repeating prefixes in small chunks", async () => {
  const n = 262_144;
  const secret = `${"a".repeat(n)}b`;

  await using box = await createSandbox(
    memory({
      handlers: {
        repeat({ stdout }) {
          const piece = "a".repeat(256);

          for (let offset = 0; offset < n; offset += 256) stdout(piece);
          stdout("b");

          return 0;
        },
      },
    }),
    { secrets: { LONG_REPEAT: secret } },
  );

  const started = performance.now();
  const res = await box.run("repeat");
  const elapsedMs = performance.now() - started;

  expect(res.stdout).toBe("[REDACTED]");
  expect(res.truncated).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000);
});

test("streaming redaction scales linearly on a held prefix that already contains a shorter secret", async () => {
  const n = 131_072;

  await using box = await createSandbox(
    memory({
      handlers: {
        nested({ stdout }) {
          for (let offset = 0; offset < n; offset += 256) stdout("x".repeat(256));
          stdout("y");

          return 0;
        },
        broken({ stdout }) {
          for (let offset = 0; offset < 4096; offset += 256) stdout("x".repeat(256));
          stdout("z");

          return 0;
        },
      },
    }),
    { secrets: { SHORT: "x", LONG: `${"x".repeat(n)}y` } },
  );

  const started = performance.now();
  const res = await box.run("nested");
  const elapsedMs = performance.now() - started;

  expect(res.stdout).toBe("[REDACTED]");
  expect(res.truncated).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000);

  // A tail that leaves the longer secret releases the held prefix with each short match redacted.
  expect((await box.run("broken")).stdout).toBe(`${"[REDACTED]".repeat(4096)}z`);
});

test("OutputBus and BufferCap release consumed slots and toolOutputFilter redacts per-stream secrets split by foreign streams", async () => {
  const bus = new OutputBus();
  const stream = bus.stream();
  const received: string[] = [];

  for (let i = 0; i < 32; i++) {
    const pending = stream.next();
    bus.emit({ stream: "stdout", text: `chunk-${i}:${"x".repeat(1024)}` });
    const next = await pending;
    expect(next.done).toBe(false);

    if (!next.done) received.push(next.value.text);
  }

  bus.end();
  expect((await stream.next()).done).toBe(true);
  expect(received).toHaveLength(32);

  const cap = new BufferCap(128);

  for (let i = 0; i < 64; i++) cap.add(`line-${String(i).padStart(2, "0")}-abcdefgh\n`);
  const capped = cap.text();
  expect(cap.truncated).toBe(true);
  expect(capped).toContain("line-00-");
  expect(capped).toContain("line-63-abcdefgh\n");

  const secret = "SECRET_SPLIT_TOKEN";

  await using box = await createSandbox(memory(), { secrets: { S: secret } });
  const chunks: { stream: string; text: string }[] = [];
  const filter = toolOutputFilter(box, (chunk) => chunks.push(chunk));

  filter.push({ stream: "stdout", text: "prefix SECRET_SPLIT_" });
  filter.push({ stream: "stderr", text: "foreign-stream " });
  filter.push({ stream: "stdout", text: "TOKEN suffix" });
  filter.flush();

  const byStream = (s: string) => {
    let out = "";

    for (const c of chunks) if (c.stream === s) out += c.text;

    return out;
  };

  expect(byStream("stdout")).toBe("prefix [REDACTED] suffix");
  expect(byStream("stderr")).toBe("foreign-stream ");
  expect(chunks.map((c) => c.text).join("")).not.toContain("SECRET_SPLIT");
});

test("Redactor compiles large marker-adjacent secrets linearly and OutputBus trims oversized UTF-8 chunks cleanly", async () => {
  const largeMarkerSecret = `${"a".repeat(1_048_560)}[REDACTED]z`;
  const t0 = performance.now();

  await using box = await createSandbox(memory(), { secrets: { LARGE: largeMarkerSecret } });
  const res = await box.run("echo safe");
  const elapsedMs = performance.now() - t0;

  expect(res.stdout).toBe("safe\n");
  expect(elapsedMs).toBeLessThan(1_000);

  const bus = new OutputBus();
  const stream = bus.stream();
  const pending = stream.next();
  bus.emit({ stream: "stdout", text: "€".repeat(400_000) });
  const first = await pending;
  bus.end();

  expect(first.done).toBe(false);

  if (!first.done) {
    expect(Buffer.byteLength(first.value.text)).toBeLessThanOrEqual(1_048_576);
    expect(first.value.text.startsWith("\uFFFD")).toBe(false);
    expect(first.value.text.startsWith("€")).toBe(true);
  }
});

test("chunkRedactor holds preceding redacted segments across adjacent-marker secrets on arbitrary splits", async () => {
  const text = "aTED]baaTED]ba";

  await using box = await createSandbox(memory(), {
    secrets: { A: "b", B: "TED][RED", C: "aTED]ba" },
  });

  const splits: string[][] = [[text], ["aTED]baaTED]b", "a"], [...text]];

  for (let i = 1; i < text.length; i++) splits.push([text.slice(0, i), text.slice(i)]);

  for (const pieces of splits) {
    const streamed: string[] = [];
    const filter = toolOutputFilter(box, (chunk) => streamed.push(chunk.text));

    for (const piece of pieces) filter.push({ stream: "stdout", text: piece });
    filter.flush();

    expect(streamed.join("")).toBe("[REDACTED]");
    expect(streamed.join("")).not.toContain("TED][RED");
  }
});

test("keyed createSandbox aborts during locator.get, cached connect, key-lock wait, and cleans up after locator.set", async () => {
  // 1. Hung locator.get aborts promptly.
  const base1 = memory();
  const ac1 = new AbortController();

  const p1 = createSandbox(base1, {
    key: "k-get",
    signal: ac1.signal,
    locator: {
      get: () => new Promise(() => {}),
      set: async () => {},
    },
  });

  setTimeout(() => ac1.abort(), 20);
  await expect(p1).rejects.toMatchObject({ code: "aborted" });

  // 2. Hung cached provider.connect aborts promptly.
  const base2 = memory();

  const hungConnect: Provider = {
    ...base2,
    connect: () => new Promise(() => {}),
  };

  const ac2 = new AbortController();

  const p2 = createSandbox(hungConnect, {
    key: "k-conn",
    signal: ac2.signal,
    locator: {
      get: async () => "sbx_cached",
      set: async () => {},
    },
  });

  setTimeout(() => ac2.abort(), 20);
  await expect(p2).rejects.toMatchObject({ code: "aborted" });

  // 3. Second caller waiting on same-key lock aborts promptly without waiting for holder.
  const base3 = memory();
  let releaseHolder!: () => void;

  const holderGate = new Promise<void>((resolveGate) => {
    releaseHolder = resolveGate;
  });

  const holderProvider: Provider = {
    ...base3,
    create: async (input) => {
      await holderGate;

      return base3.create(input);
    },
  };

  const first = createSandbox(holderProvider, { key: "k-lock" });
  await pause(15);
  const ac3 = new AbortController();
  const second = createSandbox(holderProvider, { key: "k-lock", signal: ac3.signal });
  setTimeout(() => ac3.abort(), 20);
  await expect(second).rejects.toMatchObject({ code: "aborted" });
  releaseHolder();
  const box3 = await first;
  await box3.destroy();

  // 4. Aborting during locator.set destroys the newly created sandbox and deletes the locator entry.
  const base4 = memory();
  const stored = new Map<string, string>();
  let deletedKey: string | undefined;
  let releaseSet!: () => void;

  const setGate = new Promise<void>((resolveSet) => {
    releaseSet = resolveSet;
  });

  let setStarted!: () => void;

  const setEntered = new Promise<void>((resolveEntered) => {
    setStarted = resolveEntered;
  });

  const ac4 = new AbortController();

  const p4 = createSandbox(base4, {
    key: "k-set",
    signal: ac4.signal,
    locator: {
      get: async (key) => stored.get(key),
      set: async (key, id) => {
        stored.set(key, id);
        setStarted();
        await setGate;
      },
      delete: async (key) => {
        deletedKey = key;
        stored.delete(key);
      },
    },
  });

  await setEntered;
  ac4.abort();
  releaseSet();
  await expect(p4).rejects.toMatchObject({ code: "aborted" });
  expect(deletedKey).toBe("k-set");
  expect(stored.size).toBe(0);
  expect(await base4.list({})).toEqual([]);
});

test("createSandbox handles microtask abort races, destroy failure on abort, keyed lock hold on cancel, queued waiter cancel, and handle setup abort", async () => {
  // 1. Microtask-window abort (depths 0..5) never leaks a sandbox.
  for (const depth of [0, 1, 2, 3, 4, 5]) {
    const base = memory();
    const ac = new AbortController();

    const p: Provider = {
      ...base,
      create: async (input) => {
        const created = await base.create(input);

        let chain: Promise<void> = Promise.resolve();

        for (let i = 0; i < depth; i++) chain = chain.then(() => {});
        void chain.then(() => ac.abort());

        return created;
      },
    };

    try {
      const box = await createSandbox(p, { signal: ac.signal });
      await box.destroy();
    } catch (error) {
      expect(error).toMatchObject({ code: "aborted" });
    }

    await pause(15);
    expect(await base.list({})).toEqual([]);
  }

  // 2. Failed destroy after abort still reports aborted and destroys at most once.
  const baseDestroy = memory();
  let destroyCalls = 0;
  const acDestroy = new AbortController();

  const failDestroy: Provider = {
    ...baseDestroy,
    create: async (input) => {
      const created = await baseDestroy.create(input);
      let chain: Promise<void> = Promise.resolve();

      for (let i = 0; i < 4; i++) chain = chain.then(() => {});
      void chain.then(() => acDestroy.abort());

      return created;
    },
    destroy: async () => {
      destroyCalls++;
      throw new SandboxError("destroy broke", { code: "provider" });
    },
  };

  await expect(createSandbox(failDestroy, { signal: acDestroy.signal })).rejects.toMatchObject({
    code: "aborted",
  });
  expect(destroyCalls).toBe(1);

  // 3. Cancelling a keyed create holds the local lock + locator lock until late cleanup finishes,
  // so a second caller cannot receive a sandbox that the first caller later destroys.
  const baseKeyed = memory();
  let releaseCreate1!: () => void;

  const create1Gate = new Promise<void>((resolveGate) => {
    releaseCreate1 = resolveGate;
  });

  let create1Started!: () => void;

  const create1Entered = new Promise<void>((resolveEntered) => {
    create1Started = resolveEntered;
  });

  let createCount = 0;

  const keyedProvider: Provider = {
    ...baseKeyed,
    keyMode: "best-effort",
    create: async (input) => {
      const info = await baseKeyed.create(input);
      createCount++;

      if (createCount === 1) {
        create1Started();
        await create1Gate;
      }

      return info;
    },
  };

  let lockHeld = false;
  let lockViolated = false;

  const locator = {
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
    withLock: async <T>(_key: string, fn: () => Promise<T>): Promise<T> => {
      if (lockHeld) lockViolated = true;
      lockHeld = true;

      try {
        return await fn();
      } finally {
        lockHeld = false;
      }
    },
  };

  const acKeyed = new AbortController();

  const c1 = createSandbox(keyedProvider, {
    key: "race-key",
    keyMode: "exact",
    locator,
    signal: acKeyed.signal,
  });

  await create1Entered;
  acKeyed.abort();
  await expect(c1).rejects.toMatchObject({ code: "aborted" });

  // Second caller queues behind first caller's late cleanup instead of racing ahead.
  let c2Resolved = false;

  const c2 = createSandbox(keyedProvider, { key: "race-key", keyMode: "exact", locator }).then(
    (box) => {
      c2Resolved = true;

      return box;
    },
  );

  await pause(20);
  expect(c2Resolved).toBe(false);
  releaseCreate1();
  const box2 = await c2;
  expect(lockViolated).toBe(false);
  expect((await box2.run("echo alive")).stdout).toBe("alive\n");
  await box2.destroy();

  // 4. Aborting queued waiter B never lets third caller C bypass active holder A.
  const baseQueue = memory();
  let releaseA!: () => void;

  const gateA = new Promise<void>((resolveGate) => {
    releaseA = resolveGate;
  });

  let aEntered!: () => void;

  const aStarted = new Promise<void>((resolveEntered) => {
    aEntered = resolveEntered;
  });

  let queueCreates = 0;

  const queueProvider: Provider = {
    ...baseQueue,
    keyMode: "best-effort",
    create: async (input) => {
      queueCreates++;

      if (queueCreates === 1) {
        aEntered();
        await gateA;
      }

      return baseQueue.create(input);
    },
  };

  const callA = createSandbox(queueProvider, { key: "q-key" });
  await aStarted;

  const acB = new AbortController();
  const callB = createSandbox(queueProvider, { key: "q-key", signal: acB.signal });
  await pause(10);
  acB.abort();
  await expect(callB).rejects.toMatchObject({ code: "aborted" });

  let cCompleted = false;

  const callC = createSandbox(queueProvider, { key: "q-key" }).then((box) => {
    cCompleted = true;

    return box;
  });

  await pause(20);
  expect(cCompleted).toBe(false);
  releaseA();
  const [boxA, boxC] = await Promise.all([callA, callC]);
  expect(boxA.id).toBe(boxC.id);
  await boxC.close();
  await boxA.destroy();

  // 5. Aborting during makeHandle() setup (trackChanges initial checkpoint) destroys the sandbox.
  const baseSetup = memory();
  let releaseList!: () => void;

  const listGate = new Promise<void>((resolveGate) => {
    releaseList = resolveGate;
  });

  let listEntered!: () => void;

  const listStarted = new Promise<void>((resolveEntered) => {
    listEntered = resolveEntered;
  });

  let stalledOnce = false;

  const slowSetup: Provider = {
    ...baseSetup,
    files: {
      ...baseSetup.files,
      list: async (id, path) => {
        if (!stalledOnce) {
          stalledOnce = true;
          listEntered();
          await listGate;
        }

        return baseSetup.files.list(id, path);
      },
    },
  };

  const acSetup = new AbortController();
  const setupCall = createSandbox(slowSetup, { trackChanges: true, signal: acSetup.signal });
  await listStarted;
  acSetup.abort();
  releaseList();
  await expect(setupCall).rejects.toMatchObject({ code: "aborted" });
  expect(await baseSetup.list({})).toEqual([]);

  // 6. Post-creation abort of CreateOptions.signal must NOT break box.destroy() or skip locator.delete;
  // and aborting during makeHandle on a keyed sandbox with locator.delete must not deadlock or double-destroy.
  const baseDestroyKey = memory();
  const keyMap = new Map<string, string>();
  const acPost = new AbortController();

  const postLocator = {
    get: async (k: string) => keyMap.get(k),
    set: async (k: string, id: string) => {
      keyMap.set(k, id);
    },
    delete: async (k: string) => {
      keyMap.delete(k);
    },
  };

  const postBox = await createSandbox(baseDestroyKey, {
    key: "post-abort-key",
    locator: postLocator,
    signal: acPost.signal,
  });

  acPost.abort();
  await postBox.destroy();
  expect(keyMap.has("post-abort-key")).toBe(false);

  let keyedDestroys = 0;
  let releaseKeyedList!: () => void;

  const keyedListGate = new Promise<void>((resolveGate) => {
    releaseKeyedList = resolveGate;
  });

  let keyedListStarted!: () => void;

  const keyedListEntered = new Promise<void>((resolveEntered) => {
    keyedListStarted = resolveEntered;
  });

  let keyedStalledOnce = false;

  const keyedSetupProvider: Provider = {
    ...baseDestroyKey,
    destroy: async (id) => {
      keyedDestroys++;

      return baseDestroyKey.destroy(id);
    },
    files: {
      ...baseDestroyKey.files,
      list: async (id, path) => {
        if (!keyedStalledOnce) {
          keyedStalledOnce = true;
          keyedListStarted();
          await keyedListGate;
        }

        return baseDestroyKey.files.list(id, path);
      },
    },
  };

  const acKeyedSetup = new AbortController();

  const keyedSetupCall = createSandbox(keyedSetupProvider, {
    key: "reentrant-key",
    locator: postLocator,
    trackChanges: true,
    signal: acKeyedSetup.signal,
  });

  await keyedListEntered;
  acKeyedSetup.abort();
  releaseKeyedList();
  await expect(keyedSetupCall).rejects.toMatchObject({ code: "aborted" });
  expect(keyedDestroys).toBe(1);
  expect(keyMap.has("reentrant-key")).toBe(false);

  // 7. Exact keyed creation waits for locator.withLock commit, rolls back sandbox on commit rejection,
  // redacts secrets from lock errors, handles sync throw without stranding queue, and aborts while waiting on lock.
  const baseTx = memory();
  let releaseCommit!: () => void;

  const commitGate = new Promise<void>((resolveCommit) => {
    releaseCommit = resolveCommit;
  });

  const txProvider: Provider = { ...baseTx, keyMode: "best-effort" };
  let returnedBeforeCommit = false;

  const txCall = createSandbox(txProvider, {
    key: "tx-key",
    keyMode: "exact",
    secrets: { MY_SEC: "super-secret-lock-leak" },
    locator: {
      get: async () => undefined,
      set: async () => {},
      withLock: async (_k, fn) => {
        await fn();
        await commitGate;
        throw new Error("commit failed with super-secret-lock-leak");
      },
    },
  }).then((box) => {
    returnedBeforeCommit = true;

    return box;
  });

  await pause(25);
  expect(returnedBeforeCommit).toBe(false);
  releaseCommit();

  let txErr: unknown;

  try {
    await txCall;
  } catch (err) {
    txErr = err;
  }

  expect(txErr).toBeInstanceOf(SandboxError);
  expect(String(txErr)).not.toContain("super-secret-lock-leak");
  expect(await baseTx.list({})).toEqual([]);

  // Sync throw from withLock does not strand subsequent callers on the same key.
  await expect(
    createSandbox(txProvider, {
      key: "sync-throw-key",
      keyMode: "exact",
      locator: {
        get: async () => undefined,
        set: async () => {},
        withLock: () => {
          throw new Error("sync lock boom");
        },
      },
    }),
  ).rejects.toBeInstanceOf(SandboxError);

  const afterSync = await createSandbox(txProvider, { key: "sync-throw-key" });
  await afterSync.destroy();

  // Aborting while locator.withLock is waiting to acquire the backend lock rejects promptly.
  const acLockWait = new AbortController();

  const waitingLockCall = createSandbox(txProvider, {
    key: "wait-lock-key",
    keyMode: "exact",
    signal: acLockWait.signal,
    locator: {
      get: async () => undefined,
      set: async () => {},
      withLock: () => new Promise(() => {}),
    },
  });

  setTimeout(() => acLockWait.abort(), 20);
  await expect(waitingLockCall).rejects.toMatchObject({ code: "aborted" });

  // 8. Retryable late destroy retries until it succeeds rather than silently leaking.
  const baseRetry = memory();
  let destroyAttempts = 0;

  const flakyDestroy: Provider = {
    ...baseRetry,
    create: async (input) => {
      await pause(30);

      return baseRetry.create(input);
    },
    destroy: async (id) => {
      destroyAttempts++;

      if (destroyAttempts === 1)
        throw new SandboxError("transient destroy", { code: "unavailable", retryable: true });

      return baseRetry.destroy(id);
    },
  };

  const acRetry = new AbortController();
  const retryCreate = createSandbox(flakyDestroy, { signal: acRetry.signal });
  setTimeout(() => acRetry.abort(), 10);
  await expect(retryCreate).rejects.toMatchObject({ code: "aborted" });
  await pause(350);
  expect(destroyAttempts).toBe(2);
  expect(await baseRetry.list({})).toEqual([]);

  // 9. Aborting while waiting on a hung locator.withLock releases the local queue for later callers,
  // and aborting during post-callback commit reconciles locator + destroys the sandbox.
  let hungCalls = 0;

  const recoverLocator = {
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
    withLock: <T>(_k: string, fn: () => Promise<T>): Promise<T> => {
      hungCalls++;

      if (hungCalls === 1) return new Promise<T>(() => {});

      return fn();
    },
  };

  const acHung = new AbortController();

  const hungCall = createSandbox(txProvider, {
    key: "recover-key",
    keyMode: "exact",
    locator: recoverLocator,
    signal: acHung.signal,
  });

  setTimeout(() => acHung.abort(), 15);
  await expect(hungCall).rejects.toMatchObject({ code: "aborted" });

  const recovered = await createSandbox(txProvider, {
    key: "recover-key",
    keyMode: "exact",
    locator: recoverLocator,
  });

  await recovered.destroy();

  // Post-callback abort after withLock commits closes only the local handle without destroying
  // the committed shared keyed sandbox, so another client acquiring the key keeps its live box.
  const basePostCommit = memory();
  const pcProvider: Provider = { ...basePostCommit, keyMode: "best-effort" };
  const pcMap = new Map<string, string>();
  let releasePostCommit!: () => void;

  const pcGate = new Promise<void>((resolveGate) => {
    releasePostCommit = resolveGate;
  });

  let pcEntered!: () => void;

  const pcStarted = new Promise<void>((resolveStarted) => {
    pcEntered = resolveStarted;
  });

  const acPc = new AbortController();

  const pcLocator = {
    get: async (k: string) => pcMap.get(k),
    set: async (k: string, id: string) => {
      pcMap.set(k, id);
    },
    delete: async (k: string) => {
      pcMap.delete(k);
    },
    withLock: async <T>(_k: string, fn: () => Promise<T>) => {
      const res = await fn();
      pcEntered();
      await pcGate;

      return res;
    },
  };

  const pcCall = createSandbox(pcProvider, {
    key: "pc-key",
    keyMode: "exact",
    signal: acPc.signal,
    locator: pcLocator,
  });

  await pcStarted;
  acPc.abort();
  releasePostCommit();
  await expect(pcCall).rejects.toMatchObject({ code: "aborted" });
  expect(pcMap.has("pc-key")).toBe(true);
  expect((await basePostCommit.list({})).length).toBe(1);

  const pcSecond = await createSandbox(pcProvider, {
    key: "pc-key",
    keyMode: "exact",
    locator: {
      get: async (k) => pcMap.get(k),
      set: async (k, id) => {
        pcMap.set(k, id);
      },
      delete: async (k) => {
        pcMap.delete(k);
      },
      withLock: async (_k, fn) => fn(),
    },
  });

  expect(pcSecond.id).toBe(pcMap.get("pc-key"));
  await pcSecond.destroy();

  // Lock failure after callback returned reconciles via withLock and never deletes a replacement
  // mapping published by another host after the first lock rejected.
  const baseFailLock = memory();
  const flProvider: Provider = { ...baseFailLock, keyMode: "best-effort" };
  const flMap = new Map<string, string>();
  let lockCalls = 0;

  await expect(
    createSandbox(flProvider, {
      key: "fl-key",
      keyMode: "exact",
      locator: {
        get: async (k) => flMap.get(k),
        set: async (k, id) => {
          flMap.set(k, id);
        },
        delete: async (k) => {
          flMap.delete(k);
        },
        withLock: async <T>(k: string, fn: () => Promise<T>): Promise<T> => {
          lockCalls++;

          if (lockCalls === 1) {
            await fn();
            // Simulate another host publishing a replacement before rollback runs.
            flMap.set(k, "sbx-replacement");
            throw new SandboxError("commit failed", { code: "unavailable", retryable: true });
          }

          return fn();
        },
      },
    }),
  ).rejects.toMatchObject({ code: "unavailable" });

  expect(flMap.get("fl-key")).toBe("sbx-replacement");
  expect(await baseFailLock.list({})).toEqual([]);

  // If a non-transactional withLock rejects AFTER publishing the key, rollback leaves the
  // published mapping and sandbox intact so another client that acquired it keeps working.
  const basePubFail = memory();
  const pfProvider: Provider = { ...basePubFail, keyMode: "best-effort" };
  const pfMap = new Map<string, string>();
  let pfCalls = 0;

  await expect(
    createSandbox(pfProvider, {
      key: "pf-key",
      keyMode: "exact",
      locator: {
        get: async (k) => pfMap.get(k),
        set: async (k, id) => {
          pfMap.set(k, id);
        },
        delete: async (k) => {
          pfMap.delete(k);
        },
        withLock: async <T>(_k: string, fn: () => Promise<T>): Promise<T> => {
          pfCalls++;

          if (pfCalls === 1) {
            await fn();
            throw new SandboxError("unlock failed after publish", {
              code: "unavailable",
              retryable: true,
            });
          }

          return fn();
        },
      },
    }),
  ).rejects.toMatchObject({ code: "unavailable" });

  const pfSecond = await createSandbox(pfProvider, {
    key: "pf-key",
    keyMode: "exact",
    locator: {
      get: async (k) => pfMap.get(k),
      set: async (k, id) => {
        pfMap.set(k, id);
      },
      delete: async (k) => {
        pfMap.delete(k);
      },
      withLock: async (_k, fn) => fn(),
    },
  });

  expect((await pfSecond.run("echo alive")).stdout.trim()).toBe("alive");
  await pfSecond.destroy();

  // Non-retryable destroy failure on inline abort reports unconfirmed cleanup rather than "destroyed".
  const baseUnconfirmed = memory();

  const failDestroyInline: Provider = {
    ...baseUnconfirmed,
    destroy: async () => {
      throw new SandboxError("cannot destroy", { code: "provider", retryable: false });
    },
  };

  const acUnconf = new AbortController();

  await expect(
    createSandbox(failDestroyInline, {
      key: "unconf-key",
      signal: acUnconf.signal,
      locator: {
        get: async () => undefined,
        set: async () => {
          acUnconf.abort();
        },
      },
    }),
  ).rejects.toThrow(/Cleanup unconfirmed/);
});
