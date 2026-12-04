import { AsyncLocalStorage } from "node:async_hooks";
import { invalid } from "./errors.js";
import type { JsonObject, JsonValue } from "./shared/json.js";
import { isJsonObject } from "./shared/json.js";
import { isBoolean, isFunction, isNumber, isObject, isString } from "./shared/narrow.js";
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
   * Writes one newline-terminated JSON-RPC message.
   * May return a Promise to apply output backpressure. Defaults to a drain-aware `process.stdout` writer.
   */
  readonly write?: (line: string) => boolean | void | Promise<boolean | void>;
  /** Largest accepted JSON-RPC line in UTF-8 bytes. Default: 1 MiB. */
  readonly maxMessageBytes?: number;
  /** Maximum concurrent requests in flight (counted per individual request, including batch members). Default: 16. */
  readonly maxInFlight?: number;
  /** Maximum queued requests before answering with `-32000` Server busy. Default: 256. */
  readonly maxQueued?: number;
  /** Abort signal to stop reading stdio, cancel in-flight requests, and return promptly. */
  readonly signal?: AbortSignal;
}

const defaultInstructions =
  "Sandbox SDK tools run inside an isolated sandbox. Secrets registered with the sandbox are redacted from output and errors. Tool root scopes file paths and cwd, while shell commands retain the sandbox's own privileges; rely on sandbox isolation and network policy as the security boundary.";

const serverBatchPolicy = new WeakMap<SandboxMcpServer, () => boolean>();

const serverSingleHandler = new WeakMap<
  SandboxMcpServer,
  (message: JsonValue, context: McpRequestContext) => Promise<JsonObject | undefined>
>();

interface StdioAdmissionToken {
  readonly message: JsonValue;
  active: boolean;
  consumed: boolean;
}

const stdioAdmission = new AsyncLocalStorage<StdioAdmissionToken>();

function isSupportedProtocolVersion(value: string): value is McpProtocolVersion {
  return supportedProtocolVersions.some((version) => version === value);
}

function isRequestId(value: JsonValue | undefined): value is JsonRpcId {
  return isString(value) || (isNumber(value) && Number.isSafeInteger(value));
}

function isValidClientResponse(message: JsonObject): boolean {
  if (message.jsonrpc !== "2.0" || message.method !== undefined) return false;
  const id = message.id;

  if (id !== null && !isRequestId(id)) return false;
  const hasResult = Object.hasOwn(message, "result");
  const hasError = Object.hasOwn(message, "error");

  if (hasResult === hasError) return false;

  if (hasError) {
    const err = message.error;

    return (
      isJsonObject(err) &&
      isNumber(err.code) &&
      Number.isSafeInteger(err.code) &&
      isString(err.message)
    );
  }

  return true;
}

function isJsonRpcNotification(message: JsonValue): boolean {
  return (
    isJsonObject(message) &&
    message.jsonrpc === "2.0" &&
    isString(message.method) &&
    message.id === undefined
  );
}

