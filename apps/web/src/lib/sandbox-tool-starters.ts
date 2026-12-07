/**
 * Build-time starter files, install commands, and capability notes for the
 * Agent sandbox starter generator (/blog/sandbox-tool-starters).
 *
 * Every package range and unsupported-option note matches packages/sdk/package.json
 * and apps/docs/content/reference/capabilities.mdx for @opencoredev/sandbox-sdk 1.5.0.
 */

export const STARTER_TOOL_META = {
  slug: "sandbox-tool-starters",
  title: "Agent sandbox starter generator for TypeScript",
  description:
    "Pick Vercel AI SDK, OpenAI Agents SDK, or Mastra and a sandbox provider to copy a complete TypeScript starter with sandboxTools, pinned install commands, and unsupported-option notes.",
  published: "2026-12-07",
  updated: "2026-12-07",
} as const;

export type FrameworkId = "ai-sdk" | "openai-agents" | "mastra";

export type ProviderId = "e2b" | "daytona" | "vercel" | "local" | "upstash" | "modal" | "memory";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type FrameworkSpec = {
  readonly id: FrameworkId;
  readonly label: string;
  readonly subpath: string;
  readonly packages: readonly string[];
  readonly peerNote: string;
  readonly builtInNote: string;
  readonly bestFor: string;
  readonly docsHref: string;
  readonly docsLabel: string;
  readonly envNote: string;
};

export type ProviderSpec = {
  readonly id: ProviderId;
  readonly label: string;
  readonly factory: string;
  readonly importPath: string;
  readonly extraPackage: string | null;
  readonly envVars: string;
  readonly networkNone: string;
  readonly pauseSupport: string;
  readonly portsSupport: string;
  readonly unsupportedNote: string;
  readonly bestFor: string;
  readonly docsHref: string;
  readonly docsLabel: string;
  readonly createOptions: string;
};

export type StarterEntry = {
  readonly framework: FrameworkId;
  readonly provider: ProviderId;
  readonly filename: string;
  readonly code: string;
  readonly runCommand: string;
  readonly installByManager: Record<PackageManager, string>;
};

export const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

export const FRAMEWORKS: readonly [FrameworkSpec, FrameworkSpec, FrameworkSpec] = [
  {
    id: "ai-sdk",
    label: "Vercel AI SDK",
    subpath: "@opencoredev/sandbox-sdk/ai",
    packages: ["ai@^7.0.143", "zod@^4.6.7"],
    peerNote: "ai ^7.0.143 and zod ^4.6.7",
    builtInNote: "AI SDK experimental_createBashTool wraps one bash tool over a provider adapter",
    bestFor: "AI SDK for streaming tool output to useChat or Next.js routes",
    docsHref: "/docs/integrations/ai-sdk",
    docsLabel: "AI SDK sandboxTools guide",
    envNote:
      "AI_GATEWAY_API_KEY (for Vercel AI Gateway string model IDs; swap model for any AI SDK provider)",
  },
  {
    id: "openai-agents",
    label: "OpenAI Agents SDK",
    subpath: "@opencoredev/sandbox-sdk/openai",
    packages: ["@openai/agents@^0.20.0", "zod@^4.6.7"],
    peerNote: "@openai/agents ^0.20.0 and zod ^4.6.7",
    builtInNote: "OpenAI SandboxAgent uses dedicated sandbox clients such as DockerSandboxClient",
    bestFor: "OpenAI Agents SDK for strict Zod-validated function tools on Agent",
    docsHref: "/docs/integrations/openai-agents",
    docsLabel: "OpenAI Agents SDK integration docs",
    envNote: "OPENAI_API_KEY",
  },
  {
    id: "mastra",
    label: "Mastra",
    subpath: "@opencoredev/sandbox-sdk/mastra",
    packages: ["@mastra/core@^1.78.0", "zod@^4.6.7"],
    peerNote: "@mastra/core ^1.78.0 and zod ^4.6.7",
    builtInNote: "Mastra Workspace attaches a sandbox on workspace instead of tools",
    bestFor: "Mastra for attaching portable sandbox tools alongside Mastra agents",
    docsHref: "/docs/integrations/mastra",
    docsLabel: "Mastra sandbox integration docs",
    envNote: "ANTHROPIC_API_KEY (or any Mastra model provider key)",
  },
] as const;

