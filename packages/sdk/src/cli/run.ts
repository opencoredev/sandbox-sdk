import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { connectSandbox, createSandbox, listSandboxes, SandboxError } from "../index.js";
import { Redactor, scrubCredentials } from "../errors.js";
import { unconfirmedCleanupCount, waitPendingCleanups } from "../keys.js";
import { createSandboxMcpServer, serveMcpStdio } from "../mcp.js";
import type { Provider } from "../provider.js";
import { BufferCap, runRedactorTruncated, streamDroppedBytes, subscribeRunChunks } from "../run.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../shared/json.js";
import { isString } from "../shared/narrow.js";
import { quote } from "../shared/shell.js";
import { allToolNames, type ToolName } from "../tool-core.js";
import { redactToolText, stripVtSequences, toolOutputFilter } from "../tool-security.js";
import type { SandboxBase } from "../types.js";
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
  doctor                        Check runtime, tar, Docker, credentials, and peer SDKs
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
  doctor: `Usage: sandbox-sdk doctor [--provider <name>] [--json]\n\nCheck Node/Bun version, host tar, Docker reachability, credentials, and optional peer SDKs.\n`,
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

/** Scrub every string leaf before JSON.stringify so structural keys and JSON syntax stay intact. */
function scrubJsonValue(value: JsonValue, scrub: (text: string) => string): JsonValue {
  if (isString(value)) return scrub(value);

  if (Array.isArray(value)) return value.map((entry) => scrubJsonValue(entry, scrub));

  if (isJsonObject(value)) {
    const out: JsonObject = {};

    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined)
        Object.defineProperty(out, key, {
          value: scrubJsonValue(entry, scrub),
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }

    return out;
  }

  return value;
}

function formatRedactedJson(payload: JsonValue, scrub: (text: string) => string): string {
  return `${JSON.stringify(scrubJsonValue(payload, scrub), null, 2)}\n`;
}

