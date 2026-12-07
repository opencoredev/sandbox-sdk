import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { connectSandbox, createSandbox, listSandboxes, SandboxError } from "../index.js";
import { Redactor, scrubCredentials } from "../errors.js";
import { unconfirmedCleanupCount, waitPendingCleanups } from "../keys.js";
import { createSandboxMcpServer, serveMcpStdio } from "../mcp.js";
import type { Provider } from "../provider.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../shared/json.js";
import { isString } from "../shared/narrow.js";
import { quote } from "../shared/shell.js";
import { allToolNames, type ToolName } from "../tool-core.js";
import { redactToolText, stripVtSequences } from "../tool-security.js";
import type { RunResult, Sandbox } from "../types.js";
import { version as sdkVersion } from "../version.js";
import {
  CLI_PROVIDER_MAP,
  CLI_PROVIDERS,
  isPeerResolvable,
  isProviderConfigured,
  missingCredentialHint,
  type CliEnv,
  type CliProviderSpec,
} from "./providers.js";

const execHost = promisify(execFile);

export interface CliIo {
  readonly env: CliEnv;
  readonly stdin?: AsyncIterable<Uint8Array | string>;
  stdout(text: string): boolean | void | Promise<boolean | void>;
  stderr(text: string): boolean | void | Promise<boolean | void>;
  readonly signal?: AbortSignal;
  /** Optional signal fired when the host stdout stream closes or errors (e.g. broken pipe). */
  readonly outputClosed?: AbortSignal;
  /** Test hook: override provider resolution by name. */
  readonly providers?: Readonly<Record<string, () => Promise<Provider> | Provider>>;
  /** Test hook: override optional peer resolution check. */
  readonly resolvePeer?: (pkg: string) => boolean;
  /** Test hook: override host `tar` check. */
  readonly checkTar?: () => Promise<boolean>;
  /** Test hook: override Docker socket reachability check. */
  readonly checkDocker?: () => Promise<boolean>;
  /** Test hook: override the OpenSSH 9.0+ client check. */
  readonly checkSsh?: () => Promise<boolean>;
}

const COMMANDS = ["doctor", "providers", "run", "exec", "list", "mcp"] as const;

type Command = (typeof COMMANDS)[number];

const VALUE_FLAGS = [
  "provider",
  "key",
  "id",
  "cwd",
  "timeout-ms",
  "network",
  "size",
  "root",
  "allow",
  "deny",
] as const;

type ValueFlag = (typeof VALUE_FLAGS)[number];

const REPEATABLE_FLAGS = ["env", "secret-env", "label"] as const;

type RepeatableFlag = (typeof REPEATABLE_FLAGS)[number];

const BOOL_FLAGS = ["json", "configured", "keep", "help", "version"] as const;

type BoolFlag = (typeof BOOL_FLAGS)[number];

const isCommand = (value: string | undefined): value is Command =>
  COMMANDS.some((command) => command === value);

const isValueFlag = (value: string): value is ValueFlag =>
  VALUE_FLAGS.some((flag) => flag === value);

const isRepeatableFlag = (value: string): value is RepeatableFlag =>
  REPEATABLE_FLAGS.some((flag) => flag === value);

const isToolName = (value: string): value is ToolName =>
  allToolNames.some((name) => name === value);

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface ParsedArgs {
  command?: Command;
  positionals: string[];
  values: Partial<Record<ValueFlag, string>>;
  repeated: Record<RepeatableFlag, string[]>;
  flags: Record<BoolFlag, boolean>;
  usedFlags: Set<string>;
}

const COMMAND_FLAGS: Record<Command, ReadonlySet<string>> = {
  doctor: new Set(["provider", "json", "help", "version"]),
  providers: new Set(["configured", "json", "help", "version"]),
  list: new Set(["provider", "label", "json", "help", "version"]),
  run: new Set([
    "provider",
    "key",
    "cwd",
    "timeout-ms",
    "env",
    "secret-env",
    "network",
    "size",
    "keep",
    "json",
    "help",
    "version",
  ]),
  exec: new Set(["provider", "cwd", "timeout-ms", "env", "secret-env", "json", "help", "version"]),
  mcp: new Set([
    "provider",
    "key",
    "id",
    "network",
    "timeout-ms",
    "secret-env",
    "root",
    "allow",
    "deny",
    "help",
    "version",
  ]),
};

