/**
 * Build-time capability matrix, options evaluator, and code generator for the
 * Untrusted code sandbox options builder (/blog/sandbox-options-builder).
 *
 * Every capability row, peer range, and isolation note matches
 * apps/docs/content/reference/capabilities.mdx, apps/docs/content/reference/security.mdx,
 * and packages/sdk/package.json for @opencoredev/sandbox-sdk 1.5.0.
 */

export const OPTIONS_BUILDER_META = {
  slug: "sandbox-options-builder",
  title: "Untrusted code sandbox options builder for Node.js",
  description:
    "Tick network, timeout, and CPU/memory limits for LLM-generated code in Node.js to get createSandbox options and see which providers enforce them or throw unsupported.",
  published: "2026-12-08",
  updated: "2026-12-08",
} as const;

export type OptionProviderId =
  | "e2b"
  | "vercel"
  | "daytona"
  | "modal"
  | "microsandbox"
  | "upstash"
  | "beam"
  | "local"
  | "agentos"
  | "memory";

export type NetworkMode = "none" | "allow" | "all";

export type SizeMode = "default" | "preset" | "exact" | "exact-disk";

export type FileMode = "workspace" | "workspace-secrets";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type SupportLevel = "yes" | "partial" | "unsupported";

export type IsolationKind =
  | "cloud-vm"
  | "cloud-sandbox"
  | "cloud-gvisor"
  | "cloud-container"
  | "local-container"
  | "local-wasm"
  | "in-process";

export type BuilderSelection = {
  readonly network: NetworkMode;
  readonly hardTimeout: boolean;
  readonly idleTimeout: boolean;
  readonly commandTimeout: boolean;
  readonly size: SizeMode;
  readonly fileMode: FileMode;
};

export type CapabilitySupport = {
  readonly level: SupportLevel;
  readonly label: string;
  readonly detail: string;
};

export type OptionProviderSpec = {
  readonly id: OptionProviderId;
  readonly label: string;
  readonly factory: string;
  readonly factoryName: string;
  readonly importPath: string;
  readonly extraPackage: string | null;
  readonly peerNote: string;
  readonly envVars: string;
  readonly isolationKind: IsolationKind;
  readonly isolationLabel: string;
  readonly isolationWarning: string | null;
  readonly bestFor: string;
  readonly docsHref: string;
  readonly docsLabel: string;
  readonly networkNone: CapabilitySupport;
  readonly networkAllow: CapabilitySupport;
  readonly sizePreset: CapabilitySupport;
  readonly sizeExactNoDisk: CapabilitySupport;
  readonly sizeExactWithDisk: CapabilitySupport;
  readonly timeoutMs: CapabilitySupport;
  readonly idleTimeoutMs: CapabilitySupport;
};

export type OptionCheck = {
  readonly option: string;
  readonly level: SupportLevel;
  readonly detail: string;
};

export type ProviderEvaluation = {
  readonly provider: OptionProviderSpec;
  readonly overall: SupportLevel;
  readonly checks: readonly OptionCheck[];
  readonly unsupportedOptions: readonly OptionCheck[];
  readonly caveats: readonly OptionCheck[];
};

export const DEFAULT_SELECTION: BuilderSelection = {
  network: "none",
  hardTimeout: true,
  idleTimeout: false,
  commandTimeout: true,
  size: "default",
  fileMode: "workspace",
};

export const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

