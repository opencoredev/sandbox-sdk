import type { Metadata } from "next";
import Link from "next/link";

import { BLOG_TITLE, SITE_URL } from "@/lib/blog";
import {
  OPTIONS_BUILDER_FAQS,
  OPTIONS_BUILDER_META,
  OPTION_PROVIDERS,
} from "@/lib/sandbox-options-builder";
import { socialImage } from "@/lib/shared";

import landing from "../../(home)/landing.module.css";
import { Footer, Nav } from "../../(home)/parts";
import { SCHEMA_IDS } from "../../(home)/site";
import blogStyles from "../blog.module.css";
import { OptionsBuilder } from "./options-builder";
import styles from "./options-builder.module.css";

const PAGE_URL = `${SITE_URL}/blog/${OPTIONS_BUILDER_META.slug}`;

export const metadata: Metadata = {
  title: OPTIONS_BUILDER_META.title,
  description: OPTIONS_BUILDER_META.description,
  alternates: {
    canonical: `/blog/${OPTIONS_BUILDER_META.slug}`,
    types: { "application/rss+xml": [{ url: "/blog/rss.xml", title: BLOG_TITLE }] },
  },
  openGraph: {
    title: OPTIONS_BUILDER_META.title,
    description: OPTIONS_BUILDER_META.description,
    url: PAGE_URL,
    siteName: "Sandbox SDK",
    type: "website",
    images: [socialImage],
  },
  twitter: {
    card: "summary_large_image",
    title: OPTIONS_BUILDER_META.title,
    description: OPTIONS_BUILDER_META.description,
    images: [socialImage],
  },
};

