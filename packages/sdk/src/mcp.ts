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

/** Supported MCP protocol revisions, newest first. Only `2025-03-26` supports JSON-RPC batching. */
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
  /** Maximum concurrent requests in flight on `server.handle` (counted per request, including batch members). Default: 16. */
  readonly maxInFlight?: number;
  /** Maximum queued requests on `server.handle` before answering with `-32000` Server busy. Default: 256. */
  readonly maxQueued?: number;
}

export interface McpRequestContext {
  readonly signal?: AbortSignal;
}

export type McpResponse = JsonObject | JsonObject[];

export interface SandboxMcpServer {
  /**
   * Handle one parsed JSON-RPC 2.0 message (or a `2025-03-26` batch).
   * Returns `undefined` for notifications and client responses.
   */
  handle(message: JsonValue, context?: McpRequestContext): Promise<McpResponse | undefined>;
}

export interface McpStdioOptions {
  /** Input stream, e.g. `process.stdin`. Defaults to `process.stdin`. */
  readonly input?: AsyncIterable<Uint8Array | string>;
  /**
   * Writes one newline-terminated JSON-RPC message. A returned Promise applies backpressure;
   * returning `false` or rejecting stops the server. Defaults to a drain-aware `process.stdout` writer.
   */
  readonly write?: (line: string) => boolean | void | Promise<boolean | void>;
  /** Largest accepted JSON-RPC line in UTF-8 bytes. Default: 1 MiB. */
  readonly maxMessageBytes?: number;
  /** Maximum concurrent requests in flight (counted per request, including batch members). Default: 16. */
  readonly maxInFlight?: number;
  /** Maximum queued requests before answering with `-32000` Server busy. Default: 256. */
  readonly maxQueued?: number;
  /** Stops reading stdio, cancels in-flight requests, and returns promptly. */
  readonly signal?: AbortSignal;
}

const defaultInstructions =
  "Sandbox SDK tools run inside an isolated sandbox. Secrets registered with the sandbox are redacted from output and errors. Tool root scopes file paths and cwd, while shell commands retain the sandbox's own privileges; rely on sandbox isolation and network policy as the security boundary.";

function isSupportedProtocolVersion(value: string): value is McpProtocolVersion {
  return supportedProtocolVersions.some((version) => version === value);
}

function isRequestId(value: JsonValue | undefined): value is JsonRpcId {
  return isString(value) || (isNumber(value) && Number.isSafeInteger(value));
}

/** A reply from the client to a server request: valid id and exactly one of result or error. */
function isClientResponse(message: JsonObject): boolean {
  const { id, error } = message;

  if (message.method !== undefined || (id !== null && !isRequestId(id))) return false;

  if (Object.hasOwn(message, "result")) return !Object.hasOwn(message, "error");

  return (
    isJsonObject(error) &&
    isNumber(error.code) &&
    Number.isSafeInteger(error.code) &&
    isString(error.message)
  );
}

