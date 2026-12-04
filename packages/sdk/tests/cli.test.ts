import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createSandbox, SandboxError } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { isString } from "../src/shared/narrow.js";
import { isPeerResolvable } from "../src/cli/providers.js";
import { runCli, type CliIo } from "../src/cli/run.js";

function makeIo(overrides: Partial<CliIo> = {}) {
  let stdout = "";
  let stderr = "";

  const io: CliIo = {
    env: {},
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    checkTar: async () => true,
    checkDocker: async () => false,
    resolvePeer: () => false,
    ...overrides,
  };

  return { io, getStdout: () => stdout, getStderr: () => stderr };
}

const providersOutputSchema = z.object({
  providers: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      configured: z.boolean(),
    }),
  ),
});

const doctorOutputSchema = z.object({
  runtime: z.object({ ok: z.boolean() }),
  tar: z.object({ available: z.boolean() }),
  docker: z.object({ reachable: z.boolean() }),
  providers: z.array(
    z.object({
      name: z.string(),
      usable: z.boolean(),
      peerInstalled: z.boolean(),
    }),
  ),
});

const runOutputSchema = z.object({
  sandboxId: z.string(),
  kept: z.boolean(),
  result: z.object({ ok: z.boolean(), stdout: z.string() }),
});

const listOutputSchema = z.object({
  sandboxes: z.array(z.object({ id: z.string() })),
});

const rpcLineSchema = z.object({ jsonrpc: z.string() });

