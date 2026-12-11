import { describe, vi } from "vitest";
import { bead } from "../src/providers/bead/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.BEAD_API_KEY);

if (credentials) vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// Creates billable machines only when given BEAD_API_KEY. Every one carries this run's label.
function liveProvider() {
  const provider = bead();
  const create = provider.create;
  provider.create = (input) =>
    create({
      ...input,
      labels: {
        ...input.labels,
        "live-run": process.env.SANDBOX_TEST_RUN_ID ?? "bead-conformance",
      },
    });

  return provider;
}

describe.skipIf(!credentials)("bead live (billable)", () => {
  // bead keeps a snapshot until it is deleted, so an expiry is refused.
  runConformance(() => liveProvider(), { live: true, snapshotExpiry: "refused" });
});
