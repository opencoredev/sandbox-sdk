export interface Resources {
  cpu: number;
  memoryGiB: number;
  diskGiB: number;
}

export interface MachineTier {
  cpu: number;
  memoryGiB: number;
  hourly: number;
}

export interface Price {
  currency: "USD" | "EUR";
  cpuSecond: number;
  memoryGiBSecond: number;
  diskGiBSecond: number;
  freeDiskGiB: number;
  minimumSeconds: number;
  incrementSeconds: number;
  perSandbox: number;
  source: string;
  retrieved: string;
  notes: string;
  fixed: Resources | null;
  fixedHour: number | null;
  tiers: MachineTier[] | null;
  /**
   * How a request finds its tier: `cpu` (the default) needs the tier's exact vCPU count, `fit` bills
   * the cheapest tier that holds both the vCPUs and the memory (a custom shape on Offbox).
   */
  tierMatch?: "cpu" | "fit";
  offeredSizes: Pick<Resources, "cpu" | "memoryGiB">[] | null;
  /**
   * Billed on the requested allocation, so the guest's own view is never priced. `minimum` is the
   * request of a sandbox created without a size. `defaultBound` says how its price relates to the
   * bill: `lower` when usage above it is also billed (Modal's burst), `exact` when the default is a
   * fixed tier billed as such (Buddy's 2x4).
   */
  requestBilled: {
    minimum: Pick<Resources, "cpu" | "memoryGiB">;
    defaultBound: "exact" | "lower";
  } | null;
  /** Price multipliers for a pinned region: `broad` for one of `broadRegions`, `narrow` for any other. */
  regionMultiplier: { broad: number; narrow: number; broadRegions: readonly string[] } | null;
}

const base = {
  currency: "USD",
  minimumSeconds: 0,
  incrementSeconds: 1,
  perSandbox: 0,
  freeDiskGiB: 0,
  retrieved: "2026-10-21",
  fixed: null,
  fixedHour: null,
  tiers: null,
  offeredSizes: null,
  requestBilled: null,
  regionMultiplier: null,
} satisfies Partial<Price>;

/** Published prices, keyed by provider name. */
export interface PriceTable {
  readonly [provider: string]: Price;
}