export const PROVIDERS: readonly [
  ProviderSpec,
  ProviderSpec,
  ProviderSpec,
  ProviderSpec,
  ProviderSpec,
  ProviderSpec,
  ProviderSpec,
] = [
  {
    id: "e2b",
    label: "E2B",
    factory: "e2b()",
    importPath: "@opencoredev/sandbox-sdk/e2b",
    extraPackage: null,
    envVars: "E2B_API_KEY",
    networkNone: "Yes",
    pauseSupport: "Yes (keeps memory)",
    portsSupport: "No (throws unsupported)",
    unsupportedNote:
      "idleTimeoutMs, ports, size presets, and exact CPU/memory sizes throw SandboxError with code unsupported.",
    bestFor: "E2B for cloud microVMs with memory-preserving pause and zero extra npm peers",
    docsHref: "/docs/providers/e2b",
    docsLabel: "E2B provider reference",
    createOptions: "{ timeoutMs: 30 * 60_000 }",
  },
  {
    id: "daytona",
    label: "Daytona",
    factory: "daytona()",
    importPath: "@opencoredev/sandbox-sdk/daytona",
    extraPackage: null,
    envVars: "DAYTONA_API_KEY (set a default region in the Daytona Dashboard)",
    networkNone: "Yes",
    pauseSupport: "No (type error)",
    portsSupport: "No (throws unsupported)",
    unsupportedNote:
      "pause(), terminal(), buildTemplate(), deleteSnapshot(), and ports are unsupported. Previews need a token header unless you pass daytona({ public: true }).",
    bestFor: "Daytona for exact CPU/RAM/disk sizing and idle auto-stop with no extra npm peer",
    docsHref: "/docs/providers/daytona",
    docsLabel: "Daytona provider reference",
    createOptions: "{ idleTimeoutMs: 15 * 60_000, timeoutMs: 60 * 60_000 }",
  },
  {
    id: "vercel",
    label: "Vercel Sandbox",
    factory: "vercel()",
    importPath: "@opencoredev/sandbox-sdk/vercel",
    extraPackage: "@vercel/sandbox@^3.8.0",
    envVars: "OIDC on Vercel, or VERCEL_TOKEN, VERCEL_TEAM_ID, and VERCEL_PROJECT_ID",
    networkNone: "Yes",
    pauseSupport: "Partial (keeps disk, stops processes)",
    portsSupport: "Up to 15 (list dev-server ports in createSandbox)",
    unsupportedNote:
      "idleTimeoutMs, terminal(), buildTemplate(), and deleteSnapshot() are unsupported. Keep the ^3.8.0 range because @vercel/sandbox 5.x is outside the supported peer range.",
    bestFor: "Vercel Sandbox for Vercel deployments using OIDC auth and declared preview ports",
    docsHref: "/docs/providers/vercel",
    docsLabel: "Vercel Sandbox provider reference",
    createOptions: "{ timeoutMs: 30 * 60_000, ports: [3000] }",
  },
  {
    id: "local",
    label: "Local (Docker)",
    factory: "local()",
    importPath: "@opencoredev/sandbox-sdk/local",
    extraPackage: null,
    envVars: "None (requires Docker Engine running; DOCKER_HOST optional)",
    networkNone: "Yes",
    pauseSupport: "Yes",
    portsSupport: "Yes (list dev-server ports in createSandbox)",
    unsupportedNote:
      "Network allow lists, terminal(), buildTemplate(), and deleteSnapshot() are unsupported. local() isolates inside a Docker container on your host, not a separate microVM kernel.",
    bestFor: "Local Docker for offline development and CI without cloud accounts or keys",
    docsHref: "/docs/providers/local",
    docsLabel: "Local Docker provider reference",
    createOptions: '{ network: "none" }',
  },
  {
    id: "upstash",
    label: "Upstash Box",
    factory: "upstash()",
    importPath: "@opencoredev/sandbox-sdk/upstash",
    extraPackage: "@upstash/box@^0.7.9",
    envVars: "UPSTASH_BOX_API_KEY",
    networkNone: "Yes",
    pauseSupport: "Partial (keeps disk, stops processes)",
    portsSupport: "No (throws unsupported)",
    unsupportedNote:
      "idleTimeoutMs, timeoutMs, ports, exact size, terminal(), buildTemplate(), and deleteSnapshot() are unsupported. Keep the ^0.7.9 range on @upstash/box.",
    bestFor: "Upstash Box for cloud containers with filesystem snapshots and size presets",
    docsHref: "/docs/providers/upstash",
    docsLabel: "Upstash Box provider reference",
    createOptions: "",
  },
  {
    id: "modal",
    label: "Modal",
    factory: "modal()",
    importPath: "@opencoredev/sandbox-sdk/modal",
    extraPackage: "modal@^0.11.1",
    envVars: "MODAL_TOKEN_ID and MODAL_TOKEN_SECRET (or modal setup)",
    networkNone: "Yes",
    pauseSupport: "No (type error)",
    portsSupport: "Yes (list dev-server ports in createSandbox)",
    unsupportedNote:
      "pause() and terminal() are unsupported. Keep the ^0.11.1 range because modal 0.12 is outside the supported peer range.",
    bestFor: "Modal for custom CPU/memory sizing, image templates, and declared ports over gRPC",
    docsHref: "/docs/providers/modal",
    docsLabel: "Modal provider reference",
    createOptions: "{ timeoutMs: 30 * 60_000 }",
  },
  {
    id: "memory",
    label: "Memory (tests)",
    factory: "memory()",
    importPath: "@opencoredev/sandbox-sdk/memory",
    extraPackage: null,
    envVars: "None (runs in-process; no Docker, cloud account, or LLM key needed)",
    networkNone: "Recorded (not enforced)",
    pauseSupport: "No (type error)",
    portsSupport: "No (throws unsupported)",
    unsupportedNote:
      "memory() is an in-process fake for unit tests. pause(), snapshot(), ports, size presets, exact size, and terminal() are unsupported, and network policies are recorded only.",
    bestFor: "Memory for fast unit tests of sandboxTools without cloud accounts or API keys",
    docsHref: "/docs/providers/memory",
    docsLabel: "Memory test provider reference",
    createOptions: "",
  },
] as const;