export const OPTION_PROVIDERS: readonly [
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
  OptionProviderSpec,
] = [
  {
    id: "e2b",
    label: "E2B",
    factory: "e2b()",
    factoryName: "e2b",
    importPath: "@opencoredev/sandbox-sdk/e2b",
    extraPackage: null,
    peerNote: "No extra npm package (calls E2B HTTP API directly)",
    envVars: "E2B_API_KEY",
    isolationKind: "cloud-vm",
    isolationLabel: "Firecracker microVM (cloud)",
    isolationWarning: null,
    bestFor: "E2B for Firecracker microVMs with strict network policies and zero extra peers",
    docsHref: "/docs/providers/e2b",
    docsLabel: "E2B provider docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail:
        "Reads network settings back after creation and destroys the sandbox if they do not match.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail: "Enforces host allow lists at the sandbox network boundary.",
    },
    sizePreset: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "E2B fixes CPU, memory, and disk in the template, so createSandbox throws unsupported for size.",
    },
    sizeExactNoDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "E2B fixes CPU, memory, and disk in the template, so createSandbox throws unsupported for size.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "E2B fixes CPU, memory, and disk in the template, so createSandbox throws unsupported for size.",
    },
    timeoutMs: {
      level: "yes",
      label: "Yes",
      detail: "Enforces hard sandbox lifetime via timeoutMs.",
    },
    idleTimeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail: "E2B has no portable idleTimeoutMs; createSandbox throws unsupported.",
    },
  },
  {
    id: "vercel",
    label: "Vercel Sandbox",
    factory: "vercel()",
    factoryName: "vercel",
    importPath: "@opencoredev/sandbox-sdk/vercel",
    extraPackage: "@vercel/sandbox@^3.8.0",
    peerNote: "Requires @vercel/sandbox@^3.8.0 (keep the 3.x range)",
    envVars:
      "Vercel OIDC (or VERCEL_OIDC_TOKEN locally via vercel env pull), or VERCEL_TOKEN, VERCEL_TEAM_ID, and VERCEL_PROJECT_ID",
    isolationKind: "cloud-vm",
    isolationLabel: "Cloud microVM (Vercel)",
    isolationWarning: null,
    bestFor: "Vercel Sandbox for microVMs inside Vercel deployments with OIDC auth and allow lists",
    docsHref: "/docs/providers/vercel",
    docsLabel: "Vercel Sandbox docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Blocks all outbound network traffic from the microVM.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail: "Allows only the hosts you list in network.allow.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail: "Maps small (1 vCPU / 2048 MiB), medium (2 / 4096), and large (4 / 8192).",
    },
    sizeExactNoDisk: {
      level: "partial",
      label: "vCPUs only",
      detail:
        "Derives memory at 2048 MiB per vCPU (so 2 vCPU requires 4096 MiB) and has no disk setting.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Vercel Sandbox has no disk size setting; passing diskGb throws unsupported.",
    },
    timeoutMs: {
      level: "partial",
      label: "Per session",
      detail: "Applies timeoutMs to each session; each resume starts a fresh timer.",
    },
    idleTimeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Vercel Sandbox has no idleTimeoutMs; createSandbox throws unsupported.",
    },
  },
  {
    id: "daytona",
    label: "Daytona",
    factory: "daytona()",
    factoryName: "daytona",
    importPath: "@opencoredev/sandbox-sdk/daytona",
    extraPackage: null,
    peerNote: "No extra npm package (calls Daytona HTTP API directly)",
    envVars: "DAYTONA_API_KEY (with a default region set in your Daytona organization)",
    isolationKind: "cloud-sandbox",
    isolationLabel: "Cloud sandbox (Daytona)",
    isolationWarning: null,
    bestFor: "Daytona for exact CPU, memory, and disk limits plus both hard and idle timeouts",
    docsHref: "/docs/providers/daytona",
    docsLabel: "Daytona provider docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Blocks all outbound network traffic.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail: "Restricts outbound traffic to hosts in network.allow.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail:
        "Maps small (1 CPU / 1024 MiB / 10 GiB), medium (2 / 4096 / 10), and large (4 / 8192 / 10).",
    },
    sizeExactNoDisk: {
      level: "yes",
      label: "Yes",
      detail: "Accepts exact CPU and memory sizes.",
    },
    sizeExactWithDisk: {
      level: "yes",
      label: "Yes",
      detail: "Accepts exact CPU, memoryMb, and diskGb.",
    },
    timeoutMs: {
      level: "yes",
      label: "Minutes",
      detail:
        "Rounds down to whole minutes so the limit is never longer than requested; values below 1 minute throw.",
    },
    idleTimeoutMs: {
      level: "yes",
      label: "Minutes",
      detail: "Rounds up to whole minutes and stops the sandbox while keeping its disk.",
    },
  },
  {
    id: "modal",
    label: "Modal",
    factory: "modal()",
    factoryName: "modal",
    importPath: "@opencoredev/sandbox-sdk/modal",
    extraPackage: "modal@^0.11.1",
    peerNote: "Requires modal@^0.11.1",
    envVars: "MODAL_TOKEN_ID and MODAL_TOKEN_SECRET",
    isolationKind: "cloud-gvisor",
    isolationLabel: 'gVisor sandbox by default (VM via runtime: "vm")',
    isolationWarning: null,
    bestFor:
      "Modal for per-second timeouts, strict non-burst CPU/memory caps, and CIDR/wildcard allow lists",
    docsHref: "/docs/providers/modal",
    docsLabel: "Modal provider docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Blocks all outbound network access.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail: "Accepts hostnames, *. wildcards, IPv4 addresses, and CIDRs.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail: "Sets both CPU and memory request and limit so the sandbox cannot burst past it.",
    },
    sizeExactNoDisk: {
      level: "yes",
      label: "No disk",
      detail: "Enforces exact cpu and memoryMb as both request and limit with no diskGb option.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Modal has no diskGb setting; passing diskGb throws unsupported.",
    },
    timeoutMs: {
      level: "yes",
      label: "Seconds",
      detail:
        "Rounds up to whole seconds, capped at 24 hours (defaults to 5 minutes when omitted).",
    },
    idleTimeoutMs: {
      level: "yes",
      label: "Seconds",
      detail: "Rounds up to whole seconds and terminates idle sandboxes.",
    },
  },
  {
    id: "microsandbox",
    label: "Microsandbox",
    factory: "microsandbox()",
    factoryName: "microsandbox",
    importPath: "@opencoredev/sandbox-sdk/microsandbox",
    extraPackage: "microsandbox@^0.8.1",
    peerNote: "Requires microsandbox@^0.8.1 (for commands and files)",
    envVars: "MSB_API_KEY",
    isolationKind: "cloud-vm",
    isolationLabel: "MicroVM (Microsandbox)",
    isolationWarning: null,
    bestFor:
      "Microsandbox for microVMs with exact root disk sizing, CIDR egress rules, and per-second timers",
    docsHref: "/docs/providers/microsandbox",
    docsLabel: "Microsandbox provider docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Denies all outbound traffic.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail:
        "Builds deny-by-default egress rules from hostnames, *.domain wildcards, IPv4, or CIDRs.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail: "Maps small (1 vCPU / 1 GiB), medium (2 / 4), and large (4 / 8).",
    },
    sizeExactNoDisk: {
      level: "yes",
      label: "Yes",
      detail: "Accepts any whole vCPU count with at least 128 MiB memory.",
    },
    sizeExactWithDisk: {
      level: "yes",
      label: "Yes",
      detail: "Sets the writable root disk on fresh sandboxes (diskGb with from snapshot fails).",
    },
    timeoutMs: {
      level: "yes",
      label: "Seconds",
      detail: "Rounds up to whole seconds as maximum lifetime (default 1 hour).",
    },
    idleTimeoutMs: {
      level: "yes",
      label: "Seconds",
      detail: "Rounds up to whole seconds and stops idle sandboxes.",
    },
  },
  {
    id: "upstash",
    label: "Upstash Box",
    factory: "upstash()",
    factoryName: "upstash",
    importPath: "@opencoredev/sandbox-sdk/upstash",
    extraPackage: "@upstash/box@^0.7.9",
    peerNote: "Requires @upstash/box@^0.7.9",
    envVars: "UPSTASH_BOX_API_KEY",
    isolationKind: "cloud-container",
    isolationLabel: "Cloud container (Upstash Box)",
    isolationWarning: null,
    bestFor: "Upstash Box for preset sizes and network policies with durable filesystem state",
    docsHref: "/docs/providers/upstash",
    docsLabel: "Upstash Box docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Blocks all outbound connections.",
    },
    networkAllow: {
      level: "yes",
      label: "Yes",
      detail: "Restricts outbound connections to network.allow hosts.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail: "Accepts small, medium, and large presets.",
    },
    sizeExactNoDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Upstash Box takes presets only; exact cpu/memoryMb throws unsupported.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Upstash Box takes presets only; exact cpu/memoryMb/diskGb throws unsupported.",
    },
    timeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "Upstash Box rejects portable timeoutMs; pass ttlSeconds with ephemeral: true on upstash() instead.",
    },
    idleTimeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Upstash Box rejects idleTimeoutMs with unsupported.",
    },
  },
  {
    id: "beam",
    label: "Beam",
    factory: "beam()",
    factoryName: "beam",
    importPath: "@opencoredev/sandbox-sdk/beam",
    extraPackage: "@beamcloud/beam-js@^1.1.6",
    peerNote: "Requires @beamcloud/beam-js@^1.1.6 (loaded for fresh creates)",
    envVars: "BEAM_TOKEN and BEAM_WORKSPACE_ID",
    isolationKind: "cloud-container",
    isolationLabel: "Cloud container (Beam)",
    isolationWarning: null,
    bestFor:
      "Beam for whole-vCPU and MiB sizing with memory snapshots when open egress is acceptable",
    docsHref: "/docs/providers/beam",
    docsLabel: "Beam provider docs",
    networkNone: {
      level: "unsupported",
      label: "Unsupported",
      detail: 'Beam has no network-policy capability; network: "none" throws unsupported.',
    },
    networkAllow: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Beam has no network-policy capability; network.allow throws unsupported.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail:
        "Accepts small, medium, and large presets (defaults to 1 vCPU / 128 MiB without size).",
    },
    sizeExactNoDisk: {
      level: "yes",
      label: "No disk",
      detail: "Takes whole vCPUs (at least 1) and whole MiB with no diskGb setting.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Beam has no diskGb option; passing diskGb throws unsupported.",
    },
    timeoutMs: {
      level: "yes",
      label: "Seconds",
      detail: "Rounds up to whole seconds from creation (default keepWarmSeconds is 3600s).",
    },
    idleTimeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Beam rejects idleTimeoutMs with unsupported.",
    },
  },
  {
    id: "local",
    label: "Local (Docker)",
    factory: "local()",
    factoryName: "local",
    importPath: "@opencoredev/sandbox-sdk/local",
    extraPackage: null,
    peerNote: "No extra npm package (needs a running Docker Engine)",
    envVars: "None (talks to your local Docker Engine socket)",
    isolationKind: "local-container",
    isolationLabel: "Docker container (shared host kernel)",
    isolationWarning:
      'Local is a container, not a VM. Containers share the host kernel, so do not run untrusted code from strangers with local() on a machine holding secrets. Use a cloud microVM provider for hostile code, or pass local({ runtime: "runsc" }) if your Docker daemon has gVisor registered.',
    bestFor:
      'Local (Docker) for offline development and CI on your own machine with network: "none"',
    docsHref: "/docs/providers/local",
    docsLabel: "Local Docker provider docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Attaches the container to Docker's none network (also disables localhost previews).",
    },
    networkAllow: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Local has no per-host egress filter; any nonempty network.allow throws unsupported.",
    },
    sizePreset: {
      level: "yes",
      label: "Yes",
      detail: "Maps small (1 CPU / 1024 MiB), medium (2 / 4096), and large (4 / 8192).",
    },
    sizeExactNoDisk: {
      level: "yes",
      label: "No disk",
      detail: "Sets exact cpu and memoryMb on the Docker container; no diskGb.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "Docker cannot enforce a portable root disk limit; passing diskGb throws unsupported.",
    },
    timeoutMs: {
      level: "partial",
      label: "Partial",
      detail:
        "Stores the deadline on container metadata and enforces it on reconnect or reapSandboxes(); schedule a reaper if nothing reconnects.",
    },
    idleTimeoutMs: {
      level: "partial",
      label: "Partial",
      detail:
        "Stores the idle deadline on container metadata and enforces it on reconnect or reapSandboxes().",
    },
  },
  {
    id: "agentos",
    label: "Local (agentOS)",
    factory: "agentos()",
    factoryName: "agentos",
    importPath: "@opencoredev/sandbox-sdk/agentos",
    extraPackage: "@rivet-dev/agentos-core@0.4.1",
    peerNote: "Requires @rivet-dev/agentos-core@0.4.1 plus its platform sidecar package",
    envVars: "None (runs locally in V8 and WebAssembly)",
    isolationKind: "local-wasm",
    isolationLabel: "Local V8 and WebAssembly",
    isolationWarning:
      "agentOS runs locally in V8 and WebAssembly with in-process identity and no CPU, memory, or sandbox lifetime limits. For untrusted multi-tenant LLM code, use a cloud microVM provider instead.",
    bestFor:
      "Local (agentOS) for local command and file tasks with network policies when Docker is unavailable",
    docsHref: "/docs/providers/agentos",
    docsLabel: "Local (agentOS) docs",
    networkNone: {
      level: "yes",
      label: "Yes",
      detail: "Disables outbound network requests in the local runtime.",
    },
    networkAllow: {
      level: "partial",
      label: "Literal hosts",
      detail: "Accepts literal hostnames only (no wildcards or CIDRs).",
    },
    sizePreset: {
      level: "unsupported",
      label: "Unsupported",
      detail: "agentOS has no size capability; createSandbox throws unsupported.",
    },
    sizeExactNoDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "agentOS has no size capability; createSandbox throws unsupported.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "agentOS has no size capability; createSandbox throws unsupported.",
    },
    timeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail:
        "agentOS rejects sandbox timeoutMs with unsupported (per-command timeoutMs still works).",
    },
    idleTimeoutMs: {
      level: "unsupported",
      label: "Unsupported",
      detail: "agentOS rejects idleTimeoutMs with unsupported.",
    },
  },
  {
    id: "memory",
    label: "Memory (tests)",
    factory: "memory()",
    factoryName: "memory",
    importPath: "@opencoredev/sandbox-sdk/memory",
    extraPackage: null,
    peerNote: "No extra npm package and no credentials",
    envVars: "None (runs inside your Node.js or Bun test process)",
    isolationKind: "in-process",
    isolationLabel: "In-process fake (no isolation)",
    isolationWarning:
      "Memory is not a sandbox. Command handlers run inside your own Node.js or Bun process with your process privileges. Never run untrusted code with memory(); use it only to unit-test your sandbox orchestration.",
    bestFor: "Memory for offline unit tests of timeout, cleanup, and secret-redaction logic",
    docsHref: "/docs/providers/memory",
    docsLabel: "Memory test provider docs",
    networkNone: {
      level: "partial",
      label: "Recorded",
      detail: "Accepted and recorded on the fake sandbox; there is no network to restrict.",
    },
    networkAllow: {
      level: "partial",
      label: "Recorded",
      detail: "Accepted and recorded on the fake sandbox; there is no network to restrict.",
    },
    sizePreset: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Memory has no machine to size; passing size throws unsupported.",
    },
    sizeExactNoDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Memory has no machine to size; passing size throws unsupported.",
    },
    sizeExactWithDisk: {
      level: "unsupported",
      label: "Unsupported",
      detail: "Memory has no machine to size; passing size throws unsupported.",
    },
    timeoutMs: {
      level: "yes",
      label: "Yes",
      detail:
        "Runs a hard-lifetime timer in your process and destroys the fake sandbox when it fires.",
    },
    idleTimeoutMs: {
      level: "yes",
      label: "Yes",
      detail: "Runs an idle timer in your process and destroys the fake sandbox when it fires.",
    },
  },
] as const;