function expectsReply(message: JsonValue): boolean {
  if (isJsonRpcNotification(message)) return false;

  if (isJsonObject(message) && isValidClientResponse(message)) return false;

  return true;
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
 * Reuses the SDK's fail-closed redaction, symlink-checked root scoping, `beforeRun`,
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

  let initialized = false;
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
        if (initialized)
          return {
            code: jsonRpcErrorCodes.invalidRequest,
            message: "Server is already initialized",
          };

        const requested = params.protocolVersion;
        const capabilities = params.capabilities;
        const clientInfo = params.clientInfo;

        if (!isString(requested) || requested.length === 0)
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message: "initialize requires protocolVersion string",
          };

        if (!isJsonObject(capabilities))
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message: "initialize requires capabilities object",
          };

        if (
          !isJsonObject(clientInfo) ||
          !isString(clientInfo.name) ||
          clientInfo.name.length === 0 ||
          !isString(clientInfo.version)
        )
          return {
            code: jsonRpcErrorCodes.invalidParams,
            message: "initialize requires clientInfo with name and version",
          };

        negotiatedVersion = isSupportedProtocolVersion(requested)
          ? requested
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
        if (!initialized)
          return {
            code: jsonRpcErrorCodes.invalidRequest,
            message: "Server not initialized; send initialize first",
          };

        return { result: { tools: listedTools } };

      case "tools/call": {
        if (!initialized)
          return {
            code: jsonRpcErrorCodes.invalidRequest,
            message: "Server not initialized; send initialize first",
          };

        const toolName = params.name;
        const rawArgs = params.arguments;

        if (!isString(toolName))
          return { code: jsonRpcErrorCodes.invalidParams, message: "Tool name must be a string" };

        const entry = byName.get(toolName);

        // Return a fixed diagnostic string so untrusted tool names never bypass handle redaction.
        if (!entry) return { code: jsonRpcErrorCodes.invalidParams, message: "Unknown tool" };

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
        // Fixed diagnostic string avoids echoing potentially sensitive or unredacted method names.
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

    // A client response to a server request must have a valid id and exclusive result/error.
    if (method === undefined && id !== undefined) {
      if (isValidClientResponse(message)) return undefined;

      return jsonRpcError(
        isRequestId(id) ? id : null,
        jsonRpcErrorCodes.invalidRequest,
        "Invalid Request",
      );
    }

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

  const rawMaxInFlight = options.maxInFlight ?? 16;
  const rawMaxQueued = options.maxQueued ?? 256;

  if (!Number.isSafeInteger(rawMaxInFlight) || rawMaxInFlight < 1)
    invalid("maxInFlight must be a positive integer");

  if (!Number.isSafeInteger(rawMaxQueued) || rawMaxQueued < 0)
    invalid("maxQueued must be a non-negative integer");

  const maxInFlight = rawMaxInFlight;
  const maxQueued = rawMaxQueued;
  let inFlightCount = 0;

  interface HandleWaiter {
    wake: () => void;
  }

  const waitQueue: HandleWaiter[] = [];

  const releaseSlot = () => {
    const next = waitQueue.shift();

    if (next) next.wake();
    else inFlightCount = Math.max(0, inFlightCount - 1);
  };

  const runBounded = async (
    entry: JsonValue,
    context: McpRequestContext,
  ): Promise<JsonObject | undefined> => {
    if (!isJsonObject(entry))
      return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Invalid Request");

    if (!expectsReply(entry)) return undefined;

    const token = stdioAdmission.getStore();

    if (token && token.active && !token.consumed && entry === token.message) {
      token.consumed = true;

      return handleSingle(entry, context);
    }

    if (inFlightCount >= maxInFlight) {
      if (waitQueue.length >= maxQueued) {
        const id = isJsonObject(entry) && isRequestId(entry.id) ? entry.id : null;

        return jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy");
      }

      if (context.signal?.aborted) return undefined;

      const acquired = await new Promise<boolean>((resolve) => {
        const signal = context.signal;

        const onAbort = () => {
          const idx = waitQueue.indexOf(waiter);

          if (idx >= 0) waitQueue.splice(idx, 1);
          resolve(false);
        };

        const waiter: HandleWaiter = {
          wake() {
            signal?.removeEventListener("abort", onAbort);
            resolve(true);
          },
        };

        waitQueue.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });

      if (!acquired) return undefined;
    } else {
      inFlightCount++;
    }

    try {
      return await handleSingle(entry, context);
    } finally {
      releaseSlot();
    }
  };

  const server: SandboxMcpServer = {
    async handle(message, context = {}) {
      if (Array.isArray(message)) {
        // Among the advertised revisions, only MCP 2025-03-26 supports JSON-RPC batching.
        if (negotiatedVersion !== "2025-03-26")
          return jsonRpcError(
            null,
            jsonRpcErrorCodes.invalidRequest,
            `JSON-RPC batching is not supported in MCP protocol version ${negotiatedVersion}`,
          );

        if (message.length === 0)
          return jsonRpcError(null, jsonRpcErrorCodes.invalidRequest, "Empty JSON-RPC batch");

        const responses = (
          await Promise.all(message.map((entry) => runBounded(entry, context)))
        ).filter((entry): entry is JsonObject => entry !== undefined);

        return responses.length > 0 ? responses : undefined;
      }

      return runBounded(message, context);
    },
  };

  serverBatchPolicy.set(server, () => negotiatedVersion === "2025-03-26");
  serverSingleHandler.set(server, handleSingle);

  return server;
}

interface TrackedRequest {
  readonly message: JsonValue;
  readonly controller: AbortController;
  readonly key: string | undefined;
  readonly singleOnly: boolean;
}

interface QueuedWork {
  readonly item: TrackedRequest;
  readonly bytes: number;
  readonly settle: (response: McpResponse | undefined) => Promise<void> | void;
}

async function writeStdoutWithBackpressure(line: string): Promise<boolean> {
  if (process.stdout.destroyed || process.stdout.writableEnded) return false;

  if (!process.stdout.write(line)) {
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        process.stdout.removeListener("drain", onDrain);
        process.stdout.removeListener("error", onClosed);
        process.stdout.removeListener("close", onClosed);
      };

      const onDrain = () => {
        cleanup();
        resolve(true);
      };

      const onClosed = () => {
        cleanup();
        resolve(false);
      };

      process.stdout.once("drain", onDrain);
      process.stdout.once("error", onClosed);
      process.stdout.once("close", onClosed);
    });
  }

  return true;
}

