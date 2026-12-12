---
title: Docker sandbox for AI agents in TypeScript
description: Run your agent's shell commands and file edits in a Docker container from TypeScript, lock the container down, then move the same code to a cloud sandbox by changing one import.
published: 2026-11-01
updated: 2026-12-12
---

**With `@opencoredev/sandbox-sdk`, one TypeScript codebase runs agent shell commands in a local Docker container via `createSandbox(local())` and in a cloud sandbox via `createSandbox(e2b())` (Firecracker microVM) or `daytona()` without changing your agent loop.** `box.run`, `box.files`, and `sandboxTools(box)` stay identical across local Docker and 21 cloud providers.

- **Local to cloud with one import swap:** develop on your laptop over the Docker Unix socket, then point production at E2B, Daytona, Modal, or Vercel Sandbox ([choosing a cloud provider](/docs/getting-started/choose-a-provider)).
- **Explicit container hardening:** set `network: "none"`, `size`, `pidsLimit`, `capDrop: ["ALL"]`, and `securityOpt: ["no-new-privileges"]` through the [local Docker provider reference](/docs/providers/local).
- **Runtime requirement:** ESM only on Node 22+ or Bun 1.3+ ([full installation guide](/docs/getting-started/installation)); `await using` runs natively on Node 24+ and Bun 1.3+, and on Node 22 via `npx tsx` or a `try`/`finally` block.

The short version:

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { local } from "@opencoredev/sandbox-sdk/local";

await using box = await createSandbox(local());
const result = await box.run("uname -a && whoami && pwd");
console.log(result.stdout);
```

`local()` creates a container through the Docker Engine API, `box.run` executes a command inside it, and `await using` removes the container when the block ends. On Node 22 without `npx tsx`, create the container with `const box = await createSandbox(local())` and call `await box.destroy()` in a `finally` block.

## Docker Sandboxes or a container from your own code?

Use [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) (`sbx`) when you want to launch an existing coding agent such as Claude Code inside a Docker-managed environment; use `@opencoredev/sandbox-sdk` when your own TypeScript app or agent loop creates and controls sandboxes programmatically.

| Approach                       | Best for                                                                                        | Isolation boundary                                                                  | Local-to-cloud switch                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Sandbox SDK `local()`**      | Your TypeScript agent or app driving containers via Docker's Unix socket (no Docker CLI needed) | Container sharing the host kernel (or gVisor via `local({ runtime: "runsc" })`)     | Swap `local()` for `e2b()`, `daytona()`, `modal()`, `vercel()`, or 17 other cloud adapters |
| **Docker Sandboxes (`sbx`)**   | Running an existing coding agent (such as Claude Code) in an environment Docker manages         | Docker's managed sandbox runtime                                                    | Local and Docker-hosted cloud via `sbx`                                                    |
| **Sandbox SDK cloud adapters** | Running sandboxes off your machine in production                                                | The provider's boundary (microVM on E2B and Vercel Sandbox; see each provider page) | Same `box.run`, `box.files`, and `sandboxTools(box)` API                                   |

If you only want to run an existing coding agent on your machine without letting it touch the rest of your files, Docker Sandboxes is the better fit. This guide covers the second job: your TypeScript server creates a sandbox, hands tools to a model, reads results, and tears it down.

## What you need

- **Node 22+ or Bun 1.3+ (server-side, ESM only).** Set `"type": "module"` in `package.json` (or use `.mts`). The samples below use `await using`, which Node parses natively from **Node 24** (and Bun 1.3+). Running `node script.mjs` on Node 22 throws `SyntaxError: Unexpected identifier 'box'`; on Node 22, run scripts with `npx tsx` (which compiles `await using`) or replace `await using` with `try { ... } finally { await box.destroy(); }`.
- **A running Docker Engine.** Docker Desktop, OrbStack and Colima all work. `DOCKER_HOST` is optional, but it has to be a local `unix://` socket; remote `tcp://` engines are rejected.

```bash
npm install @opencoredev/sandbox-sdk
```

The first `createSandbox(local())` pulls `node:22-bookworm`, which already has Node, Python 3 and git. Pass `local({ image: "..." })` to use another image; it needs `node`, `git`, `tar`, `setsid`, `nohup`, `mkfifo` and GNU `sed`.

## Run commands and write files

Relative paths resolve against `/workspace` inside the container.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { local } from "@opencoredev/sandbox-sdk/local";

await using box = await createSandbox(local());

await box.files.write("hello.py", 'print("hello from the container")\n');
const result = await box.run("python3 hello.py");

