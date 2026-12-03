import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../provider.js";
import { isString } from "../shared/narrow.js";

interface ModalProfileEntry {
  active?: boolean;
  token_id?: string;
  token_secret?: string;
  oauth_refresh_token?: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
  oauth_jwt_key?: string;
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;

function unquoteTomlString(raw: string): string | undefined {
  const trimmed = raw.trim();

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);

      return isString(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1);

    if (inner.includes("'")) return undefined;

    return inner;
  }

  return undefined;
}

function parseTomlKey(raw: string): string | undefined {
  const trimmed = raw.trim();

  if (!trimmed) return undefined;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return unquoteTomlString(trimmed);

  return TOML_BARE_KEY.test(trimmed) ? trimmed : undefined;
}

function findUnquotedChar(line: string, target: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === target) {
      return i;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    }
  }

  return -1;
}

function stripTomlComment(line: string): string | undefined {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }

  // Unterminated single-line quote is a TOML syntax error.
  if (inDouble || inSingle) return undefined;

  return line;
}

function isValidTomlScalar(raw: string): boolean {
  const value = raw.trim();

  if (!value) return false;

  if (value === "true" || value === "false") return true;

  if (unquoteTomlString(value) !== undefined) return true;

  if (/^[+-]?(?:\d[\d_]*)(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?$/.test(value)) return true;

  if (
    (value.startsWith("[") && value.endsWith("]")) ||
    (value.startsWith("{") && value.endsWith("}"))
  )
    return true;

  return false;
}

function readModalProfiles(configPath: string): Map<string, ModalProfileEntry> {
  const profiles = new Map<string, ModalProfileEntry>();
  let text: string;

  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return profiles;
  }

  const lines = text.split(/\r?\n/);
  let current: ModalProfileEntry | undefined;
  let index = 0;

  // Match smol-toml behavior in the modal peer: any syntax error discards the entire file.
  while (index < lines.length) {
    const rawLine = lines[index] ?? "";
    index++;

    const trimmedRaw = rawLine.trim();

    if (!trimmedRaw || trimmedRaw.startsWith("#")) continue;

    const eqRaw = findUnquotedChar(rawLine, "=");

    if (eqRaw > 0) {
      const keyPart = rawLine.slice(0, eqRaw);
      const valRaw = rawLine.slice(eqRaw + 1).trim();

      if (valRaw.startsWith('"""') || valRaw.startsWith("'''")) {
        const delim = valRaw.slice(0, 3);
        const key = parseTomlKey(keyPart);

        if (!key) return new Map();

        let rest = valRaw.slice(3);

        if (rest === "") {
          if (index >= lines.length) return new Map();
          rest = lines[index] ?? "";
          index++;
        }

        let body = "";
        let closed = false;

        while (true) {
          const closeIdx = rest.indexOf(delim);

          if (closeIdx >= 0) {
            body += rest.slice(0, closeIdx);
            const trailing = stripTomlComment(rest.slice(closeIdx + 3));

            if (trailing === undefined || trailing.trim() !== "") return new Map();
            closed = true;
            break;
          }

          body += `${rest}\n`;

          if (index >= lines.length) break;
          rest = lines[index] ?? "";
          index++;
        }

        if (!closed) return new Map();

        if (current) {
          const decoded =
            delim === '"""' ? unquoteTomlString(`"${body.replaceAll("\n", "\\n")}"`) : body;

          if (decoded === undefined) return new Map();

          if (
            key === "token_id" ||
            key === "token_secret" ||
            key === "oauth_refresh_token" ||
            key === "oauth_client_id" ||
            key === "oauth_client_secret" ||
            key === "oauth_jwt_key"
          ) {
            current[key] = decoded;
          }
        }

        continue;
      }
    }

    const stripped = stripTomlComment(rawLine);

    if (stripped === undefined) return new Map();

    const line = stripped.trim();

    if (!line) continue;

    if (line.startsWith("[")) {
      if (!line.endsWith("]") || line.startsWith("[[")) return new Map();
      const name = parseTomlKey(line.slice(1, -1));

      if (!name || profiles.has(name)) return new Map();

      current = {};
      profiles.set(name, current);
      continue;
    }

    const eq = findUnquotedChar(line, "=");

    if (eq <= 0) return new Map();

    const key = parseTomlKey(line.slice(0, eq));

    if (!key) return new Map();

    const value = line.slice(eq + 1).trim();

    if (!isValidTomlScalar(value)) return new Map();

    if (!current) continue;

    if (key === "active") {
      if (value === "true") current.active = true;
      else if (value === "false") current.active = false;
    } else if (
      key === "token_id" ||
      key === "token_secret" ||
      key === "oauth_refresh_token" ||
      key === "oauth_client_id" ||
      key === "oauth_client_secret" ||
      key === "oauth_jwt_key"
    ) {
      const parsed = unquoteTomlString(value);

      if (parsed !== undefined) current[key] = parsed;
    }
  }

  return profiles;
}

