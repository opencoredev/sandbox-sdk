import { describe, expect, test } from "vitest";
import { createSandbox, SandboxError } from "../src/index.js";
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

  test("RPC helpers serialize concurrent append, preserve modes, replace target dirs, and keep destination on failed move", async () => {
    // Concurrent appends on RPC path never drop payloads (#5).
    await using box = await createSandbox(memory());
    await box.files.write("log.txt", "0");
    await Promise.all([
      box.files.append("log.txt", "-A"),
      box.files.append("log.txt", "-B"),
      box.files.append("log.txt", "-C"),
    ]);
    const finalLog = await box.files.read("log.txt");
    expect(finalLog).toContain("-A");
    expect(finalLog).toContain("-B");
    expect(finalLog).toContain("-C");
    expect(finalLog.length).toBe(7);

    // RPC copy and move preserve 0o600 file permissions (#6).
    await box.files.write("priv.txt", "secret", { mode: 0o600 });
    await box.files.copy("priv.txt", "priv-copy.txt");
    expect((await box.run("stat -c %a priv-copy.txt")).stdout.trim()).toBe("600");
    await box.files.move("priv.txt", "priv-moved.txt");
    expect((await box.run("stat -c %a priv-moved.txt")).stdout.trim()).toBe("600");

    // Recursive copy with overwrite: true replaces destination directory instead of merging (#8).
    await box.files.write({
      "src-dir/keep.txt": "new",
      "dst-dir/stale.txt": "old",
    });
    await box.files.copy("src-dir", "dst-dir", { recursive: true, overwrite: true });
    expect(await box.files.read("dst-dir/keep.txt")).toBe("new");
    expect(await box.files.exists("dst-dir/stale.txt")).toBe(false);

    // Directory self-copy without recursive: true is rejected, and reverse overlap is rejected (#8).
    await expect(box.files.copy("src-dir", "src-dir")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await box.files.write("parent/child/f.txt", "x");
    await expect(
      box.files.copy("parent/child", "parent", { recursive: true }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    // Failed source read during RPC directory move preserves existing destination (#1).
    const base = memory();

    const failRead: Provider = {
      ...base,
      files: {
        ...base.files,
        read: async (id, path) => {
          if (path === "/workspace/src/bad.txt")
            throw new SandboxError("read failed", { code: "unavailable" });

          return base.files.read(id, path);
        },
      },
    };

    await using box2 = await createSandbox(failRead);
    await box2.files.write({
      "src/bad.txt": "x",
      "dst/precious.txt": "must-survive",
    });
    await expect(box2.files.move("src", "dst")).rejects.toMatchObject({ code: "unavailable" });
    expect(await box2.files.read("dst/precious.txt")).toBe("must-survive");
  });

  test("POSIX guest helpers reject nested symlinks, never replay after unclassified failure, replace target dirs, and clear setgid on chmod", async () => {
    const posix = await shellProvider();
    await using box = await createSandbox(posix);

    // Nested symlink inside source dir is rejected on both copy and move (#3).
    await box.files.write({ "sdir/ok.txt": "hi", "outside.txt": "out" });
    await box.run("ln -s /workspace/outside.txt /workspace/sdir/link.txt");
    await expect(box.files.copy("sdir", "cdir", { recursive: true })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(box.files.move("sdir", "mdir")).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // Recursive copy replaces existing target directory (removes destination-only files) (#8).
    await box.files.write({ "clean/a.txt": "fresh", "target/stale.txt": "gone" });
    await box.files.copy("clean", "target", { recursive: true, overwrite: true });
    expect(await box.files.read("target/a.txt")).toBe("fresh");
    expect(await box.files.exists("target/stale.txt")).toBe(false);

    // overwrite: false refuses existing target on POSIX file and dir copy/move (#4).
    await box.files.write("one.txt", "1");
    await box.files.write("two.txt", "2");
    await expect(box.files.copy("one.txt", "two.txt", { overwrite: false })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(box.files.move("one.txt", "two.txt", { overwrite: false })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await box.files.read("two.txt")).toBe("2");

    // chmod clears setgid bit on directories (#7) via guest Python and shell fallback.
    await box.run("mkdir -p /workspace/sgid && chmod 2755 /workspace/sgid");
    expect((await box.run("stat -c %a /workspace/sgid")).stdout.trim()).toBe("2755");
    await box.files.chmod("sgid", 0o755);
    expect((await box.run("stat -c %a /workspace/sgid")).stdout.trim()).toBe("755");

    // Also test shell fallback directly (without python3) clears setgid bit (#7).
    const noPython: Provider = {
      ...posix,
      exec: async (id, input) => {
        if (input.command.includes("python3")) return { exitCode: 127, timedOut: false };

        return posix.exec(id, input);
      },
    };

    await using shellOnlyBox = await createSandbox(noPython);
    await shellOnlyBox.run("mkdir -p /workspace/sgid2 && chmod 2755 /workspace/sgid2");
    await shellOnlyBox.files.chmod("sgid2", 0o755);
    expect((await shellOnlyBox.run("stat -c %a /workspace/sgid2")).stdout.trim()).toBe("755");

    // Unclassified guest exit code 1 NEVER falls back to RPC and replays append (#2).
    let rpcWrites = 0;

    const failAfterMutate: Provider = {
      ...posix,
      files: {
        ...posix.files,
        write: async (id, path, data, opts) => {
          rpcWrites++;

          return posix.files.write(id, path, data, opts);
        },
      },
      exec: async (id, input) => {
        if (input.command.includes("python3")) return { exitCode: 1, timedOut: false };

        return posix.exec(id, input);
      },
    };

    await using box3 = await createSandbox(failAfterMutate);
    await expect(box3.files.append("replay.txt", "once")).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(rpcWrites).toBe(0);
  });
});