console.log(result.ok, result.exitCode, result.stdout);
// true 0 hello from the container
```

A command that exits non-zero comes back as `ok: false` with its `exitCode`. It doesn't throw, which matters for agents: a failing test is information for the model, not an exception for your code. To stream output while a command runs, iterate the result instead of awaiting it:

```ts
for await (const chunk of box.run("npm install")) {
  process.stdout.write(chunk.text);
}
```

## Give the agent the container as tools

`sandboxTools(box)` turns the sandbox into ready-made tools for your agent framework. The AI SDK version comes from `@opencoredev/sandbox-sdk/ai`. Mastra and the OpenAI Agents SDK have their own subpaths (`/mastra` and `/openai`) with the same tools.

```bash
npm install @opencoredev/sandbox-sdk ai zod
```

```ts
import { generateText, stepCountIs } from "ai";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { local } from "@opencoredev/sandbox-sdk/local";
import { sandboxTools } from "@opencoredev/sandbox-sdk/ai";

await using box = await createSandbox(local());
// Replace with your own repository.
const clone = await box.git.clone("https://github.com/your-org/your-app.git", {
  dir: "app",
  depth: 1,
});
if (!clone.ok) throw new Error(`clone failed: ${clone.stderr}`);

const { text } = await generateText({
  model: "anthropic/claude-opus-5-5",
  tools: sandboxTools(box, { root: "/workspace/app" }),
  stopWhen: stepCountIs(30),
  prompt: "Run the tests in /workspace/app and fix the first failure.",
});

console.log(text);
```

The model string goes through the Vercel AI Gateway, so set `AI_GATEWAY_API_KEY` on your server, or pass any other AI SDK provider's model instead. Like a command, a failed clone returns `ok: false` rather than throwing, so check it before handing the directory to the model.

The model gets seven tools by default: `run`, `read_file`, `write_file`, `edit_file`, `start_process`, `process_logs` and `stop_process`. It runs the tests with `run`, reads the failure with `read_file`, and changes the code with `edit_file`, all inside the container. `stopWhen` caps the number of steps so a confused model can't loop forever.

`root` keeps the file paths the model passes inside one directory. It is a convenience, not a security boundary: a shell command can still `cd` out. The container is the boundary, so the next step is to make it a tighter one.

## Lock the container down

A default container has outbound network access, no CPU or memory limit, and root inside the container. For agent code you usually want less.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { local } from "@opencoredev/sandbox-sdk/local";

const provider = local({
  pidsLimit: 256,
  capDrop: ["ALL"],
  securityOpt: ["no-new-privileges"],
});

await using box = await createSandbox(provider, {
  size: "small",
  network: "none",
  timeoutMs: 30 * 60_000,
});
```

What each option does:

- `network: "none"` cuts the container off from the network. A `fetch` from inside it fails. It also turns off preview URLs, so leave it out if the agent needs to run a dev server you open in a browser.
- `size: "small"` caps the container at 1 CPU and 1024 MiB of memory. `medium` is 2 CPUs and 4096 MiB, `large` is 4 and 8192, or pass `{ cpu, memoryMb }`. Without `size`, Docker sets no limit.
- `pidsLimit` stops a fork bomb from taking the host down with it.
- `capDrop` and `securityOpt` pass straight through to Docker. Dropping all capabilities and setting `no-new-privileges` removes most of what root can do inside the container.
- `timeoutMs` and `idleTimeoutMs` set a lifetime. Docker has no timer of its own, so the SDK checks them when a client reconnects and removes an expired container then. If nothing reconnects, create the containers with your own label, such as `labels: { app: "agent" }`, and schedule `reapSandboxes(local(), { labels: { app: "agent" }, olderThanMs: 30 * 60_000, idleOnly: true })`. The reaper goes by those filters, not by each container's own timeout: it removes every matching container older than `olderThanMs`, and `idleOnly` skips the ones still running a command or process, unless their `timeoutMs` has already passed.

`local()` can't do everything a cloud sandbox can. It has no host allow lists (only `"none"`), no disk size, and no terminals. Asking for one of those fails with an `unsupported` error instead of quietly creating a looser sandbox. The [Local provider page](/docs/providers/local) lists every option and limit.

### How isolated is a container?

A container shares the host's kernel. That is fine for running your own agent against your own repositories during development and in CI. It is not the boundary you want for code from strangers on a machine that holds secrets. You have two ways to raise it:

- Set an OCI runtime such as gVisor: `local({ runtime: "runsc" })`, if your Docker daemon has it registered.
- Run the same code on a cloud provider that gives each sandbox its own microVM, such as E2B or Vercel Sandbox.

The [security reference](/docs/reference/security) covers trust boundaries, secrets redaction and network policy in more detail.

## Move the same code to the cloud