describe("sandbox-sdk CLI", () => {
  test("prints help and version cleanly", async () => {
    const help = makeIo();
    expect(await runCli(["--help"], help.io)).toBe(0);
    expect(help.getStdout()).toContain("Usage: sandbox-sdk");
    expect(help.getStdout()).toContain("--secret-env");

    const ver = makeIo();
    expect(await runCli(["--version", "--json"], ver.io)).toBe(0);
    expect(JSON.parse(ver.getStdout())).toMatchObject({ version: expect.any(String) });
  });

  test("lists providers and filters configured ones without leaking values", async () => {
    const secret = "e2b_secret_do_not_print_987654";
    const all = makeIo({ env: { E2B_API_KEY: secret } });
    expect(await runCli(["providers", "--json"], all.io)).toBe(0);
    expect(all.getStdout()).not.toContain(secret);

    const parsed = providersOutputSchema.parse(JSON.parse(all.getStdout()));

    expect(parsed.providers.length).toBe(25);
    expect(parsed.providers.find((p) => p.name === "e2b")?.status).toBe("ready");
    expect(parsed.providers.find((p) => p.name === "daytona")?.status).toBe("unconfigured");

    const onlyConfigured = makeIo({ env: { E2B_API_KEY: secret } });
    expect(await runCli(["providers", "--configured", "--json"], onlyConfigured.io)).toBe(0);
    const filtered = providersOutputSchema.parse(JSON.parse(onlyConfigured.getStdout()));
    expect(filtered.providers.some((p) => p.name === "e2b")).toBe(true);
    expect(filtered.providers.some((p) => p.name === "daytona")).toBe(false);
  });

  test("doctor reports runtime, tar, Docker, peer resolution, and provider readiness", async () => {
    const { io, getStdout } = makeIo({
      env: { VERCEL_OIDC_TOKEN: "oidc_tok_secret_value" },
      resolvePeer: (pkg) => pkg === "@vercel/sandbox",
      checkDocker: async () => false,
    });

    expect(await runCli(["doctor", "--json"], io)).toBe(0);
    expect(getStdout()).not.toContain("oidc_tok_secret_value");

    const report = doctorOutputSchema.parse(JSON.parse(getStdout()));

    expect(report.runtime.ok).toBe(true);
    expect(report.tar.available).toBe(true);
    expect(report.docker.reachable).toBe(false);
    expect(report.providers.find((p) => p.name === "vercel")?.usable).toBe(true);
    expect(report.providers.find((p) => p.name === "local")?.usable).toBe(false);
    expect(report.providers.find((p) => p.name === "memory")?.usable).toBe(true);
  });

  test("run, exec, and list execute commands with --secret-env redaction and safe multi-arg quoting", async () => {
    const provider = memory();
    const secret = "ghp_cli_secret_value_1234567890";

    // Rejects raw --secret flag with exit 2.
    const rawSecret = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(["run", "--provider", "memory", "--secret", "A=1", "echo hi"], rawSecret.io),
    ).toBe(2);
    expect(rawSecret.getStderr()).toContain("--secret-env");

    // Rejects missing --secret-env variable with exit 2.
    const missingSecret = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--secret-env", "MISSING_TOK", "echo hi"],
        missingSecret.io,
      ),
    ).toBe(2);

    // Run with --secret-env and --keep, verify secret redacted in JSON and sandbox stays listed.
    const runOut = makeIo({
      env: { MY_TOKEN: secret },
      providers: { memory: () => provider },
    });

    expect(
      await runCli(
        [
          "run",
          "--provider",
          "memory",
          "--keep",
          "--secret-env",
          "MY_TOKEN",
          "--json",
          "--",
          "echo",
          `hello ${secret}`,
        ],
        runOut.io,
      ),
    ).toBe(0);

    expect(runOut.getStdout()).not.toContain(secret);
    const runJson = runOutputSchema.parse(JSON.parse(runOut.getStdout()));

    expect(runJson.kept).toBe(true);
    expect(runJson.result.ok).toBe(true);
    expect(runJson.result.stdout).toBe("hello [REDACTED]\n");

    // List finds the kept sandbox.
    const listOut = makeIo({ providers: { memory: () => provider } });
    expect(await runCli(["list", "--provider", "memory", "--json"], listOut.io)).toBe(0);
    const listed = listOutputSchema.parse(JSON.parse(listOut.getStdout()));
    expect(listed.sandboxes.map((s) => s.id)).toContain(runJson.sandboxId);

    // Exec attaches to existing sandbox, runs command, and leaves it running.
    const execOut = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(
        ["exec", "--provider", "memory", runJson.sandboxId, "--", "echo", "from exec"],
        execOut.io,
      ),
    ).toBe(0);
    expect(execOut.getStdout()).toBe("from exec\n");

    // Non-zero exit code propagates accurately.
    const failOut = makeIo({ providers: { memory: () => provider } });
    expect(await runCli(["run", "--provider", "memory", "exit 9"], failOut.io)).toBe(9);

    // Cleanup kept sandbox.
    const box = await createSandbox(provider, { key: "cleanup-check" });
    await box.destroy();
    await provider.destroy(runJson.sandboxId);
  });

  test("mcp subcommand keeps stdout strictly JSON-RPC and cleans up ephemeral sandbox", async () => {
    const provider = memory();
    const secret = "sk_mcp_cli_secret_987654321";

    async function* input() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cli-test", version: "1.0.0" },
        },
      })}\n`;
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run", arguments: { command: `echo ${secret}` } },
      })}\n`;
    }

    const { io, getStdout, getStderr } = makeIo({
      env: { API_SECRET: secret },
      stdin: input(),
      providers: { memory: () => provider },
    });

    expect(
      await runCli(
        ["mcp", "--provider", "memory", "--secret-env", "API_SECRET", "--allow", "run"],
        io,
      ),
    ).toBe(0);

    expect(getStderr()).toBe("");
    const lines = getStdout().trim().split("\n");
    expect(lines).toHaveLength(2);

    // Every stdout line must be valid JSON-RPC and never contain the secret.
    for (const line of lines) {
      expect(line).not.toContain(secret);
      const parsed = rpcLineSchema.parse(JSON.parse(line));
      expect(parsed.jsonrpc).toBe("2.0");
    }

    // Ephemeral sandbox was destroyed after stdin closed.
    expect(await provider.list({})).toHaveLength(0);
  });

  function cliSubprocessSpec() {
    const distPath = resolve(import.meta.dirname, "../dist/cli.js");

    if (existsSync(distPath)) return { command: "node", prefix: [distPath] };

    return { command: "bun", prefix: [resolve(import.meta.dirname, "../src/cli.ts")] };
  }

  test("CLI executes end-to-end as a subprocess (dist/cli.js via node or src/cli.ts via bun)", () => {
    const cli = cliSubprocessSpec();

    const run = spawnSync(
      cli.command,
      [...cli.prefix, "run", "--provider", "memory", "echo cli-subprocess"],
      {
        encoding: "utf8",
        timeout: 30_000,
      },
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("cli-subprocess\n");
  });

  test("hardens --json output, recovered metadata redaction, per-command flags, Daytona JWT, peer resolution, and >32-bit timeoutMs", async () => {
    const provider = memory();

    // #14: --json with credential-shaped text (`password: configured`) must stay valid JSON.
    const credJson = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--json", "--", "echo", "password: configured"],
        credJson.io,
      ),
    ).toBe(0);

    const parsedCred = runOutputSchema.parse(JSON.parse(credJson.getStdout()));
    expect(parsedCred.result.ok).toBe(true);
    expect(parsedCred.result.stdout).not.toContain("configured");

    // #11: exec --json reattaching to a sandbox redacts recovered secrets in metadata (cwd, key).
    const recoveredSecret = "sk_live_recovered_meta_secret_445566";

    const original = await createSandbox(provider, {
      key: `team-${recoveredSecret}`,
      secrets: { RECOVERED: recoveredSecret },
    });

    await original.files.write(`${recoveredSecret}/f.txt`, "hi");
    await original.close();

    const reattach = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(
        [
          "exec",
          "--provider",
          "memory",
          "--cwd",
          `/workspace/${recoveredSecret}`,
          "--json",
          original.id,
          "--",
          "echo",
          "ok",
        ],
        reattach.io,
      ),
    ).toBe(0);
    expect(reattach.getStdout()).not.toContain(recoveredSecret);
    expect(JSON.parse(reattach.getStdout())).toMatchObject({
      result: { ok: true, cwd: "/workspace/[REDACTED]" },
    });
    await provider.destroy(original.id);

    // #16: real peer resolution finds installed peers whose exports hide package.json (e.g. modal, railway, @upstash/box).
    expect(isPeerResolvable("modal")).toBe(true);
    expect(isPeerResolvable("railway")).toBe(true);
    expect(isPeerResolvable("@upstash/box")).toBe(true);
    expect(isPeerResolvable("@nonexistent/definitely-missing-peer-xyz")).toBe(false);

    // #17: Daytona JWT + organization ID counts as configured and ready in doctor.
    const daytonaJwt = makeIo({
      env: { DAYTONA_JWT_TOKEN: "jwt_tok_123", DAYTONA_ORGANIZATION_ID: "org_123" },
    });

    expect(await runCli(["doctor", "--provider", "daytona", "--json"], daytonaJwt.io)).toBe(0);
    expect(daytonaJwt.getStdout()).not.toContain("jwt_tok_123");

    // #18: per-command flag validation rejects wrong-subcommand flags and missing flag values.
    const wrongFlag = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(["run", "--provider", "memory", "--id", "sb_1", "echo hi"], wrongFlag.io),
    ).toBe(2);

    const missingVal = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(["run", "--provider", "memory", "--key", "--keep", "echo hi"], missingVal.io),
    ).toBe(2);

    const extraPositional = makeIo();
    expect(await runCli(["providers", "extra-arg"], extraPositional.io)).toBe(2);

    // #19: timeoutMs > 2_147_483_647 works cleanly without returning 124.
    const longTimeout = makeIo({ providers: { memory: () => provider } });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--timeout-ms", "2147483648", "--", "echo", "long-ok"],
        longTimeout.io,
      ),
    ).toBe(0);
    expect(longTimeout.getStdout()).toBe("long-ok\n");

    // Nit 2: per-command --help documents command-specific options.
    const provHelp = makeIo();
    expect(await runCli(["providers", "--help"], provHelp.io)).toBe(0);
    expect(provHelp.getStdout()).toContain("--configured");

    // #19: list --json preserves own `__proto__` string label.
    const protoBox = await createSandbox(provider, {
      labels: Object.defineProperty({}, "__proto__", {
        value: "kept",
        enumerable: true,
        configurable: true,
        writable: true,
      }),
    });

    const protoList = makeIo({ providers: { memory: () => provider } });
    expect(await runCli(["list", "--provider", "memory", "--json"], protoList.io)).toBe(0);
    expect(protoList.getStdout()).toContain('"__proto__": "kept"');
    await protoBox.destroy();

    // #20: Vercel doctor follows vercel/provider.ts precedence (VERCEL_TOKEN without team+project is unconfigured even if OIDC is set).
    const vercelConflict = makeIo({
      env: { VERCEL_OIDC_TOKEN: "oidc_tok", VERCEL_TOKEN: "explicit_tok" },
      resolvePeer: (pkg) => pkg === "@vercel/sandbox",
    });

    expect(await runCli(["doctor", "--provider", "vercel", "--json"], vercelConflict.io)).toBe(1);
    const vercelReport = JSON.parse(vercelConflict.getStdout());
    expect(vercelReport.providers[0].usable).toBe(false);
    expect(vercelReport.providers[0].configured).toBe(false);

    // #14 (Round 4): Whitespace VERCEL_TOKEN matches vercel/provider.ts (explicit token mode requires IDs).
    const vercelWhitespace = makeIo({
      env: { VERCEL_OIDC_TOKEN: "oidc_tok", VERCEL_TOKEN: "   " },
      resolvePeer: (pkg) => pkg === "@vercel/sandbox",
    });

    expect(await runCli(["doctor", "--provider", "vercel", "--json"], vercelWhitespace.io)).toBe(1);

    // Modal doctor validates active/selected ~/.modal.toml profiles and OAuth-only env credentials.
    const fakeHome = mkdtempSync(join(tmpdir(), "sdk-modal-home-"));

    try {
      // Empty config file is NOT configured.
      writeFileSync(join(fakeHome, ".modal.toml"), "");

      const emptyModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], emptyModal.io)).toBe(1);

      // Inactive or incomplete token pair is NOT configured.
      writeFileSync(join(fakeHome, ".modal.toml"), '[default]\ntoken_id = "ak-only"\n');

      const incompleteModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], incompleteModal.io)).toBe(1);

      // Active profile with complete token pair IS configured.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n',
      );

      const activeModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], activeModal.io)).toBe(0);

      // OAuth-only env credentials (without conflicting token config) ARE configured.
      const oauthModal = makeIo({
        env: {
          HOME: join(fakeHome, "no-config"),
          MODAL_OAUTH_REFRESH_TOKEN: "rt-1",
          MODAL_OAUTH_CLIENT_ID: "cid-1",
          MODAL_OAUTH_CLIENT_SECRET: "csec-1",
        },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], oauthModal.io)).toBe(0);

      // Token + OAuth together conflict in ModalClient and must report unconfigured.
      const conflictModal = makeIo({
        env: {
          HOME: fakeHome,
          MODAL_OAUTH_REFRESH_TOKEN: "rt-1",
          MODAL_OAUTH_CLIENT_ID: "cid-1",
          MODAL_OAUTH_CLIENT_SECRET: "csec-1",
        },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], conflictModal.io)).toBe(1);

      // Quoted TOML keys in an active profile ARE configured.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\n"token_id" = "ak-q"\n"token_secret" = "as-q"\n',
      );

      const quotedModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], quotedModal.io)).toBe(0);

      // Malformed TOML discards the entire file (matching smol-toml in the Modal peer).
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n[invalid\n',
      );

      const malformedModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], malformedModal.io)).toBe(1);

      // Invalid OAuth JWT key is rejected; valid 2048-bit RSA key is accepted.
      const badJwtModal = makeIo({
        env: {
          HOME: join(fakeHome, "no-config"),
          MODAL_OAUTH_REFRESH_TOKEN: "rt-1",
          MODAL_OAUTH_CLIENT_ID: "cid-1",
          MODAL_OAUTH_JWT_KEY: "not-a-pem-key",
        },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], badJwtModal.io)).toBe(1);

      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });

      const validJwtModal = makeIo({
        env: {
          HOME: join(fakeHome, "no-config"),
          MODAL_OAUTH_REFRESH_TOKEN: "rt-1",
          MODAL_OAUTH_CLIENT_ID: "cid-1",
          MODAL_OAUTH_JWT_KEY: privateKey,
        },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], validJwtModal.io)).toBe(0);

      // Static array extended by [[array]] is invalid TOML and discards the file.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        'other = []\n[[other]]\nx = 1\n[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n',
      );

      const staticArrModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], staticArrModal.io)).toBe(1);

      // Reopening a dotted-key table or extending an explicit subtable via dotted key is invalid TOML.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        'a.b = 1\n[a]\nc = 2\n[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n',
      );

      const dottedReopenModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], dottedReopenModal.io)).toBe(
        1,
      );

      // Dotted assignment through an implicit header parent is also invalid TOML.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[a.b.c]\nx = 1\n[a]\nb.y = 2\n[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n',
      );

      const implicitParentModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(
        await runCli(["doctor", "--provider", "modal", "--json"], implicitParentModal.io),
      ).toBe(1);

      // Numeric profile keys follow JS Object.entries order ([1] selected before [2]).
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[2]\nactive = true\ntoken_id = "ak-2"\ntoken_secret = "as-2"\n[1]\nactive = true\ntoken_id = "only-1"\n',
      );

      const numericOrderModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], numericOrderModal.io)).toBe(
        1,
      );

      // Strict TOML inline whitespace rejects trailing NBSP (\u00A0), and year 0000 is a leap year.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nextra = true\u00A0\n',
      );

      const nbspModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], nbspModal.io)).toBe(1);

      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nextra = 0000-02-29\n',
      );

      const yearZeroLeapModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], yearZeroLeapModal.io)).toBe(
        0,
      );

      // Unsafe integer (> MAX_SAFE_INTEGER) is rejected to match modal's smol-toml parser.
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nn = 9007199254740993\n',
      );

      const unsafeIntModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], unsafeIntModal.io)).toBe(1);

      // Modal TOML parses `inf` as truthy Infinity and rejects leap-second `23:59:60` (matching smol-toml).
      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = inf\ntoken_id = "ak-1"\ntoken_secret = "as-1"\n',
      );

      const infModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], infModal.io)).toBe(0);

      writeFileSync(
        join(fakeHome, ".modal.toml"),
        '[default]\nactive = true\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nx = 23:59:60\n',
      );

      const leapSecModal = makeIo({
        env: { HOME: fakeHome },
        resolvePeer: (pkg) => pkg === "modal",
      });

      expect(await runCli(["doctor", "--provider", "modal", "--json"], leapSecModal.io)).toBe(1);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }

    // Local doctor matches local/docker.ts DOCKER_HOST validation (rejects padded/relative unix:// URLs).
    const sockDir = mkdtempSync(join(tmpdir(), "sdk-docker-sock-"));
    const sockPath = join(sockDir, "docker.sock");
    const sockServer = createServer();

    await new Promise<void>((resolveListen) => {
      sockServer.listen(sockPath, () => resolveListen());
    });

    try {
      const paddedDocker = makeIo({
        env: { DOCKER_HOST: ` unix://${sockPath}` },
        checkDocker: undefined,
      });

      expect(await runCli(["doctor", "--provider", "local", "--json"], paddedDocker.io)).toBe(1);

      const exactDocker = makeIo({
        env: { DOCKER_HOST: `unix://${sockPath}` },
        checkDocker: undefined,
      });

      expect(await runCli(["doctor", "--provider", "local", "--json"], exactDocker.io)).toBe(0);
    } finally {
      await new Promise<void>((resolveClose) => {
        sockServer.close(() => resolveClose());
      });
      rmSync(sockDir, { recursive: true, force: true });
    }

    // Top-level help groups options strictly per supported command.
    const rootHelp = makeIo();
    expect(await runCli(["--help"], rootHelp.io)).toBe(0);
    expect(rootHelp.getStdout()).toContain("SANDBOX_PROVIDER for run, exec, list, mcp");
    expect(rootHelp.getStdout()).toContain("doctor, providers, run, exec, list");
    expect(rootHelp.getStdout()).toContain("Run options:");
    expect(rootHelp.getStdout()).toContain("Run / exec options:");
  });

  test("CLI mcp exits 130 on SIGTERM and exits cleanly when stdout closes while stdin stays open", async () => {
    const cli = cliSubprocessSpec();

    const child = spawn(cli.command, [...cli.prefix, "mcp", "--provider", "memory"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "1.0.0" } } })}\n`,
    );

    // Wait for initialize response before sending SIGTERM while keeping stdin open (#15).
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("MCP init timed out")), 5000);

      const check = () => {
        if (stdout.includes("\n")) {
          clearTimeout(timer);
          resolveReady();
        } else {
          setTimeout(check, 20);
        }
      };

      check();
    });

    child.kill("SIGTERM");

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(new Error("CLI MCP did not exit promptly after SIGTERM"));
      }, 5000);

      child.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(exitCode).toBe(130);

    // Closing stdout while stdin stays open must also terminate the MCP server cleanly.
    const stdoutCloseChild = spawn(cli.command, [...cli.prefix, "mcp", "--provider", "memory"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let readyOut = "";
    stdoutCloseChild.stdout.setEncoding("utf8");
    stdoutCloseChild.stdout.on("data", (chunk: string) => {
      readyOut += chunk;
    });

    stdoutCloseChild.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "1.0.0" } } })}\n`,
    );

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("MCP init timed out")), 5000);

      const check = () => {
        if (readyOut.includes("\n")) {
          clearTimeout(timer);
          resolveReady();
        } else {
          setTimeout(check, 20);
        }
      };

      check();
    });

    // Close the reading end of stdout while keeping stdin open, then send a request so a write hits closed stdout.
    stdoutCloseChild.stdout.destroy();
    stdoutCloseChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);

    const closedExitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        stdoutCloseChild.kill("SIGKILL");
        rejectExit(new Error("CLI MCP did not exit after stdout closed"));
      }, 5000);

      stdoutCloseChild.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(closedExitCode).toBe(0);
  });

  test("scrubs plain-text list output and list --json label keys", async () => {
    const base = memory();
    const secret = "cli_list_secret_9988";

    const leakingListProvider = {
      ...base,
      list: async (filter?: Readonly<Record<string, string>>) => [
        {
          id: `sbx_token=${secret}`,
          provider: base.name,
          state: "running" as const,
          key: `Bearer ${secret}`,
          labels: { ...filter, [`token=${secret}`]: `Bearer ${secret}` },
          createdAt: Date.now(),
        },
      ],
    };

    const listIo = makeIo({
      env: { E2B_API_KEY: secret },
      providers: { memory: () => leakingListProvider },
    });

    expect(await runCli(["list", "--provider", "memory"], listIo.io)).toBe(0);
    expect(listIo.getStdout()).not.toContain(secret);
    expect(listIo.getStdout()).toContain("[REDACTED]");

    const listJsonIo = makeIo({
      env: { E2B_API_KEY: secret },
      providers: { memory: () => leakingListProvider },
    });

    expect(await runCli(["list", "--provider", "memory", "--json"], listJsonIo.io)).toBe(0);
    expect(listJsonIo.getStdout()).not.toContain(secret);

    const parsedList = z
      .object({
        provider: z.string(),
        sandboxes: z.array(
          z.object({
            id: z.string(),
            labels: z.record(z.string(), z.string()),
          }),
        ),
      })
      .parse(JSON.parse(listJsonIo.getStdout()));

    expect(parsedList.sandboxes[0]?.labels["token=[REDACTED]"]).toBe("Bearer [REDACTED]");
  });

  test("run/exec interrupt exit 130, broken pipe exit 141, backpressure truncation exit 1, async non-streaming flush, and mcp cleanup", async () => {
    const base = memory();

    // Streaming run awaits async stdout backpressure and exits 130 with cleanup on abort while blocked.
    let writeStarted!: () => void;

    const writeHit = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });

    let releasePipe!: () => void;

    const pipeGate = new Promise<void>((resolve) => {
      releasePipe = resolve;
    });

    let destroyCalls = 0;

    const trackedProvider = {
      ...base,
      destroy: async (id: string) => {
        destroyCalls++;

        return base.destroy(id);
      },
    };

    const ac = new AbortController();

    const blockedRunIo = makeIo({
      providers: { memory: () => trackedProvider },
      signal: ac.signal,
      stdout: async () => {
        writeStarted();
        await pipeGate;
      },
    });

    const pendingRun = runCli(
      ["run", "--provider", "memory", "echo first && sleep 5"],
      blockedRunIo.io,
    );

    await writeHit;
    ac.abort();
    const code = await pendingRun;
    releasePipe();
    expect(code).toBe(130);
    expect(destroyCalls).toBe(1);

    // --json mode distinguishes aborted (130, aborted:true, timedOut:false) from timed out (124, timedOut:true, aborted:false).
    const jsonAbort = new AbortController();

    const jsonAbortIo = makeIo({
      providers: { memory: () => trackedProvider },
      signal: jsonAbort.signal,
    });

    const pendingJsonAbort = runCli(
      ["run", "--provider", "memory", "--json", "sleep 5"],
      jsonAbortIo.io,
    );

    setTimeout(() => jsonAbort.abort(), 30);
    expect(await pendingJsonAbort).toBe(130);

    const parsedAborted = z
      .object({ result: z.object({ aborted: z.boolean(), timedOut: z.boolean() }) })
      .parse(JSON.parse(jsonAbortIo.getStdout()));

    expect(parsedAborted.result.aborted).toBe(true);
    expect(parsedAborted.result.timedOut).toBe(false);

    // Broken stdout pipe (writer returns false) aborts the running command, exits 141, and destroys the sandbox.
    const brokenPipeIo = makeIo({
      providers: { memory: () => trackedProvider },
      stdout: () => false,
    });

    expect(
      await runCli(["run", "--provider", "memory", "echo first && sleep 5"], brokenPipeIo.io),
    ).toBe(141);
    expect(destroyCalls).toBe(3);

    // Slow stdout causing OutputBus queue eviction (>1 MiB) reports truncation on stderr and exits 1 (not silent 0).
    const burstProvider = {
      ...base,
      exec: async (_id: string, opts: Parameters<typeof base.exec>[1]) => {
        const line = `${"x".repeat(8192)}\n`;

        for (let i = 0; i < 160; i++) {
          opts.onChunk({ stream: "stdout", text: line });

          if (i % 8 === 7) await new Promise((resolve) => setTimeout(resolve, 1));
        }

        return { exitCode: 0, timedOut: false };
      },
    };

    let releaseBurst!: () => void;

    const burstGate = new Promise<void>((resolve) => {
      releaseBurst = resolve;
    });

    let firstChunkSeen = false;

    const slowBurstIo = makeIo({
      providers: { memory: () => burstProvider },
      stdout: async () => {
        if (!firstChunkSeen) {
          firstChunkSeen = true;
          setTimeout(() => releaseBurst(), 120);
          await burstGate;
        }
      },
    });

    expect(await runCli(["run", "--provider", "memory", "burst"], slowBurstIo.io)).toBe(1);
    expect(slowBurstIo.getStderr()).toContain("output stream truncated");

    // Fast writer on the exact same >1 MiB burst receives all chunks and exits 0.
    let fastChunks = 0;

    const fastBurstIo = makeIo({
      providers: { memory: () => burstProvider },
      stdout: () => {
        fastChunks++;
      },
    });

    expect(await runCli(["run", "--provider", "memory", "burst"], fastBurstIo.io)).toBe(0);
    expect(fastChunks).toBe(160);

    // Non-streaming writes await async stdout promises before runCli resolves.
    let versionFlushed = false;

    const asyncVersionIo = makeIo({
      stdout: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        versionFlushed = true;
      },
    });

    expect(await runCli(["--version"], asyncVersionIo.io)).toBe(0);
    expect(versionFlushed).toBe(true);

    // mcp destroys an ephemeral sandbox even when stdio setup throws synchronously.
    let mcpDestroyed = 0;

    const mcpTracked = {
      ...base,
      destroy: async (id: string) => {
        mcpDestroyed++;

        return base.destroy(id);
      },
    };

    const throwingStdin: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        throw new Error("stdin setup boom");
      },
    };

    const badMcpIo = makeIo({
      providers: { memory: () => mcpTracked },
      stdin: throwingStdin,
    });

    expect(await runCli(["mcp", "--provider", "memory"], badMcpIo.io)).toBe(1);
    expect(mcpDestroyed).toBe(1);
  });

  test("rejects whitespace --provider in doctor, returns 141 on closed --json pipe, and unblocks --json on SIGTERM with full stdout", async () => {
    const whitespaceDoctor = makeIo();

    expect(await runCli(["doctor", "--provider", "   "], whitespaceDoctor.io)).toBe(2);
    expect(whitespaceDoctor.getStderr()).toContain("non-empty provider name");

    const base = memory();

    const closedJsonIo = makeIo({
      providers: { memory: () => base },
      stdout: () => false,
    });

    expect(
      await runCli(["run", "--provider", "memory", "--json", "echo ok"], closedJsonIo.io),
    ).toBe(141);

    // SIGTERM arriving while stdout is held/blocked during run --json must not hang and must destroy the sandbox.
    let releaseBlocked!: () => void;

    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });

    let blockedDestroys = 0;

    const tracked = {
      ...base,
      destroy: async (id: string) => {
        blockedDestroys++;

        return base.destroy(id);
      },
    };

    const ac = new AbortController();

    const blockedJsonIo = makeIo({
      providers: { memory: () => tracked },
      signal: ac.signal,
      stdout: async () => {
        await blocked;
      },
    });

    const pending = runCli(["run", "--provider", "memory", "--json", "echo ok"], blockedJsonIo.io);

    setTimeout(() => ac.abort(), 30);
    const code = await pending;
    releaseBlocked();
    expect(code).toBe(130);
    expect(blockedDestroys).toBe(1);
  });

  test("run --keep prints kept sandbox ID to stderr, mcp validates --id/--key before credentials, and Modal TOML rejects invalid comment control chars", async () => {
    const base = memory();

    const keepIo = makeIo({
      providers: { memory: () => base },
    });

    expect(await runCli(["run", "--provider", "memory", "--keep", "echo hi"], keepIo.io)).toBe(0);
    expect(keepIo.getStdout()).toBe("hi\n");
    expect(keepIo.getStderr()).toMatch(/^Kept sandbox \S+\n$/);

    // mcp checks mutually exclusive --id and --key BEFORE resolving provider credentials.
    const conflictIo = makeIo({ env: {} });

    expect(
      await runCli(["mcp", "--provider", "e2b", "--id", "sbx_1", "--key", "k1"], conflictIo.io),
    ).toBe(2);
    expect(conflictIo.getStderr()).toContain("either --id or --key");

    // Modal TOML comments reject bare CR, NUL, and control chars while allowing tabs and CRLF.
    const tmpDir = mkdtempSync(join(tmpdir(), "modal-toml-comments-"));

    try {
      const checkModalToml = async (content: string) => {
        const cfg = join(tmpDir, `modal-${Math.random().toString(36).slice(2)}.toml`);
        writeFileSync(cfg, content, "utf8");

        const io = makeIo({
          env: { MODAL_CONFIG_PATH: cfg },
          resolvePeer: () => true,
        });

        await runCli(["doctor", "--provider", "modal", "--json"], io.io);

        return z
          .object({ providers: z.array(z.object({ usable: z.boolean() })) })
          .parse(JSON.parse(io.getStdout())).providers[0]?.usable;
      };

      expect(
        await checkModalToml(
          '[p]\r\ntoken_id = "ak-1" # ok\tcomment\r\ntoken_secret = "as-1"\r\nactive = true\r\n',
        ),
      ).toBe(true);
      expect(
        await checkModalToml(
          '[p]\ntoken_id = "ak-1" # bad\rcomment\ntoken_secret = "as-1"\nactive = true\n',
        ),
      ).toBe(false);
      expect(
        await checkModalToml(
          '[p]\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nactive = true\n# bad\u0000nul\n',
        ),
      ).toBe(false);
      expect(
        await checkModalToml(
          '[p]\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nactive = true\n# bad\u001fus\n',
        ),
      ).toBe(false);
      // Bare CR inside multiline basic/literal strings and backslash trims must be rejected.
      expect(
        await checkModalToml(
          '[p]\ntoken_id = """ak-1\rbad"""\ntoken_secret = "as-1"\nactive = true\n',
        ),
      ).toBe(false);
      expect(
        await checkModalToml(
          "[p]\ntoken_id = '''ak-1\rbad'''\ntoken_secret = 'as-1'\nactive = true\n",
        ),
      ).toBe(false);
      expect(
        await checkModalToml(
          '[p]\ntoken_id = """ak-\\\r1"""\ntoken_secret = "as-1"\nactive = true\n',
        ),
      ).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // --json=true / --keep=true explain that boolean flags do not accept values.
    const badBoolIo = makeIo();
    expect(await runCli(["providers", "--json=true"], badBoolIo.io)).toBe(2);
    expect(badBoolIo.getStderr()).toContain("does not accept a value");

    // mcp --key prints Kept sandbox <id> to stderr while keeping stdout protocol-only.
    const mcpKeyIo = makeIo({
      providers: { memory: () => base },
      stdin: (async function* () {})(),
    });

    expect(await runCli(["mcp", "--provider", "memory", "--key", "stay-alive"], mcpKeyIo.io)).toBe(
      0,
    );
    expect(mcpKeyIo.getStdout()).toBe("");
    expect(mcpKeyIo.getStderr()).toMatch(/^Kept sandbox \S+\n$/);

    // exec honors io.signal abort during provider.connect() and exits 130 promptly.
    const stallingConnect = {
      ...base,
      connect: () => new Promise<never>(() => {}),
    };

    const connectAbort = new AbortController();

    const stallExecIo = makeIo({
      providers: { memory: () => stallingConnect },
      signal: connectAbort.signal,
    });

    const pendingExec = runCli(
      ["exec", "--provider", "memory", "sbx_1", "echo hi"],
      stallExecIo.io,
    );

    setTimeout(() => connectAbort.abort(), 25);
    expect(await pendingExec).toBe(130);

    // A writer that synchronously fires signal.abort() while returning a pending Promise must still unblock and destroy.
    let syncAbortDestroys = 0;

    const trackedSync = {
      ...base,
      destroy: async (id: string) => {
        syncAbortDestroys++;

        return base.destroy(id);
      },
    };

    const syncAc = new AbortController();

    const syncAbortIo = makeIo({
      providers: { memory: () => trackedSync },
      signal: syncAc.signal,
      stdout: () => {
        syncAc.abort();

        return new Promise<void>(() => {});
      },
    });

    expect(await runCli(["run", "--provider", "memory", "echo boom"], syncAbortIo.io)).toBe(130);
    expect(syncAbortDestroys).toBe(1);

    // Command flags like `-v` or `--help` after the command word pass through verbatim to the sandbox command.
    const echoFlagIo = makeIo();
    expect(await runCli(["run", "--provider", "memory", "echo", "-v"], echoFlagIo.io)).toBe(0);
    expect(echoFlagIo.getStdout().trim()).toBe("-v");

    // Keyed `mcp` shutdown unblocks even if stderr writer for `Kept sandbox` stays open when stdout closes.
    const outClosed = new AbortController();

    const blockedErrIo = makeIo({
      outputClosed: outClosed.signal,
      stderr: () => new Promise<void>(() => {}),
      stdin: {
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
      },
    });

    const pendingMcp = runCli(["mcp", "--provider", "memory", "--key", "k-err"], blockedErrIo.io);
    setTimeout(() => outClosed.abort(), 30);
    expect(await pendingMcp).toBe(0);

    // Moving --provider after the command gives a targeted hint.
    const movedProviderIo = makeIo();
    expect(await runCli(["run", "echo", "hi", "--provider", "memory"], movedProviderIo.io)).toBe(2);
    expect(movedProviderIo.getStderr()).toContain("move --provider before the command");
  });

  test("CLI SIGTERM during pending cloud create awaits late sandbox destroy before exiting 130", async () => {
    const cliDist = resolve("dist/cli.js");

    if (!existsSync(cliDist)) return;

    let postArrived!: () => void;

    const postReceived = new Promise<void>((resolvePost) => {
      postArrived = resolvePost;
    });

    const requests: string[] = [];

    const server = createHttpServer((req, res) => {
      const key = `${req.method ?? "GET"} ${req.url ?? "/"}`;
      requests.push(key);

      if (req.method === "POST" && req.url === "/v2/sandboxes") {
        postArrived();
        setTimeout(() => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sandboxID: "sbx_late_cleanup",
              clientID: "c1",
              envdVersion: "0.2.0",
              envdAccessToken: "tok",
              domain: "e2b.test",
            }),
          );
        }, 250);

        return;
      }

      if (req.method === "DELETE" && req.url === "/sandboxes/sbx_late_cleanup") {
        res.writeHead(204);
        res.end();

        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });

    const address = server.address();

    if (!address || isString(address)) throw new Error("Missing loopback port");

    try {
      const child = spawn(process.execPath, [cliDist, "mcp", "--provider", "e2b"], {
        env: {
          ...process.env,
          E2B_API_KEY: "test-e2b-key",
          E2B_API_URL: `http://127.0.0.1:${address.port}`,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const exitCode = new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
      });

      await postReceived;
      child.kill("SIGTERM");

      expect(await exitCode).toBe(130);
      expect(requests).toContain("POST /v2/sandboxes");
      expect(requests).toContain("DELETE /sandboxes/sbx_late_cleanup");
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
  });

  test("refuses --network when reusing an existing keyed sandbox", async () => {
    const provider = memory();
    await using existing = await createSandbox(provider, { key: "shared-net" });
    let ran = false;

    const guardedProvider: Provider = {
      ...provider,
      exec: async (id, input) => {
        ran = true;

        return provider.exec(id, input);
      },
    };

    const { io, getStderr } = makeIo({
      providers: { memory: () => guardedProvider },
    });

    const code = await runCli(
      ["run", "--provider", "memory", "--key", "shared-net", "--network", "none", "echo hi"],
      io,
    );

    expect(code).toBe(2);
    expect(getStderr()).toContain("Cannot enforce --network none");
    expect(ran).toBe(false);
    expect((await provider.list({})).some((s) => s.id === existing.id)).toBe(true);

    // mcp also supports --network none on new sandboxes and fails closed with --id or existing --key.
    let seenNetwork: unknown;

    const netProvider: Provider = {
      ...provider,
      create: async (input) => {
        seenNetwork = input.network;

        return provider.create(input);
      },
    };

    async function* emptyStdin() {}

    const mcpOk = makeIo({
      stdin: emptyStdin(),
      providers: { memory: () => netProvider },
    });

    expect(await runCli(["mcp", "--provider", "memory", "--network", "none"], mcpOk.io)).toBe(0);
    expect(seenNetwork).toBe("none");

    const mcpWithId = makeIo({ providers: { memory: () => netProvider } });

    expect(
      await runCli(
        ["mcp", "--provider", "memory", "--id", existing.id, "--network", "none"],
        mcpWithId.io,
      ),
    ).toBe(2);
    expect(mcpWithId.getStderr()).toContain("Cannot pass --network with --id");

    const mcpExistingKey = makeIo({
      stdin: emptyStdin(),
      providers: { memory: () => netProvider },
    });

    expect(
      await runCli(
        ["mcp", "--provider", "memory", "--key", "shared-net", "--network", "none"],
        mcpExistingKey.io,
      ),
    ).toBe(2);
    expect(mcpExistingKey.getStderr()).toContain("Cannot enforce --network none");
  });

  test("scrubs credentials across streamed stdout and stderr in run and exec including split chunks", async () => {
    const base = memory();

    const leakProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "API_KEY=sk-live-" });
        opts.onChunk({ stream: "stdout", text: "chunksplit123\n" });
        opts.onChunk({ stream: "stdout", text: "url https://user:pass@secret.example/path" });
        opts.onChunk({ stream: "stderr", text: "Authorization: Bearer tok-stderr-999\n" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const runIo = makeIo({ providers: { memory: () => leakProvider } });

    expect(await runCli(["run", "--provider", "memory", "--keep", "dump"], runIo.io)).toBe(0);
    expect(runIo.getStdout()).toBe("API_KEY=[REDACTED]\nurl [URL REDACTED]");
    expect(runIo.getStdout()).not.toContain("sk-live");
    expect(runIo.getStdout()).not.toContain("chunksplit123");
    expect(runIo.getStdout()).not.toContain("user:pass");
    expect(runIo.getStderr()).toContain("Authorization: [REDACTED]");
    expect(runIo.getStderr()).not.toContain("tok-stderr-999");

    const listed = await leakProvider.list({});
    const keptId = listed[0]?.id;
    expect(keptId).toBeDefined();

    const execIo = makeIo({ providers: { memory: () => leakProvider } });

    expect(await runCli(["exec", "--provider", "memory", keptId ?? "", "dump"], execIo.io)).toBe(0);
    expect(execIo.getStdout()).toBe("API_KEY=[REDACTED]\nurl [URL REDACTED]");
    expect(execIo.getStderr()).toBe("Authorization: [REDACTED]\n");

    // Long-line (>16 KiB) split right after Bearer, multiline quoted passwords, and oversized
    // single credentials (>16 KiB) must match --json with zero leaked tail bytes.
    const prefix16k = "a".repeat(16_384);
    const hugeToken = "Z".repeat(20_000);

    const edgeProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: `${prefix16k} Authorization: Bearer ` });
        opts.onChunk({ stream: "stdout", text: "carry-split-secret-999\n" });
        opts.onChunk({ stream: "stdout", text: "token=Bearer " });
        opts.onChunk({ stream: "stdout", text: "kv-bearer-secret-888\n" });
        opts.onChunk({ stream: "stdout", text: "token=first\u00a0password= fix" });
        opts.onChunk({ stream: "stdout", text: "ture\n" });
        opts.onChunk({ stream: "stdout", text: "abca" });
        opts.onChunk({ stream: "stdout", text: "uthorization:fix" });
        opts.onChunk({ stream: "stdout", text: "ture\n" });
        opts.onChunk({ stream: "stdout", text: `Bearer ${" ".repeat(16_384)}` });
        opts.onChunk({ stream: "stdout", text: "\\" });
        opts.onChunk({ stream: "stdout", text: '"bearer-split-777" tail\n' });
        opts.onChunk({ stream: "stdout", text: 'password="line1-secret\n' });
        opts.onChunk({ stream: "stdout", text: 'line2-secret"\n' });
        opts.onChunk({ stream: "stdout", text: `Bearer ${hugeToken} ok\n` });

        return { exitCode: 0, timedOut: false };
      },
    };

    const edgeRunIo = makeIo({ providers: { memory: () => edgeProvider } });
    expect(await runCli(["run", "--provider", "memory", "--keep", "edge"], edgeRunIo.io)).toBe(0);
    const edgeJsonIo = makeIo({ providers: { memory: () => edgeProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "edge"], edgeJsonIo.io)).toBe(0);

    const parsedEdgeJson = z
      .object({ result: z.object({ stdout: z.string() }) })
      .parse(JSON.parse(edgeJsonIo.getStdout()));

    expect(edgeRunIo.getStdout()).toBe(parsedEdgeJson.result.stdout);
    expect(edgeRunIo.getStdout()).not.toContain("carry-split-secret-999");
    expect(edgeRunIo.getStdout()).not.toContain("line1-secret");
    expect(edgeRunIo.getStdout()).not.toContain("line2-secret");
    expect(edgeRunIo.getStdout()).not.toContain("ZZZZZ");
    expect(edgeRunIo.getStdout()).toContain("Bearer [REDACTED] ok\n");

    const edgeId = (await edgeProvider.list({})).find((s) => s.id !== keptId)?.id ?? "";
    const edgeExecIo = makeIo({ providers: { memory: () => edgeProvider } });
    expect(await runCli(["exec", "--provider", "memory", edgeId, "edge"], edgeExecIo.io)).toBe(0);
    expect(edgeExecIo.getStdout()).toBe(parsedEdgeJson.result.stdout);

    // Carriage-return progress streams live BEFORE completion and triggers early broken-pipe abort (141).
    for (const mode of ["run", "exec"] as const) {
      let abortedLive = false;
      let chunkWritten = false;
      let releaseExec!: () => void;

      const execGate = new Promise<void>((resolve) => {
        releaseExec = resolve;
      });

      const progressProvider: Provider = {
        ...base,
        exec: async (_id, opts) => {
          opts.onChunk({ stream: "stdout", text: "progress 10%\r" });

          const onAbort = () => {
            abortedLive = true;
            releaseExec();
          };

          if (opts.signal?.aborted) onAbort();
          else opts.signal?.addEventListener("abort", onAbort, { once: true });

          await Promise.race([execGate, new Promise((r) => setTimeout(r, 1500))]);

          return { exitCode: abortedLive ? 130 : 0, timedOut: false };
        },
      };

      const progIo = makeIo({
        providers: { memory: () => progressProvider },
        stdout: () => {
          chunkWritten = true;

          return false;
        },
      });

      const argv =
        mode === "run"
          ? ["run", "--provider", "memory", "progress"]
          : ["exec", "--provider", "memory", edgeId, "progress"];

      expect(await runCli(argv, progIo.io)).toBe(141);
      expect(chunkWritten).toBe(true);
      expect(abortedLive).toBe(true);
    }

    // ANSI escape sequences (including colon-delimited SGR truecolor) are normalized identically across streaming and JSON.
    const ansiProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "sk-\x1b[" });
        opts.onChunk({ stream: "stdout", text: "0mabcdef\nAPI_\x1b[31mKEY=sk-ansi-999\n" });
        opts.onChunk({ stream: "stdout", text: "before\x1b[38:" });
        opts.onChunk({ stream: "stdout", text: "2:255:0:0mafter\n" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const ansiRunIo = makeIo({
      env: { MY_TOK: "sk-abcdef" },
      providers: { memory: () => ansiProvider },
    });

    expect(
      await runCli(["run", "--provider", "memory", "--secret-env", "MY_TOK", "ansi"], ansiRunIo.io),
    ).toBe(0);
    expect(ansiRunIo.getStdout()).toBe("[REDACTED]\nAPI_KEY=[REDACTED]\nbeforeafter\n");

    const ansiJsonIo = makeIo({
      env: { MY_TOK: "sk-abcdef" },
      providers: { memory: () => ansiProvider },
    });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--secret-env", "MY_TOK", "--json", "ansi"],
        ansiJsonIo.io,
      ),
    ).toBe(0);

    const parsedAnsiJson = z
      .object({ result: z.object({ stdout: z.string() }) })
      .parse(JSON.parse(ansiJsonIo.getStdout()));

    expect(parsedAnsiJson.result.stdout).toBe("[REDACTED]\nAPI_KEY=[REDACTED]\nbeforeafter\n");

    const ansiExecJsonIo = makeIo({
      env: { MY_TOK: "sk-abcdef" },
      providers: { memory: () => ansiProvider },
    });

    expect(
      await runCli(
        ["exec", "--provider", "memory", "--secret-env", "MY_TOK", "--json", edgeId, "ansi"],
        ansiExecJsonIo.io,
      ),
    ).toBe(0);

    const parsedAnsiExecJson = z
      .object({ result: z.object({ stdout: z.string() }) })
      .parse(JSON.parse(ansiExecJsonIo.getStdout()));

    expect(parsedAnsiExecJson.result.stdout).toBe("[REDACTED]\nAPI_KEY=[REDACTED]\nbeforeafter\n");

    // Interleaved stdout incomplete VT escape + stderr "warning" must not corrupt stderr in result.output.
    const interleaveProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "\x1b[" });
        opts.onChunk({ stream: "stderr", text: "warning\n" });
        opts.onChunk({ stream: "stdout", text: "0mok\n" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const interleaveRunIo = makeIo({ providers: { memory: () => interleaveProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "mix"], interleaveRunIo.io)).toBe(
      0,
    );

    const parsedInterleave = z
      .object({
        result: z.object({ stdout: z.string(), stderr: z.string(), output: z.string() }),
      })
      .parse(JSON.parse(interleaveRunIo.getStdout()));

    expect(parsedInterleave.result.stdout).toBe("ok\n");
    expect(parsedInterleave.result.stderr).toBe("warning\n");
    expect(parsedInterleave.result.output).toBe("warning\nok\n");

    // JSON mode preserves the full 2 MiB combined output (1 MiB stdout + 1 MiB stderr) even on
    // synchronous bursts, and preserves head + cut marker + tail when a single stream exceeds 1 MiB.
    const bigCombinedProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "A".repeat(600_000) });
        opts.onChunk({ stream: "stderr", text: "B".repeat(600_000) });

        return { exitCode: 0, timedOut: false };
      },
    };

    const bigCombinedIo = makeIo({ providers: { memory: () => bigCombinedProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "big"], bigCombinedIo.io)).toBe(
      0,
    );

    const parsedCombined = z
      .object({
        result: z.object({
          stdout: z.string(),
          stderr: z.string(),
          output: z.string(),
          truncated: z.boolean(),
        }),
      })
      .parse(JSON.parse(bigCombinedIo.getStdout()));

    expect(parsedCombined.result.stdout.length).toBe(600_000);
    expect(parsedCombined.result.stderr.length).toBe(600_000);
    expect(parsedCombined.result.output.length).toBe(1_200_000);
    expect(parsedCombined.result.truncated).toBe(false);

    const overCapProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({
          stream: "stdout",
          text: `HEAD-${"x".repeat(1_200_000)}-TAIL`,
        });

        return { exitCode: 0, timedOut: false };
      },
    };

    const overCapIo = makeIo({ providers: { memory: () => overCapProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "over"], overCapIo.io)).toBe(0);

    const parsedOver = z
      .object({ result: z.object({ stdout: z.string(), truncated: z.boolean() }) })
      .parse(JSON.parse(overCapIo.getStdout()));

    expect(parsedOver.result.truncated).toBe(true);
    expect(parsedOver.result.stdout.startsWith("HEAD-")).toBe(true);
    expect(parsedOver.result.stdout).toContain("bytes cut]");
    expect(parsedOver.result.stdout.endsWith("-TAIL")).toBe(true);

    // Removing ANSI escapes that pushed raw stdout past 1 MiB must not report truncated: true when
    // the normalized stdout/stderr/output fit within their 1 MiB / 2 MiB caps.
    const ansiFitProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "\x1b[38:2:255:0:0" });
        opts.onChunk({ stream: "stderr", text: "E".repeat(1_048_576) });
        opts.onChunk({ stream: "stdout", text: `m${"O".repeat(1_048_576)}` });

        return { exitCode: 0, timedOut: false };
      },
    };

    const ansiFitIo = makeIo({ providers: { memory: () => ansiFitProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "ansi-fit"], ansiFitIo.io)).toBe(
      0,
    );

    const parsedAnsiFit = z
      .object({
        result: z.object({
          stdout: z.string(),
          stderr: z.string(),
          output: z.string(),
          truncated: z.boolean(),
        }),
      })
      .parse(JSON.parse(ansiFitIo.getStdout()));

    expect(parsedAnsiFit.result.stdout.length).toBe(1_048_576);
    expect(parsedAnsiFit.result.stderr.length).toBe(1_048_576);
    expect(parsedAnsiFit.result.output.length).toBe(2_097_152);
    expect(parsedAnsiFit.result.truncated).toBe(false);

    // Normalized toolOutputFilter holdback truncation must propagate to JSON result.truncated
    // even when emitted output stays well below the 1 MiB / 2 MiB buffer caps.
    const holdbackSecret = "HOLD_BACK_SECRET_VALUE_9876543210";

    const holdbackProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        // Insert ANSI inside the ambiguous prefix so core chunkRedactor lets it through
        // untouched while toolOutputFilter stalls stdout waiting on the rest of holdbackSecret.
        // 1 MiB of stderr fits inside BufferCap while pushing queuedBytes past MAX_HOLD_BYTES (1 MiB).
        opts.onChunk({ stream: "stdout", text: "HOLD_\x1b[0mBACK_" });
        opts.onChunk({ stream: "stderr", text: "Z".repeat(1_048_576) });
        opts.onChunk({ stream: "stdout", text: "other" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const holdbackIo = makeIo({
      env: { HOLD_SECRET: holdbackSecret },
      providers: { memory: () => holdbackProvider },
    });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--secret-env", "HOLD_SECRET", "--json", "holdback"],
        holdbackIo.io,
      ),
    ).toBe(0);

    const parsedHoldback = z
      .object({
        result: z.object({ stderr: z.string(), truncated: z.boolean() }),
      })
      .parse(JSON.parse(holdbackIo.getStdout()));

    expect(parsedHoldback.result.stderr.length).toBe(1_048_576);
    expect(parsedHoldback.result.truncated).toBe(true);

    // Generic credentials longer than the 1 MiB BufferCap must be scrubbed BEFORE head/tail cuts
    // so the retained tail cannot leak a secret suffix detached from its field label.
    const longCredProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({
          stream: "stdout",
          text: `token="${"q".repeat(1_200_000)}LEAK_TAIL_999"\n`,
        });

        return { exitCode: 0, timedOut: false };
      },
    };

    const longCredIo = makeIo({ providers: { memory: () => longCredProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "long-cred"], longCredIo.io),
    ).toBe(0);

    const parsedLongCred = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(longCredIo.getStdout()));

    expect(parsedLongCred.result.stdout).not.toContain("LEAK_TAIL_999");
    expect(parsedLongCred.result.output).not.toContain("LEAK_TAIL_999");
    expect(parsedLongCred.result.stdout).toContain("token=[REDACTED]");

    // Interleaved stderr quote must not close stdout's quoted credential inside result.output.
    const interleavedCredProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: `token="${"x".repeat(600_000)}` });
        opts.onChunk({ stream: "stderr", text: '"' });
        opts.onChunk({ stream: "stdout", text: `${"y".repeat(600_000)}INTERLEAVED_SUFFIX"\n` });

        return { exitCode: 0, timedOut: false };
      },
    };

    const interleavedCredIo = makeIo({ providers: { memory: () => interleavedCredProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "mix-cred"], interleavedCredIo.io),
    ).toBe(0);

    const parsedInterleavedCred = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(interleavedCredIo.getStdout()));

    expect(parsedInterleavedCred.result.stdout).not.toContain("INTERLEAVED_SUFFIX");
    expect(parsedInterleavedCred.result.output).not.toContain("INTERLEAVED_SUFFIX");

    // Quoted authorization value must not be double-scrubbed into swallowing trailing log fields.
    const quotedAuthProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: 'authorization: "fake" request_id=123\n' });

        return { exitCode: 0, timedOut: false };
      },
    };

    const quotedAuthIo = makeIo({ providers: { memory: () => quotedAuthProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "auth"], quotedAuthIo.io)).toBe(
      0,
    );

    const parsedQuotedAuth = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(quotedAuthIo.getStdout()));

    expect(parsedQuotedAuth.result.stdout).toBe("authorization: [REDACTED] request_id=123\n");
    expect(parsedQuotedAuth.result.output).toBe("authorization: [REDACTED] request_id=123\n");

    // A bare Bearer label followed by >1 MiB of whitespace must preserve head text and set truncated.
    const bareBearerProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: `Bearer${" ".repeat(1_200_000)}` });

        return { exitCode: 0, timedOut: false };
      },
    };

    const bareBearerIo = makeIo({ providers: { memory: () => bareBearerProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "bare"], bareBearerIo.io)).toBe(
      0,
    );

    const parsedBareBearer = z
      .object({ result: z.object({ stdout: z.string(), truncated: z.boolean() }) })
      .parse(JSON.parse(bareBearerIo.getStdout()));

    expect(parsedBareBearer.result.truncated).toBe(true);
    expect(parsedBareBearer.result.stdout.startsWith("Bearer   ")).toBe(true);
    expect(parsedBareBearer.result.stdout).toContain("bytes cut]");

    // Interleaved stdout/stderr ordering must be preserved in result.output even when a stream
    // scrubber temporarily holds an ambiguous keyword prefix like "token".
    const orderProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "stdout token" });
        opts.onChunk({ stream: "stderr", text: "ERR " });
        opts.onChunk({ stream: "stdout", text: " done\n" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const orderRunIo = makeIo({ providers: { memory: () => orderProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "order"], orderRunIo.io)).toBe(0);

    const parsedOrderRun = z
      .object({
        result: z.object({ stdout: z.string(), stderr: z.string(), output: z.string() }),
      })
      .parse(JSON.parse(orderRunIo.getStdout()));

    expect(parsedOrderRun.result.stdout).toBe("stdout token done\n");
    expect(parsedOrderRun.result.stderr).toBe("ERR ");
    expect(parsedOrderRun.result.output).toBe("stdout tokenERR  done\n");

    const splitOrderCredProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: 'token="abc' });
        opts.onChunk({ stream: "stderr", text: "ERR " });
        opts.onChunk({ stream: "stdout", text: 'def" ok\n' });

        return { exitCode: 0, timedOut: false };
      },
    };

    const splitOrderIo = makeIo({ providers: { memory: () => splitOrderCredProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "split-order"], splitOrderIo.io),
    ).toBe(0);

    const parsedSplitOrder = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(splitOrderIo.getStdout()));

    expect(parsedSplitOrder.result.stdout).toBe("token=[REDACTED] ok\n");
    expect(parsedSplitOrder.result.output).toBe("token=[REDACTED]ERR  ok\n");

    // Second redaction in the closing stdout chunk must stay after interleaved stderr.
    const secondRedactProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: 'token="abc' });
        opts.onChunk({ stream: "stderr", text: "ERR " });
        opts.onChunk({ stream: "stdout", text: 'def" OK token="two" end\n' });

        return { exitCode: 0, timedOut: false };
      },
    };

    const secondRedactIo = makeIo({ providers: { memory: () => secondRedactProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "second-redact"], secondRedactIo.io),
    ).toBe(0);

    const parsedSecondRedact = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(secondRedactIo.getStdout()));

    expect(parsedSecondRedact.result.stdout).toBe("token=[REDACTED] OK token=[REDACTED] end\n");
    expect(parsedSecondRedact.result.output).toBe("token=[REDACTED]ERR  OK token=[REDACTED] end\n");

    // Deferred queue overflow behind a held stdout prefix preserves exact bytes-cut accounting
    // and stays bounded across alternating stderr slots and >2 MiB of stderr output.
    const deferredOverflowProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "token" });
        opts.onChunk({ stream: "stderr", text: "Z".repeat(1_100_000) });
        opts.onChunk({ stream: "stderr", text: "Q".repeat(1_100_000) });

        return { exitCode: 0, timedOut: false };
      },
    };

    const deferredOverflowIo = makeIo({ providers: { memory: () => deferredOverflowProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "defer-cut"], deferredOverflowIo.io),
    ).toBe(0);

    const parsedDeferredOverflow = z
      .object({ result: z.object({ output: z.string(), truncated: z.boolean() }) })
      .parse(JSON.parse(deferredOverflowIo.getStdout()));

    expect(parsedDeferredOverflow.result.truncated).toBe(true);
    expect(parsedDeferredOverflow.result.output.startsWith("tokenZZZ")).toBe(true);
    expect(parsedDeferredOverflow.result.output).toContain("[102853 bytes cut]");
    expect(parsedDeferredOverflow.result.output.endsWith("QQQ")).toBe(true);

    // Unclosed quoted stdout followed by stderr and EOF must keep flush emission before stderr.
    const eofFlushOrderProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: 'token="abc trailing' });
        opts.onChunk({ stream: "stderr", text: "ERR\n" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const eofFlushIo = makeIo({ providers: { memory: () => eofFlushOrderProvider } });
    expect(
      await runCli(["run", "--provider", "memory", "--json", "eof-flush"], eofFlushIo.io),
    ).toBe(0);

    const parsedEofFlush = z
      .object({ result: z.object({ stdout: z.string(), output: z.string() }) })
      .parse(JSON.parse(eofFlushIo.getStdout()));

    expect(parsedEofFlush.result.stdout).toBe("token=[REDACTED] trailing");
    expect(parsedEofFlush.result.output).toBe("token=[REDACTED] trailingERR\n");

    // Split UTF-16 surrogate pair across deferred stderr chunks must stay intact as 🙂.
    const surrogateDeferredProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "token" });
        opts.onChunk({ stream: "stderr", text: "\ud83d" });
        opts.onChunk({ stream: "stderr", text: "\ude42" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const surrogateDeferredIo = makeIo({
      providers: { memory: () => surrogateDeferredProvider },
    });

    expect(
      await runCli(["run", "--provider", "memory", "--json", "emoji"], surrogateDeferredIo.io),
    ).toBe(0);

    const parsedSurrogateDeferred = z
      .object({ result: z.object({ output: z.string() }) })
      .parse(JSON.parse(surrogateDeferredIo.getStdout()));

    expect(parsedSurrogateDeferred.result.output).toBe("token🙂");

    // Compaction triggered directly between a trailing high surrogate and its matching low surrogate
    // must still reassemble 🙂 and report the exact discarded byte count.
    const compactSurrogateProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({ stream: "stdout", text: "token" });
        opts.onChunk({ stream: "stderr", text: "X".repeat(1_048_576) });
        opts.onChunk({ stream: "stderr", text: "Y".repeat(1_114_111) });
        opts.onChunk({ stream: "stderr", text: "\ud83d" });
        opts.onChunk({ stream: "stderr", text: "\ude42" });

        return { exitCode: 0, timedOut: false };
      },
    };

    const compactSurrogateIo = makeIo({
      providers: { memory: () => compactSurrogateProvider },
    });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--json", "compact-emoji"],
        compactSurrogateIo.io,
      ),
    ).toBe(0);

    const parsedCompactSurrogate = z
      .object({ result: z.object({ output: z.string(), truncated: z.boolean() }) })
      .parse(JSON.parse(compactSurrogateIo.getStdout()));

    expect(parsedCompactSurrogate.result.truncated).toBe(true);
    expect(parsedCompactSurrogate.result.output.endsWith("YY🙂")).toBe(true);
    expect(parsedCompactSurrogate.result.output).toContain("[65544 bytes cut]");

    // Truncated BufferCap head preserves a leading UTF-8 BOM and reports the exact cut count.
    const bomProvider: Provider = {
      ...base,
      exec: async (_id, opts) => {
        opts.onChunk({
          stream: "stdout",
          text: `\ufeff${"a".repeat(1_048_576 + 10)}`,
        });

        return { exitCode: 0, timedOut: false };
      },
    };

    const bomIo = makeIo({ providers: { memory: () => bomProvider } });
    expect(await runCli(["run", "--provider", "memory", "--json", "bom"], bomIo.io)).toBe(0);

    const parsedBom = z
      .object({ result: z.object({ stdout: z.string(), truncated: z.boolean() }) })
      .parse(JSON.parse(bomIo.getStdout()));

    expect(parsedBom.result.truncated).toBe(true);
    expect(parsedBom.result.stdout.startsWith("\ufeff")).toBe(true);
    expect(parsedBom.result.stdout).toContain("[13 bytes cut]");

    // Provider SandboxErrors strip VT / OSC 52 escape sequences before writing to stderr.
    const oscErrorProvider: Provider = {
      ...base,
      exec: async () => {
        throw new SandboxError(
          "boom \x1b]52;c;ZGF0YQ==\x07\x1b[31mred\x1b[0m API_\x1b[0mKEY=sk-err-1",
          { code: "provider" },
        );
      },
    };

    const errIo = makeIo({ providers: { memory: () => oscErrorProvider } });
    expect(await runCli(["run", "--provider", "memory", "fail"], errIo.io)).toBe(1);
    expect(errIo.getStderr()).not.toContain("\x1b");
    expect(errIo.getStderr()).not.toContain("sk-err-1");
    expect(errIo.getStderr()).toContain("boom red API_KEY=[REDACTED]");
  });
});