function releaseInputStream(value: AsyncIterable<Uint8Array | string>): void {
  if (!isObject(value)) return;

  if ("pause" in value && isFunction(value.pause)) value.pause();

  if ("unref" in value && isFunction(value.unref)) value.unref();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | "aborted"> {
  if (!signal) return promise;

  if (signal.aborted) return "aborted";

  let onAbort: (() => void) | undefined;

  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Serve a {@link SandboxMcpServer} over newline-delimited JSON-RPC on stdio.
 * Enforces `maxMessageBytes` before buffering unbounded frames, handles
 * `notifications/cancelled` even when the queue is full or writes are backed up,
 * counts concurrency and queue limits per individual request (including batch members),
 * applies bounded output backpressure across both normal and rejection replies without
 * dropping owed responses, and stops promptly on abort.
 */
export async function serveMcpStdio(
  server: SandboxMcpServer,
  options: McpStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const write = options.write ?? writeStdoutWithBackpressure;
  const maxBytes = positiveIntOption(options.maxMessageBytes, 1024 * 1024, 1, "maxMessageBytes");
  const maxInFlight = positiveIntOption(options.maxInFlight, 16, 1, "maxInFlight");
  const maxQueued = positiveIntOption(options.maxQueued, 256, 0, "maxQueued");
  const maxPendingWrites = maxInFlight + maxQueued;
  const maxInFlightWrites = maxPendingWrites + 16;

  const maxActiveBytes = Math.max(
    maxBytes,
    Math.min(16 * 1024 * 1024, (maxInFlight + maxQueued) * maxBytes),
  );

  const externalSignal = options.signal;
  const stopController = new AbortController();
  const signal = stopController.signal;

  const onExternalAbort = () => stopController.abort();

  if (externalSignal?.aborted) stopController.abort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const onStdoutClosed = () => stopController.abort();

  if (!options.write) {
    if (process.stdout.destroyed || process.stdout.writableEnded) stopController.abort();
    else {
      process.stdout.once("close", onStdoutClosed);
      process.stdout.once("error", onStdoutClosed);
    }
  }

  const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
  const previewDecoder = new TextDecoder();
  const utf8Encoder = new TextEncoder();
  // Map each active request ID to a Set of controllers so ID collisions never erase a live request.
  const controllers = new Map<string, Set<AbortController>>();
  const queue: QueuedWork[] = [];
  const inFlight = new Set<Promise<void>>();
  const checkBatchAllowed = serverBatchPolicy.get(server);
  const singleHandler = serverSingleHandler.get(server);

  let bufferedChunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let activeBytes = 0;
  let pendingHighSurrogate = "";
  let discarding = false;
  let writeChain: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  const writeWaiters: { limit: number; resolve: () => void }[] = [];

  const notifyWriteWaiters = () => {
    for (let i = 0; i < writeWaiters.length;) {
      const waiter = writeWaiters[i];

      if (waiter && pendingWrites < waiter.limit) {
        writeWaiters.splice(i, 1);
        waiter.resolve();
      } else {
        i++;
      }
    }
  };

  const waitForWriteCapacity = (limit: number) => {
    if (pendingWrites < limit) return { promise: Promise.resolve(), cancel: () => {} };

    let waiter: { limit: number; resolve: () => void } | undefined;

    const promise = new Promise<void>((resolve) => {
      waiter = { limit, resolve };
      writeWaiters.push(waiter);
    });

    const cancel = () => {
      if (!waiter) return;
      const idx = writeWaiters.indexOf(waiter);

      if (idx >= 0) writeWaiters.splice(idx, 1);
      waiter = undefined;
    };

    return { promise, cancel };
  };

  const send = (message: JsonValue): Promise<void> => {
    if (signal.aborted) return Promise.resolve();

    const serialized = `${JSON.stringify(message)}\n`;
    pendingWrites++;

    const next = writeChain
      .then(async () => {
        if (signal.aborted) return;

        const outcome = await Promise.resolve(write(serialized));

        if (outcome === false) stopController.abort();
      })
      .catch(() => {
        stopController.abort();
      })
      .finally(() => {
        pendingWrites = Math.max(0, pendingWrites - 1);
        notifyWriteWaiters();
      });

    writeChain = next;

    return next;
  };

  function isCancellation(message: JsonValue): boolean {
    return (
      isJsonObject(message) &&
      message.jsonrpc === "2.0" &&
      message.method === "notifications/cancelled" &&
      message.id === undefined
    );
  }

  function applyCancellation(message: JsonValue): void {
    const params = isJsonObject(message) ? message.params : undefined;

    if (!isJsonObject(params)) return;

    if (params.reason !== undefined && !isString(params.reason)) return;

    const requestId = params.requestId;

    if (isRequestId(requestId)) {
      const targetKey = JSON.stringify(requestId);
      const set = controllers.get(targetKey);

      if (set) for (const controller of set) controller.abort();

      // Immediately evict matching queued work so its queue slot is freed and batch accounting settles.
      for (let i = queue.length - 1; i >= 0; i--) {
        const work = queue[i];

        if (work && work.item.key === targetKey) {
          queue.splice(i, 1);
          activeBytes = Math.max(0, activeBytes - work.bytes);
          untrack(work.item);
          void Promise.resolve(work.settle(undefined)).catch(() => {});
        }
      }
    }
  }

  function track(message: JsonValue, singleOnly = false): TrackedRequest {
    const id = isJsonObject(message) ? message.id : undefined;
    const key = isRequestId(id) ? JSON.stringify(id) : undefined;
    const controller = new AbortController();

    if (key !== undefined) {
      const existing = controllers.get(key);

      if (existing) existing.add(controller);
      else controllers.set(key, new Set([controller]));
    }

    return { message, controller, key, singleOnly };
  }

  function untrack(item: TrackedRequest): void {
    if (item.key === undefined) return;
    const set = controllers.get(item.key);

    if (!set) return;
    set.delete(item.controller);

    if (set.size === 0) controllers.delete(item.key);
  }

  async function execute(item: TrackedRequest): Promise<McpResponse | undefined> {
    const token: StdioAdmissionToken = { message: item.message, active: true, consumed: false };

    try {
      if (item.controller.signal.aborted || signal?.aborted) return undefined;

      const response =
        item.singleOnly && singleHandler
          ? await singleHandler(item.message, { signal: item.controller.signal })
          : await stdioAdmission.run(token, () =>
              server.handle(item.message, { signal: item.controller.signal }),
            );

      return item.controller.signal.aborted || signal?.aborted ? undefined : response;
    } finally {
      token.active = false;
      untrack(item);
    }
  }

  function pump(): void {
    while (inFlight.size < maxInFlight) {
      const work = queue.shift();

      if (!work) return;

      // Hold the in-flight slot until both execution and backpressure-aware output finish.
      const task = execute(work.item)
        .then(
          (response) => work.settle(response),
          () => work.settle(undefined),
        )
        .catch(() => {})
        .finally(() => {
          inFlight.delete(task);
          activeBytes = Math.max(0, activeBytes - work.bytes);
          pump();
        });

      inFlight.add(task);
    }
  }

  function enqueueSingle(message: JsonValue, bytes: number): void {
    // Notifications and valid client responses never receive a JSON-RPC reply, even when busy.
    if (!expectsReply(message)) return;

    if (
      inFlight.size + queue.length >= maxInFlight + maxQueued ||
      (activeBytes > 0 && activeBytes + bytes > maxActiveBytes)
    ) {
      const id = isJsonObject(message) && isRequestId(message.id) ? message.id : null;
      void send(jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy"));

      return;
    }

    const item = track(message, false);
    activeBytes += bytes;

    queue.push({
      item,
      bytes,
      async settle(response) {
        if (response !== undefined) await send(response);
      },
    });

    pump();
  }

  function dispatchLine(line: string): void {
    const trimmed = line.replace(/\r$/, "");

    if (!trimmed.trim()) return;
    const lineBytes = Buffer.byteLength(trimmed, "utf8");
    const parsed = parseJsonLine(trimmed);

    if (parsed === undefined) {
      void send(jsonRpcError(null, jsonRpcErrorCodes.parseError, "Parse error"));

      return;
    }

    // Cancellation must ALWAYS be processed immediately, even when the execution queue is full.
    if (isCancellation(parsed)) {
      applyCancellation(parsed);

      return;
    }

    if (Array.isArray(parsed)) {
      // Empty batches and batches on revisions other than 2025-03-26 go straight to protocol rejection.
      if (parsed.length === 0 || (checkBatchAllowed && !checkBatchAllowed())) {
        enqueueSingle(parsed, lineBytes);

        return;
      }

      // On 2025-03-26, filter out notifications/client-responses and same-frame cancellations
      // BEFORE tracking so overflow members never allocate AbortControllers or Map entries.
      const cancellations: JsonValue[] = [];
      const replyMembers: JsonValue[] = [];

      for (const entry of parsed) {
        if (isCancellation(entry)) cancellations.push(entry);
        else if (expectsReply(entry)) replyMembers.push(entry);
      }

      const cancelledIds = new Set<string>();

      for (const cancel of cancellations) {
        applyCancellation(cancel);
        const params = isJsonObject(cancel) ? cancel.params : undefined;

        if (
          isJsonObject(params) &&
          (params.reason === undefined || isString(params.reason)) &&
          isRequestId(params.requestId)
        ) {
          cancelledIds.add(JSON.stringify(params.requestId));
        }
      }

      const activeEntries = replyMembers.filter((entry) => {
        if (!isJsonObject(entry) || !isRequestId(entry.id)) return true;

        return !cancelledIds.has(JSON.stringify(entry.id));
      });

      if (activeEntries.length === 0) return;

      const slotBudget = Math.max(0, maxInFlight + maxQueued - inFlight.size - queue.length);

      const entryBytes = activeEntries.map((entry) =>
        Buffer.byteLength(JSON.stringify(entry), "utf8"),
      );

      const admittedEntries: JsonValue[] = [];
      const admittedSizes: number[] = [];
      const overflowEntries: JsonValue[] = [];
      let projectedBytes = activeBytes;

      for (let index = 0; index < activeEntries.length; index++) {
        const entry = activeEntries[index];
        const size = entryBytes[index] ?? 0;

        if (!entry) continue;

        if (
          admittedEntries.length < slotBudget &&
          (projectedBytes === 0 || projectedBytes + size <= maxActiveBytes)
        ) {
          admittedEntries.push(entry);
          admittedSizes.push(size);
          projectedBytes += size;
        } else {
          overflowEntries.push(entry);
        }
      }

      if (admittedEntries.length === 0) {
        const busyErrors = overflowEntries.map((entry) =>
          jsonRpcError(
            isJsonObject(entry) && isRequestId(entry.id) ? entry.id : null,
            jsonRpcErrorCodes.serverBusy,
            "Server busy",
          ),
        );

        if (busyErrors.length > 0) void send(busyErrors);

        return;
      }

      const admitted = admittedEntries.map((entry) => track(entry, true));
      activeBytes = projectedBytes;

      const overflowIds = overflowEntries.map((entry) =>
        isJsonObject(entry) && isRequestId(entry.id) ? entry.id : null,
      );

      const collected: (JsonObject | undefined)[] = Array.from({ length: admitted.length });
      let remaining = admitted.length;

      for (let index = 0; index < admitted.length; index++) {
        const item = admitted[index];

        if (!item) continue;

        queue.push({
          item,
          bytes: admittedSizes[index] ?? 0,
          async settle(response) {
            collected[index] = response && !Array.isArray(response) ? response : undefined;
            remaining--;

            if (remaining === 0) {
              const out = collected.filter((value): value is JsonObject => value !== undefined);

              for (const id of overflowIds) {
                out.push(jsonRpcError(id, jsonRpcErrorCodes.serverBusy, "Server busy"));
              }

              if (out.length > 0) await send(out);
            }
          },
        });
      }

      pump();

      return;
    }

    enqueueSingle(parsed, lineBytes);
  }

  type PendingFrame =
    | { kind: "line"; line: string; bytes: number; backpressured: boolean }
    | { kind: "oversized"; id: string | number | null; backpressured: boolean }
    | { kind: "malformed_utf8"; backpressured: boolean };

  const iterator = input[Symbol.asyncIterator]();
  const pendingFrames: PendingFrame[] = [];
  let pendingHead = 0;
  let backpressuredFrames = 0;
  let backpressuredBytes = 0;
  const maxBackpressuredFrames = 16;
  const maxBackpressuredBytes = Math.max(16 * 1024, maxBytes);
  const oversizedFrameCharge = Math.max(128, Math.min(maxBytes, 1024));
  let nextChunkPromise: Promise<IteratorResult<Uint8Array | string>> | undefined;
  let queuedStep: IteratorResult<Uint8Array | string> | undefined;
  let inputDone = false;
  let eofFlushed = false;
  let pullingUnderBackpressure = false;

  const frameCharge = (frame: PendingFrame): number =>
    frame.kind === "line" ? frame.bytes : oversizedFrameCharge;

  const pendingFrameCount = (): number => pendingFrames.length - pendingHead;

  const pushPendingFrame = (frame: PendingFrame): void => {
    pendingFrames.push(frame);

    if (frame.backpressured) {
      backpressuredFrames++;
      backpressuredBytes += frameCharge(frame);
    }
  };

  const shiftPendingFrame = (): PendingFrame | undefined => {
    if (pendingHead >= pendingFrames.length) return undefined;
    const frame = pendingFrames[pendingHead++];

    if (pendingHead > 64 && pendingHead * 2 >= pendingFrames.length) {
      pendingFrames.splice(0, pendingHead);
      pendingHead = 0;
    } else if (pendingHead === pendingFrames.length) {
      pendingFrames.length = 0;
      pendingHead = 0;
    }

    if (frame?.backpressured) {
      backpressuredFrames = Math.max(0, backpressuredFrames - 1);
      backpressuredBytes = Math.max(0, backpressuredBytes - frameCharge(frame));
    }

    return frame;
  };

  const removePendingFrameAt = (index: number): void => {
    const [removed] = pendingFrames.splice(index, 1);

    if (removed?.backpressured) {
      backpressuredFrames = Math.max(0, backpressuredFrames - 1);
      backpressuredBytes = Math.max(0, backpressuredBytes - frameCharge(removed));
    }

    if (pendingHead >= pendingFrames.length) {
      pendingFrames.length = 0;
      pendingHead = 0;
    }
  };

  const replacePendingFrameAt = (index: number, next: PendingFrame): void => {
    const prev = pendingFrames[index];

    if (prev?.backpressured) {
      backpressuredFrames = Math.max(0, backpressuredFrames - 1);
      backpressuredBytes = Math.max(0, backpressuredBytes - frameCharge(prev));
    }

    pendingFrames[index] = next;

    if (next.backpressured) {
      backpressuredFrames++;
      backpressuredBytes += frameCharge(next);
    }
  };

  const clearPendingFrames = (): void => {
    pendingFrames.length = 0;
    pendingHead = 0;
    backpressuredFrames = 0;
    backpressuredBytes = 0;
  };

  const isBackpressuredLookaheadFull = (): boolean =>
    backpressuredFrames >= maxBackpressuredFrames || backpressuredBytes >= maxBackpressuredBytes;

  const startPull = (): Promise<IteratorResult<Uint8Array | string>> => {
    if (queuedStep !== undefined) return Promise.resolve(queuedStep);

    if (!nextChunkPromise) {
      nextChunkPromise = iterator.next().then((result) => {
        queuedStep = result;

        return result;
      });
    }

    return nextChunkPromise;
  };

  const takePulledStep = (): IteratorResult<Uint8Array | string> | undefined => {
    if (queuedStep === undefined) return undefined;
    const step = queuedStep;
    queuedStep = undefined;
    nextChunkPromise = undefined;

    if (step.done) inputDone = true;

    return step;
  };

  function cancellationTargetKey(message: JsonValue): string | undefined {
    const params = isJsonObject(message) ? message.params : undefined;

    if (!isJsonObject(params)) return undefined;

    if (params.reason !== undefined && !isString(params.reason)) return undefined;

    if (!isRequestId(params.requestId)) return undefined;

    return JSON.stringify(params.requestId);
  }

  function cancelPendingFrames(message: JsonValue): void {
    const targetKey = cancellationTargetKey(message);

    if (targetKey === undefined) return;

    for (let i = pendingHead; i < pendingFrames.length;) {
      const frame = pendingFrames[i];

      if (!frame || frame.kind !== "line") {
        i++;
        continue;
      }

      const parsed = parseJsonLine(frame.line.replace(/\r$/, ""));

      if (
        isJsonObject(parsed) &&
        isRequestId(parsed.id) &&
        JSON.stringify(parsed.id) === targetKey
      ) {
        removePendingFrameAt(i);
        continue;
      }

      if (Array.isArray(parsed) && checkBatchAllowed?.()) {
        const remaining = parsed.filter(
          (entry) =>
            !(
              isJsonObject(entry) &&
              isRequestId(entry.id) &&
              JSON.stringify(entry.id) === targetKey
            ),
        );

        if (remaining.length !== parsed.length) {
          if (remaining.length === 0) {
            removePendingFrameAt(i);
            continue;
          }

          const updated = JSON.stringify(remaining);
          const updatedBytes = Buffer.byteLength(updated);

          replacePendingFrameAt(i, {
            kind: "line",
            line: updated,
            bytes: updatedBytes,
            backpressured: frame.backpressured,
          });
        }
      }

      i++;
    }
  }

  function enqueueValidatedLine(line: string): void {
    const trimmed = line.replace(/\r$/, "");

    if (!trimmed.trim()) return;

    const parsed = parseJsonLine(trimmed);

    // Apply standalone cancellations immediately in stream order, even while outbound writes are backed up.
    if (parsed !== undefined && isCancellation(parsed)) {
      applyCancellation(parsed);
      cancelPendingFrames(parsed);

      return;
    }

    // On 2025-03-26, apply cancellations embedded in a batch frame immediately while keeping any remaining members.
    if (Array.isArray(parsed) && parsed.length > 0 && checkBatchAllowed?.()) {
      let hasCancellation = false;
      const cancelledKeys = new Set<string>();

      for (const entry of parsed) {
        if (isCancellation(entry)) {
          hasCancellation = true;
          applyCancellation(entry);
          cancelPendingFrames(entry);
          const key = cancellationTargetKey(entry);

          if (key !== undefined) cancelledKeys.add(key);
        }
      }

      if (hasCancellation) {
        const nonCancel = parsed.filter(
          (entry) =>
            !isCancellation(entry) &&
            !(
              isJsonObject(entry) &&
              isRequestId(entry.id) &&
              cancelledKeys.has(JSON.stringify(entry.id))
            ),
        );

        if (nonCancel.length === 0) return;

        const rewritten = JSON.stringify(nonCancel);
        const bytes = Buffer.byteLength(rewritten);

        pushPendingFrame({
          kind: "line",
          line: rewritten,
          bytes,
          backpressured: pullingUnderBackpressure,
        });

        return;
      }
    }

    const bytes = Buffer.byteLength(line);

    pushPendingFrame({
      kind: "line",
      line,
      bytes,
      backpressured: pullingUnderBackpressure,
    });
  }

  function concatFrameBytes(chunks: readonly Uint8Array[], extra?: Uint8Array): Uint8Array {
    let total = extra ? extra.length : 0;

    for (const chunk of chunks) total += chunk.length;

    if (chunks.length === 0) return extra ?? new Uint8Array(0);

    if (chunks.length === 1 && !extra) return chunks[0] ?? new Uint8Array(0);

    const out = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }

    if (extra) out.set(extra, offset);

    return out;
  }

  /**
   * Best-effort extraction of a top-level JSON-RPC `id` (string or safe integer) from the first
   * 4 KiB of an oversized frame so clients can correlate the `-32600` error without timing out.
   */
  function extractOversizedRequestId(
    chunks: readonly Uint8Array[],
    extra?: Uint8Array,
  ): string | number | null {
    const cap = 4096;
    const prefix = new Uint8Array(cap);
    let filled = 0;

    for (const chunk of chunks) {
      if (filled >= cap) break;
      const take = Math.min(chunk.length, cap - filled);
      prefix.set(chunk.subarray(0, take), filled);
      filled += take;
    }

    if (extra && filled < cap) {
      const take = Math.min(extra.length, cap - filled);
      prefix.set(extra.subarray(0, take), filled);
      filled += take;
    }

    const text = previewDecoder.decode(prefix.subarray(0, filled));
    let i = 0;

    const skipWs = () => {
      while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) i++;
    };

    const readJsonString = (): string | undefined => {
      if (text[i] !== '"') return undefined;
      const start = i++;

      while (i < text.length) {
        const ch = text[i++];

        if (ch === "\\") {
          if (i >= text.length) return undefined;
          i++;
          continue;
        }

        if (ch === '"') {
          try {
            const parsed: unknown = JSON.parse(text.slice(start, i));

            return isString(parsed) ? parsed : undefined;
          } catch {
            return undefined;
          }
        }
      }

      return undefined;
    };

    skipWs();

    if (text[i] !== "{") return null;
    i++;

    let depth = 1;
    let expectingKey = true;

    while (i < text.length && depth >= 1) {
      skipWs();

      if (i >= text.length) return null;
      const ch = text[i];

      if (depth === 1 && expectingKey) {
        if (ch === "}") return null;

        if (ch !== '"') return null;
        const key = readJsonString();

        if (key === undefined) return null;
        skipWs();

        if (text[i] !== ":") return null;
        i++;
        skipWs();

        if (key === "id") {
          const valChar = text[i];

          if (valChar === '"') {
            const idStr = readJsonString();

            return idStr ?? null;
          }

          if (valChar !== undefined && (valChar === "-" || (valChar >= "0" && valChar <= "9"))) {
            const numStart = i;

            while (
              i < text.length &&
              text[i] !== "," &&
              text[i] !== "}" &&
              text[i] !== " " &&
              text[i] !== "\t" &&
              text[i] !== "\r"
            )
              i++;

            if (i >= text.length) return null;

            try {
              const parsed: unknown = JSON.parse(text.slice(numStart, i));

              return isNumber(parsed) && Number.isSafeInteger(parsed) ? parsed : null;
            } catch {
              return null;
            }
          }

          return null;
        }

        expectingKey = false;
        continue;
      }

      if (ch === '"') {
        if (readJsonString() === undefined) return null;
        continue;
      }

      if (ch === "{" || ch === "[") {
        depth++;
        i++;
        continue;
      }

      if (ch === "}" || ch === "]") {
        depth--;
        i++;
        continue;
      }

      if (ch === "," && depth === 1) {
        expectingKey = true;
        i++;
        continue;
      }

      i++;
    }

    return null;
  }

  function decodeAndEnqueueFrame(frameBytes: Uint8Array): void {
    let line: string;

    try {
      line = fatalDecoder.decode(frameBytes);
    } catch {
      pushPendingFrame({ kind: "malformed_utf8", backpressured: pullingUnderBackpressure });

      return;
    }

    enqueueValidatedLine(line);
  }

  function consumeBytes(bytes: Uint8Array): void {
    let cursor = 0;

    while (cursor < bytes.length) {
      if (signal?.aborted) return;

      const newline = bytes.indexOf(0x0a, cursor);

      if (discarding) {
        if (newline === -1) return;
        discarding = false;
        bufferedChunks = [];
        bufferedBytes = 0;
        cursor = newline + 1;
        continue;
      }

      if (newline === -1) {
        const tail = cursor === 0 ? bytes : bytes.subarray(cursor);

        if (bufferedBytes + tail.length > maxBytes) {
          const id = extractOversizedRequestId(bufferedChunks, tail);
          discarding = true;
          bufferedChunks = [];
          bufferedBytes = 0;
          pushPendingFrame({ kind: "oversized", id, backpressured: pullingUnderBackpressure });

          return;
        }

        bufferedChunks.push(tail);
        bufferedBytes += tail.length;

        return;
      }

      const part = bytes.subarray(cursor, newline);

      if (bufferedBytes + part.length > maxBytes) {
        const id = extractOversizedRequestId(bufferedChunks, part);
        bufferedChunks = [];
        bufferedBytes = 0;
        pushPendingFrame({ kind: "oversized", id, backpressured: pullingUnderBackpressure });
      } else {
        const frameBytes = concatFrameBytes(bufferedChunks, part);
        bufferedChunks = [];
        bufferedBytes = 0;
        decodeAndEnqueueFrame(frameBytes);
      }

      cursor = newline + 1;
    }
  }

  function encodeStringPreservingInvalidSurrogates(text: string): Uint8Array {
    let hasLoneSurrogate = false;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);

        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }

        hasLoneSurrogate = true;
        break;
      }

      if (code >= 0xdc00 && code <= 0xdfff) {
        hasLoneSurrogate = true;
        break;
      }
    }

    if (!hasLoneSurrogate) return utf8Encoder.encode(text);

    const parts: Uint8Array[] = [];
    let start = 0;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);

        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }

        if (i > start) parts.push(utf8Encoder.encode(text.slice(start, i)));
        parts.push(new Uint8Array([0xff]));
        start = i + 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        if (i > start) parts.push(utf8Encoder.encode(text.slice(start, i)));
        parts.push(new Uint8Array([0xff]));
        start = i + 1;
      }
    }

    if (start < text.length) parts.push(utf8Encoder.encode(text.slice(start)));

    return concatFrameBytes(parts);
  }

  function feedText(chunk: string, flushSurrogate = false): void {
    const combined = pendingHighSurrogate + chunk;
    pendingHighSurrogate = "";

    if (!combined) return;

    if (!flushSurrogate && isHighSurrogate(combined.charCodeAt(combined.length - 1))) {
      pendingHighSurrogate = combined.slice(-1);
      const prefix = combined.slice(0, -1);

      if (prefix) consumeBytes(encodeStringPreservingInvalidSurrogates(prefix));

      return;
    }

    consumeBytes(encodeStringPreservingInvalidSurrogates(combined));
  }

  function feedChunk(chunk: Uint8Array | string): void {
    if (isString(chunk)) feedText(chunk);
    else {
      if (pendingHighSurrogate) feedText("", true);
      consumeBytes(chunk);
    }
  }

  function flushInputEof(): void {
    if (eofFlushed || signal?.aborted) return;
    eofFlushed = true;

    if (pendingHighSurrogate) feedText("", true);

    if (!discarding && bufferedBytes > 0) {
      const tailBytes = concatFrameBytes(bufferedChunks);
      bufferedChunks = [];
      bufferedBytes = 0;
      decodeAndEnqueueFrame(tailBytes);
    }
  }

  function drainPendingFrames(): void {
    while (pendingFrameCount() > 0 && !signal?.aborted) {
      const limit = inFlight.size === 0 ? maxPendingWrites : maxInFlightWrites;

      if (pendingWrites >= limit) return;

      const frame = shiftPendingFrame();

      if (!frame) return;

      if (frame.kind === "oversized") {
        void send(
          jsonRpcError(
            frame.id,
            jsonRpcErrorCodes.invalidRequest,
            `Message exceeds maxMessageBytes (${maxBytes})`,
          ),
        );
      } else if (frame.kind === "malformed_utf8") {
        void send(jsonRpcError(null, jsonRpcErrorCodes.parseError, "Parse error"));
      } else {
        dispatchLine(frame.line);
      }
    }
  }

  const abortAll = () => {
    for (const set of controllers.values()) {
      for (const controller of set) controller.abort();
    }

    for (const work of queue) activeBytes = Math.max(0, activeBytes - work.bytes);
    queue.length = 0;
    clearPendingFrames();
    void nextChunkPromise?.catch(() => {});
    releaseInputStream(input);

    while (writeWaiters.length > 0) writeWaiters.shift()?.resolve();
  };

  if (signal.aborted) {
    abortAll();
    externalSignal?.removeEventListener("abort", onExternalAbort);

    if (!options.write) {
      process.stdout.removeListener("close", onStdoutClosed);
      process.stdout.removeListener("error", onStdoutClosed);
    }

    return;
  }

  const onSignalAbort = () => abortAll();
  signal.addEventListener("abort", onSignalAbort, { once: true });

  try {
    while (!signal?.aborted) {
      // Never drop a chunk that resolved while a previous capacity race settled.
      const readyStep = takePulledStep();

      if (readyStep !== undefined) {
        if (readyStep.done) {
          flushInputEof();
        } else {
          feedChunk(readyStep.value);
        }
      }

      drainPendingFrames();

      if (signal?.aborted) break;

      if (pendingFrameCount() === 0 && inputDone) break;

      if (pendingFrameCount() > 0) {
        const limit = inFlight.size === 0 ? maxPendingWrites : maxInFlightWrites;

        if (pendingWrites < limit) continue;

        const cap = waitForWriteCapacity(limit);

        try {
          if (inFlight.size === 0 || inputDone || isBackpressuredLookaheadFull()) {
            const waited = await raceAbort(cap.promise, signal);

            if (waited === "aborted" || signal?.aborted) {
              void iterator.return?.().catch(() => {});
              break;
            }
          } else {
            // While a request is in flight and outbound writes are backed up, keep pulling
            // bounded lookahead chunks through the single ordered framer so cancellations
            // fire immediately even after a large earlier burst chunk.
            const raced = await raceAbort(
              Promise.race([
                cap.promise.then(() => "capacity" as const),
                startPull().then(() => "chunk" as const),
              ]),
              signal,
            );

            if (raced === "aborted" || signal?.aborted) {
              void iterator.return?.().catch(() => {});
              break;
            }

            if (raced === "chunk") {
              const step = takePulledStep();

              if (step !== undefined) {
                pullingUnderBackpressure = true;

                try {
                  if (step.done) {
                    flushInputEof();
                  } else {
                    feedChunk(step.value);
                  }
                } finally {
                  pullingUnderBackpressure = false;
                }
              }
            }
          }
        } finally {
          cap.cancel();
        }

        continue;
      }

      // No buffered frames waiting: only pause before reading when nothing is in flight to cancel.
      if (inFlight.size === 0 && pendingWrites >= maxPendingWrites) {
        const cap = waitForWriteCapacity(maxPendingWrites);

        try {
          const waited = await raceAbort(cap.promise, signal);

          if (waited === "aborted" || signal?.aborted) {
            void iterator.return?.().catch(() => {});
            break;
          }
        } finally {
          cap.cancel();
        }
      }

      const pulled = await raceAbort(startPull(), signal);

      if (pulled === "aborted" || signal?.aborted) {
        void iterator.return?.().catch(() => {});
        break;
      }

      const step = takePulledStep() ?? pulled;
      pullingUnderBackpressure =
        pendingWrites >= (inFlight.size === 0 ? maxPendingWrites : maxInFlightWrites);

      try {
        if (step.done) {
          flushInputEof();
          continue;
        }

        feedChunk(step.value);
      } finally {
        pullingUnderBackpressure = false;
      }
    }
  } catch (error) {
    stopController.abort();
    throw error;
  } finally {
    if (!signal?.aborted) {
      flushInputEof();
      drainPendingFrames();
    }

    const drainAll = async () => {
      while (inFlight.size > 0 || queue.length > 0) {
        if (inFlight.size === 0) {
          if (signal.aborted) break;
          pump();

          if (inFlight.size === 0) break;
        }

        await Promise.all(inFlight);
      }

      await writeChain;
    };

    const waitGrace = () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150);
        timer.unref?.();
      });

    // Race drain against abort whether abort occurred before, during, or after stdin EOF.
    if (signal.aborted) {
      await Promise.race([drainAll(), waitGrace()]);
    } else {
      const raced = await raceAbort(drainAll(), signal);

      if (raced === "aborted") await Promise.race([drainAll(), waitGrace()]);
    }

    signal.removeEventListener("abort", onSignalAbort);
    externalSignal?.removeEventListener("abort", onExternalAbort);

    if (!options.write) {
      process.stdout.removeListener("close", onStdoutClosed);
      process.stdout.removeListener("error", onStdoutClosed);
    }
  }
}
