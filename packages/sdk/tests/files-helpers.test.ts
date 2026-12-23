import { describe, expect, test } from "vitest";
import { createSandbox, SandboxError, withRetry } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { shellProvider } from "./shell-provider.js";

describe("files.append, files.copy, files.move, files.chmod", () => {
  test("append creates missing files/parents, appends text and bytes, and applies mode", async () => {
    await using box = await createSandbox(memory());

    await box.files.append("logs/app.log", "line 1\n", { mode: 0o600 });
    await box.files.append("logs/app.log", new TextEncoder().encode("line 2\n"));
    expect(await box.files.read("logs/app.log")).toBe("line 1\nline 2\n");

    const modeOut = await box.run("stat -c %a logs/app.log");
    expect(modeOut.stdout.trim()).toBe("600");

    // Appending to a directory fails with invalid_argument.
    await expect(box.files.append("logs", "nope")).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Invalid mode fails with invalid_argument.
    await expect(box.files.append("logs/app.log", "x", { mode: 0o10000 })).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  test("copy handles files, recursive directories, overwrite, self-copy, and error boundaries", async () => {
    await using box = await createSandbox(memory());

    await box.files.write({
      "src/a.txt": "alpha",
      "src/sub/b.txt": "beta",
    });

    // Single file copy.
    await box.files.copy("src/a.txt", "dest/a.txt");
    expect(await box.files.read("dest/a.txt")).toBe("alpha");

    // overwrite: false refuses existing target.
    await expect(
      box.files.copy("src/a.txt", "dest/a.txt", { overwrite: false }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Self-copy with overwrite: true is a no-op; overwrite: false fails.
    await box.files.copy("src/a.txt", "src/a.txt");
    expect(await box.files.read("src/a.txt")).toBe("alpha");
    await expect(
      box.files.copy("src/a.txt", "src/a.txt", { overwrite: false }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Missing source -> file_not_found.
    await expect(box.files.copy("missing.txt", "out.txt")).rejects.toMatchObject({
      code: "file_not_found",
    });

    // Directory without recursive fails.
    await expect(box.files.copy("src", "backup")).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Recursive directory copy works.
    await box.files.copy("src", "backup", { recursive: true });
    expect(await box.files.read("backup/a.txt")).toBe("alpha");
    expect(await box.files.read("backup/sub/b.txt")).toBe("beta");

    // Copying directory into itself fails.
    await expect(box.files.copy("src", "src/nested", { recursive: true })).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Type mismatch: file over directory and directory over file.
    await expect(box.files.copy("src/a.txt", "backup")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(box.files.copy("src", "dest/a.txt", { recursive: true })).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  test("move renames files and directories, enforces overwrite/hierarchy, and maps partial failure to outcome_unknown", async () => {
    await using box = await createSandbox(memory());

    await box.files.write({
      "a.txt": "one",
      "b.txt": "two",
      "dir/x.txt": "inside",
    });

    // overwrite: false refuses existing target.
    await expect(box.files.move("a.txt", "b.txt", { overwrite: false })).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Move file with overwrite: true.
    await box.files.move("a.txt", "b.txt");
    expect(await box.files.exists("a.txt")).toBe(false);
    expect(await box.files.read("b.txt")).toBe("one");

    // Move directory.
    await box.files.move("dir", "dir-moved");
    expect(await box.files.exists("dir")).toBe(false);
    expect(await box.files.read("dir-moved/x.txt")).toBe("inside");

    // Moving directory into itself or over its parent fails.
    await expect(box.files.move("dir-moved", "dir-moved/child")).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Partial failure: source remove fails after copy -> outcome_unknown.
    const base = memory();

    const flaky: Provider = {
      ...base,
      files: {
        ...base.files,
        remove: async () => {
          throw new SandboxError("transient delete error", { code: "unavailable" });
        },
      },
    };

    await using flakyBox = await createSandbox(flaky);
    await flakyBox.files.write("old.txt", "payload");
    await expect(flakyBox.files.move("old.txt", "new.txt")).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(await flakyBox.files.read("new.txt")).toBe("payload");
  });

  test("chmod updates permissions, validates modes, rejects symlinks, and uses shell fallback with --", async () => {
    await using box = await createSandbox(memory());
    await box.files.write("secret.env", "A=1\n");
    await box.files.chmod("secret.env", 0o600);
    expect((await box.run("stat -c %a secret.env")).stdout.trim()).toBe("600");

    await expect(box.files.chmod("missing.env", 0o600)).rejects.toMatchObject({
      code: "file_not_found",
    });
    await expect(box.files.chmod("secret.env", -1)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(box.files.chmod("secret.env", 0o10000)).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Provider without native fs.chmod falls back to shell `chmod <octal> -- <path>`,
    // rejects symlinks, and maps exit 127 to unsupported.
    const base = memory();
    const commands: string[] = [];
    let chmodExit = 0;

    const shellProvider: Provider = {
      ...base,
      name: "shell-mock",
      files: {
        ...base.files,
        chmod: undefined,
        stat: async (id, path) =>
          path === "/workspace/link"
            ? { path, type: "symlink", size: 0, modifiedAt: 0 }
            : base.files.stat(id, path),
      },
      exec: async (id, input) => {
        commands.push(input.command);

        if (input.command.startsWith("chmod ")) return { exitCode: chmodExit, timedOut: false };

        return base.exec(id, input);
      },
    };

    await using shellBox = await createSandbox(shellProvider);
    await shellBox.files.write("-dash.txt", "hi");
    await shellBox.files.chmod("-dash.txt", 0o640);
    expect(commands.at(-1)).toBe("chmod 00640 -- '/workspace/-dash.txt'");

    await expect(shellBox.files.chmod("link", 0o600)).rejects.toMatchObject({
      code: "invalid_argument",
    });

    chmodExit = 127;
    await expect(shellBox.files.chmod("-dash.txt", 0o600)).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("RPC helpers serialize concurrent appends and keep private modes on copy and move", async () => {
    await using box = await createSandbox(memory());
    await box.files.write("log.txt", "0");
    await Promise.all(["-A", "-B", "-C"].map((part) => box.files.append("log.txt", part)));
    const log = await box.files.read("log.txt");
    expect(log).toHaveLength(7);

    for (const part of ["-A", "-B", "-C"]) expect(log).toContain(part);

    await box.files.write("priv.txt", "secret", { mode: 0o600 });
    await box.files.copy("priv.txt", "priv-copy.txt");
    expect((await box.run("stat -c %a priv-copy.txt")).stdout.trim()).toBe("600");
    await box.files.move("priv.txt", "priv-moved.txt");
    expect((await box.run("stat -c %a priv-moved.txt")).stdout.trim()).toBe("600");
  });

  test("a guest helper that fails after starting reports outcome_unknown instead of replaying over RPC", async () => {
    const posix = await shellProvider();
    let rpcWrites = 0;

    const failing: Provider = {
      ...posix,
      files: {
        ...posix.files,
        write: async (id, path, data, options) => {
          rpcWrites++;

          return posix.files.write(id, path, data, options);
        },
      },
      exec: async (id, input) =>
        input.command.includes("python3")
          ? { exitCode: 1, timedOut: false }
          : posix.exec(id, input),
    };

    await using box = await createSandbox(failing);
    await expect(box.files.append("once.txt", "x")).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(rpcWrites).toBe(0);
  });

  test("chmod clears setgid on directories through the shell fallback", async () => {
    const posix = await shellProvider();

    const noPython: Provider = {
      ...posix,
      files: { ...posix.files, chmod: undefined },
      exec: async (id, input) =>
        input.command.includes("python3")
          ? { exitCode: 127, timedOut: false }
          : posix.exec(id, input),
    };

    await using box = await createSandbox(noPython);
    await box.run("mkdir -p /workspace/sgid && chmod 2755 /workspace/sgid");
    await box.files.chmod("sgid", 0o755);
    expect((await box.run("stat -c %a /workspace/sgid")).stdout.trim()).toBe("755");
  });

  test("search handles a large log and preserves line numbers across a multiline secret", async () => {
    await using box = await createSandbox(memory(), { secrets: { TOKEN: "hidden\nvalue" } });
    await box.files.write("log", "hit\n" + "x\n".repeat(150_000) + "hidden\nvalue hit");

    expect(await box.files.search("hit")).toEqual([
      { path: "/workspace/log", line: 1, text: "hit" },
      { path: "/workspace/log", line: 150_003, text: "[REDACTED] hit" },
    ]);
  });

  test("search stops listing directories at the last requested match in depth-first order", async () => {
    const base = memory();
    const listed: string[] = [];

    const files = {
      ...base.files,
      list(id: string, path: string) {
        listed.push(path);

        return base.files.list(id, path);
      },
    };

    await using box = await createSandbox({ ...base, files });
    await box.files.write({
      "a/file.txt": "hit",
      "a/ignore.log": "hit",
      "b.txt": "hit",
      "c/file.txt": "hit",
    });

    expect(await box.files.search("hit", { glob: "*.txt", maxMatches: 2 })).toEqual([
      { path: "/workspace/a/file.txt", line: 1, text: "hit" },
      { path: "/workspace/b.txt", line: 1, text: "hit" },
    ]);
    expect(listed).toEqual(["/workspace", "/workspace/a"]);
  });

  test("search never reveals secrets, including multiline ones and matches inside a secret", async () => {
    await using box = await createSandbox(memory(), {
      secrets: {
        KEY: "-----BEGIN KEY-----\nabc123def\n-----END KEY-----",
        TOKEN: "tok_live_9f8e7d",
      },
    });

    await box.files.write(
      "conf.txt",
      "intro\n-----BEGIN KEY-----\nabc123def\n-----END KEY-----\ntoken=tok_live_9f8e7d\nafter\n",
    );

    expect(await box.files.search("abc123")).toEqual([]);
    expect(await box.files.search("live_9f")).toEqual([]);
    expect(await box.files.search("after")).toEqual([
      { path: "/workspace/conf.txt", line: 6, text: "after" },
    ]);
    const [token] = await box.files.search("token=");
    expect(token).toMatchObject({ line: 5 });
    expect(token?.text).not.toContain("tok_live");
  });

  test("guest search falls through to the host when redacted matches used up maxMatches", async () => {
    await using box = await createSandbox(await shellProvider(), {
      secrets: { TOKEN: "needle-secret" },
    });

    await box.files.write({ "a.txt": "needle-secret\n", "b.txt": "plain needle\n" });
    expect(await box.files.search("needle", { maxMatches: 1 })).toEqual([
      { path: "/workspace/b.txt", line: 1, text: "plain needle" },
    ]);
  });

  test("RPC directory move preserves existing destination on nested symlink, and RPC copy preserves read-only dir modes", async () => {
    const base = memory();

    const withNestedLink: Provider = {
      ...base,
      files: {
        ...base.files,
        list: async (id, path) => {
          const entries = await base.files.list(id, path);

          if (path === "/workspace/src/sub")
            return [...entries, { path: `${path}/evil`, type: "symlink", size: 0, modifiedAt: 0 }];

          return entries;
        },
      },
    };

    await using linkBox = await createSandbox(withNestedLink);
    await linkBox.files.write({ "src/sub/ok.txt": "ok", "dest/keep.txt": "still-here" });
    await expect(linkBox.files.move("src", "dest")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await linkBox.files.read("dest/keep.txt")).toBe("still-here");

    await using box = await createSandbox(memory());
    await box.files.write("ro/sub/file.txt", "data", { mode: 0o400 });
    await box.files.chmod("ro/sub", 0o500);
    await box.files.chmod("ro", 0o555);
    await box.files.copy("ro", "ro-copy", { recursive: true });
    expect(await box.files.read("ro-copy/sub/file.txt")).toBe("data");
    expect((await box.run("stat -c %a ro-copy")).stdout.trim()).toBe("555");
    expect((await box.run("stat -c %a ro-copy/sub")).stdout.trim()).toBe("500");
    expect((await box.run("stat -c %a ro-copy/sub/file.txt")).stdout.trim()).toBe("400");
  });

  test("guest copy/move rejects destination subdir symlinks, handles read-only dirs and 255-byte names", async () => {
    await using box = await createSandbox(await shellProvider());
    await box.files.write({ "src/sub/file.txt": "payload", "outside/keep.txt": "orig" });
    await box.run("mkdir -p /workspace/dest && ln -s /workspace/outside /workspace/dest/sub");

    await expect(box.files.copy("src", "dest", { recursive: true })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await box.files.exists("outside/file.txt")).toBe(false);

    // Read-only source directory tree copies cleanly and preserves final directory modes.
    await box.files.write("ro/inner/a.txt", "secret", { mode: 0o400 });
    await box.files.chmod("ro/inner", 0o500);
    await box.files.chmod("ro", 0o555);

    try {
      await box.files.copy("ro", "ro-copy", { recursive: true });
      expect(await box.files.read("ro-copy/inner/a.txt")).toBe("secret");
      expect((await box.run("stat -c %a /workspace/ro-copy")).stdout.trim()).toBe("555");
      expect((await box.run("stat -c %a /workspace/ro-copy/inner")).stdout.trim()).toBe("500");
    } finally {
      await box.run("chmod -R 700 /workspace/ro /workspace/ro-copy 2>/dev/null || true");
    }

    // Valid 255-byte filenames work in guest copy and move without ENAMETOOLONG.
    const longFile = "a".repeat(255);
    const longDir = "d".repeat(255);
    await box.files.write("short.txt", "long-ok");
    await box.files.copy("short.txt", longFile);
    expect(await box.files.read(longFile)).toBe("long-ok");

    await box.files.write({ [`${longDir}/old.txt`]: "old", "newdir/fresh.txt": "fresh" });
    await box.files.move("newdir", longDir);
    expect(await box.files.read(`${longDir}/fresh.txt`)).toBe("fresh");
  });

  test("RPC append wraps retryable post-write chmod failure as non-retryable outcome_unknown", async () => {
    const base = memory();

    const flakyChmod: Provider = {
      ...base,
      files: {
        ...base.files,
        writeSupportsMode: false,
        chmod: async () => {
          throw new SandboxError("transient chmod failure", {
            code: "unavailable",
            retryable: true,
          });
        },
      },
    };

    await using box = await createSandbox(flakyChmod);
    let attempts = 0;

    await expect(
      withRetry(
        () => {
          attempts++;

          return box.files.append("audit.log", "once\n", { mode: 0o600 });
        },
        { attempts: 3, baseDelayMs: 0 },
      ),
    ).rejects.toMatchObject({ code: "outcome_unknown", retryable: false });

    expect(attempts).toBe(1);
    expect(await box.files.read("audit.log")).toBe("once\n");
  });

  test("recursive copy into an ancestor directory rejects with invalid_argument on guest and RPC without overwriting source", async () => {
    for (const provider of [await shellProvider(), memory()]) {
      await using box = await createSandbox(provider);
      await box.files.write({
        "app/staging/config.json": "staging",
        "app/staging/staging/config.json": "production",
      });

      await expect(box.files.copy("app/staging", "app", { recursive: true })).rejects.toMatchObject(
        { code: "invalid_argument" },
      );
      expect(await box.files.read("app/staging/config.json")).toBe("staging");
    }
  });

  test("failed RPC directory move preserves existing destination when a source file is unreadable", async () => {
    const posix = await shellProvider();

    const rpcPosix: Provider = {
      ...posix,
      files: {
        ...posix.files,
        checkpoints: "files",
      },
    };

    await using box = await createSandbox(rpcPosix);
    await box.files.write({
      "current-release/config.json": "known good",
      "next-release/config.json": "candidate",
    });

    await box.files.chmod("next-release/config.json", 0o000);

    try {
      await expect(box.files.move("next-release", "current-release")).rejects.toMatchObject({
        code: "provider",
      });
      expect(await box.files.read("current-release/config.json")).toBe("known good");
      expect(await box.files.exists("next-release/config.json")).toBe(true);
    } finally {
      await box.files.chmod("next-release/config.json", 0o600);
    }
  });
});