export const OPTIONS_BUILDER_FAQS = [
  {
    question: "Why is Node.js vm not safe for running untrusted LLM code?",
    answer:
      "Node.js documents that node:vm is not a security mechanism, because code inside a vm context can escape through host prototypes or constructors and access process, files, and environment variables. Untrusted code from users or models needs an isolation boundary outside your Node.js process, such as an E2B, Vercel Sandbox, or Microsandbox microVM, or a cloud sandbox via @opencoredev/sandbox-sdk.",
  },
  {
    question: 'What happens if a sandbox provider cannot enforce network: "none" or size?',
    answer:
      'Sandbox SDK fails closed: createSandbox throws a SandboxError with code "unsupported" before running any command (or destroys the sandbox immediately on E2B if settings read back differently). It never silently ignores a network policy, size limit, or timeout you asked for.',
  },
  {
    question: "Is local() Docker safe for untrusted code from strangers?",
    answer:
      'No. Docker containers share the host Linux kernel, so local() is meant for your own code and agent workflows in development or CI, not hostile code from strangers on a machine holding secrets. Use a cloud microVM provider in production, or pass local({ runtime: "runsc" }) if your Docker daemon has gVisor configured.',
  },
  {
    question: "How do I prevent secrets from leaking out of an LLM code sandbox?",
    answer:
      'Avoid passing host secrets into untrusted sandboxes whenever possible. Code inside a sandbox can read its own environment and send secrets to any host the network policy allows, and raw box.files.read is not redacted. Passing values through createSandbox secrets redacts verbatim and common encoded forms from command results, background logs, agent tool outputs, and SDK errors; pair secrets with network: "none" when outbound network access is not needed.',
  },
] as const;

