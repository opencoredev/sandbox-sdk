import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { connectSandbox, createSandbox, listSandboxes, SandboxError } from "../index.js";
import { Redactor, scrubCredentials } from "../errors.js";
import { createSandboxMcpServer, serveMcpStdio } from "../mcp.js";
import type { Provider } from "../provider.js";
import { isString } from "../shared/narrow.js";
import { quote } from "../shared/shell.js";
import { allToolNames, type ToolName } from "../tool-core.js";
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
  stdout(text: string): void;
  stderr(text: string): void;
  readonly signal?: AbortSignal;
  /** Test hook: override provider resolution by name. */
  readonly providers?: Readonly<Record<string, () => Promise<Provider> | Provider>>;
  /** Test hook: override optional peer resolution check. */
  readonly resolvePeer?: (pkg: string) => boolean;
  /** Test hook: override host `tar` check. */
  readonly checkTar?: () => Promise<boolean>;
  /** Test hook: override Docker socket reachability check. */
  readonly checkDocker?: () => Promise<boolean>;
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
}

const HELP = `Usage: sandbox-sdk <command> [options]

Commands:
  doctor                        Check runtime, tar, Docker, credentials, and peer SDKs
  providers                     List built-in providers and their configuration status
  run [options] [--] <cmd...>   Create a sandbox, run a command, and clean up
  exec [options] <id> [--] <cmd...>  Connect to an existing sandbox and run a command
  list [options]                List sandboxes created by Sandbox SDK
  mcp [options]                 Serve Sandbox SDK tools over MCP stdio (stdout is protocol-only)

Common options:
  --provider <name>             Provider name (or SANDBOX_PROVIDER)
  --json                        Print machine-readable JSON
  -v, --version                 Show package version
  -h, --help                    Show this help

Run / exec / mcp options:
  --key <key>                   Get-or-create key (leaves sandbox running on exit)
  --id <sandbox-id>             Existing sandbox ID (for mcp)
  --cwd <dir>                   Working directory inside sandbox (default: /workspace)
  --timeout-ms <ms>             Command timeout in milliseconds
  --env KEY=VALUE               Environment variable (repeatable)
  --secret-env NAME             Read secret from host env NAME and redact everywhere (repeatable)
  --network all|none            Network policy for run
  --size small|medium|large     Machine size preset for run
  --keep                        Close instead of destroying the sandbox after run
  --label KEY=VALUE             Filter labels for list (repeatable)
  --root <dir>                  File tool root directory for mcp (default: /workspace)
  --allow <t1,t2>               Allowed MCP tool names (comma-separated)
  --deny <t1,t2>                Denied MCP tool names (comma-separated)

Command quoting:
  A single positional argument is passed to the sandbox shell as written ("echo hi && pwd").
  Multiple arguments are POSIX-quoted and joined (-- node -e "console.log('a b')").
  Secrets are never accepted as raw CLI values; pass --secret-env NAME instead.
`;

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    values: {},
    repeated: { env: [], "secret-env": [], label: [] },
    flags: { json: false, configured: false, keep: false, help: false, version: false },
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
      continue;
    }

    if (!optionsEnded && (arg === "-v" || arg === "--version")) {
      parsed.flags.version = true;
      continue;
    }

    if (!optionsEnded && (arg === "--json" || arg === "--configured" || arg === "--keep")) {
      const flag = arg.slice(2);

      if (flag === "json" || flag === "configured" || flag === "keep") parsed.flags[flag] = true;
      continue;
    }

    if (!optionsEnded && arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;

      if (isValueFlag(name)) {
        const value = inline ?? argv[++index];

        if (value === undefined || value === "")
          throw new UsageError(`Option --${name} requires a value.`);
        parsed.values[name] = value;
        continue;
      }

      if (isRepeatableFlag(name)) {
        const value = inline ?? argv[++index];

        if (value === undefined || value === "")
          throw new UsageError(`Option --${name} requires a value.`);
        parsed.repeated[name].push(value);
        continue;
      }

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
  }

  return parsed;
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

