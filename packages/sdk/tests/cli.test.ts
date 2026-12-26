import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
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
        params: { protocolVersion: "2025-06-18" },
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

  test("built dist/cli.js executes end-to-end as a Node subprocess when built", () => {
    const cliPath = resolve(import.meta.dirname, "../dist/cli.js");

    if (!existsSync(cliPath)) return;

    const run = spawnSync("node", [cliPath, "run", "--provider", "memory", "echo cli-subprocess"], {
      encoding: "utf8",
      timeout: 30_000,
    });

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

    // #16b: microsandbox CLI readiness accepts legacy `microsandbox` as fallback, and asks for `@microsandbox/remote` when neither is present.
    const msbLegacy = makeIo({
      env: { MSB_API_KEY: "msb_tok_123" },
      resolvePeer: (pkg) => pkg === "microsandbox",
    });

    expect(await runCli(["doctor", "--provider", "microsandbox", "--json"], msbLegacy.io)).toBe(0);
    expect(JSON.parse(msbLegacy.getStdout())).toMatchObject({
      providers: [
        {
          name: "microsandbox",
          peer: "@microsandbox/remote",
          peerInstalled: true,
          status: "ready",
        },
      ],
    });

    const msbMissing = makeIo({
      env: { MSB_API_KEY: "msb_tok_123" },
      resolvePeer: () => false,
    });

    expect(await runCli(["doctor", "--provider", "microsandbox", "--json"], msbMissing.io)).toBe(1);
    expect(JSON.parse(msbMissing.getStdout())).toMatchObject({
      providers: [
        {
          name: "microsandbox",
          peer: "@microsandbox/remote",
          peerInstalled: false,
          status: "missing-peer",
        },
      ],
    });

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

  test("doctor reads Modal credentials from the active or selected ~/.modal.toml profile", async () => {
    const home = mkdtempSync(join(tmpdir(), "sdk-modal-home-"));
    const resolvePeer = (pkg: string) => pkg === "modal";

    const modalReady = async (env: Record<string, string>) => {
      const { io, getStdout } = makeIo({ env: { HOME: home, ...env }, resolvePeer });
      await runCli(["doctor", "--provider", "modal", "--json"], io);

      return JSON.parse(getStdout()).providers[0].configured;
    };

    try {
      writeFileSync(join(home, ".modal.toml"), "");
      expect(await modalReady({})).toBe(false);

      writeFileSync(
        join(home, ".modal.toml"),
        '[other] # secondary\ntoken_id = "ak-1"\n\n[main] # work account\nactive = true # default\ntoken_id = "ak-2"\ntoken_secret = "as-2"\n',
      );
      expect(await modalReady({})).toBe(true);
      expect(await modalReady({ MODAL_PROFILE: "other" })).toBe(false);
      expect(await modalReady({ MODAL_PROFILE: "other", MODAL_TOKEN_SECRET: "env-secret" })).toBe(
        true,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("options end at the command, kept sandboxes are reported, and closed output or a signal stop the run", async () => {
    const provider = memory();

    // `-v` after the command word belongs to the command, not the CLI.
    const verbatim = makeIo({ providers: { memory: () => provider } });
    expect(await runCli(["run", "--provider", "memory", "echo", "-v"], verbatim.io)).toBe(0);
    expect(verbatim.getStdout()).toBe("-v\n");

    const kept = makeIo({ providers: { memory: () => provider } });
    expect(await runCli(["run", "--provider", "memory", "--keep", "echo hi"], kept.io)).toBe(0);
    const keptId = /Kept sandbox (\S+)/.exec(kept.getStderr())?.[1];
    expect(keptId).toBeDefined();
    expect((await provider.list({})).some((box) => box.id === keptId)).toBe(true);

    // A writer that reports the reader is gone ends the run with 141.
    const closed = makeIo({ providers: { memory: () => provider }, stdout: () => false });
    expect(await runCli(["run", "--provider", "memory", "echo hi"], closed.io)).toBe(141);

    // SIGINT/SIGTERM (io.signal) interrupts the command, cleans up, and exits 130.
    const controller = new AbortController();

    const interrupted = makeIo({
      providers: { memory: () => provider },
      signal: controller.signal,
    });

    const pending = runCli(["run", "--provider", "memory", "--json", "sleep 30"], interrupted.io);
    setTimeout(() => controller.abort(), 100);

    expect(await pending).toBe(130);
    expect(JSON.parse(interrupted.getStdout())).toMatchObject({
      result: { aborted: true, timedOut: false },
    });

    // Fixed JSON envelope keys stay intact even if a registered secret matches an envelope key name.
    const keySecret = makeIo({
      env: { S: "stdout" },
      providers: { memory: () => provider },
    });

    expect(
      await runCli(
        ["run", "--provider", "memory", "--secret-env", "S", "--json", "echo stdout-value"],
        keySecret.io,
      ),
    ).toBe(0);
    const parsed = JSON.parse(keySecret.getStdout());
    expect(parsed.result.ok).toBe(true);
    expect(parsed.result.stdout).toBe("[REDACTED]-value\n");
  });
});