const HELP = `Usage: sandbox-sdk <command> [options]

Commands:
  doctor                        Check runtime, tar, Docker, ssh, credentials, and peer SDKs
  providers                     List built-in providers and their configuration status
  run [options] [--] <cmd...>   Create a sandbox, run a command, and clean up
  exec [options] <id> [--] <cmd...>  Connect to an existing sandbox and run a command
  list [options]                List sandboxes created by Sandbox SDK
  mcp [options]                 Serve Sandbox SDK tools over MCP stdio (stdout is protocol-only)

Global options:
  -v, --version                 Show package version
  -h, --help                    Show help (pass after a command for command-specific help)

Shared command options:
  --provider <name>             Provider name (doctor, run, exec, list, mcp; SANDBOX_PROVIDER for run, exec, list, mcp)
  --json                        Print machine-readable JSON (doctor, providers, run, exec, list)

Providers options:
  --configured                  Show only providers whose credentials are set

List options:
  --label KEY=VALUE             Filter labels for list (repeatable)

Run options:
  --key <key>                   Get-or-create key (leaves sandbox running on exit)
  --keep                        Close instead of destroying the sandbox after run
  --network all|none            Network policy
  --size small|medium|large     Machine size preset

Run / exec options:
  --cwd <dir>                   Working directory inside sandbox (default: /workspace)
  --env KEY=VALUE               Environment variable (not redacted; use --secret-env for secrets)

Run / exec / mcp options:
  --timeout-ms <ms>             Command timeout in milliseconds
  --secret-env NAME             Read secret from host env NAME and redact everywhere (repeatable)

MCP options:
  --key <key>                   Get-or-create key (leaves sandbox running on exit)
  --id <sandbox-id>             Existing sandbox ID
  --network all|none            Network policy (when creating a new sandbox)
  --root <dir>                  File tool root directory (default: /workspace)
  --allow <t1,t2>               Allowed MCP tool names (comma-separated)
  --deny <t1,t2>                Denied MCP tool names (comma-separated)

Command quoting:
  Options must come before the command; everything after the first command word is passed to it verbatim.
  A single positional argument is passed to the sandbox shell as written ("echo hi && pwd").
  Multiple arguments are POSIX-quoted and joined (-- node -e "console.log('a b')").
  Secrets are never accepted as raw CLI values; pass --secret-env NAME instead.
`;

