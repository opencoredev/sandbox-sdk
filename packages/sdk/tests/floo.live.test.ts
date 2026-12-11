import { describe, vi } from "vitest";
import { floo, type FlooOptions } from "../src/providers/floo/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.FLOO_KEY || process.env.FLOO_API_KEY);

// No Floo request or sandbox creation without credentials.
if (credentials) vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const run = process.env.SANDBOX_TEST_RUN_ID ?? `floo-${Date.now()}`;

// Every live sandbox lives in one App and carries this run's label, so leftovers are findable.
function liveProvider(options: FlooOptions = {}) {
  const provider = floo({ app: "sandbox-sdk-conformance", timeoutMs: 600_000, ...options });
  const create = provider.create;
  provider.create = (input) => create({ ...input, labels: { ...input.labels, "live-run": run } });

  return provider;
}

describe.skipIf(!credentials)("Floo live (billable)", { timeout: 180_000 }, () => {
  runConformance(() => liveProvider(), { live: true, ports: [3000], snapshotExpiry: "honored" });
});
