import { z } from "zod";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import type { FactoryOptions } from "./providers.js";
import {
  resolveConfig as basetenConfig,
  type BasetenConfig,
} from "@opencoredev/sandbox-sdk/baseten";
import { resolveConfig as beamConfig, type BeamConfig } from "@opencoredev/sandbox-sdk/beam";
import { resolveConfig as boatConfig, type BoatConfig } from "@opencoredev/sandbox-sdk/boat";
import { resolveConfig as boxdConfig, type BoxdConfig } from "@opencoredev/sandbox-sdk/boxd";
import {
  resolveConfig as daytonaConfig,
  type DaytonaConfig,
} from "@opencoredev/sandbox-sdk/daytona";
import { resolveConfig as e2bConfig, type E2BConfig } from "@opencoredev/sandbox-sdk/e2b";
import {
  resolveConfig as freestyleConfig,
  type FreestyleConfig,
} from "@opencoredev/sandbox-sdk/freestyle";
import {
  resolveConfig as instaboxConfig,
  type InstaboxConfig,
} from "@opencoredev/sandbox-sdk/instabox";
import {
  resolveConfig as superserveConfig,
  type SuperserveConfig,
} from "@opencoredev/sandbox-sdk/superserve";
import { resolveConfig as tenkiConfig, type TenkiConfig } from "@opencoredev/sandbox-sdk/tenki";
import {
  resolveConfig as upstashConfig,
  type UpstashConfig,
} from "@opencoredev/sandbox-sdk/upstash";
import { resolveConfig as vercelConfig, type VercelConfig } from "@opencoredev/sandbox-sdk/vercel";

/**
 * Where each adapter connects and as whom: the endpoint, credentials and scope its own requests
 * use, from the SDK's `resolveConfig`. The harness reads, snapshots and cleans up through the
 * connection of the exact adapter instance that created the sandboxes. A read sent to another
 * endpoint, account, team or project answers 404 for a sandbox that is running, which would be
 * recorded as absence. Agent 37, Archil, Local, Maritime, Modal, Railway and Styne have no
 * `resolveConfig`; their connection is read here from the same options and variables their
 * adapters read. Microsandbox's and Buddy's are too, as their adapters resolve them.
 */
export interface Connections {
  agent37: Agent37Config;
  archil: ArchilConfig;
  baseten: BasetenConfig;
  beam: BeamConfig;
  boat: BoatConfig;
  boxd: BoxdConfig;
  buddy: BuddyConfig;
  daytona: DaytonaConfig;
  e2b: E2BConfig;
  freestyle: FreestyleConfig;
  instabox: InstaboxConfig;
  local: LocalConfig;
  maritime: MaritimeConfig;
  microsandbox: MicrosandboxConfig;
  modal: ModalConfig;
  railway: RailwayConfig;
  styne: StyneConfig;
  tesser: TesserConfig;
  superserve: SuperserveConfig;
  tenki: TenkiConfig;
  upstash: UpstashConfig;
  vercel: VercelConfig;
}

/**
 * What `archil()` builds its client from (`connectClient` in the Archil adapter): the key, trimmed,
 * and the region the key belongs to. Archil keys are region-scoped, so the region picks the
 * control plane its requests reach.
 */
export interface ArchilConfig {
  readonly apiKey: string;
  readonly region: string;
}

/**
 * What `agent37()` sends its control-plane requests with (`createAgent37Provider`): the key, trimmed,
 * and the API host without trailing slashes. The control plane is `${baseUrl}/v1`. The exec host
 * (`AGENT37_EXEC_URL`) only runs commands, so it decides nothing a lookup or cleanup reads.
 */
