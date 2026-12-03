import { invalid } from "./errors.js";
import type { JsonObject, JsonValue } from "./shared/json.js";
import { isJsonObject } from "./shared/json.js";
import { isBoolean, isNumber, isObject, isString } from "./shared/narrow.js";
import {
  createToolRuntime,
  type SandboxToolsOptions,
  type ToolAnnotations,
  type ToolEvent,
  type ToolLimits,
  type ToolName,
  type ToolResult,
  type ToolRuntimeEntry,
} from "./tool-core.js";
import type { Sandbox } from "./types.js";
import { version as sdkVersion } from "./version.js";

export type { SandboxToolsOptions, ToolAnnotations, ToolEvent, ToolLimits, ToolName, ToolResult };

/** Supported MCP protocol revisions, newest first. Batching is rejected on `2025-06-18`. */
export const supportedProtocolVersions = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export type McpProtocolVersion = (typeof supportedProtocolVersions)[number];

export const jsonRpcErrorCodes = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  serverBusy: -32000,
} as const;

export type JsonRpcId = string | number;

export interface SandboxMcpOptions extends SandboxToolsOptions {
  /** Reported as `serverInfo.name`. Default `"sandbox-sdk"`. */
  readonly name?: string;
  /** Reported as `serverInfo.version`. Default: package version. */
  readonly version?: string;
  /** Guidance sent to MCP clients during `initialize`. */
  readonly instructions?: string;
}

export interface McpRequestContext {
  readonly signal?: AbortSignal;
}

export type McpResponse = JsonObject | JsonObject[];

export interface SandboxMcpServer {
  /**
   * Handle one parsed JSON-RPC 2.0 message (or batch on protocol versions prior to `2025-06-18`).
   * Returns `undefined` for notifications and client responses.
   */
  handle(message: JsonValue, context?: McpRequestContext): Promise<McpResponse | undefined>;
}

export interface McpStdioOptions {
  /** Input stream, e.g. `process.stdin`. Defaults to `process.stdin`. */
  readonly input?: AsyncIterable<Uint8Array | string>;
  /** Writes one newline-terminated JSON-RPC message. Defaults to `process.stdout.write`. */
  readonly write?: (line: string) => void;
  /** Largest accepted JSON-RPC line in bytes. Default: 1 MiB. */
  readonly maxMessageBytes?: number;
  /** Maximum concurrent requests in flight. Default: 16. */
  readonly maxInFlight?: number;
  /** Maximum queued requests before answering with `-32000` Server busy. Default: 256. */
  readonly maxQueued?: number;
}

const defaultInstructions =
  "Sandbox SDK tools run inside an isolated sandbox. Secrets registered with the sandbox are redacted from output and errors. Tool root scopes file paths and cwd, while shell commands retain the sandbox's own privileges; rely on sandbox isolation and network policy as the security boundary.";

function isSupportedProtocolVersion(value: string): value is McpProtocolVersion {
  return supportedProtocolVersions.some((version) => version === value);
}

function isRequestId(value: JsonValue | undefined): value is JsonRpcId {
  return isString(value) || (isNumber(value) && Number.isSafeInteger(value));
}

function jsonRpcError(id: JsonRpcId | null, code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    isString(value) ||
    isBoolean(value) ||
    (isNumber(value) && Number.isFinite(value))
  )
    return true;

  if (Array.isArray(value)) return value.every(isJsonValue);

  if (isObject(value)) return Object.values(value).every(isJsonValue);

  return false;
}

function parseJsonLine(line: string): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(line);

    return isJsonValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function positiveIntOption(value: number | undefined, fallback: number, min: number, name: string) {
  const chosen = value ?? fallback;

  if (!Number.isSafeInteger(chosen) || chosen < min)
    invalid(`${name} must be an integer >= ${min}`);

  return chosen;
}

function serializeAnnotations(annotations: ToolAnnotations): JsonObject {
  const out: JsonObject = {};

  if (annotations.readOnlyHint !== undefined) out.readOnlyHint = annotations.readOnlyHint;

  if (annotations.destructiveHint !== undefined) out.destructiveHint = annotations.destructiveHint;

  if (annotations.idempotentHint !== undefined) out.idempotentHint = annotations.idempotentHint;

  if (annotations.openWorldHint !== undefined) out.openWorldHint = annotations.openWorldHint;

  return out;
}

/**
 * Create a zero-dependency Model Context Protocol server over a sandbox handle.
 * Reuses the SDK's fail-closed redaction, symlink-safe root confinement, `beforeRun`,
 * and per-tool limits. Sets MCP `isError` from the typed tool verdict rather than
 * inspecting formatted text.
 */
