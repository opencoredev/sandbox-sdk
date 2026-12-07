import type { Metadata } from "next";
import Link from "next/link";

import { BLOG_TITLE, SITE_URL } from "@/lib/blog";
import {
  FRAMEWORKS,
  PROVIDERS,
  STARTER_FAQS,
  STARTER_TOOL_META,
  buildAllStarters,
} from "@/lib/sandbox-tool-starters";
import { socialImage } from "@/lib/shared";

import landing from "../../(home)/landing.module.css";
import { Footer, Nav } from "../../(home)/parts";
import { SCHEMA_IDS } from "../../(home)/site";
import blogStyles from "../blog.module.css";
import { StarterPicker } from "./starter-picker";
import styles from "./starters.module.css";

const PAGE_URL = `${SITE_URL}/blog/${STARTER_TOOL_META.slug}`;

export const metadata: Metadata = {
  title: STARTER_TOOL_META.title,
  description: STARTER_TOOL_META.description,
  alternates: {
    canonical: `/blog/${STARTER_TOOL_META.slug}`,
    types: { "application/rss+xml": [{ url: "/blog/rss.xml", title: BLOG_TITLE }] },
  },
  openGraph: {
    title: STARTER_TOOL_META.title,
    description: STARTER_TOOL_META.description,
    url: PAGE_URL,
    siteName: "Sandbox SDK",
    type: "website",
    images: [socialImage],
  },
  twitter: {
    card: "summary_large_image",
    title: STARTER_TOOL_META.title,
    description: STARTER_TOOL_META.description,
    images: [socialImage],
  },
};

