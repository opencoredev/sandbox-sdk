import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../provider.js";

export type CliEnv = Readonly<Record<string, string | undefined>>;

export interface CliProviderSpec {
  readonly name: string;
  readonly label: string;
  readonly subpath: string;
  /** Optional npm peer dependency required by this adapter, if any. */
  readonly peer?: string;
  /** Legacy optional peer names accepted as fallbacks when `peer` is not installed. */
  readonly fallbackPeers?: readonly string[];
  /** Alternative credential env var sets (any one satisfied group means configured). Empty = no credentials needed. */
  readonly credentialGroups: readonly (readonly string[])[];
  /** Custom readiness check when auth comes from more than env vars. */
  readonly isConfigured?: (env: CliEnv) => boolean;
  readonly optionalEnv?: readonly string[];
  readonly inProcess?: boolean;
  load(): Promise<Provider>;
}

/** Check whether an optional peer package is resolvable without executing its module code. */
export function isPeerResolvable(packageName: string): boolean {
  // Some packages don't export package.json, so try the bare specifier first.
  for (const specifier of [packageName, `${packageName}/package.json`]) {
    try {
      import.meta.resolve(specifier);

      return true;
    } catch {
      // Try the next form.
    }
  }

  return false;
}

/**
 * Reads `key = "value"` pairs per `[profile]` from a Modal config file. Enough for the
 * credential check: Modal writes this file itself, flat and with quoted strings.
 */
function readModalProfiles(path: string): Map<string, Map<string, string>> {
  const profiles = new Map<string, Map<string, string>>();
  let text = "";

  try {
    text = readFileSync(path, "utf8");
  } catch {
    return profiles;
  }

  let current: Map<string, string> | undefined;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\s*"?([^"\]]+?)"?\s*\](?:\s*#.*)?$/.exec(line);

    if (header?.[1]) {
      current = new Map();
      profiles.set(header[1], current);
      continue;
    }

    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#\s]+))/.exec(line);

    if (pair?.[1] && current) current.set(pair[1], pair[2] ?? pair[3] ?? pair[4] ?? "");
  }

  return profiles;
}

/** Env vars override the selected (`MODAL_PROFILE`) or active profile in `~/.modal.toml`. */
function isModalConfigured(env: CliEnv): boolean {
  const home = env.HOME || homedir();
  const profiles = readModalProfiles(env.MODAL_CONFIG_PATH || join(home, ".modal.toml"));

  const profile =
    (env.MODAL_PROFILE
      ? profiles.get(env.MODAL_PROFILE)
      : [...profiles.values()].find((entry) => entry.get("active") === "true")) ?? new Map();

  const value = (name: string) => env[name]?.trim() || profile.get(name.slice(6).toLowerCase());
  const token = value("MODAL_TOKEN_ID") && value("MODAL_TOKEN_SECRET");

  const oauth =
    value("MODAL_OAUTH_REFRESH_TOKEN") &&
    value("MODAL_OAUTH_CLIENT_ID") &&
    (value("MODAL_OAUTH_CLIENT_SECRET") || value("MODAL_OAUTH_JWT_KEY"));

  return Boolean(token || oauth);
}

export function isProviderConfigured(spec: CliProviderSpec, env: CliEnv): boolean {
  if (spec.isConfigured) return spec.isConfigured(env);

  if (spec.credentialGroups.length === 0) return true;

  return spec.credentialGroups.some((group) =>
    group.every((variable) => Boolean(env[variable]?.trim())),
  );
}

export function missingCredentialHint(spec: CliProviderSpec): string {
  if (spec.credentialGroups.length === 0) return "none";

  return spec.credentialGroups.map((group) => group.join(" + ")).join(" or ");
}