/** Match Modal peer's parseOAuthJwtKey(): valid RSA private key >= 2048 bits. */
function isValidModalOAuthJwtKey(privateKeyPem: string): boolean {
  try {
    const key = createPrivateKey(privateKeyPem.replaceAll("\\n", "\n"));

    return (
      key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
    );
  } catch {
    return false;
  }
}

function isModalConfigured(env: CliEnv): boolean {
  const configPath =
    env.MODAL_CONFIG_PATH && env.MODAL_CONFIG_PATH !== ""
      ? env.MODAL_CONFIG_PATH
      : join(env.HOME && env.HOME !== "" ? env.HOME : homedir(), ".modal.toml");

  const profiles = readModalProfiles(configPath);
  let profileName = env.MODAL_PROFILE;

  if (!profileName) {
    for (const [name, entry] of profiles) {
      if (entry.active) {
        profileName = name;
        break;
      }
    }
  }

  const profileData = profileName ? (profiles.get(profileName) ?? {}) : {};
  const tokenId = env.MODAL_TOKEN_ID || profileData.token_id;
  const tokenSecret = env.MODAL_TOKEN_SECRET || profileData.token_secret;
  const oauthRefreshToken = env.MODAL_OAUTH_REFRESH_TOKEN || profileData.oauth_refresh_token;
  const oauthClientId = env.MODAL_OAUTH_CLIENT_ID || profileData.oauth_client_id;
  const hasOAuthEnvSecretOrJwt = Boolean(env.MODAL_OAUTH_CLIENT_SECRET || env.MODAL_OAUTH_JWT_KEY);

  const oauthClientSecret = hasOAuthEnvSecretOrJwt
    ? env.MODAL_OAUTH_CLIENT_SECRET
    : profileData.oauth_client_secret;

  const oauthJwtKey = hasOAuthEnvSecretOrJwt ? env.MODAL_OAUTH_JWT_KEY : profileData.oauth_jwt_key;

  const hasToken = Boolean(tokenId || tokenSecret);
  const hasOAuth = Boolean(oauthRefreshToken || oauthClientId || oauthClientSecret || oauthJwtKey);

  // Match ModalClient.validateProfileCredentials(): token and OAuth credentials cannot both be set.
  if (hasToken && hasOAuth) return false;

  if (hasOAuth) {
    if (!oauthRefreshToken || !oauthClientId) return false;

    if (Boolean(oauthClientSecret) === Boolean(oauthJwtKey)) return false;

    if (oauthJwtKey && !isValidModalOAuthJwtKey(oauthJwtKey)) return false;

    return true;
  }

  return Boolean(tokenId && tokenSecret);
}

export type CliEnv = Readonly<Record<string, string | undefined>>;

export interface CliProviderSpec {
  readonly name: string;
  readonly label: string;
  readonly subpath: string;
  /** Optional npm peer dependency required by this adapter, if any. */
  readonly peer?: string;
  /** Alternative credential env var sets (any one satisfied group means configured). Empty = no credentials needed. */
  readonly credentialGroups: readonly (readonly string[])[];
  /** Optional custom readiness check when provider auth has precedence rules across env vars. */
  readonly isConfigured?: (env: CliEnv) => boolean;
  readonly optionalEnv?: readonly string[];
  readonly inProcess?: boolean;
  load(): Promise<Provider>;
}

/** Check whether an optional peer package is resolvable without executing its module code. */
export function isPeerResolvable(packageName: string): boolean {
  try {
    import.meta.resolve(packageName);

    return true;
  } catch {
    try {
      import.meta.resolve(`${packageName}/package.json`);

      return true;
    } catch {
      return false;
    }
  }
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
    // Match vercel/provider.ts:resolveConfig() precedence: any non-empty raw VERCEL_TOKEN
    // (even whitespace) selects explicit token mode and requires non-empty VERCEL_TEAM_ID + VERCEL_PROJECT_ID.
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
    // Match modal peer config + validateProfileCredentials(): env vars override the selected or
    // active ~/.modal.toml (or MODAL_CONFIG_PATH) profile, supporting token or OAuth auth.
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
    label: "Microsandbox",
    subpath: "@opencoredev/sandbox-sdk/microsandbox",
    peer: "microsandbox",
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
