import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Sandbox, OutputChunk } from "./types.js";
import { SandboxError, invalid } from "./errors.js";
import { BufferCap } from "./run.js";
import { readAtMost } from "./files.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./shared/json.js";
import { isNumber, isString } from "./shared/narrow.js";
import { redactToolText, toolOutputFilter } from "./tool-security.js";

export type ToolName =
  | "run"
  | "read_file"
  | "write_file"
  | "edit_file"
  | "start_process"
  | "process_logs"
  | "stop_process"
  | "search"
  | "list_files"
  | "changes"
  | "preview";

export type ToolEvent = {
  tool: ToolName;
  kind: "output";
  stream: OutputChunk["stream"];
  text: string;
};

export interface ToolLimits {
  maxOutputBytes?: number;
  timeoutMs?: number;
  maxReadBytes?: number;
  maxMatches?: number;
}

export interface SandboxToolsOptions {
  /** Resolves file paths and cwd. Shell commands still have the sandbox's full privileges. */
  root?: string;
  allow?: readonly ToolName[];
  deny?: readonly ToolName[];
  beforeRun?: (command: string) => boolean | string | Promise<boolean | string>;
  limits?: Partial<Record<ToolName, ToolLimits>>;
  onEvent?: (event: ToolEvent) => void;
}

export interface ToolResult {
  text: string;
}

/** @internal Execution outcome carrying a typed boolean verdict alongside the compact text. */
export interface ToolOutcome extends ToolResult {
  readonly ok: boolean;
}

export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export const toolDescriptions: Record<ToolName, string> = {
  run: "Run a noninteractive command with a timeout. cwd and exports do not persist. Do not use for servers; use start_process, or file tools for reading and editing.",
  read_file:
    "Read numbered lines and a SHA-256; offset is a zero-based line index. Do not use for directory listings or binary contents.",
  write_file:
    "Create or replace a UTF-8 file. Do not use for a small change to an existing file; use edit_file.",
  edit_file:
    "Replace exactly one literal match. Do not use ambiguous snippets; include surrounding lines when a match is repeated.",
  start_process:
    "Start a named background process; with port, wait for readiness and return its URL. Do not use for short commands; use run.",
  process_logs:
    "Read a page of a named process's logs; pass the returned cursor for the next page. Do not restart a process to retrieve output.",
  stop_process:
    "Stop a named background process. Do not use to destroy the sandbox or stop unrelated processes.",
  search:
    "Find literal text in files under a path. Do not use for regular expressions; use run with rg instead.",
  list_files: "List files recursively under a path. Do not use to read file contents.",
  changes:
    "Show added, modified and removed files since these tools were created. Do not use for Git history.",
  preview:
    "Get the preview URL for a port. Do not use to start a server; use start_process first. Access headers stay server-side.",
};

export const toolAnnotations: Record<ToolName, ToolAnnotations> = {
  run: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  read_file: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write_file: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  edit_file: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  start_process: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  process_logs: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  stop_process: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  search: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_files: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  changes: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  preview: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const toolJsonSchemas: Record<ToolName, JsonObject> = {
  run: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1 },
    },
  },
  read_file: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1 },
    },
  },
  write_file: {
    type: "object",
    additionalProperties: false,
    required: ["path", "content"],
    properties: {
      path: { type: "string" },
      content: { type: "string" },
    },
  },
  edit_file: {
    type: "object",
    additionalProperties: false,
    required: ["path", "find", "replace"],
    properties: {
      path: { type: "string" },
      find: { type: "string", minLength: 1 },
      replace: { type: "string" },
    },
  },
  start_process: {
    type: "object",
    additionalProperties: false,
    required: ["name", "command"],
    properties: {
      name: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" },
      command: { type: "string" },
      cwd: { type: "string" },
      port: { type: "integer", minimum: 1, maximum: 65535 },
    },
  },
  process_logs: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" },
      cursor: { type: "string" },
    },
  },
  stop_process: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" },
    },
  },
  search: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { type: "string" },
      path: { type: "string" },
      glob: { type: "string" },
    },
  },
  list_files: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      glob: { type: "string" },
    },
  },
  changes: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  preview: {
    type: "object",
    additionalProperties: false,
    required: ["port"],
    properties: {
      port: { type: "integer", minimum: 1, maximum: 65535 },
      path: { type: "string" },
    },
  },
};