export const pricing: PriceTable = {
  instabox: {
    ...base,
    cpuSecond: 0.004 / 3600,
    memoryGiBSecond: 0.00225 / 3600,
    diskGiBSecond: 0.00011 / 3600,
    // Paid plans include disk across all machines (Pro 200 GiB, Builder 1 TiB); each machine's
    // 20 GiB /data is counted as included, so estimates price compute only.
    freeDiskGiB: 20,
    retrieved: "2026-11-18",
    source: "https://instabox.sh/docs/account/pricing.md",
    offeredSizes: [
      { cpu: 2, memoryGiB: 4 },
      { cpu: 4, memoryGiB: 8 },
      { cpu: 8, memoryGiB: 16 },
      { cpu: 16, memoryGiB: 32 },
    ],
    notes:
      "Published usage rates: $0.004/vCPU-hour and $0.00225/GiB-hour of memory, per second while running (not while starting, paused or stopped). Paid plans include disk (Builder 1 TiB across machines), beyond that $0.08/GiB-month; each machine's 20 GiB /data is counted as included. Plan fee and monthly credits ($20 Pro, $100 Builder) and egress ($0.02/GiB beyond the plan's) excluded. Default agent-browser template is 4 vCPU / 8 GiB.",
  },
  maritime: {
    ...base,
    cpuSecond: 0.0055 / 3600,
    memoryGiBSecond: 0.00275 / 3600,
    diskGiBSecond: 0,
    retrieved: "2026-11-23",
    source: "https://maritime.sh/docs/billing",
    offeredSizes: [
      { cpu: 2, memoryGiB: 4 },
      { cpu: 4, memoryGiB: 8 },
      { cpu: 8, memoryGiB: 16 },
      { cpu: 16, memoryGiB: 32 },
    ],
    notes:
      "Published virtual machine rates: $0.0055/vCPU-hour and $0.00275/GiB-hour of memory, per second while running, no minimum, at any size from 1 to 16 vCPU and 1 to 64 GiB; disk is included while running (small 2/4 = $0.022/hour, medium 4/8 $0.044, large 8/16 $0.088, xlarge 16/32 $0.176). A paused (asleep) sandbox costs $0.08/GB-month of disk and no compute, which these estimates leave out. Plan fee and its equal monthly usage credit ($100 on Growth) excluded.",
  },
  microsandbox: {
    ...base,
    cpuSecond: 0.048 / 3600,
    memoryGiBSecond: 0.003 / 3600,
    diskGiBSecond: 0.0000625 / 3600,
    retrieved: "2026-11-24",
    source: "https://microsandbox.dev/pricing",
    notes:
      "Published Standard (dedicated CPU) rates: $0.048/vCPU-hour, $0.003/GiB-hour of memory and $0.0000625/GiB-hour of provisioned root disk, while running ($0.220/hour for 4 vCPU / 8 GiB / 64 GiB). A stopped sandbox stops CPU and memory billing but keeps billing its root disk until deleted; persistent volumes ($0.15/GiB-month), managed snapshots ($0.08/GiB-month), plan fees and credits excluded.",
  },
  "microsandbox-shared": {
    ...base,
    cpuSecond: 0.007 / 3600,
    memoryGiBSecond: 0.000375 / 3600,
    diskGiBSecond: 0.0000625 / 3600,
    retrieved: "2026-11-24",
    source: "https://microsandbox.dev/pricing",
    notes:
      "Published Shared (shared CPU, dedicated memory and disk) rates: $0.007/vCPU-hour, $0.000375/GiB-hour of memory and $0.0000625/GiB-hour of provisioned root disk, while running ($0.035/hour for 4 vCPU / 8 GiB / 64 GiB). A stopped sandbox keeps billing its root disk until deleted; persistent volumes, managed snapshots, plan fees and credits excluded.",
  },
  styne: {
    ...base,
    cpuSecond: 0,
    memoryGiBSecond: 0,
    diskGiBSecond: 0,
    tiers: [
      { cpu: 2, memoryGiB: 4, hourly: 0.016 },
      { cpu: 4, memoryGiB: 8, hourly: 0.032 },
      { cpu: 8, memoryGiB: 16, hourly: 0.064 },
      { cpu: 16, memoryGiB: 32, hourly: 0.128 },
    ],
    retrieved: "2026-11-23",
    source: "https://docs.styne.ai/billing",
    notes:
      "Published per-size rates from 2026-11-20 after the plan's included VM hours: small (2 vCPU, 4 GB) $0.016/hour, default (4, 8) $0.032, large (8, 16) $0.064, xlarge (16, 32) $0.128, metered per second while running; disk comes with the size; paused or sleeping VMs cost $0 and snapshot storage is $0 today. Estimates only: Styne has no per-sandbox billing API (GET /v1/run/usage is daily account totals). Plan fees ($20, $99, $499 a month) and their included hours excluded.",
  },
  buddy: {
    ...base,
    // $0.00024 per CPU-minute and $0.00024 per GB-minute of the tier, in one-minute increments.
    cpuSecond: 0.0144 / 3600,
    memoryGiBSecond: 0.0144 / 3600,
    diskGiBSecond: 0,
    minimumSeconds: 60,
    incrementSeconds: 60,
    retrieved: "2026-11-24",
    source: "https://buddy.works/pricing",
    // Buddy bills its native tier (2 vCPU + 4 GB for 2x4), checked on its Usage page on 2026-11-24.
    requestBilled: { minimum: { cpu: 2, memoryGiB: 4 }, defaultBound: "exact" },
    offeredSizes: Array.from({ length: 12 }, (_, i) => ({ cpu: i + 1, memoryGiB: (i + 1) * 2 })),
    notes:
      "Published Sandboxes rates: $0.00024/CPU-minute ($0.0144/vCPU-hour) and $0.00024/GB-minute ($0.0144/GB-hour) of the tier's memory, billed per started minute with a one-minute minimum (a 25-second 2x4 probe billed 2 CPU-minutes and 4 GB-minutes on 2026-11-24). Twelve fixed tiers, 1x2 to 12x24, 2 GB per vCPU and a 50 GB disk; the default is 2x4. Priced on the tier, not the guest: Buddy's GB are decimal, so a 2x4 guest shows 3814 MiB (3.73 GiB) and a 4x8 guest 7629 MiB (7.45 GiB), about 6.9% under the binary GiB the tier name suggests; that gap stays as an allocation caveat. Storage ($0.00011/GB-hour of used disk and snapshots, about $0.08/GB-month, not the 50 GB allocation) and the $29/month Pro plan are excluded. Buddy has no usage or billing API, so every Buddy figure is this estimate.",
  },
  agent37: {
    ...base,
    // Monthly rates metered per minute: the monthly price / 730 hours / 60.
    cpuSecond: 0.8 / 730 / 3600,
    memoryGiBSecond: 0.7 / 730 / 3600,
    diskGiBSecond: 0.09 / 730 / 3600,
    minimumSeconds: 60,
    incrementSeconds: 60,
    retrieved: "2026-11-28",
    source: "https://www.agent37.com/docs/agents-api/billing",
    offeredSizes: [
      { cpu: 2, memoryGiB: 4 },
      { cpu: 4, memoryGiB: 8 },
      { cpu: 4, memoryGiB: 16 },
      { cpu: 4, memoryGiB: 32 },
    ],
    notes:
      "Published default-instance rates: $0.80/vCPU-month, $0.70/GB-month of memory and $0.09/GB-month of disk, metered per minute (monthly / 730 hours / 60) while running or starting, stopping, restarting or updating; at each size's default disk, 2/4/4 GB is $4.76/month ($0.00652/hour) and 4/8/6 GB $9.34/month ($0.01279/hour). Billed in whole minutes: GET /v1/usage on 2026-11-28 showed short adapter-test instances at 109 and 213 micro-dollars per awake minute for 2/4 and 4/8. A stopped or sleeping instance, and each adapter snapshot (a stopped fork), bills its disk alone until deleted, which these estimates leave out. VM (2.5x) and Performance (4x) instance types are not used. No plan fee; the workspace runs on prepaid credit.",
  },
  superserve: {
    ...base,
    cpuSecond: 0.0504 / 3600,
    memoryGiBSecond: 0.0162 / 3600,
    diskGiBSecond: 0,
    retrieved: "2026-10-21",
    source: "https://www.superserve.ai/pricing",
    notes:
      "Published vCPU and GiB-hour rates converted to seconds. Credits excluded. One-second rounding assumed; snapshot storage, disk, transfer and any minimum charge excluded. Adapter default superserve/node-22 is 1 vCPU, 1 GiB RAM, 4 GiB disk; resources are template-owned. SDK runtime preparation is included in cold timing.",
  },
  e2b: {
    ...base,
    cpuSecond: 0.000014,
    memoryGiBSecond: 0.0000045,
    diskGiBSecond: 0,
    source: "https://e2b.dev/pricing",
    notes:
      "10 GiB Hobby / 20 GiB Pro included disk. Subscription excluded. Per-second billing; no separate creation fee listed.",
  },
  daytona: {
    ...base,
    cpuSecond: 0.0504 / 3600,
    memoryGiBSecond: 0.0162 / 3600,
    diskGiBSecond: 0.000108 / 3600,
    freeDiskGiB: 5,
    source: "https://www.daytona.io/pricing",
    notes:
      "Hourly published rates converted to seconds. Assumed one-second increment; minimum and creation fee not stated. Snapshot storage excluded.",
  },
  upstash: {
    ...base,
    cpuSecond: 0,
    // https://upstash.com/pricing/box: size table + engineer confirmation take
    // precedence over the contradictory FAQ example. These are per-box rates.
    tiers: [
      { cpu: 2, memoryGiB: 4, hourly: 0.1 },
      { cpu: 4, memoryGiB: 8, hourly: 0.2 },
      { cpu: 8, memoryGiB: 16, hourly: 0.4 },
    ],
    memoryGiBSecond: 0,
    diskGiBSecond: 0.1 / (30 * 86400),
    source: "https://upstash.com/pricing/box",
    notes:
      "PAYG ACTIVE CPU billing: Small $0.10, Medium $0.20, Large $0.40 per active box-hour; tier price × wall time is an upper-bound estimate, not metered usage. Disk allocated capacity is an upper bound for written data. 30-day month. No RAM fee listed. Increment/minimum unspecified.",
  },
  offbox: {
    ...base,
    cpuSecond: 0,
    memoryGiBSecond: 0,
    diskGiBSecond: 0,
    retrieved: "2026-12-15",
    source: "https://offbox.sh/docs/billing",
    // Offbox bills the machine's size, not what the guest reports; without a size it is standard.
    requestBilled: { minimum: { cpu: 2, memoryGiB: 8 }, defaultBound: "exact" },
    tierMatch: "fit",
    tiers: [
      { cpu: 1, memoryGiB: 4, hourly: 0.045 },
      { cpu: 2, memoryGiB: 8, hourly: 0.08 },
      { cpu: 4, memoryGiB: 16, hourly: 0.15 },
      { cpu: 8, memoryGiB: 32, hourly: 0.29 },
    ],
    offeredSizes: [
      { cpu: 1, memoryGiB: 4 },
      { cpu: 2, memoryGiB: 8 },
      { cpu: 4, memoryGiB: 16 },
      { cpu: 8, memoryGiB: 32 },
    ],
    notes:
      "Published per-size rates: small (1 vCPU, 4 GiB) $0.045/hour, standard (2, 8) $0.08, large (4, 16) $0.15, xlarge (8, 32) $0.29, billed per second while awake and nothing while asleep; each includes a 40 GB disk. A custom shape is billed as the smallest size it fits, so 4 vCPU / 8 GiB is billed as large. Estimates only: GET /v1/usage has the organisation's month, with no per-machine read. Plan fees ($20 Team, $100 Scale a month) and the usage they include are excluded.",
  },
  boat: {
    ...base,
    cpuSecond: 0,
    memoryGiBSecond: 0,
    diskGiBSecond: 0,
    perSandbox: 0,
    source: "https://docs.boat.dev/machines",
    fixed: { cpu: 4, memoryGiB: 8, diskGiB: 50 },
    fixedHour: 0.036,
    tiers: [
      { cpu: 2, memoryGiB: 4, hourly: 0.018 },
      { cpu: 4, memoryGiB: 8, hourly: 0.036 },
      { cpu: 8, memoryGiB: 16, hourly: 0.072 },
      { cpu: 16, memoryGiB: 32, hourly: 0.2 },
    ],
    notes:
      "Default VM $0.036/hour (4 vCPU, 8 GB, 50 GB). Flat rate for each size; Small, Large and Xlarge are also offered. $20 monthly minimum/packs excluded; billed per second.",
  },
  boxd: {
    ...base,
    currency: "EUR",
    // https://docs.boxd.sh/guides/resources: naming either dimension picks a shape.
    offeredSizes: [
      { cpu: 1, memoryGiB: 4 },
      { cpu: 2, memoryGiB: 8 },
      { cpu: 4, memoryGiB: 16 },
      { cpu: 8, memoryGiB: 32 },
    ],
    cpuSecond: 0.039 / 3600,
    memoryGiBSecond: 0.012 / 3600,
    diskGiBSecond: 0.00008 / 3600,
    source: "https://boxd.sh/pricing",
    notes:
      "EUR; RAM in use and written disk billed, so allocated resources are an upper bound. Metered per second, settled every 15 minutes (not a rounding increment). FX budget uses conservative 2 USD/EUR, not a market quote.",
  },
  freestyle: {
    ...base,
    cpuSecond: 0.04032 / 3600,
    memoryGiBSecond: 0.0129 / 3600,
    diskGiBSecond: 0.000086 / 3600,
    source: "https://www.freestyle.sh/pricing",
    notes:
      "Published overage rates, allowances/subscriptions excluded. $0.02/GB transfer excluded. Billing increment/minimum and creation fees unspecified; one-second estimate.",
  },
  baseten: {
    ...base,
    // Memory sets CPU: 2 GiB per vCPU up to 4 vCPUs (16 GiB gives 6, not 8). Files count against
    // memory, so the main suite has no disk; the realistic runs' workspace volume is priced as disk
    // at volume storage, $0.16 per GB-month over a 30-day month.
    offeredSizes: [
      { cpu: 1, memoryGiB: 2 },
      { cpu: 2, memoryGiB: 4 },
      { cpu: 4, memoryGiB: 8 },
    ],
    cpuSecond: 0.0655 / 3600,
    memoryGiBSecond: 0.0211 / 3600,
    diskGiBSecond: 0.16 / (30 * 24 * 3600),
    source: "https://www.baseten.co/pricing/",
    notes:
      "Published Sandboxes runtime rates ($0.0655/vCPU-hour, $0.0211/GB RAM-hour), priced on the allocation. Billing increment and minimum not stated; one-second estimate. Free promotional period excluded. Realistic build runs mount an 8 GiB volume (fix-and-test mounts none), priced at $0.16/GB-month for the sandbox's lifetime. Snapshots and stored images not used.",
  },
  beam: {
    ...base,
    // Sandboxes bill CPU and memory per millisecond while running, at the workspace's CPU tier.
    // New workspaces default to Performance (dedicated vCPUs); the bench's workspace is on it.
    // Sandbox disk is not billed.
    cpuSecond: 0.05 / 3600,
    memoryGiBSecond: 0.01 / 3600,
    diskGiBSecond: 0,
    incrementSeconds: 0.001,
    retrieved: "2026-11-18",
    source: "https://www.beam.cloud/pricing",
    notes:
      "Published Sandboxes rates on the Performance tier, the default ($0.05/vCPU-hour, $0.01/GiB RAM-hour), priced on the allocation and billed per millisecond while running (2026-11-18). Shared ($0.011, $0.0055) and Spot ($0.0063, $0.00135) tiers are cheaper and not used. Disk not billed. The snapshot tests did not run: Beam has no API to delete a memory snapshot. Credits excluded.",
  },
  archil: {
    ...base,
    // Compute bills the allocation while the sandbox runs, sampled each minute; stopped and paused
    // sandboxes accrue none. Disk data is billed as storage ($0.20/GiB-month active), not here.
    cpuSecond: 0.055 / 3600,
    memoryGiBSecond: 0.02 / 3600,
    diskGiBSecond: 0,
    retrieved: "2026-11-21",
    source: "https://docs.archil.com/administration/billing.md",
    notes:
      "Published sandbox rates ($0.055/vCPU-hour, $0.020/GiB RAM-hour), priced on the allocation while running (2026-11-21). Compute is sampled each minute; the billing increment and minimum are not stated, so this is a one-second estimate. Paused and stopped sandboxes accrue no compute. The root disk's data is billed as storage ($0.20/GiB-month active) and egress at $0.07/GB; neither is priced. No per-start fee stated. Plan minimums (Developer $10/month, Team $500/month) and credits excluded. The snapshot tests did not run: the adapter has no snapshot.",
  },
  tenki: {
    ...base,
    cpuSecond: 0.000014,
    memoryGiBSecond: 0.0000045,
    diskGiBSecond: 0.00000003,
    freeDiskGiB: 5,
    source: "https://luxor.ai/pricing",
    notes:
      "Per-second, no minimum. Separate persistent storage $0.000000076/GiB-second excluded. Credits excluded.",
  },
  modal: {
    ...base,
    // Sandbox rates, three times the Function rates: sandboxes are billed as non-preemptible.
    cpuSecond: 0.00003942,
    memoryGiBSecond: 0.00000667,
    diskGiBSecond: 0,
    retrieved: "2026-11-09",
    source: "https://modal.com/pricing",
    requestBilled: { minimum: { cpu: 0.125, memoryGiB: 0.125 }, defaultBound: "lower" },
    // https://modal.com/docs/guide/region-selection
    regionMultiplier: { broad: 1.15, narrow: 1.75, broadRegions: ["us", "eu", "ap"] },
    notes:
      "Sandbox rates ($0.1419 per CPU-hour, $0.024 per GiB-hour; one Modal CPU is a physical core). Billed per second on max(request, usage), minimum request 0.125 CPU. Priced on the requested allocation, never on the guest's MemTotal, which shows the host's memory without a size. A sized sandbox pins request = limit, so its estimate is exact. The default track (0.125 CPU, 128 MiB request) bursts into spare host capacity and that usage is billed too, so its estimate is a lower bound. A pinned region adds 1.15x (broad, such as us) or 1.75x (narrow, such as us-east). No disk charge or creation fee listed; plan credits excluded.",
  },
  vercel: {
    ...base,
    // https://vercel.com/docs/sandbox/pricing (updated 2026-09-10), Pro, iad1. Active CPU is CPU time
    // summed over vCPUs, so pricing the whole allocation is an upper bound; memory is the allocation.
    cpuSecond: 0.128 / 3600,
    memoryGiBSecond: 0.0212 / 3600,
    diskGiBSecond: 0,
    perSandbox: 0.6 / 1_000_000,
    // "Billed in 1 minute minimum increments" (memory): read as whole minutes, the dearer reading.
    minimumSeconds: 60,
    incrementSeconds: 60,
    retrieved: "2026-11-09",
    offeredSizes: [1, 2, 4, 6, 8].map((cpu) => ({ cpu, memoryGiB: cpu * 2 })),
    source: "https://vercel.com/docs/sandbox/pricing",
    notes:
      "Pro, iad1: active CPU $0.128 per vCPU-hour of CPU time (I/O wait not billed), memory $0.0212 per GB-hour of wall time in one-minute minimum increments, $0.60 per million creations. Vercel's docs leave rounding after the first minute open; we charge whole minutes, the dearer reading. Metered: the bench stops each sandbox to read Vercel's meter before deleting it, so the meter includes the stop's disk snapshot (about 3% in one probe; approximate, not corrected per task). Hourly assumes every vCPU busy. Data transfer is priced from the meter's byte counters ($0.15/GB, ingress plus egress), not here. Pro's $20 credit and snapshot storage excluded.",
  },
  local: {
    ...base,
    cpuSecond: 0,
    memoryGiBSecond: 0,
    diskGiBSecond: 0,
    source: "https://www.docker.com/products/docker-engine/",
    notes:
      "Reference baseline only: host hardware, power, network and administration cost excluded; zero marginal provider charge.",
  },
};