/** Scrub both keys and values of a provider-supplied string record (such as sandbox labels). */
function scrubStringRecord(
  record: Readonly<Record<string, string>>,
  scrub: (text: string) => string,
): JsonObject {
  const out: JsonObject = {};

  for (const [rawKey, rawValue] of Object.entries(record)) {
    const safeKey = scrub(rawKey);
    const safeValue = scrub(rawValue);
    let key = safeKey;
    let suffix = 2;

    while (Object.hasOwn(out, key)) key = `${safeKey}#${suffix++}`;

    Object.defineProperty(out, key, {
      value: safeValue,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return out;
}

const STREAM_SCRUB_MAX_CARRY = 16_384;

const URL_REPLACE_RE = /https?:\/\/[^\s"'<>]+/gi;

const BEARER_REPLACE_RE = /\bBearer\s+\\*["']?[^\s"'\\,;]+(?:\\*["'])?/gi;

const URL_START_RE = /https?:\/\//iy;
const AUTH_HEADER_RE = /authorization["']?\s*[:=]\s*/iy;
const BEARER_HEADER_RE = /bearer\s+/iy;
const KV_HEADER_RE = /["']?(?:api[-_]?key|access[-_]?token|token|password|secret)["']?\s*[:=]\s*/iy;

const AUTH_WAIT_RE = /authorization["']?\s*$/i;
const BEARER_WAIT_RE = /bearer$/i;
const KV_WAIT_RE = /["']?(?:api[-_]?key|access[-_]?token|token|password|secret)["']?\s*$/i;

const URL_PREFIXES = ["http://", "https://"] as const;
const AUTH_PREFIXES = ["authorization"] as const;
const BEARER_PREFIXES = ["bearer"] as const;

const KV_PREFIXES = [
  "apikey",
  "api_key",
  "api-key",
  "accesstoken",
  "access_token",
  "access-token",
  "token",
  "password",
  "secret",
] as const;

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);

  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

const WHITESPACE_RE = /\s/;

function isWhitespaceChar(ch: string): boolean {
  return WHITESPACE_RE.test(ch);
}

function matchStickyAt(re: RegExp, text: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos;

  return re.exec(text);
}

function applyWithWordContext(
  text: string,
  prevWord: boolean,
  re: RegExp,
  replacement: string,
): string {
  if (!text) return "";

  // Prefix with "0" (a word character that cannot start any credential trigger) to preserve `\b` state.
  return prevWord ? `0${text}`.replace(re, replacement).slice(1) : text.replace(re, replacement);
}

interface QuotedScanResult {
  closedAt: number;
  escaped: boolean;
}

function scanQuotedValue(
  text: string,
  start: number,
  quote: '"' | "'",
  initialEscaped = false,
): QuotedScanResult {
  let escaped = initialEscaped;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      continue;
    }

    if (ch === quote) return { closedAt: i + 1, escaped: false };
  }

  return { closedAt: -1, escaped };
}

function findPrefixTail(
  text: string,
  minStart: number,
  prefixes: readonly string[],
  allowLeadingQuote: boolean,
  requireBoundary: boolean,
  prevWord: boolean,
  waitRe?: RegExp,
): number {
  let holdFrom = text.length;

  if (waitRe) {
    const waitMatch = waitRe.exec(text.slice(minStart));

    if (waitMatch) {
      const start = minStart + waitMatch.index;

      const boundaryOk =
        !requireBoundary || (start === 0 ? !prevWord : !isWordChar(text[start - 1]));

      if (boundaryOk) holdFrom = Math.min(holdFrom, start);
    }
  }

  const maxCheck = Math.min(text.length - minStart, 16);

  for (let len = maxCheck; len >= 1; len--) {
    const start = text.length - len;
    const slice = text.slice(start).toLowerCase();

    if (allowLeadingQuote && (slice === '"' || slice === "'")) {
      holdFrom = Math.min(holdFrom, start);
      continue;
    }

    const hasQuote = slice.startsWith('"') || slice.startsWith("'");

    if (hasQuote && !allowLeadingQuote) continue;

    const unquoted = hasQuote ? slice.slice(1) : slice;

    if (!unquoted) continue;

    const boundaryOk = !requireBoundary || (start === 0 ? !prevWord : !isWordChar(text[start - 1]));

    if (!boundaryOk) continue;

    for (const prefix of prefixes) {
      if (prefix.startsWith(unquoted)) {
        holdFrom = Math.min(holdFrom, start);
        break;
      }
    }
  }

  return holdFrom;
}

interface StreamStage {
  push(text: string): string;
  flush(): string;
  pending(): string;
}

function createUrlStage(): StreamStage {
  let pending = "";
  let swallowing = false;

  return {
    push(text: string): string {
      let input = text;
      let emitted = "";

      while (input.length > 0 || pending.length > 0) {
        if (swallowing) {
          let i = 0;

          while (i < input.length) {
            const ch = input[i] ?? "";

            if (isWhitespaceChar(ch) || ch === '"' || ch === "'" || ch === "<" || ch === ">") break;
            i++;
          }

          if (i === input.length) return emitted;
          swallowing = false;
          input = input.slice(i);

          if (!input && !pending) break;
        }

        if (input) {
          pending += input;
          input = "";
        }

        let openStart = -1;
        let lastClosedEnd = 0;
        let pos = 0;

        while (pos < pending.length) {
          const ch = pending[pos];

          if (ch !== "h" && ch !== "H") {
            pos++;
            continue;
          }

          const m = matchStickyAt(URL_START_RE, pending, pos);

          if (!m) {
            pos++;
            continue;
          }

          let end = pos + m[0].length;

          while (end < pending.length) {
            const c = pending[end] ?? "";

            if (isWhitespaceChar(c) || c === '"' || c === "'" || c === "<" || c === ">") break;
            end++;
          }

          if (end === pending.length) {
            openStart = pos;
            break;
          }

          pos = end;
          lastClosedEnd = end;
        }

        if (openStart >= 0) {
          if (openStart > 0) {
            emitted += pending.slice(0, openStart).replace(URL_REPLACE_RE, "[URL REDACTED]");
            pending = pending.slice(openStart);
          }

          if (pending.length > STREAM_SCRUB_MAX_CARRY) {
            emitted += "[URL REDACTED]";
            pending = "";
            swallowing = true;
          }

          break;
        }

        const holdFrom = findPrefixTail(pending, lastClosedEnd, URL_PREFIXES, false, false, false);

        if (holdFrom > 0) {
          emitted += pending.slice(0, holdFrom).replace(URL_REPLACE_RE, "[URL REDACTED]");
          pending = pending.slice(holdFrom);
        }

        break;
      }

      return emitted;
    },
    flush(): string {
      swallowing = false;

      if (!pending) return "";
      const rest = pending;
      pending = "";

      return rest.replace(URL_REPLACE_RE, "[URL REDACTED]");
    },
    pending(): string {
      return pending;
    },
  };
}

type BearerSwallowPhase = "ws" | "open-quote" | "token" | "close-quote";

function createBearerStage(): StreamStage {
  let pending = "";
  let prevWord = false;
  let swallowPhase: BearerSwallowPhase | undefined;

  const emit = (chunk: string) => {
    if (!chunk) return "";
    const out = applyWithWordContext(chunk, prevWord, BEARER_REPLACE_RE, "Bearer [REDACTED]");
    prevWord = isWordChar(chunk[chunk.length - 1]);

    return out;
  };

  return {
    push(text: string): string {
      let input = text;
      let emitted = "";

      while (input.length > 0 || pending.length > 0) {
        if (swallowPhase) {
          let i = 0;

          while (swallowPhase && i < input.length) {
            const ch = input[i] ?? "";

            if (swallowPhase === "ws") {
              const wsStart = i;

              while (i < input.length && isWhitespaceChar(input[i] ?? "")) i++;

              if (i > wsStart) {
                emitted += input.slice(wsStart, i);
                prevWord = false;
              }

              if (i === input.length) break;

              const nextCh = input[i] ?? "";

              if (nextCh === "," || nextCh === ";") {
                swallowPhase = undefined;
                prevWord = false;
                break;
              }

              emitted += "[REDACTED]";
              prevWord = false;
              swallowPhase = "open-quote";
            } else if (swallowPhase === "open-quote") {
              if (ch === "\\") {
                i++;
              } else if (ch === '"' || ch === "'") {
                i++;
                swallowPhase = "token";
              } else {
                swallowPhase = "token";
              }
            } else if (swallowPhase === "token") {
              if (
                isWhitespaceChar(ch) ||
                ch === '"' ||
                ch === "'" ||
                ch === "\\" ||
                ch === "," ||
                ch === ";"
              ) {
                swallowPhase = "close-quote";
              } else {
                i++;
              }
            } else if (ch === "\\") {
              i++;
            } else if (ch === '"' || ch === "'") {
              i++;
              swallowPhase = undefined;
              prevWord = false;
            } else {
              swallowPhase = undefined;
              prevWord = false;
            }
          }

          if (swallowPhase) return emitted;
          input = input.slice(i);

          if (!input && !pending) break;
        }

        if (input) {
          pending += input;
          input = "";
        }

        let openStart = -1;
        let openPhase: BearerSwallowPhase = "token";
        let lastClosedEnd = 0;
        let pos = 0;

        while (pos < pending.length) {
          const ch = pending[pos];

          if (ch !== "b" && ch !== "B") {
            pos++;
            continue;
          }

          const atBoundary = pos === 0 ? !prevWord : !isWordChar(pending[pos - 1]);

          if (!atBoundary) {
            pos++;
            continue;
          }

          const m = matchStickyAt(BEARER_HEADER_RE, pending, pos);

          if (!m) {
            pos++;
            continue;
          }

          let end = pos + m[0].length;

          if (end === pending.length) {
            openStart = pos;
            openPhase = "ws";
            break;
          }

          while (end < pending.length && pending[end] === "\\") end++;

          if (end === pending.length) {
            openStart = pos;
            openPhase = "open-quote";
            break;
          }

          if (pending[end] === '"' || pending[end] === "'") end++;

          if (end === pending.length) {
            openStart = pos;
            openPhase = "token";
            break;
          }

          while (end < pending.length) {
            const c = pending[end] ?? "";

            if (
              isWhitespaceChar(c) ||
              c === '"' ||
              c === "'" ||
              c === "\\" ||
              c === "," ||
              c === ";"
            )
              break;
            end++;
          }

          if (end === pending.length) {
            openStart = pos;
            openPhase = "token";
            break;
          }

          while (end < pending.length && pending[end] === "\\") end++;

          if (end === pending.length) {
            openStart = pos;
            openPhase = "close-quote";
            break;
          }

          if (pending[end] === '"' || pending[end] === "'") end++;

          pos = end;
          lastClosedEnd = end;
        }

        if (openStart >= 0) {
          if (openStart > 0) {
            emitted += emit(pending.slice(0, openStart));
            pending = pending.slice(openStart);
          }

          if (pending.length > STREAM_SCRUB_MAX_CARRY) {
            if (openPhase === "ws") {
              emitted += pending;
              pending = "";
              prevWord = false;
              swallowPhase = "ws";
            } else {
              emitted += "Bearer [REDACTED]";
              pending = "";
              prevWord = false;
              swallowPhase = openPhase;
            }
          }

          break;
        }

        const holdFrom = findPrefixTail(
          pending,
          lastClosedEnd,
          BEARER_PREFIXES,
          false,
          true,
          prevWord,
          BEARER_WAIT_RE,
        );

        if (holdFrom > 0) {
          emitted += emit(pending.slice(0, holdFrom));
          pending = pending.slice(holdFrom);
        }

        break;
      }

      return emitted;
    },
    flush(): string {
      swallowPhase = undefined;

      if (!pending) return "";
      const rest = pending;
      pending = "";

      return emit(rest);
    },
    pending(): string {
      return pending;
    },
  };
}

type KvSwallowState =
  | { kind: "after-key-ws" }
  | { kind: "kv-ws" }
  | { kind: "quoted"; quote: '"' | "'"; escaped: boolean }
  | { kind: "unquoted" };

type KvOpen =
  | { kind: "kv-ws"; start: number }
  | { kind: "quoted"; start: number; prefixEnd: number; quote: '"' | "'"; escaped: boolean }
  | { kind: "unquoted"; start: number; prefixEnd: number };

interface KvScanResult {
  emitted: string;
  rest: string;
  open?: KvOpen;
}

function createKvStage(config: {
  headerRe: RegExp;
  waitRe: RegExp;
  prefixes: readonly string[];
  allowLeadingQuote: boolean;
  requireBoundary: boolean;
  lineMode: boolean;
  leadChars: string;
}): StreamStage {
  let pending = "";
  let prevWord = false;
  let swallow: KvSwallowState | undefined;

  const scan = (src: string, isFinal: boolean): KvScanResult => {
    let out = "";
    let cursor = 0;
    let lastClosedEnd = 0;
    let pos = 0;

    while (pos < src.length) {
      const lead = src[pos] ?? "";

      if (!config.leadChars.includes(lead)) {
        pos++;
        continue;
      }

      const boundaryOk =
        !config.requireBoundary || (pos === 0 ? !prevWord : !isWordChar(src[pos - 1]));

      if (!boundaryOk) {
        pos++;
        continue;
      }

      const m = matchStickyAt(config.headerRe, src, pos);

      if (!m) {
        pos++;
        continue;
      }

      const valStart = pos + m[0].length;

      if (valStart === src.length) {
        if (!isFinal) {
          out += src.slice(cursor, pos);

          if (pos > cursor) prevWord = isWordChar(src[pos - 1]);

          return { emitted: out, rest: src.slice(pos), open: { kind: "kv-ws", start: 0 } };
        }

        pos = valStart;
        lastClosedEnd = valStart;
        continue;
      }

      const first = src[valStart];

      if (first === '"' || first === "'") {
        const scanned = scanQuotedValue(src, valStart + 1, first);

        if (scanned.closedAt >= 0) {
          out += `${src.slice(cursor, valStart)}[REDACTED]`;
          prevWord = false;
          cursor = scanned.closedAt;
          pos = scanned.closedAt;
          lastClosedEnd = scanned.closedAt;
          continue;
        }

        if (!isFinal) {
          out += src.slice(cursor, pos);

          if (pos > cursor) prevWord = isWordChar(src[pos - 1]);

          return {
            emitted: out,
            rest: src.slice(pos),
            open: {
              kind: "quoted",
              start: 0,
              prefixEnd: valStart - pos,
              quote: first,
              escaped: scanned.escaped,
            },
          };
        }
        // Unclosed quote at EOF falls through to unquoted value matching (matching scrubCredentials).
      }

      let end = valStart;

      while (end < src.length) {
        const c = src[end] ?? "";

        if (config.lineMode) {
          if (c === "\r" || c === "\n" || c === ";") break;
        } else if (isWhitespaceChar(c) || c === "," || c === ";") {
          break;
        }

        end++;
      }

      if (end === valStart) {
        pos = valStart;
        lastClosedEnd = valStart;
        continue;
      }

      if (end === src.length && !isFinal) {
        out += src.slice(cursor, pos);

        if (pos > cursor) prevWord = isWordChar(src[pos - 1]);

        return {
          emitted: out,
          rest: src.slice(pos),
          open: { kind: "unquoted", start: 0, prefixEnd: valStart - pos },
        };
      }

      out += `${src.slice(cursor, valStart)}[REDACTED]`;
      prevWord = false;
      cursor = end;
      pos = end;
      lastClosedEnd = end;
    }

    if (isFinal) {
      out += src.slice(cursor);

      if (src.length > cursor) prevWord = isWordChar(src[src.length - 1]);

      return { emitted: out, rest: "" };
    }

    const holdFrom = findPrefixTail(
      src,
      lastClosedEnd,
      config.prefixes,
      config.allowLeadingQuote,
      config.requireBoundary,
      prevWord,
      config.waitRe,
    );

    if (holdFrom > cursor) {
      out += src.slice(cursor, holdFrom);
      prevWord = isWordChar(src[holdFrom - 1]);
    } else if (holdFrom === cursor && cursor > 0) {
      prevWord = false;
    }

    return { emitted: out, rest: src.slice(holdFrom) };
  };

  return {
    push(text: string): string {
      let input = text;
      let emitted = "";

      while (input.length > 0 || pending.length > 0) {
        if (swallow) {
          if (swallow.kind === "after-key-ws") {
            let i = 0;

            while (i < input.length && isWhitespaceChar(input[i] ?? "")) i++;

            if (i === input.length) {
              emitted += input;
              prevWord = isWordChar(input[input.length - 1]);

              return emitted;
            }

            const ch = input[i];

            if (ch === ":" || ch === "=") {
              emitted += input.slice(0, i + 1);
              prevWord = false;
              swallow = { kind: "kv-ws" };
              input = input.slice(i + 1);
              continue;
            }

            emitted += input.slice(0, i);
            prevWord = i > 0 ? false : prevWord;
            swallow = undefined;
            input = input.slice(i);

            if (!input && !pending) break;
            continue;
          }

          if (swallow.kind === "kv-ws") {
            let i = 0;

            while (i < input.length && isWhitespaceChar(input[i] ?? "")) i++;

            if (i === input.length) {
              emitted += input;
              prevWord = false;

              return emitted;
            }

            const ch = input[i];

            if (ch === ";" || (!config.lineMode && ch === ",")) {
              emitted += input.slice(0, i);
              prevWord = false;
              swallow = undefined;
              input = input.slice(i);

              if (!input && !pending) break;
              continue;
            }

            if (ch === '"' || ch === "'") {
              emitted += `${input.slice(0, i)}[REDACTED]`;
              prevWord = false;
              swallow = { kind: "quoted", quote: ch, escaped: false };
              input = input.slice(i + 1);
              continue;
            }

            emitted += `${input.slice(0, i)}[REDACTED]`;
            prevWord = false;
            swallow = { kind: "unquoted" };
            input = input.slice(i);
            continue;
          }

          if (swallow.kind === "quoted") {
            const scanned = scanQuotedValue(input, 0, swallow.quote, swallow.escaped);

            if (scanned.closedAt < 0) {
              swallow = { kind: "quoted", quote: swallow.quote, escaped: scanned.escaped };

              return emitted;
            }

            swallow = undefined;
            prevWord = false;
            input = input.slice(scanned.closedAt);

            if (!input && !pending) break;
            continue;
          }

          let i = 0;

          while (i < input.length) {
            const ch = input[i] ?? "";

            if (config.lineMode) {
              if (ch === "\r" || ch === "\n" || ch === ";") break;
            } else if (isWhitespaceChar(ch) || ch === "," || ch === ";") {
              break;
            }

            i++;
          }

          if (i === input.length) return emitted;
          swallow = undefined;
          prevWord = false;
          input = input.slice(i);

          if (!input && !pending) break;
        }

        if (input) {
          pending += input;
          input = "";
        }

        const scanned = scan(pending, false);
        emitted += scanned.emitted;
        pending = scanned.rest;

        if (scanned.open) {
          if (pending.length <= STREAM_SCRUB_MAX_CARRY) break;

          if (scanned.open.kind === "kv-ws") {
            emitted += pending;
            pending = "";
            prevWord = false;
            swallow = { kind: "kv-ws" };
          } else if (scanned.open.kind === "quoted") {
            emitted += `${pending.slice(0, scanned.open.prefixEnd)}[REDACTED]`;
            pending = "";
            prevWord = false;
            swallow = {
              kind: "quoted",
              quote: scanned.open.quote,
              escaped: scanned.open.escaped,
            };
          } else {
            emitted += `${pending.slice(0, scanned.open.prefixEnd)}[REDACTED]`;
            pending = "";
            prevWord = false;
            swallow = { kind: "unquoted" };
          }

          break;
        }

        if (pending.length > STREAM_SCRUB_MAX_CARRY) {
          emitted += pending;
          pending = "";
          prevWord = false;
          swallow = { kind: "after-key-ws" };
        }

        break;
      }

      return emitted;
    },
    flush(): string {
      swallow = undefined;

      if (!pending) return "";
      const rest = pending;
      pending = "";

      return scan(rest, true).emitted;
    },
    pending(): string {
      return pending;
    },
  };
}

function createLineScrubber(scrubSecrets: (text: string) => string) {
  const stages: StreamStage[] = [
    createUrlStage(),
    createKvStage({
      headerRe: AUTH_HEADER_RE,
      waitRe: AUTH_WAIT_RE,
      prefixes: AUTH_PREFIXES,
      allowLeadingQuote: false,
      requireBoundary: true,
      lineMode: true,
      leadChars: "aA",
    }),
    createBearerStage(),
    createKvStage({
      headerRe: KV_HEADER_RE,
      waitRe: KV_WAIT_RE,
      prefixes: KV_PREFIXES,
      allowLeadingQuote: true,
      requireBoundary: false,
      lineMode: false,
      leadChars: `aAtTpPsS"'`,
    }),
  ];

  return {
    push(text: string): string {
      let current = text;

      for (const stage of stages) {
        if (!current) return "";
        current = stage.push(current);
      }

      return current ? scrubSecrets(current) : "";
    },
    flush(): string {
      let current = "";

      for (const stage of stages) {
        const pushed = current ? stage.push(current) : "";
        const flushed = stage.flush();
        current = pushed + flushed;
      }

      return current ? scrubSecrets(current) : "";
    },
    pending(): string {
      // Downstream stages hold older text than upstream stages, so reverse order is chronological.
      let out = "";

      for (let i = stages.length - 1; i >= 0; i--) {
        out += stages[i]?.pending() ?? "";
      }

      return out;
    },
  };
}

const JSON_OUTPUT_MAX_BYTES = 1_048_576;

interface CollectedJsonOutput {
  stdout: string;
  stderr: string;
  output: string;
  truncated: boolean;
}

type OutputQueueItem =
  | { kind: "ready"; text: string; bytes: number }
  | { kind: "skipped"; bytes: number }
  | { kind: "slot"; stream: "stdout" | "stderr"; held: string; resolved?: string };

type OutputSlotItem = Extract<OutputQueueItem, { kind: "slot" }>;

const JSON_COMBINED_MAX_BYTES = JSON_OUTPUT_MAX_BYTES * 2;
const JSON_QUEUE_COMPACT_THRESHOLD = JSON_COMBINED_MAX_BYTES + 65_536;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitResolvedPrefix(emitted: string, rawChunk: string): number {
  if (!emitted) return 0;

  // At flush (rawChunk === ""), the entire emission came from previously held text.
  if (!rawChunk) return emitted.length;

  const redactedIdx = emitted.indexOf("[REDACTED]");
  const urlIdx = emitted.indexOf("[URL REDACTED]");

  let firstEnd = -1;

  if (redactedIdx >= 0) firstEnd = redactedIdx + "[REDACTED]".length;

  if (urlIdx >= 0) {
    const urlEnd = urlIdx + "[URL REDACTED]".length;

    if (firstEnd < 0 || urlEnd < firstEnd) firstEnd = urlEnd;
  }

  if (firstEnd >= 0) return firstEnd;

  const maxSuffix = Math.min(emitted.length, rawChunk.length);
  let suffixLen = 0;

  while (
    suffixLen < maxSuffix &&
    emitted.charCodeAt(emitted.length - 1 - suffixLen) ===
      rawChunk.charCodeAt(rawChunk.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }

  return emitted.length - suffixLen;
}

function attachJsonCollector(
  box: SandboxBase<unknown>,
  handle: Parameters<typeof subscribeRunChunks>[0],
  scrub: (text: string) => string,
) {
  const stdout = new BufferCap(JSON_OUTPUT_MAX_BYTES);
  const stderr = new BufferCap(JSON_OUTPUT_MAX_BYTES);
  const output = new BufferCap(JSON_COMBINED_MAX_BYTES);
  const stdoutScrubber = createLineScrubber(scrub);
  const stderrScrubber = createLineScrubber(scrub);
  const outputQueue: OutputQueueItem[] = [];

  const openSlotsByStream: Record<"stdout" | "stderr", OutputSlotItem[]> = {
    stdout: [],
    stderr: [],
  };

  let queuedReadyBytes = 0;
  let queuedResolvedBytes = 0;

  const resolveSlot = (slot: OutputSlotItem, text: string) => {
    slot.held = "";
    slot.resolved = text;

    if (text) queuedResolvedBytes += Buffer.byteLength(text, "utf8");
  };

  const compactDeferredQueue = () => {
    // 1. Convert resolved slots into ready strings and coalesce contiguous ready runs BEFORE
    //    UTF-8 encoding so surrogate pairs split across chunks or resolved slots stay intact.
    const merged: OutputQueueItem[] = [];
    let mergedReadyBytes = 0;
    let runParts: string[] = [];

    const flushRun = () => {
      if (runParts.length === 0) return;
      const text = runParts.length === 1 ? (runParts[0] ?? "") : runParts.join("");
      runParts = [];

      if (!text) return;
      const bytes = Buffer.byteLength(text, "utf8");
      merged.push({ kind: "ready", text, bytes });
      mergedReadyBytes += bytes;
    };

    for (const item of outputQueue) {
      if (item.kind === "ready") {
        if (item.text) runParts.push(item.text);
        continue;
      }

      if (item.kind === "slot" && item.resolved !== undefined) {
        if (item.resolved) runParts.push(item.resolved);
        continue;
      }

      flushRun();
      merged.push(item);
    }

    flushRun();
    queuedResolvedBytes = 0;

    if (mergedReadyBytes <= JSON_COMBINED_MAX_BYTES) {
      outputQueue.length = 0;

      for (const item of merged) outputQueue.push(item);
      queuedReadyBytes = mergedReadyBytes;

      return;
    }

    // Preserve a trailing high surrogate at the very end of the queue across UTF-8 compaction
    // so a matching low surrogate in the next chunk still reassembles the original code point.
    let trailingHi = "";
    const lastMerged = merged[merged.length - 1];

    if (
      lastMerged &&
      lastMerged.kind === "ready" &&
      lastMerged.text.length > 0 &&
      isHighSurrogate(lastMerged.text.charCodeAt(lastMerged.text.length - 1))
    ) {
      trailingHi = lastMerged.text.slice(-1);
      lastMerged.text = lastMerged.text.slice(0, -1);
      lastMerged.bytes -= 3;
      mergedReadyBytes -= 3;

      if (lastMerged.text.length === 0) merged.pop();
    }

    const headKeep = JSON_OUTPUT_MAX_BYTES;
    const tailSkipTarget = Math.max(headKeep, mergedReadyBytes - JSON_OUTPUT_MAX_BYTES);
    let seenReady = 0;
    const nextQueue: OutputQueueItem[] = [];
    let nextReadyBytes = 0;

    const pushSkipped = (bytes: number) => {
      if (bytes <= 0) return;
      const prev = nextQueue[nextQueue.length - 1];

      if (prev && prev.kind === "skipped") prev.bytes += bytes;
      else nextQueue.push({ kind: "skipped", bytes });
    };

    const pushReadySlice = (slice: Buffer) => {
      if (slice.length === 0) return;
      const text = slice.toString("utf8");
      const bytes = slice.length;
      const prev = nextQueue[nextQueue.length - 1];

      if (prev && prev.kind === "ready") {
        prev.text += text;
        prev.bytes += bytes;
      } else {
        nextQueue.push({ kind: "ready", text, bytes });
      }

      nextReadyBytes += bytes;
    };

    for (const item of merged) {
      if (item.kind === "slot") {
        nextQueue.push(item);
        continue;
      }

      if (item.kind === "skipped") {
        pushSkipped(item.bytes);
        continue;
      }

      const buf = Buffer.from(item.text, "utf8");
      const len = buf.length;
      const start = seenReady;
      const end = start + len;
      seenReady = end;

      let keepHeadEnd = Math.max(0, Math.min(len, headKeep - start));
      let keepTailStart = Math.max(keepHeadEnd, Math.min(len, tailSkipTarget - start));

      // Keep slices on UTF-8 code-point boundaries so Buffer -> string conversion is lossless.
      while (keepHeadEnd < len && ((buf[keepHeadEnd] ?? 0) & 0xc0) === 0x80) keepHeadEnd++;

      if (keepTailStart < keepHeadEnd) keepTailStart = keepHeadEnd;

      while (keepTailStart > keepHeadEnd && ((buf[keepTailStart] ?? 0) & 0xc0) === 0x80)
        keepTailStart--;

      if (keepHeadEnd > 0) pushReadySlice(buf.subarray(0, keepHeadEnd));

      if (keepTailStart > keepHeadEnd) pushSkipped(keepTailStart - keepHeadEnd);

      if (keepTailStart < len) pushReadySlice(buf.subarray(keepTailStart));
    }

    if (trailingHi) {
      const prev = nextQueue[nextQueue.length - 1];

      if (prev && prev.kind === "ready") {
        prev.text += trailingHi;
        prev.bytes += 3;
      } else {
        nextQueue.push({ kind: "ready", text: trailingHi, bytes: 3 });
      }

      nextReadyBytes += 3;
    }

    outputQueue.length = 0;

    for (const item of nextQueue) outputQueue.push(item);
    queuedReadyBytes = nextReadyBytes;
  };

  const maybeCompact = () => {
    if (
      queuedReadyBytes + queuedResolvedBytes > JSON_QUEUE_COMPACT_THRESHOLD ||
      outputQueue.length > 512
    ) {
      compactDeferredQueue();
    }
  };

  const appendReady = (text: string) => {
    if (!text) return;

    if (outputQueue.length === 0) {
      output.add(text);

      return;
    }

    let chunk = text;
    const last = outputQueue[outputQueue.length - 1];

    // Carry a trailing high surrogate from the previous ready item so split surrogate pairs stay intact.
    if (
      last &&
      last.kind === "ready" &&
      last.text.length > 0 &&
      isHighSurrogate(last.text.charCodeAt(last.text.length - 1)) &&
      isLowSurrogate(chunk.charCodeAt(0))
    ) {
      const hi = last.text.slice(-1);
      last.text = last.text.slice(0, -1);
      last.bytes -= 3;
      queuedReadyBytes -= 3;

      if (last.text.length === 0) outputQueue.pop();
      chunk = hi + chunk;
    }

    const bytes = Buffer.byteLength(chunk, "utf8");
    const prev = outputQueue[outputQueue.length - 1];

    if (prev && prev.kind === "ready" && prev.bytes + bytes <= 65_536) {
      prev.text += chunk;
      prev.bytes += bytes;
    } else {
      outputQueue.push({ kind: "ready", text: chunk, bytes });
    }

    queuedReadyBytes += bytes;
    maybeCompact();
  };

  const pushSlot = (stream: "stdout" | "stderr", held: string) => {
    const slot: OutputSlotItem = { kind: "slot", stream, held };
    outputQueue.push(slot);
    openSlotsByStream[stream].push(slot);
    maybeCompact();
  };

  const drainQueue = () => {
    let headIdx = 0;

    while (headIdx < outputQueue.length) {
      const head = outputQueue[headIdx];

      if (!head) break;

      if (head.kind === "ready") {
        queuedReadyBytes -= head.bytes;

        if (head.text) output.add(head.text);
        headIdx++;
        continue;
      }

      if (head.kind === "skipped") {
        output.total += head.bytes;
        headIdx++;
        continue;
      }

      if (head.resolved === undefined) break;

      if (head.resolved) {
        queuedResolvedBytes -= Buffer.byteLength(head.resolved, "utf8");
        output.add(head.resolved);
      }

      headIdx++;
    }

    if (headIdx > 0) outputQueue.splice(0, headIdx);
    maybeCompact();
  };

  const recordCombined = (
    stream: "stdout" | "stderr",
    rawChunk: string,
    emitted: string,
    newPending: string,
  ) => {
    const openSlots = openSlotsByStream[stream];
    let rest = emitted;

    while (openSlots.length > 0 && rest.length > 0) {
      const slot = openSlots[0];

      if (!slot || !rest.startsWith(slot.held)) break;
      const matched = slot.held;
      resolveSlot(slot, matched);
      rest = rest.slice(matched.length);
      openSlots.shift();
    }

    if (newPending.length === 0) {
      if (openSlots.length > 0) {
        const splitAt = splitResolvedPrefix(rest, rawChunk);
        const first = openSlots[0];

        if (first) resolveSlot(first, rest.slice(0, splitAt));

        for (let i = 1; i < openSlots.length; i++) {
          const extra = openSlots[i];

          if (extra) resolveSlot(extra, "");
        }

        openSlots.length = 0;
        rest = rest.slice(splitAt);
      }

      appendReady(rest);
      drainQueue();

      return;
    }

    if (openSlots.length > 0) {
      if (rest.length > 0) {
        const rawPrefix =
          rawChunk.endsWith(newPending) && newPending.length <= rawChunk.length
            ? rawChunk.slice(0, rawChunk.length - newPending.length)
            : rawChunk;

        const splitAt = splitResolvedPrefix(rest, rawPrefix);
        const first = openSlots[0];

        if (first) resolveSlot(first, rest.slice(0, splitAt));

        for (let i = 1; i < openSlots.length; i++) {
          const extra = openSlots[i];

          if (extra) resolveSlot(extra, "");
        }

        openSlots.length = 0;
        appendReady(rest.slice(splitAt));
        pushSlot(stream, newPending);
      } else {
        let existingLen = 0;

        for (const slot of openSlots) existingLen += slot.held.length;

        if (newPending.length > existingLen) {
          pushSlot(stream, newPending.slice(existingLen));
        }
      }

      drainQueue();

      return;
    }

    appendReady(rest);
    pushSlot(stream, newPending);
    drainQueue();
  };

  const vtFilter = toolOutputFilter(box, (chunk) => {
    const scrubber = chunk.stream === "stdout" ? stdoutScrubber : stderrScrubber;
    const streamScrubbed = scrubber.push(chunk.text);

    if (streamScrubbed) (chunk.stream === "stdout" ? stdout : stderr).add(streamScrubbed);

    recordCombined(chunk.stream, chunk.text, streamScrubbed, scrubber.pending());
  });

  const unsubscribe = subscribeRunChunks(handle, (chunk) => {
    vtFilter.push(chunk);
  });

  if (!unsubscribe) return undefined;

  return {
    finish(): CollectedJsonOutput {
      unsubscribe();
      vtFilter.flush();

      const stdoutTail = stdoutScrubber.flush();

      if (stdoutTail) stdout.add(stdoutTail);

      recordCombined("stdout", "", stdoutTail, "");

      const stderrTail = stderrScrubber.flush();

      if (stderrTail) stderr.add(stderrTail);

      recordCombined("stderr", "", stderrTail, "");

      return {
        stdout: stdout.text(),
        stderr: stderr.text(),
        output: output.text(),
        truncated:
          stdout.truncated ||
          stderr.truncated ||
          output.truncated ||
          vtFilter.truncated ||
          runRedactorTruncated(handle),
      };
    },
    dispose() {
      unsubscribe();
    },
  };
}

async function streamScrubbedOutput(
  box: SandboxBase<unknown>,
  handle: AsyncIterable<{ stream: "stdout" | "stderr"; text: string }>,
  scrub: (text: string) => string,
  io: CliIo,
  linked: { controller: AbortController },
): Promise<boolean> {
  const stdoutScrubber = createLineScrubber(scrub);
  const stderrScrubber = createLineScrubber(scrub);
  const normalized: { stream: "stdout" | "stderr"; text: string }[] = [];

  const vtFilter = toolOutputFilter(box, (chunk) => {
    normalized.push(chunk);
  });

  let brokenPipe = false;

  const emit = async (stream: "stdout" | "stderr", text: string): Promise<boolean> => {
    if (!text) return true;

    const keptGoing = await writeChunkWithBackpressure(
      stream === "stderr" ? io.stderr : io.stdout,
      text,
      linked.controller.signal,
    );

    if (!keptGoing) {
      if (!io.signal?.aborted) brokenPipe = true;
      linked.controller.abort();

      return false;
    }

    return true;
  };

  const drainNormalized = async (): Promise<boolean> => {
    while (normalized.length > 0) {
      const next = normalized.shift();

      if (!next) continue;
      const scrubber = next.stream === "stderr" ? stderrScrubber : stdoutScrubber;
      const safeChunk = scrubber.push(next.text);

      if (!(await emit(next.stream, safeChunk))) return false;
    }

    return true;
  };

  for await (const chunk of handle) {
    vtFilter.push(chunk);

    if (!(await drainNormalized())) break;
  }

  if (!linked.controller.signal.aborted) {
    vtFilter.flush();

    if (await drainNormalized()) {
      if (await emit("stdout", stdoutScrubber.flush())) {
        await emit("stderr", stderrScrubber.flush());
      }
    }
  }

  return brokenPipe;
}

async function writeChunkWithBackpressure(
  write: (text: string) => boolean | void | Promise<boolean | void>,
  text: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;

  let onAbort: (() => void) | undefined;
  let aborted: Promise<"aborted"> | undefined;

  // Register the abort listener BEFORE invoking write() so a writer that triggers signal.abort()
  // synchronously while returning a pending Promise still unblocks immediately.
  if (signal) {
    aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  try {
    let outcome: boolean | void | Promise<boolean | void>;

    try {
      outcome = write(text);
    } catch {
      return false;
    }

    if (!(outcome instanceof Promise)) return outcome !== false && !signal?.aborted;

    if (!signal || !aborted) {
      try {
        const result = await outcome;

        return result !== false;
      } catch {
        return false;
      }
    }

    const settled = await Promise.race([
      outcome.then(
        (result) => (result === false ? ("closed" as const) : ("ok" as const)),
        () => "error" as const,
      ),
      aborted,
    ]);

    return settled === "ok" && !signal.aborted;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function linkSignals(
  signal: AbortSignal | undefined,
  secondary?: AbortSignal,
  onSecondary?: () => void,
) {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];

  const attach = (source: AbortSignal | undefined, hook?: () => void) => {
    if (!source) return;

    if (source.aborted) {
      hook?.();
      controller.abort();

      return;
    }

    const onAbort = () => {
      hook?.();
      controller.abort();
    };

    source.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => source.removeEventListener("abort", onAbort));
  };

  attach(signal);
  attach(secondary, onSecondary);

  return {
    controller,
    dispose: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

/** Flush final `--json` output without hanging on SIGTERM when stdout is full/blocked. */
async function writeFinalJsonOutput(
  write: (text: string) => boolean | void | Promise<boolean | void>,
  text: string,
  signal: AbortSignal | undefined,
  alreadyAborted: boolean,
): Promise<boolean> {
  if (!alreadyAborted) return writeChunkWithBackpressure(write, text, signal);

  let timer: ReturnType<typeof setTimeout> | undefined;

  const grace = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 100);
    timer.unref?.();
  });

  try {
    return await Promise.race([writeChunkWithBackpressure(write, text, undefined), grace]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Run the `sandbox-sdk` CLI with injected I/O. Returns exit code (0 ok, 1/exitCode failure, 2 usage). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const redactor = new Redactor();
  const scrubHost = (text: string) => scrubCredentials(redactor.text(stripVtSequences(text)));
  const cleanupBaseline = unconfirmedCleanupCount();

  const writeOut = (text: string) => writeChunkWithBackpressure(io.stdout, text, io.signal);

  const writeErr = (text: string, signal: AbortSignal | undefined = io.signal) =>
    writeFinalJsonOutput(io.stderr, text, signal, Boolean(signal?.aborted));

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
          const payload: JsonObject = {
            provider: provider.name,
            sandboxes: boxes.map((box) => {
              const entry: JsonObject = {
                id: box.id,
                state: box.state,
                createdAt: box.createdAt,
              };

              if (box.key !== undefined) entry.key = box.key;

              if (box.labels !== undefined) entry.labels = scrubStringRecord(box.labels, scrubHost);

              return entry;
            }),
          };

          await writeOut(formatRedactedJson(payload, scrubHost));

          return 0;
        }

        if (boxes.length === 0) {
          await writeOut(`No sandboxes on ${scrubHost(provider.name)}.\n`);

          return 0;
        }

        const safeRows = boxes.map((box) => ({
          id: scrubHost(box.id),
          state: scrubHost(box.state),
          key: box.key !== undefined ? scrubHost(box.key) : "-",
        }));

        const idW = Math.max(2, ...safeRows.map((row) => row.id.length));
        const stateW = Math.max(5, ...safeRows.map((row) => row.state.length));

        const lines = [
          `${"ID".padEnd(idW)}  ${"STATE".padEnd(stateW)}  KEY`,
          ...safeRows.map(
            (row) => `${row.id.padEnd(idW)}  ${row.state.padEnd(stateW)}  ${row.key}`,
          ),
        ];

        await writeOut(`${lines.join("\n")}\n`);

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

        const provider = await resolveProvider(args.values.provider, io, args.positionals);

        const box = await createSandbox(provider, {
          key: args.values.key,
          env: Object.keys(envVars).length ? envVars : undefined,
          secrets: Object.keys(secrets).length ? secrets : undefined,
          network: networkRaw,
          size: sizeRaw,
          signal: io.signal,
        });

        if (networkRaw !== undefined && !box.created) {
          await box.close().catch(() => {});
          throw new UsageError(
            `Cannot enforce --network ${networkRaw} on existing keyed sandbox "${args.values.key ?? ""}". Omit --key to create an isolated sandbox or destroy the existing one first.`,
          );
        }

        let brokenPipe = false;

        const linked = linkSignals(io.signal, io.outputClosed, () => {
          brokenPipe = true;
        });

        try {
          const handle = box.run(command, {
            cwd: args.values.cwd,
            timeoutMs,
            signal: linked.controller.signal,
          });

          const scrubHandleSecrets = (text: string) => redactor.text(redactToolText(box, text));
          const scrubWithHandle = (text: string) => scrubCredentials(scrubHandleSecrets(text));

          const jsonCollector = args.flags.json
            ? attachJsonCollector(box, handle, scrubHandleSecrets)
            : undefined;

          if (!args.flags.json) {
            if (await streamScrubbedOutput(box, handle, scrubHandleSecrets, io, linked))
              brokenPipe = true;
          }

          let result: Awaited<typeof handle>;

          try {
            result = await handle;
          } catch (error) {
            jsonCollector?.dispose();
            throw error;
          }

          const jsonOutput = jsonCollector?.finish();
          const abortedBySignal = Boolean(io.signal?.aborted);

          if (args.flags.json) {
            const payload: JsonObject = {
              provider: scrubWithHandle(box.provider),
              sandboxId: scrubWithHandle(box.id),
              created: box.created,
              kept: Boolean(args.values.key || args.flags.keep),
              result: {
                ok: result.ok,
                exitCode: result.exitCode,
                stdout: jsonOutput ? jsonOutput.stdout : scrubWithHandle(result.stdout),
                stderr: jsonOutput ? jsonOutput.stderr : scrubWithHandle(result.stderr),
                output: jsonOutput ? jsonOutput.output : scrubWithHandle(result.output),
                durationMs: result.durationMs,
                truncated: jsonOutput ? jsonOutput.truncated : result.truncated,
                timedOut: result.timedOut && !abortedBySignal,
                aborted: abortedBySignal,
                cwd: scrubWithHandle(result.cwd),
                command: scrubWithHandle(result.command),
              },
            };

            if (box.key !== undefined) payload.key = scrubWithHandle(box.key);

            const wrote = await writeFinalJsonOutput(
              io.stdout,
              `${JSON.stringify(payload, null, 2)}\n`,
              io.signal,
              abortedBySignal,
            );

            if (!wrote && !io.signal?.aborted) brokenPipe = true;
          }

          if (!args.flags.json && (args.values.key || args.flags.keep)) {
            const safeId = scrubCredentials(redactor.text(redactToolText(box, box.id)));
            await writeErr(`Kept sandbox ${safeId}\n`);
          }

          if (abortedBySignal || io.signal?.aborted) return 130;

          if (brokenPipe) return 141;

          if (!args.flags.json) {
            const dropped = streamDroppedBytes(handle);

            if (dropped > 0) {
              await writeErr(
                `Error: output stream truncated (${dropped} bytes dropped under output backpressure).\n`,
              );

              return 1;
            }
          }

          if (result.ok) return 0;

          if (result.timedOut) return 124;

          return result.exitCode !== null && result.exitCode > 0 && result.exitCode <= 255
            ? result.exitCode
            : 1;
        } finally {
          linked.dispose();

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
        const provider = await resolveProvider(args.values.provider, io, args.positionals);

        const box = await connectSandbox(provider, sandboxId, {
          secrets: Object.keys(secrets).length ? secrets : undefined,
          signal: io.signal,
        });

        let brokenPipe = false;

        const linked = linkSignals(io.signal, io.outputClosed, () => {
          brokenPipe = true;
        });

        try {
          const handle = box.run(command, {
            cwd: args.values.cwd,
            env: Object.keys(envVars).length ? envVars : undefined,
            timeoutMs,
            signal: linked.controller.signal,
          });

          const scrubHandleSecrets = (text: string) => redactor.text(redactToolText(box, text));
          const scrubWithHandle = (text: string) => scrubCredentials(scrubHandleSecrets(text));

          const jsonCollector = args.flags.json
            ? attachJsonCollector(box, handle, scrubHandleSecrets)
            : undefined;

          if (!args.flags.json) {
            if (await streamScrubbedOutput(box, handle, scrubHandleSecrets, io, linked))
              brokenPipe = true;
          }

          let result: Awaited<typeof handle>;

          try {
            result = await handle;
          } catch (error) {
            jsonCollector?.dispose();
            throw error;
          }

          const jsonOutput = jsonCollector?.finish();
          const abortedBySignal = Boolean(io.signal?.aborted);

          if (args.flags.json) {
            const payload: JsonObject = {
              provider: scrubWithHandle(box.provider),
              sandboxId: scrubWithHandle(box.id),
              result: {
                ok: result.ok,
                exitCode: result.exitCode,
                stdout: jsonOutput ? jsonOutput.stdout : scrubWithHandle(result.stdout),
                stderr: jsonOutput ? jsonOutput.stderr : scrubWithHandle(result.stderr),
                output: jsonOutput ? jsonOutput.output : scrubWithHandle(result.output),
                durationMs: result.durationMs,
                truncated: jsonOutput ? jsonOutput.truncated : result.truncated,
                timedOut: result.timedOut && !abortedBySignal,
                aborted: abortedBySignal,
                cwd: scrubWithHandle(result.cwd),
                command: scrubWithHandle(result.command),
              },
            };

            const wrote = await writeFinalJsonOutput(
              io.stdout,
              `${JSON.stringify(payload, null, 2)}\n`,
              io.signal,
              abortedBySignal,
            );

            if (!wrote && !io.signal?.aborted) brokenPipe = true;
          }

          if (abortedBySignal || io.signal?.aborted) return 130;

          if (brokenPipe) return 141;

          if (!args.flags.json) {
            const dropped = streamDroppedBytes(handle);

            if (dropped > 0) {
              await writeErr(
                `Error: output stream truncated (${dropped} bytes dropped under output backpressure).\n`,
              );

              return 1;
            }
          }

          if (result.ok) return 0;

          if (result.timedOut) return 124;

          return result.exitCode !== null && result.exitCode > 0 && result.exitCode <= 255
            ? result.exitCode
            : 1;
        } finally {
          linked.dispose();
          await box.close();
        }
      }

      case "mcp": {
        const existingId = args.values.id;
        const key = args.values.key;
        const networkRaw = args.values.network;

        if (existingId && key) throw new UsageError("Pass either --id or --key to mcp, not both.");

        if (networkRaw !== undefined && networkRaw !== "all" && networkRaw !== "none")
          throw new UsageError(`--network must be "all" or "none", got "${networkRaw}".`);

        if (existingId && networkRaw !== undefined)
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
              secrets: Object.keys(secrets).length ? secrets : undefined,
              signal: io.signal,
            })
          : await createSandbox(provider, {
              key,
              network: networkRaw,
              secrets: Object.keys(secrets).length ? secrets : undefined,
              signal: io.signal,
            });

        if (networkRaw !== undefined && !box.created) {
          await box.close().catch(() => {});
          throw new UsageError(
            `Cannot enforce --network ${networkRaw} on existing keyed sandbox "${key ?? ""}". Omit --key to create an isolated sandbox or destroy the existing one first.`,
          );
        }

        const linked = linkSignals(io.signal, io.outputClosed);

        try {
          if (existingId || key) {
            const safeId = scrubCredentials(redactor.text(redactToolText(box, box.id)));
            await writeErr(`Kept sandbox ${safeId}\n`, linked.controller.signal);
          }

          const server = createSandboxMcpServer(box, {
            root: args.values.root,
            allow,
            deny,
            limits: timeoutMs ? { run: { timeoutMs } } : undefined,
          });

          await serveMcpStdio(server, {
            input: io.stdin ?? process.stdin,
            write: (line) => io.stdout(line),
            signal: linked.controller.signal,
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
      const safeMsg = scrubHost(error.message);
      const safeHint = scrubHost(error.hint);
      await writeErr(`Error [${error.code}]: ${safeMsg}\nHint: ${safeHint}\n`);

      return error.code === "aborted" && io.signal?.aborted ? 130 : 1;
    }

    const message = error instanceof Error ? error.message : String(error);
    await writeErr(`Error: ${scrubHost(message)}\n`);

    return 1;
  } finally {
    const cleanup = await waitPendingCleanups(30_000, cleanupBaseline);

    if (!cleanup.ok) {
      const reason = cleanup.timedOut
        ? "timed out after 30s; send SIGTERM again to force exit next time"
        : "provider destroy failed";

      await writeErr(
        `Warning: late sandbox cleanup unconfirmed (${reason}). Inspect your provider for any lingering sandbox.\n`,
      );
    }
  }
}