export const STARTER_FAQS = [
  {
    question: "How do I give my Vercel AI SDK agent a sandbox to run shell commands?",
    answer:
      "Install @opencoredev/sandbox-sdk, ai, and zod, create a sandbox with createSandbox(provider), and pass sandboxTools(box) from @opencoredev/sandbox-sdk/ai into generateText or streamText. The model gets run, read_file, write_file, edit_file, start_process, process_logs, and stop_process, and swapping the provider factory moves the agent between E2B, Daytona, Vercel Sandbox, Modal, Upstash Box, and local Docker.",
  },
  {
    question: "How do I add a sandbox tool to the OpenAI Agents SDK in TypeScript?",
    answer:
      "Import sandboxTools from @opencoredev/sandbox-sdk/openai and pass sandboxTools(box) as the tools array on new Agent. Each tool is a strict FunctionTool backed by a Zod schema, so the same agent code runs across cloud providers and local Docker without rewriting tool definitions.",
  },
  {
    question: "How do I give a Mastra agent a sandbox without tying it to one host?",
    answer:
      "Import sandboxTools from @opencoredev/sandbox-sdk/mastra and pass sandboxTools(box) to new Agent({ tools }). Unlike Mastra Workspace, which attaches one sandbox on the workspace field, sandboxTools lets you change providers in one import and one createSandbox call.",
  },
  {
    question: "How do I test agent sandbox tools without creating real cloud sandboxes?",
    answer:
      "Select the Memory (tests) provider above. createSandbox(memory()) runs an in-process filesystem and shell fake with no credentials or network calls, so you can invoke sandboxTools(box) directly in Node.js or Bun tests before pointing the same code at E2B, Daytona, or Vercel Sandbox.",
  },
  {
    question:
      "How is @opencoredev/sandbox-sdk different from Cloudflare Sandbox SDK or sandbox-sdk.sh?",
    answer:
      "OpenCore's @opencoredev/sandbox-sdk at sandbox-sdk.app is an MIT-licensed, server-side TypeScript library for Node.js 22+ and Bun 1.3+ that works across 21 cloud providers plus local Docker, agentOS, and memory(). Cloudflare's @cloudflare/sandbox targets Cloudflare Workers and Durable Objects, and sandbox-sdk.sh (@sandbox-sdk/core) is a separate project.",
  },
] as const;

