import { describe, vi } from "vitest";
import { tesser } from "../src/providers/tesser/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.TESSER_TOKEN && process.env.TESSER_ORG);

if (credentials) vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const run = process.env.SANDBOX_TEST_RUN_ID ?? `tesser-${Date.now()}`;

// Every live sandbox carries this run's label, so a sweep can find what a failed run left behind.
function liveProvider() {
  const provider = tesser();
  const create = provider.create;

  provider.create = (input) => create({ ...input, labels: { ...input.labels, live_run: run } });

  return provider;
}

describe.skipIf(!credentials)("tesser live (billable)", () => {
  runConformance(() => liveProvider(), {
    live: true,
    timeoutMs: 600_000,
    snapshotExpiry: "refused",
  });
});
