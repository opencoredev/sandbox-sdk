import { defineConfig } from "blume";
import { posthog } from "blume/analytics";

import site from "../../vercel.json" with { type: "json" };
import { providerTabsMarkdown } from "./components/providers.ts";
import { sandboxDark } from "./themes/code";

type Redirect = NonNullable<Parameters<typeof defineConfig>[0]["redirects"]>[number];

const base = "/docs";

/**
 * The repo's vercel.json is the one list of redirects, and Vercel answers them
 * with real 308s. The ones that start and end in the docs come through here too,
 * written relative to the base as Blume expects, so `blume validate` checks each
 * target is a page and a host that skips vercel.json still gets a redirect page.
 */
const docsRedirects = site.redirects.flatMap(({ source, destination }): Redirect[] => {
  const from = withinBase(source);
  const to = withinBase(destination);

  return from && to ? [{ from, to, status: 308 }] : [];
});

function withinBase(path: string): string | undefined {
  if (path === base) return "/";

  return path.startsWith(`${base}/`) ? path.slice(base.length) : undefined;
}

const llmsDetails = `**When to use Sandbox SDK.** Use it when server-side TypeScript (Node 22+ or Bun 1.3+) needs an isolated Linux machine to:

- give an AI agent tools to run commands, read and edit files, and start dev servers (AI SDK, Mastra, OpenAI Agents SDK, or MCP via \`@opencoredev/sandbox-sdk/mcp\`);
- run code a user or a model wrote, such as an AI app builder with a live preview;
- inspect providers, run commands, and serve MCP from the terminal with the built-in \`sandbox-sdk\` CLI (\`doctor\`, \`providers\`, \`run\`, \`exec\`, \`list\`, \`mcp\`);
- keep one long-lived sandbox per user or project and find it again by key, with client-level \`onEvent\` observability and \`withRetry\`;
- switch between Docker or agentOS on your own machine, E2B, Vercel Sandbox, Modal, Baseten, Beam, Daytona, Upstash Box, Railway, Boat, Sandboxer, Luxor, Superserve, boxd, Freestyle, Instabox, Archil, Maritime, microsandbox, Styne, Buddy, and Agent 37 without rewriting code;
- test all of the above offline with the in-process \`memory()\` provider.

It is OpenCore's \`@opencoredev/sandbox-sdk\` at sandbox-sdk.app, MIT-licensed, not Cloudflare's [\`@cloudflare/sandbox\`](https://www.npmjs.com/package/@cloudflare/sandbox), and a separate project from sandbox-sdk.sh and its \`@sandbox-sdk/core\` package. The latest npm release is 1.5.0 (December 4, 2026), with 21 cloud provider adapters plus Local (Docker), agentOS, and Memory. It is not a hosted service: it calls each provider's HTTP API or SDK with your keys, and nothing runs between you and the provider. It does not run in the browser, since provider keys must stay on a server, and it needs Node.js, Bun, or, with the E2B provider, [Cloudflare Workers](https://sandbox-sdk.app/docs/integrations/cloudflare-workers). Other edge runtimes, such as Vercel Edge Functions and Deno Deploy, are not supported. It is not an isolation layer of its own: the provider supplies the security boundary.

**How an agent should use it.**

1. Install the package: \`npm i @opencoredev/sandbox-sdk\` or \`bun add @opencoredev/sandbox-sdk\`. E2B, Daytona, Freestyle, Superserve, Instabox, Maritime, Styne, Buddy, Agent 37, Boat, and Sandboxer need nothing else. For Vercel, Modal, Baseten, Beam, Archil, microsandbox, Upstash Box, Railway, Luxor, boxd, or agentOS, install that provider's SDK next to it (\`@vercel/sandbox@^3.8.0\`, \`modal@^0.11.1\`, \`@basetenlabs/sandbox@^0.5.0\`, \`@beamcloud/beam-js@^1.1.6\`, \`disk\`, \`@microsandbox/remote@^0.8.7\`, \`@upstash/box@^0.7.9\`, \`railway\`, \`@tenkicloud/sandbox\`, \`@boxd-sh/sdk\`, or \`@rivet-dev/agentos-core@0.4.1\`).
2. Start with \`memory()\` from \`@opencoredev/sandbox-sdk/memory\` (no machine, no keys), then \`local()\` from \`/local\` (Docker), following the [Quickstart](https://sandbox-sdk.app/docs/getting-started/quickstart).
3. Create sandboxes with \`createSandbox(provider, options)\` and \`await using\` (Node parses \`await using\` from Node 24; on Node 22, run the file with \`tsx\` or Bun). Pass \`key\` to get the same sandbox back on the next request.
4. A non-zero exit code is a result, not an error: check \`result.ok\`. The SDK throws only \`SandboxError\`; branch on \`error.code\` ([errors](https://sandbox-sdk.app/docs/reference/errors)).
5. Check an option against the [capability matrix](https://sandbox-sdk.app/docs/reference/capabilities) before using it. An option a provider can't enforce fails with \`unsupported\` instead of being ignored.
6. For agent tools, import \`sandboxTools\` from \`/ai\`, \`/mastra\`, or \`/openai\`, or serve zero-dependency MCP from \`@opencoredev/sandbox-sdk/mcp\` ([agent tools](https://sandbox-sdk.app/docs/reference/agent-tools), [MCP](https://sandbox-sdk.app/docs/integrations/mcp)).
7. For CLI workflows, run \`npx @opencoredev/sandbox-sdk doctor\`, \`providers\`, \`run\`, \`exec\`, \`list\`, or \`mcp\` ([CLI](https://sandbox-sdk.app/docs/reference/cli)).

Guides: the [blog](https://sandbox-sdk.app/blog) ([RSS](https://sandbox-sdk.app/blog/rss.xml)) walks through whole tasks, such as the [Agent sandbox starter generator](https://sandbox-sdk.app/blog/sandbox-tool-starters), [How to add agent sandboxes to your app in TypeScript](https://sandbox-sdk.app/blog/add-agent-sandboxes-to-your-app), [Docker sandbox for AI agents in TypeScript](https://sandbox-sdk.app/blog/docker-sandbox-for-ai-agents), [E2B Embed: self-host E2B or use plain Docker](https://sandbox-sdk.app/blog/e2b-self-hosted), [E2B SDK and API in TypeScript, with examples](https://sandbox-sdk.app/blog/e2b-sdk-api-typescript), [Daytona SDK and API in TypeScript, with examples](https://sandbox-sdk.app/blog/daytona-sdk-api-typescript), [OpenAI Agents SDK sandbox in TypeScript](https://sandbox-sdk.app/blog/openai-agents-sdk-sandbox-typescript), and [Node.js sandbox: vm, isolated-vm, Docker or a microVM](https://sandbox-sdk.app/blog/nodejs-sandbox).

Source: [github.com/opencoredev/sandbox-sdk](https://github.com/opencoredev/sandbox-sdk). Package: [@opencoredev/sandbox-sdk on npm](https://www.npmjs.com/package/@opencoredev/sandbox-sdk).`;