/** Requests are the messages that get a reply: everything but notifications and client responses. */
function expectsReply(message: JsonValue): boolean {
  if (!isJsonObject(message)) return true;

  if (message.id === undefined && isString(message.method)) return false;

  return !(message.jsonrpc === "2.0" && isClientResponse(message));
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

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Parses one frame. Malformed UTF-8 or JSON is a parse error, never a request. */
function parseJsonLine(bytes: Uint8Array): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(utf8.decode(bytes));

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

/** FIFO concurrency gate: a slot now, a place in the queue, or "busy" once the queue is full. */
function createLimiter(maxInFlight: number, maxQueued: number) {
  let active = 0;
  const waiting: (() => void)[] = [];

  return {
    acquire(signal?: AbortSignal): Promise<"ok" | "busy" | "aborted"> | "ok" | "busy" | "aborted" {
      if (signal?.aborted) return "aborted";

      if (active < maxInFlight) {
        active++;

        return "ok";
      }

      if (waiting.length >= maxQueued) return "busy";

      return new Promise((resolve) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve("ok");
        };

        const onAbort = () => {
          const index = waiting.indexOf(wake);

          if (index >= 0) waiting.splice(index, 1);
          resolve("aborted");
        };

        waiting.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    release() {
      const next = waiting.shift();

      if (next) next();
      else active--;
    },
  };
}

type Limiter = ReturnType<typeof createLimiter>;

interface StdioBatchContext {
  readonly signalFor: (id: JsonRpcId) => AbortSignal | undefined;
  readonly gate: Limiter;
  readonly stopSignal: AbortSignal;
}

/** Per-member cancellation and stdio concurrency gate for batches, set privately by {@link serveMcpStdio}. */
const stdioBatchContext = new WeakMap<McpRequestContext, StdioBatchContext>();

/** Servers created by {@link createSandboxMcpServer}, which enforce stdio batch gates per member. */
const sdkServers = new WeakSet<SandboxMcpServer>();

const notInitialized = {
  code: jsonRpcErrorCodes.invalidRequest,
  message: "Server not initialized; send initialize first",
};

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

  const limiter = createLimiter(
    positiveIntOption(options.maxInFlight, 16, 1, "maxInFlight"),
    positiveIntOption(options.maxQueued, 256, 0, "maxQueued"),
  );

  const listedTools: JsonObject[] = entries.map((entry) => ({
    name: entry.name,
    description: entry.description,
    inputSchema: entry.jsonSchema,
    annotations: serializeAnnotations(entry.annotations),
  }));

  let initialized = false;
  let negotiatedVersion: McpProtocolVersion = supportedProtocolVersions[0];

  async function dispatch(
    method: string,
    params: JsonObject,
    signal: AbortSignal | undefined,
  ): Promise<
    { readonly result: JsonObject } | { readonly code: number; readonly message: string }
  > {
    switch (method) {
      case "initialize": {
        if (initialized)
          return {
            code: jsonRpcErrorCodes.invalidRequest,
            message: "Server is already initialized",
          };

        const { protocolVersion, capabilities, clientInfo } = params;

        if (
          !isString(protocolVersion) ||
          !protocolVersion ||
          !isJsonObject(capabilities) ||
          !isJsonObject(clientInfo) ||
          !isString(clientInfo.name) ||
          !clientInfo.name ||
          !isString(clientInfo.version)
        )
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message:
              "initialize requires protocolVersion, capabilities, and clientInfo with name and version",
          };

        negotiatedVersion = isSupportedProtocolVersion(protocolVersion)
          ? protocolVersion
          : supportedProtocolVersions[0];
        initialized = true;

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
        return initialized ? { result: { tools: listedTools } } : notInitialized;

      case "tools/call": {
        if (!initialized) return notInitialized;

        const toolName = params.name;
        const rawArgs = params.arguments;

        if (!isString(toolName))
          return { code: jsonRpcErrorCodes.invalidParams, message: "Tool name must be a string" };

        const entry = byName.get(toolName);

        // Fixed text: an untrusted tool name is never echoed back unredacted.
        if (!entry) return { code: jsonRpcErrorCodes.invalidParams, message: "Unknown tool" };

        if (rawArgs !== undefined && !isJsonObject(rawArgs))
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message: "Tool arguments must be an object",
          };

        const outcome = await entry.executeWithVerdict(rawArgs ?? {}, undefined, signal);

        return {
          result: {
            content: [{ type: "text", text: outcome.text }],
            isError: !outcome.ok,
          },
        };
      }

      default:
        // Fixed text: method names may carry secrets.
        return { code: jsonRpcErrorCodes.methodNotFound, message: "Method not found" };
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

    // A client response to a server request (we send none) needs no reply when well formed.
    if (method === undefined && id !== undefined)
      return isClientResponse(message)
        ? undefined
        : jsonRpcError(
            isRequestId(id) ? id : null,
            jsonRpcErrorCodes.invalidRequest,
            "Invalid Request",
          );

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

    const stdio = stdioBatchContext.get(context);
    const signal = stdio?.signalFor(id) ?? context.signal;
    const stdioSlot = stdio ? await stdio.gate.acquire(signal ?? stdio.stopSignal) : "ok";

    if (stdioSlot === "busy") return jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy");

    if (stdioSlot === "aborted") return undefined;

    try {
      const slot = await limiter.acquire(signal);

      if (slot === "busy") return jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy");

      if (slot === "aborted") return undefined;

      try {
        const outcome = await dispatch(method, rawParams ?? {}, signal);

        if ("result" in outcome) return { jsonrpc: "2.0", id, result: outcome.result };

        return jsonRpcError(id, outcome.code, outcome.message);
      } catch {
        return jsonRpcError(id, jsonRpcErrorCodes.internalError, "Internal error");
      } finally {
        limiter.release();
      }
    } finally {
      if (stdio) stdio.gate.release();
    }
  }

  const server: SandboxMcpServer = {
    async handle(message, context = {}) {
      if (!Array.isArray(message)) return handleSingle(message, context);

      // Among the advertised revisions, only MCP 2025-03-26 has JSON-RPC batching.
      if (negotiatedVersion !== "2025-03-26")
        return jsonRpcError(
          null,
          jsonRpcErrorCodes.invalidRequest,
          `JSON-RPC batching is not supported in MCP protocol version ${negotiatedVersion}`,
        );

      if (message.length === 0)
        return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Empty JSON-RPC batch");

      const responses = (
        await Promise.all(
          message.map((entry) =>
            Array.isArray(entry)
              ? jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Invalid Request")
              : handleSingle(entry, context),
          ),
        )
      ).filter((entry): entry is JsonObject => entry !== undefined);

      return responses.length > 0 ? responses : undefined;
    },
  };

  sdkServers.add(server);

  return server;
}

/** Default writer: waits for `drain` when stdout is backed up, and rejects once it closes. */
function writeStdout(line: string): Promise<void> | void {
  const out = process.stdout;

  if (out.destroyed || out.writableEnded) throw new Error("stdout closed");

  if (out.write(line)) return;

  return new Promise((resolve, reject) => {
    const settle = (closed: boolean) => {
      out.off("drain", onDrain);
      out.off("close", onClose);

      if (closed) reject(new Error("stdout closed"));
      else resolve();
    };

    const onDrain = () => settle(false);
    const onClose = () => settle(true);
    out.once("drain", onDrain);
    out.once("close", onClose);
  });
}

const isBlank = (bytes: Uint8Array) => bytes.every((byte) => byte === 32 || byte === 9);

interface QueuedFrame {
  readonly message: JsonValue;
  readonly controllers: ReadonlyMap<string, AbortController>;
}

/**
 * Serve a {@link SandboxMcpServer} over newline-delimited JSON-RPC on stdio.
 * Enforces `maxMessageBytes` before buffering a frame, handles `notifications/cancelled`
 * even when the queue is full, counts limits per request (batch members included),
 * waits for a slow writer, and stops promptly when `signal` aborts.
 */
export async function serveMcpStdio(
  server: SandboxMcpServer,
  options: McpStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const write = options.write ?? writeStdout;
  const maxBytes = positiveIntOption(options.maxMessageBytes, 1024 * 1024, 1, "maxMessageBytes");
  const maxInFlight = positiveIntOption(options.maxInFlight, 16, 1, "maxInFlight");
  const maxQueued = positiveIntOption(options.maxQueued, 256, 0, "maxQueued");

  const controllers = new Map<string, AbortController>();
  const inFlight = new Set<Promise<void>>();
  const slotLimiter = createLimiter(maxInFlight, Number.MAX_SAFE_INTEGER);
  const stopController = new AbortController();
  let reserved = 0;

  // Output is written in order; a rejected write means the client is gone, so everything stops.
  let output = Promise.resolve();
  let pendingWrites = 0;
  let stopped = false;
  let onStop = () => {};

  const stoppedSignal = new Promise<"stopped">((resolve) => {
    onStop = () => resolve("stopped");
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopController.abort();

    for (const controller of controllers.values()) controller.abort();
    onStop();
  };

  if (options.signal?.aborted) return;
  options.signal?.addEventListener("abort", stop, { once: true });

  const send = (message: JsonValue) => {
    if (stopped) return;
    pendingWrites++;
    const line = `${JSON.stringify(message)}\n`;

    output = output
      .then(() => (stopped ? undefined : write(line)))
      .then(
        (ok) => {
          if (ok === false) stop();
        },
        () => stop(),
      )
      .finally(() => pendingWrites--);
  };

  const keyOf = (message: JsonValue) =>
    isJsonObject(message) && message.method !== undefined && isRequestId(message.id)
      ? JSON.stringify(message.id)
      : undefined;

  const isCancellation = (message: JsonValue) =>
    isJsonObject(message) && message.method === "notifications/cancelled";

  function applyCancellation(message: JsonValue): void {
    const params = isJsonObject(message) ? message.params : undefined;

    if (isJsonObject(params) && isRequestId(params.requestId))
      controllers.get(JSON.stringify(params.requestId))?.abort();
  }

  async function execute(frame: QueuedFrame): Promise<void> {
    const live = () => [...frame.controllers.values()].some((c) => !c.signal.aborted);
    const batch = Array.isArray(frame.message);
    const perMemberGate = batch && sdkServers.has(server);

    // Single requests and notification-only frames are cancelled by their one controller.
    const signal = batch ? undefined : frame.controllers.values().next().value?.signal;
    const context: McpRequestContext = { signal };

    if (perMemberGate)
      stdioBatchContext.set(context, {
        signalFor: (id) => frame.controllers.get(JSON.stringify(id))?.signal,
        gate: slotLimiter,
        stopSignal: stopController.signal,
      });

    const slot = perMemberGate ? "ok" : await slotLimiter.acquire(signal ?? stopController.signal);

    try {
      if (slot !== "ok" || (frame.controllers.size > 0 && !live())) return;
      const response = await server.handle(frame.message, context);

      if (response === undefined || stopped) return;

      if (!Array.isArray(response)) {
        if (!signal?.aborted) send(response);

        return;
      }

      // Drop replies to batch members the client has cancelled.
      const kept = response.filter((entry) => {
        const key = isRequestId(entry.id) ? JSON.stringify(entry.id) : undefined;

        return !(key && frame.controllers.get(key)?.signal.aborted);
      });

      if (kept.length > 0) send(kept);
    } finally {
      if (!perMemberGate && slot === "ok") slotLimiter.release();

      for (const [key, controller] of frame.controllers)
        if (controllers.get(key) === controller) controllers.delete(key);
    }
  }

  function dispatchFrame(raw: Uint8Array): void {
    const bytes = raw.at(-1) === 13 ? raw.subarray(0, -1) : raw;

    if (isBlank(bytes)) return;
    const parsed = parseJsonLine(bytes);

    if (parsed === undefined) {
      send(jsonRpcError(null, jsonRpcErrorCodes.parseError, "Parse error"));

      return;
    }

    const members = Array.isArray(parsed) ? parsed : [parsed];
    const cancellations = members.filter(isCancellation);
    const requests = members.filter((member) => !isCancellation(member) && expectsReply(member));
    const weight = Math.max(1, requests.length);

    // Cancellations apply immediately, even when the queue is full.
    if (members.length > 0 && cancellations.length === members.length) {
      cancellations.forEach(applyCancellation);

      return;
    }

    if (reserved + weight > maxInFlight + maxQueued) {
      cancellations.forEach(applyCancellation);

      // Notifications get no reply, not even Server busy.
      if (requests.length > 0) {
        const busy = (member: JsonValue) =>
          jsonRpcError(
            isJsonObject(member) && isRequestId(member.id) ? member.id : null,
            jsonRpcErrorCodes.serverBusy,
            "Server busy",
          );

        send(Array.isArray(parsed) ? requests.map(busy) : busy(parsed));
      }

      return;
    }

    const frameControllers = new Map<string, AbortController>();

    for (const member of requests) {
      const key = keyOf(member);

      if (key === undefined) continue;
      const controller = new AbortController();
      controllers.set(key, controller);
      frameControllers.set(key, controller);
    }

    // After tracking, so a cancellation in the same batch as its request still applies.
    cancellations.forEach(applyCancellation);
    reserved += weight;

    const task = execute({ message: parsed, controllers: frameControllers })
      .catch(() => {})
      .finally(() => {
        reserved -= weight;
        inFlight.delete(task);
      });

    inFlight.add(task);
  }

  // Framing works on bytes, so maxMessageBytes is exact and malformed UTF-8 is a parse error.
  let parts: Uint8Array[] = [];
  let size = 0;
  let discarding = false;
  // A string chunk ending in a high surrogate waits for its pair so the pair encodes as one character.
  let carry = "";

  const toBytes = (chunk: Uint8Array | string): Uint8Array => {
    if (!isString(chunk)) return chunk;
    let text = carry + chunk;
    const last = text.charCodeAt(text.length - 1);
    carry = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";

    if (carry) text = text.slice(0, -1);

    return Buffer.from(text, "utf8");
  };

  function consume(bytes: Uint8Array): void {
    let start = 0;

    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const piece = bytes.subarray(start, newline === -1 ? bytes.length : newline);

      if (!discarding && size + piece.length > maxBytes) {
        discarding = true;
        parts = [];
        size = 0;
        send(
          jsonRpcError(
            null,
            jsonRpcErrorCodes.invalidRequest,
            `Message exceeds maxMessageBytes (${maxBytes})`,
          ),
        );
      } else if (!discarding) {
        parts.push(piece);
        size += piece.length;
      }

      if (newline === -1) return;

      if (!discarding) dispatchFrame(Buffer.concat(parts, size));
      discarding = false;
      parts = [];
      size = 0;
      start = newline + 1;
    }
  }

  const iterator = input[Symbol.asyncIterator]();

  try {
    while (!stopped) {
      const next = iterator.next();
      // An abandoned read may still reject after we stop.
      next.catch(() => {});
      const result = await Promise.race([next, stoppedSignal]);

      if (result === "stopped" || result.done) break;
      consume(toBytes(result.value));

      // Bound the reply backlog when the writer is slower than the client.
      if (pendingWrites > maxInFlight + maxQueued) await Promise.race([output, stoppedSignal]);
    }

    if (stopped) {
      void iterator.return?.()?.catch(() => {});

      return;
    }

    if (carry) consume(Buffer.from(carry, "utf8"));

    if (!discarding && size > 0) dispatchFrame(Buffer.concat(parts, size));

    while (!stopped && inFlight.size > 0)
      await Promise.race([Promise.all(inFlight), stoppedSignal]);
    await Promise.race([output, stoppedSignal]);
  } finally {
    stop();
    options.signal?.removeEventListener("abort", stop);
  }
}
