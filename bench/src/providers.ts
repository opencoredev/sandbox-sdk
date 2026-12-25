import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { z } from "zod";
import type { ConfigV2 } from "./v2-config.js";
import { lifetimeOptions } from "./lifetime.js";
import { createAppByLabel } from "./modal-apps.js";
import { bindConnection } from "./connections.js";

const templateKeys = new Map([
  ["e2b", "template"],
  ["superserve", "template"],
  ["instabox", "template"],
  ["maritime", "template"],
  ["styne", "template"],
  ["agent37", "template"],
  ["cathedral", "template"],
  ["daytona", "snapshot"],
  ["freestyle", "snapshotId"],
  ["tenki", "image"],
  ["boxd", "image"],
  ["modal", "image"],
  ["baseten", "image"],
  ["beam", "image"],
  ["archil", "image"],
  ["microsandbox", "image"],
  ["microsandbox-shared", "image"],
  ["local", "image"],
]);

export function templateOptions(name: string, template: string | undefined) {
  if (template === undefined) return {};

  const key = templateKeys.get(name);

  if (!key) throw new Error(`${name} has no template/image factory option`);

  return { [key]: template };
}

/**
 * Factory options a provider always gets. Vercel keeps a persistent sandbox's snapshots after
 * deletion unless asked, and bills their storage until they expire (30 days by default); pause and
 * the stop before the usage read both make one.
 */
const fixedOptions = new Map<string, Record<string, boolean>>([
  ["vercel", { deleteOrphanSnapshots: true }],
]);

export function providerDefaults(name: string) {
  return fixedOptions.get(name) ?? {};
}

/** Factory options selecting a native product; validated by parseV2. */
export function productOptions(name: string, product: string | undefined) {
  if (product === undefined || product === "box") return {};

  if (name === "upstash" && product === "ephemeral") return { ephemeral: true };
  throw new Error(`${name} has no ${product} product`);
}

export interface ReadyProvider {
  kind: "ready";
  name: string;
  cloud: boolean;
  region: string | null;
  provider: Provider;
}

export interface SkippedProvider {
  kind: "skipped";
  name: string;
  note: string;
}

export type LoadedProvider = ReadyProvider | SkippedProvider;

const credentials = new Map([
  ["superserve", ["SUPERSERVE_API_KEY"]],
  ["instabox", ["INSTABOX_API_KEY"]],
  ["maritime", ["MARITIME_API_KEY"]],
  ["styne", ["STYNE_API_KEY"]],
  ["buddy", ["BUDDY_TOKEN", "BUDDY_WORKSPACE"]],
  ["agent37", ["AGENT37_API_KEY"]],
  ["cathedral", ["CATHEDRAL_API_KEY"]],
  ["e2b", ["E2B_API_KEY"]],
  ["railway", ["RAILWAY_API_TOKEN", "RAILWAY_ENVIRONMENT_ID"]],
  ["vercel", ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"]],
  ["daytona", ["DAYTONA_API_KEY"]],
  ["upstash", ["UPSTASH_BOX_API_KEY"]],
  ["boat", ["BOAT_API_KEY"]],
  ["tenki", ["TENKI_API_KEY"]],
  ["boxd", ["BOXD_API_KEY"]],
  ["freestyle", ["FREESTYLE_API_KEY"]],
  ["modal", ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]],
  ["baseten", ["BASETEN_API_KEY"]],
  ["beam", ["BEAM_TOKEN", "BEAM_WORKSPACE_ID"]],
  ["archil", ["ARCHIL_API_KEY"]],
  ["microsandbox", ["MSB_API_KEY"]],
  ["microsandbox-shared", ["MSB_API_KEY"]],
]);

/**
 * Where a bench provider name's adapter lives: the SDK subpath, its factory export, and factory
 * options pinned for that name, which no configuration overrides. Microsandbox's two compute tiers
 * are separate bench providers on one adapter, each pinned to its tier, so a run, its pricing and its
 * sweeps never mix them.
 */