export interface Agent37Config {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/**
 * What `maritime()` sends its requests with (`createMaritimeProvider`): the key, trimmed, and the
 * API host without trailing slashes. The control plane is `${baseUrl}/v1`.
 */
export interface MaritimeConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/**
 * What `microsandbox()` sends its requests with (`createMicrosandboxProvider`): the key, trimmed,
 * and the API host, trimmed and without trailing slashes. The control plane is `${baseUrl}/v1`.
 * Both bench tiers share it; the tier picks which sandboxes an adapter creates and lists.
 */
export interface MicrosandboxConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/**
 * What `styne()` sends its requests with (`createStyneProvider`): the key, trimmed, and the API
 * host without trailing slashes.
 */
export interface StyneConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

/**
 * What `tesser()` sends its requests with (`createTesserProvider`): the org API token and org id,
 * trimmed, and the API host without trailing slashes. The API is `${baseUrl}/v1/${orgId}`.
 */
export interface TesserConfig {
  readonly token: string;
  readonly orgId: string;
  readonly baseUrl: string;
}

/**
 * What `buddy()` sends its requests with (`createBuddyProvider`): the token and workspace, trimmed,
 * the project it scopes creates and lookups to, if any, and the API host without trailing slashes
 * (`baseUrl`, else the region's host). The workspace API is `${baseUrl}/workspaces/${workspace}`.
 */
export interface BuddyConfig {
  readonly token: string;
  readonly workspace: string;
  readonly project: string | undefined;
  readonly baseUrl: string;
}

/** The Docker socket `local()` talks to (`new Docker(options.dockerHost)` in the local adapter). */
export interface LocalConfig {
  readonly socketPath: string;
}

/**
 * The `ModalClient` params `modal()` sets from its options. Unset ones are left to Modal's SDK,
 * which resolves them from the environment and then the profile file; the fingerprint reads the
 * profile the SDK resolved.
 */
export interface ModalConfig {
  readonly tokenId: string | undefined;
  readonly tokenSecret: string | undefined;
  readonly environment: string | undefined;
}

/** What `railway()` passes Railway's SDK (`api()` in the Railway adapter). */
export interface RailwayConfig {
  readonly token: string | undefined;
  readonly environmentId: string | undefined;
  readonly authType: string | undefined;
}

type Connected = keyof Connections;

/** One adapter instance's connection. It holds credentials: never log or store it. */
export type Connection = {
  [N in Connected]: { readonly name: N; readonly config: Connections[N] };
}[Connected];

/** The factory options that choose an adapter's endpoint, credentials and scope. */
const connectionOptions = z.object({
  apiKey: z.string().optional(),
  apiUrl: z.string().optional(),
  authToken: z.string().optional(),
  authType: z.string().optional(),
  baseURL: z.string().optional(),
  baseUrl: z.string().optional(),
  dockerHost: z.string().optional(),
  domain: z.string().optional(),
  environment: z.string().optional(),
  environmentId: z.string().optional(),
  gatewayUrl: z.string().optional(),
  jwtToken: z.string().optional(),
  organizationId: z.string().optional(),
  orgId: z.string().optional(),
  project: z.string().optional(),
  projectId: z.string().optional(),
  region: z.string().optional(),
  target: z.string().optional(),
  teamId: z.string().optional(),
  token: z.string().optional(),
  tokenId: z.string().optional(),
  tokenSecret: z.string().optional(),
  workspace: z.string().optional(),
  workspaceId: z.string().optional(),
});

export type ConnectionOptions = z.infer<typeof connectionOptions>;

/** As the Archil adapter resolves it: options, then ARCHIL_API_KEY and ARCHIL_REGION. */
function archilConfig(options: ConnectionOptions): ArchilConfig {
  const apiKey = (options.apiKey ?? process.env.ARCHIL_API_KEY)?.trim();

  if (!apiKey) throw Object.assign(new Error("Archil API key is missing"), { code: "auth" });

  return { apiKey, region: options.region ?? process.env.ARCHIL_REGION ?? "aws-us-east-1" };
}

/** As the Agent 37 adapter resolves it: options, then AGENT37_API_KEY and AGENT37_API_URL. */
export function agent37Config(options: ConnectionOptions = {}): Agent37Config {
  const apiKey = (options.apiKey ?? process.env.AGENT37_API_KEY)?.trim();

  if (!apiKey) throw Object.assign(new Error("Agent 37 API key is missing"), { code: "auth" });

  return {
    apiKey,
    baseUrl: endpoint(options.baseUrl ?? process.env.AGENT37_API_URL ?? "https://api.agent37.com"),
  };
}

/** As the Maritime adapter resolves it: options, then MARITIME_API_KEY and MARITIME_API_URL. */
function maritimeConfig(options: ConnectionOptions): MaritimeConfig {
  const apiKey = (options.apiKey ?? process.env.MARITIME_API_KEY)?.trim();

  if (!apiKey) throw Object.assign(new Error("Maritime API key is missing"), { code: "auth" });

  return {
    apiKey,
    baseUrl: endpoint(options.baseUrl ?? process.env.MARITIME_API_URL ?? "https://api.maritime.sh"),
  };
}

/** As the Microsandbox adapter resolves it: options, then MSB_API_KEY and MSB_API_URL. */
export function microsandboxConfig(options: ConnectionOptions = {}): MicrosandboxConfig {
  const apiKey = (options.apiKey ?? process.env.MSB_API_KEY)?.trim();

  if (!apiKey) throw Object.assign(new Error("Microsandbox API key is missing"), { code: "auth" });

  return {
    apiKey,
    baseUrl: endpoint(
      (options.baseUrl ?? process.env.MSB_API_URL ?? "https://api.microsandbox.dev").trim(),
    ),
  };
}

/** As the Styne adapter resolves it: options, then STYNE_API_KEY and STYNE_API_URL. */
function styneConfig(options: ConnectionOptions): StyneConfig {
  const apiKey = (options.apiKey ?? process.env.STYNE_API_KEY)?.trim();

  if (!apiKey) throw Object.assign(new Error("Styne API key is missing"), { code: "auth" });

  return {
    apiKey,
    baseUrl: endpoint(options.baseUrl ?? process.env.STYNE_API_URL ?? "https://api.styne.ai"),
  };
}

/** As the tesser adapter resolves it: options, then TESSER_TOKEN and TESSER_ORG. */
function tesserConfig(options: ConnectionOptions): TesserConfig {
  const token = (options.token ?? process.env.TESSER_TOKEN)?.trim();
  const orgId = (options.orgId ?? process.env.TESSER_ORG)?.trim();

  if (!token) throw Object.assign(new Error("tesser API token is missing"), { code: "auth" });

  if (!orgId) throw Object.assign(new Error("tesser org id is missing"), { code: "auth" });

  return { token, orgId, baseUrl: endpoint(options.baseUrl ?? "https://api.tesser.sh") };
}

/** Buddy's API host for each region, as the adapter maps BUDDY_REGION (default US). */
const buddyRegions: ReadonlyMap<string, string> = new Map([
  ["US", "https://api.buddy.works"],
  ["EU", "https://api.eu.buddy.works"],
  ["AS", "https://api.asia.buddy.works"],
]);

/**
 * As the Buddy adapter resolves it: options, then BUDDY_TOKEN, BUDDY_WORKSPACE, BUDDY_PROJECT,
 * BUDDY_API_URL and BUDDY_REGION. An unknown region fails, as it does in the adapter.
 */
export function buddyConfig(options: ConnectionOptions = {}): BuddyConfig {
  const env = process.env;
  const token = (options.token ?? env.BUDDY_TOKEN)?.trim();

  if (!token) throw Object.assign(new Error("Buddy token is missing"), { code: "auth" });

  const workspace = (options.workspace ?? env.BUDDY_WORKSPACE)?.trim();

  if (!workspace)
    throw Object.assign(new Error("Buddy workspace is missing"), { code: "invalid_argument" });

  const region = (options.region ?? env.BUDDY_REGION)?.trim().toUpperCase();
  const regionHost = buddyRegions.get(region || "US");

  if (regionHost === undefined)
    throw Object.assign(new Error("Buddy region must be US, EU or AS"), {
      code: "invalid_argument",
    });

  return {
    token,
    workspace,
    project: (options.project ?? env.BUDDY_PROJECT)?.trim() || undefined,
    baseUrl: endpoint(options.baseUrl ?? env.BUDDY_API_URL ?? regionHost),
  };
}

/** Buddy's workspace API for a connection: where every sandbox and snapshot route lives. */
export function buddyWorkspaceApi(config: BuddyConfig): string {
  return `${config.baseUrl}/workspaces/${encodeURIComponent(config.workspace)}`;
}

/** The local adapter's socket: `dockerHost`, then DOCKER_HOST, then Docker's default socket. */
function localConfig(options: ConnectionOptions): LocalConfig {
  const host = options.dockerHost ?? process.env.DOCKER_HOST ?? "unix:///var/run/docker.sock";

  // As the adapter's Docker client refuses it: only an absolute unix socket.
  if (!host.startsWith("unix://") || !host.slice(7).startsWith("/"))
    throw Object.assign(new Error("DOCKER_HOST is not an absolute unix socket"), {
      code: "unsupported",
    });

  return { socketPath: host.slice(7) };
}

/**
 * Providers with no connection to choose: they run in this process, so every instance reaches
 * the same sandboxes and none survives the process. Each fingerprints as a constant of its name,
 * so a journal still records it and a reap still compares it.
 */
const inProcess: ReadonlySet<string> = new Set(["memory", "agentos"]);

/**
 * The connection `name`'s adapter builds from these factory options and the environment: the
 * SDK's `resolveConfig` where it has one. Throws for a provider with no connection model, so an
 * adapter added to the registry without one is never treated as matching.
 */
function resolve(name: string, options: ConnectionOptions): Connection {
  const env = process.env;

  switch (name) {
    case "agent37":
      return { name, config: agent37Config(options) };
    case "archil":
      return { name, config: archilConfig(options) };
    case "baseten":
      return { name, config: basetenConfig(options) };
    case "beam":
      return { name, config: beamConfig(options) };
    case "boat":
      return { name, config: boatConfig(options) };
    case "boxd":
      return { name, config: boxdConfig(options) };
    case "buddy":
      return { name, config: buddyConfig(options) };
    case "daytona":
      return { name, config: daytonaConfig(options) };
    case "e2b":
      return { name, config: e2bConfig(options) };
    case "freestyle":
      return { name, config: freestyleConfig(options) };
    case "instabox":
      return { name, config: instaboxConfig(options) };
    case "local":
      return { name, config: localConfig(options) };
    case "maritime":
      return { name, config: maritimeConfig(options) };
    // One adapter serves both bench tiers; the tier is not part of where it connects.
    case "microsandbox":
    case "microsandbox-shared":
      return { name: "microsandbox", config: microsandboxConfig(options) };
    case "modal":
      return {
        name,
        config: {
          tokenId: options.tokenId,
          tokenSecret: options.tokenSecret,
          environment: options.environment,
        },
      };
    case "railway":
      return {
        name,
        config: {
          token: options.token ?? env.RAILWAY_API_TOKEN,
          environmentId: options.environmentId ?? env.RAILWAY_ENVIRONMENT_ID,
          authType: options.authType,
        },
      };
    case "styne":
      return { name, config: styneConfig(options) };
    case "tesser":
      return { name, config: tesserConfig(options) };
    case "superserve":
      return { name, config: superserveConfig(options) };
    case "tenki":
      return { name, config: tenkiConfig(options) };
    case "upstash":
      return { name, config: upstashConfig(options) };
    case "vercel":
      return { name, config: vercelConfig(options) };
    default:
      throw Object.assign(new Error("No connection model for this provider"), {
        code: "unmodelled",
      });
  }
}

/** A connection keyed by its provider, for typed reads by name. */
function byName(connection: Connection): Partial<Connections> {
  switch (connection.name) {
    case "agent37":
      return { agent37: connection.config };
    case "archil":
      return { archil: connection.config };
    case "baseten":
      return { baseten: connection.config };
    case "beam":
      return { beam: connection.config };
    case "boat":
      return { boat: connection.config };
    case "boxd":
      return { boxd: connection.config };
    case "buddy":
      return { buddy: connection.config };
    case "daytona":
      return { daytona: connection.config };
    case "e2b":
      return { e2b: connection.config };
    case "freestyle":
      return { freestyle: connection.config };
    case "instabox":
      return { instabox: connection.config };
    case "local":
      return { local: connection.config };
    case "maritime":
      return { maritime: connection.config };
    case "microsandbox":
      return { microsandbox: connection.config };
    case "modal":
      return { modal: connection.config };
    case "railway":
      return { railway: connection.config };
    case "styne":
      return { styne: connection.config };
    case "tesser":
      return { tesser: connection.config };
    case "superserve":
      return { superserve: connection.config };
    case "tenki":
      return { tenki: connection.config };
    case "upstash":
      return { upstash: connection.config };
    case "vercel":
      return { vercel: connection.config };
    default: {
      const exhaustive: never = connection;

      return exhaustive;
    }
  }
}

type Binding =
  | {
      readonly kind: "resolved";
      readonly connection: Connection;
      /** The fingerprint's input from the options and environment at bind time. */
      readonly configured: readonly (string | FieldList)[];
      /** The control-plane hosts that same resolution sends requests to (controlPlaneHosts). */
      readonly hosts: readonly string[];
    }
  | { readonly kind: "in-process"; readonly fingerprint: string }
  | { readonly kind: "failed"; readonly reason: string };

const bindings = new WeakMap<Provider, Binding>();

/** Why a binding failed, without the error's text: a native message can echo a credential. */
function reasonOf(cause: unknown): string {
  const code = z.object({ code: z.string() }).safeParse(cause);

  return code.success ? `resolveConfig failed (${code.data.code})` : "resolveConfig failed";
}

/**
 * Record the connection of an adapter instance built with these factory options, resolved now,
 * as the adapter resolves it from the same options and environment. `loadProvider` calls this for
 * every instance it builds; anything that creates an adapter another way must too, or the
 * harness cannot read that adapter's sandboxes. A resolution failure (such as a missing key) is
 * kept and reported by every read through this instance.
 */
export function bindConnection<P extends Provider>(provider: P, options: FactoryOptions): P {
  if (inProcess.has(provider.name)) {
    bindings.set(provider, { kind: "in-process", fingerprint: hash([provider.name]) });

    return provider;
  }

  const parsed = connectionOptions.safeParse(options);

  if (!parsed.success) {
    bindings.set(provider, { kind: "failed", reason: "connection options are not strings" });

    return provider;
  }

  try {
    const connection = resolve(provider.name, parsed.data);
    bindings.set(provider, {
      kind: "resolved",
      connection,
      configured: configured(connection),
      hosts: endpointHosts(connection),
    });
  } catch (error) {
    bindings.set(provider, { kind: "failed", reason: reasonOf(error) });
  }

  return provider;
}

/**
 * The connection `provider` was bound with. Throws, so the read reports `unavailable`, when the
 * instance was never bound, its connection failed to resolve, or it belongs to another provider:
 * the harness never falls back to the environment while an instance exists.
 */
export function connectionOf<N extends Connected>(provider: Provider, name: N): Connections[N] {
  const binding = bindings.get(provider);

  if (binding === undefined)
    throw new Error("Native lookup connection unknown: adapter instance not bound");

  if (binding.kind === "failed") throw new Error(`Native lookup connection: ${binding.reason}`);

  const config = binding.kind === "resolved" ? byName(binding.connection)[name] : undefined;

  if (config === undefined) throw new Error("Native lookup connection belongs to another provider");

  return config;
}

/** The part of Modal's SDK that resolves a connection; hand-typed from modal 0.11.1. */
export interface ModalModule {
  ModalClient: new (params: ModalClientParams) => { readonly profile?: unknown; close(): void };
}

/** The `ModalClient` params `modal()` sets from its options; the SDK resolves the rest. */
export interface ModalClientParams {
  tokenId?: string;
  tokenSecret?: string;
  environment?: string;
}

/**
 * The `ModalClient` params for a bound Modal connection, built as `modal()` builds its client:
 * set fields are passed, unset ones stay unset so the SDK resolves them. Every Modal client the
 * harness makes for an adapter instance (fingerprint, lookup, snapshot reads) uses these, so each
 * reaches the connection the adapter and its fingerprint reach.
 */
export function modalClientParams(config: ModalConfig): ModalClientParams {
  const params: ModalClientParams = {};

  if (config.tokenId !== undefined) params.tokenId = config.tokenId;

  if (config.tokenSecret !== undefined) params.tokenSecret = config.tokenSecret;

  if (config.environment !== undefined) params.environment = config.environment;

  return params;
}

const sdkPackage = new URL("../../packages/sdk/package.json", import.meta.url);

/** The manifest of the `@tenkicloud/sandbox` package itself: its name and version. */
const tenkiPackage = z.object({
  name: z.literal("@tenkicloud/sandbox"),
  version: z.string().min(1),
});

/** Docker's `/info`: the daemon's ID, which stays the same across its restarts. */
const dockerInfo = z.object({ ID: z.string().min(1) });

/**
 * The reads a connection fingerprint makes beyond the adapter's options and environment. Tests
 * replace `loadModal`; `dockerDaemonId` is a plain read on the socket.
 */
export const connectionProbes = {
  /** Modal's SDK from the SDK package's install, the module instance the adapter uses. */
  loadModal: async (): Promise<ModalModule> => {
    const module: ModalModule = await import(import.meta.resolve("modal", sdkPackage.href));

    return module;
  },
  /**
   * The version of `@tenkicloud/sandbox` in the SDK package's install, the one the adapter uses.
   * It picks the endpoint variables (tenkiEndpointVariables) and the endpoint when none is set:
   * through 1.5.1 api.tenki.cloud, 1.5.2 and later api.luxor.ai. Read from the nearest
   * package.json above the resolved entry that names the package, so it holds for both
   * dist/index.cjs (through 1.6) and dist/cjs/index.js (1.7), whose dist/cjs/package.json only sets
   * the module type. Throws when the package can't be read.
   */
  tenkiSdkVersion: (entry = createRequire(sdkPackage).resolve("@tenkicloud/sandbox")): string => {
    for (let dir = dirname(entry); ; dir = dirname(dir)) {
      const manifest = join(dir, "package.json");

      if (existsSync(manifest)) {
        const parsed = tenkiPackage.safeParse(JSON.parse(readFileSync(manifest, "utf8")));

        if (parsed.success) return parsed.data.version;
      }

      if (dirname(dir) === dir)
        throw new Error(`No @tenkicloud/sandbox package.json above ${entry}`);
    }
  },
  /** The ID of the Docker daemon answering on `socketPath`. Rejects on any failure. */
  dockerDaemonId: (socketPath: string, timeoutMs: number) =>
    new Promise<string>((resolve, reject) => {
      const req = request({ socketPath, path: "/v1.44/info", method: "GET" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Docker /info answered ${res.statusCode ?? "no status"}`));

            return;
          }

          try {
            resolve(dockerInfo.parse(JSON.parse(Buffer.concat(chunks).toString())).ID);
          } catch (error) {
            reject(error);
          }
        });
      });

      req.setTimeout(timeoutMs, () => req.destroy(new Error("Docker /info timed out")));
      req.on("error", reject);
      req.end();
    }),
};

/** The base URL as the adapters' HTTP clients join it with a path: trailing slashes dropped. */
export function endpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/**
 * A base URL the bench may send a key to, without its trailing slashes: https, or plain HTTP only to
 * a host that never resolves publicly (loopback and the reserved names of RFC 2606 and 6761), the
 * exception the SDK's HTTP client makes. Anything else throws before any request is built.
 */
export function credentialedEndpoint(baseUrl: string): string {
  const { protocol, hostname } = new URL(baseUrl);

  const privateHost =
    ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
    /\.(test|invalid|example|localhost)$/.test(hostname);

  if (protocol === "https:" || (protocol === "http:" && privateHost)) return endpoint(baseUrl);

  throw Object.assign(new Error("Base URL is not https; no credentials sent. Use an https URL"), {
    code: "invalid_argument",
  });
}

/** A connection's fingerprint: the first 16 hex characters of a SHA-256 over all of it. */
export const fingerprintSchema = z.string().regex(/^[0-9a-f]{16}$/);

/** Every adapter's resolved connection is flat: named strings, some of them unset. */
const connectionFields = z.record(z.string(), z.string().optional());

/**
 * Region variables a provider's own SDK reads from the environment, with no adapter option: part of
 * its connection fingerprint here, and of the services run's placement. Boxd's SDK routes machine
 * calls to BOXD_REGION, else the account's home cluster.
 */
export const sdkRegionVariables = new Map([["boxd", ["BOXD_REGION"]]]);

/**
 * What a connection takes from the environment through the provider's own SDK, where
 * `resolveConfig` leaves the field unset: Boxd's and Tenki's endpoints, Boxd's region, Railway's
 * endpoints, Vercel's OIDC token. Modal's are read through its SDK (`modalProfileOf`). Tenki's
 * variables and default endpoint depend on its installed version (tenkiEndpointVariables), so the
 * version is part of the connection too, and only the variables that version reads are.
 */
function sdkEnvironment(connection: Connection): z.infer<typeof connectionFields> {
  const env = process.env;

  const regions = Object.fromEntries(
    (sdkRegionVariables.get(connection.name) ?? []).map((name) => [name, env[name]]),
  );

  switch (connection.name) {
    case "boxd":
      return connection.config.baseURL === undefined
        ? { BOXD_BASE_URL: env.BOXD_BASE_URL, BOXD_API_URL: env.BOXD_API_URL, ...regions }
        : regions;
    case "railway": {
      // Railway's SDK takes its endpoints from the environment, and its token from RAILWAY_TOKEN
      // when the adapter passes none.
      const fields: z.infer<typeof connectionFields> = {
        RAILWAY_GRAPHQL_ENDPOINT: env.RAILWAY_GRAPHQL_ENDPOINT,
        RAILWAY_TCP_PROXY_WS_ENDPOINT: env.RAILWAY_TCP_PROXY_WS_ENDPOINT,
      };

      if (connection.config.token === undefined) fields.RAILWAY_TOKEN = env.RAILWAY_TOKEN;

      return fields;
    }

    case "tenki": {
      if (connection.config.baseUrl?.trim()) return {};

      const version = connectionProbes.tenkiSdkVersion();

      return {
        ...Object.fromEntries(tenkiEndpointVariables(version).map((name) => [name, env[name]])),
        tenkiSdkVersion: version,
      };
    }

    case "vercel":
      return "token" in connection.config ? {} : { VERCEL_OIDC_TOKEN: env.VERCEL_OIDC_TOKEN };
    default:
      return {};
  }
}

/**
 * The endpoint variables a version of `@tenkicloud/sandbox` reads, first set wins, as its published
 * builds resolve `baseUrl`: through 1.4.1 TENKI_API_ENDPOINT then TENKI_API_URL; from 1.4.3
 * LUXORAI_API_ENDPOINT and LUXORAI_API_URL before them; from 1.5.3 LUXOR_API_ENDPOINT and
 * LUXOR_API_URL instead.
 */
function tenkiEndpointVariables(version: string): string[] {
  const [major = 0, minor = 0, patch = 0] = version
    .split(/[.-]/)
    .map((part) => Number.parseInt(part, 10) || 0);

  const release = major * 1_000_000 + minor * 1_000 + patch;
  const tenki = ["TENKI_API_ENDPOINT", "TENKI_API_URL"];

  if (release <= 1_004_001) return tenki;

  return release <= 1_005_002
    ? ["LUXORAI_API_ENDPOINT", "LUXORAI_API_URL", ...tenki]
    : ["LUXOR_API_ENDPOINT", "LUXOR_API_URL", ...tenki];
}

/**
 * Endpoint variables a provider's own SDK reads, in groups: within a group the first one set wins,
 * as the SDK resolves it (Boxd: BOXD_BASE_URL, then the legacy BOXD_API_URL). Tenki's group is its
 * version's (tenkiEndpointVariables).
 */
const sdkEndpointPrecedence = new Map([
  ["boxd", [["BOXD_BASE_URL", "BOXD_API_URL"]]],
  ["railway", [["RAILWAY_GRAPHQL_ENDPOINT"], ["RAILWAY_TCP_PROXY_WS_ENDPOINT"]]],
]);

/**
 * The hosts a connection sends control-plane requests to, from the fingerprint's own inputs: each
 * URL in its resolved configuration, and the endpoint its SDK takes from the environment where the
 * configuration leaves it unset (sdkEnvironment, by sdkEndpointPrecedence). Hosts only, sorted.
 */
function endpointHosts(connection: Connection): string[] {
  const sdk = sdkEnvironment(connection);

  const groups =
    connection.name === "tenki" && sdk.tenkiSdkVersion !== undefined
      ? [tenkiEndpointVariables(sdk.tenkiSdkVersion)]
      : (sdkEndpointPrecedence.get(connection.name) ?? []);

  const chosen = groups.flatMap((group) => {
    const name = group.find((key) => sdk[key]?.trim());

    return name === undefined ? [] : [sdk[name]];
  });

  const hosts = [...Object.values(connectionFields.parse(connection.config)), ...chosen].flatMap(
    (value) => {
      try {
        const url = new URL(value ?? "");

        return ["https:", "http:", "wss:", "ws:"].includes(url.protocol) ? [url.host] : [];
      } catch {
        return [];
      }
    },
  );

  return [...new Set(hosts)].sort();
}

/** A connection's set fields, sorted by name. */
type FieldList = [string, string][];

function setFields(fields: z.infer<typeof connectionFields>): FieldList {
  return Object.entries(fields)
    .filter((field): field is [string, string] => field[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The first 16 hex characters of a SHA-256 over the serialized input. */
function hash(input: readonly (string | FieldList)[]): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
}

/**
 * The fingerprint's input that the options and environment decide, taken at bind time: provider,
 * endpoints, scope and credentials, with what the provider's SDK reads from the environment
 * itself. Fields are sorted and unset ones dropped, so equal connections hash alike whatever
 * order `resolveConfig` built them in.
 */
function configured(connection: Connection): readonly (string | FieldList)[] {
  return [
    connection.name,
    setFields(connectionFields.parse(connection.config)),
    setFields(sdkEnvironment(connection)),
  ];
}

/** What a Modal client resolved its connection to, as `ModalClient` keeps it (`client.profile`). */
const modalProfile = z.object({
  serverUrl: z.string(),
  tokenId: z.string().optional(),
  tokenSecret: z.string().optional(),
  workspaceId: z.string().optional(),
  environment: z.string().optional(),
  oauthRefreshToken: z.string().optional(),
  oauthClientId: z.string().optional(),
  oauthClientSecret: z.string().optional(),
  oauthJwtKey: z.string().optional(),
});

/**
 * The connection Modal's SDK resolves for these params, by its own rules: each param, else its
 * environment variable, else the profile `MODAL_PROFILE` names (or the active one) in the file
 * `MODAL_CONFIG_PATH` names (or `~/.modal.toml`). Constructing the client makes no request.
 */
async function modalProfileOf(config: ModalConfig) {
  const { ModalClient } = await connectionProbes.loadModal();
  const client = new ModalClient(modalClientParams(config));

  try {
    return modalProfile.parse(client.profile);
  } finally {
    client.close();
  }
}

/** How long a fingerprint waits for Docker's `/info`. */
const dockerInfoTimeoutMs = 5_000;

/**
 * What identifies a connection beyond its configuration, read when the fingerprint is taken:
 * for local, the ID of the daemon behind the socket, so a socket path that now leads to another
 * daemon is told apart; for Modal, the connection its SDK resolved from the environment and the
 * profile file. `unknown` when that read fails, which leaves the connection unidentified.
 */
type Identity =
  | { readonly kind: "none" }
  | { readonly kind: "known"; readonly fields: FieldList }
  | { readonly kind: "unknown"; readonly reason: string };

async function identity(connection: Connection): Promise<Identity> {
  switch (connection.name) {
    case "local":
      try {
        const id = await connectionProbes.dockerDaemonId(
          connection.config.socketPath,
          dockerInfoTimeoutMs,
        );

        return { kind: "known", fields: [["daemonId", id]] };
      } catch {
        return {
          kind: "unknown",
          reason: "the Docker daemon did not answer /info, so it cannot be told from another",
        };
      }

    case "modal":
      try {
        return { kind: "known", fields: setFields(await modalProfileOf(connection.config)) };
      } catch {
        return { kind: "unknown", reason: "Modal's client did not resolve a connection" };
      }

    default:
      return { kind: "none" };
  }
}

export type Fingerprint =
  | { readonly kind: "known"; readonly value: string }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * The fingerprint of a whole connection: its configuration from bind time and, where it has one,
 * its identity read now. It identifies the connection without holding any of it, so the run's
 * journal can keep it and a reap can tell whether its environment reaches the same connection.
 */
async function fingerprintNow(
  binding: Extract<Binding, { kind: "resolved" }>,
): Promise<Fingerprint> {
  const live = await identity(binding.connection);

  if (live.kind === "unknown") return live;
  const input = live.kind === "known" ? [...binding.configured, live.fields] : binding.configured;

  return { kind: "known", value: hash(input) };
}

/**
 * This instance's connection fingerprint for the run's journal, or why it has none: it was never
 * bound, its connection failed to resolve, or its identity could not be read. The reason names no
 * connection value.
 */
export async function journalFingerprint(provider: Provider): Promise<Fingerprint> {
  const binding = bindings.get(provider);

  if (binding === undefined) return { kind: "unknown", reason: "adapter instance not bound" };

  if (binding.kind === "failed") return { kind: "unknown", reason: binding.reason };

  if (binding.kind === "in-process") return { kind: "known", value: binding.fingerprint };

  return fingerprintNow(binding);
}

/**
 * The control-plane hosts this instance's connection sends requests to, resolved at bind time from
 * the fingerprint's own inputs (endpointHosts): never a path, query or credential. Null when it was
 * not resolved. Where the endpoint encodes placement (Superserve's region from its key, Boxd's
 * BOXD_BASE_URL), runs with different hosts ran somewhere else.
 */
export function controlPlaneHosts(provider: Provider): readonly string[] | null {
  const binding = bindings.get(provider);

  return binding?.kind === "resolved" ? binding.hosts : null;
}

/** {@link journalFingerprint}'s value, or null when the instance has none. */
export async function fingerprintOf(provider: Provider): Promise<string | null> {
  const current = await journalFingerprint(provider);

  return current.kind === "known" ? current.value : null;
}

/**
 * Whether a reap may read through `provider` for a run that journaled `journaled` as its
 * connection fingerprint. It passes only when this instance reaches the very connection the run
 * used: any other endpoint, account, team, project, Docker daemon or Modal profile would answer
 * 404 for the run's live sandboxes. An in-process provider has one connection, so a journal that
 * lacks its fingerprint (a truncated one) still passes, but another fingerprint does not. The
 * refusal says why without any connection value.
 */
export async function reapConnection(
  provider: Provider,
  journaled: string | undefined,
): Promise<{ readonly kind: "same" } | { readonly kind: "differs"; readonly reason: string }> {
  const differs = {
    kind: "differs",
    reason:
      "connection fingerprint differs from the run's: this environment's endpoint, credentials, scope or daemon are not the ones the run used",
  } as const;

  const binding = bindings.get(provider);

  if (binding === undefined) return { kind: "differs", reason: "adapter instance not bound" };

  if (binding.kind === "failed") return { kind: "differs", reason: binding.reason };

  if (binding.kind === "in-process")
    return journaled === undefined || journaled === binding.fingerprint
      ? { kind: "same" }
      : differs;

  if (journaled === undefined)
    return { kind: "differs", reason: "the run's journal has no connection fingerprint for it" };
  const current = await fingerprintNow(binding);

  if (current.kind === "unknown") return { kind: "differs", reason: current.reason };

  return current.value === journaled ? { kind: "same" } : differs;
}
