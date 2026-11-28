/**
 * Confirmed stops (`stops.jsonl`) in a run's output directory: when a destroy returned after the
 * adapter reported the sandbox stopped (Modal's `onDestroy`). Billing settles a Modal App's charge
 * only after its sandbox's confirmed stop. Destroy rows carry it in their phases; deletions outside
 * a timed row (cleanup, recovery, the realistic harness) journal it here. Agent 37 instances, its
 * snapshot forks included, journal here when they are seen gone ({@link recordGone}).
 */
import { appendFile, readFile } from "node:fs/promises";
import { z } from "zod";
import { isMissingFile } from "./files.js";
import { destroyTimings } from "./providers.js";

export const stopJournalFile = "stops.jsonl";

const stopSchema = z.object({
  provider: z.string(),
  sandboxId: z.string(),
  /** When destroy returned after Modal reported the stop: an upper bound on the stop. */
  confirmedStopAt: z.iso.datetime(),
  requestMs: z.number().nullable(),
  /** Null for a stop the bench observed itself rather than one the adapter timed. */
  stoppedMs: z.number().nullable(),
  /** The source of a snapshot that is an instance of its own (Agent 37's forks), billed on its own ID. */
  snapshotOf: z.string().optional(),
});

/** Each sandbox's confirmed stop, keyed `provider/sandboxId`; the latest wins. */
export async function readStops(path: string): Promise<Map<string, string>> {
  const stops = new Map<string, string>();

  for (const line of await lines(path)) {
    const stop = stopSchema.parse(JSON.parse(line));
    stops.set(`${stop.provider}/${stop.sandboxId}`, stop.confirmedStopAt);
  }

  return stops;
}

/** The snapshots the stop journal names (Agent 37's forks), each by provider and ID. */
export async function readSnapshotStops(
  path: string,
): Promise<{ provider: string; sandboxId: string }[]> {
  return (await lines(path)).flatMap((line) => {
    const stop = stopSchema.parse(JSON.parse(line));

    return stop.snapshotOf === undefined
      ? []
      : [{ provider: stop.provider, sandboxId: stop.sandboxId }];
  });
}

/**
 * Journal when the bench saw an instance gone (a lookup found it absent, or its delete was accepted),
 * for a provider that meters each instance until then (Agent 37), so billing knows which days to read
 * and when they settle. A snapshot that is an instance of its own names its source.
 */
export async function recordGone({
  path,
  provider,
  sandboxId,
  snapshotOf,
  now = Date.now,
}: {
  path: string;
  provider: string;
  sandboxId: string;
  snapshotOf?: string;
  now?: () => number;
}): Promise<void> {
  const stop: z.infer<typeof stopSchema> = {
    provider,
    sandboxId,
    confirmedStopAt: new Date(now()).toISOString(),
    requestMs: null,
    stoppedMs: null,
  };

  if (snapshotOf !== undefined) stop.snapshotOf = snapshotOf;

  await appendFile(path, JSON.stringify(stop) + "\n");
}

/**
 * Journal a sandbox's confirmed stop once its destroy has returned, when the adapter reported one
 * (Modal). Called from both the attempt's deletion and the recovery sweep's.
 */
export async function recordStop({
  path,
  provider,
  sandboxId,
  now = Date.now,
}: {
  path: string;
  provider: string;
  sandboxId: string;
  now?: () => number;
}): Promise<void> {
  const timing = destroyTimings.get(`${provider}/${sandboxId}`);
  destroyTimings.delete(`${provider}/${sandboxId}`);

  if (!timing || timing.stoppedMs === null) return;

  const stop: z.infer<typeof stopSchema> = {
    provider,
    sandboxId,
    confirmedStopAt: new Date(now()).toISOString(),
    requestMs: timing.requestMs,
    stoppedMs: timing.stoppedMs,
  };

  await appendFile(path, JSON.stringify(stop) + "\n");
}

async function lines(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8")).split("\n").filter((line) => line.trim());
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}