function quoteArg(pkg: string): string {
  return pkg.includes("^") || pkg.includes("<") || pkg.includes(">") ? `"${pkg}"` : pkg;
}

function formatInstall(manager: PackageManager, packages: readonly string[]): string {
  const args = packages.map(quoteArg).join(" ");

  switch (manager) {
    case "npm":
      return `npm install ${args}`;
    case "pnpm":
      return `pnpm add ${args}`;
    case "yarn":
      return `yarn add ${args}`;
    case "bun":
      return `bun add ${args}`;
    default: {
      const exhaustive: never = manager;

      return exhaustive;
    }
  }
}

export function buildInstallCommands(provider: OptionProviderSpec): Record<PackageManager, string> {
  const packages = [
    "@opencoredev/sandbox-sdk",
    ...(provider.extraPackage ? [provider.extraPackage] : []),
  ];

  return {
    npm: formatInstall("npm", packages),
    pnpm: formatInstall("pnpm", packages),
    yarn: formatInstall("yarn", packages),
    bun: formatInstall("bun", packages),
  };
}

export function evaluateProvider(
  provider: OptionProviderSpec,
  selection: BuilderSelection,
): ProviderEvaluation {
  const checks: OptionCheck[] = [];

  switch (selection.network) {
    case "none":
      checks.push({
        option: 'network: "none"',
        level: provider.networkNone.level,
        detail: provider.networkNone.detail,
      });
      break;
    case "allow":
      checks.push({
        option: 'network: { allow: ["registry.npmjs.org"] }',
        level: provider.networkAllow.level,
        detail: provider.networkAllow.detail,
      });
      break;
    case "all":
      break;
    default: {
      const exhaustive: never = selection.network;

      return exhaustive;
    }
  }

  switch (selection.size) {
    case "default":
      break;
    case "preset":
      checks.push({
        option: 'size: "small"',
        level: provider.sizePreset.level,
        detail: provider.sizePreset.detail,
      });
      break;
    case "exact":
      checks.push({
        option: "size: { cpu: 2, memoryMb: 4096 }",
        level: provider.sizeExactNoDisk.level,
        detail: provider.sizeExactNoDisk.detail,
      });
      break;
    case "exact-disk":
      checks.push({
        option: "size: { cpu: 2, memoryMb: 4096, diskGb: 20 }",
        level: provider.sizeExactWithDisk.level,
        detail: provider.sizeExactWithDisk.detail,
      });
      break;
    default: {
      const exhaustive: never = selection.size;

      return exhaustive;
    }
  }

  if (selection.hardTimeout) {
    checks.push({
      option: "timeoutMs: 5 * 60_000",
      level: provider.timeoutMs.level,
      detail: provider.timeoutMs.detail,
    });
  }

  if (selection.idleTimeout) {
    checks.push({
      option: "idleTimeoutMs: 2 * 60_000",
      level: provider.idleTimeoutMs.level,
      detail: provider.idleTimeoutMs.detail,
    });
  }

  const unsupportedOptions = checks.filter((item) => item.level === "unsupported");
  const caveats = checks.filter((item) => item.level === "partial");

  const overall: SupportLevel =
    unsupportedOptions.length > 0 ? "unsupported" : caveats.length > 0 ? "partial" : "yes";

  return {
    provider,
    overall,
    checks,
    unsupportedOptions,
    caveats,
  };
}

