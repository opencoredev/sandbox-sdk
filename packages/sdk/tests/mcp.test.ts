import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createSandbox, SandboxError, type Sandbox } from "../src/index.js";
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
import { isString } from "../src/shared/narrow.js";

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

  test("server.handle bounds concurrency and answers Server busy past maxQueued", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run"], maxInFlight: 1, maxQueued: 1 });
    await initServer(server);

    const call = (id: number) =>
      server.handle({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "run", arguments: { command: "sleep 0.2" } },
      });

    const replies = (await Promise.all([call(1), call(2), call(3)])).map(expectObject);
    expect(replies.map((reply) => (reply.error ? expectObject(reply.error).code : "ok"))).toEqual([
      "ok",
      "ok",
      jsonRpcErrorCodes.serverBusy,
    ]);
  });

  /** A pause between input chunks, in milliseconds. */
  interface Pause {
    readonly pauseMs: number;
  }

  async function serveLines(
    server: SandboxMcpServer,
    frames: readonly (string | Uint8Array | Pause)[],
    options: { maxMessageBytes?: number } = {},
  ): Promise<(JsonObject | JsonObject[])[]> {
    const out: (JsonObject | JsonObject[])[] = [];

    async function* input() {
      for (const frame of frames) {
        if (isString(frame) || frame instanceof Uint8Array) yield frame;
        else await new Promise((resolve) => setTimeout(resolve, frame.pauseMs));
      }
    }

    await serveMcpStdio(server, {
      ...options,
      input: input(),
      write: (line) => {
        const parsed: JsonValue = JSON.parse(line);
        out.push(Array.isArray(parsed) ? expectObjectArray(parsed) : expectObject(parsed));
      },
    });

    return out;
  }

  const line = (message: JsonValue) => `${JSON.stringify(message)}\n`;

  const runCall = (id: string, command: string) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "run", arguments: { command } },
  });

  test("serveMcpStdio cancels batch members individually, including from the same batch", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(server, "2025-03-26");

    const out = await serveLines(server, [
      line([
        runCall("slow", "sleep 5"),
        runCall("fast", "echo fast"),
        runCall("same", "sleep 5"),
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "same" } },
      ]),
      { pauseMs: 50 },
      line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } }),
    ]);

    expect(out.flat().map((reply) => reply.id)).toEqual(["fast"]);
  });

  test("serveMcpStdio counts exact UTF-8 bytes, joins split surrogate pairs, and rejects malformed UTF-8", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);
    const ping = line({ jsonrpc: "2.0", id: "😀", method: "ping" });
    const size = Buffer.byteLength(ping) - 1;
    const split = ping.indexOf("😀") + 1;

    const out = await serveLines(
      server,
      [
        ping.slice(0, split),
        ping.slice(split),
        new Uint8Array([0x7b, 0xff, 0x7d, 0x0a]),
        line({ jsonrpc: "2.0", id: "big", method: "ping", pad: "x" }),
      ],
      { maxMessageBytes: size },
    );

    // Parse and size errors are immediate; the ping reply arrives when the server answers.
    expect(out).toHaveLength(3);
    expect(out).toEqual(
      expect.arrayContaining([
        { jsonrpc: "2.0", id: "😀", result: {} },
        expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32700 }) }),
        expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32600 }) }),
      ]),
    );
  });

  test("serveMcpStdio waits for a slow writer, stops when a write fails, and returns on abort", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);
    const written: string[] = [];
    let release = () => {};

    async function* pings() {
      for (let id = 0; id < 3; id++) yield line({ jsonrpc: "2.0", id, method: "ping" });
    }

    const serving = serveMcpStdio(server, {
      input: pings(),
      write: (text) =>
        new Promise<void>((resolve) => {
          written.push(text);
          release = resolve;
        }),
    });

    // Replies go out one at a time, in order, as the writer drains.
    for (let id = 0; id < 3; id++) {
      await vi.waitFor(() => expect(written).toHaveLength(id + 1));
      expect(JSON.parse(written[id] ?? "")).toMatchObject({ id });
      release();
    }

    await serving;

    // A rejected write means the client is gone: in-flight work is cancelled and serving ends.
    let calls = 0;
    await serveMcpStdio(server, {
      input: (async function* () {
        yield line({ jsonrpc: "2.0", id: 1, method: "ping" });
        await new Promise(() => {});
      })(),
      write: () => {
        calls++;

        return Promise.reject(new Error("closed"));
      },
    });
    expect(calls).toBe(1);

    // Aborting returns even while stdin stays open.
    const controller = new AbortController();

    const open = serveMcpStdio(server, {
      input: (async function* () {
        await new Promise(() => {});
        yield "";
      })(),
      write: () => {},
      signal: controller.signal,
    });

    controller.abort();
    await open;
  });

  test("serveMcpStdio handles empty batches, false writer returns, iterator errors, and busy batch limits/IDs", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box);
    await initServer(server, "2025-03-26");

    // 1. Empty batch [] reaches server.handle and returns invalidRequest (-32600).
    const emptyOut = await serveLines(server, ["[]\n"]);
    expect(emptyOut).toEqual([
      expect.objectContaining({
        id: null,
        error: expect.objectContaining({ code: jsonRpcErrorCodes.invalidRequest }),
      }),
    ]);

    // 2. Writer returning false stops serving cleanly even while input stays open.
    let writes = 0;
    await serveMcpStdio(server, {
      input: (async function* () {
        yield line({ jsonrpc: "2.0", id: 1, method: "ping" });
        await new Promise(() => {});
      })(),
      write: () => {
        writes++;

        return false;
      },
    });
    expect(writes).toBe(1);

    // 3. Input iterator rejection calls stop() so queued frames never execute.
    let started: JsonValue[] = [];
    let releaseFirst = () => {};

    const spyServer: SandboxMcpServer = {
      async handle(message) {
        started.push(message);

        if (started.length === 1)
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });

        return { jsonrpc: "2.0", id: 1, result: {} };
      },
    };

    await expect(
      serveMcpStdio(spyServer, {
        input: (async function* () {
          yield line({ jsonrpc: "2.0", id: 1, method: "ping" });
          yield line({ jsonrpc: "2.0", id: 2, method: "ping" });
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("stdin broke");
        })(),
        write: () => {},
        maxInFlight: 1,
        maxQueued: 4,
      }),
    ).rejects.toThrow("stdin broke");

    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toHaveLength(1);

    // 4. Batch exceeding maxInFlight + maxQueued is rejected with per-request Server busy errors preserving IDs.
    const busyOut: JsonValue[] = [];
    await serveMcpStdio(server, {
      input: (async function* () {
        yield line([
          { jsonrpc: "2.0", id: "r1", method: "ping" },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: "r2", method: "ping" },
        ]);
      })(),
      write: (text) => {
        busyOut.push(JSON.parse(text));
      },
      maxInFlight: 1,
      maxQueued: 0,
    });

    expect(busyOut).toEqual([
      [
        expect.objectContaining({
          id: "r1",
          error: expect.objectContaining({ code: jsonRpcErrorCodes.serverBusy }),
        }),
        expect.objectContaining({
          id: "r2",
          error: expect.objectContaining({ code: jsonRpcErrorCodes.serverBusy }),
        }),
      ],
    ]);
  });

  test("serveMcpStdio accepts batches fitting maxInFlight + maxQueued and bounds concurrency per member", async () => {
    await using box = await createSandbox(memory());
    const server = createSandboxMcpServer(box, { allow: ["run"] });
    await initServer(server, "2025-03-26");

    // 17-item tools/list batch with default limits (maxInFlight: 16, maxQueued: 256) succeeds.
    const batch17 = Array.from({ length: 17 }, (_, i) => ({
      jsonrpc: "2.0",
      id: `list-${i}`,
      method: "tools/list",
    }));

    const out17 = await serveLines(server, [line(batch17)]);
    expect(out17).toHaveLength(1);
    const replies17 = expectObjectArray(out17[0]);
    expect(replies17).toHaveLength(17);
    expect(replies17.every((reply) => "result" in reply)).toBe(true);

    // A batch larger than maxInFlight (5 > 2) but within maxInFlight + maxQueued (5 <= 6)
    // runs at most maxInFlight (2) members concurrently even when server allows 16.
    let active = 0;
    let peak = 0;
    const base = memory();

    const tracked: Provider = {
      ...base,
      exec: async (id, input) => {
        active++;
        peak = Math.max(peak, active);

        try {
          await new Promise((resolve) => setTimeout(resolve, 30));

          return await base.exec(id, input);
        } finally {
          active--;
        }
      },
    };

    await using trackedBox = await createSandbox(tracked);
    const trackedServer = createSandboxMcpServer(trackedBox, { allow: ["run"] });
    await initServer(trackedServer, "2025-03-26");

    const batch5 = Array.from({ length: 5 }, (_, i) => runCall(`c-${i}`, "echo ok"));
    const out5: (JsonObject | JsonObject[])[] = [];

    await serveMcpStdio(trackedServer, {
      input: (async function* () {
        yield line(batch5);
      })(),
      write: (text) => {
        const parsed: JsonValue = JSON.parse(text);
        out5.push(Array.isArray(parsed) ? expectObjectArray(parsed) : expectObject(parsed));
      },
      maxInFlight: 2,
      maxQueued: 4,
    });

    expect(out5).toHaveLength(1);
    const replies5 = expectObjectArray(out5[0]);
    expect(replies5).toHaveLength(5);
    expect(replies5.every((reply) => "result" in reply)).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(1);
  });
});