function quoteArg(pkg: string): string {
  return pkg.includes("^") || pkg.includes("<") || pkg.includes(">") ? `"${pkg}"` : pkg;
}

function formatInstall(manager: PackageManager, packages: readonly string[]): string {
  const args = packages.map(quoteArg).join(" ");

  switch (manager) {
    case "npm":
      return `npm install ${args}`;
    case "pnpm":
      return `pnpm add ${args}`;
    case "yarn":
      return `yarn add ${args}`;
    case "bun":
      return `bun add ${args}`;
    default: {
      const exhaustive: never = manager;

      return exhaustive;
    }
  }
}

function buildInstallCommands(
  framework: FrameworkSpec,
  provider: ProviderSpec,
): Record<PackageManager, string> {
  const packages = [
    "@opencoredev/sandbox-sdk",
    ...framework.packages,
    ...(provider.extraPackage ? [provider.extraPackage] : []),
  ];

  return {
    npm: formatInstall("npm", packages),
    pnpm: formatInstall("pnpm", packages),
    yarn: formatInstall("yarn", packages),
    bun: formatInstall("bun", packages),
  };
}

function createCall(provider: ProviderSpec): string {
  return provider.createOptions
    ? `createSandbox(${provider.factory}, ${provider.createOptions})`
    : `createSandbox(${provider.factory})`;
}

function buildMemoryStarter(framework: FrameworkSpec): string {
  switch (framework.id) {
    case "ai-sdk":
      return `import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import { sandboxTools } from "@opencoredev/sandbox-sdk/ai";

await using box = await createSandbox(memory());
await box.files.write("notes.txt", "hello from memory\\n");

const tools = sandboxTools(box, { root: "/workspace" });
const runTool = tools.run;

if (!runTool?.execute) throw new Error("Expected run tool");

const result = runTool.execute(
  { command: "cat notes.txt" },
  { toolCallId: "test-1", messages: [] },
);

let finalText = "";
if (Symbol.asyncIterator in result) {
  for await (const chunk of result) {
    finalText = chunk.text;
  }
}

console.log(finalText);`;

    case "openai-agents":
      return `import { RunContext } from "@openai/agents";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import { sandboxTools } from "@opencoredev/sandbox-sdk/openai";

await using box = await createSandbox(memory());
await box.files.write("notes.txt", "hello from memory\\n");

const tools = sandboxTools(box, { root: "/workspace" });
const runTool = tools.find((entry) => entry.name === "run");

if (!runTool || runTool.type !== "function") {
  throw new Error("Expected run function tool");
}

const output = await runTool.invoke(
  new RunContext(),
  JSON.stringify({ command: "cat notes.txt", cwd: null, timeoutMs: null }),
);

console.log(output);`;

    case "mastra":
      return `import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import { sandboxTools } from "@opencoredev/sandbox-sdk/mastra";

await using box = await createSandbox(memory());
await box.files.write("notes.txt", "hello from memory\\n");

const tools = sandboxTools(box, { root: "/workspace" });
const runTool = tools.run;

if (!runTool?.execute) throw new Error("Expected run tool");

const result = await runTool.execute({ command: "cat notes.txt" }, {});
console.log(result);`;

    default: {
      const exhaustive: never = framework.id;

      return exhaustive;
    }
  }
}

