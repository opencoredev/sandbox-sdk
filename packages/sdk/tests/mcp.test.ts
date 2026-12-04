import { describe, expect, test } from "vitest";
import { z } from "zod";
import { connectSandbox, createSandbox, SandboxError, type Sandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import {
  createSandboxMcpServer,
  jsonRpcErrorCodes,
  serveMcpStdio,
  supportedProtocolVersions,
  type McpResponse,
  type SandboxMcpServer,
} from "../src/mcp.js";
import { allToolNames, parseToolInput, toolJsonSchemas, type ToolName } from "../src/tool-core.js";
import { toolSchemas } from "../src/tools.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../src/shared/json.js";
import { isNumber, isString } from "../src/shared/narrow.js";
import { secretRecoveryCommand } from "../src/run.js";
import { shellProvider } from "./shell-provider.js";

async function initServer(server: SandboxMcpServer, protocolVersion = "2025-06-18"): Promise<void> {
  await server.handle({
    jsonrpc: "2.0",
    id: "test-init",
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
}

function expectObject(value: McpResponse | JsonValue | undefined): JsonObject {
  if (!isJsonObject(value)) throw new Error(`Expected JSON object, got ${JSON.stringify(value)}`);

  return value;
}

function expectObjectArray(value: McpResponse | JsonValue | undefined): JsonObject[] {
  if (!Array.isArray(value)) throw new Error(`Expected JSON array, got ${JSON.stringify(value)}`);

  return value.map((entry) => expectObject(entry));
}

describe("@opencoredev/sandbox-sdk/mcp", () => {
  test("fails closed for foreign sandbox handles", () => {
    // SAFETY: intentionally passing an unregistered object to verify fail-closed rejection.
    const fakeBox = {} as Sandbox;

    expect(() => createSandboxMcpServer(fakeBox)).toThrow(SandboxError);
  });

  test("handles initialize, ping, tools/list, and tools/call with secret redaction and typed isError", async () => {
    const secret = "sk_live_mcp_secret_token_998877";
    await using box = await createSandbox(memory(), { secrets: { API_KEY: secret } });

    const server = createSandboxMcpServer(box, {
      allow: ["run", "write_file", "read_file", "edit_file", "list_files", "search"],
      beforeRun: (command) => !command.includes("blocked"),
    });

    const init = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    );

    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "sandbox-sdk" },
    });

    const ping = expectObject(await server.handle({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect(ping.result).toEqual({});

    const listed = expectObject(
      await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    );

    const tools = expectObjectArray(expectObject(listed.result).tools);

    expect(tools.map((entry) => entry.name)).toEqual([
      "run",
      "write_file",
      "read_file",
      "edit_file",
      "list_files",
      "search",
    ]);

    // Write and read a file containing a secret; read_file must redact it.
    const writeRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "write_file",
          arguments: { path: "note.txt", content: `key=${secret}\n` },
        },
      }),
    );

    expect(expectObject(writeRes.result).isError).toBe(false);

    const readRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: "note.txt" } },
      }),
    );

    const readResult = expectObject(readRes.result);
    const readContent = expectObjectArray(readResult.content);
    const firstText = readContent[0]?.text;
    const readText = isString(firstText) ? firstText : "";
    expect(readResult.isError).toBe(false);
    expect(readText).not.toContain(secret);
    expect(readText).toContain("[REDACTED]");

    // Failing command sets typed isError: true.
    const failRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "run", arguments: { command: "exit 4" } },
      }),
    );

    expect(expectObject(failRes.result).isError).toBe(true);

    // beforeRun denial sets isError: true.
    const deniedRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "run", arguments: { command: "echo blocked" } },
      }),
    );

    expect(expectObject(deniedRes.result).isError).toBe(true);

    // Path traversal outside root sets isError: true.
    const escapeRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: "../etc/passwd" } },
      }),
    );

    expect(expectObject(escapeRes.result).isError).toBe(true);

    // Unknown tool returns JSON-RPC invalidParams (-32602).
    const unknownRes = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "not_a_tool", arguments: {} },
      }),
    );

    expect(expectObject(unknownRes.error).code).toBe(jsonRpcErrorCodes.invalidParams);

    // Notifications produce no response.
    expect(
      await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined();
  });

  test("version-gates JSON-RPC batching (rejected on 2025-06-18, allowed on 2025-03-26)", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);

    // Default / 2025-06-18 rejects batching.
    const rejected = expectObject(await server.handle([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(expectObject(rejected.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

    // Negotiating 2025-03-26 enables batching.
    const init = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    );

    expect(expectObject(init.result).protocolVersion).toBe("2025-03-26");
    expect(supportedProtocolVersions).toContain("2025-03-26");

    const batch = expectObjectArray(
      await server.handle([
        { jsonrpc: "2.0", id: 3, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 4, method: "ping" },
      ]),
    );

    expect(batch.map((entry) => entry.id)).toEqual([3, 4]);
  });

  test("serveMcpStdio enforces maxMessageBytes before buffering and processes cancellation when queue is full", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(server);
    const out: JsonObject[] = [];

    async function* chunks() {
      // Oversized line split across chunks without a newline must error without buffering all of it.
      yield `${"x".repeat(80)}`;
      yield `${"y".repeat(80)}\n`;

      // Valid ping after oversized discard recovers cleanly.
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "ok", method: "ping" })}\n`;

      // Let ping drain the single in-flight slot before saturating it with the slow call.
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Fill maxInFlight=1 and maxQueued=0 with a long sleep, then cancel it while queue is full.
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "slow",
        method: "tools/call",
        params: { name: "run", arguments: { command: "sleep 5" } },
      })}\n`;

      // Give the slow request a tick to enter inFlight.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Another request while queue is full gets serverBusy (-32000).
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "busy", method: "ping" })}\n`;

      // Cancellation MUST still be accepted even though queue is full.
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "slow" },
      })}\n`;
    }

    await serveMcpStdio(server, {
      input: chunks(),
      write: (line) => {
        const parsed: JsonValue = JSON.parse(line);
        out.push(expectObject(parsed));
      },
      maxMessageBytes: 128,
      maxInFlight: 1,
      maxQueued: 0,
    });

    const errorCodes = out.flatMap((msg) => (msg.error ? [expectObject(msg.error).code] : []));
    expect(errorCodes).toContain(jsonRpcErrorCodes.invalidRequest);
    expect(errorCodes).toContain(jsonRpcErrorCodes.serverBusy);

    expect(out.some((msg) => msg.id === "ok" && msg.result !== undefined)).toBe(true);
    // Cancelled request drops its response.
    expect(out.some((msg) => msg.id === "slow")).toBe(false);
  });

  test("parseToolInput matches Zod toolSchemas strictly across valid and invalid fixtures", () => {
    const cases: readonly { tool: ToolName; input: JsonValue; valid: boolean }[] = [
      { tool: "run", input: { command: "echo hi", cwd: ".", timeoutMs: 1000 }, valid: true },
      { tool: "run", input: { command: "echo hi", extra: true }, valid: false },
      { tool: "run", input: { command: "echo hi", timeoutMs: 0 }, valid: false },
      { tool: "run", input: { command: "echo hi", timeoutMs: 1.5 }, valid: false },
      { tool: "read_file", input: { path: "a.txt", offset: 0, limit: 10 }, valid: true },
      { tool: "read_file", input: { path: "a.txt", offset: -1 }, valid: false },
      { tool: "read_file", input: { path: "a.txt", limit: 0 }, valid: false },
      { tool: "write_file", input: { path: "a.txt", content: "" }, valid: true },
      { tool: "write_file", input: { path: "a.txt" }, valid: false },
      { tool: "edit_file", input: { path: "a.txt", find: "a", replace: "b" }, valid: true },
      { tool: "edit_file", input: { path: "a.txt", find: "", replace: "b" }, valid: false },
      {
        tool: "start_process",
        input: { name: "web_1", command: "node s.js", port: 3000 },
        valid: true,
      },
      {
        tool: "start_process",
        input: { name: "bad name!", command: "node s.js" },
        valid: false,
      },
      {
        tool: "start_process",
        input: { name: "web", command: "node s.js", port: 70000 },
        valid: false,
      },
      { tool: "process_logs", input: { name: "web", cursor: "0" }, valid: true },
      { tool: "stop_process", input: { name: "web" }, valid: true },
      { tool: "search", input: { query: "foo", path: ".", glob: "*.ts" }, valid: true },
      { tool: "list_files", input: {}, valid: true },
      { tool: "changes", input: {}, valid: true },
      { tool: "changes", input: { extra: 1 }, valid: false },
      { tool: "preview", input: { port: 3000, path: "/health" }, valid: true },
      { tool: "preview", input: { port: 0 }, valid: false },
    ];

    for (const item of cases) {
      const zodOk = toolSchemas[item.tool].safeParse(item.input).success;
      let coreOk = true;

      try {
        parseToolInput(item.tool, item.input);
      } catch {
        coreOk = false;
      }

      expect(zodOk).toBe(item.valid);
      expect(coreOk).toBe(item.valid);
    }
  });

  test("does not echo secret-bearing unknown methods/tools, rejects 2024-11-05 batches and ID-only objects, and handles rejecting async onEvent", async () => {
    const secret = "sk_live_mcp_protocol_secret_776655";
    const unhandled: string[] = [];

    const onUnhandled = () => {
      unhandled.push("unhandled");
    };

    process.on("unhandledRejection", onUnhandled);

    try {
      await using box = await createSandbox(memory(), { secrets: { API: secret } });

      const server = createSandboxMcpServer(box, {
        onEvent: () => Promise.reject(new Error("async observer boom")),
      });

      // Unknown method must return fixed diagnostic string, never echoing secrets (#12).
      const badMethod = expectObject(
        await server.handle({ jsonrpc: "2.0", id: 1, method: `bad_${secret}` }),
      );

      expect(expectObject(badMethod.error)).toEqual({
        code: jsonRpcErrorCodes.methodNotFound,
        message: "Method not found",
      });

      // ID-only object without method/result/error returns -32600 Invalid Request (#24).
      const idOnly = expectObject(await server.handle({ jsonrpc: "2.0", id: 3 }));
      expect(expectObject(idOnly.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

      // Valid client response (with result or error) is silently ignored (#24).
      expect(await server.handle({ jsonrpc: "2.0", id: 4, result: {} })).toBeUndefined();

      // MCP 2024-11-05 rejects JSON-RPC batches (#23).
      const init2024 = expectObject(
        await server.handle({
          jsonrpc: "2.0",
          id: 5,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        }),
      );

      expect(expectObject(init2024.result).protocolVersion).toBe("2024-11-05");

      // Unknown tool after initialization must return fixed diagnostic string, never echoing secrets.
      const badTool = expectObject(
        await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: `tool_${secret}`, arguments: {} },
        }),
      );

      expect(expectObject(badTool.error)).toEqual({
        code: jsonRpcErrorCodes.invalidParams,
        message: "Unknown tool",
      });

      const batch2024 = expectObject(
        await server.handle([{ jsonrpc: "2.0", id: 6, method: "ping" }]),
      );

      expect(expectObject(batch2024.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

      // Async rejecting onEvent must NOT trigger unhandledRejection (#26).
      const runOk = expectObject(
        await server.handle({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "run", arguments: { command: "echo safe" } },
        }),
      );

      expect(expectObject(runOk.result).isError).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("serveMcpStdio enforces per-member batch concurrency/cancellation, backpressure, empty batch errors, surrogate pairs, and signal abort", async () => {
    await using box = await createSandbox(memory());
    let activeRuns = 0;
    let maxConcurrentRuns = 0;

    const server = createSandboxMcpServer(box, {
      allow: ["run", "start_process", "stop_process"],
      beforeRun: async () => {
        activeRuns++;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
        await new Promise((resolve) => setTimeout(resolve, 35));
        activeRuns--;

        return true;
      },
    });

    const outputs: JsonValue[] = [];

    // 1. Batch concurrency obeys maxInFlight=1, empty batch returns -32600, split surrogate pair passes exact maxMessageBytes (#20, #24, #25).
    const emojiPing = `${JSON.stringify({ jsonrpc: "2.0", id: "😀", method: "ping" })}\n`;
    const exactBytes = Buffer.byteLength(emojiPing.slice(0, -1), "utf8");
    const emojiAt = emojiPing.indexOf("\uD83D");

    async function* batchStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } })}\n`;
      // Empty batch must return -32600 on stdio (#24).
      yield "[]\n";
      // Split surrogate pair right between high and low surrogate at exact byte limit (#25).
      yield emojiPing.slice(0, emojiAt + 1);
      yield emojiPing.slice(emojiAt + 1);
      // Two tool calls in one 2025-03-26 batch under maxInFlight: 1 must run serially (#20).
      yield `${JSON.stringify([
        {
          jsonrpc: "2.0",
          id: "b1",
          method: "tools/call",
          params: { name: "run", arguments: { command: "echo 1" } },
        },
        {
          jsonrpc: "2.0",
          id: "b2",
          method: "tools/call",
          params: { name: "run", arguments: { command: "echo 2" } },
        },
      ])}\n`;
    }

    let writeDelayObserved = false;

    await serveMcpStdio(server, {
      input: batchStream(),
      write: async (line) => {
        // Output backpressure delays slot release (#21).
        await new Promise((resolve) => setTimeout(resolve, 10));
        writeDelayObserved = true;
        outputs.push(JSON.parse(line));
      },
      maxMessageBytes: exactBytes + 512,
      maxInFlight: 1,
      maxQueued: 8,
    });

    expect(writeDelayObserved).toBe(true);
    expect(maxConcurrentRuns).toBe(1);
    // Empty batch produced -32600 error.
    expect(
      outputs.some(
        (m) =>
          isJsonObject(m) &&
          m.id === null &&
          isJsonObject(m.error) &&
          m.error.code === jsonRpcErrorCodes.invalidRequest,
      ),
    ).toBe(true);
    // Split surrogate pair succeeded without -32600.
    expect(outputs.some((m) => isJsonObject(m) && m.id === "😀" && m.result !== undefined)).toBe(
      true,
    );
    // Batch produced array response with both b1 and b2.
    const batchResp = outputs.find((m) => Array.isArray(m));
    expect(Array.isArray(batchResp)).toBe(true);

    // Separate exact-limit surrogate check: maxMessageBytes === exact UTF-8 byte length of emojiPing (#25).
    const exactOut: JsonValue[] = [];
    const exactServer = createSandboxMcpServer(box);

    async function* exactEmojiStream() {
      yield emojiPing.slice(0, emojiAt + 1);
      yield emojiPing.slice(emojiAt + 1);
    }

    await serveMcpStdio(exactServer, {
      input: exactEmojiStream(),
      write: (line) => {
        exactOut.push(JSON.parse(line));
      },
      maxMessageBytes: exactBytes,
    });

    expect(exactOut).toEqual([{ jsonrpc: "2.0", id: "😀", result: {} }]);

    // 2. Per-member batch cancellation (#22) + signal abort while stdin stays open (#15).
    const abortController = new AbortController();
    const cancelOut: JsonValue[] = [];
    const cancelServer = createSandboxMcpServer(box, { allow: ["run"] });

    async function* hangingStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "i", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } })}\n`;
      yield `${JSON.stringify([
        {
          jsonrpc: "2.0",
          id: "c-slow",
          method: "tools/call",
          params: { name: "run", arguments: { command: "sleep 5" } },
        },
        { jsonrpc: "2.0", id: "c-fast", method: "ping" },
      ])}\n`;
      await new Promise((resolve) => setTimeout(resolve, 25));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "c-slow" } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 40));
      abortController.abort();
      // Keep stream open forever unless signal breaks out cleanly (#15).
      await new Promise(() => {});
    }

    await serveMcpStdio(cancelServer, {
      input: hangingStream(),
      write: (line) => {
        cancelOut.push(JSON.parse(line));
      },
      maxInFlight: 2,
      maxQueued: 4,
      signal: abortController.signal,
    });

    const batchReply = cancelOut.find((m) => Array.isArray(m));
    expect(batchReply).toEqual([{ jsonrpc: "2.0", id: "c-fast", result: {} }]);
  });

  test("enforces strict initialize validation, silent full-queue notifications, same-batch cancellation, nested batch rejection, bounded rejection backpressure, rejecting writer safety, abort under blocked writer, and incumbent process protection", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run", "start_process", "stop_process"] });

    // #18: initialize without required fields returns -32602 Invalid params.
    const badInit1 = expectObject(
      await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    );

    expect(expectObject(badInit1.error).code).toBe(jsonRpcErrorCodes.invalidParams);

    const badInit2 = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {} },
      }),
    );

    expect(expectObject(badInit2.error).code).toBe(jsonRpcErrorCodes.invalidParams);

    // #15: invalid client response objects (both result & error, or malformed error) get -32600.
    const badResp = expectObject(
      await server.handle({ jsonrpc: "2.0", id: 3, result: {}, error: { code: -1, message: "x" } }),
    );

    expect(expectObject(badResp.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

    // #14: Full queue must NOT send busy replies to notifications or valid client responses.
    const busyOut: JsonValue[] = [];
    const busyServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(busyServer);

    async function* overloadStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.15" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      // Notification & client response during full queue must produce ZERO replies.
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`;
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} })}\n`;
    }

    await serveMcpStdio(busyServer, {
      input: overloadStream(),
      write: (line) => {
        busyOut.push(JSON.parse(line));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(busyOut).toHaveLength(1);
    expect(isJsonObject(busyOut[0]) && busyOut[0].id === "slow").toBe(true);

    // #15 & #16: Same-batch cancellation cancels earlier member before it runs; nested array gets -32600.
    let ranCancelled = false;

    const batchServer = createSandboxMcpServer(box, {
      allow: ["run"],
      beforeRun: (cmd) => {
        if (cmd.includes("should-not-run")) ranCancelled = true;

        return true;
      },
    });

    const batchOut: JsonValue[] = [];

    async function* marchBatchStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`;
      yield `${JSON.stringify([
        {
          jsonrpc: "2.0",
          id: "x1",
          method: "tools/call",
          params: { name: "run", arguments: { command: "echo should-not-run" } },
        },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "x1" } },
        [{ jsonrpc: "2.0", id: "nested", method: "ping" }],
        { jsonrpc: "2.0", id: "x2", method: "ping" },
      ])}\n`;
    }

    await serveMcpStdio(batchServer, {
      input: marchBatchStream(),
      write: (line) => {
        batchOut.push(JSON.parse(line));
      },
      maxInFlight: 2,
      maxQueued: 4,
    });

    expect(ranCancelled).toBe(false);
    const batchArr = expectObjectArray(batchOut.find((entry) => Array.isArray(entry)));
    // x1 was cancelled in-frame, nested array returned -32600, x2 returned ping result.
    expect(batchArr).toHaveLength(2);
    expect(expectObject(batchArr[0]?.error).code).toBe(jsonRpcErrorCodes.invalidRequest);
    expect(batchArr[1]).toEqual({ jsonrpc: "2.0", id: "x2", result: {} });

    // #11 & #12: Stalled writer bounds queued rejection frames and abort exits promptly without hanging.
    let writeCalls = 0;
    let releaseWriter!: () => void;

    const blockedWrite = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });

    const stalledAbort = new AbortController();

    async function* floodStream() {
      for (let i = 0; i < 20; i++) yield "not-json\n";
      await new Promise(() => {});
    }

    const servePromise = serveMcpStdio(createSandboxMcpServer(box), {
      input: floodStream(),
      write: async () => {
        writeCalls++;
        await blockedWrite;
      },
      maxInFlight: 1,
      maxQueued: 1,
      signal: stalledAbort.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    // Must not enqueue all 20 parse errors; bounded by maxInFlight + maxQueued (= 2).
    expect(writeCalls).toBeLessThanOrEqual(2);
    stalledAbort.abort();
    // Must resolve promptly (~150ms grace) even while blockedWrite is still unresolved (#12).
    await servePromise;
    releaseWriter();

    // #13: Rejecting async writer must NOT trigger unhandledRejection.
    const unhandled: string[] = [];

    const onUnhandled = () => {
      unhandled.push("unhandled");
    };

    process.on("unhandledRejection", onUnhandled);

    try {
      async function* onePing() {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      await serveMcpStdio(createSandboxMcpServer(box), {
        input: onePing(),
        write: async () => Promise.reject(new Error("broken pipe")),
      });

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // #17: Cancelling a duplicate start_process must NOT stop an already-running incumbent process.
    await initServer(server);
    const incumbent = await box.start("sleep 5", { name: "keep-alive" });
    const dupController = new AbortController();

    const dupPromise = server.handle(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "start_process", arguments: { name: "keep-alive", command: "sleep 5" } },
      },
      { signal: dupController.signal },
    );

    dupController.abort();
    await dupPromise;
    expect((await box.processes()).find((p) => p.name === "keep-alive")?.status).toBe("running");
    await incumbent.stop();

    // Abort AFTER stdin has already closed while draining a blocked writer must still exit promptly.
    let releaseAfterEof!: () => void;

    const blockedAfterEof = new Promise<void>((resolve) => {
      releaseAfterEof = resolve;
    });

    const afterEofAbort = new AbortController();

    async function* closingStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
    }

    const eofServe = serveMcpStdio(createSandboxMcpServer(box), {
      input: closingStream(),
      write: async () => {
        await blockedAfterEof;
      },
      signal: afterEofAbort.signal,
    });

    // Wait until stdin has closed and drain is blocked on writeChain, then abort.
    await new Promise((resolve) => setTimeout(resolve, 25));
    afterEofAbort.abort();
    await eofServe;
    releaseAfterEof();

    // Concurrent start_process calls for the same name: cancelling the loser never stops the winner.
    const loserAbort = new AbortController();

    const winnerPromise = server.handle({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "start_process", arguments: { name: "race-proc", command: "sleep 5" } },
    });

    const loserPromise = server.handle(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "start_process", arguments: { name: "race-proc", command: "sleep 5" } },
      },
      { signal: loserAbort.signal },
    );

    loserAbort.abort();
    const [winnerRes] = await Promise.all([winnerPromise, loserPromise]);
    expect(expectObject(expectObject(winnerRes).result).isError).toBe(false);
    expect((await box.processes()).find((p) => p.name === "race-proc")?.status).toBe("running");
    await box.process("race-proc").stop();
  });

  test("delivers all 70 burst pings in one chunk without dropping replies", async () => {
    await using box = await createSandbox(memory());
    const burstOut: JsonObject[] = [];

    async function* seventyPings() {
      const lines = Array.from({ length: 70 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: idx + 1, method: "ping" }),
      );

      yield `${lines.join("\n")}\n`;
    }

    await serveMcpStdio(createSandboxMcpServer(box), {
      input: seventyPings(),
      write: (line) => {
        burstOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    const ids = burstOut
      .flatMap((entry) => (isNumber(entry.id) ? [entry.id] : []))
      .sort((a, b) => a - b);

    expect(ids).toEqual(Array.from({ length: 70 }, (_, idx) => idx + 1));
  });

  test("reads cancellation in a later chunk while a busy reply holds the writer", async () => {
    await using box = await createSandbox(memory());
    let releaseBusyWrite!: () => void;

    const busyGate = new Promise<void>((resolve) => {
      releaseBusyWrite = resolve;
    });

    const cancelGateOut: JsonObject[] = [];

    async function* heldCancelStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "busy", method: "ping" })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseBusyWrite();
    }

    const heldCancelServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(heldCancelServer);

    await serveMcpStdio(heldCancelServer, {
      input: heldCancelStream(),
      write: async (line) => {
        await busyGate;
        cancelGateOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(cancelGateOut.some((m) => m.id === "busy")).toBe(true);
    expect(cancelGateOut.some((m) => m.id === "slow")).toBe(false);
  });

  test("rejects ID-bearing cancellation requests and ignores malformed non-string cancellation reasons", async () => {
    await using box = await createSandbox(memory());
    const invalidCancelOut: JsonObject[] = [];

    async function* badCancelStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "bad-c", method: "notifications/cancelled", params: { requestId: 1 } })}\n`;
    }

    await serveMcpStdio(createSandboxMcpServer(box), {
      input: badCancelStream(),
      write: (line) => {
        invalidCancelOut.push(expectObject(JSON.parse(line)));
      },
    });

    expect(invalidCancelOut).toHaveLength(1);
    expect(invalidCancelOut[0]?.id).toBe("bad-c");
    expect(expectObject(invalidCancelOut[0]?.error).code).toBe(jsonRpcErrorCodes.methodNotFound);

    // Numeric reason violates MCP cancellation schema and must NOT cancel a running request.
    const badReasonOut: JsonObject[] = [];

    async function* numericReasonStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "keep-me", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.1 && echo kept" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "keep-me", reason: 42 } })}\n`;
    }

    const badReasonServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(badReasonServer);

    await serveMcpStdio(badReasonServer, {
      input: numericReasonStream(),
      write: (line) => {
        badReasonOut.push(expectObject(JSON.parse(line)));
      },
    });

    const kept = badReasonOut.find((entry) => entry.id === "keep-me");
    expect(kept).toMatchObject({ jsonrpc: "2.0", id: "keep-me" });
    expect(expectObject(kept?.result).isError).toBe(false);
  });

  test("preserves live request controllers when a 2025-03-26 batch includes a client response with the same ID", async () => {
    await using box = await createSandbox(memory());
    const liveOut: JsonValue[] = [];

    async function* collisionStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`;
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "live-1", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield `${JSON.stringify([
        { jsonrpc: "2.0", id: "live-1", result: {} },
        { jsonrpc: "2.0", id: "p", method: "ping" },
      ])}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "live-1" } })}\n`;
    }

    await serveMcpStdio(createSandboxMcpServer(box, { allow: ["run"] }), {
      input: collisionStream(),
      write: (line) => {
        liveOut.push(JSON.parse(line));
      },
      maxInFlight: 2,
      maxQueued: 4,
    });

    expect(liveOut.some((m) => isJsonObject(m) && m.id === "live-1")).toBe(false);
  });

  test("does not mutate file when write_file is cancelled during an in-flight stat check", async () => {
    const base = memory();
    let releaseStat!: () => void;
    let enteredStat!: () => void;

    const statEntered = new Promise<void>((resolve) => {
      enteredStat = resolve;
    });

    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });

    const gatedProvider: Provider = {
      ...base,
      files: {
        ...base.files,
        stat: async (id, path) => {
          if (path === "/workspace/gated-cancel.txt") {
            enteredStat();
            await statGate;
          }

          return base.files.stat(id, path);
        },
      },
    };

    await using box = await createSandbox(gatedProvider);
    const writeAbort = new AbortController();
    const writeServer = createSandboxMcpServer(box, { allow: ["write_file"] });
    await initServer(writeServer);

    const pending = writeServer.handle(
      {
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: { name: "write_file", arguments: { path: "gated-cancel.txt", content: "nope" } },
      },
      { signal: writeAbort.signal },
    );

    await statEntered;
    writeAbort.abort();
    releaseStat();

    const writeRes = expectObject(await pending);
    expect(expectObject(writeRes.result).isError).toBe(true);
    expect(await box.files.exists("gated-cancel.txt")).toBe(false);
  });

  test("cancelled start_process stops its launched process when preview rejects with unavailable", async () => {
    const base = memory();
    let enteredPreview!: () => void;
    let releasePreview!: () => void;

    const previewEntered = new Promise<void>((resolve) => {
      enteredPreview = resolve;
    });

    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });

    const gatedPreviewProvider: Provider = {
      ...base,
      previewMode: undefined,
      previewUrl: async () => {
        enteredPreview();
        await previewGate;
        throw new SandboxError("preview backend unavailable", { code: "unavailable" });
      },
    };

    await using box = await createSandbox(gatedPreviewProvider);
    const server = createSandboxMcpServer(box, { allow: ["start_process"] });
    await initServer(server);
    const ac = new AbortController();

    const pending = server.handle(
      {
        jsonrpc: "2.0",
        id: 60,
        method: "tools/call",
        params: {
          name: "start_process",
          arguments: { name: "unavail-svc", command: "sleep 30", port: 8080 },
        },
      },
      { signal: ac.signal },
    );

    await previewEntered;
    ac.abort();
    releasePreview();

    const res = expectObject(await pending);
    expect(expectObject(res.result).isError).toBe(true);
    const procs = await box.processes();
    const proc = procs.find((entry) => entry.name === "unavail-svc");
    expect(proc?.status).not.toBe("running");
  });

  test("cancelled start_process does not stop a replacement started after the original process exited", async () => {
    const base = await shellProvider();
    let enteredPreview!: () => void;
    let releasePreview!: () => void;
    let previewCalls = 0;

    const previewEntered = new Promise<void>((resolve) => {
      enteredPreview = resolve;
    });

    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });

    const gatedProvider: Provider = {
      ...base,
      previewMode: undefined,
      previewUrl: async (id, port) => {
        previewCalls++;

        if (previewCalls === 1) {
          enteredPreview();
          await previewGate;
          throw new SandboxError("not ready yet", { code: "port_not_ready" });
        }

        return base.previewUrl(id, port);
      },
    };

    await using box = await createSandbox(gatedProvider);
    const server = createSandboxMcpServer(box, { allow: ["start_process"] });
    await initServer(server);
    const ac = new AbortController();

    // First launch stays alive until previewUrl() is held open, then exits deterministically.
    const first = server.handle(
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: {
          name: "start_process",
          arguments: {
            name: "gen-svc",
            command: "while [ ! -f gen-svc-exit ]; do sleep 0.02; done",
            port: 8081,
          },
        },
      },
      { signal: ac.signal },
    );

    await previewEntered;
    await box.files.write("/workspace/gen-svc-exit", "1");

    // Wait until the first process writes its exit file on its own.
    const deadline = Date.now() + 3000;

    while (Date.now() < deadline) {
      const current = (await box.processes()).find((entry) => entry.name === "gen-svc");

      if (current && current.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // A replacement starts cleanly under the same name.
    const replacement = await box.start("sleep 30", { name: "gen-svc" });
    expect(replacement.status).toBe("running");

    // Now cancel the first call and unblock its preview gate.
    ac.abort();
    releasePreview();
    await first;

    // The replacement process AND its in-memory handle state MUST still be running & ready.
    expect(replacement.status).toBe("running");
    expect(replacement.ready).toBe(true);
    const running = (await box.processes()).find((entry) => entry.name === "gen-svc");
    expect(running?.status).toBe("running");
    await replacement.stop();
  });

  test("processes cancellation in chunk 3 even after 17 busy pings fill the write window under a held writer", async () => {
    await using box = await createSandbox(memory());
    let releaseWriter!: () => void;

    const writerGate = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });

    const out: JsonObject[] = [];
    let chunk3Yielded = false;

    async function* filledWriteQueueStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Fill the entire in-flight write window with 17 busy pings while stdout is held.
      const pings = Array.from({ length: 17 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `p-${idx + 1}`, method: "ping" }),
      );

      yield `${pings.join("\n")}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      chunk3Yielded = true;
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseWriter();
    }

    const filledServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(filledServer);

    await serveMcpStdio(filledServer, {
      input: filledWriteQueueStream(),
      write: async (line) => {
        await writerGate;
        out.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(chunk3Yielded).toBe(true);
    expect(out.some((entry) => entry.id === "slow")).toBe(false);
    expect(out.filter((entry) => isString(entry.id) && entry.id.startsWith("p-"))).toHaveLength(17);
  });

  test("handles same-chunk cancellation past write cap, oversized cancellation rejection, and split EOF cancellation under held writer", async () => {
    await using box = await createSandbox(memory());

    // 1) Same chunk carries 20 pings AND the cancellation (no subsequent chunk arrives while writer is held).
    let releaseSameChunk!: () => void;

    const sameChunkGate = new Promise<void>((resolve) => {
      releaseSameChunk = resolve;
    });

    const sameChunkOut: JsonObject[] = [];

    async function* sameChunkStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow-same", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));

      const burst = Array.from({ length: 20 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `sc-${idx + 1}`, method: "ping" }),
      );

      burst.push(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "slow-same" },
        }),
      );

      yield `${burst.join("\n")}\n`;
      await new Promise((resolve) => setTimeout(resolve, 40));
      releaseSameChunk();
    }

    const sameChunkServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(sameChunkServer);

    await serveMcpStdio(sameChunkServer, {
      input: sameChunkStream(),
      write: async (line) => {
        await sameChunkGate;
        sameChunkOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(sameChunkOut.some((entry) => entry.id === "slow-same")).toBe(false);
    expect(
      sameChunkOut.filter((entry) => isString(entry.id) && entry.id.startsWith("sc-")),
    ).toHaveLength(20);

    // 2) Oversized cancellation (> maxMessageBytes) arriving while writer is held must be rejected, not executed.
    let releaseOver!: () => void;

    const overGate = new Promise<void>((resolve) => {
      releaseOver = resolve;
    });

    const overOut: JsonObject[] = [];

    async function* oversizedCancelStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "keep-over", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.08 && echo kept" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      const pings = Array.from({ length: 17 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `ov-${idx + 1}`, method: "ping" }),
      );

      yield `${pings.join("\n")}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "keep-over", reason: "x".repeat(400) } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 120));
      releaseOver();
    }

    const overServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(overServer);

    await serveMcpStdio(overServer, {
      input: oversizedCancelStream(),
      write: async (line) => {
        await overGate;
        overOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
      maxMessageBytes: 256,
    });

    expect(overOut.some((entry) => entry.id === "keep-over")).toBe(true);
    expect(
      overOut.some(
        (entry) =>
          isJsonObject(entry.error) &&
          isString(entry.error.message) &&
          entry.error.message.includes("maxMessageBytes"),
      ),
    ).toBe(true);

    // 3) Split cancellation without trailing newline at EOF aborts live request while writer stays held.
    let releaseSplit!: () => void;

    const splitGate = new Promise<void>((resolve) => {
      releaseSplit = resolve;
    });

    const splitOut: JsonObject[] = [];

    async function* splitEofStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow-eof", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));

      const pings = Array.from({ length: 17 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `se-${idx + 1}`, method: "ping" }),
      );

      yield `${pings.join("\n")}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      const fullCancel = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "slow-eof" },
      });

      yield fullCancel.slice(0, 28);
      await new Promise((resolve) => setTimeout(resolve, 10));
      // No trailing newline before EOF.
      yield fullCancel.slice(28);
      setTimeout(() => releaseSplit(), 40);
    }

    const splitServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(splitServer);

    await serveMcpStdio(splitServer, {
      input: splitEofStream(),
      write: async (line) => {
        await splitGate;
        splitOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(splitOut.some((entry) => entry.id === "slow-eof")).toBe(false);
    expect(
      splitOut.filter((entry) => isString(entry.id) && entry.id.startsWith("se-")),
    ).toHaveLength(17);
  });

  test("cancelled start stops its native process even when post-launch exit stat rejects with unavailable", async () => {
    const base = memory();
    let enteredExitStat!: () => void;
    let releaseExitStat!: () => void;
    let started = false;
    let statTripped = false;
    let stopCalls = 0;

    const exitStatEntered = new Promise<void>((resolve) => {
      enteredExitStat = resolve;
    });

    const exitStatGate = new Promise<void>((resolve) => {
      releaseExitStat = resolve;
    });

    const baseStartProcess = base.startProcess;

    const flakyStatProvider: Provider = {
      ...base,
      startProcess: baseStartProcess
        ? async (id, opts) => {
            const hook = await baseStartProcess(id, opts);
            started = true;

            return {
              ...hook,
              stop: async (stopOpts) => {
                stopCalls++;

                return hook.stop(stopOpts);
              },
            };
          }
        : undefined,
      files: {
        ...base.files,
        stat: async (id, path) => {
          if (started && !statTripped && path.endsWith("/stat-abort-svc/exit")) {
            statTripped = true;
            enteredExitStat();
            await exitStatGate;
            throw new SandboxError("transient stat outage", { code: "unavailable" });
          }

          return base.files.stat(id, path);
        },
      },
    };

    await using box = await createSandbox(flakyStatProvider);
    const ac = new AbortController();

    const pending = box.start("sleep 30", {
      name: "stat-abort-svc",
      ready: { log: /never-printed/ },
      signal: ac.signal,
    });

    await exitStatEntered;
    ac.abort();
    releaseExitStat();

    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(stopCalls).toBe(1);
    const proc = (await box.processes()).find((entry) => entry.name === "stat-abort-svc");
    expect(proc?.status).not.toBe("running");
  });

  test("never drops a chunk that resolves while a capacity race settles, reads cancellation past 21 pings at 128B limit, and bounds oversized backlog", async () => {
    await using box = await createSandbox(memory());

    // 1) Finding 1: chunk resolving right after writer unblocks during capacity race must not be dropped.
    let releaseFirstWrite!: () => void;

    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });

    let pull20Started!: () => void;

    const pull20Ready = new Promise<void>((resolve) => {
      pull20Started = resolve;
    });

    let releasePull20!: () => void;

    const pull20Gate = new Promise<void>((resolve) => {
      releasePull20 = resolve;
    });

    const raceOut: JsonObject[] = [];

    async function* raceInput() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow-r1", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.08" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      const burst = Array.from({ length: 18 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: idx + 1, method: "ping" }),
      );

      yield `${burst.join("\n")}\n`;
      pull20Started();
      await pull20Gate;
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 20, method: "ping" })}\n`;
    }

    const raceServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(raceServer);

    const runRace = serveMcpStdio(raceServer, {
      input: raceInput(),
      write: async (line) => {
        await firstWriteGate;
        raceOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    await pull20Ready;
    releaseFirstWrite();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    releasePull20();
    await runRace;

    expect(raceOut.some((entry) => entry.id === 20)).toBe(true);

    // 2) Finding 2: 34 pings in chunk 2 with maxMessageBytes=128 still reads chunk 3 cancellation while writer is held.
    let releaseSmallCap!: () => void;

    const smallCapGate = new Promise<void>((resolve) => {
      releaseSmallCap = resolve;
    });

    const smallCapOut: JsonObject[] = [];

    async function* smallCapStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "r1", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      const pings = Array.from({ length: 34 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `sp-${idx + 1}`, method: "ping" }),
      );

      yield `${pings.join("\n")}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "r1" } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseSmallCap();
    }

    const smallCapServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(smallCapServer);

    await serveMcpStdio(smallCapServer, {
      input: smallCapStream(),
      write: async (line) => {
        await smallCapGate;
        smallCapOut.push(expectObject(JSON.parse(line)));
      },
      maxInFlight: 1,
      maxQueued: 0,
      maxMessageBytes: 128,
    });

    expect(smallCapOut.some((entry) => entry.id === "r1")).toBe(false);

    // 3) Finding 3: 64 separate oversized lines pause pulling once backlog reaches cap while writer is held.
    let releaseOversized!: () => void;

    const oversizedGate = new Promise<void>((resolve) => {
      releaseOversized = resolve;
    });

    let yieldedOversized = 0;

    async function* sixtyFourOversized() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "r2", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.2" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      for (let i = 0; i < 64; i++) {
        yieldedOversized++;
        yield `${"x".repeat(129)}\n`;
      }
    }

    const oversizedServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(oversizedServer);

    const oversizedRun = serveMcpStdio(oversizedServer, {
      input: sixtyFourOversized(),
      write: async () => {
        await oversizedGate;
      },
      maxInFlight: 1,
      maxQueued: 0,
      maxMessageBytes: 128,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(yieldedOversized).toBeLessThan(64);
    releaseOversized();
    await oversizedRun;

    // 4) Releasing one write at a time preserves 1-for-1 backpressure (pulls +1 per completed write, not +16).
    const writeResolvers: (() => void)[] = [];
    let pulledSlow = 0;

    async function* sixtyFourSeparatePings() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "slow-1for1", method: "tools/call", params: { name: "run", arguments: { command: "sleep 0.4" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      for (let i = 0; i < 64; i++) {
        pulledSlow++;
        yield `${JSON.stringify({ jsonrpc: "2.0", id: `sw-${i + 1}`, method: "ping" })}\n`;
      }
    }

    const slowWriterServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(slowWriterServer);

    const slowWriterRun = serveMcpStdio(slowWriterServer, {
      input: sixtyFourSeparatePings(),
      write: () =>
        new Promise<void>((resolve) => {
          writeResolvers.push(resolve);
        }),
      maxInFlight: 1,
      maxQueued: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    const initialPulled = pulledSlow;
    expect(initialPulled).toBe(33);

    // Release exactly 1 write -> should pull at most 1 more frame (34), not +16.
    writeResolvers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pulledSlow).toBe(34);

    // Release 1 more write -> should pull at most 1 more frame (35), not +16.
    writeResolvers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pulledSlow).toBe(35);

    // Drain remaining writes cleanly.
    const drainTimer = setInterval(() => {
      while (writeResolvers.length > 0) writeResolvers.shift()?.();
    }, 10);

    try {
      await slowWriterRun;
    } finally {
      clearInterval(drainTimer);
    }

    // 5) Cancelling buffered frames refunds their backpressured lookahead budget so active cancellation still reads.
    const cancelBudgetResolvers: (() => void)[] = [];
    const cancelBudgetOut: JsonObject[] = [];
    let ping34Read!: () => void;

    const ping34Done = new Promise<void>((resolve) => {
      ping34Read = resolve;
    });

    let activeCancelled = false;

    async function* cancelBudgetStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "active-cb", method: "tools/call", params: { name: "run", arguments: { command: "sleep 5" } } })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Put pings 1..18 in one initial chunk so ping 18 stays buffered after cancelling 19..33.
      const initial18 = Array.from({ length: 18 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: `cb-${idx + 1}`, method: "ping" }),
      );

      yield `${initial18.join("\n")}\n`;

      for (let i = 19; i <= 33; i++) {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: `cb-${i}`, method: "ping" })}\n`;
      }

      const cancels = Array.from({ length: 15 }, (_, idx) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: `cb-${19 + idx}` },
        }),
      );

      yield `${cancels.join("\n")}\n`;
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "cb-34", method: "ping" })}\n`;
      ping34Read();
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "cb-35", method: "ping" })}\n`;
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "active-cb" } })}\n`;
      activeCancelled = true;
    }

    const cancelBudgetServer = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(cancelBudgetServer);

    const cancelBudgetRun = serveMcpStdio(cancelBudgetServer, {
      input: cancelBudgetStream(),
      write: (line) =>
        new Promise<void>((resolve) => {
          cancelBudgetOut.push(expectObject(JSON.parse(line)));
          cancelBudgetResolvers.push(resolve);
        }),
      maxInFlight: 1,
      maxQueued: 0,
    });

    await ping34Done;
    cancelBudgetResolvers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(activeCancelled).toBe(true);

    const drainCb = setInterval(() => {
      while (cancelBudgetResolvers.length > 0) cancelBudgetResolvers.shift()?.();
    }, 10);

    try {
      await cancelBudgetRun;
    } finally {
      clearInterval(drainCb);
    }

    expect(cancelBudgetOut.some((entry) => entry.id === "active-cb")).toBe(false);
  });

  test("abort during a failing native PID write stops the hook and rejects with aborted", async () => {
    const base = memory();
    let enteredPidWrite!: () => void;
    let releasePidWrite!: () => void;
    let stopCalls = 0;

    const pidWriteEntered = new Promise<void>((resolve) => {
      enteredPidWrite = resolve;
    });

    const pidWriteGate = new Promise<void>((resolve) => {
      releasePidWrite = resolve;
    });

    const baseStartProcess = base.startProcess;

    const flakyPidProvider: Provider = {
      ...base,
      startProcess: baseStartProcess
        ? async (id, opts) => {
            const hook = await baseStartProcess(id, opts);

            return {
              ...hook,
              stop: async (stopOpts) => {
                stopCalls++;

                return hook.stop(stopOpts);
              },
            };
          }
        : undefined,
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          if (path.endsWith("/pid-abort-svc/pid")) {
            enteredPidWrite();
            await pidWriteGate;
            throw new SandboxError("pid write failed", { code: "unavailable" });
          }

          return base.files.write(id, path, data, opts);
        },
      },
    };

    await using box = await createSandbox(flakyPidProvider);
    const ac = new AbortController();

    const pending = box.start("sleep 30", { name: "pid-abort-svc", signal: ac.signal });

    await pidWriteEntered;
    ac.abort();
    releasePidWrite();

    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(stopCalls).toBe(1);
  });

  test("failed shell restart updates handle status from exited to failed", async () => {
    const base = await shellProvider();
    let failSetup = false;

    const flakyRestart: Provider = {
      ...base,
      exec: async (id, opts) => {
        if (failSetup && opts.command.includes("base64 -d >")) {
          return { exitCode: 1, stdout: "", stderr: "setup failed", timedOut: false };
        }

        return base.exec(id, opts);
      },
    };

    await using box = await createSandbox(flakyRestart);
    const proc = await box.start("true", { name: "restart-fail-svc" });
    await proc.wait();
    expect(proc.status).toBe("exited");

    failSetup = true;
    await expect(proc.restart()).rejects.toMatchObject({ code: "provider" });
    expect(proc.status).toBe("failed");
  });

  test("requires MCP initialize before tools/list or tools/call and keeps negotiated protocol version fixed", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run"] });

    // ping works before initialization.
    expect(await server.handle({ jsonrpc: "2.0", id: 1, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });

    // tools/list and tools/call are rejected with -32600 before initialize.
    const preList = expectObject(
      await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );

    expect(expectObject(preList.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

    const preCall = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "run", arguments: { command: "echo hi" } },
      }),
    );

    expect(expectObject(preCall.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

    // First initialize negotiates 2025-03-26; duplicate initialize is rejected and keeps 2025-03-26 fixed.
    await initServer(server, "2025-03-26");

    const dupInit = expectObject(
      await server.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    );

    expect(expectObject(dupInit.error).code).toBe(jsonRpcErrorCodes.invalidRequest);

    // 2025-03-26 batching remains enabled because the second initialize did not mutate the version.
    const batch = expectObjectArray(
      await server.handle([{ jsonrpc: "2.0", id: 5, method: "ping" }]),
    );

    expect(batch).toEqual([{ jsonrpc: "2.0", id: 5, result: {} }]);
  });

  test("pre-aborted or cancelled start() does not stall on secret recovery and failed pre-claim start() does not clobber a running incumbent", async () => {
    const base = memory();
    let recoveryEntered!: () => void;
    let releaseRecovery!: () => void;
    let startCalls = 0;

    const recoveryHit = new Promise<void>((resolve) => {
      recoveryEntered = resolve;
    });

    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });

    const baseStart = base.startProcess;

    const stalledRecoveryProvider: Provider = {
      ...base,
      readSecretEnvironment: undefined,
      startProcess: baseStart
        ? async (id, opts) => {
            startCalls++;

            return baseStart(id, opts);
          }
        : undefined,
      exec: async (id, opts) => {
        if (opts.command === secretRecoveryCommand) {
          recoveryEntered();
          await recoveryGate;
        }

        return base.exec(id, opts);
      },
    };

    await using created = await createSandbox(stalledRecoveryProvider, {
      secrets: { API: "sk_live_stalled_recovery_1234" },
    });

    await using connected = await connectSandbox(stalledRecoveryProvider, created.id);

    // Pre-aborted start() rejects immediately with code "aborted" AND withholds sandboxId while recovery is pending.
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortErr: unknown;

    try {
      await connected.start("sleep 5", { name: "never-launched", signal: preAborted.signal });
    } catch (error) {
      preAbortErr = error;
    }

    expect(preAbortErr).toBeInstanceOf(SandboxError);

    if (preAbortErr instanceof SandboxError) {
      expect(preAbortErr.code).toBe("aborted");
      expect(preAbortErr.sandboxId).toBeUndefined();
    }

    // Mid-recovery abort interrupts stalled recovery without launching a process or leaking sandboxId.
    const midAbort = new AbortController();
    const pending = connected.start("sleep 5", { name: "mid-abort", signal: midAbort.signal });
    await recoveryHit;
    midAbort.abort();
    let midAbortErr: unknown;

    try {
      await pending;
    } catch (error) {
      midAbortErr = error;
    }

    expect(midAbortErr).toBeInstanceOf(SandboxError);

    if (midAbortErr instanceof SandboxError) {
      expect(midAbortErr.code).toBe("aborted");
      expect(midAbortErr.sandboxId).toBeUndefined();
    }

    releaseRecovery();
    expect(startCalls).toBe(0);

    // Failed pre-claim shell start() while an incumbent is running must NOT clobber the incumbent's handle state.
    const sh = await shellProvider();
    let failNextSetup = false;

    const flakySetup: Provider = {
      ...sh,
      exec: async (id, opts) => {
        if (failNextSetup && opts.command.includes("base64 -d >")) {
          throw new SandboxError("setup transport error", { code: "unavailable" });
        }

        return sh.exec(id, opts);
      },
    };

    await using shBox = await createSandbox(flakySetup);
    const runningIncumbent = await shBox.start("sleep 30", { name: "incumbent-svc" });
    expect(runningIncumbent.status).toBe("running");
    expect(runningIncumbent.ready).toBe(true);

    failNextSetup = true;
    await expect(shBox.start("sleep 30", { name: "incumbent-svc" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(runningIncumbent.status).toBe("running");
    expect(runningIncumbent.ready).toBe(true);
    await runningIncumbent.stop();
  });

  test("late exit from a stopped native stream process does not clobber its running replacement", async () => {
    const base = memory();

    const hooks: {
      resolveWait: (res: { exitCode: number | null; signal: string | null }) => void;
    }[] = [];

    const streamProvider: Provider = {
      ...base,
      processMode: "stream",
      startProcess: async (_id, _opts) => {
        let resolveWait!: (res: { exitCode: number | null; signal: string | null }) => void;

        const waitPromise = new Promise<{ exitCode: number | null; signal: string | null }>(
          (resolve) => {
            resolveWait = resolve;
          },
        );

        hooks.push({ resolveWait });

        return {
          pid: 100 + hooks.length,
          wait: () => waitPromise,
          stop: async () => {
            // Simulate a slow stop whose wait() resolves AFTER a replacement launch has already started.
          },
        };
      },
    };

    await using box = await createSandbox(streamProvider);
    const first = await box.start("echo first", { name: "worker" });
    expect(first.status).toBe("running");

    await first.stop();
    const replacement = await box.start("echo second", { name: "worker" });
    expect(replacement.status).toBe("running");

    // Now the first stopped hook finally delivers its late non-zero exit.
    hooks[0]?.resolveWait({ exitCode: 137, signal: "SIGKILL" });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(replacement.status).toBe("running");
    const list = await box.processes();
    expect(list.find((p) => p.name === "worker")?.status).toBe("running");

    hooks[1]?.resolveWait({ exitCode: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(replacement.status).toBe("exited");
  });

  test("serveMcpStdio treats write() returning false as output closure and aborts active requests while stdin stays open", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);

    let activeAborted = false;
    const rawHandle = server.handle.bind(server);

    const wrappedServer: typeof server = {
      handle: async (msg, ctx) => {
        if (
          !Array.isArray(msg) &&
          msg !== null &&
          isJsonObject(msg) &&
          msg.method === "tools/call"
        ) {
          return new Promise((resolve) => {
            ctx?.signal?.addEventListener(
              "abort",
              () => {
                activeAborted = true;
                resolve(undefined);
              },
              { once: true },
            );
          });
        }

        return rawHandle(msg, ctx);
      },
    };

    const chunks = [
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run", arguments: { command: "sleep 10" } } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`,
    ];

    let idx = 0;

    const openStdin: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (idx < chunks.length) {
              const value = chunks[idx++] ?? "";

              return Promise.resolve({ done: false, value });
            }

            // Keep stdin open indefinitely.
            return new Promise(() => {});
          },
          return() {
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };

    let writes = 0;

    await serveMcpStdio(wrappedServer, {
      input: openStdin,
      write: () => {
        writes++;

        // First write (initialize) succeeds; second write (ping) reports closed output.
        return writes < 2;
      },
    });

    expect(writes).toBe(2);
    expect(activeAborted).toBe(true);
  });

  test("start() with ready.port rejects with process_exited on boot crash and surfaces outcome_unknown if native abort stop fails", async () => {
    await using memBox = await createSandbox(memory());

    await expect(
      memBox.start("echo boot-error; exit 3", { name: "boot-crash", ready: { port: 3000 } }),
    ).rejects.toMatchObject({
      code: "process_exited",
      message: expect.stringContaining("boot-error"),
    });

    // When start() aborts during readiness and native hook.stop() rejects, preserve the record and throw outcome_unknown.
    const base = memory();

    const failingStopProvider: Provider = {
      ...base,
      processMode: "stream",
      startProcess: async () => ({
        pid: 4242,
        wait: () => new Promise(() => {}),
        stop: async () => {
          throw new SandboxError("stop transport failed", { code: "unavailable" });
        },
      }),
    };

    await using box = await createSandbox(failingStopProvider);
    const ac = new AbortController();

    setTimeout(() => ac.abort(), 40);

    await expect(
      box.start("sleep 60", {
        name: "stuck-stop",
        ready: { log: /READY/ },
        readyTimeoutMs: 5000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    // Process record stays non-terminal so a retry cannot silently launch a duplicate.
    const list = await box.processes();
    expect(list.find((p) => p.name === "stuck-stop")?.status).toBe("running");
  });

  test("published MCP toolJsonSchemas match Zod toolSchemas across all tools", () => {
    const propSchema = z.object({
      minimum: z.number().optional(),
      exclusiveMinimum: z.number().optional(),
      maximum: z.number().optional(),
      minLength: z.number().optional(),
      maxLength: z.number().optional(),
      pattern: z.string().optional(),
    });

    const jsonSchemaObj = z.object({
      type: z.literal("object"),
      additionalProperties: z.literal(false),
      properties: z.record(z.string(), propSchema),
      required: z.array(z.string()).optional(),
    });

    for (const name of allToolNames) {
      const mcpSchema = jsonSchemaObj.parse(toolJsonSchemas[name]);
      const zodSchema = jsonSchemaObj.parse(z.toJSONSchema(toolSchemas[name]));

      expect(Object.keys(mcpSchema.properties).sort()).toEqual(
        Object.keys(zodSchema.properties).sort(),
      );
      expect([...(mcpSchema.required ?? [])].sort()).toEqual(
        [...(zodSchema.required ?? [])].sort(),
      );
    }

    // Verify numeric and string constraint parity on key bounded fields.
    const effectiveMin = (prop: z.infer<typeof propSchema> | undefined) =>
      prop?.minimum !== undefined
        ? prop.minimum
        : prop?.exclusiveMinimum !== undefined
          ? prop.exclusiveMinimum + 1
          : undefined;

    const effectiveMax = (prop: z.infer<typeof propSchema> | undefined) =>
      prop?.maximum === Number.MAX_SAFE_INTEGER ? undefined : prop?.maximum;

    const runProps = jsonSchemaObj.parse(toolJsonSchemas.run).properties;
    const zodRunProps = jsonSchemaObj.parse(z.toJSONSchema(toolSchemas.run)).properties;
    expect(effectiveMin(runProps.timeoutMs)).toBe(effectiveMin(zodRunProps.timeoutMs));
    expect(effectiveMax(runProps.timeoutMs)).toBe(effectiveMax(zodRunProps.timeoutMs));

    const readProps = jsonSchemaObj.parse(toolJsonSchemas.read_file).properties;
    const zodReadProps = jsonSchemaObj.parse(z.toJSONSchema(toolSchemas.read_file)).properties;
    expect(effectiveMin(readProps.offset)).toBe(effectiveMin(zodReadProps.offset));
    expect(effectiveMin(readProps.limit)).toBe(effectiveMin(zodReadProps.limit));
    expect(effectiveMax(readProps.limit)).toBe(effectiveMax(zodReadProps.limit));

    const startProps = jsonSchemaObj.parse(toolJsonSchemas.start_process).properties;
    const zodStartProps = jsonSchemaObj.parse(z.toJSONSchema(toolSchemas.start_process)).properties;
    expect(effectiveMin(startProps.port)).toBe(effectiveMin(zodStartProps.port));
    expect(effectiveMax(startProps.port)).toBe(effectiveMax(zodStartProps.port));
    expect(startProps.name?.minLength).toBe(zodStartProps.name?.minLength);
    expect(startProps.name?.maxLength).toBe(zodStartProps.name?.maxLength);
    expect(startProps.name?.pattern).toBe(zodStartProps.name?.pattern);
  });

  test("PID-write failure with failed native stop and detached-shell abort stop failure both surface outcome_unknown without clearing records", async () => {
    const base = memory();
    let launches = 0;

    const pidFailStopFailProvider: Provider = {
      ...base,
      processMode: "stream",
      files: {
        ...base.files,
        write: async (id, path, data, opts) => {
          if (path.endsWith("/pid")) {
            throw new SandboxError("pid write failed", { code: "unavailable" });
          }

          return base.files.write(id, path, data, opts);
        },
      },
      startProcess: async () => {
        launches++;

        return {
          pid: 9000 + launches,
          wait: () => new Promise(() => {}),
          stop: async () => {
            throw new SandboxError("stop rejected", { code: "unavailable" });
          },
        };
      },
    };

    await using box = await createSandbox(pidFailStopFailProvider);

    await expect(box.start("sleep 60", { name: "pid-fail" })).rejects.toMatchObject({
      code: "outcome_unknown",
    });

    // Record stays present so a same-name retry is refused rather than launching a second copy.
    const procs = await box.processes();
    expect(procs.some((p) => p.name === "pid-fail")).toBe(true);
    await expect(box.start("sleep 60", { name: "pid-fail" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(launches).toBe(1);

    // Detached-shell start() abort when stopOwnedScript fails must throw outcome_unknown and leave handle running.
    const sh = await shellProvider();

    const failStopShell: Provider = {
      ...sh,
      exec: async (id, opts) => {
        if (opts.command.includes("kill -TERM")) {
          return { exitCode: 1, timedOut: false };
        }

        return sh.exec(id, opts);
      },
    };

    await using shBox = await createSandbox(failStopShell);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);

    await expect(
      shBox.start("sleep 30", {
        name: "shell-abort-fail",
        ready: { log: /NEVER_READY/ },
        readyTimeoutMs: 5000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    const shProcs = await shBox.processes();
    expect(shProcs.find((p) => p.name === "shell-abort-fail")?.status).toBe("running");

    // Clean up only the exact recorded process group so concurrent test runs are untouched.
    const stopRes = await sh.exec(shBox.id, {
      command:
        'p=$(cat /tmp/.sandbox-sdk/procs/shell-abort-fail/pid 2>/dev/null || true); [ -n "$p" ] && [ "$p" -gt 0 ] && { kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true; }; sleep 0.05',
      cwd: "/workspace",
      env: {},
      timeoutMs: 5000,
      onChunk() {},
    });

    expect(stopRes.timedOut).toBe(false);
  });

  test("serveMcpStdio attaches rejection handler to in-flight iterator.next() on abort", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);
    const ac = new AbortController();
    let rejectNext!: (err: Error) => void;

    const rejectingStdin: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise<IteratorResult<string>>((_resolve, reject) => {
              rejectNext = reject;
            });
          },
          return() {
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };

    let unhandledCount = 0;

    const onUnhandled = () => {
      unhandledCount++;
    };

    process.once("unhandledRejection", onUnhandled);

    try {
      const serving = serveMcpStdio(server, {
        input: rejectingStdin,
        write: () => true,
        signal: ac.signal,
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      ac.abort();
      await serving;
      rejectNext(new Error("late stdin error after abort"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandledCount).toBe(0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  test("native stop() retains hook on transient failure, non-stream PID-write outcome_unknown retains stop handle, and process_logs bounds empty truncated pages", async () => {
    // 1. Transient native stop() failure must retain the hook so retry invokes hook.stop() again.
    const base = memory();
    let streamStopCalls = 0;

    const retryStopProvider: Provider = {
      ...base,
      processMode: "stream",
      startProcess: async () => ({
        pid: 7777,
        wait: () => new Promise(() => {}),
        stop: async () => {
          streamStopCalls++;

          if (streamStopCalls === 1)
            throw new SandboxError("transient stop error", { code: "unavailable" });
        },
      }),
    };

    await using box1 = await createSandbox(retryStopProvider);
    const proc1 = await box1.start("sleep 60", { name: "retry-stop" });

    await expect(proc1.stop()).rejects.toMatchObject({ code: "unavailable" });
    expect(streamStopCalls).toBe(1);
    await proc1.stop();
    expect(streamStopCalls).toBe(2);

    // 2. Non-stream provider.startProcess PID-write failure + failed stop retains native handle for box.process(name).stop().
    const sh = await shellProvider();
    let nonStreamStopCalls = 0;

    const nonStreamPidFail: Provider = {
      ...sh,
      exec: async (id, input) => {
        if (input.command.includes("/ns-pid-fail/pid") && input.command.includes("8888"))
          throw new SandboxError("pid write failed", { code: "unavailable" });

        return sh.exec(id, input);
      },
      startProcess: async () => ({
        pid: 8888,
        wait: () => new Promise(() => {}),
        stop: async () => {
          nonStreamStopCalls++;

          if (nonStreamStopCalls === 1)
            throw new SandboxError("first stop failed", { code: "unavailable" });
        },
      }),
    };

    await using box2 = await createSandbox(nonStreamPidFail);
    await expect(box2.start("sleep 60", { name: "ns-pid-fail" })).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(nonStreamStopCalls).toBe(1);

    await box2.process("ns-pid-fail").stop();
    expect(nonStreamStopCalls).toBe(2);

    // 3. process_logs terminates promptly even if proc.logs() loops empty truncated pages.
    await using memBox = await createSandbox(memory());
    let logCalls = 0;
    const origProcess = memBox.process.bind(memBox);

    const wrappedBox: Sandbox = Object.assign(Object.create(memBox), {
      process: (name: string) => {
        const real = origProcess(name);

        return {
          ...real,
          logs: async () => {
            logCalls++;

            return { text: "", nextCursor: `c-${logCalls}`, truncated: true };
          },
        };
      },
    });

    // Ensure the fail-closed WeakMap recognizes memBox: instead stub via server on memBox's own process method.
    Object.defineProperty(memBox, "process", {
      value: wrappedBox.process,
      configurable: true,
    });

    const server = createSandboxMcpServer(memBox, { allow: ["process_logs"] });
    await initServer(server);

    const resp = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "process_logs", arguments: { name: "stuck-logs" } },
    });

    expect(expectObject(expectObject(resp).result).isError).toBe(false);
    expect(logCalls).toBeGreaterThan(0);
    expect(logCalls).toBeLessThanOrEqual(16);
  });

  test("rejects malformed UTF-8 frames without executing, echoes top-level id on oversized frames, names schema fields safely, and blocks delayed native startProcess after stop()", async () => {
    // 1. Raw 0xFF byte inside write_file frame returns -32700 without executing write_file and resumes on next newline.
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);
    await initServer(server);

    const out: JsonObject[] = [];
    const encoder = new TextEncoder();

    const badFrame = Buffer.concat([
      encoder.encode(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write_file","arguments":{"path":"bad.txt","content":"a',
      ),
      Buffer.from([0xff]),
      encoder.encode('b"}}}\n'),
    ]);

    const goodFrame = encoder.encode(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
    );

    const oversizedWithId = encoder.encode(
      `{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"run","arguments":{"command":"${"x".repeat(400)}"}}}\n`,
    );

    const oversizedNestedId = encoder.encode(
      `{"jsonrpc":"2.0","method":"tools/call","params":{"id":99,"pad":"${"x".repeat(400)}"}}\n`,
    );

    const oversizedFloatId = encoder.encode(
      `{"jsonrpc":"2.0","id":1.5,"method":"tools/call","params":{"pad":"${"x".repeat(400)}"}}\n`,
    );

    async function* rawFrames() {
      yield badFrame;
      yield goodFrame;
      yield oversizedWithId;
      yield oversizedNestedId;
      yield oversizedFloatId;
    }

    await serveMcpStdio(server, {
      input: rawFrames(),
      maxMessageBytes: 256,
      write: (line) => {
        out.push(expectObject(JSON.parse(line)));
      },
    });

    expect(await box.files.exists("bad.txt")).toBe(false);
    expect(out[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(out[1]).toMatchObject({ id: 2, result: {} });
    expect(out[2]).toMatchObject({ id: 42, error: { code: -32600 } });
    expect(out[3]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(out[4]).toMatchObject({ id: null, error: { code: -32600 } });

    // 2. Schema validation errors name the schema field but never echo unknown caller keys.
    const missingNameResp = await server.handle({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "start_process", arguments: { command: "sleep 1" } },
    });

    const missingText = String(
      expectObjectArray(expectObject(expectObject(missingNameResp).result).content)[0]?.text,
    );

    expect(missingText).toContain('"name"');

    const unknownKeyResp = await server.handle({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { command: "echo hi", SECRET_CALLER_KEY_DO_NOT_ECHO: "val" },
      },
    });

    const unknownText = String(
      expectObjectArray(expectObject(expectObject(unknownKeyResp).result).content)[0]?.text,
    );

    expect(unknownText).toContain("Unknown parameter provided");
    expect(unknownText).not.toContain("SECRET_CALLER_KEY_DO_NOT_ECHO");

    // 3. Held native startProcess racing stop({ graceMs: 0 }): stop throws outcome_unknown instead of falsely
    // writing exit 143, and when startProcess later resolves, the hook is stopped and start() rejects aborted.
    const base = memory();
    let releaseStart!: () => void;

    const startGate = new Promise<void>((resolveGate) => {
      releaseStart = resolveGate;
    });

    let hookStopped = false;
    let startInvoked!: () => void;

    const startEntered = new Promise<void>((resolveEntered) => {
      startInvoked = resolveEntered;
    });

    const delayedNative: Provider = {
      ...base,
      processMode: "stream",
      startProcess: async () => {
        startInvoked();
        await startGate;

        return {
          pid: 5555,
          wait: () => new Promise(() => {}),
          stop: async () => {
            hookStopped = true;
          },
        };
      },
    };

    await using raceBox = await createSandbox(delayedNative);
    const pendingStart = raceBox.start("sleep 60", { name: "delayed-svc" });
    await startEntered;

    await expect(raceBox.process("delayed-svc").stop({ graceMs: 0 })).rejects.toMatchObject({
      code: "outcome_unknown",
    });

    releaseStart();
    await expect(pendingStart).rejects.toMatchObject({ code: "aborted" });
    expect(hookStopped).toBe(true);
    const infoAfter = (await raceBox.processes()).find((entry) => entry.name === "delayed-svc");
    expect(infoAfter?.status).toBe("failed");
    expect(infoAfter?.exitCode).toBe(143);

    // 4. Same-name replacement in stream mode clears stale PID so stop() consults the in-flight launch.
    const baseReplace = memory();
    let launchCount = 0;
    let releaseReplacement!: () => void;

    const replacementGate = new Promise<void>((resolveGate) => {
      releaseReplacement = resolveGate;
    });

    let replacementEntered!: () => void;

    const replacementStarted = new Promise<void>((resolveEntered) => {
      replacementEntered = resolveEntered;
    });

    let replacementStopped = false;

    const replaceProvider: Provider = {
      ...baseReplace,
      processMode: "stream",
      startProcess: async () => {
        launchCount++;

        if (launchCount === 1) {
          return {
            pid: 4444,
            wait: () => new Promise(() => {}),
            stop: async () => {},
          };
        }

        replacementEntered();
        await replacementGate;

        return {
          pid: 5556,
          wait: () => new Promise(() => {}),
          stop: async () => {
            replacementStopped = true;
          },
        };
      },
    };

    await using replaceBox = await createSandbox(replaceProvider);
    const firstProc = await replaceBox.start("sleep 60", { name: "reused-svc" });
    await firstProc.stop({ graceMs: 0 });

    const secondStart = replaceBox.start("sleep 60", { name: "reused-svc" });
    await replacementStarted;

    await expect(replaceBox.process("reused-svc").stop({ graceMs: 0 })).rejects.toMatchObject({
      code: "outcome_unknown",
    });

    releaseReplacement();
    await expect(secondStart).rejects.toMatchObject({ code: "aborted" });
    expect(replacementStopped).toBe(true);

    // 5. Cancelled queued MCP request immediately frees its queue slot for subsequent requests.
    await using qBox = await createSandbox(memory());
    let releaseFirst!: () => void;

    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate;
    });

    const qBase = memory();

    const gatedProvider: Provider = {
      ...qBase,
      exec: async (id, input) => {
        if (input.command.includes("HOLD_FIRST")) await firstGate;

        return qBase.exec(id, input);
      },
    };

    await using gatedBox = await createSandbox(gatedProvider);
    const qServer = createSandboxMcpServer(gatedBox, { allow: ["run"] });
    await initServer(qServer);

    const qOut: JsonObject[] = [];

    async function* cancelQueueStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run", arguments: { command: "echo HOLD_FIRST" } } })}\n`;
      await new Promise((r) => setTimeout(r, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run", arguments: { command: "echo SECOND" } } })}\n`;
      await new Promise((r) => setTimeout(r, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`;
      await new Promise((r) => setTimeout(r, 20));
      yield `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run", arguments: { command: "echo THIRD" } } })}\n`;
      await new Promise((r) => setTimeout(r, 20));
      releaseFirst();
    }

    await serveMcpStdio(qServer, {
      input: cancelQueueStream(),
      maxInFlight: 1,
      maxQueued: 1,
      write: (line) => {
        qOut.push(expectObject(JSON.parse(line)));
      },
    });

    expect(qOut.some((entry) => entry.id === 2)).toBe(false);
    const thirdResp = qOut.find((entry) => entry.id === 3);
    expect(thirdResp).toBeDefined();
    expect(expectObject(thirdResp).error).toBeUndefined();
    expect(expectObject(expectObject(thirdResp).result).isError).toBe(false);

    // 6. Native hook wait() rejection does NOT write exit 1 or skip stop() on restart.
    const baseMon = memory();
    let monStopCalls = 0;

    const monProvider: Provider = {
      ...baseMon,
      processMode: "stream",
      startProcess: async () => ({
        pid: 7777,
        wait: () => Promise.reject(new Error("monitor stream lost")),
        stop: async () => {
          monStopCalls++;
        },
      }),
    };

    await using monBox = await createSandbox(monProvider);
    const monProc = await monBox.start("sleep 60", { name: "mon-svc" });
    await new Promise((r) => setTimeout(r, 30));
    await monProc.stop({ graceMs: 0 });
    expect(monStopCalls).toBe(1);

    // 7. Rejected native monitor during port readiness throws outcome_unknown instead of looping past readyTimeoutMs.
    const basePortMon = memory();

    const portMonProvider: Provider = {
      ...basePortMon,
      processMode: "stream",
      previewUrl: async () => ({ url: "http://127.0.0.1:3000" }),
      startProcess: async () => ({
        pid: 8888,
        wait: () => Promise.reject(new Error("monitor dropped")),
        stop: async () => {},
      }),
    };

    await using portMonBox = await createSandbox(portMonProvider);

    await expect(
      portMonBox.start("sleep 60", {
        name: "mon-port-svc",
        ready: { port: 3000 },
        readyTimeoutMs: 120,
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown" });

    // 8. Delayed stop() on a previous process does NOT mark a same-name replacement as exited 143.
    const baseDelayStop = memory();
    let runNumber = 0;
    let releaseFirstWait!: () => void;

    const firstWaitGate = new Promise<{ exitCode: number | null; signal: string | null }>(
      (resolveWait) => {
        releaseFirstWait = () => resolveWait({ exitCode: 0, signal: null });
      },
    );

    let releaseFirstStop!: () => void;

    const firstStopGate = new Promise<void>((resolveStop) => {
      releaseFirstStop = resolveStop;
    });

    let firstStopEntered!: () => void;

    const firstStopStarted = new Promise<void>((resolveEntered) => {
      firstStopEntered = resolveEntered;
    });

    const delayStopProvider: Provider = {
      ...baseDelayStop,
      processMode: "stream",
      startProcess: async () => {
        runNumber++;

        if (runNumber === 1) {
          return {
            pid: 9001,
            wait: () => firstWaitGate,
            stop: async () => {
              firstStopEntered();
              await firstStopGate;
            },
          };
        }

        return {
          pid: 9002,
          wait: () => new Promise(() => {}),
          stop: async () => {},
        };
      },
    };

    await using dsBox = await createSandbox(delayStopProvider);
    await using dsReconnected = await connectSandbox(delayStopProvider, dsBox.id);
    const p1 = await dsBox.start("sleep 60", { name: "ds-svc" });
    const pendingStop1 = p1.stop({ graceMs: 0 });
    await firstStopStarted;
    releaseFirstWait();
    await new Promise((r) => setTimeout(r, 30));

    // Replacement started through a reconnected handle shares the per-sandbox stream lock.
    const p2 = await dsReconnected.start("sleep 60", { name: "ds-svc" });
    releaseFirstStop();
    await pendingStop1;

    const dsInfo = (await dsReconnected.processes()).find((entry) => entry.name === "ds-svc");
    expect(dsInfo?.status).toBe("running");
    expect(dsInfo?.exitCode).toBeNull();
    await p2.stop({ graceMs: 0 });

    // A stop() delayed before native hook selection never stops a replacement started on a
    // reconnected handle.
    const baseSwapStop = memory();
    let swapRun = 0;
    let swapReplacementStopped = false;
    let releaseSwapRead!: () => void;

    const swapReadGate = new Promise<void>((resolveGate) => {
      releaseSwapRead = resolveGate;
    });

    let swapReadBlocked!: () => void;

    const swapReadWaiting = new Promise<void>((resolveWait) => {
      swapReadBlocked = resolveWait;
    });

    let releaseFirstExit!: () => void;

    const firstExitGate = new Promise<{ exitCode: number; signal: null }>((resolveExit) => {
      releaseFirstExit = () => resolveExit({ exitCode: 0, signal: null });
    });

    let stallNextSpecRead = false;

    const swapStopProvider: Provider = {
      ...baseSwapStop,
      processMode: "stream",
      files: {
        ...baseSwapStop.files,
        read: async (id, path) => {
          if (stallNextSpecRead && path.endsWith("/swap-svc/spec.json")) {
            stallNextSpecRead = false;
            swapReadBlocked();
            await swapReadGate;
          }

          return baseSwapStop.files.read(id, path);
        },
      },
      startProcess: async () => {
        swapRun++;

        if (swapRun === 1) {
          return {
            pid: 9101,
            wait: () => firstExitGate,
            stop: async () => {},
          };
        }

        return {
          pid: 9102,
          wait: () => new Promise(() => {}),
          stop: async () => {
            swapReplacementStopped = true;
          },
        };
      },
    };

    await using swapBox1 = await createSandbox(swapStopProvider);
    await using swapBox2 = await connectSandbox(swapStopProvider, swapBox1.id);
    const sp1 = await swapBox1.start("sleep 60", { name: "swap-svc" });
    stallNextSpecRead = true;
    const delayedStop1 = sp1.stop({ graceMs: 0 });
    await swapReadWaiting;
    releaseFirstExit();
    await new Promise((r) => setTimeout(r, 30));

    const sp2 = await swapBox2.start("sleep 60", { name: "swap-svc" });
    releaseSwapRead();
    await delayedStop1;

    expect(swapReplacementStopped).toBe(false);
    const swapInfo = (await swapBox2.processes()).find((entry) => entry.name === "swap-svc");
    expect(swapInfo?.status).toBe("running");
    expect(swapInfo?.exitCode).toBeNull();
    await sp2.stop({ graceMs: 0 });

    // On a shell provider, a launch-pinned handle from start() never stops another client's
    // replacement, while a fresh box.process(name).stop() targets the live replacement cleanly.
    const shProv = await shellProvider();
    await using shBox1 = await createSandbox(shProv);
    await using shBox2 = await connectSandbox(shProv, shBox1.id);
    const sh1 = await shBox1.start("echo done", { name: "sh-svc" });
    await sh1.wait({ timeoutMs: 5000 });
    const sh2 = await shBox2.start("sleep 60", { name: "sh-svc" });
    await sh1.stop({ graceMs: 100 });

    const afterPinnedStop = (await shBox2.processes()).find((entry) => entry.name === "sh-svc");
    expect(afterPinnedStop?.status).toBe("running");
    expect(afterPinnedStop?.exitCode).toBeNull();

    await shBox1.process("sh-svc").stop({ graceMs: 100 });
    const afterNameStop = (await shBox2.processes()).find((entry) => entry.name === "sh-svc");
    expect(afterNameStop?.status).not.toBe("running");
    expect(afterNameStop?.exitCode).toBe(143);

    // Name-based restart() reads live restart.json rather than a stale command from memory.
    const sh3 = await shBox2.start("echo fresh-cmd", { name: "sh-svc" });
    await sh3.wait({ timeoutMs: 5000 });
    await shBox1.process("sh-svc").restart();
    const afterNameRestart = (await shBox2.processes()).find((entry) => entry.name === "sh-svc");
    expect(afterNameRestart?.command).toBe("echo fresh-cmd");
    void sh2;

    // Partial batch admission: admit the members that fit and mark only overflow as Server busy.
    const partialOut: string[] = [];
    const partialServer = createSandboxMcpServer(qBox);

    async function* partialBatchStream() {
      yield (
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        }) + "\n"
      );
      await new Promise((r) => setTimeout(r, 40));
      yield (
        JSON.stringify([
          { jsonrpc: "2.0", id: "b1", method: "ping" },
          { jsonrpc: "2.0", id: "b2", method: "ping" },
          { jsonrpc: "2.0", id: "b3", method: "ping" },
        ]) + "\n"
      );
    }

    await serveMcpStdio(partialServer, {
      input: partialBatchStream(),
      maxInFlight: 2,
      maxQueued: 0,
      write: (line) => {
        partialOut.push(line);
      },
    });

    const batchReplyLine = partialOut
      .map((line) => line.trim())
      .find((line) => line.startsWith("["));

    expect(batchReplyLine).toBeDefined();
    const batchReply = expectObjectArray(JSON.parse(batchReplyLine ?? "[]"));
    expect(batchReply).toHaveLength(3);
    expect(batchReply[0]).toMatchObject({ id: "b1", result: {} });
    expect(batchReply[1]).toMatchObject({ id: "b2", result: {} });
    expect(batchReply[2]).toMatchObject({ id: "b3", error: { code: -32000 } });
  }, 30_000);

  test("guards post-hook timeout, legacy exited cleanup, flight cleanup lock, and pending stop generation", async () => {
    // 1. Post-hook guest timeout rejects with outcome_unknown instead of falsely marking exited.
    const baseTimeoutProv = await shellProvider();
    let timeoutNextFinalize = false;

    const timeoutProv: Provider = {
      ...baseTimeoutProv,
      exec: async (id, input) => {
        if (timeoutNextFinalize && input.command.includes("printf '%s' '143'")) {
          timeoutNextFinalize = false;

          return { stdout: "", stderr: "", exitCode: 124, timedOut: true };
        }

        return baseTimeoutProv.exec(id, input);
      },
      startProcess: async () => ({
        pid: 88101,
        wait: () => new Promise(() => {}),
        stop: async () => {},
      }),
    };

    await using tBox = await createSandbox(timeoutProv);
    const tProc = await tBox.start("sleep 60", { name: "timeout-svc" });
    timeoutNextFinalize = true;
    await expect(tProc.stop({ graceMs: 0 })).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(tProc.status).not.toBe("exited");
    await tProc.stop({ graceMs: 0 });
    expect(tProc.status).toBe("exited");

    // 2. Delayed cleanup of an exited legacy record (no launchId) never clobbers a replacement.
    const baseLegacyProv = await shellProvider();
    let legacyPause = false;
    let legacyWaitResolve!: () => void;
    let legacyRelease!: () => void;

    const legacyWaiting = new Promise<void>((resolve) => {
      legacyWaitResolve = resolve;
    });

    const legacyGate = new Promise<void>((resolve) => {
      legacyRelease = resolve;
    });

    const legacyProv: Provider = {
      ...baseLegacyProv,
      exec: async (id, input) => {
        if (legacyPause && input.command.includes("redact.sed")) {
          legacyPause = false;
          legacyWaitResolve();
          await legacyGate;
        }

        return baseLegacyProv.exec(id, input);
      },
    };

    await using legBox = await createSandbox(legacyProv);
    const legDir = `${legacyProv.processRecordRoot ?? "/tmp/.sandbox-sdk/procs"}/legacy-svc`;
    await legBox.files.write(
      `${legDir}/spec.json`,
      JSON.stringify({
        name: "legacy-svc",
        command: "echo old",
        cwd: "/workspace",
        startedAt: Date.now(),
      }),
    );
    await legBox.files.write(`${legDir}/base`, "0");
    await legBox.files.write(`${legDir}/out.log`, "");
    await legBox.files.write(`${legDir}/pid`, "0");
    await legBox.files.write(`${legDir}/exit`, "0");
    await legBox.files.write(`${legDir}/redact.sed`, "s/old/x/g\n");

    const legHandle = legBox.process("legacy-svc");
    legacyPause = true;
    const delayedLegacyStop = legHandle.stop({ graceMs: 0 });
    await legacyWaiting;

    const legReplacement = await legBox.start("sleep 60", { name: "legacy-svc" });
    legacyRelease();
    await delayedLegacyStop;

    expect(legReplacement.status).toBe("running");
    expect(await legBox.files.exists(`${legDir}/redact.sed`)).toBe(true);
    expect(await legBox.files.exists(`${legDir}/exit`)).toBe(false);
    await legReplacement.stop({ graceMs: 100 });

    // 3. Pending stopFlightHook does not overwrite a replacement launch's activeGeneration.
    const baseGenProv = await shellProvider();
    let genCall = 0;

    let releaseFirstHook!: (hook: {
      pid: number;
      wait: () => Promise<{ exitCode: number; signal: null }>;
      stop: () => Promise<void>;
    }) => void;

    let hookStopStarted!: () => void;
    let releaseHookStop!: () => void;

    const firstHookPromise = new Promise<{
      pid: number;
      wait: () => Promise<{ exitCode: number; signal: null }>;
      stop: () => Promise<void>;
    }>((resolve) => {
      releaseFirstHook = resolve;
    });

    const hookStopWaiting = new Promise<void>((resolve) => {
      hookStopStarted = resolve;
    });

    const hookStopGate = new Promise<void>((resolve) => {
      releaseHookStop = resolve;
    });

    const genProv: Provider = {
      ...baseGenProv,
      startProcess: async () => {
        genCall++;

        if (genCall === 1) {
          return firstHookPromise;
        }

        return {
          pid: 88202,
          wait: () => new Promise(() => {}),
          stop: async () => {},
        };
      },
    };

    await using genBox = await createSandbox(genProv);
    const genDir = `${genProv.processRecordRoot ?? "/tmp/.sandbox-sdk/procs"}/gen-svc`;
    const firstStart = genBox.start("sleep 60", { name: "gen-svc" });
    await new Promise((r) => setTimeout(r, 40));

    const firstStop = genBox.process("gen-svc").stop({ graceMs: 0 });
    await new Promise((r) => setTimeout(r, 20));

    releaseFirstHook({
      pid: 88201,
      wait: () => new Promise(() => {}),
      stop: async () => {
        hookStopStarted();
        await hookStopGate;
      },
    });

    await hookStopWaiting;
    // Simulate the first launch writing its exit file before hook.stop() completes, allowing a replacement.
    await genBox.files.write(`${genDir}/exit`, "143");

    const replacement = await genBox.start("sleep 60", { name: "gen-svc" });
    releaseHookStop();

    await expect(firstStart).rejects.toMatchObject({ code: "aborted" });
    await firstStop;

    expect(replacement.status).toBe("running");
    expect(await genBox.files.exists(`${genDir}/redact.sed`)).toBe(true);
    expect(await genBox.files.exists(`${genDir}/exit`)).toBe(false);
    await replacement.stop({ graceMs: 0 });

    // 4. Thrown finalization timeout rejects with outcome_unknown (not timeout), and a failed
    // guest exit-file write does not report success via trailing rm -f.
    const baseThrowProv = await shellProvider();
    let throwNextFinalize = false;
    let blockNextExitWrite = false;
    let throwDir = "";

    const throwProv: Provider = {
      ...baseThrowProv,
      exec: async (id, input) => {
        if (throwNextFinalize && input.command.includes("printf '%s' '143'")) {
          throwNextFinalize = false;
          throw new SandboxError("exec timed out", { code: "timeout" });
        }

        if (blockNextExitWrite && input.command.includes("printf '%s' '143'")) {
          blockNextExitWrite = false;
          await baseThrowProv.exec(id, { ...input, command: `mkdir -p '${throwDir}/exit'` });
        }

        return baseThrowProv.exec(id, input);
      },
      startProcess: async () => ({
        pid: 88301,
        wait: () => new Promise(() => {}),
        stop: async () => {},
      }),
    };

    await using throwBox = await createSandbox(throwProv);
    throwDir = `${throwProv.processRecordRoot ?? "/tmp/.sandbox-sdk/procs"}/throw-svc`;
    const throwProc = await throwBox.start("sleep 60", { name: "throw-svc" });
    throwNextFinalize = true;
    await expect(throwProc.stop({ graceMs: 0 })).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(throwProc.status).not.toBe("exited");

    // Make writing ${dir}/exit fail inside stopOwnedScript by placing a directory at ${dir}/exit.
    blockNextExitWrite = true;
    await expect(throwProc.stop({ graceMs: 0 })).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(throwProc.status).not.toBe("exited");
    await throwBox.files.remove(`${throwDir}/exit`, { recursive: true });
    await throwProc.stop({ graceMs: 0 });
    expect(throwProc.status).toBe("exited");

    // 5. Delayed stop targeting a legacy record never invokes a replacement's native stop hook.
    const baseLegacyNative = await shellProvider();
    let legacyHookStopped = false;
    let pauseLegacyInfo = false;
    let legacyInfoHit!: () => void;
    let releaseLegacyInfo!: () => void;

    const legacyInfoWaiting = new Promise<void>((resolve) => {
      legacyInfoHit = resolve;
    });

    const legacyInfoGate = new Promise<void>((resolve) => {
      releaseLegacyInfo = resolve;
    });

    const legacyNativeProv: Provider = {
      ...baseLegacyNative,
      files: {
        ...baseLegacyNative.files,
        read: async (id, path) => {
          if (pauseLegacyInfo && path.endsWith("/leg-native/pid")) {
            pauseLegacyInfo = false;
            legacyInfoHit();
            await legacyInfoGate;
          }

          return baseLegacyNative.files.read(id, path);
        },
      },
      startProcess: async () => ({
        pid: 88401,
        wait: () => new Promise(() => {}),
        stop: async () => {
          legacyHookStopped = true;
        },
      }),
    };

    await using legNatBox = await createSandbox(legacyNativeProv);
    const legNatDir = `${legacyNativeProv.processRecordRoot ?? "/tmp/.sandbox-sdk/procs"}/leg-native`;
    await legNatBox.files.write(
      `${legNatDir}/spec.json`,
      JSON.stringify({
        name: "leg-native",
        command: "sleep 60",
        cwd: "/workspace",
        startedAt: Date.now(),
      }),
    );
    await legNatBox.files.write(`${legNatDir}/base`, "0");
    await legNatBox.files.write(`${legNatDir}/out.log`, "");
    await legNatBox.files.write(`${legNatDir}/pid`, "999999");

    pauseLegacyInfo = true;
    const delayedLegStop = legNatBox.process("leg-native").stop({ graceMs: 0 });
    await legacyInfoWaiting;

    // Mark the legacy record exited so a new SDK launch with a native hook replaces it.
    await legNatBox.files.write(`${legNatDir}/exit`, "0");
    const natReplacement = await legNatBox.start("sleep 60", { name: "leg-native" });
    releaseLegacyInfo();
    await delayedLegStop;

    expect(legacyHookStopped).toBe(false);
    expect(natReplacement.status).toBe("running");
    await natReplacement.stop({ graceMs: 0 });
    expect(legacyHookStopped).toBe(true);

    // 6. Destroying a sandbox clears shared process state and releases retained native hooks.
    const baseDisposeProv = await shellProvider();
    let staleHookStops = 0;

    const disposeProv: Provider = {
      ...baseDisposeProv,
      destroy: async () => {},
      startProcess: async () => ({
        pid: 88501,
        wait: () => new Promise(() => {}),
        stop: async () => {
          staleHookStops++;
        },
      }),
    };

    const dBox1 = await createSandbox(disposeProv);
    await dBox1.start("sleep 60", { name: "leak-svc" });
    await dBox1.destroy();

    const dBox2 = await connectSandbox(disposeProv, dBox1.id);
    await dBox2.process("leak-svc").stop({ graceMs: 0 });
    expect(staleHookStops).toBe(0);
    await dBox2.close();

    // Destroying via an older closed handle whose idle state was pruned still clears the live state.
    const oldIdle = await connectSandbox(disposeProv, dBox1.id);
    await oldIdle.close();
    const liveConn = await connectSandbox(disposeProv, dBox1.id);
    await liveConn.start("sleep 60", { name: "leak-svc-2" });
    await oldIdle.destroy();
    await using dBox3 = await connectSandbox(disposeProv, dBox1.id);
    await dBox3.process("leak-svc-2").stop({ graceMs: 0 });
    expect(staleHookStops).toBe(0);
    await baseDisposeProv.destroy(dBox1.id);
  });

  test("server.handle bounds concurrency and queue depth across 2025-03-26 batches and direct HTTP calls", async () => {
    const base = memory();
    let activeExecs = 0;
    let maxObservedExecs = 0;

    const slowProvider: Provider = {
      ...base,
      exec: async (id, input) => {
        activeExecs++;
        maxObservedExecs = Math.max(maxObservedExecs, activeExecs);
        await new Promise((r) => setTimeout(r, 40));

        try {
          return await base.exec(id, input);
        } finally {
          activeExecs--;
        }
      },
    };

    await using box = await createSandbox(slowProvider);
    const server = createSandboxMcpServer(box, { maxInFlight: 2, maxQueued: 1 });

    await server.handle({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "http-embed", version: "1.0.0" },
      },
    });

    const batch = Array.from({ length: 5 }, (_, idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method: "tools/call",
      params: { name: "run", arguments: { command: `echo ${idx + 1}` } },
    }));

    const replies = expectObjectArray(await server.handle(batch));
    expect(replies).toHaveLength(5);
    expect(maxObservedExecs).toBeLessThanOrEqual(2);
    expect(replies.slice(0, 3).every((entry) => "result" in entry)).toBe(true);
    expect(replies[3]).toMatchObject({ id: 4, error: { code: -32000 } });
    expect(replies[4]).toMatchObject({ id: 5, error: { code: -32000 } });

    // Invalid nested array inside a batch returns -32600 even when capacity is saturated.
    const tightServer = createSandboxMcpServer(box, { maxInFlight: 1, maxQueued: 0 });
    await tightServer.handle({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "tight", version: "1.0.0" },
      },
    });

    const satReplies = expectObjectArray(
      await tightServer.handle([
        {
          jsonrpc: "2.0",
          id: "slow",
          method: "tools/call",
          params: { name: "run", arguments: { command: "echo hi" } },
        },
        [{ jsonrpc: "2.0", id: "nested", method: "ping" }],
        { jsonrpc: "2.0", id: "overflow", method: "ping" },
      ]),
    );

    expect(satReplies).toHaveLength(3);
    expect(satReplies[0]).toHaveProperty("result");
    expect(satReplies[1]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(satReplies[2]).toMatchObject({ id: "overflow", error: { code: -32000 } });

    // Wrapping public server.handle with a derived AbortSignal still preserves independent stdio capacity.
    let wrappedCalls = 0;
    const wrappedServer = createSandboxMcpServer(box, { maxInFlight: 1, maxQueued: 0 });
    const origHandle = wrappedServer.handle.bind(wrappedServer);

    wrappedServer.handle = (msg, ctx) => {
      wrappedCalls++;

      const derived = ctx?.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)])
        : AbortSignal.timeout(5_000);

      return origHandle(msg, { signal: derived });
    };

    const stdioOut: string[] = [];

    async function* deadlineStream() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "wrapped", version: "1.0.0" },
        },
      })}\n`;
      await new Promise((r) => setTimeout(r, 15));
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "slow-stdio",
        method: "tools/call",
        params: { name: "run", arguments: { command: "echo ok" } },
      })}\n${JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "ping" })}\n`;
    }

    await serveMcpStdio(wrappedServer, {
      input: deadlineStream(),
      maxInFlight: 2,
      maxQueued: 0,
      write: (line) => {
        stdioOut.push(line);
      },
    });

    expect(wrappedCalls).toBe(3);
    const stdioReplies = stdioOut.map((line) => expectObject(JSON.parse(line)));
    expect(stdioReplies.find((r) => r.id === "slow-stdio")).toHaveProperty("result");
    expect(stdioReplies.find((r) => r.id === "p1")).toEqual({
      jsonrpc: "2.0",
      id: "p1",
      result: {},
    });

    // Forwarding wrapper object preserves stdio admission, while deferred calls after stdio returns
    // still enforce inner server concurrency limits.
    const innerServer = createSandboxMcpServer(box, { maxInFlight: 1, maxQueued: 0 });
    let deferredPromise: Promise<Awaited<ReturnType<typeof innerServer.handle>>[]> | undefined;

    const forwardingWrapper = {
      handle(msg: Parameters<typeof innerServer.handle>[0], ctx?: { signal?: AbortSignal }) {
        if (JSON.stringify(msg).includes('"p-fwd"')) {
          deferredPromise = new Promise((resolve) => {
            setTimeout(() => {
              const slow = innerServer.handle({
                jsonrpc: "2.0",
                id: "def-1",
                method: "tools/call",
                params: { name: "run", arguments: { command: "echo a" } },
              });

              const busy = innerServer.handle({
                jsonrpc: "2.0",
                id: "def-2",
                method: "ping",
              });

              resolve(Promise.all([slow, busy]));
            }, 20);
          });
        }

        return innerServer.handle(msg, ctx);
      },
    };

    const fwdOut: string[] = [];

    async function* fwdStream() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "init-f",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fwd", version: "1.0.0" },
        },
      })}\n`;
      await new Promise((r) => setTimeout(r, 15));
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "slow-fwd",
        method: "tools/call",
        params: { name: "run", arguments: { command: "echo ok" } },
      })}\n${JSON.stringify({ jsonrpc: "2.0", id: "p-fwd", method: "ping" })}\n`;
    }

    await serveMcpStdio(forwardingWrapper, {
      input: fwdStream(),
      maxInFlight: 2,
      maxQueued: 0,
      write: (line) => {
        fwdOut.push(line);
      },
    });

    const fwdReplies = fwdOut.map((line) => expectObject(JSON.parse(line)));
    expect(fwdReplies.find((r) => r.id === "slow-fwd")).toHaveProperty("result");
    expect(fwdReplies.find((r) => r.id === "p-fwd")).toEqual({
      jsonrpc: "2.0",
      id: "p-fwd",
      result: {},
    });

    const [defSlow, defBusy] = (await deferredPromise) ?? [];
    expect(expectObject(defSlow)).toHaveProperty("result");
    expect(expectObject(defBusy)).toMatchObject({ id: "def-2", error: { code: -32000 } });

    // A wrapper's pre-forward side call cannot steal the stdio admission token from a busy server.
    const busyServer = createSandboxMcpServer(box, { maxInFlight: 1, maxQueued: 0 });
    await busyServer.handle({
      jsonrpc: "2.0",
      id: "init-side",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "side", version: "1.0.0" },
      },
    });

    const directOccupant = busyServer.handle({
      jsonrpc: "2.0",
      id: "occ",
      method: "tools/call",
      params: { name: "run", arguments: { command: "echo hold" } },
    });

    let sideCallReply: Awaited<ReturnType<typeof busyServer.handle>> | undefined;

    const sideCallWrapper = {
      async handle(msg: Parameters<typeof busyServer.handle>[0], ctx?: { signal?: AbortSignal }) {
        sideCallReply = await busyServer.handle({
          jsonrpc: "2.0",
          id: "pre-side",
          method: "ping",
        });

        return busyServer.handle(msg, ctx);
      },
    };

    const sideOut: string[] = [];

    async function* sideStream() {
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "admitted", method: "ping" })}\n`;
    }

    await serveMcpStdio(sideCallWrapper, {
      input: sideStream(),
      maxInFlight: 2,
      maxQueued: 0,
      write: (line) => {
        sideOut.push(line);
      },
    });

    await directOccupant;
    expect(expectObject(sideCallReply)).toMatchObject({ id: "pre-side", error: { code: -32000 } });
    expect(JSON.parse(sideOut[0] ?? "{}")).toEqual({
      jsonrpc: "2.0",
      id: "admitted",
      result: {},
    });

    // When the stdio input iterator rejects, serveMcpStdio aborts active work and drops queued calls.
    await using errBox = await createSandbox(memory());
    const errServer = createSandboxMcpServer(errBox);
    let activeAborted = false;

    const guardedServer = {
      async handle(msg: Parameters<typeof errServer.handle>[0], ctx?: { signal?: AbortSignal }) {
        if (isJsonObject(msg) && msg.id === "stuck") {
          await new Promise<void>((resolve) => {
            if (ctx?.signal?.aborted) {
              activeAborted = true;
              resolve();

              return;
            }

            ctx?.signal?.addEventListener(
              "abort",
              () => {
                activeAborted = true;
                resolve();
              },
              { once: true },
            );
          });

          return undefined;
        }

        return errServer.handle(msg, ctx);
      },
    };

    async function* failingInput() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "init-err",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "err", version: "1.0.0" },
        },
      })}\n`;
      yield `${JSON.stringify({ jsonrpc: "2.0", id: "stuck", method: "ping" })}\n`;
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "queued-write",
        method: "tools/call",
        params: { name: "write_file", arguments: { path: "should-not-exist.txt", content: "bad" } },
      })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("stdin broken");
    }

    await expect(
      serveMcpStdio(guardedServer, {
        input: failingInput(),
        maxInFlight: 1,
        maxQueued: 8,
        write: () => {},
      }),
    ).rejects.toThrow("stdin broken");

    expect(activeAborted).toBe(true);
    expect(await errBox.files.exists("should-not-exist.txt")).toBe(false);
  });

  test("serveMcpStdio charges uneven batch members by their own retained bytes", async () => {
    await using box = await createSandbox(memory());
    let releaseLarge!: () => void;
    let largeStarted!: () => void;

    const largeGate = new Promise<void>((resolve) => {
      releaseLarge = resolve;
    });

    const largeEntered = new Promise<void>((resolve) => {
      largeStarted = resolve;
    });

    const baseServer = createSandboxMcpServer(box);

    const server: SandboxMcpServer = {
      ...baseServer,
      async handle(message, context) {
        if (isJsonObject(message) && isString(message.id)) {
          if (message.id === "big") {
            largeStarted();
            await largeGate;
          } else if (message.id.startsWith("m")) {
            await largeGate;
          }
        }

        return baseServer.handle(message, context);
      },
    };

    // With default 1 MiB maxMessageBytes and 32 slots (maxInFlight=2, maxQueued=30), the 16 MiB
    // byte cap kicks in well before the 32-slot cap. Batch has 1 x ~900 KiB "big" member + 9 tiny
    // members. Once the 9 tiny members finish, "big" must retain ~900 KiB (not ~90 KiB equal share),
    // so the 17th ~950 KiB follow-up (900 + 17*950 = 17,050 KiB > 16,384 KiB) gets -32000 Server busy.
    const bigPayload = "x".repeat(900 * 1024);
    const medPayload = "y".repeat(950 * 1024);
    const outputs: string[] = [];

    const batch = [
      { jsonrpc: "2.0", id: "big", method: "ping", params: { pad: bigPayload } },
      ...Array.from({ length: 9 }, (_, i) => ({
        jsonrpc: "2.0",
        id: `tiny-${i}`,
        method: "ping",
      })),
    ];

    async function* input() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "byte-cap", version: "1.0.0" },
        },
      })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield `${JSON.stringify(batch)}\n`;
      await largeEntered;
      await new Promise((resolve) => setTimeout(resolve, 25));

      for (let i = 1; i <= 17; i++) {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: `m${i}`, method: "ping", params: { pad: medPayload } })}\n`;
      }

      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseLarge();
    }

    await serveMcpStdio(server, {
      input: input(),
      maxInFlight: 2,
      maxQueued: 30,
      write: (line) => {
        outputs.push(line);
      },
    });

    const parsed = outputs.flatMap((line) => {
      const value = JSON.parse(line.trim());

      return Array.isArray(value) ? expectObjectArray(value) : [expectObject(value)];
    });

    const busyIds = parsed.flatMap((entry) =>
      isJsonObject(entry.error) && entry.error.code === -32000 ? [entry.id] : [],
    );

    expect(busyIds).toContain("m17");

    // Falsy batch members (null, false, 0, "") must each receive -32600 Invalid Request,
    // and a batch member whose serialized bytes exceed maxActiveBytes must be rejected even when
    // the queue is empty.
    const falsyOutputs: string[] = [];

    async function* falsyInput() {
      yield `${JSON.stringify({
        jsonrpc: "2.0",
        id: "init",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "falsy-batch", version: "1.0.0" },
        },
      })}\n`;
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield `[null,false,0,""]\n`;
    }

    await serveMcpStdio(createSandboxMcpServer(box), {
      input: falsyInput(),
      write: (line) => {
        falsyOutputs.push(line);
      },
    });

    const falsyBatchLine = falsyOutputs.find((line) => line.trim().startsWith("["));
    expect(falsyBatchLine).toBeDefined();
    const falsyBatch = expectObjectArray(JSON.parse(falsyBatchLine ?? "[]"));
    expect(falsyBatch).toHaveLength(4);

    for (const item of falsyBatch) {
      expect(item).toMatchObject({ id: null, error: { code: -32600 } });
    }

    const capOutputs: string[] = [];
    // 62 bytes raw, expands to 72 bytes after JSON.stringify (1e-6 -> 0.000001).
    const expandingBatch = `[{"jsonrpc":"2.0","id":1,"method":"ping","p":[1e-6,1e-6,1e-6]}]`;
    expect(Buffer.byteLength(expandingBatch, "utf8")).toBe(63);

    async function* capInput() {
      yield `${expandingBatch}\n`;
    }

    await serveMcpStdio(
      {
        ...createSandboxMcpServer(box),
        handle: (message, context) => baseServer.handle(message, context),
      },
      {
        input: capInput(),
        maxMessageBytes: 64,
        maxInFlight: 1,
        maxQueued: 0,
        write: (line) => {
          capOutputs.push(line);
        },
      },
    );

    const capBatch = expectObjectArray(JSON.parse((capOutputs[0] ?? "[]").trim()));
    expect(capBatch).toHaveLength(1);
    expect(capBatch[0]).toMatchObject({ id: 1, error: { code: -32000 } });
  });
});