export default defineConfig({
  title: "Sandbox SDK",
  description:
    "Sandboxes for your agents and your users. Any provider, one line. One TypeScript API over Docker, agentOS, E2B, Vercel Sandbox, Modal, Baseten, Beam, Daytona, Upstash Box, Railway, Boat, Sandboxer, Luxor, Superserve, boxd, Freestyle, Instabox, Archil, Maritime, microsandbox, Styne, Buddy, and Agent 37, called with your own keys.",
  lastModified: "git",
  logo: { image: "/logo.svg", text: "Sandbox SDK", href: "https://sandbox-sdk.app" },
  content: {
    root: "content",
  },
  deployment: {
    base,
    site: "https://sandbox-sdk.app",
  },
  github: {
    owner: "opencoredev",
    repo: "sandbox-sdk",
    dir: "apps/docs",
  },
  redirects: docsRedirects,
  // The same PostHog project and settings as the landing page (apps/web/src/lib/posthog.ts),
  // so a visitor keeps one ID from / into /docs. Blume loads it in production builds only.
  analytics: [
    posthog({
      key: "phc_zxoHDZFt8NiXpZyfWXpHQnhxSd4h7xqgHkkpiyHgwPbq",
      defaults: "2026-08-30",
      capture_pageview: "history_change",
      capture_pageleave: true,
      capture_performance: { web_vitals: true, network_timing: false },
      autocapture: { capture_copied_text: false },
      disable_session_recording: true,
      disable_surveys: true,
      enable_heatmaps: false,
      capture_dead_clicks: false,
      respect_dnt: true,
      person_profiles: "identified_only",
    }),
  ],
  navigation: {
    cta: { href: "https://github.com/opencoredev/sandbox-sdk", label: "GitHub" },
    // The repo link is the only thing in Blume's site footer, so hiding it drops
    // the footer. GitHub stays one click away through the header CTA above.
    repo: false,
    sidebar: {
      display: "group",
      items: [
        { label: "Overview", root: "/", icon: "home" },
        { label: "Install", root: "/getting-started/installation", icon: "package" },
        { label: "Quickstart", root: "/getting-started/quickstart", icon: "rocket" },
        { label: "Choose a provider", root: "/getting-started/choose-a-provider", icon: "route" },
        {
          label: "Providers",
          icon: "server",
          collapsed: false,
          items: [
            { label: "Compare providers", root: "/providers", icon: "table-2" },
            { label: "Local (Docker)", root: "/providers/local", icon: "/integrations/docker.svg" },
            {
              label: "Local (agentOS)",
              root: "/providers/agentos",
              icon: "/integrations/agentos.svg",
            },
            { label: "E2B", root: "/providers/e2b", icon: "/integrations/e2b.svg" },
            { label: "bead", root: "/providers/bead", icon: "server" },
            {
              label: "Vercel Sandbox",
              root: "/providers/vercel",
              icon: "/integrations/vercel.svg",
            },
            { label: "Modal", root: "/providers/modal", icon: "/integrations/modal.svg" },
            { label: "Baseten", root: "/providers/baseten", icon: "/integrations/baseten.svg" },
            { label: "Beam", root: "/providers/beam", icon: "zap" },
            {
              label: "Instabox",
              root: "/providers/instabox",
              icon: "/integrations/instabox.svg",
            },
            { label: "Archil", root: "/providers/archil", icon: "hard-drive" },
            {
              label: "Maritime",
              root: "/providers/maritime",
              icon: "/integrations/maritime.svg",
            },
            {
              label: "microsandbox",
              root: "/providers/microsandbox",
              icon: "/integrations/microsandbox.svg",
            },
            { label: "Styne", root: "/providers/styne", icon: "/integrations/styne.svg" },
            { label: "Buddy", root: "/providers/buddy", icon: "/integrations/buddy.svg" },
            { label: "Agent 37", root: "/providers/agent37", icon: "/integrations/agent37.svg" },
            { label: "Daytona", root: "/providers/daytona", icon: "/integrations/daytona.svg" },
            { label: "Upstash Box", root: "/providers/upstash", icon: "/integrations/upstash.svg" },
            { label: "Railway", root: "/providers/railway", icon: "/integrations/railway.svg" },
            { label: "Boat", root: "/providers/boat", icon: "/integrations/boat.svg" },
            {
              label: "Sandboxer",
              root: "/providers/sandboxer",
              icon: "/integrations/sandboxer.svg",
            },
            { label: "Luxor", root: "/providers/tenki", icon: "/integrations/tenki.svg" },
            {
              label: "Superserve",
              root: "/providers/superserve",
              icon: "/integrations/superserve.svg",
            },
            { label: "boxd", root: "/providers/boxd", icon: "/integrations/boxd.svg" },
            {
              label: "Freestyle",
              root: "/providers/freestyle",
              icon: "/integrations/freestyle.svg",
            },
            { label: "Memory", root: "/providers/memory", icon: "memory-stick" },
            { label: "Community providers", root: "/providers/community", icon: "users" },
            { label: "Write a provider", root: "/providers/custom", icon: "plug" },
          ],
        },
        {
          label: "Integrations",
          root: "/integrations",
          icon: "blocks",
          items: [
            { label: "All integrations", root: "/integrations", icon: "layout-grid" },
            {
              label: "Agent frameworks",
              icon: "bot",
              collapsed: false,
              items: [
                { label: "AI SDK", root: "/integrations/ai-sdk", icon: "/integrations/vercel.svg" },
                { label: "Mastra", root: "/integrations/mastra", icon: "/integrations/mastra.svg" },
                {
                  label: "OpenAI Agents",
                  root: "/integrations/openai-agents",
                  icon: "/integrations/openai.svg",
                },
                { label: "MCP", root: "/integrations/mcp", icon: "plug" },
              ],
            },
            {
              label: "Web frameworks",
              icon: "app-window",
              collapsed: false,
              items: [
                {
                  label: "Next.js",
                  root: "/integrations/nextjs",
                  icon: "/integrations/nextjs.svg",
                },
                { label: "Hono", root: "/integrations/hono", icon: "/integrations/hono.svg" },
                {
                  label: "Cloudflare Workers",
                  root: "/integrations/cloudflare-workers",
                  icon: "cloud",
                },
              ],
            },
          ],
        },
        {
          label: "Guides",
          icon: "book-open",
          items: [
            {
              label: "Give your agent a sandbox",
              root: "/guides/give-your-agent-a-sandbox",
              icon: "bot",
            },
            {
              label: "Build an AI app builder",
              root: "/guides/build-an-ai-app-builder",
              icon: "wand-sparkles",
            },
            { label: "One sandbox per user", root: "/guides/per-user-sandboxes", icon: "users" },
            {
              label: "Dev servers and previews",
              root: "/guides/dev-servers-and-previews",
              icon: "monitor-play",
            },
            {
              label: "Test with memory()",
              root: "/guides/testing-with-memory",
              icon: "flask-conical",
            },
            {
              label: "Machine size and network",
              root: "/guides/machine-size-and-network",
              icon: "gauge",
            },
            { label: "Clean up sandboxes", root: "/guides/cleanup", icon: "trash-2" },
          ],
        },
        {
          label: "Concepts",
          icon: "shapes",
          items: [
            { label: "How it works", root: "/concepts/how-it-works", icon: "network" },
            {
              label: "Sandboxes and keys",
              root: "/concepts/sandboxes-and-keys",
              icon: "key-round",
            },
            { label: "Running commands", root: "/concepts/running-commands", icon: "terminal" },
            {
              label: "Processes and previews",
              root: "/concepts/processes-and-previews",
              icon: "activity",
            },
            { label: "Files and git", root: "/concepts/files-and-git", icon: "folder-git-2" },
            {
              label: "Lifecycle and cleanup",
              root: "/concepts/lifecycle-and-cleanup",
              icon: "timer",
            },
          ],
        },
        {
          label: "Reference",
          icon: "library",
          items: [
            { label: "Sandbox API", root: "/reference/sandbox", icon: "box" },
            { label: "CLI", root: "/reference/cli", icon: "terminal" },
            { label: "Native API", root: "/reference/native", icon: "plug" },
            { label: "Agent tools", root: "/reference/agent-tools", icon: "wrench" },
            { label: "Errors", root: "/reference/errors", icon: "triangle-alert" },
            { label: "Capabilities", root: "/reference/capabilities", icon: "list-checks" },
            { label: "Benchmarks", root: "/reference/benchmarks", icon: "chart-no-axes-column" },
            { label: "Security", root: "/reference/security", icon: "shield" },
            { label: "FAQ", root: "/reference/faq", icon: "circle-help" },
          ],
        },
        { label: "Upgrade from 0.2", root: "/upgrade-from-0-2", icon: "arrow-up-circle" },
      ],
    },
  },
  theme: {
    mode: "dark",
    toggle: false,
    radius: "none",
    accent: "#e8a33c",
    action: "#e8a33c",
    background: "#0b0b0c",
    fonts: {
      display: "geist",
      body: "geist",
      mono: "geist-mono",
    },
  },
  markdown: {
    code: {
      theme: { light: sandboxDark, dark: sandboxDark },
    },
  },
  agents: {
    llmsTxt: { details: llmsDetails },
    markdownComponents: { ProviderTabs: providerTabsMarkdown },
  },
  seo: {
    og: {
      enabled: true,
      site: "sandbox-sdk.app/docs",
      logo: "/logo.svg",
      palette: {
        accent: "#e8a33c",
        background: "#0b0b0c",
        foreground: "#ecebe8",
        muted: "#8d8e93",
        border: "#23252a",
      },
    },
  },
});
