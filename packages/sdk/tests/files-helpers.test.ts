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
        readRange: async (id, path, range) => {
          if (path === "/workspace/src/bad.txt")
            throw new SandboxError("read failed", { code: "unavailable" });

          return (await base.files.read(id, path)).subarray(
            range.offset,
            range.offset + range.length,
          );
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

    // #7: POSIX append preserves requested special bits (setuid 04755) instead of clearing them on write.
    await box.files.append("suid.txt", "payload", { mode: 0o4755 });
    expect((await box.run("stat -c %a /workspace/suid.txt")).stdout.trim()).toBe("4755");

    // #8: Moving between two hard-link names removes the source name cleanly.
    await box.files.write("hl-a.txt", "shared");
    await box.run("ln /workspace/hl-a.txt /workspace/hl-b.txt");
    await box.files.move("hl-a.txt", "hl-b.txt");
    expect(await box.files.exists("hl-a.txt")).toBe(false);
    expect(await box.files.read("hl-b.txt")).toBe("shared");

    // #10: timeoutMs > 2_147_483_647 works on real shellProvider (non-memory adapter) without collapsing to 1ms.
    const longShell = await box.run("echo long-shell-ok", { timeoutMs: 2_147_483_648 });
    expect(longShell.ok).toBe(true);
    expect(longShell.stdout).toBe("long-shell-ok\n");
  });

  test("RPC rollback restores destination dir on write failure, non-retryable append mode error prevents replay, and 0555 dir copies cleanly", async () => {
    // #1: Destination write failure rolls back and restores original destination directory.
    const base = memory();
    let failNextDestWrite = false;

    const flakyDest: Provider = {
      ...base,
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          if (failNextDestWrite && path.startsWith("/workspace/dst/")) {
            failNextDestWrite = false;
            throw new SandboxError("transient write failure", { code: "unavailable" });
          }

          return base.files.write(id, path, data, opts);
        },
      },
    };

    await using box = await createSandbox(flakyDest);
    await box.files.write({ "src/new.txt": "fresh", "dst/old.txt": "keep-me" });
    failNextDestWrite = true;
    await expect(box.files.move("src", "dst")).rejects.toMatchObject({ code: "unavailable" });
    expect(await box.files.read("dst/old.txt")).toBe("keep-me");
    expect(await box.files.read("src/new.txt")).toBe("fresh");

    // #2: Pre-write chmod failure never writes private bytes; post-write chmod failure after RPC append throws non-retryable outcome_unknown so withRetry never appends twice.
    const base2 = memory();
    let chmodCalls = 0;

    const flakyChmod: Provider = {
      ...base2,
      files: {
        ...base2.files,
        writeSupportsMode: false,
        chmod: async (id, path, mode) => {
          chmodCalls++;

          if (chmodCalls === 1)
            throw new SandboxError("transient pre-chmod", { code: "unavailable" });

          if (chmodCalls === 3)
            throw new SandboxError("transient post-chmod", { code: "unavailable" });

          return base2.files.chmod?.(id, path, mode);
        },
      },
    };

    await using box2 = await createSandbox(flakyChmod);

    // Pre-write chmod failure removes the empty placeholder without exposing private bytes.
    await expect(box2.files.append("never.log", "SECRET", { mode: 0o600 })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await box2.files.exists("never.log")).toBe(false);

    // Post-write chmod failure (call #2 pre-locks 0600, write commits "A", call #3 post-chmod fails) throws non-retryable outcome_unknown.
    await expect(
      withRetry(() => box2.files.append("once.log", "A", { mode: 0o600 }), {
        attempts: 3,
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown", retryable: false });
    expect(await box2.files.read("once.log")).toBe("A");

    // #6: RPC recursive copy of a 0555 read-only directory populates children before applying 0555.
    const base3 = memory();
    const roDirs = new Set<string>();

    const enforceRoDir: Provider = {
      ...base3,
      files: {
        ...base3.files,
        chmod: async (id, path, mode) => {
          if (mode === 0o555) roDirs.add(path);
          else roDirs.delete(path);

          return base3.files.chmod?.(id, path, mode);
        },
        write: async (id, path, data, opts) => {
          const parent = path.slice(0, path.lastIndexOf("/"));

          if (roDirs.has(parent)) throw new SandboxError("EACCES", { code: "provider" });

          return base3.files.write(id, path, data, opts);
        },
      },
    };

    await using box3 = await createSandbox(enforceRoDir);
    await box3.files.write("ro/inner.txt", "hello");
    await box3.files.chmod("ro", 0o555);
    await box3.files.copy("ro", "ro-copy", { recursive: true });
    expect(await box3.files.read("ro-copy/inner.txt")).toBe("hello");
    expect((await box3.files.stat("ro-copy")).mode).toBe(0o555);
  });

  test("restores original destination on recoverable partial RPC remove", async () => {
    const base4 = memory();
    let failRemoveOnce = true;

    const partialRemove: Provider = {
      ...base4,
      files: {
        ...base4.files,
        remove: async (id, path, opts) => {
          if (failRemoveOnce && path === "/workspace/dst") {
            failRemoveOnce = false;
            await base4.files.remove(id, "/workspace/dst/keep.txt", { recursive: false });
            throw new SandboxError("partial remove failure", { code: "unavailable" });
          }

          return base4.files.remove(id, path, opts);
        },
      },
    };

    await using box4 = await createSandbox(partialRemove);
    await box4.files.write({ "src/a.txt": "new", "dst/keep.txt": "precious" });
    await expect(box4.files.copy("src", "dst", { recursive: true })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await box4.files.read("dst/keep.txt")).toBe("precious");
  });

  test("returns outcome_unknown when RPC rollback removal of a partial replacement fails", async () => {
    const baseMixed = memory();
    let removeDstCalls = 0;

    const failedRollbackRemove: Provider = {
      ...baseMixed,
      files: {
        ...baseMixed.files,
        write: async (id, path, data, opts) => {
          if (path === "/workspace/dst/b.txt") {
            throw new SandboxError("second write failed", { code: "unavailable", retryable: true });
          }

          return baseMixed.files.write(id, path, data, opts);
        },
        remove: async (id, path, opts) => {
          if (path === "/workspace/dst") {
            removeDstCalls++;

            if (removeDstCalls === 2) {
              throw new SandboxError("rollback remove failed", { code: "unavailable" });
            }
          }

          return baseMixed.files.remove(id, path, opts);
        },
      },
    };

    await using boxMixed = await createSandbox(failedRollbackRemove);
    await boxMixed.files.write({
      "src/a.txt": "new-a",
      "src/b.txt": "new-b",
      "dst/keep.txt": "old-keep",
    });
    await expect(boxMixed.files.copy("src", "dst", { recursive: true })).rejects.toMatchObject({
      code: "outcome_unknown",
      retryable: false,
    });
  });

  test("prevents mode-aware RPC append replay after ECONNREFUSED or retryable quota follow-up failure", async () => {
    const base5 = memory();
    let failWriteOnce = true;

    const flakyModeWrite: Provider = {
      ...base5,
      files: {
        ...base5.files,
        writeSupportsMode: true,
        write: async (id, path, data, opts) => {
          await base5.files.write(id, path, data, opts);

          if (failWriteOnce && path === "/workspace/once2.log") {
            failWriteOnce = false;

            const cause = Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            });

            throw new SandboxError("follow-up chmod request refused", {
              code: "unavailable",
              retryable: true,
              cause,
            });
          }
        },
      },
    };

    await using box5 = await createSandbox(flakyModeWrite);

    await expect(
      withRetry(() => box5.files.append("once2.log", "A", { mode: 0o600 }), { attempts: 3 }),
    ).rejects.toMatchObject({ code: "outcome_unknown", retryable: false });
    expect(await box5.files.read("once2.log")).toBe("A");

    // A retryable quota (HTTP 429) error from a follow-up chmod must also never replay the write.
    const baseQuota = memory();
    let failQuotaOnce = true;

    const rateLimitedFollowUp: Provider = {
      ...baseQuota,
      files: {
        ...baseQuota.files,
        writeSupportsMode: true,
        write: async (id, path, data, opts) => {
          await baseQuota.files.write(id, path, data, opts);

          if (failQuotaOnce && path === "/workspace/once429.log") {
            failQuotaOnce = false;
            throw new SandboxError("rate limited on follow-up chmod", {
              code: "quota",
              retryable: true,
            });
          }
        },
      },
    };

    await using boxQuota = await createSandbox(rateLimitedFollowUp);

    await expect(
      withRetry(() => boxQuota.files.append("once429.log", "A", { mode: 0o600 }), { attempts: 3 }),
    ).rejects.toMatchObject({ code: "outcome_unknown", retryable: false });
    expect(await boxQuota.files.read("once429.log")).toBe("A");
  });

  test("cleans up hidden backup directory when overwriting an owner-owned mode-0555 POSIX target", async () => {
    const posix = await shellProvider();
    await using box6 = await createSandbox(posix);
    await box6.files.write({ "fresh/ok.txt": "new", "ro-dst/old.txt": "old" });
    await box6.files.chmod("ro-dst", 0o555);
    await box6.files.copy("fresh", "ro-dst", { recursive: true, overwrite: true });
    expect(await box6.files.read("ro-dst/ok.txt")).toBe("new");

    const hiddenLeftovers = (await box6.files.list(".")).filter((e) => e.path.includes(".sdk-bak"));

    expect(hiddenLeftovers).toEqual([]);
  });

  test("rolls back newly created RPC destination directory on partial move failure so overwrite:false retry succeeds", async () => {
    const base = memory();
    let failSecondWrite = true;
    let dstWrites = 0;

    const flakyMoveProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          if (path.startsWith("/workspace/moved-dir/")) {
            dstWrites++;

            if (failSecondWrite && dstWrites === 2) {
              failSecondWrite = false;
              throw new SandboxError("transient write failure", {
                code: "unavailable",
                retryable: true,
              });
            }
          }

          return base.files.write(id, path, data, opts);
        },
      },
    };

    await using box = await createSandbox(flakyMoveProvider);
    await box.files.write({ "src-dir/a.txt": "alpha", "src-dir/b.txt": "beta" });

    await expect(
      box.files.move("src-dir", "moved-dir", { overwrite: false }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // Partial destination was rolled back so retry with overwrite:false succeeds cleanly.
    expect(await box.files.exists("moved-dir")).toBe(false);
    await box.files.move("src-dir", "moved-dir", { overwrite: false });
    expect(await box.files.read("moved-dir/a.txt")).toBe("alpha");
    expect(await box.files.read("moved-dir/b.txt")).toBe("beta");
    expect(await box.files.exists("src-dir")).toBe(false);

    // If rolling back the newly created partial destination also fails, report non-retryable outcome_unknown.
    const rollbackFailProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          if (path === "/workspace/broken-dst/b.txt") {
            throw new SandboxError("write failed", { code: "unavailable", retryable: true });
          }

          return base.files.write(id, path, data, opts);
        },
        remove: async (id, path, opts) => {
          if (path === "/workspace/broken-dst") {
            throw new SandboxError("rollback remove failed", { code: "unavailable" });
          }

          return base.files.remove(id, path, opts);
        },
      },
    };

    await using box2 = await createSandbox(rollbackFailProvider);
    await box2.files.write({ "src2/a.txt": "1", "src2/b.txt": "2" });

    await expect(box2.files.move("src2", "broken-dst", { overwrite: false })).rejects.toMatchObject(
      { code: "outcome_unknown", retryable: false },
    );
  });

  test("enforces 64 MiB combined-file guard on RPC files.append before reading and after growth", async () => {
    const maxBytes = 64 * 1024 * 1024;
    const base = memory();
    let readCalls = 0;

    const trackedProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        read: async (id, path) => {
          readCalls++;

          return base.files.read(id, path);
        },
        readRange: async (id, path, range) => {
          readCalls++;

          return (await base.files.read(id, path)).subarray(
            range.offset,
            range.offset + range.length,
          );
        },
      },
    };

    await using box = await createSandbox(trackedProvider);
    const full = new Uint8Array(maxBytes);
    await box.files.write("big.bin", full);

    // Exact 64 MiB combined size (appending 0 bytes) succeeds.
    await box.files.append("big.bin", new Uint8Array(0));
    expect((await box.files.stat("big.bin")).size).toBe(maxBytes);

    // 64 MiB + 1 byte is rejected BEFORE calling read().
    readCalls = 0;
    await expect(box.files.append("big.bin", "x")).rejects.toMatchObject({ code: "unsupported" });
    expect(readCalls).toBe(0);
    expect((await box.files.stat("big.bin")).size).toBe(maxBytes);

    // Single append > 64 MiB on a new file is also rejected before reading.
    await expect(
      box.files.append("too-big.bin", new Uint8Array(maxBytes + 1)),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(await box.files.exists("too-big.bin")).toBe(false);

    // RPC append on an existing file without readRange refuses an unbounded read.
    const noRangeProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        readRange: undefined,
      },
    };

    await using boxNoRange = await createSandbox(noRangeProvider);
    await boxNoRange.files.write("exists.txt", "abc");
    await expect(boxNoRange.files.append("exists.txt", "d")).rejects.toMatchObject({
      code: "unsupported",
    });

    // If the file grows past 64 MiB between stat() and readRange(), reject before allocating combined.
    const staleStatProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        stat: async (id, path) => {
          const st = await base.files.stat(id, path);

          return path === "/workspace/grew.bin" ? { ...st, size: 0 } : st;
        },
      },
    };

    await using boxGrew = await createSandbox(staleStatProvider);
    await boxGrew.files.write("grew.bin", new Uint8Array(maxBytes));
    await expect(boxGrew.files.append("grew.bin", "x")).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("RPC single-file copy/move protects private permissions on chmod/write failure and restores overwritten targets", async () => {
    const base = memory();
    const writtenBodies: Uint8Array[] = [];

    const failChmodProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        writeSupportsMode: false,
        write: async (id, path, data, opts) => {
          if (path === "/workspace/secret-copy.txt") writtenBodies.push(data.slice());

          return base.files.write(id, path, data, opts);
        },
        chmod: async (id, path, mode) => {
          if (path === "/workspace/secret-copy.txt")
            throw new SandboxError("chmod failed", { code: "unavailable", retryable: true });

          await base.files.chmod?.(id, path, mode);
        },
      },
    };

    await using box = await createSandbox(failChmodProvider);
    await box.files.write("secret-src.txt", "top-secret-bytes", { mode: 0o600 });

    await expect(box.files.copy("secret-src.txt", "secret-copy.txt")).rejects.toMatchObject({
      code: "unavailable",
    });

    // Zero private bytes were ever written before chmod succeeded, and the placeholder was removed.
    expect(writtenBodies.every((buf) => buf.length === 0)).toBe(true);
    expect(await box.files.exists("secret-copy.txt")).toBe(false);

    // Write-then-error on an existing destination must restore the original contents.
    const writeThenFailProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          await base.files.write(id, path, data, opts);

          if (path === "/workspace/existing-dst.txt" && new TextDecoder().decode(data) === "new")
            throw new SandboxError("write failed after commit", { code: "unavailable" });
        },
      },
    };

    await using box2 = await createSandbox(writeThenFailProvider);
    await box2.files.write({ "src.txt": "new", "existing-dst.txt": "original" });

    await expect(box2.files.copy("src.txt", "existing-dst.txt")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await box2.files.read("existing-dst.txt")).toBe("original");
  });

  test("RPC helpers handle 0400 read-only files, never widen 0600 targets before overwrite, lock dir/append pre-write modes, and enforce 64 MiB single-file cap", async () => {
    // 1. 0400 read-only copy/overwrite/rollback on !writeSupportsMode where writing to a read-only file throws EACCES.
    const base = memory();
    const trace: { op: string; path: string; mode?: number; len?: number }[] = [];
    let failNextDataWrite = false;

    const strictModes: Provider = {
      ...base,
      files: {
        ...base.files,
        writeSupportsMode: false,
        write: async (id, path, data) => {
          const cur = await base.files.stat(id, path).catch(() => undefined);

          if (cur?.mode !== undefined && (cur.mode & 0o200) === 0)
            throw new SandboxError(`EACCES writing read-only file ${path}`, { code: "auth" });

          const effectiveMode = cur?.mode ?? 0o644;
          trace.push({ op: "write", path, mode: effectiveMode, len: data.length });

          if (failNextDataWrite && data.length > 0 && path === "/workspace/existing-ro.txt") {
            failNextDataWrite = false;
            throw new SandboxError("transient write failure", { code: "unavailable" });
          }

          // Preserve existing mode (ignore opts.mode since writeSupportsMode is false).
          await base.files.write(id, path, data);

          if (cur?.mode !== undefined) await base.files.chmod?.(id, path, cur.mode);
          else await base.files.chmod?.(id, path, 0o644);
        },
        chmod: async (id, path, mode) => {
          trace.push({ op: "chmod", path, mode });
          await base.files.chmod?.(id, path, mode);
        },
      },
    };

    await using box = await createSandbox(strictModes);
    await box.files.write("ro-src.txt", "ro-secret");
    await box.files.chmod("ro-src.txt", 0o400);

    // Copy 0400 to fresh file succeeds and ends at 0400 without exposing bytes at 0644.
    trace.length = 0;
    await box.files.copy("ro-src.txt", "ro-fresh.txt");
    expect(await box.files.read("ro-fresh.txt")).toBe("ro-secret");
    expect((await box.files.stat("ro-fresh.txt")).mode).toBe(0o400);
    expect(
      trace.some(
        (ev) =>
          ev.op === "write" &&
          ev.path === "/workspace/ro-fresh.txt" &&
          (ev.len ?? 0) > 0 &&
          ((ev.mode ?? 0) & 0o077) !== 0,
      ),
    ).toBe(false);

    // Copy 0400 over existing 0644 file with injected write failure rolls back cleanly to 0644 + original bytes.
    await box.files.write("existing-ro.txt", "orig-public");
    failNextDataWrite = true;

    await expect(box.files.copy("ro-src.txt", "existing-ro.txt")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await box.files.read("existing-ro.txt")).toBe("orig-public");
    expect((await box.files.stat("existing-ro.txt")).mode).toBe(0o644);

    // Overwriting an existing 0600 file with a 0644 source NEVER widens to 0644 while old private bytes remain.
    await box.files.write("priv-target.txt", "old-private-data");
    await box.files.chmod("priv-target.txt", 0o600);
    await box.files.write("pub-src.txt", "new-public-data");
    trace.length = 0;

    await box.files.copy("pub-src.txt", "priv-target.txt");
    const privOps = trace.filter((ev) => ev.path === "/workspace/priv-target.txt");
    const firstWriteIdx = privOps.findIndex((ev) => ev.op === "write");
    const widenIdx = privOps.findIndex((ev) => ev.op === "chmod" && ((ev.mode ?? 0) & 0o077) !== 0);
    expect(firstWriteIdx).toBeGreaterThanOrEqual(0);
    expect(widenIdx).toBeGreaterThan(firstWriteIdx);
    expect(await box.files.read("priv-target.txt")).toBe("new-public-data");
    expect((await box.files.stat("priv-target.txt")).mode).toBe(0o644);

    // Recursive copy of a 0700 dir + 0600 file locks both dir and file before writing private bytes.
    await box.files.write("privdir/key.pem", "private-key-bytes");
    await box.files.chmod("privdir", 0o700);
    await box.files.chmod("privdir/key.pem", 0o600);
    trace.length = 0;

    await box.files.copy("privdir", "privdir-copy", { recursive: true });
    expect(
      trace.some(
        (ev) =>
          ev.op === "write" &&
          ev.path === "/workspace/privdir-copy/key.pem" &&
          (ev.len ?? 0) > 0 &&
          ((ev.mode ?? 0) & 0o077) !== 0,
      ),
    ).toBe(false);
    expect((await box.files.stat("privdir-copy")).mode).toBe(0o700);
    expect((await box.files.stat("privdir-copy/key.pem")).mode).toBe(0o600);

    // RPC new-file append with mode 0600 locks empty placeholder before writing private bytes.
    trace.length = 0;
    await box.files.append("priv-append.log", "secret-line\n", { mode: 0o600 });
    expect(
      trace.some(
        (ev) =>
          ev.op === "write" &&
          ev.path === "/workspace/priv-append.log" &&
          (ev.len ?? 0) > 0 &&
          ((ev.mode ?? 0) & 0o077) !== 0,
      ),
    ).toBe(false);
    expect((await box.files.stat("priv-append.log")).mode).toBe(0o600);

    // 2. Single-file RPC copy/move enforce 64 MiB cap before reading and require bounded readRange.
    let readCalled = false;

    const hugeFileProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        stat: async (id, path) => {
          const st = await base.files.stat(id, path);

          if (path === "/workspace/huge.bin") return { ...st, size: 64 * 1024 * 1024 + 1 };

          return st;
        },
        read: async (id, path) => {
          if (path === "/workspace/huge.bin") readCalled = true;

          return base.files.read(id, path);
        },
      },
    };

    await using hugeBox = await createSandbox(hugeFileProvider);
    await hugeBox.files.write("huge.bin", "x");

    await expect(hugeBox.files.copy("huge.bin", "huge-copy.bin")).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(hugeBox.files.move("huge.bin", "huge-move.bin")).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(readCalled).toBe(false);

    // RPC provider without readRange refuses single-file copy instead of invoking unbounded fs.read.
    const noRangeProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        readRange: undefined,
      },
    };

    await using noRangeBox = await createSandbox(noRangeProvider);
    await noRangeBox.files.write("small.txt", "hi");
    await expect(noRangeBox.files.copy("small.txt", "small2.txt")).rejects.toMatchObject({
      code: "unsupported",
    });

    // 3. Confirmed upfront write refusal during RPC append rolls back existing file mode (0400)
    // and removes empty placeholder for missing files.
    const baseRefuse = memory();

    const refuseDataWrite: Provider = {
      ...baseRefuse,
      files: {
        ...baseRefuse.files,
        writeSupportsMode: false,
        write: async (id, path, data) => {
          if (
            data.length > 0 &&
            (path === "/workspace/ro-append.txt" || path === "/workspace/new-refused.txt")
          )
            throw new SandboxError("write refused", { code: "unsupported", retryable: false });

          return baseRefuse.files.write(id, path, data);
        },
      },
    };

    await using refuseBox = await createSandbox(refuseDataWrite);
    await baseRefuse.files.write(
      refuseBox.id,
      "/workspace/ro-append.txt",
      new TextEncoder().encode("keep"),
    );
    await refuseBox.files.chmod("ro-append.txt", 0o400);

    await expect(
      refuseBox.files.append("ro-append.txt", "more", { mode: 0o600 }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect((await refuseBox.files.stat("ro-append.txt")).mode).toBe(0o400);

    await expect(
      refuseBox.files.append("new-refused.txt", "more", { mode: 0o600 }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(await refuseBox.files.exists("new-refused.txt")).toBe(false);
  });

  test("handles 255-byte destination basenames on guest copy and move without ENAMETOOLONG", async () => {
    const provider = await shellProvider();

    await using box = await createSandbox(provider);
    await box.files.write("src.txt", "max-len-payload");
    const longCopy = "a".repeat(255);
    const longMove = "b".repeat(255);

    await box.files.copy("src.txt", longCopy);
    expect(await box.files.read(longCopy)).toBe("max-len-payload");

    await box.files.move(longCopy, longMove);
    expect(await box.files.exists(longCopy)).toBe(false);
    expect(await box.files.read(longMove)).toBe("max-len-payload");
  });

  test("caps staged entry count on RPC recursive copy so empty-file trees cannot exhaust host memory", async () => {
    const base = memory();
    let reads = 0;

    const manyEntries = Array.from({ length: 10_005 }, (_, index) => ({
      path: `/workspace/many/f-${index}`,
      type: "file" as const,
      size: 0,
      mode: 0o644,
      modifiedAt: 0,
    }));

    const rpcOnly: Provider = {
      ...base,
      files: {
        ...base.files,
        list: async (id, path) =>
          path === "/workspace/many" ? manyEntries : base.files.list(id, path),
        stat: async (id, path) =>
          path === "/workspace/many"
            ? { path, type: "directory", size: 0, mode: 0o755, modifiedAt: 0 }
            : base.files.stat(id, path),
        readRange: async () => {
          reads++;

          return new Uint8Array(0);
        },
      },
    };

    await using box = await createSandbox(rpcOnly);

    await expect(
      box.files.copy("/workspace/many", "/workspace/many-copy", { recursive: true }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(reads).toBeLessThanOrEqual(10_000);
  });

  test("files.search redacts wrapped multiline derived secrets and readBoundedRpc handles short readRange replies safely", async () => {
    const token = "wrap_secret_token_".repeat(4);
    const b64 = Buffer.from(token, "utf8").toString("base64");
    const wrapped = `${b64.slice(0, 64)}\n${b64.slice(64)}`;

    await using box = await createSandbox(memory(), { secrets: { WRAP_TOK: token } });
    await box.files.write("wrapped.txt", `header\n${wrapped}\nafter-line\n`);

    expect(await box.files.search(b64.slice(0, 16))).toEqual([]);
    expect(await box.files.search(b64.slice(64, 76))).toEqual([]);
    expect(await box.files.search("after-line")).toEqual([
      { path: "/workspace/wrapped.txt", line: 4, text: "after-line" },
    ]);

    // Capped readRange adapter (at most 3 bytes per call) must move and append a 10-byte file intact.
    const base = memory();

    const cappedProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        readRange: async (id, path, range) => {
          const full = await base.files.read(id, path);
          const end = Math.min(full.length, range.offset + Math.min(range.length, 3));

          return range.offset >= full.length ? new Uint8Array(0) : full.subarray(range.offset, end);
        },
      },
    };

    await using cappedBox = await createSandbox(cappedProvider);
    await cappedBox.files.write("ten.txt", "0123456789");
    await cappedBox.files.move("ten.txt", "moved.txt");
    expect(await cappedBox.files.read("moved.txt")).toBe("0123456789");
    await cappedBox.files.append("moved.txt", "!");
    expect(await cappedBox.files.read("moved.txt")).toBe("0123456789!");

    // Truncated readRange adapter (stops early at 3 of 10 bytes) must reject before mutating or deleting source.
    const shortProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        readRange: async (id, path, range) => {
          if (range.offset > 0) return new Uint8Array(0);

          return (await base.files.read(id, path)).subarray(0, 3);
        },
      },
    };

    await using shortBox = await createSandbox(shortProvider);
    await shortBox.files.write("keep.txt", "0123456789");
    await expect(shortBox.files.move("keep.txt", "lost.txt")).rejects.toMatchObject({
      code: "provider",
    });
    expect(await shortBox.files.read("keep.txt")).toBe("0123456789");
    expect(await shortBox.files.exists("lost.txt")).toBe(false);

    // Guest search falling through when a redacted line consumes maxMatches still finds later visible matches.
    const shProv = await shellProvider();
    let guestSearchExecs = 0;

    const guestSearchProv: Provider = {
      ...shProv,
      exec: async (id, opts) => {
        guestSearchExecs++;

        return shProv.exec(id, opts);
      },
      files: {
        ...shProv.files,
        listOrder: "name",
      },
    };

    await using shBox = await createSandbox(guestSearchProv, {
      secrets: { PRIV: "private_alpha_12345" },
    });

    await shBox.files.write("hits.txt", "private_alpha_12345\nalpha clean\n");
    guestSearchExecs = 0;
    expect(await shBox.files.search("alpha", { maxMatches: 1 })).toEqual([
      { path: "/workspace/hits.txt", line: 2, text: "alpha clean" },
    ]);
    expect(guestSearchExecs).toBeGreaterThan(0);

    // Host search rejects oversized files (> 64 MiB) before downloading them.
    let readBigCalls = 0;

    const hugeListProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        listOrder: undefined,
        list: async (id, path) =>
          (await base.files.list(id, path)).map((e) =>
            e.path.endsWith("/huge.bin") ? { ...e, size: 64 * 1024 * 1024 + 1 } : e,
          ),
        read: async (id, path) => {
          if (path.endsWith("/huge.bin")) readBigCalls++;

          return base.files.read(id, path);
        },
      },
    };

    await using hugeBox = await createSandbox(hugeListProvider);
    await hugeBox.files.write("huge.bin", "small");
    await expect(hugeBox.files.search("small")).rejects.toMatchObject({ code: "unsupported" });
    expect(readBigCalls).toBe(0);

    // Standalone padded and unpadded base64 of 22-byte and 23-byte secrets (not divisible by 3)
    // redact completely without leaking trailing characters.
    const key22 = "sk_live_0123456789abcd";
    const key23 = "sk_live_0123456789abcde";
    const key22Pad = Buffer.from(key22, "utf8").toString("base64");
    const key22Unpad = key22Pad.replace(/=+$/, "");
    const key23Pad = Buffer.from(key23, "utf8").toString("base64");
    const key23Unpad = key23Pad.replace(/=+$/, "");

    await using b64Box = await createSandbox(memory(), {
      secrets: { KEY22: key22, KEY23: key23 },
    });

    await b64Box.files.write(
      "b64.txt",
      `p22=${key22Pad}\nu22=${key22Unpad}\np23=${key23Pad}\nu23=${key23Unpad}\n`,
    );
    expect(await b64Box.files.search("=")).toEqual([
      { path: "/workspace/b64.txt", line: 1, text: "p22=[REDACTED]" },
      { path: "/workspace/b64.txt", line: 2, text: "u22=[REDACTED]" },
      { path: "/workspace/b64.txt", line: 3, text: "p23=[REDACTED]" },
      { path: "/workspace/b64.txt", line: 4, text: "u23=[REDACTED]" },
    ]);

    // Whitespace-padded secrets with many URL/JSON/base64 forms still retain hex forms for the trimmed secret.
    const richSecret = `  ${"password???~~~'\"/ +(!)".repeat(4)}\n`;
    const trimmedHex = Buffer.from(richSecret.trim(), "utf8").toString("hex");

    await using richBox = await createSandbox(memory(), { secrets: { RICH: richSecret } });
    await richBox.files.write("rich.txt", `hex=${trimmedHex}\n`);
    expect(await richBox.files.search("hex=")).toEqual([
      { path: "/workspace/rich.txt", line: 1, text: "hex=[REDACTED]" },
    ]);
  });
});