export function createSandboxMcpServer(
  box: Sandbox,
  options: SandboxMcpOptions = {},
): SandboxMcpServer {
  const entries = createToolRuntime(box, options);
  const byName = new Map<string, ToolRuntimeEntry>(entries.map((entry) => [entry.name, entry]));

  const listedTools: JsonObject[] = entries.map((entry) => ({
    name: entry.name,
    description: entry.description,
    inputSchema: entry.jsonSchema,
    annotations: serializeAnnotations(entry.annotations),
  }));

  let negotiatedVersion: McpProtocolVersion = supportedProtocolVersions[0];

  async function dispatch(
    method: string,
    params: JsonObject,
    context: McpRequestContext,
  ): Promise<
    { readonly result: JsonObject } | { readonly code: number; readonly message: string }
  > {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;

        negotiatedVersion =
          isString(requested) && isSupportedProtocolVersion(requested)
            ? requested
            : supportedProtocolVersions[0];

        return {
          result: {
            protocolVersion: negotiatedVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: options.name ?? "sandbox-sdk",
              version: options.version ?? sdkVersion,
            },
            instructions: options.instructions ?? defaultInstructions,
          },
        };
      }

      case "ping":
        return { result: {} };

      case "tools/list":
        return { result: { tools: listedTools } };

      case "tools/call": {
        const toolName = params.name;
        const rawArgs = params.arguments;

        if (!isString(toolName))
          return { code: jsonRpcErrorCodes.invalidParams, message: "Tool name must be a string" };

        const entry = byName.get(toolName);

        if (!entry)
          return { code: jsonRpcErrorCodes.invalidParams, message: `Unknown tool "${toolName}"` };

        if (rawArgs !== undefined && !isJsonObject(rawArgs))
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message: "Tool arguments must be an object",
          };

        const outcome = await entry.executeWithVerdict(rawArgs ?? {}, undefined, context.signal);

        return {
          result: {
            content: [{ type: "text", text: outcome.text }],
            isError: !outcome.ok,
          },
        };
      }

      default:
        return { code: jsonRpcErrorCodes.methodNotFound, message: `Method not found: ${method}` };
    }
  }

  async function handleSingle(
    message: JsonValue,
    context: McpRequestContext,
  ): Promise<JsonObject | undefined> {
    if (!isJsonObject(message) || message.jsonrpc !== "2.0")
      return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Invalid Request");

    const id = message.id;
    const method = message.method;

    // Client response to a server request (we emit none).
    if (method === undefined && id !== undefined) return undefined;

    if (!isString(method))
      return jsonRpcError(
        isRequestId(id) ? id : null,
        jsonRpcErrorCodes.invalidRequest,
        "Invalid Request",
      );

    // Notifications carry no id and receive no response.
    if (id === undefined) return undefined;

    if (!isRequestId(id))
      return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Invalid Request");

    const rawParams = message.params;

    if (rawParams !== undefined && !isJsonObject(rawParams))
      return jsonRpcError(id, jsonRpcErrorCodes.invalidParams, "params must be an object");

    try {
      const outcome = await dispatch(method, rawParams ?? {}, context);

      if ("result" in outcome) return { jsonrpc: "2.0", id, result: outcome.result };

      return jsonRpcError(id, outcome.code, outcome.message);
    } catch {
      return jsonRpcError(id, jsonRpcErrorCodes.internalError, "Internal error");
    }
  }

  return {
    async handle(message, context = {}) {
      if (Array.isArray(message)) {
        // MCP 2025-06-18 removed JSON-RPC batching.
        if (negotiatedVersion === "2025-06-18")
          return jsonRpcError(
            null,
            jsonRpcErrorCodes.invalidRequest,
            "JSON-RPC batching is not supported in MCP protocol version 2025-06-18",
          );

        if (message.length === 0)
          return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Empty JSON-RPC batch");

        const responses = (
          await Promise.all(message.map((entry) => handleSingle(entry, context)))
        ).filter((entry): entry is JsonObject => entry !== undefined);

        return responses.length > 0 ? responses : undefined;
      }

      return handleSingle(message, context);
    },
  };
}

interface TrackedRequest {
  readonly message: JsonValue;
  readonly controller: AbortController;
  readonly key: string | undefined;
}

interface QueuedWork {
  readonly item: TrackedRequest;
  readonly settle: (response: McpResponse | undefined) => void;
}

/**
 * Serve a {@link SandboxMcpServer} over newline-delimited JSON-RPC on stdio.
 * Enforces `maxMessageBytes` before buffering unbounded frames, handles
 * `notifications/cancelled` even when the queue is full, and bounds concurrency.
 */
