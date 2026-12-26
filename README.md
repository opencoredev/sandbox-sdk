<p align="center">
  <a href="https://sandbox-sdk.app">
    <img alt="Sandbox SDK. Sandboxes for your agents and your users. Run commands, edit files and serve previews with one TypeScript API on E2B, Vercel, Daytona, Upstash, Railway, Luxor, Docker, Freestyle, Superserve, boxd, Boat, Sandboxer, agentOS or your own provider." src="./.github/banner.png" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://sandbox-sdk.app/docs">Docs</a> ·
  <a href="https://sandbox-sdk.app/docs/getting-started/quickstart">Quickstart</a> ·
  <a href="https://sandbox-sdk.app/docs/providers">Providers</a> ·
  <a href="https://www.npmjs.com/package/@opencoredev/sandbox-sdk">npm</a> ·
  <a href="./packages/sdk/CHANGELOG.md">Changelog</a>
</p>

Sandbox SDK gives your server-side TypeScript one API for creating sandboxes, running commands, editing files and serving previews. The same code runs on 21 cloud providers, including E2B, Daytona, Vercel Sandbox and Upstash Box, in Docker on your own machine, or in agentOS inside your Node.js process. Switching providers means changing one import.

> [!NOTE]
> Coming from 0.2? 1.0 changes the API. [Upgrade from 0.2](https://sandbox-sdk.app/docs/upgrade-from-0-2) walks through each change.

## Install

```sh
npm install @opencoredev/sandbox-sdk
```

It needs Node.js 22+ or Bun 1.3+ on a server, or [Cloudflare Workers](https://sandbox-sdk.app/docs/integrations/cloudflare-workers) with E2B; other edge runtimes are not supported. E2B, Daytona, Freestyle, Superserve, Instabox, Maritime, Styne, Buddy, Agent 37, Boat and Sandboxer call their HTTP API directly and need nothing else. The other providers load their own SDK as an optional peer, so you install only the ones you use, such as `npm install @vercel/sandbox`.

## Quickstart

This runs with no account and no Docker. `memory()` is an in-process fake sandbox for trying the API and for tests.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

await using box = await createSandbox(memory());

await box.files.write("hello.txt", "hello from the sandbox\n");
const result = await box.run("cat hello.txt");
console.log(result.ok, result.stdout); // true "hello from the sandbox\n"
```

For a real Linux machine, swap the provider. Nothing else changes.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";

// Reads E2B_API_KEY from the environment. No extra package needed.
await using box = await createSandbox(e2b());

await box.files.write("hello.py", "print('hello from the sandbox')");
const result = await box.run("python3 hello.py");
console.log(result.stdout); // "hello from the sandbox\n"
```

`await using` deletes a sandbox created without a `key` when the scope ends, even if your code throws. With a `key`, it calls `close()` and leaves the sandbox running; call `destroy()` when you are done with it. A command that exits non-zero resolves with `ok: false` instead of throwing.

## What a sandbox can do

| Task                                          | API                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Run a command, stream its output, time it out | `box.run("npm test")`, `` box.$`git checkout ${branch}` ``                                                 |
| Read, write, edit, copy, move, chmod, search  | `box.files.write()`, `append()`, `read()`, `edit()`, `copy()`, `move()`, `chmod()`, `search()`, `upload()` |
| Start a dev server and wait until it answers  | `box.start("npm run dev", { ready: { port: 3000 } })`                                                      |
| Get a URL for a port                          | `box.preview(3000)`                                                                                        |
| Clone, commit and push without leaking tokens | `box.git.clone()`, `commit()`, `push()`                                                                    |
| Pause, resume and snapshot                    | `box.pause()`, `box.resume()`, `box.snapshot()`                                                            |
| Find the same sandbox on the next request     | `createSandbox(provider, { key: "user:123" })`                                                             |
| Retry and observe lifecycle events            | `withRetry()`, `createSandbox(provider, { onEvent })`                                                      |
| Drive sandboxes from the terminal or MCP      | `npx @opencoredev/sandbox-sdk doctor\|run\|mcp`, `/mcp`                                                    |

Pause and snapshot exist only on providers that support them, and TypeScript knows which ones do. Every failure is a `SandboxError` with a `code` you can branch on. The [package README](./packages/sdk/README.md) covers the full API.

## Give an agent a sandbox

`sandboxTools` turns a sandbox into tools an agent can call: `run`, `read_file`, `write_file`, `edit_file`, and background process control. Secrets you register never reach the model.

This example uses the AI SDK and E2B. Install `ai` and `zod` next to the SDK (E2B calls its HTTP API directly and needs no extra package):

```sh
npm install ai zod
```

The model string goes through the Vercel AI Gateway, so set `AI_GATEWAY_API_KEY` on your server along with `E2B_API_KEY`. Any AI SDK provider works in its place.

```ts
import { generateText, stepCountIs } from "ai";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { sandboxTools } from "@opencoredev/sandbox-sdk/ai";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";

await using box = await createSandbox(e2b());
await box.git.clone("https://github.com/opencoredev/sandbox-sdk", { dir: "app", depth: 1 });

const { text } = await generateText({
  model: "anthropic/claude-opus-5-5",
  tools: sandboxTools(box, { root: "/workspace/app" }),
  stopWhen: stepCountIs(20),
  prompt: "Run the tests and fix the first failure.",
});
```

The same tools come for Mastra (`/mastra`), the OpenAI Agents SDK (`/openai`), zero-dependency MCP (`/mcp`), and any other framework (`/tools`). See [agent tools](https://sandbox-sdk.app/docs/reference/agent-tools) and [MCP](https://sandbox-sdk.app/docs/integrations/mcp) for options.

## CLI and MCP

Use the built-in `sandbox-sdk` CLI to verify your environment, run commands, inspect sandboxes, or expose a sandbox over MCP stdio with zero extra packages:

```sh
npx @opencoredev/sandbox-sdk doctor
npx @opencoredev/sandbox-sdk providers --configured
npx @opencoredev/sandbox-sdk run --provider memory "echo hello"
SANDBOX_PROVIDER=e2b npx @opencoredev/sandbox-sdk mcp
```

See the [CLI reference](https://sandbox-sdk.app/docs/reference/cli) for all flags, `--secret-env` handling, and exit codes.

## Providers

| Provider                                                               | Import                                  | Install                       |
| ---------------------------------------------------------------------- | --------------------------------------- | ----------------------------- |
| [E2B](https://sandbox-sdk.app/docs/providers/e2b)                      | `@opencoredev/sandbox-sdk/e2b`          | nothing                       |
| [Daytona](https://sandbox-sdk.app/docs/providers/daytona)              | `@opencoredev/sandbox-sdk/daytona`      | nothing                       |
| [Vercel Sandbox](https://sandbox-sdk.app/docs/providers/vercel)        | `@opencoredev/sandbox-sdk/vercel`       | `@vercel/sandbox`             |
| [Modal](https://sandbox-sdk.app/docs/providers/modal)                  | `@opencoredev/sandbox-sdk/modal`        | `modal`                       |
| [Baseten](https://sandbox-sdk.app/docs/providers/baseten)              | `@opencoredev/sandbox-sdk/baseten`      | `@basetenlabs/sandbox`        |
| [Instabox](https://sandbox-sdk.app/docs/providers/instabox)            | `@opencoredev/sandbox-sdk/instabox`     | nothing                       |
| [Archil](https://sandbox-sdk.app/docs/providers/archil)                | `@opencoredev/sandbox-sdk/archil`       | `disk`                        |
| [Maritime](https://sandbox-sdk.app/docs/providers/maritime)            | `@opencoredev/sandbox-sdk/maritime`     | nothing                       |
| [Buddy](https://sandbox-sdk.app/docs/providers/buddy)                  | `@opencoredev/sandbox-sdk/buddy`        | nothing                       |
| [Agent 37](https://sandbox-sdk.app/docs/providers/agent37)             | `@opencoredev/sandbox-sdk/agent37`      | nothing                       |
| [Styne](https://sandbox-sdk.app/docs/providers/styne)                  | `@opencoredev/sandbox-sdk/styne`        | nothing                       |
| [microsandbox](https://sandbox-sdk.app/docs/providers/microsandbox)    | `@opencoredev/sandbox-sdk/microsandbox` | `@microsandbox/remote`        |
| [Upstash Box](https://sandbox-sdk.app/docs/providers/upstash)          | `@opencoredev/sandbox-sdk/upstash`      | `@upstash/box`                |
| [Railway](https://sandbox-sdk.app/docs/providers/railway)              | `@opencoredev/sandbox-sdk/railway`      | `railway`                     |
| [Luxor](https://sandbox-sdk.app/docs/providers/tenki)                  | `@opencoredev/sandbox-sdk/tenki`        | `@tenkicloud/sandbox`         |
| [boxd](https://sandbox-sdk.app/docs/providers/boxd)                    | `@opencoredev/sandbox-sdk/boxd`         | `@boxd-sh/sdk`                |
| [Freestyle](https://sandbox-sdk.app/docs/providers/freestyle)          | `@opencoredev/sandbox-sdk/freestyle`    | nothing                       |
| [Superserve](https://sandbox-sdk.app/docs/providers/superserve)        | `@opencoredev/sandbox-sdk/superserve`   | nothing                       |
| [Boat](https://sandbox-sdk.app/docs/providers/boat)                    | `@opencoredev/sandbox-sdk/boat`         | nothing                       |
| [Sandboxer](https://sandbox-sdk.app/docs/providers/sandboxer)          | `@opencoredev/sandbox-sdk/sandboxer`    | nothing                       |
| [Beam](https://sandbox-sdk.app/docs/providers/beam)                    | `@opencoredev/sandbox-sdk/beam`         | `@beamcloud/beam-js`          |
| [Docker on your machine](https://sandbox-sdk.app/docs/providers/local) | `@opencoredev/sandbox-sdk/local`        | nothing; needs Docker running |
| [agentOS](https://sandbox-sdk.app/docs/providers/agentos)              | `@opencoredev/sandbox-sdk/agentos`      | `@rivet-dev/agentos-core`     |
| Memory, for tests                                                      | `@opencoredev/sandbox-sdk/memory`       | nothing                       |

[Compare providers](https://sandbox-sdk.app/docs/providers) for credentials, capabilities and preview rules. To add your own, implement `Provider` from `@opencoredev/sandbox-sdk/provider` and test it with `runConformance` from `@opencoredev/sandbox-sdk/testing`.

## Guides

- [Untrusted code sandbox options builder](https://sandbox-sdk.app/blog/sandbox-options-builder): tick network, timeout, and size limits for LLM code in Node.js and see which providers enforce them or throw `unsupported`.
- [Agent sandbox starter generator](https://sandbox-sdk.app/blog/sandbox-tool-starters): pick Vercel AI SDK, OpenAI Agents SDK, or Mastra and a provider to copy a complete runnable `sandboxTools` starter.
- [How to add agent sandboxes to your app in TypeScript](https://sandbox-sdk.app/blog/add-agent-sandboxes-to-your-app): a sandbox per user or chat, tools for the model, previews, and switching providers.
- [Docker sandbox for AI agents in TypeScript](https://sandbox-sdk.app/blog/docker-sandbox-for-ai-agents): run an agent's commands in a container, lock it down, then move to a cloud provider.
- [E2B Embed: self-host E2B or use plain Docker](https://sandbox-sdk.app/blog/e2b-self-hosted): run E2B on your own machine, or the same sandbox code in Docker.
- [E2B SDK and API in TypeScript, with examples](https://sandbox-sdk.app/blog/e2b-sdk-api-typescript): the `e2b` package, E2B's REST API, and the same task on Daytona.
- [Daytona SDK and API in TypeScript, with examples](https://sandbox-sdk.app/blog/daytona-sdk-api-typescript): `@daytona/sdk`, Daytona's REST and toolbox APIs, and moving code from E2B.
- [OpenAI Agents SDK sandbox in TypeScript](https://sandbox-sdk.app/blog/openai-agents-sdk-sandbox-typescript): OpenAI's `SandboxAgent` and its sandbox clients next to `sandboxTools` on a regular `Agent`, and when to use which.
- [Node.js sandbox: vm, isolated-vm, Docker or a microVM](https://sandbox-sdk.app/blog/nodejs-sandbox): which ways to run untrusted code from Node.js hold up, with tested code for each.

More on the [blog](https://sandbox-sdk.app/blog).

## Repository

| Path                             | What it holds                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| [`packages/sdk`](./packages/sdk) | The `@opencoredev/sandbox-sdk` package                                                   |
| [`examples`](./examples)         | Runnable examples, starting with [getting-started](./examples/getting-started)           |
| [`bench`](./bench)               | The provider benchmark harness                                                           |
| [`apps/docs`](./apps/docs)       | The documentation site                                                                   |
| [`apps/web`](./apps/web)         | The landing page, and the logo and social images in [`apps/web/brand`](./apps/web/brand) |
| [`docs`](./docs)                 | The design spec and adapter notes for contributors; user docs live in `apps/docs`        |

[EARLY_ACCESS.md](./EARLY_ACCESS.md) has per-provider setup notes and known limits. Release steps are in [RELEASING.md](./RELEASING.md). Report bugs in [issues](https://github.com/opencoredev/sandbox-sdk/issues).

## License

[MIT](./LICENSE) © OpenCore