export function buildCreateOptionsLines(selection: BuilderSelection): readonly string[] {
  const lines: string[] = [];

  if (selection.network === "none") {
    lines.push('  network: "none",');
  } else if (selection.network === "allow") {
    lines.push('  network: { allow: ["registry.npmjs.org"] },');
  }

  if (selection.size === "preset") {
    lines.push('  size: "small",');
  } else if (selection.size === "exact") {
    lines.push("  size: { cpu: 2, memoryMb: 4096 },");
  } else if (selection.size === "exact-disk") {
    lines.push("  size: { cpu: 2, memoryMb: 4096, diskGb: 20 },");
  }

  if (selection.hardTimeout) {
    lines.push("  timeoutMs: 5 * 60_000,");
  }

  if (selection.idleTimeout) {
    lines.push("  idleTimeoutMs: 2 * 60_000,");
  }

  if (selection.fileMode === "workspace-secrets") {
    lines.push(
      "  // Demo token only; never pass host master credentials into untrusted guest code.",
    );
    lines.push('  secrets: { DEMO_TOKEN: "demo-secret-token-1234" },');
  }

  return lines;
}

export function buildOptionsSnippet(
  provider: OptionProviderSpec,
  selection: BuilderSelection,
): string {
  const optionLines = buildCreateOptionsLines(selection);

  const createArg =
    optionLines.length > 0
      ? `${provider.factory}, {\n${optionLines.join("\n")}\n}`
      : provider.factory;

  const runOptions = selection.commandTimeout
    ? ', { cwd: "/workspace", timeoutMs: 30_000 }'
    : ', { cwd: "/workspace" }';

  if (provider.id === "memory") {
    const command =
      selection.fileMode === "workspace-secrets"
        ? 'cat main.txt && echo "token=$DEMO_TOKEN"'
        : "cat main.txt";

    return `import { createSandbox, SandboxError } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

// memory() is an in-process test fake, not a security boundary.
try {
  await using box = await createSandbox(${createArg});
  await box.files.write("main.txt", "hello from memory test\\n");
  const result = await box.run(${JSON.stringify(command)}${runOptions});
  console.log(result.ok ? result.stdout : result.output);
} catch (error) {
  if (error instanceof SandboxError && error.code === "unsupported") {
    console.error("Unsupported option:", error.message);
  } else {
    throw error;
  }
}`;
  }

  if (provider.id === "agentos") {
    const fileWrite =
      selection.fileMode === "workspace-secrets"
        ? `const code = "console.log('sum=', [0,1,2,3,4,5,6,7,8,9].reduce((a, b) => a + b, 0), 'secret=', process.env.DEMO_TOKEN ?? '');";`
        : `const code = "console.log([0,1,2,3,4,5,6,7,8,9].reduce((a, b) => a + b, 0));"; // code to run in agentOS`;

    return `import { createSandbox, SandboxError } from "@opencoredev/sandbox-sdk";
import { agentos } from "@opencoredev/sandbox-sdk/agentos";

${fileWrite}

try {
  await using box = await createSandbox(${createArg});
  await box.files.write("main.cjs", code);
  const result = await box.run("node main.cjs"${runOptions});
  console.log(result.ok ? result.stdout : result.output);
} catch (error) {
  if (error instanceof SandboxError && error.code === "unsupported") {
    console.error("Provider rejected an option:", error.message);
  } else {
    throw error;
  }
}`;
  }

  const fileWrite =
    selection.fileMode === "workspace-secrets"
      ? `const code = "import os; print('sum=', sum(range(10)), 'secret=', os.environ.get('DEMO_TOKEN', ''))";`
      : `const code = "print(sum(range(10)))"; // untrusted code from your model`;

  return `import { createSandbox, SandboxError } from "@opencoredev/sandbox-sdk";
import { ${provider.factoryName} } from "${provider.importPath}";

${fileWrite}

try {
  await using box = await createSandbox(${createArg});
  await box.files.write("main.py", code);
  const result = await box.run("python3 main.py"${runOptions});
  console.log(result.ok ? result.stdout : result.output);
} catch (error) {
  if (error instanceof SandboxError && error.code === "unsupported") {
    console.error("Provider rejected an option:", error.message);
  } else {
    throw error;
  }
}`;
}
