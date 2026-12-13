import { parseArgs } from "node:util";
import { z } from "zod";
import { checkScenarioPlan } from "./scenarios.js";

const integer = z.coerce.number().int().positive();

const overrides = z
  .string()
  .default("")
  .transform((value) =>
    Object.fromEntries(
      value
        .split(",")
        .filter(Boolean)
        .map((entry) => {
          const [name, raw] = entry.split("=");

          if (!name || !raw || !/^[a-z][a-z0-9-]*$/.test(name))
            throw new Error("Expected provider=number");

          return [name, z.coerce.number().nonnegative().finite().parse(raw)];
        }),
    ),
  );

export const trackSchema = z.enum(["default", "same-spec"]);

const sizePresetSchema = z.enum(["small", "medium", "large"]);

const customSizeSchema = z.object({
  cpu: z.number().positive().finite(),
  memoryMb: z.number().int().positive(),
  diskGb: z.number().positive().finite().optional(),
});

export const sizeSchema = z.union([sizePresetSchema, customSizeSchema]);

export type Size = z.infer<typeof sizeSchema>;

type SizePreset = z.infer<typeof sizePresetSchema>;

type CustomSize = z.infer<typeof customSizeSchema>;

export function isSizePreset(size: Size): size is SizePreset {
  return typeof size === "string";
}

/** `--size` takes a preset name or `cpu:memoryMb[:diskGb]`. */
function sizeInput(raw: string) {
  const parts = raw.split(":");

  if (parts.length === 1) return raw;

  if (parts.length > 3) return null;

  const size: CustomSize = { cpu: Number(parts[0]), memoryMb: Number(parts[1]) };

  if (parts[2] !== undefined) size.diskGb = Number(parts[2]);

  return size;
}

const assignments = (value: string[]): Record<string, string> =>
  Object.fromEntries(
    value.map((entry) => {
      const match = /^([a-z][a-z0-9-]*)=(.+)$/.exec(entry);

      if (!match) throw new Error("Expected provider=value");

      return z.tuple([z.string(), z.string()]).parse([match[1], match[2]]);
    }),
  );

/**
 * Providers with no disk size option, by the reason. A size with a disk is refused here, before
 * anything runs, so it is reported as unsupported rather than recorded as failed creates.
 */
const noDiskSize: ReadonlyMap<string, string> = new Map([
  ["archil", "Archil sandboxes have no disk size option (the root disk is fixed)"],
  ["tesser", "tesser boxes have no disk size option (every size has a 40 GB disk)"],
]);

const sizes = z
  .array(z.string())
  .default([])
  .transform((value) =>
    Object.fromEntries(
      Object.entries(assignments(value)).map(([name, raw]) => {
        if (!raw) throw new Error("Expected provider=size");
        const size = sizeSchema.parse(sizeInput(raw));
        const noDisk = noDiskSize.get(name);

        if (noDisk && !isSizePreset(size) && size.diskGb !== undefined)
          throw new Error(`${noDisk}; pass ${name}=cpu:memoryMb`);

        return [name, size];
      }),
    ),
  );

/** Native products a provider can run on, chosen with --product provider=name. */
interface ProductTable {
  readonly [provider: string]: readonly [string, ...string[]];
}

export const products: ProductTable = {
  upstash: ["box", "ephemeral"],
};

const productAssignments = z
  .array(z.string())
  .default([])
  .transform((value) =>
    Object.fromEntries(
      Object.entries(assignments(value)).map(([name, product]) => {
        const allowed = products[name];

        if (!allowed?.includes(product))
          throw new Error(
            `${name} has no ${product} product${allowed ? `; choose ${allowed.join(" or ")}` : ""}`,
          );

        return [name, product];
      }),
    ),
  );