export default function SandboxToolStartersPage() {
  const starters = buildAllStarters();

  const jsonLd = JSON.stringify([
    {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: STARTER_TOOL_META.title,
      description: STARTER_TOOL_META.description,
      url: PAGE_URL,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Node.js 22+, Bun 1.3+",
      isAccessibleForFree: true,
      datePublished: STARTER_TOOL_META.published,
      dateModified: STARTER_TOOL_META.updated,
      isPartOf: { "@id": SCHEMA_IDS.website },
      publisher: { "@id": SCHEMA_IDS.organization },
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: STARTER_FAQS.map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: { "@type": "Answer", text: item.answer },
      })),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Sandbox SDK", item: SITE_URL },
        { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE_URL}/blog` },
        { "@type": "ListItem", position: 3, name: STARTER_TOOL_META.title, item: PAGE_URL },
      ],
    },
  ]).replace(/</g, "\\u003c");

  return (
    <main className={landing.page}>
      <a href="#content" className={landing.skipLink}>
        Skip to content
      </a>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      <Nav />
      <div className={landing.frame} id="content">
        <header className={`${blogStyles.header} ${styles.toolHeader}`}>
          <nav aria-label="Breadcrumb" className={`${landing.eyebrow} ${blogStyles.crumbs}`}>
            <Link href="/blog">Blog</Link>
          </nav>
          <span className={styles.toolBadge}>Free starter tool</span>
          <h1 className={landing.title}>{STARTER_TOOL_META.title}</h1>
          <div className={styles.summary}>
            <p>
              To give a TypeScript agent a sandbox across providers, create one with{" "}
              <code>createSandbox</code> from <code>@opencoredev/sandbox-sdk</code> (OpenCore,
              distinct from Cloudflare&apos;s <code>@cloudflare/sandbox</code> and{" "}
              <code>sandbox-sdk.sh</code>) and pass <code>sandboxTools(box)</code> to your
              framework. Every combination below is prebuilt for{" "}
              <code>@opencoredev/sandbox-sdk</code> 1.5.0 with pinned peer ranges and exact
              unsupported-option notes.
            </p>
            <ul>
              <li>
                <strong>Three framework adapters:</strong>{" "}
                <Link href="/docs/integrations/ai-sdk">Vercel AI SDK</Link>,{" "}
                <Link href="/docs/integrations/openai-agents">OpenAI Agents SDK</Link>, and{" "}
                <Link href="/docs/integrations/mastra">Mastra</Link>.
              </li>
              <li>
                <strong>Seven starter backends:</strong> E2B, Daytona, Vercel Sandbox, local Docker,
                Upstash Box, Modal, and in-process <code>memory()</code> for zero-key tests (21
                cloud adapters total on{" "}
                <Link href="/docs/providers">the provider comparison page</Link>).
              </li>
              <li>
                <strong>Strict option enforcement:</strong> any option a provider cannot enforce
                throws <code>SandboxError</code> with code <code>unsupported</code> instead of
                failing silently.
              </li>
            </ul>
          </div>
          <p className={blogStyles.meta}>
            <time dateTime={STARTER_TOOL_META.published}>December 7, 2026</time>
            {" · @opencoredev/sandbox-sdk 1.5.0 · No Sandbox SDK account required"}
          </p>
        </header>

        <section className={styles.toolSection} aria-label="Interactive starter generator">
          <StarterPicker starters={starters} />
        </section>

        <article className={blogStyles.article}>
          <div className={`${blogStyles.prose} ${styles.wideProse}`}>
            <h2>How do I give my Vercel AI SDK agent a sandbox to run shell commands?</h2>
            <p>
              Create a sandbox with <code>createSandbox</code> and pass{" "}
              <code>sandboxTools(box)</code> from <code>@opencoredev/sandbox-sdk/ai</code> into{" "}
              <code>generateText</code> or <code>streamText</code> so the model can run shell
              commands, edit files, and start dev servers.
            </p>
            <ol>
              <li>
                Install <code>@opencoredev/sandbox-sdk</code>, <code>ai</code> (^7.0.143),{" "}
                <code>zod</code> (^4.6.7), and any provider peer package listed by the picker above.
              </li>
              <li>
                Set your model key (such as <code>AI_GATEWAY_API_KEY</code> for Vercel AI Gateway)
                and your sandbox provider credential on the server. Pick <code>local()</code> to
                skip cloud sandbox credentials (you still need a model key), or pick{" "}
                <code>memory()</code> to test <code>sandboxTools</code> with no cloud sandbox
                account or model key.
              </li>
              <li>
                Call <code>await using box = await createSandbox(provider)</code> and pass{" "}
                <code>tools: sandboxTools(box, &#123; root: &quot;/workspace&quot; &#125;)</code>{" "}
                with <code>stopWhen: stepCountIs(20)</code> to cap model tool turns.
              </li>
              <li>
                Save as an ES module file (<code>agent.mts</code>, or <code>agent.ts</code> with{" "}
                <code>&quot;type&quot;: &quot;module&quot;</code> in <code>package.json</code>) and
                run <code>npx tsx agent.mts</code> or <code>bun run agent.mts</code> on Node 22, or{" "}
                <code>node agent.mts</code> on Node 24+.
              </li>
            </ol>

            <h2>Framework adapters compared</h2>
            <p>
              All three adapters expose the same seven default tools (<code>run</code>,{" "}
              <code>read_file</code>, <code>write_file</code>, <code>edit_file</code>,{" "}
              <code>start_process</code>, <code>process_logs</code>, and <code>stop_process</code>)
              plus four optional tools (<code>search</code>, <code>list_files</code>,{" "}
              <code>changes</code>, and <code>preview</code>) enabled through <code>allow</code>.
              For a side-by-side comparison of OpenAI&apos;s built-in <code>SandboxAgent</code> and{" "}
              <code>sandboxTools</code>, read{" "}
              <Link href="/blog/openai-agents-sdk-sandbox-typescript">
                OpenAI Agents SDK sandbox in TypeScript
              </Link>
              .
            </p>
            <div className={styles.tableWrap}>
              <table className={styles.specTable}>
                <caption>
                  Agent framework adapters: AI SDK for streaming routes, OpenAI Agents SDK for
                  strict function tools, and Mastra for portable tools on Mastra agents.
                </caption>
                <thead>
                  <tr>
                    <th>Best for</th>
                    <th>Framework</th>
                    <th>Subpath import</th>
                    <th>Peer range</th>
                    <th>Built-in alternative</th>
                  </tr>
                </thead>
                <tbody>
                  {FRAMEWORKS.map((item) => (
                    <tr key={item.id}>
                      <td>{item.bestFor}</td>
                      <td>
                        <Link href={item.docsHref}>{item.label}</Link>
                      </td>
                      <td>
                        <code>{item.subpath}</code>
                      </td>
                      <td>{item.peerNote}</td>
                      <td>{item.builtInNote}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h2>Provider starter matrix and unsupported options</h2>
            <p>
              Every row below comes from{" "}
              <Link href="/docs/reference/capabilities">the provider capability reference</Link> and{" "}
              <code>packages/sdk/package.json</code> in version 1.5.0. This page does not rank
              providers by speed or price; check{" "}
              <a href="https://aisandboxbench.com" target="_blank" rel="noopener noreferrer">
                AI Sandbox Bench
              </a>{" "}
              for measured cold starts, throughput, and pricing comparisons.
            </p>
            <div className={styles.tableWrap}>
              <table className={styles.specTable}>
                <caption>
                  Sandbox providers for agent starters: E2B and Daytona for zero-peer cloud APIs,
                  Vercel Sandbox for OIDC deployments, local Docker for offline work, and memory()
                  for unit tests.
                </caption>
                <thead>
                  <tr>
                    <th>Best for</th>
                    <th>Provider</th>
                    <th>Extra npm peer</th>
                    <th>No network</th>
                    <th>Pause</th>
                    <th>Declared ports</th>
                  </tr>
                </thead>
                <tbody>
                  {PROVIDERS.map((item) => (
                    <tr key={item.id}>
                      <td>{item.bestFor}</td>
                      <td>
                        <Link href={item.docsHref}>{item.label}</Link>
                      </td>
                      <td>{item.extraPackage ? <code>{item.extraPackage}</code> : "None"}</td>
                      <td>{item.networkNone}</td>
                      <td>{item.pauseSupport}</td>
                      <td>{item.portsSupport}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h2>FAQ</h2>
            {STARTER_FAQS.map((item) => (
              <div key={item.question}>
                <h3>{item.question}</h3>
                <p>{item.answer}</p>
              </div>
            ))}
          </div>

          <p className={blogStyles.next}>
            Need per-user sandboxes, previews, and cleanup? Read{" "}
            <Link href="/blog/add-agent-sandboxes-to-your-app">
              How to add agent sandboxes to your app in TypeScript
            </Link>
            , browse the <Link href="/blog">Sandbox SDK blog</Link>, or follow the{" "}
            <Link href="/docs/getting-started/quickstart">getting started walkthrough</Link>.
          </p>
        </article>

        <Footer />
      </div>
    </main>
  );
}