export const defaultToolNames: readonly ToolName[] = [
  "run",
  "read_file",
  "write_file",
  "edit_file",
  "start_process",
  "process_logs",
  "stop_process",
];

export const allToolNames: readonly ToolName[] = [
  ...defaultToolNames,
  "search",
  "list_files",
  "changes",
  "preview",
];

const processNamePattern = /^[a-zA-Z0-9_-]{1,128}$/;

class ToolInputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputValidationError";
  }
}

function rejectInvalid(message: string): never {
  throw new ToolInputValidationError(message);
}

function expectObject(value: JsonValue, allowedKeys: readonly string[]): JsonObject {
  if (!isJsonObject(value)) rejectInvalid("Input must be an object");

  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) rejectInvalid(`Unknown field "${key}"`);
  }

  return value;
}

function reqString(obj: JsonObject, key: string): string {
  const value = obj[key];

  if (!isString(value)) rejectInvalid(`Field "${key}" must be a string`);

  return value;
}

function optString(obj: JsonObject, key: string): string | undefined {
  const value = obj[key];

  if (value === undefined) return undefined;

  if (!isString(value)) rejectInvalid(`Field "${key}" must be a string`);

  return value;
}

function reqProcessName(obj: JsonObject, key: string): string {
  const value = reqString(obj, key);

  if (!processNamePattern.test(value)) rejectInvalid(`Field "${key}" has an invalid process name`);

  return value;
}

function optInt(
  obj: JsonObject,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = obj[key];

  if (value === undefined) return undefined;

  if (!isNumber(value) || !Number.isSafeInteger(value) || value < min || value > max)
    rejectInvalid(`Field "${key}" must be an integer between ${min} and ${max}`);

  return value;
}

function reqInt(obj: JsonObject, key: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = optInt(obj, key, min, max);

  if (value === undefined) rejectInvalid(`Field "${key}" is required`);

  return value;
}

export type ParsedToolCall =
  | { readonly tool: "run"; readonly input: { command: string; cwd?: string; timeoutMs?: number } }
  | {
      readonly tool: "read_file";
      readonly input: { path: string; offset?: number; limit?: number };
    }
  | { readonly tool: "write_file"; readonly input: { path: string; content: string } }
  | {
      readonly tool: "edit_file";
      readonly input: { path: string; find: string; replace: string };
    }
  | {
      readonly tool: "start_process";
      readonly input: { name: string; command: string; cwd?: string; port?: number };
    }
  | { readonly tool: "process_logs"; readonly input: { name: string; cursor?: string } }
  | { readonly tool: "stop_process"; readonly input: { name: string } }
  | { readonly tool: "search"; readonly input: { query: string; path?: string; glob?: string } }
  | { readonly tool: "list_files"; readonly input: { path?: string; glob?: string } }
  | { readonly tool: "changes"; readonly input: Record<string, never> }
  | { readonly tool: "preview"; readonly input: { port: number; path?: string } };