const schema = z.object({
  track: trackSchema.default("default"),
  size: sizes,
  template: z.array(z.string()).default([]).transform(assignments),
  product: productAssignments,
  providers: z
    .string()
    .default("local,e2b,daytona,upstash,boat,boxd,freestyle,tenki,superserve,railway,vercel,modal")
    .transform((v) => [...new Set(v.split(","))])
    .pipe(z.array(z.string().regex(/^[a-z][a-z0-9-]*$/))),
  runs: integer.default(2),
  "workload-runs": integer.optional(),
  "cost-runs": integer.default(10),
  concurrency: integer.max(32).default(4),
  "provider-concurrency": integer.max(32).default(1),
  "timeout-ms": integer.max(900000).default(180000),
  // How long a resource this run created or admitted may take to appear in
  // provider.list with its labels; adapters can return before listings catch up.
  // boxd's list fails whole while any account machine is mid-destroy, so other
  // suites' churn can hide an owned box for tens of seconds.
  "ownership-visibility-ms": integer.max(300000).default(120000),
  seed: z.coerce.number().int().default(45),
  "max-sandboxes": integer.default(100),
  "max-dollars": z.coerce.number().positive().finite().default(5),
  "provider-max-sandboxes": overrides,
  "provider-max-dollars": overrides,
  // Hard sandbox lifetime per provider, for factories that take one (Modal); see lifetime.ts.
  "lifetime-ms": overrides,
  // Providers whose sandboxes go to one App per iteration, so a per-App billing report prices
  // each iteration on its own (Modal; see modal-apps.ts). Each iteration creates one App.
  "app-per-attempt": z
    .string()
    .default("")
    .transform((v) => [...new Set(v.split(",").filter(Boolean))])
    .pipe(z.array(z.enum(["modal"]))),
  "account-limits": overrides,
  "burst-cohorts": integer.max(100).default(3),
  // Survival cohorts: every member must answer a heartbeat every interval through the window.
  "survival-window-ms": integer.max(3_600_000).default(300_000),
  "survival-heartbeat-ms": integer.min(1000).default(15_000),
  bursts: z
    .string()
    .default("3")
    .transform((v) => (v ? v.split(",").map((n) => integer.max(50).parse(n)) : [])),
  "omit-network-download": z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  scenarios: z
    .string()
    .default("all")
    .transform((v) => v.split(",")),
  out: z.string().default("results/v2"),
  run: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,100}$/)
    .default(`sbx45-${Date.now()}`),
  // Start even when --out holds another run's journal with entries, overwriting it.
  force: z.boolean().default(false),
});

export type ConfigV2 = z.infer<typeof schema>;

const repeatable = new Set(["size", "template", "product"]);
const flags = new Set(["force"]);

type ArgOption = { type: "string"; multiple?: boolean } | { type: "boolean" };

function argOption(key: string): ArgOption {
  if (flags.has(key)) return { type: "boolean" };

  return repeatable.has(key) ? { type: "string", multiple: true } : { type: "string" };
}

export function parseV2(args: string[]) {
  const options: Record<string, ArgOption> = Object.fromEntries(
    Object.keys(schema.shape).map((key) => [key, argOption(key)]),
  );

  const config = schema.parse(parseArgs({ args, options, strict: true }).values);

  if (config["survival-heartbeat-ms"] > config["survival-window-ms"])
    throw new Error("--survival-heartbeat-ms must not exceed --survival-window-ms");

  // The window always ends with a heartbeat (`heartbeatOffsets`). With a remainder, that slot
  // falls less than an interval after the one before it, so a reply on time to that one can
  // leave the final slot busy and the member without a verdict.
  if (config["survival-window-ms"] % config["survival-heartbeat-ms"] !== 0)
    throw new Error("--survival-window-ms must be a whole multiple of --survival-heartbeat-ms");

  checkScenarioPlan(config.scenarios, config.bursts);

  if (config.scenarios.includes("cost") && config.scenarios.length !== 1)
    throw new Error("The cost suite must run alone (--scenarios cost)");

  if (
    config.scenarios.includes("cost") &&
    config.providers.includes("boat") &&
    config["cost-runs"] > 10
  )
    throw new Error(
      "Boat cost suite allows at most 10 tasks per quota window; split collections into scheduled windows",
    );

  return config;
}
