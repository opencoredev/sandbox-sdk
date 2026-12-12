import { describe, vi } from "vitest";
import { tuist, type TuistOptions, type TuistPlatform } from "../src/providers/tuist/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.TUIST_TOKEN && process.env.TUIST_ACCOUNT);

/** TUIST_LIVE_PLATFORMS=linux,darwin picks the platforms to run. Default: both. */
const platforms = (process.env.TUIST_LIVE_PLATFORMS ?? "linux,darwin")
  .split(",")
  .filter((platform): platform is TuistPlatform => platform === "linux" || platform === "darwin");

if (credentials) vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const run = process.env.SANDBOX_TEST_RUN_ID ?? `tuist-${Date.now()}`;

// Every live sandbox carries this run's label and a 30-minute lifetime, after which Tuist pauses and
// archives it regardless.
function liveProvider(options: TuistOptions) {
  const provider = tuist(options);
  const create = provider.create;

  provider.create = (input) =>
    create({ timeoutMs: 1_800_000, ...input, labels: { ...input.labels, "live-run": run } });

  return provider;
}

for (const platform of platforms)
  describe.skipIf(!credentials)(`Tuist ${platform} live (billable)`, () => {
    runConformance(() => liveProvider({ platform }), {
      live: true,
      timeoutMs: 600_000,
      // Tuist serves exposed ports only from macOS sandboxes, and only to signed-in members.
      unsupported:
        platform === "linux"
          ? { previews: "Tuist exposes ports only on macOS sandboxes" }
          : {
              httpProbe:
                "Tuist's port URLs need a signed-in Tuist member; no plain HTTP client reaches them",
              fileModes: "The check reads modes with GNU stat -c; macOS ships BSD stat",
            },
    });
  });