/** The price multiplier for a pinned region. Modal charges a list mixing broad and narrow regions at the smaller one. */
export function regionMultiplier(provider: string, region: string | null | undefined): number {
  const multiplier = pricing[provider]?.regionMultiplier;

  if (!multiplier || !region?.trim()) return 1;

  return Math.min(
    ...region
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) =>
        multiplier.broadRegions.includes(entry) ? multiplier.broad : multiplier.narrow,
      ),
  );
}

/** Compute only; measured RAM can be lower than a tier's provisioned RAM. */
export function computeHourly(p: Price, r: Pick<Resources, "cpu" | "memoryGiB">): number | null {
  if (p.tiers && p.tierMatch === "fit")
    return (
      p.tiers
        .filter((t) => r.cpu <= t.cpu && r.memoryGiB <= t.memoryGiB)
        .sort((a, b) => a.hourly - b.hourly)[0]?.hourly ?? null
    );

  if (p.tiers)
    return p.tiers.find((t) => t.cpu === r.cpu && r.memoryGiB <= t.memoryGiB)?.hourly ?? null;

  if (p.fixed) return p.fixedHour;

  return (r.cpu * p.cpuSecond + r.memoryGiB * p.memoryGiBSecond) * 3600;
}

/** Exact offered allocation for a like-for-like comparison, without disk. */
export function priceAtSize(
  provider: string,
  r: Pick<Resources, "cpu" | "memoryGiB">,
): number | null {
  const p = pricing[provider];

  if (!p) return null;
  const offered = p.tiers ?? p.offeredSizes ?? (p.fixed ? [p.fixed] : null);

  if (offered && !offered.some((t) => t.cpu === r.cpu && t.memoryGiB === r.memoryGiB)) return null;

  return computeHourly(p, r);
}

