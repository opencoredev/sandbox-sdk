import { z } from "zod";
import type { Sandbox } from "./types.js";
import type { JsonValue } from "./shared/json.js";
import {
  createToolRuntime,
  toolDescriptions,
  type SandboxToolsOptions,
  type ToolEvent,
  type ToolLimits,
  type ToolName,
  type ToolResult,
} from "./tool-core.js";

const text = z.string();
const positive = z.number().int().positive();
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const port = positive.max(65535);

export const toolSchemas = {
  run: z.object({ command: text, cwd: text.optional(), timeoutMs: positive.optional() }).strict(),
  read_file: z
    .object({
      path: text,
      offset: z.number().int().nonnegative().optional(),
      limit: positive.optional(),
    })
    .strict(),
  write_file: z.object({ path: text, content: text }).strict(),
  edit_file: z.object({ path: text, find: text.min(1), replace: text }).strict(),
  start_process: z
    .object({ name, command: text, cwd: text.optional(), port: port.optional() })
    .strict(),
  process_logs: z.object({ name, cursor: text.optional() }).strict(),
  stop_process: z.object({ name }).strict(),
  search: z.object({ query: text, path: text.optional(), glob: text.optional() }).strict(),
  list_files: z.object({ path: text.optional(), glob: text.optional() }).strict(),
  changes: z.object({}).strict(),
  preview: z.object({ port, path: text.optional() }).strict(),
};

export { toolDescriptions };

export type { ToolName, ToolEvent, ToolLimits, SandboxToolsOptions, ToolResult };

export type ToolParameters = z.infer<(typeof toolSchemas)[ToolName]>;

export function createSandboxTools(box: Sandbox, options: SandboxToolsOptions = {}) {
  return createToolRuntime(box, options).map((entry) => ({
    name: entry.name,
    description: entry.description,
    inputSchema: toolSchemas[entry.name],
    async execute(
      input: JsonValue,
      emit?: (event: ToolEvent) => void,
      signal?: AbortSignal,
    ): Promise<ToolResult> {
      const outcome = await entry.executeWithVerdict(input, emit, signal);

      return { text: outcome.text };
    },
  }));
}
