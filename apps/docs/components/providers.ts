import type { ComponentMarkdown } from "blume";

/** Display names and logos for <ProviderTab provider="...">, shared by the page and Markdown output. */
export const PROVIDERS = {
  local: { name: "Local", logo: "/integrations/docker.svg" },
  e2b: { name: "E2B", logo: "/integrations/e2b.svg" },
  vercel: { name: "Vercel Sandbox", logo: "/integrations/vercel.svg" },
  modal: { name: "Modal", logo: "/integrations/modal.svg" },
  baseten: { name: "Baseten", logo: "/integrations/baseten.svg" },
  beam: { name: "Beam", logo: undefined },
  instabox: { name: "Instabox", logo: "/integrations/instabox.svg" },
  maritime: { name: "Maritime", logo: "/integrations/maritime.svg" },
  microsandbox: { name: "Microsandbox", logo: "/integrations/microsandbox.svg" },
  styne: { name: "Styne", logo: "/integrations/styne.svg" },
  buddy: { name: "Buddy", logo: "/integrations/buddy.svg" },
  agent37: { name: "Agent 37", logo: "/integrations/agent37.svg" },
  tesser: { name: "tesser", logo: "/integrations/tesser.svg" },
  daytona: { name: "Daytona", logo: "/integrations/daytona.svg" },
  upstash: { name: "Upstash Box", logo: "/integrations/upstash.svg" },
  railway: { name: "Railway", logo: "/integrations/railway.svg" },
  boat: { name: "Boat", logo: "/integrations/boat.svg" },
  sandboxer: { name: "Sandboxer", logo: "/integrations/sandboxer.svg" },
  superserve: { name: "Superserve", logo: "/integrations/superserve.svg" },
  freestyle: { name: "Freestyle", logo: "/integrations/freestyle.svg" },
  boxd: { name: "boxd", logo: "/integrations/boxd.svg" },
  tenki: { name: "Luxor", logo: "/integrations/tenki.svg" },
  agentos: { name: "agentOS", logo: "/integrations/agentos.svg" },
  memory: { name: "Memory", logo: "/integrations/memory.svg" },
} as const satisfies Record<string, { name: string; logo: string | undefined }>;

export type ProviderKey = keyof typeof PROVIDERS;

/** MDX props arrive untyped; a `title` written in the page is a string literal. */
function isTitle(value: unknown): value is string {
  return typeof value === "string";
}

function isProviderKey(value: unknown): value is ProviderKey {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

const providerLabel = (props: {
  readonly title?: unknown;
  readonly provider?: unknown;
}): string => {
  if (isTitle(props.title)) return props.title;

  if (isProviderKey(props.provider)) return PROVIDERS[props.provider].name;

  return "Provider";
};

/**
 * Markdown for agents (`<route>.md`, llms-full.txt): every tab becomes a
 * `### <Provider>` section with its prose and code intact.
 */
export const providerTabsMarkdown: ComponentMarkdown = ({ childComponents, children }) => {
  const tabs = childComponents("ProviderTab");

  if (tabs.length === 0) return children;

  return tabs
    .map((tab) => [`### ${providerLabel(tab.props)}`, tab.children].filter(Boolean).join("\n\n"))
    .join("\n\n");
};
