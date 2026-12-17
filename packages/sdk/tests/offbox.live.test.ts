import { describe, vi } from "vitest";
import { offbox } from "../src/providers/offbox/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.OFFBOX_TOKEN);

if (credentials) vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const run = process.env.SANDBOX_TEST_RUN_ID ?? `offbox-${Date.now()}`;

// Every live sandbox carries this run's label, so a sweep can find what a failed run left behind.
function liveProvider() {
  const provider = offbox();
  const create = provider.create;

  provider.create = (input) => create({ ...input, labels: { ...input.labels, live_run: run } });

  return provider;
}

// Creates billable machines, and snapshots that are deleted after, only with an Offbox API token.
// Offbox keeps snapshots until deleted, so the suite's snapshot expiry test skips itself.
describe.skipIf(!credentials)("Offbox live (billable)", () => {
  runConformance(() => liveProvider(), { live: true, timeoutMs: 180_000 });
});