const COMMAND_HELP: Record<Command, string> = {
  doctor: `Usage: sandbox-sdk doctor [--provider <name>] [--json]\n\nCheck Node/Bun version, host tar, Docker reachability, the OpenSSH client, credentials, and optional peer SDKs.\n`,
  providers: `Usage: sandbox-sdk providers [--configured] [--json]\n\nList built-in providers, optional peer packages, credential env vars, and readiness.\n`,
  list: `Usage: sandbox-sdk list --provider <name> [--label KEY=VALUE]... [--json]\n\nList sandboxes created by Sandbox SDK on the selected provider.\n`,
  run: `Usage: sandbox-sdk run --provider <name> [options] [--] <command...>\n\nOptions must appear before the command; everything after the first command word is passed verbatim.\n\nOptions:\n  --key <key>            Reuse or create a keyed sandbox (leaves it running)\n  --keep                 Close instead of destroying the sandbox on exit\n  --cwd <dir>            Working directory inside the sandbox\n  --timeout-ms <ms>      Command timeout in milliseconds\n  --env KEY=VALUE        Environment variable (repeatable; not redacted, do not pass secrets)\n  --secret-env NAME      Inject host env NAME as a redacted secret (repeatable)\n  --network all|none     Network policy\n  --size small|medium|large  Machine size preset\n  --json                 Print machine-readable JSON\n`,
  exec: `Usage: sandbox-sdk exec --provider <name> [options] <sandbox-id> [--] <command...>\n\nOptions must appear before the command; everything after the first command word is passed verbatim.\n\nOptions:\n  --cwd <dir>            Working directory inside the sandbox\n  --timeout-ms <ms>      Command timeout in milliseconds\n  --env KEY=VALUE        Command environment variable (repeatable; not redacted, do not pass secrets)\n  --secret-env NAME      Inject host env NAME into command and redact it (repeatable)\n  --json                 Print machine-readable JSON\n`,
  mcp: `Usage: sandbox-sdk mcp --provider <name> [options]\n\nServe Sandbox SDK tools over MCP stdio (stdout carries JSON-RPC frames only).\n\nOptions:\n  --key <key>            Reuse or create a keyed sandbox\n  --id <sandbox-id>      Connect to an existing sandbox\n  --network all|none     Network policy (when creating a new sandbox)\n  --secret-env NAME      Inject host env NAME as a redacted secret (repeatable)\n  --root <dir>           File tool root directory (default: /workspace)\n  --allow <t1,t2>        Allowed tool names (comma-separated)\n  --deny <t1,t2>         Denied tool names (comma-separated)\n  --timeout-ms <ms>      Default tool run timeout in milliseconds\n`,
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    values: {},
    repeated: { env: [], "secret-env": [], label: [] },
    flags: { json: false, configured: false, keep: false, help: false, version: false },
    usedFlags: new Set<string>(),
  };

  let optionsEnded = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";

    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }

    if (!optionsEnded && (arg === "-h" || arg === "--help")) {
      parsed.flags.help = true;
      parsed.usedFlags.add("help");
      continue;
    }

    if (!optionsEnded && (arg === "-v" || arg === "--version")) {
      parsed.flags.version = true;
      parsed.usedFlags.add("version");
      continue;
    }

    if (!optionsEnded && (arg === "--json" || arg === "--configured" || arg === "--keep")) {
      const flag = arg.slice(2);

      if (flag === "json" || flag === "configured" || flag === "keep") {
        parsed.flags[flag] = true;
        parsed.usedFlags.add(flag);
      }

      continue;
    }

    if (!optionsEnded && arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;

      const readFlagValue = (): string => {
        if (inline !== undefined) {
          if (inline === "") throw new UsageError(`Option --${name} requires a value.`);

          return inline;
        }

        const next = argv[index + 1];

        if (next === undefined || next === "" || next === "--" || next.startsWith("-"))
          throw new UsageError(
            `Option --${name} requires a value. Use --${name}=<value> if the value starts with "-".`,
          );

        index++;

        return next;
      };

      if (isValueFlag(name)) {
        parsed.values[name] = readFlagValue();
        parsed.usedFlags.add(name);
        continue;
      }

      if (isRepeatableFlag(name)) {
        parsed.repeated[name].push(readFlagValue());
        parsed.usedFlags.add(name);
        continue;
      }

      if (
        eq >= 0 &&
        (name === "json" ||
          name === "configured" ||
          name === "keep" ||
          name === "help" ||
          name === "version")
      )
        throw new UsageError(`Option --${name} does not accept a value.`);

      if (name === "secret")
        throw new UsageError(
          "Raw --secret is not supported because CLI arguments are visible to process lists and shell history. Pass --secret-env NAME instead.",
        );

      throw new UsageError(`Unknown option --${name}.`);
    }

    if (!optionsEnded && arg.startsWith("-")) throw new UsageError(`Unknown option ${arg}.`);

    if (parsed.command === undefined && parsed.positionals.length === 0) {
      if (!isCommand(arg))
        throw new UsageError(`Unknown command "${arg}". Run "sandbox-sdk --help" for commands.`);
      parsed.command = arg;
      continue;
    }

    parsed.positionals.push(arg);

    // Stop parsing CLI flags once command arguments begin so commands like `run echo -v`
    // or `exec <id> node -v` pass their own flags verbatim without requiring `--`.
    if (
      (parsed.command === "run" && parsed.positionals.length >= 1) ||
      (parsed.command === "exec" && parsed.positionals.length >= 2)
    )
      optionsEnded = true;
  }

  return parsed;
}

function validateCommandOptions(command: Command, args: ParsedArgs): void {
  const allowed = COMMAND_FLAGS[command];

  for (const flag of args.usedFlags) {
    if (!allowed.has(flag))
      throw new UsageError(
        `Option --${flag} is not valid for "${command}". Run "sandbox-sdk ${command} --help" for supported options.`,
      );
  }

  if (
    (command === "doctor" || command === "providers" || command === "list" || command === "mcp") &&
    args.positionals.length > 0
  )
    throw new UsageError(
      `Command "${command}" does not accept positional arguments (got "${args.positionals[0]}").`,
    );
}

const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseKeyValuePairs(items: readonly string[], flagName: string) {
  const entries: [string, string][] = [];

  for (const item of items) {
    const eq = item.indexOf("=");

    if (eq <= 0) throw new UsageError(`--${flagName} expects KEY=VALUE, got "${item}".`);
    const key = item.slice(0, eq);

    if (flagName === "env" && !envNamePattern.test(key))
      throw new UsageError(`Invalid environment variable name "${key}".`);
    entries.push([key, item.slice(eq + 1)]);
  }

  return Object.fromEntries(entries);
}