function buildAgentStarter(framework: FrameworkSpec, provider: ProviderSpec): string {
  if (provider.id === "memory") {
    return buildMemoryStarter(framework);
  }

  const factoryName = provider.factory.replace("()", "");
  const factoryImport = `import { ${factoryName} } from "${provider.importPath}";`;
  const boxInit = `await using box = await ${createCall(provider)};`;

  switch (framework.id) {
    case "ai-sdk":
      return `import { generateText, stepCountIs } from "ai";
import { createSandbox } from "@opencoredev/sandbox-sdk";
${factoryImport}
import { sandboxTools } from "@opencoredev/sandbox-sdk/ai";

${boxInit}

const { text } = await generateText({
  model: "anthropic/claude-opus-5.5",
  tools: sandboxTools(box, { root: "/workspace" }),
  stopWhen: stepCountIs(20),
  prompt: "Create hello.js in /workspace, run it with node, and report its output.",
});

console.log(text);`;

    case "openai-agents":
      return `import { Agent, run } from "@openai/agents";
import { createSandbox } from "@opencoredev/sandbox-sdk";
${factoryImport}
import { sandboxTools } from "@opencoredev/sandbox-sdk/openai";

${boxInit}

const coder = new Agent({
  name: "Coder",
  instructions: "You work inside a Linux sandbox. Verify every change by running it.",
  tools: sandboxTools(box, { root: "/workspace" }),
});

const result = await run(
  coder,
  "Create hello.js in /workspace, run it with node, and report its output.",
);
console.log(result.finalOutput);`;

    case "mastra":
      return `import { Agent } from "@mastra/core/agent";
import { createSandbox } from "@opencoredev/sandbox-sdk";
${factoryImport}
import { sandboxTools } from "@opencoredev/sandbox-sdk/mastra";

${boxInit}

const coder = new Agent({
  id: "coder",
  name: "Coder",
  instructions: "You work inside a Linux sandbox. Verify every change by running it.",
  model: "anthropic/claude-opus-5-5",
  tools: sandboxTools(box, { root: "/workspace" }),
});

const result = await coder.generate(
  "Create hello.js in /workspace, run it with node, and report its output.",
);
console.log(result.text);`;

    default: {
      const exhaustive: never = framework.id;

      return exhaustive;
    }
  }
}

function buildEntry(framework: FrameworkSpec, provider: ProviderSpec): StarterEntry {
  const filename = provider.id === "memory" ? "sandbox-tools.smoke.mts" : "agent.mts";

  return {
    framework: framework.id,
    provider: provider.id,
    filename,
    code: buildAgentStarter(framework, provider),
    runCommand: `npx tsx ${filename}`,
    installByManager: buildInstallCommands(framework, provider),
  };
}

function buildProviderMap(framework: FrameworkSpec): Record<ProviderId, StarterEntry> {
  const [e2b, daytona, vercel, local, upstash, modal, memory] = PROVIDERS;

  return {
    e2b: buildEntry(framework, e2b),
    daytona: buildEntry(framework, daytona),
    vercel: buildEntry(framework, vercel),
    local: buildEntry(framework, local),
    upstash: buildEntry(framework, upstash),
    modal: buildEntry(framework, modal),
    memory: buildEntry(framework, memory),
  };
}

export function buildAllStarters(): Record<FrameworkId, Record<ProviderId, StarterEntry>> {
  const [aiSdk, openaiAgents, mastra] = FRAMEWORKS;

  return {
    "ai-sdk": buildProviderMap(aiSdk),
    "openai-agents": buildProviderMap(openaiAgents),
    mastra: buildProviderMap(mastra),
  };
}