Every provider takes the same calls. To run the agent above on E2B instead of Docker, change the import and the factory:

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";

await using box = await createSandbox(e2b()); // reads E2B_API_KEY
```

`box.run`, `box.files`, `box.git` and `sandboxTools(box)` stay as they are. The same goes for `vercel()`, `daytona()`, `upstash()` and the other providers. Some need their own SDK installed next to this one, such as `@vercel/sandbox` for Vercel. The provider guide linked at the top helps you pick.

Options differ by provider. Allow lists, disk size, pause and snapshots aren't available everywhere, and a provider that can't enforce an option fails with `unsupported` rather than ignoring it. Check the [capability matrix](/docs/reference/capabilities) before you rely on one. For speed and price numbers across providers, see [AI Sandbox Bench](https://aisandboxbench.com).

A common setup is Docker on your machine and a cloud provider in production, chosen by environment:

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { local } from "@opencoredev/sandbox-sdk/local";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";

const provider = process.env.NODE_ENV === "production" ? e2b() : local();
await using box = await createSandbox(provider);
```

## Test without Docker

Unit tests shouldn't start containers. `memory()` is a provider that runs inside your test process: files live in a map, and commands are answered by handlers you write.

```ts
import { createSandbox, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

async function runTests(box: Sandbox) {
  const result = await box.run("npm test");
  return result.ok;
}

const provider = memory({
  handlers: {
    npm: async ({ stdout }) => {
      stdout("1 passing\n");
      return 0;
    },
  },
});

await using box = await createSandbox(provider);
console.log(await runTests(box)); // true
```

Code that takes a `Sandbox` runs the same against `memory()`, `local()` and every cloud provider. [Testing with memory()](/docs/guides/testing-with-memory) shows the full handler API.

## Clean up

`await using` destroys the container when the scope exits, including when your code throws. If you need a sandbox to outlive one request, give it a `key`: then `await using` only disconnects, and the same `key` finds the container again later. [One sandbox per user](/docs/guides/per-user-sandboxes) builds that pattern step by step. Without a `key`, create it with a plain `const` instead of `await using`, and call `box.close()` to disconnect and leave it running or `box.destroy()` to remove it. Containers the SDK creates carry the label `sandbox-sdk=1`, so a scheduled `reapSandboxes` call can remove forgotten ones. [Lifecycle and cleanup](/docs/concepts/lifecycle-and-cleanup) has the details.

## FAQ

### Can I run an AI coding agent in Docker locally and in the cloud with the same code?

Yes, when the agent is your own TypeScript code. Keep the agent loop in your app and select the provider by environment, such as `process.env.NODE_ENV === "production" ? e2b() : local()`, so commands and file edits run in local Docker during development and in an E2B microVM in production. Provider options that aren't supported everywhere fail with `unsupported`; check the [capability matrix](/docs/reference/capabilities) first.

### What are the alternatives to Docker Sandboxes for running AI coding agents from code?

If you want to control sandboxes from TypeScript rather than through Docker's `sbx` CLI, `@opencoredev/sandbox-sdk` lets you target local Docker (`local()`), local execution without Docker ([agentOS](/docs/providers/agentos)), in-process unit tests (`memory()`), or cloud providers such as E2B, Daytona, Modal, and Vercel Sandbox through one API. If you want to run an existing CLI agent like Claude Code inside a managed workspace, [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) is built directly for that workflow.

### Do I need the Docker CLI or Node 24?

You do not need the Docker CLI: `local()` talks directly to the Docker Engine API over its Unix socket. Node 24+ and Bun 1.3+ run the `await using` examples natively; on Node 22, run them with `npx tsx` or clean up in a `try`/`finally` block with `await box.destroy()`.

### Does it work in CI, and can the agent expose a dev server?

Yes on any CI runner with a Docker Engine. Use `memory()` for unit tests and `local()` for integration tests that need a real shell. For dev servers, declare the port with `createSandbox(local(), { ports: [3000] })`, start the server with `box.start`, and call `box.preview(3000)` to get a `http://127.0.0.1` URL on the Docker host ([Dev servers and previews](/docs/guides/dev-servers-and-previews)).

## Next steps

- [Quickstart](/docs/getting-started/quickstart): run your first sandbox in memory, then in Docker, then in the cloud.
- [Give your agent a sandbox](/docs/guides/give-your-agent-a-sandbox): every tool, what the model gets back, and how to limit it.
- [How to add agent sandboxes to your app](/blog/add-agent-sandboxes-to-your-app): a sandbox per user, previews, and switching from Docker to E2B, Daytona or Vercel Sandbox.
- [Local provider reference](/docs/providers/local): every `local()` option.