export default function SandboxOptionsBuilderPage() {
  const jsonLd = JSON.stringify([
    {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: OPTIONS_BUILDER_META.title,
      description: OPTIONS_BUILDER_META.description,
      url: PAGE_URL,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Any",
      isAccessibleForFree: true,
      datePublished: OPTIONS_BUILDER_META.published,
      dateModified: OPTIONS_BUILDER_META.updated,
      author: { "@id": SCHEMA_IDS.organization },
      publisher: { "@id": SCHEMA_IDS.organization },
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: OPTIONS_BUILDER_FAQS.map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: { "@type": "Answer", text: item.answer },
      })),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: SITE_URL },
        { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE_URL}/blog` },
        { "@type": "ListItem", position: 3, name: OPTIONS_BUILDER_META.title, item: PAGE_URL },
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
        <article className={blogStyles.article}>
          <header className={`${blogStyles.header} ${styles.toolHeader}`}>
            <p className={landing.eyebrow}>
              <Link href="/blog">Blog</Link> / Interactive Tool
            </p>
            <span className={styles.toolBadge}>Free tool · No signup · Checked on npm 1.5.0</span>
            <h1 className={landing.title}>{OPTIONS_BUILDER_META.title}</h1>
            <div className={styles.summary}>
              <p>
                To run untrusted LLM code safely from Node.js, keep it out of your process with an
                isolated cloud provider via OpenCore&apos;s <code>@opencoredev/sandbox-sdk</code>{" "}
                instead of <code>node:vm</code>. Tick your required network, timeout, and CPU/memory
                limits below to generate the exact <code>createSandbox</code> call and see which
                providers enforce them or throw <code>unsupported</code>.
              </p>
              <ul>
                <li>
                  <strong>Fail-closed enforcement:</strong> any provider that cannot enforce{" "}
                  <code>network: &quot;none&quot;</code>, <code>size</code>, or a timeout throws{" "}
                  <code>SandboxError</code> with code <code>unsupported</code> instead of opening a
                  looser sandbox (see{" "}
                  <Link href="/docs/reference/capabilities">the provider capability table</Link>
                  ).
                </li>
                <li>
                  <strong>Exact isolation boundaries:</strong> E2B, Vercel Sandbox, and Microsandbox
                  run microVMs, Modal defaults to gVisor (with <code>runtime: &quot;vm&quot;</code>{" "}
                  optional), Upstash Box and Beam run cloud containers,{" "}
                  <Link href="/docs/providers/local">local Docker</Link> shares your host kernel,
                  and <Link href="/docs/providers/memory">memory()</Link> is an in-process test fake
                  with no isolation.
                </li>
                <li>
                  <strong>Verified against npm 1.5.0:</strong> check{" "}
                  <Link href="/docs/reference/security">the security guide</Link> and{" "}
                  <Link href="/docs/getting-started/quickstart">the TypeScript quickstart</Link> for
                  full lifecycle and cleanup details.
                </li>
              </ul>
            </div>
          </header>

          <section className={styles.toolSection} aria-label="Sandbox options builder">
            <OptionsBuilder />
          </section>

          <div className={`${blogStyles.prose} ${styles.wideProse}`}>
            <h2>How do you run untrusted LLM code safely in Node.js?</h2>
            <p>
              Run model-written code inside an isolated cloud microVM outside your Node.js process,
              deny outbound network access by default, and bound both sandbox lifetime and command
              runtime with <code>await using</code> cleanup.
            </p>
            <ol>
              <li>
                Install <code>@opencoredev/sandbox-sdk</code> and any optional peer package for your
                chosen provider (for example, <code>e2b()</code> and <code>daytona()</code> need no
                extra peer).
              </li>
              <li>
                Call <code>await using box = await createSandbox(provider, options)</code> with{" "}
                <code>network: &quot;none&quot;</code> (or a tight{" "}
                <code>network: &#123; allow: [...] &#125;</code> list) and a hard{" "}
                <code>timeoutMs</code>.
              </li>
              <li>
                Write the LLM&apos;s script into <code>/workspace</code> with{" "}
                <code>box.files.write</code> and execute it with a per-command{" "}
                <code>timeoutMs</code> on <code>box.run</code> so infinite loops abort cleanly.
              </li>
              <li>
                Handle <code>SandboxError</code> with code <code>unsupported</code> when swapping
                providers, and let <code>await using</code> destroy unkeyed sandboxes when the block
                exits (keyed sandboxes call <code>close()</code> instead).
              </li>
            </ol>

            <h2>Which providers enforce untrusted-code isolation options?</h2>
            <p>
              Every row below comes from{" "}
              <Link href="/docs/reference/capabilities">the npm 1.5.0 capability reference</Link>{" "}
              and{" "}
              <Link href="/docs/guides/machine-size-and-network">
                the machine size and network guide
              </Link>
              . Sandbox SDK ships 21 cloud providers plus Local (Docker), agentOS, and{" "}
              <code>memory()</code>; this table compares 10 common isolation targets side by side.
              For measured cold starts, throughput, and provider pricing, check{" "}
              <a href="https://aisandboxbench.com" target="_blank" rel="noopener noreferrer">
                AI Sandbox Bench
              </a>
              .
            </p>
            <div className={styles.tableWrap}>
              <table className={styles.specTable}>
                <caption>
                  Untrusted code isolation support: E2B and Vercel Sandbox for cloud microVMs with
                  network blocking, Microsandbox for microVMs with full network + size + timeout
                  enforcement, Daytona for cloud sandboxes with exact disk sizing, Modal for gVisor
                  (or optional VM) with non-burst CPU/RAM caps, and Local Docker for offline
                  development only.
                </caption>
                <thead>
                  <tr>
                    <th>Best for</th>
                    <th>Provider</th>
                    <th>Isolation</th>
                    <th>No network</th>
                    <th>Allow list</th>
                    <th>Size (preset / exact)</th>
                    <th>Hard / idle timeout</th>
                  </tr>
                </thead>
                <tbody>
                  {OPTION_PROVIDERS.map((item) => (
                    <tr key={item.id}>
                      <td>{item.bestFor}</td>
                      <td>
                        <Link href={item.docsHref}>{item.label}</Link>
                      </td>
                      <td>{item.isolationLabel}</td>
                      <td>{item.networkNone.label}</td>
                      <td>{item.networkAllow.label}</td>
                      <td>
                        {item.sizePreset.label} /{" "}
                        {item.sizeExactWithDisk.label === "Yes"
                          ? "CPU, RAM, disk"
                          : item.sizeExactNoDisk.label}
                      </td>
                      <td>
                        {item.timeoutMs.label} / {item.idleTimeoutMs.label}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h2>When Local Docker and Memory are not enough</h2>
            <p>
              <code>local()</code> starts a Docker container through your local Docker Engine
              socket. Containers share the host kernel, so a kernel exploit or misconfigured mount
              exposes the machine running Docker. Keep <code>local()</code> for your own agents in
              development or CI, pass <code>local(&#123; runtime: &quot;runsc&quot; &#125;)</code>{" "}
              if your host has gVisor registered, and read{" "}
              <Link href="/blog/nodejs-sandbox">
                our comparison of Node.js vm, isolated-vm, Docker, and microVMs
              </Link>{" "}
              for the full threat breakdown.
            </p>
            <p>
              <code>memory()</code> runs registered command handlers directly inside your Node.js or
              Bun process with zero isolation. Use it strictly to unit-test option handling,
              timeouts, and secret redaction offline without touching real cloud accounts.
            </p>

            <h2>FAQ</h2>
            {OPTIONS_BUILDER_FAQS.map((item) => (
              <div key={item.question}>
                <h3>{item.question}</h3>
                <p>{item.answer}</p>
              </div>
            ))}
          </div>

          <p className={blogStyles.next}>
            Need agent framework tools wired to your sandbox? Open the{" "}
            <Link href="/blog/sandbox-tool-starters">agent sandbox starter generator</Link>, compare
            in-process and VM boundaries in{" "}
            <Link href="/blog/nodejs-sandbox">Node.js sandbox options</Link>, or browse all guides
            on the <Link href="/blog">Sandbox SDK blog</Link>.
          </p>
        </article>

        <Footer />
      </div>
    </main>
  );
}