/** Strict zero-dependency parser matching `toolSchemas` in `./tools.ts`. */
export function parseToolInput(tool: ToolName, input: JsonValue): ParsedToolCall {
  switch (tool) {
    case "run": {
      const obj = expectObject(input, ["command", "cwd", "timeoutMs"]);

      return {
        tool,
        input: {
          command: reqString(obj, "command"),
          cwd: optString(obj, "cwd"),
          timeoutMs: optInt(obj, "timeoutMs", 1),
        },
      };
    }

    case "read_file": {
      const obj = expectObject(input, ["path", "offset", "limit"]);

      return {
        tool,
        input: {
          path: reqString(obj, "path"),
          offset: optInt(obj, "offset", 0),
          limit: optInt(obj, "limit", 1),
        },
      };
    }

    case "write_file": {
      const obj = expectObject(input, ["path", "content"]);

      return {
        tool,
        input: { path: reqString(obj, "path"), content: reqString(obj, "content") },
      };
    }

    case "edit_file": {
      const obj = expectObject(input, ["path", "find", "replace"]);
      const find = reqString(obj, "find");

      if (find.length < 1) rejectInvalid('Field "find" must be non-empty');

      return {
        tool,
        input: { path: reqString(obj, "path"), find, replace: reqString(obj, "replace") },
      };
    }

    case "start_process": {
      const obj = expectObject(input, ["name", "command", "cwd", "port"]);

      return {
        tool,
        input: {
          name: reqProcessName(obj, "name"),
          command: reqString(obj, "command"),
          cwd: optString(obj, "cwd"),
          port: optInt(obj, "port", 1, 65535),
        },
      };
    }

    case "process_logs": {
      const obj = expectObject(input, ["name", "cursor"]);

      return {
        tool,
        input: { name: reqProcessName(obj, "name"), cursor: optString(obj, "cursor") },
      };
    }

    case "stop_process": {
      const obj = expectObject(input, ["name"]);

      return { tool, input: { name: reqProcessName(obj, "name") } };
    }

    case "search": {
      const obj = expectObject(input, ["query", "path", "glob"]);

      return {
        tool,
        input: {
          query: reqString(obj, "query"),
          path: optString(obj, "path"),
          glob: optString(obj, "glob"),
        },
      };
    }

    case "list_files": {
      const obj = expectObject(input, ["path", "glob"]);

      return {
        tool,
        input: { path: optString(obj, "path"), glob: optString(obj, "glob") },
      };
    }

    case "changes": {
      expectObject(input, []);

      return { tool, input: {} };
    }

    case "preview": {
      const obj = expectObject(input, ["port", "path"]);

      return {
        tool,
        input: { port: reqInt(obj, "port", 1, 65535), path: optString(obj, "path") },
      };
    }

    default: {
      const exhaustive: never = tool;

      return exhaustive;
    }
  }
}