export interface AdapterSpec {
  subpath: string;
  factory: string;
  pinned: Readonly<Record<string, string>>;
}

const adapterSpecs: ReadonlyMap<string, AdapterSpec> = new Map([
  [
    "microsandbox",
    { subpath: "microsandbox", factory: "microsandbox", pinned: { computeType: "standard" } },
  ],
  [
    "microsandbox-shared",
    { subpath: "microsandbox", factory: "microsandbox", pinned: { computeType: "shared" } },
  ],
]);

/** The adapter entry point for a bench provider name; most names are their own subpath and factory. */
export function adapterSpec(name: string): AdapterSpec {
  return adapterSpecs.get(name) ?? { subpath: name, factory: name, pinned: {} };
}

/** The Microsandbox compute tier a bench provider name is pinned to, or undefined for other providers. */
export function microsandboxTier(name: string): "standard" | "shared" | undefined {
  const tier = adapterSpecs.get(name)?.pinned.computeType;

  return tier === "standard" || tier === "shared" ? tier : undefined;
}

/**
 * Every provider `loadProvider` builds: the cloud ones with a credential policy, the local Docker
 * adapter, and the in-process ones. Each must have a connection fingerprint (connections.ts).
 */
export const providerNames: readonly string[] = [
  ...credentials.keys(),
  "local",
  "memory",
  "agentos",
];

export const regionKeys = new Map([
  ["e2b", "E2B_REGION"],
  ["vercel", "VERCEL_REGION"],
  ["daytona", "DAYTONA_TARGET"],
  // Pins sandboxes at Modal's region price multiplier; loadProvider passes it to the adapter.
  ["modal", "MODAL_SANDBOX_REGION"],
  // Archil keys are region-scoped; the adapter reads ARCHIL_REGION itself (default aws-us-east-1).
  ["archil", "ARCHIL_REGION"],
  // Buddy's API region (US, EU or AS); the adapter reads BUDDY_REGION itself (default US).
  ["buddy", "BUDDY_REGION"],
]);

// Providers whose region places the sandbox and sets its price, so the label and the placement
// must be one value: loadProvider passes the resolved region to the adapter.
const placedRegions: ReadonlySet<string> = new Set(["modal"]);

/** The members every adapter has. Methods are checked to be functions, not their signatures. */
const providerSchema = z
  .object({
    name: z.string(),
    keyMode: z.enum(["exact", "best-effort"]),
    capabilities: z.instanceof(Set),
    create: z.function(),
    find: z.function(),
    connect: z.function(),
    list: z.function(),
    destroy: z.function(),
    exec: z.function(),
    files: z
      .object({
        read: z.function(),
        write: z.function(),
        list: z.function(),
        stat: z.function(),
        remove: z.function(),
        mkdir: z.function(),
      })
      .passthrough(),
    previewUrl: z.function(),
    native: z.function(),
  })
  .passthrough();

// Validate in place: the parsed copy would lose the adapter's class identity and method receivers.
function assertProvider(value: unknown): asserts value is Provider {
  providerSchema.parse(value);
}

/** Baseten's per-sandbox workspace volume (realistic/setup.ts). */
const volumeOption = z.object({
  sizeGiB: z.number().int().positive(),
  mountPath: z.string().startsWith("/"),
});

export type VolumeOption = z.infer<typeof volumeOption>;

const factoryOptions = z.record(
  z.string(),
  z.union([z.string(), z.boolean(), z.number(), z.function(), volumeOption]).optional(),
);

/** One destroy as Modal's adapter reports it through `onDestroy` (`ModalDestroyEvent`). */
export interface DestroyTiming {
  sandboxId: string;
  /** Until the provider accepted the terminate request; `null` when its response was lost. */
  requestMs: number | null;
  /** Until the provider reported the sandbox stopped; `null` when unconfirmed. */
  stoppedMs: number | null;
}

/**
 * Destroy timings from adapters whose destroy waits past the provider's accept (Modal's `onDestroy`),
 * keyed `provider/sandboxId`. The runner moves them into the destroy row's phases.
 */