function resolveSecretEnv(names: readonly string[], env: CliEnv, redactor: Redactor) {
  const entries: [string, string][] = [];

  for (const name of names) {
    if (!envNamePattern.test(name))
      throw new UsageError(`Invalid --secret-env variable name "${name}".`);
    const value = env[name];

    if (value === undefined || value === "")
      throw new UsageError(
        `Environment variable ${name} is not set or is empty (requested via --secret-env).`,
      );
    entries.push([name, value]);
    redactor.add([value]);
  }

  return Object.fromEntries(entries);
}

function parsePositiveInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;

  if (!/^\d+$/.test(raw)) throw new UsageError(`--${flagName} must be a positive integer.`);
  const value = Number(raw);

  if (!Number.isSafeInteger(value) || value < 1)
    throw new UsageError(`--${flagName} must be a positive integer.`);

  return value;
}

function buildShellCommand(tokens: readonly string[]): string {
  if (tokens.length === 0) throw new UsageError("Missing command to run.");

  if (tokens.length === 1) return tokens[0] ?? "";

  return tokens.map(quote).join(" ");
}

function parseToolList(raw: string | undefined, flagName: string): ToolName[] | undefined {
  if (raw === undefined) return undefined;

  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (items.length === 0) throw new UsageError(`--${flagName} must list at least one tool name.`);
  const out: ToolName[] = [];

  for (const item of items) {
    if (!isToolName(item))
      throw new UsageError(
        `Unknown tool "${item}" in --${flagName}. Valid tools: ${allToolNames.join(", ")}.`,
      );
    out.push(item);
  }

  return out;
}

async function defaultCheckTar(): Promise<boolean> {
  try {
    await execHost("tar", ["--version"], { timeout: 3000 });

    return true;
  } catch {
    return false;
  }
}

async function defaultCheckSsh(): Promise<boolean> {
  try {
    const { stdout, stderr } = await execHost("ssh", ["-V"], { timeout: 3000 });
    const version = /OpenSSH_(\d+)\./.exec(`${stderr}${stdout}`);

    return Number(version?.[1] ?? 0) >= 9;
  } catch {
    return false;
  }
}