export async function serveMcpStdio(
  server: SandboxMcpServer,
  options: McpStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  const maxBytes = positiveIntOption(options.maxMessageBytes, 1024 * 1024, 1, "maxMessageBytes");
  const maxInFlight = positiveIntOption(options.maxInFlight, 16, 1, "maxInFlight");
  const maxQueued = positiveIntOption(options.maxQueued, 256, 0, "maxQueued");

  const decoder = new TextDecoder();
  const controllers = new Map<string, AbortController>();
  const queue: QueuedWork[] = [];
  const inFlight = new Set<Promise<void>>();

  let buffered = "";
  let bufferedBytes = 0;
  let discarding = false;

  const send = (message: JsonValue) => write(`${JSON.stringify(message)}\n`);

  function isCancellation(message: JsonValue): boolean {
    return isJsonObject(message) && message.method === "notifications/cancelled";
  }

  function applyCancellation(message: JsonValue): void {
    const params = isJsonObject(message) ? message.params : undefined;

    if (!isJsonObject(params)) return;
    const requestId = params.requestId;

    if (isRequestId(requestId)) controllers.get(JSON.stringify(requestId))?.abort();
  }

  function track(message: JsonValue): TrackedRequest {
    const id = isJsonObject(message) ? message.id : undefined;
    const key = isRequestId(id) ? JSON.stringify(id) : undefined;
    const controller = new AbortController();

    if (key !== undefined) controllers.set(key, controller);

    return { message, controller, key };
  }

  async function execute(item: TrackedRequest): Promise<McpResponse | undefined> {
    try {
      if (item.controller.signal.aborted) return undefined;

      const response = await server.handle(item.message, { signal: item.controller.signal });

      return item.controller.signal.aborted ? undefined : response;
    } finally {
      if (item.key !== undefined && controllers.get(item.key) === item.controller)
        controllers.delete(item.key);
    }
  }

  function pump(): void {
    while (inFlight.size < maxInFlight) {
      const work = queue.shift();

      if (!work) return;

      const task = execute(work.item)
        .then(
          (response) => work.settle(response),
          () => work.settle(undefined),
        )
        .finally(() => {
          inFlight.delete(task);
          pump();
        });

      inFlight.add(task);
    }
  }

  function dispatchLine(line: string): void {
    const trimmed = line.replace(/\r$/, "");

    if (!trimmed.trim()) return;
    const parsed = parseJsonLine(trimmed);

    if (parsed === undefined) {
      send(jsonRpcError(null, jsonRpcErrorCodes.parseError, "Parse error"));

      return;
    }

    // Cancellation must ALWAYS be processed immediately, even when the execution queue is full.
    if (isCancellation(parsed)) {
      applyCancellation(parsed);

      return;
    }

    if (Array.isArray(parsed)) {
      // Handle single-item or batch cancellations inline before queuing.
      const nonCancel = parsed.filter((entry) => {
        if (isCancellation(entry)) {
          applyCancellation(entry);

          return false;
        }

        return true;
      });

      if (nonCancel.length === 0) return;
    }

    if (inFlight.size >= maxInFlight && queue.length >= maxQueued) {
      const id = isJsonObject(parsed) && isRequestId(parsed.id) ? parsed.id : null;
      send(jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy"));

      return;
    }

    const item = track(parsed);

    queue.push({
      item,
      settle(response) {
        if (response !== undefined) send(response);
      },
    });

    pump();
  }

  function consumeSegment(text: string): void {
    let cursor = 0;

    while (cursor < text.length) {
      const newline = text.indexOf("\n", cursor);

      if (discarding) {
        if (newline === -1) return;
        discarding = false;
        buffered = "";
        bufferedBytes = 0;
        cursor = newline + 1;
        continue;
      }

      if (newline === -1) {
        const tail = text.slice(cursor);
        const tailBytes = Buffer.byteLength(tail);

        if (bufferedBytes + tailBytes > maxBytes) {
          discarding = true;
          buffered = "";
          bufferedBytes = 0;
          send(
            jsonRpcError(
              null,
              jsonRpcErrorCodes.invalidRequest,
              `Message exceeds maxMessageBytes (${maxBytes})`,
            ),
          );

          return;
        }

        buffered += tail;
        bufferedBytes += tailBytes;

        return;
      }

      const part = text.slice(cursor, newline);
      const partBytes = Buffer.byteLength(part);

      if (bufferedBytes + partBytes > maxBytes) {
        buffered = "";
        bufferedBytes = 0;
        send(
          jsonRpcError(
            null,
            jsonRpcErrorCodes.invalidRequest,
            `Message exceeds maxMessageBytes (${maxBytes})`,
          ),
        );
      } else {
        const line = buffered + part;
        buffered = "";
        bufferedBytes = 0;
        dispatchLine(line);
      }

      cursor = newline + 1;
    }
  }

  for await (const chunk of input) {
    const text = isString(chunk) ? chunk : decoder.decode(chunk, { stream: true });
    consumeSegment(text);
  }

  const finalTail = decoder.decode();

  if (finalTail) consumeSegment(finalTail);

  if (!discarding && buffered) dispatchLine(buffered);

  while (inFlight.size > 0 || queue.length > 0) {
    await Promise.all(inFlight);
  }
}