export const CLI_PROVIDERS: readonly CliProviderSpec[] = [
  {
    name: "memory",
    label: "Memory (in-process test fake)",
    subpath: "@opencoredev/sandbox-sdk/memory",
    credentialGroups: [],
    inProcess: true,
    load: async () => (await import("../memory.js")).memory(),
  },
  {
    name: "local",
    label: "Local (Docker)",
    subpath: "@opencoredev/sandbox-sdk/local",
    credentialGroups: [],
    optionalEnv: ["DOCKER_HOST"],
    load: async () => (await import("../providers/local/index.js")).local(),
  },
  {
    name: "agentos",
    label: "Local (agentOS)",
    subpath: "@opencoredev/sandbox-sdk/agentos",
    peer: "@rivet-dev/agentos-core",
    credentialGroups: [],
    inProcess: true,
    load: async () => (await import("../providers/agentos/index.js")).agentos(),
  },
  {
    name: "e2b",
    label: "E2B",
    subpath: "@opencoredev/sandbox-sdk/e2b",
    credentialGroups: [["E2B_API_KEY"]],
    optionalEnv: ["E2B_DOMAIN", "E2B_API_URL"],
    load: async () => (await import("../providers/e2b/index.js")).e2b(),
  },
  {
    name: "daytona",
    label: "Daytona",
    subpath: "@opencoredev/sandbox-sdk/daytona",
    credentialGroups: [["DAYTONA_API_KEY"], ["DAYTONA_JWT_TOKEN", "DAYTONA_ORGANIZATION_ID"]],
    optionalEnv: ["DAYTONA_API_URL", "DAYTONA_SERVER_URL", "DAYTONA_TARGET"],
    load: async () => (await import("../providers/daytona/index.js")).daytona(),
  },
  {
    name: "vercel",
    label: "Vercel Sandbox",
    subpath: "@opencoredev/sandbox-sdk/vercel",
    peer: "@vercel/sandbox",
    credentialGroups: [
      ["VERCEL_OIDC_TOKEN"],
      ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],
    ],
    // Like the adapter: a set VERCEL_TOKEN selects token mode, which needs team and project IDs.
    isConfigured: (env) =>
      env.VERCEL_TOKEN
        ? Boolean(env.VERCEL_TEAM_ID && env.VERCEL_PROJECT_ID)
        : Boolean(env.VERCEL_OIDC_TOKEN?.trim()),
    load: async () => (await import("../providers/vercel/index.js")).vercel(),
  },
  {
    name: "modal",
    label: "Modal",
    subpath: "@opencoredev/sandbox-sdk/modal",
    peer: "modal",
    credentialGroups: [
      ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
      ["MODAL_OAUTH_REFRESH_TOKEN", "MODAL_OAUTH_CLIENT_ID", "MODAL_OAUTH_CLIENT_SECRET"],
      ["MODAL_OAUTH_REFRESH_TOKEN", "MODAL_OAUTH_CLIENT_ID", "MODAL_OAUTH_JWT_KEY"],
    ],
    isConfigured: isModalConfigured,
    optionalEnv: ["MODAL_SANDBOX_REGION", "MODAL_CONFIG_PATH", "MODAL_PROFILE"],
    load: async () => (await import("../providers/modal/index.js")).modal(),
  },
  {
    name: "baseten",
    label: "Baseten",
    subpath: "@opencoredev/sandbox-sdk/baseten",
    peer: "@basetenlabs/sandbox",
    credentialGroups: [["BASETEN_API_KEY"]],
    load: async () => (await import("../providers/baseten/index.js")).baseten(),
  },
  {
    name: "instabox",
    label: "Instabox",
    subpath: "@opencoredev/sandbox-sdk/instabox",
    credentialGroups: [["INSTABOX_API_KEY"]],
    optionalEnv: ["INSTABOX_API_URL"],
    load: async () => (await import("../providers/instabox/index.js")).instabox(),
  },
  {
    name: "archil",
    label: "Archil",
    subpath: "@opencoredev/sandbox-sdk/archil",
    peer: "disk",
    credentialGroups: [["ARCHIL_API_KEY"]],
    load: async () => (await import("../providers/archil/index.js")).archil(),
  },
  {
    name: "maritime",
    label: "Maritime",
    subpath: "@opencoredev/sandbox-sdk/maritime",
    credentialGroups: [["MARITIME_API_KEY"]],
    optionalEnv: ["MARITIME_API_URL"],
    load: async () => (await import("../providers/maritime/index.js")).maritime(),
  },
  {
    name: "microsandbox",
    label: "microsandbox",
    subpath: "@opencoredev/sandbox-sdk/microsandbox",
    peer: "@microsandbox/remote",
    fallbackPeers: ["microsandbox"],
    credentialGroups: [["MSB_API_KEY"]],
    optionalEnv: ["MSB_API_URL"],
    load: async () => (await import("../providers/microsandbox/index.js")).microsandbox(),
  },
  {
    name: "styne",
    label: "Styne",
    subpath: "@opencoredev/sandbox-sdk/styne",
    credentialGroups: [["STYNE_API_KEY"]],
    optionalEnv: ["STYNE_API_URL"],
    load: async () => (await import("../providers/styne/index.js")).styne(),
  },
  {
    name: "buddy",
    label: "Buddy",
    subpath: "@opencoredev/sandbox-sdk/buddy",
    credentialGroups: [["BUDDY_TOKEN", "BUDDY_WORKSPACE"]],
    optionalEnv: ["BUDDY_PROJECT", "BUDDY_REGION"],
    load: async () => (await import("../providers/buddy/index.js")).buddy(),
  },
  {
    name: "agent37",
    label: "Agent 37",
    subpath: "@opencoredev/sandbox-sdk/agent37",
    credentialGroups: [["AGENT37_API_KEY"]],
    optionalEnv: ["AGENT37_API_URL", "AGENT37_EXEC_URL"],
    load: async () => (await import("../providers/agent37/index.js")).agent37(),
  },
  {
    name: "cathedral",
    label: "Cathedral",
    subpath: "@opencoredev/sandbox-sdk/cathedral",
    credentialGroups: [["CATHEDRAL_API_KEY"]],
    optionalEnv: ["CATHEDRAL_API_URL"],
    load: async () => (await import("../providers/cathedral/index.js")).cathedral(),
  },
  {
    name: "upstash",
    label: "Upstash Box",
    subpath: "@opencoredev/sandbox-sdk/upstash",
    peer: "@upstash/box",
    credentialGroups: [["UPSTASH_BOX_API_KEY"]],
    optionalEnv: ["UPSTASH_BOX_BASE_URL"],
    load: async () => (await import("../providers/upstash/index.js")).upstash(),
  },
  {
    name: "railway",
    label: "Railway",
    subpath: "@opencoredev/sandbox-sdk/railway",
    peer: "railway",
    credentialGroups: [["RAILWAY_API_TOKEN", "RAILWAY_ENVIRONMENT_ID"]],
    load: async () => (await import("../providers/railway/index.js")).railway(),
  },
  {
    name: "boat",
    label: "Boat",
    subpath: "@opencoredev/sandbox-sdk/boat",
    credentialGroups: [["BOAT_API_KEY"]],
    optionalEnv: ["BOAT_API_BASE"],
    load: async () => (await import("../providers/boat/index.js")).boat(),
  },
  {
    name: "sandboxer",
    label: "Sandboxer",
    subpath: "@opencoredev/sandbox-sdk/sandboxer",
    credentialGroups: [["SANDBOXER_API_KEY"]],
    optionalEnv: ["SANDBOXER_REGION"],
    load: async () => (await import("../providers/sandboxer/index.js")).sandboxer(),
  },
  {
    name: "tenki",
    label: "Luxor (Tenki)",
    subpath: "@opencoredev/sandbox-sdk/tenki",
    peer: "@tenkicloud/sandbox",
    credentialGroups: [["TENKI_API_KEY"], ["TENKI_AUTH_TOKEN"]],
    load: async () => (await import("../providers/tenki/index.js")).tenki(),
  },
  {
    name: "superserve",
    label: "Superserve",
    subpath: "@opencoredev/sandbox-sdk/superserve",
    credentialGroups: [["SUPERSERVE_API_KEY"]],
    load: async () => (await import("../providers/superserve/index.js")).superserve(),
  },
  {
    name: "boxd",
    label: "boxd",
    subpath: "@opencoredev/sandbox-sdk/boxd",
    peer: "@boxd-sh/sdk",
    credentialGroups: [["BOXD_API_KEY"]],
    optionalEnv: ["BOXD_BASE_URL"],
    load: async () => (await import("../providers/boxd/index.js")).boxd(),
  },
  {
    name: "freestyle",
    label: "Freestyle",
    subpath: "@opencoredev/sandbox-sdk/freestyle",
    credentialGroups: [["FREESTYLE_API_KEY"]],
    load: async () => (await import("../providers/freestyle/index.js")).freestyle(),
  },
  {
    name: "beam",
    label: "Beam",
    subpath: "@opencoredev/sandbox-sdk/beam",
    peer: "@beamcloud/beam-js",
    credentialGroups: [["BEAM_TOKEN", "BEAM_WORKSPACE_ID"]],
    load: async () => (await import("../providers/beam/index.js")).beam(),
  },
];

export const CLI_PROVIDER_MAP: ReadonlyMap<string, CliProviderSpec> = new Map(
  CLI_PROVIDERS.map((spec) => [spec.name, spec]),
);