async function defaultCheckDocker(env: CliEnv): Promise<boolean> {
  const host = env.DOCKER_HOST?.trim();

  const socketPath =
    host === undefined || host === ""
      ? "/var/run/docker.sock"
      : host.startsWith("unix://")
        ? host.slice("unix://".length)
        : undefined;

  if (!socketPath) return false;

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

async function resolveProvider(nameRaw: string | undefined, io: CliIo): Promise<Provider> {
  const name = (nameRaw ?? io.env.SANDBOX_PROVIDER)?.trim();

  if (!name)
    throw new UsageError(
      "Pass --provider <name> or set SANDBOX_PROVIDER (for example --provider memory or --provider local).",
    );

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

function redactJsonText(redactor: Redactor, json: string): string {
  return `${scrubCredentials(redactor.text(json))}\n`;
}

/** Run the `sandbox-sdk` CLI with injected I/O. Returns exit code (0 ok, 1/exitCode failure, 2 usage). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const redactor = new Redactor();

  try {
    const args = parseArgs(argv);

    if (args.flags.version) {
      io.stdout(
        args.flags.json ? `${JSON.stringify({ version: sdkVersion })}\n` : `${sdkVersion}\n`,
      );

      return 0;
    }

    if (args.flags.help || args.command === undefined) {
      io.stdout(HELP);

      return 0;
    }

    const resolvePeer = io.resolvePeer ?? isPeerResolvable;

    switch (args.command) {
      case "providers": {
        const rows = CLI_PROVIDERS.map((spec) => providerStatus(spec, io.env, resolvePeer));
        const filtered = args.flags.configured ? rows.filter((row) => row.configured) : rows;

        if (args.flags.json) {
          io.stdout(`${JSON.stringify({ providers: filtered }, null, 2)}\n`);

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

        io.stdout(`${lines.join("\n")}\n`);

        return 0;
      }

      case "doctor": {
        const targetName = args.values.provider?.trim();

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

        const providers = targetSpecs.map((spec) => {
          const base = providerStatus(spec, io.env, resolvePeer);

          const usable =
            spec.name === "local"
              ? base.status === "ready" && dockerOk === true
              : base.status === "ready";

          return { ...base, usable };
        });

        const readyCount = providers.filter((entry) => entry.usable).length;

        const report = {
          sdkVersion,
          runtime,
          tar: { available: tarOk },
          docker: checkLocal ? { reachable: dockerOk } : undefined,
          readyProviders: readyCount,
          providers,
        };

        if (args.flags.json) {
          io.stdout(`${JSON.stringify(report, null, 2)}\n`);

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

        lines.push("", "Providers:");

        for (const entry of providers) {
          const state = entry.usable
            ? "ready"
            : entry.name === "local" && !dockerOk
              ? "docker-unavailable"
              : entry.status;

          const hint =
            state === "missing-peer"
              ? ` -> install ${entry.peer}`
              : state === "unconfigured"
                ? ` -> set ${entry.credentials}`
                : "";

          lines.push(`  ${entry.name.padEnd(14)} ${state}${hint}`);
        }

        lines.push(
          "",
          "Note: memory and agentos run in-process, so separate CLI invocations cannot reattach to their sandboxes.",
        );

        io.stdout(`${lines.join("\n")}\n`);

        return runtime.ok && (targetName ? readyCount > 0 : true) ? 0 : 1;
      }

      case "list": {
        const provider = await resolveProvider(args.values.provider, io);
        const labels = parseKeyValuePairs(args.repeated.label, "label");

        const boxes = await listSandboxes(
          provider,
          Object.keys(labels).length ? { labels } : undefined,
        );

        if (args.flags.json) {
          io.stdout(
            redactJsonText(
              redactor,
              JSON.stringify({ provider: provider.name, sandboxes: boxes }, null, 2),
            ),
          );

          return 0;
        }

        if (boxes.length === 0) {
          io.stdout(`No sandboxes on ${provider.name}.\n`);

          return 0;
        }

        const idW = Math.max(2, ...boxes.map((box) => box.id.length));
        const stateW = Math.max(5, ...boxes.map((box) => box.state.length));

        const lines = [
          `${"ID".padEnd(idW)}  ${"STATE".padEnd(stateW)}  KEY`,
          ...boxes.map(
            (box) => `${box.id.padEnd(idW)}  ${box.state.padEnd(stateW)}  ${box.key ?? "-"}`,
          ),
        ];

        io.stdout(`${lines.join("\n")}\n`);

        return 0;
      }

      case "run": {
        const secrets = resolveSecretEnv(args.repeated["secret-env"], io.env, redactor);
        const envVars = parseKeyValuePairs(args.repeated.env, "env");
        const timeoutMs = parsePositiveInt(args.values["timeout-ms"], "timeout-ms");
        const command = buildShellCommand(args.positionals);
        const networkRaw = args.values.network;
        const sizeRaw = args.values.size;

        if (networkRaw !== undefined && networkRaw !== "all" && networkRaw !== "none")
          throw new UsageError(`--network must be "all" or "none", got "${networkRaw}".`);

        if (
          sizeRaw !== undefined &&
          sizeRaw !== "small" &&
          sizeRaw !== "medium" &&
          sizeRaw !== "large"
        )
          throw new UsageError(`--size must be "small", "medium", or "large", got "${sizeRaw}".`);

        const provider = await resolveProvider(args.values.provider, io);

        const box = await createSandbox(provider, {
          key: args.values.key,
          env: Object.keys(envVars).length ? envVars : undefined,
          secrets: Object.keys(secrets).length ? secrets : undefined,
          network: networkRaw,
          size: sizeRaw,
          signal: io.signal,
        });

        try {
          const handle = box.run(command, {
            cwd: args.values.cwd,
            timeoutMs,
            signal: io.signal,
          });

          if (!args.flags.json) {
            for await (const chunk of handle) {
              const safeChunk = redactor.text(chunk.text);

              if (chunk.stream === "stderr") io.stderr(safeChunk);
              else io.stdout(safeChunk);
            }
          }

          const result = await handle;

          if (args.flags.json) {
            io.stdout(
              redactJsonText(
                redactor,
                JSON.stringify(
                  {
                    provider: box.provider,
                    sandboxId: box.id,
                    key: box.key,
                    created: box.created,
                    kept: Boolean(args.values.key || args.flags.keep),
                    result,
                  },
                  null,
                  2,
                ),
              ),
            );
          }

          if (result.ok) return 0;

          if (result.timedOut) return 124;

          return result.exitCode !== null && result.exitCode > 0 && result.exitCode <= 255
            ? result.exitCode
            : 1;
        } finally {
          if (args.values.key || args.flags.keep) await box.close();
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
        const provider = await resolveProvider(args.values.provider, io);

        const box = await connectSandbox(provider, sandboxId, {
          secrets: Object.keys(secrets).length ? secrets : undefined,
        });

        try {
          const handle = box.run(command, {
            cwd: args.values.cwd,
            env: Object.keys(envVars).length ? envVars : undefined,
            timeoutMs,
            signal: io.signal,
          });

          if (!args.flags.json) {
            for await (const chunk of handle) {
              const safeChunk = redactor.text(chunk.text);

              if (chunk.stream === "stderr") io.stderr(safeChunk);
              else io.stdout(safeChunk);
            }
          }

          const result = await handle;

          if (args.flags.json) {
            io.stdout(
              redactJsonText(
                redactor,
                JSON.stringify(
                  {
                    provider: box.provider,
                    sandboxId: box.id,
                    result,
                  },
                  null,
                  2,
                ),
              ),
            );
          }

          if (result.ok) return 0;

          if (result.timedOut) return 124;

          return result.exitCode !== null && result.exitCode > 0 && result.exitCode <= 255
            ? result.exitCode
            : 1;
        } finally {
          await box.close();
        }
      }

      case "mcp": {
        const secrets = resolveSecretEnv(args.repeated["secret-env"], io.env, redactor);
        const allow = parseToolList(args.values.allow, "allow");
        const deny = parseToolList(args.values.deny, "deny");
        const timeoutMs = parsePositiveInt(args.values["timeout-ms"], "timeout-ms");
        const provider = await resolveProvider(args.values.provider, io);
        const existingId = args.values.id;
        const key = args.values.key;

        if (existingId && key) throw new UsageError("Pass either --id or --key to mcp, not both.");

        const box = existingId
          ? await connectSandbox(provider, existingId, {
              secrets: Object.keys(secrets).length ? secrets : undefined,
            })
          : await createSandbox(provider, {
              key,
              secrets: Object.keys(secrets).length ? secrets : undefined,
              signal: io.signal,
            });

        const server = createSandboxMcpServer(box, {
          root: args.values.root,
          allow,
          deny,
          limits: timeoutMs ? { run: { timeoutMs } } : undefined,
        });

        try {
          await serveMcpStdio(server, {
            input: io.stdin ?? process.stdin,
            write: (line) => io.stdout(line),
          });

          return 0;
        } finally {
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
      io.stderr(`${scrubCredentials(redactor.text(error.message))}\n`);

      return 2;
    }

    if (error instanceof SandboxError) {
      const safeMsg = scrubCredentials(redactor.text(error.message));
      const safeHint = scrubCredentials(redactor.text(error.hint));
      io.stderr(`Error [${error.code}]: ${safeMsg}\nHint: ${safeHint}\n`);

      return 1;
    }

    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${scrubCredentials(redactor.text(message))}\n`);

    return 1;
  }
}
