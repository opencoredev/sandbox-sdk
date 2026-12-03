import { describe, expect, test } from "vitest";
import { createSandbox, SandboxError, type Sandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import {
  createSandboxMcpServer,
  jsonRpcErrorCodes,
  serveMcpStdio,
  supportedProtocolVersions,
  type McpResponse,
} from "../src/mcp.js";
import { parseToolInput, type ToolName } from "../src/tool-core.js";
import { toolSchemas } from "../src/tools.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../src/shared/json.js";
import { isString } from "../src/shared/narrow.js";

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
        params: { protocolVersion: "2025-06-18" },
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
        params: { protocolVersion: "2025-03-26" },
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
});