// Provisioned sizes of the templates actually benchmarked, not kernel-usable
// RAM. Luxor does not document its default, so it stays measured.
interface ComputeTable {
  readonly [provider: string]: Pick<Resources, "cpu" | "memoryGiB">;
}

export const defaultCompute: ComputeTable = {
  e2b: { cpu: 2, memoryGiB: 0.5 },
  daytona: { cpu: 1, memoryGiB: 1 },
  upstash: { cpu: 2, memoryGiB: 4 },
  boat: { cpu: 4, memoryGiB: 8 },
  offbox: { cpu: 2, memoryGiB: 8 },
  boxd: { cpu: 2, memoryGiB: 8 },
  freestyle: { cpu: 4, memoryGiB: 8 },
  superserve: { cpu: 1, memoryGiB: 1 },
  vercel: { cpu: 2, memoryGiB: 4 },
  baseten: { cpu: 2, memoryGiB: 4 },
  instabox: { cpu: 4, memoryGiB: 8 },
  // Maritime's default size, small.
  maritime: { cpu: 2, memoryGiB: 4 },
  // Styne's base template: the default size, 4 vCPU / 8 GiB.
  styne: { cpu: 4, memoryGiB: 8 },
  // Buddy's default tier, 2x4: 2 vCPU and 4 decimal GB.
  buddy: { cpu: 2, memoryGiB: 4 },
  // Agent 37's default size, 2 vCPU / 4 GB.
  agent37: { cpu: 2, memoryGiB: 4 },
  // Beam's TypeScript SDK default: 1 CPU, 128 MiB.
  beam: { cpu: 1, memoryGiB: 0.125 },
  // Archil's default: 1 vCPU, 2048 MiB.
  archil: { cpu: 1, memoryGiB: 2 },
  // Microsandbox Cloud's create defaults (CloudSandboxComputeResources): 1 vCPU, 512 MiB.
  microsandbox: { cpu: 1, memoryGiB: 0.5 },
  "microsandbox-shared": { cpu: 1, memoryGiB: 0.5 },
};