async function defaultCheckDocker(env: CliEnv): Promise<boolean> {
  // Match local/docker.ts: use raw DOCKER_HOST and require an absolute unix:/// socket URL.
  const host = env.DOCKER_HOST ?? "unix:///var/run/docker.sock";

  if (!host.startsWith("unix://") || !host.slice(7).startsWith("/")) return false;
  const socketPath = host.slice(7);

  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(1500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function runtimeCheck() {
  const bunVersion = process.versions.bun;
  const isBun = isString(bunVersion);
  const versionText = isBun ? bunVersion : process.versions.node;
  const parts = versionText.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const ok = isBun ? major > 1 || (major === 1 && minor >= 3) : major >= 22;

  return {
    runtime: isBun ? "bun" : "node",
    version: versionText,
    required: isBun ? ">=1.3" : ">=22",
    ok,
  };
}

function providerStatus(spec: CliProviderSpec, env: CliEnv, resolvePeer: (pkg: string) => boolean) {
  const configured = isProviderConfigured(spec, env);
  const peerInstalled = spec.peer ? resolvePeer(spec.peer) : true;

  const status =
    configured && peerInstalled ? "ready" : !peerInstalled ? "missing-peer" : "unconfigured";

  return {
    name: spec.name,
    label: spec.label,
    subpath: spec.subpath,
    peer: spec.peer ?? null,
    peerInstalled,
    credentials: missingCredentialHint(spec),
    configured,
    status,
    inProcess: spec.inProcess === true,
  };
}

async function resolveProvider(
  nameRaw: string | undefined,
  io: CliIo,
  positionals: readonly string[] = [],
): Promise<Provider> {
  const name = (nameRaw ?? io.env.SANDBOX_PROVIDER)?.trim();

  if (!name) {
    const movedHint = positionals.some(
      (arg) => arg === "--provider" || arg.startsWith("--provider="),
    )
      ? " Options after the command are passed to it verbatim; move --provider before the command."
      : "";

    throw new UsageError(
      `Pass --provider <name> or set SANDBOX_PROVIDER (for example --provider memory or --provider local).${movedHint}`,
    );
  }

  const custom = io.providers && Object.hasOwn(io.providers, name) ? io.providers[name] : undefined;

  if (custom) return custom();

  const spec = CLI_PROVIDER_MAP.get(name);

  if (!spec)
    throw new UsageError(
      `Unknown provider "${name}". Run "sandbox-sdk providers" to see supported providers.`,
    );

  if (!isProviderConfigured(spec, io.env))
    throw new UsageError(
      `Provider "${name}" needs credentials in environment: ${missingCredentialHint(spec)}.`,
    );

  return spec.load();
}

function parseNetwork(raw: string | undefined): "all" | "none" | undefined {
  if (raw === undefined || raw === "all" || raw === "none") return raw;

  throw new UsageError(`--network must be "all" or "none", got "${raw}".`);
}

/** A reused keyed sandbox keeps the network policy it was created with, which can't be checked. */
function rejectNetworkOnReuse(box: Sandbox, network: string | undefined, key: string | undefined) {
  if (network !== undefined && !box.created)
    throw new UsageError(
      `Cannot enforce --network ${network} on existing keyed sandbox "${key ?? ""}". Omit --key to create an isolated sandbox or destroy the existing one first.`,
    );
}

/** Scrub every string leaf (and optionally dynamic object keys) so JSON syntax stays intact. */
function scrubJsonValue(
  value: JsonValue,
  scrub: (text: string) => string,
  scrubKeys = false,
): JsonValue {
  if (isString(value)) return scrub(value);

  if (Array.isArray(value)) return value.map((entry) => scrubJsonValue(entry, scrub, scrubKeys));

  if (!isJsonObject(value)) return value;
  const out: JsonObject = {};

  // defineProperty keeps a provider-supplied "__proto__" key as plain data.
  for (const [key, entry] of Object.entries(value))
    if (entry !== undefined)
      Object.defineProperty(out, scrubKeys ? scrub(key) : key, {
        value: scrubJsonValue(entry, scrub, scrubKeys),
        enumerable: true,
        configurable: true,
        writable: true,
      });

  return out;
}

function exitCodeOf(result: RunResult): number {
  if (result.ok) return 0;

  if (result.timedOut) return 124;

  return result.exitCode !== null && result.exitCode > 0 && result.exitCode <= 255
    ? result.exitCode
    : 1;
}

/** One AbortController that fires on any of the given signals. */
function anySignal(...signals: (AbortSignal | undefined)[]) {
  const controller = new AbortController();
  const abort = () => controller.abort();

  for (const signal of signals) {
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }

  return {
    signal: controller.signal,
    abort: abort,
    dispose: () => signals.forEach((signal) => signal?.removeEventListener("abort", abort)),
  };
}

/** Run the `sandbox-sdk` CLI with injected I/O. Returns exit code (0 ok, 1/exitCode failure, 2 usage). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const redactor = new Redactor();
  const scrubHost = (text: string) => scrubCredentials(redactor.text(stripVtSequences(text)));
  const cleanupBaseline = unconfirmedCleanupCount();

  /** Writes and reports whether the output is still open (`false` means the reader went away). */
  const writeOut = async (text: string) => (await io.stdout(text)) !== false;
  const writeErr = async (text: string) => (await io.stderr(text)) !== false;

  const secretsOption = (secrets: Record<string, string>) =>
    Object.keys(secrets).length ? secrets : undefined;

  /** Streams or collects one command's output, then reports it. Shared by `run` and `exec`. */
  async function runCommand(
    box: Sandbox,
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
    json: boolean,
    extra: JsonObject,
  ): Promise<number> {
    const scrub = (text: string) => scrubCredentials(redactor.text(redactToolText(box, text)));
    const linked = anySignal(io.signal, io.outputClosed);
    let brokenPipe = Boolean(io.outputClosed?.aborted);

    try {
      const handle = box.run(command, { ...options, signal: linked.signal });

      // Chunks arrive already redacted by the sandbox handle; the CLI redactor adds --secret-env values.
      if (!json)
        for await (const chunk of handle) {
          const text = redactor.text(chunk.text);
          const open = await (chunk.stream === "stderr" ? writeErr(text) : writeOut(text));

          if (!open) {
            // Nobody is reading: stop the command rather than run it to completion.
            brokenPipe = true;
            linked.abort();
            break;
          }
        }

      const result = await handle;
      const aborted = Boolean(io.signal?.aborted);

      if (json) {
        const payload = scrubJsonValue(
          {
            provider: box.provider,
            sandboxId: box.id,
            ...extra,
            result: {
              ok: result.ok,
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
              output: result.output,
              durationMs: result.durationMs,
              truncated: result.truncated,
              timedOut: result.timedOut && !aborted,
              aborted,
              cwd: result.cwd,
              command: result.command,
            },
          },
          scrub,
        );

        if (!(await writeOut(`${JSON.stringify(payload, null, 2)}\n`))) brokenPipe = true;
      }

      if (aborted) return 130;

      if (brokenPipe || io.outputClosed?.aborted) return 141;

      return exitCodeOf(result);
    } finally {
      linked.dispose();
    }
  }

  try {
    const args = parseArgs(argv);

    if (args.flags.version) {
      await writeOut(
        args.flags.json ? `${JSON.stringify({ version: sdkVersion })}\n` : `${sdkVersion}\n`,
      );

      return 0;
    }

    if (args.flags.help || args.command === undefined) {
      await writeOut(args.command ? COMMAND_HELP[args.command] : HELP);

      return 0;
    }

    validateCommandOptions(args.command, args);

    const resolvePeer = io.resolvePeer ?? isPeerResolvable;

    switch (args.command) {
      case "providers": {
        const rows = CLI_PROVIDERS.map((spec) => providerStatus(spec, io.env, resolvePeer));
        const filtered = args.flags.configured ? rows.filter((row) => row.configured) : rows;

        if (args.flags.json) {
          await writeOut(`${JSON.stringify({ providers: filtered }, null, 2)}\n`);

          return 0;
        }

        const nameW = Math.max(8, ...filtered.map((row) => row.name.length));
        const statusW = Math.max(6, ...filtered.map((row) => row.status.length));
        const peerW = Math.max(4, ...filtered.map((row) => (row.peer ?? "none").length));

        const lines = [
          `${"PROVIDER".padEnd(nameW)}  ${"STATUS".padEnd(statusW)}  ${"PEER".padEnd(peerW)}  CREDENTIALS`,
          ...filtered.map(
            (row) =>
              `${row.name.padEnd(nameW)}  ${row.status.padEnd(statusW)}  ${(row.peer ?? "none").padEnd(peerW)}  ${row.credentials}`,
          ),
        ];

        await writeOut(`${lines.join("\n")}\n`);

        return 0;
      }

      case "doctor": {
        const rawProvider = args.values.provider;
        const targetName = rawProvider?.trim();

        if (rawProvider !== undefined && !targetName)
          throw new UsageError("Option --provider requires a non-empty provider name.");

        if (targetName && !CLI_PROVIDER_MAP.has(targetName))
          throw new UsageError(
            `Unknown provider "${targetName}". Run "sandbox-sdk providers" to see supported providers.`,
          );

        const runtime = runtimeCheck();
        const tarOk = await (io.checkTar ?? defaultCheckTar)();
        const checkLocal = targetName === undefined || targetName === "local";

        const dockerOk = checkLocal
          ? await (io.checkDocker ?? (() => defaultCheckDocker(io.env)))()
          : null;

        const targetSpecs = targetName ? [CLI_PROVIDER_MAP.get(targetName)!] : CLI_PROVIDERS;
        const checkSsh = targetSpecs.some((spec) => spec.requiresSsh);
        const sshOk = checkSsh ? await (io.checkSsh ?? defaultCheckSsh)() : null;

        const providers = targetSpecs.map((spec) => {
          const base = providerStatus(spec, io.env, resolvePeer);

          const usable =
            base.status === "ready" &&
            (spec.name !== "local" || dockerOk === true) &&
            (!spec.requiresSsh || sshOk === true);

          return { ...base, requiresSsh: spec.requiresSsh === true, usable };
        });

        const readyCount = providers.filter((entry) => entry.usable).length;

        const report = {
          sdkVersion,
          runtime,
          tar: { available: tarOk },
          docker: checkLocal ? { reachable: dockerOk } : undefined,
          ssh: checkSsh ? { available: sshOk } : undefined,
          readyProviders: readyCount,
          providers,
        };

        if (args.flags.json) {
          await writeOut(`${JSON.stringify(report, null, 2)}\n`);

          return runtime.ok && (targetName ? readyCount > 0 : true) ? 0 : 1;
        }

        const lines = [
          `sandbox-sdk ${sdkVersion} doctor`,
          `  runtime: ${runtime.runtime} ${runtime.version} (${runtime.ok ? "ok" : `needs ${runtime.required}`})`,
          `  tar:     ${tarOk ? "available" : "missing (directory upload/download requires host tar)"}`,
        ];

        if (checkLocal)
          lines.push(
            `  docker:  ${dockerOk ? "reachable" : "not reachable (start Docker Engine to use --provider local)"}`,
          );

        if (checkSsh)
          lines.push(
            `  ssh:     ${sshOk ? "OpenSSH 9.0+" : "missing or older than OpenSSH 9.0 (tesser runs commands with ssh)"}`,
          );

        lines.push("", "Providers:");

        for (const entry of providers) {
          const state = entry.usable
            ? "ready"
            : entry.name === "local" && !dockerOk
              ? "docker-unavailable"
              : entry.status === "ready" && entry.requiresSsh && !sshOk
                ? "ssh-unavailable"
                : entry.status;

          const hint =
            state === "missing-peer"
              ? ` -> install ${entry.peer}`
              : state === "unconfigured"
                ? ` -> set ${entry.credentials}`
                : state === "ssh-unavailable"
                  ? " -> install OpenSSH 9.0 or newer with `ssh` on PATH"
                  : "";

          lines.push(`  ${entry.name.padEnd(14)} ${state}${hint}`);
        }

        lines.push(
          "",
          "Note: memory and agentos run in-process, so separate CLI invocations cannot reattach to their sandboxes.",
        );

        await writeOut(`${lines.join("\n")}\n`);

        return runtime.ok && (targetName ? readyCount > 0 : true) ? 0 : 1;
      }

      case "list": {
        const provider = await resolveProvider(args.values.provider, io, args.positionals);
        const labels = parseKeyValuePairs(args.repeated.label, "label");

        const boxes = await listSandboxes(
          provider,
          Object.keys(labels).length ? { labels } : undefined,
        );

        if (args.flags.json) {
          const sandboxes = boxes.map((box) => {
            const entry: JsonObject = { id: box.id, state: box.state, createdAt: box.createdAt };

            if (box.key !== undefined) entry.key = box.key;

            if (box.labels !== undefined)
              entry.labels = scrubJsonValue(box.labels, scrubHost, true);

            return entry;
          });

          const payload = { provider: provider.name, sandboxes };

          await writeOut(`${JSON.stringify(scrubJsonValue(payload, scrubHost), null, 2)}\n`);

          return 0;
        }

        if (boxes.length === 0) {
          await writeOut(`No sandboxes on ${scrubHost(provider.name)}.\n`);

          return 0;
        }

        const rows = boxes.map((box) => ({
          id: scrubHost(box.id),
          state: scrubHost(box.state),
          key: box.key !== undefined ? scrubHost(box.key) : "-",
        }));

        const idW = Math.max(2, ...rows.map((row) => row.id.length));
        const stateW = Math.max(5, ...rows.map((row) => row.state.length));

        const lines = [
          `${"ID".padEnd(idW)}  ${"STATE".padEnd(stateW)}  KEY`,
          ...rows.map((row) => `${row.id.padEnd(idW)}  ${row.state.padEnd(stateW)}  ${row.key}`),
        ];

        await writeOut(`${lines.join("\n")}\n`);

        return 0;
      }

      case "run": {
        const secrets = resolveSecretEnv(args.repeated["secret-env"], io.env, redactor);
        const envVars = parseKeyValuePairs(args.repeated.env, "env");
        const timeoutMs = parsePositiveInt(args.values["timeout-ms"], "timeout-ms");
        const command = buildShellCommand(args.positionals);
        const network = parseNetwork(args.values.network);
        const sizeRaw = args.values.size;

        if (
          sizeRaw !== undefined &&
          sizeRaw !== "small" &&
          sizeRaw !== "medium" &&
          sizeRaw !== "large"
        )
          throw new UsageError(`--size must be "small", "medium", or "large", got "${sizeRaw}".`);

        const provider = await resolveProvider(args.values.provider, io, args.positionals);
        const keep = Boolean(args.values.key || args.flags.keep);

        const box = await createSandbox(provider, {
          key: args.values.key,
          env: Object.keys(envVars).length ? envVars : undefined,
          secrets: secretsOption(secrets),
          network,
          size: sizeRaw,
          signal: io.signal,
        });

        try {
          rejectNetworkOnReuse(box, network, args.values.key);
          const extra: JsonObject = { created: box.created, kept: keep };

          if (box.key !== undefined) extra.key = box.key;

          const code = await runCommand(
            box,
            command,
            { cwd: args.values.cwd, timeoutMs },
            args.flags.json,
            extra,
          );

          if (keep && !args.flags.json) await writeErr(`Kept sandbox ${scrubHost(box.id)}\n`);

          return code;
        } finally {
          if (keep) await box.close();
          else await box.destroy();
        }
      }

      case "exec": {
        const secrets = resolveSecretEnv(args.repeated["secret-env"], io.env, redactor);
        const envVars = parseKeyValuePairs(args.repeated.env, "env");
        const timeoutMs = parsePositiveInt(args.values["timeout-ms"], "timeout-ms");
        const [sandboxId, ...cmdTokens] = args.positionals;

        if (!sandboxId) throw new UsageError("exec requires a <sandbox-id> and <command>.");
        const command = buildShellCommand(cmdTokens);
        const provider = await resolveProvider(args.values.provider, io, args.positionals);

        const box = await connectSandbox(provider, sandboxId, {
          secrets: secretsOption(secrets),
          signal: io.signal,
        });

        try {
          return await runCommand(
            box,
            command,
            {
              cwd: args.values.cwd,
              env: Object.keys(envVars).length ? envVars : undefined,
              timeoutMs,
            },
            args.flags.json,
            {},
          );
        } finally {
          await box.close();
        }
      }

      case "mcp": {
        const existingId = args.values.id;
        const key = args.values.key;

        if (existingId && key) throw new UsageError("Pass either --id or --key to mcp, not both.");
        const network = parseNetwork(args.values.network);

        if (existingId && network !== undefined)
          throw new UsageError(
            "Cannot pass --network with --id on mcp; network applies only when creating a sandbox.",
          );

        const secrets = resolveSecretEnv(args.repeated["secret-env"], io.env, redactor);
        const allow = parseToolList(args.values.allow, "allow");
        const deny = parseToolList(args.values.deny, "deny");
        const timeoutMs = parsePositiveInt(args.values["timeout-ms"], "timeout-ms");
        const provider = await resolveProvider(args.values.provider, io, args.positionals);

        const box = existingId
          ? await connectSandbox(provider, existingId, {
              secrets: secretsOption(secrets),
              signal: io.signal,
            })
          : await createSandbox(provider, {
              key,
              network,
              secrets: secretsOption(secrets),
              signal: io.signal,
            });

        const linked = anySignal(io.signal, io.outputClosed);

        try {
          rejectNetworkOnReuse(box, network, key);

          // stderr only: stdout carries JSON-RPC frames and nothing else.
          if (existingId || key) await writeErr(`Kept sandbox ${scrubHost(box.id)}\n`);

          const server = createSandboxMcpServer(box, {
            root: args.values.root,
            allow,
            deny,
            limits: timeoutMs ? { run: { timeoutMs } } : undefined,
          });

          await serveMcpStdio(server, {
            input: io.stdin ?? process.stdin,
            write: (line) => io.stdout(line),
            signal: linked.signal,
          });

          return io.signal?.aborted ? 130 : 0;
        } finally {
          linked.dispose();

          if (existingId || key) await box.close();
          else await box.destroy();
        }
      }

      default: {
        const exhaustive: never = args.command;

        return exhaustive;
      }
    }
  } catch (error) {
    if (error instanceof UsageError) {
      await writeErr(`${scrubHost(error.message)}\n`);

      return 2;
    }

    if (error instanceof SandboxError) {
      await writeErr(
        `Error [${error.code}]: ${scrubHost(error.message)}\nHint: ${scrubHost(error.hint)}\n`,
      );

      return error.code === "aborted" && io.signal?.aborted ? 130 : 1;
    }

    const message = error instanceof Error ? error.message : String(error);
    await writeErr(`Error: ${scrubHost(message)}\n`);

    return 1;
  } finally {
    // A create aborted by SIGINT/SIGTERM may still be destroying a late sandbox: wait for it.
    const cleanup = await waitPendingCleanups(30_000, cleanupBaseline);

    if (!cleanup.ok)
      await writeErr(
        `Warning: late sandbox cleanup unconfirmed (${cleanup.timedOut ? "timed out after 30s" : "provider destroy failed"}). Inspect your provider for any lingering sandbox.\n`,
      );
  }
}