export const destroyTimings = new Map<string, DestroyTiming>();

const destroyObservers: ReadonlySet<string> = new Set(["modal"]);

function observerOptions(name: string): FactoryOptions {
  if (!destroyObservers.has(name)) return {};

  return {
    onDestroy: (event: DestroyTiming) => {
      destroyTimings.set(`${name}/${event.sandboxId}`, event);
    },
  };
}

export type FactoryOptions = z.infer<typeof factoryOptions>;

/**
 * Modal's `createApp`: a create labelled `sandbox-bench-app` goes to that App, so per-attempt Apps
 * (`--app-per-attempt modal`) can be priced from Modal's per-App billing report. Unlabelled
 * creates stay in the adapter's default App.
 */
function appOptions(name: string): FactoryOptions {
  return name === "modal" ? { createApp: createAppByLabel } : {};
}

/** A comma-separated region list as one canonical string, or null when it names none. */
function regionList(value: string | undefined): string | null {
  const list = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return list.length ? list.join(",") : null;
}

/**
 * The region a provider's runs are labelled with (and, for Modal, pinned to), or null: the run's
 * `configuredRegion`, which every published price and efficiency figure multiplies by. For Modal
 * it is resolved once from `BENCH_REGION_MODAL` or `MODAL_SANDBOX_REGION`, and the same value
 * goes to the adapter; when both are set and differ, the run is refused.
 */
export function providerRegion(name: string, env: NodeJS.ProcessEnv): string | null {
  const labelKey = `BENCH_REGION_${name.toUpperCase()}`;
  const nativeKey = regionKeys.get(name) ?? "";

  if (!placedRegions.has(name)) return env[labelKey] ?? env[nativeKey] ?? null;
  const label = regionList(env[labelKey]);
  const native = regionList(env[nativeKey]);

  if (label !== null && native !== null && label !== native)
    throw new Error(
      `${labelKey} (${label}) and ${nativeKey} (${native}) conflict: the first labels and prices the run, the second places its sandboxes. Set one, or set both to the same region.`,
    );

  return label ?? native;
}

/** The adapter option that places sandboxes in the run's region, so placement matches the label. */
function regionOptions(name: string, region: string | null): FactoryOptions {
  return placedRegions.has(name) && region !== null ? { region } : {};
}

/** A provider entry point's factory. Its result is checked by `assertProvider`. */
const providerFactory = z.function({ input: [factoryOptions] });

export function missingCredentials(name: string, env: NodeJS.ProcessEnv): string[] {
  if (name === "tenki" && env.TENKI_AUTH_TOKEN?.trim()) return [];

  if (name === "vercel" && env.VERCEL_OIDC_TOKEN?.trim() && !env.VERCEL_TOKEN) return [];

  return (credentials.get(name) ?? []).filter((key) => !env[key]?.trim());
}