export function estimateCost(
  provider: string,
  durationMs: number,
  resources: Resources | null,
  region: string | null = null,
): number | null {
  const p = pricing[provider];

  if (!p) return null;

  if (provider === "local") return 0;
  const r = p.fixed ?? resources;

  if (!r) return null;

  const seconds = Math.max(
    p.minimumSeconds,
    Math.ceil(durationMs / 1000 / p.incrementSeconds) * p.incrementSeconds,
  );

  const compute = computeHourly(p, r);

  if (compute === null) return null;

  return (
    seconds *
      (compute / 3600 + Math.max(0, r.diskGiB - p.freeDiskGiB) * p.diskGiBSecond) *
      regionMultiplier(provider, region) +
    p.perSandbox
  );
}

// Conservative allocation for iterations without a fingerprint (e.g. a failed create).
export const fallbackResources: Resources = { cpu: 8, memoryGiB: 16, diskGiB: 100 };

/** Budget charge for one finished iteration: measured duration at observed, previously observed, or conservative resources. */
export function settledBudgetUSD(
  provider: string,
  durationMs: number,
  observed: Resources | null,
  previous: Resources | null,
): number | null {
  const cost = estimateCost(provider, durationMs, observed ?? previous ?? fallbackResources);

  return cost === null ? null : budgetUSD(provider, cost);
}

export function budgetUSD(provider: string, cost: number) {
  return cost * (pricing[provider]?.currency === "EUR" ? 2 : 1);
}