export interface ToolRuntimeEntry {
  readonly name: ToolName;
  readonly description: string;
  readonly jsonSchema: JsonObject;
  readonly annotations: ToolAnnotations;
  executeWithVerdict(
    input: JsonValue,
    emit?: (event: ToolEvent) => void,
    signal?: AbortSignal,
  ): Promise<ToolOutcome>;
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Shared zero-dependency tool execution runtime used by both `/tools` (AI SDK, Mastra, OpenAI)
 * and `/mcp`. Enforces fail-closed handle redaction, root path containment with symlink checks,
 * `beforeRun`, per-tool limits, ANSI stripping, and bounded log pagination.
 */
export function createToolRuntime(
  box: Sandbox,
  options: SandboxToolsOptions = {},
): ToolRuntimeEntry[] {
  // Fail closed for foreign handles rather than silently returning unredacted file data.
  redactToolText(box, "");
  const root = posix.resolve("/workspace", options.root ?? ".");
  const selected = new Set<ToolName>(options.allow ?? defaultToolNames);

  for (const tool of options.deny ?? []) selected.delete(tool);

  function pathOf(path = ".") {
    const resolved = posix.resolve(root, path);

    if (resolved !== root && !resolved.startsWith(root === "/" ? "/" : `${root}/`))
      invalid("Path escapes tool root. Use a path inside the configured root");

    return resolved;
  }

  async function safePath(path = ".") {
    const resolved = pathOf(path);
    // Reject symlink components, including ancestors of the configured root.
    let current = "/";

    for (const part of resolved.split("/").filter(Boolean)) {
      current = posix.join(current, part);

      try {
        if ((await box.files.stat(current)).type === "symlink")
          invalid("Symlink path rejected. It may escape tool root. Use a regular path");
      } catch (error) {
        if (!(error instanceof SandboxError && error.code === "file_not_found")) throw error;
      }
    }

    return resolved;
  }

  async function commandOf(command: string) {
    const decision = await options.beforeRun?.(command);

    if (decision === false)
      invalid(
        "Command denied by beforeRun. Application policy refused execution. Choose an allowed command",
      );

    return isString(decision) ? decision : command;
  }

  const clean = (text: string) => redactToolText(box, text);
  // Foreground output has a bounded replay window; background logs remain SDK-owned.
  const runLogs = new Map<string, { buffer: Buffer; base: number; total: number }>();

  function remember(name: string, chunk: string) {
    const previous = runLogs.get(name) ?? { buffer: Buffer.alloc(0), base: 0, total: 0 };
    const data = Buffer.from(clean(chunk));
    const buffer = Buffer.concat([previous.buffer, data]);
    const total = previous.total + data.length;
    const retained = buffer.subarray(-1_048_576);
    runLogs.set(name, { buffer: retained, base: total - retained.length, total });

    while (runLogs.size > 8) {
      const oldest = runLogs.keys().next().value;

      if (oldest) runLogs.delete(oldest);
    }
  }

  interface LogView {
    after: string | undefined;
    more: boolean;
    base: number;
    buffer: Buffer;
    pending: Buffer[];
    end: number;
    filter: ReturnType<typeof toolOutputFilter>;
  }

  const logViews = new Map<string, LogView>();
  const logTurns = new Map<string, Promise<unknown>>();

  function logView(name: string, cursor: number) {
    const known = logViews.get(name);
    logViews.delete(name);

    if (known && cursor >= known.base) {
      logViews.set(name, known);

      return known;
    }

    const view: LogView = {
      after: undefined,
      more: true,
      base: 0,
      buffer: Buffer.alloc(0),
      pending: [],
      end: 0,
      filter: toolOutputFilter(box, (chunk) => {
        const data = Buffer.from(chunk.text);
        view.pending.push(data);
        view.end += data.length;
      }),
    };

    logViews.set(name, view);

    while (logViews.size > 8) {
      const oldest = logViews.keys().next().value;

      if (oldest) logViews.delete(oldest);
    }

    return view;
  }

  async function readBackgroundLogs(name: string, cursor: number, pageBytes: number) {
    const view = logView(name, cursor);
    const proc = box.process(name);

    while (view.end < cursor + pageBytes) {
      const raw = await proc.logs({ after: view.after, maxBytes: 1_048_576 });
      view.filter.push({ stream: "stdout", text: raw.text });
      view.more = raw.truncated && raw.nextCursor !== view.after;
      view.after = raw.nextCursor;

      if (!view.more) break;
    }

    if (!view.more && (proc.status === "exited" || proc.status === "failed")) view.filter.flush();

    if (view.pending.length) {
      view.buffer = Buffer.concat([view.buffer, ...view.pending]);
      view.pending = [];
    }

    if (cursor > view.end)
      invalid(
        "Log cursor is invalid or expired after rotation. The retained log view changed. Use cursor=0 to replay",
      );
    const buffer = view.buffer;
    const continuation = (at: number) => ((buffer[at - view.base] ?? 0) & 0xc0) === 0x80;

    let start = cursor,
      end = Math.min(view.end, cursor + pageBytes);

    while (start < view.end && continuation(start)) start++;

    while (end > start && end < view.end && continuation(end)) end--;
    const text = buffer.subarray(start - view.base, end - view.base).toString();
    const keep = Math.max(view.base, start - 1_048_576);

    if (keep > view.base) {
      view.buffer = Buffer.from(buffer.subarray(keep - view.base));
      view.base = keep;
    }

    return { text, end, more: end < view.end || view.more };
  }

  async function backgroundLogs(name: string, cursor: number, pageBytes: number) {
    const turn = (logTurns.get(name) ?? Promise.resolve())
      .catch(() => {})
      .then(() => readBackgroundLogs(name, cursor, pageBytes));

    logTurns.set(name, turn);

    try {
      return await turn;
    } finally {
      if (logTurns.get(name) === turn) logTurns.delete(name);
    }
  }

  async function snapshot() {
    const result = new Map<string, string>();
    const path = await safePath();

    if (!(await box.files.exists(path))) return result;

    for (const file of await box.files.list(path, { recursive: true }))
      if (file.type === "file")
        result.set(
          file.path,
          hash(await box.files.read(await safePath(file.path), { as: "bytes" })),
        );

    return result;
  }

  const baseline = selected.has("changes")
    ? snapshot().then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    : undefined;

  function define(tool: ToolName): ToolRuntimeEntry {
    const limits: ToolLimits = options.limits?.[tool] ?? {};
    const maxOutputBytes = limits.maxOutputBytes ?? 16_384;
    const timeoutMs = limits.timeoutMs ?? 30_000;

    if (
      !Number.isSafeInteger(maxOutputBytes) ||
      maxOutputBytes < 256 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1
    )
      invalid("Tool limits must have maxOutputBytes >= 256 and timeoutMs > 0");

    for (const value of [limits.maxReadBytes, limits.maxMatches])
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
        invalid("maxReadBytes and maxMatches must be positive integers");

    return {
      name: tool,
      description: toolDescriptions[tool],
      jsonSchema: toolJsonSchemas[tool],
      annotations: toolAnnotations[tool],
      async executeWithVerdict(
        input: JsonValue,
        emit?: (event: ToolEvent) => void,
        signal?: AbortSignal,
      ): Promise<ToolOutcome> {
        const started = Date.now();
        let eventFailed = false;

        function notify(event: ToolEvent) {
          try {
            void Promise.resolve(options.onEvent?.(event)).catch(() => {
              eventFailed = true;
            });
          } catch {
            eventFailed = true;
          }

          try {
            void Promise.resolve(emit?.(event)).catch(() => {
              eventFailed = true;
            });
          } catch {
            eventFailed = true;
          }
        }

        function result(
          ok: boolean,
          body: string,
          detail = "",
          cwd?: string,
          metadata = "",
        ): ToolOutcome {
          const rawHeader = clean(
            `${ok ? "OK" : "FAILED"}${detail ? ` ${detail}` : ""} ${((Date.now() - started) / 1000).toFixed(1)}s${cwd ? ` cwd=${cwd}` : ""}`,
          );

          const headerCap = new BufferCap(Math.floor(maxOutputBytes / 4));
          headerCap.add(rawHeader);
          const header = headerCap.text();

          const cap = new BufferCap(
            Math.max(
              1,
              maxOutputBytes - Buffer.byteLength(header) - Buffer.byteLength(metadata) - 100,
            ),
          );

          cap.add(
            clean(
              body +
                (eventFailed
                  ? "\nUI streaming callback failed. Execution was allowed to finish. Fix onEvent before reconnecting the UI."
                  : ""),
            ),
          );

          return { ok, text: clean(`${header}\noutput:\n${metadata}${cap.text()}`) };
        }

        try {
          const parsed = parseToolInput(tool, input);

          if (baseline) {
            const initial = await baseline;

            if ("error" in initial && parsed.tool === "changes") throw initial.error;
          }

          if (signal?.aborted)
            invalid(
              "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
            );

          switch (parsed.tool) {
            case "run": {
              const p = parsed.input;
              const cwd = await safePath(p.cwd);

              const handle = box.run(await commandOf(p.command), {
                cwd,
                timeoutMs: Math.min(p.timeoutMs ?? timeoutMs, timeoutMs),
                maxOutputBytes,
                signal,
              });

              const cap = new BufferCap(Math.max(1, maxOutputBytes - 512));
              const logName = `run_${crypto.randomUUID().replaceAll("-", "")}`;
              remember(logName, "");

              const filter = toolOutputFilter(box, (chunk) => {
                cap.add(chunk.text);
                remember(logName, chunk.text);

                const event: ToolEvent = {
                  tool,
                  kind: "output",
                  stream: chunk.stream,
                  text: clean(chunk.text),
                };

                notify(event);
              });

              try {
                for await (const chunk of handle) filter.push(chunk);
              } finally {
                filter.flush();
              }

              const run = await handle;

              const output = cap
                .text()
                .replace(/\[(\d+) bytes cut\]/, "[$1 bytes cut, use process_logs]");

              return result(
                run.ok,
                `${output}${run.timedOut ? (signal?.aborted ? "\nAborted. The calling agent cancelled execution and the command was terminated. Retry only if still needed." : "\nTimed out. Command exceeded its limit and was terminated. Increase the configured timeout or use start_process for servers.") : ""}${!run.ok && !run.timedOut ? `\nCommand exited with status ${run.exitCode}. Inspect the output and correct the command before retrying.` : ""}`,
                `exit=${run.exitCode}`,
                cwd,
                cap.truncated ? `name=${logName} cursor=0 use=process_logs\n` : "",
              );
            }

            case "read_file": {
              const p = parsed.input;
              const path = await safePath(p.path);
              const max = limits.maxReadBytes ?? 1_048_576;
              const size = (await box.files.stat(path)).size;

              if (size > max)
                return result(
                  false,
                  `File is ${size} bytes, above maxReadBytes=${max}. Raise read_file's maxReadBytes or use run to extract a smaller file.`,
                );
              const bytes = await readAtMost(box.files, path, max);

              if (bytes.length > max)
                return result(
                  false,
                  `File grew above maxReadBytes=${max} while being read. Raise read_file's maxReadBytes or use run to extract a smaller file.`,
                );
              const sha = hash(bytes);
              let content: string;

              try {
                content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

                if (content.includes("\0")) throw new Error("binary");
              } catch {
                return result(
                  true,
                  `binary file; size=${bytes.length} bytes; sha=${sha}. Use download outside the agent tools to retrieve bytes.`,
                );
              }

              const lines = clean(content).split("\n"),
                offset = p.offset ?? 0;

              const chosen: string[] = [];
              let count = 0;

              for (const [index, line] of lines
                .slice(offset, offset + (p.limit ?? 200))
                .entries()) {
                const numbered = `${offset + index + 1}: ${line}`;

                if (chosen.length && count + Buffer.byteLength(numbered) > maxOutputBytes - 600)
                  break;
                chosen.push(numbered);
                count += Buffer.byteLength(numbered) + 1;
              }

              const next = offset + chosen.length;
              let replay = "";

              if (count > maxOutputBytes - 600) {
                const name = `read_${crypto.randomUUID().replaceAll("-", "")}`;
                remember(name, chosen.join("\n"));
                replay = `name=${name} cursor=0 use=process_logs\n`;
              }

              return result(
                true,
                `${chosen.join("\n")}\n${next < lines.length ? "[more lines; use read_file with nextOffset as offset]" : ""}`,
                "",
                undefined,
                `sha=${sha} lines=${lines.length} nextOffset=${next < lines.length ? next : "end"}\n${replay}`,
              );
            }

            case "write_file": {
              const p = parsed.input;
              const target = await safePath(p.path);

              if (signal?.aborted)
                invalid(
                  "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
                );
              await box.files.write(target, p.content);

              return result(true, "File written.");
            }

            case "edit_file": {
              const p = parsed.input;
              const target = await safePath(p.path);

              if (signal?.aborted)
                invalid(
                  "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
                );
              await box.files.edit(target, { find: p.find, replace: p.replace });

              return result(true, "One exact match replaced.");
            }

            case "start_process": {
              const p = parsed.input;
              const cmd = await commandOf(p.command);
              const cwd = await safePath(p.cwd);

              if (signal?.aborted)
                invalid(
                  "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
                );

              const startPromise = box.start(cmd, {
                name: p.name,
                cwd,
                ready: p.port ? { port: p.port } : undefined,
                readyTimeoutMs: timeoutMs,
              });

              let onAbort: (() => void) | undefined;

              const abortedPromise = signal
                ? new Promise<"aborted">((resolve) => {
                    onAbort = () => resolve("aborted");
                    signal.addEventListener("abort", onAbort, { once: true });
                  })
                : undefined;

              try {
                const outcome = abortedPromise
                  ? await Promise.race([startPromise, abortedPromise])
                  : await startPromise;

                if (outcome === "aborted" || signal?.aborted) {
                  // Stop the process if THIS call's box.start() either returned its handle OR timed out
                  // waiting for readiness after launching it; never stop on invalid_argument (incumbent/loser).
                  void startPromise.then(
                    (ownedProc) => ownedProc.stop().catch(() => {}),
                    (startErr) => {
                      if (startErr instanceof SandboxError && startErr.code === "timeout") {
                        void box
                          .process(p.name)
                          .stop()
                          .catch(() => {});
                      }
                    },
                  );
                  invalid(
                    "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
                  );
                }

                const proc = outcome;

                return result(
                  proc.status !== "failed",
                  `name=${p.name} ready=${proc.ready} status=${proc.status} url=${proc.url ?? "none"}\ncursor=0\nUse process_logs to inspect output.${!proc.ready ? "\nNot ready. The process may still be running. Use stop_process to stop it." : ""}`,
                );
              } catch (error) {
                if (
                  signal?.aborted &&
                  !(error instanceof SandboxError && error.code === "invalid_argument")
                )
                  invalid(
                    "Tool cancelled. The calling agent aborted execution. Retry only if still needed",
                  );

                if (!(error instanceof SandboxError && error.code === "timeout")) throw error;

                return result(
                  false,
                  `name=${p.name} ready=false cursor=0\n${error.message}\nUse process_logs to inspect startup or stop_process to terminate it.`,
                );
              } finally {
                if (signal && onAbort) signal.removeEventListener("abort", onAbort);
              }
            }

            case "process_logs": {
              const p = parsed.input;
              const replay = runLogs.get(p.name);

              if (replay) {
                const cursor = p.cursor === undefined ? replay.base : Number(p.cursor);

                if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > replay.total)
                  invalid(
                    "Invalid foreground log cursor. It is outside the retained output. Use cursor=0 to replay",
                  );
                let start = Math.max(cursor, replay.base);

                const continuation = (offset: number) => {
                  const byte = replay.buffer[offset - replay.base];

                  return byte !== undefined && (byte & 0xc0) === 0x80;
                };

                while (start < replay.total && continuation(start)) start++;
                let end = Math.min(replay.total, start + Math.max(64, maxOutputBytes - 512));

                while (end > start && end < replay.total && continuation(end)) end--;

                const text = replay.buffer
                  .subarray(start - replay.base, end - replay.base)
                  .toString();

                const event: ToolEvent = {
                  tool,
                  kind: "output",
                  stream: "stdout",
                  text: clean(text),
                };

                notify(event);

                return result(
                  true,
                  `cursor=${end} more=${end < replay.total}\n${cursor < replay.base ? `[${replay.base - cursor} bytes expired from replay window]\n` : ""}${text}${end < replay.total ? "\n[more output; use process_logs with cursor]" : ""}`,
                );
              }

              const cursor = p.cursor === undefined ? 0 : Number(p.cursor);

              if (!Number.isSafeInteger(cursor) || cursor < 0)
                invalid(
                  "Log cursor is invalid or expired after rotation. The retained log view changed. Use cursor=0 to replay",
                );
              const page = await backgroundLogs(p.name, cursor, Math.max(32, maxOutputBytes - 512));
              notify({ tool, kind: "output", stream: "stdout", text: page.text });

              return result(
                true,
                `${page.text}${page.more ? "\n[more output; use process_logs with cursor]" : ""}`,
                "",
                undefined,
                `cursor=${page.end} more=${page.more}\n`,
              );
            }

            case "stop_process":
              await box.process(parsed.input.name).stop();

              return result(true, "Process stopped.");
            case "search": {
              const p = parsed.input;

              return result(
                true,
                JSON.stringify(
                  await box.files.search(p.query, {
                    path: await safePath(p.path),
                    glob: p.glob,
                    maxMatches: limits.maxMatches ?? 100,
                  }),
                ),
              );
            }

            case "list_files": {
              const p = parsed.input;

              return result(
                true,
                JSON.stringify(
                  await box.files.list(await safePath(p.path), { recursive: true, glob: p.glob }),
                ),
              );
            }

            case "changes": {
              const initial = await baseline;

              if (!initial || !("value" in initial)) invalid("Changes baseline unavailable");
              const now = await snapshot();

              return result(
                true,
                JSON.stringify({
                  added: [...now.keys()].filter((path) => !initial.value.has(path)),
                  modified: [...now.keys()].filter(
                    (path) => initial.value.has(path) && initial.value.get(path) !== now.get(path),
                  ),
                  removed: [...initial.value.keys()].filter((path) => !now.has(path)),
                }),
              );
            }

            case "preview": {
              const p = parsed.input;

              if (p.path && (!p.path.startsWith("/") || p.path.startsWith("//")))
                invalid(
                  "Preview path must be an absolute URL path. External URLs are not allowed. Use /path",
                );
              const preview = await box.preview(p.port, { path: p.path });

              return result(true, `url=${preview.url}`);
            }

            default: {
              const exhaustive: never = parsed;

              return exhaustive;
            }
          }
        } catch (error) {
          if (error instanceof SandboxError)
            return result(
              false,
              `${error.message}\ncode=${error.code} retryable=${error.retryable}\nNext: ${error.hint}`,
            );

          if (error instanceof ToolInputValidationError)
            return result(
              false,
              "Invalid tool input. Parameters do not match the tool schema. Check the required fields and types, then retry.",
            );

          return result(
            false,
            "Tool failed. An unexpected execution or callback error occurred. Check server-side diagnostics and retry.",
          );
        }
      },
    };
  }

  return [...selected].map((tool) => define(tool));
}