export async function loadProvider(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  importer: (specifier: string) => Promise<object> = (specifier) => import(specifier),
  config?: Pick<ConfigV2, "template" | "product"> &
    Partial<Pick<ConfigV2, "lifetime-ms" | "timeout-ms">> & {
      /** Factory options the realistic setup table adds (bench/src/realistic/setup.ts). */
      factory?: FactoryOptions;
    },
): Promise<LoadedProvider> {
  // Before anything else: a conflicting region configuration refuses the run.
  const region = providerRegion(name, env);

  if (!providerNames.includes(name))
    return {
      kind: "skipped",
      name,
      note: "Unknown provider; add its credential policy before enabling it",
    };
  const missing = missingCredentials(name, env);

  if (missing.length)
    return { kind: "skipped", name, note: `Missing credentials: ${missing.join(", ")}` };
  const spec = adapterSpec(name);
  let module: object;

  try {
    module = await importer(`@opencoredev/sandbox-sdk/${spec.subpath}`);
  } catch {
    return {
      kind: "skipped",
      name,
      note: "Provider entry point unavailable; build/install the adapter and its native SDK",
    };
  }

  const exports = z.record(z.string(), z.unknown()).parse(module);
  const factory = providerFactory.safeParse(exports[spec.factory]);

  if (!factory.success)
    return { kind: "skipped", name, note: `Entry point does not export ${spec.factory}()` };

  const options = {
    ...providerDefaults(name),
    ...templateOptions(name, config?.template[name]),
    ...productOptions(name, config?.product[name]),
    ...lifetimeOptions(name, config ?? {}),
    ...observerOptions(name),
    ...appOptions(name),
    ...regionOptions(name, region),
    ...config?.factory,
    // Last: a pinned option, such as Microsandbox's compute tier, is never overridden.
    ...spec.pinned,
  };

  // Factory failures are real configuration errors, not missing-provider skips.
  const provider = await factory.data(options);

  assertProvider(provider);
  // Reads, snapshots and cleanup reach this instance's sandboxes through the same connection.
  bindConnection(provider, options);

  return {
    kind: "ready",
    name,
    cloud: credentials.has(name),
    region,
    provider,
  };
}

export function checkBudget(
  providers: LoadedProvider[],
  config: { runs: number; warmup: number; "max-sandboxes": number; yes: boolean },
): number {
  const planned =
    providers.filter((provider) => provider.kind === "ready" && provider.cloud).length *
    (config.runs + config.warmup);

  if (planned > config["max-sandboxes"] && !config.yes)
    throw new Error(
      `Refusing ${planned} cloud sandboxes (including warmup); budget is ${config["max-sandboxes"]}. Raise --max-sandboxes or pass --yes.`,
    );

  return planned;
}

/** How a Proxy reads each provider member: methods stay bound to the original adapter. */
const providerMembers = {
  name: (target) => target.name,
  keyMode: (target) => target.keyMode,
  processMode: (target) => target.processMode,
  previewMode: (target) => target.previewMode,
  inlineActivity: (target) => target.inlineActivity,
  procActivity: (target) => target.procActivity,
  recordsSecretNames: (target) => target.recordsSecretNames,
  readsMetadataOnlyWhenRunning: (target) => target.readsMetadataOnlyWhenRunning,
  commandShell: (target) => target.commandShell,
  processRecordRoot: (target) => target.processRecordRoot,
  capabilities: (target) => target.capabilities,
  create: (target) => target.create.bind(target),
  find: (target) => target.find.bind(target),
  connect: (target) => target.connect.bind(target),
  list: (target) => target.list.bind(target),
  destroy: (target) => target.destroy.bind(target),
  exec: (target) => target.exec.bind(target),
  files: (target) => target.files,
  previewUrl: (target) => target.previewUrl.bind(target),
  native: (target) => target.native.bind(target),
  close: (target) => target.close?.bind(target),
  usage: (target) => target.usage?.bind(target),
  pause: (target) => target.pause?.bind(target),
  resume: (target) => target.resume?.bind(target),
  isStopped: (target) => target.isStopped?.bind(target),
  snapshot: (target) => target.snapshot?.bind(target),
  terminal: (target) => target.terminal?.bind(target),
  deleteSnapshot: (target) => target.deleteSnapshot?.bind(target),
  buildTemplate: (target) => target.buildTemplate?.bind(target),
  deleteTemplate: (target) => target.deleteTemplate?.bind(target),
  extensions: (target) => target.extensions,
  startProcess: (target) => target.startProcess?.bind(target),
  readSecretEnvironment: (target) => target.readSecretEnvironment?.bind(target),
} satisfies { readonly [K in keyof Provider]-?: (target: Provider) => Provider[K] };

function isProviderKey(key: string | symbol): key is keyof Provider {
  return Object.hasOwn(providerMembers, key);
}

/** Read a provider member from a Proxy trap, keeping the provider as each method's receiver. */
export function providerMember(target: Provider, key: string | symbol) {
  if (!isProviderKey(key)) return undefined;

  return providerMembers[key](target);
}
