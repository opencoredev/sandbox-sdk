import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import { balancedShards } from "../packages/sdk/tests/balanced-shards.ts";
import durations from "./tests/durations.json" with { type: "json" };

export default defineConfig({
  test: {
    sequence: { sequencer: balancedShards(BaseSequencer, durations) },
  },
});
