import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { agent37 } from "@opencoredev/sandbox-sdk/agent37";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { agent37Call } from "../src/agent37-raw.js";
import { requestedSize } from "../src/allocation.js";
import { collectBilling } from "../src/billing.js";
import {
  agent37UsageQuery,
  BillingHttpError,
  collectProvider,
  decodeAgent37,
  type Agent37Usage,
} from "../src/billing/providers.js";
import { readRun } from "../src/billing/input.js";
import { credentialedEndpoint, fingerprintOf } from "../src/connections.js";
import { agent37AwakeMemoryGiB, lookupSandbox } from "../src/existence.js";
import { labelOnlyReason } from "../src/ownership.js";
import { reapRun } from "../src/recovery.js";
import { accountCap, accountRoom } from "../src/scenarios.js";
import {
  snapshotCleaner,
  snapshotsFromSource,
  UnresolvedAgent37Save,
  type Agent37Save,
} from "../src/snapshots.js";
import { recordGone, stopJournalFile } from "../src/stops.js";
import { parseV2 } from "../src/v2-config.js";
import { bound, boundFake } from "./native-fakes.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const key = "sk_live_testkey0123456789";

/** The adapter as `loadProvider` builds and binds it, on a test key. */
function provider() {
  vi.stubEnv("AGENT37_API_KEY", key);
  vi.stubEnv("AGENT37_API_URL", undefined);

  return bound(agent37());
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "agent37-review-"));

  dirs.push(dir);

  return dir;
}

const startedAt = "2026-11-28T10:00:00.000Z";
const save: Agent37Save = { startedAt, timeoutMs: 120_000 };
const at = (offsetMs: number) => (Date.parse(startedAt) + offsetMs) / 1000;

/**
 * An instance as Agent 37 lists it: a fork the adapter made is named and marked with its source. A
 * bare native fork of it inherits both, so only its ID tells them apart.
 */
const fork = (
  id: string,
  overrides: { name?: string | null; created?: number; status?: string; source?: string } = {},
) => ({
  id,
  status: overrides.status ?? "stopped",
  name: overrides.name === undefined ? "sandbox-sdk-snapshot" : overrides.name,
  created: overrides.created ?? at(5_000),
  metadata: { sandbox_sdk_snapshot: overrides.source ?? "src", sandbox_sdk_alloc: "a" },
});

/**
 * Agent 37's control plane: every listing answers `listed`, each instance answers its own read and a
 * DELETE removes it. Any other ID `labelsOf` answers for reads running, made by the SDK: those labels
 * with the adapter's allocation marker and its own ID as its stamp; else `404 not_found`. Returns
 * every call.
 */
function fakeApi(
  listed: ReturnType<typeof fork>[],
  labelsOf: (id: string) => Promise<Record<string, string> | undefined> = async () => undefined,
) {
  const calls: string[] = [];
  const live = new Map(listed.map((instance) => [instance.id, instance]));

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    calls.push(`${method} ${url.pathname}`);

    if (url.pathname === "/v1/instances" && method === "GET")
      return Response.json({ data: [...live.values()] });

    const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    const instance = live.get(id);

    const labels =
      url.pathname.startsWith("/v1/instances/") && !instance ? await labelsOf(id) : undefined;

    if (labels !== undefined)
      return Response.json({
        id,
        status: "running",
        metadata: { ...labels, sandbox_sdk_alloc: "a", sandbox_sdk_id: id },
      });

    if (!url.pathname.startsWith("/v1/instances/") || !instance)
      return Response.json({ error: { code: "not_found" } }, { status: 404 });

    if (method === "DELETE") {
      live.delete(id);

      return Response.json({ id, deleted: true });
    }

    return Response.json(instance);
  });

  return { calls, live };
}

const deletesIn = (calls: string[]) => calls.filter((call) => call.startsWith("DELETE"));

const reviewSchema = z.looseObject({
  cleanupReview: z
    .array(z.looseObject({ id: z.string(), kind: z.string(), reason: z.string() }))
    .default([]),
});

const journalSchema = z.looseObject({
  resources: z.array(z.looseObject({ id: z.string(), kind: z.string() })),
});

const stopSchema = z.looseObject({ sandboxId: z.string(), snapshotOf: z.string().optional() });

/** The instances a run's stop journal names, each with the source it is a snapshot of. */
async function stopsIn(out: string) {
  const text = await readFile(join(out, stopJournalFile), "utf8").catch(() => "");

  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => stopSchema.parse(JSON.parse(line)))
    .map((stop) => [stop.sandboxId, stop.snapshotOf ?? null]);
}

const snapshotProof = (sourceId: string, runLabel: string) => ({
  sourceId,
  runLabel,
  sdkLabel: "1",
  verifiedAt: new Date().toISOString(),
});

describe("Agent 37 snapshot forks are deleted only by their answered ID", () => {
  const listed = [
    fork("mine"),
    // A bare native fork of the snapshot, made later: it inherits the name and metadata.
    fork("bare-fork", { created: at(3_600_000) }),
    fork("early", { created: at(-120_000) }),
    fork("renamed", { name: "my fork" }),
    fork("other-source", { source: "other" }),
    // A bare native fork made inside the save's window matches every field but the ID.
    fork("look-alike", { created: at(10_000) }),
  ];

  it("finds and deletes only the fork the SDK answered with, never a look-alike", async () => {
    const p = provider();
    const { calls } = fakeApi(listed);
    const answered = { ...save, snapshotId: "mine" };

    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, answered),
    ).resolves.toEqual([{ id: "mine" }]);

    const clean = await snapshotCleaner("agent37", p, "src", undefined, () => answered);

    for (const id of ["bare-fork", "early", "renamed", "other-source", "look-alike"])
      await expect(clean(id)).rejects.toThrow(/no deletion attempted/);

    await clean("mine");
    expect(deletesIn(calls)).toEqual(["DELETE /v1/instances/mine"]);
  });

  it("never deletes an answered fork whose SDK stamp names another instance", async () => {
    const p = provider();

    const stamped = {
      ...fork("mine"),
      metadata: { ...fork("mine").metadata, sandbox_sdk_id: "src" },
    };

    const { calls } = fakeApi([stamped]);
    const answered = { ...save, snapshotId: "mine" };

    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, answered),
    ).resolves.toEqual([]);

    const clean = await snapshotCleaner("agent37", p, "src", undefined, () => answered);

    await expect(clean("mine")).rejects.toThrow(/no deletion attempted/);
    expect(deletesIn(calls)).toEqual([]);
  });

  it("finds and deletes an answered fork created after the save's timeout", async () => {
    const p = provider();
    const { calls } = fakeApi([fork("late", { created: at(save.timeoutMs + 60_000) })]);
    const answered = { ...save, snapshotId: "late" };

    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, answered),
    ).resolves.toEqual([{ id: "late" }]);

    const clean = await snapshotCleaner("agent37", p, "src", undefined, () => answered);

    await clean("late");
    expect(deletesIn(calls)).toEqual(["DELETE /v1/instances/late"]);
  });

  it("adopts and deletes nothing when the save's answer was lost, even a single exact match", async () => {
    const p = provider();
    const { calls } = fakeApi([fork("mine"), fork("bare-fork", { created: at(3_600_000) })]);
    const lost = snapshotsFromSource("agent37", p, "src", [], undefined, save);

    await expect(lost).rejects.toBeInstanceOf(UnresolvedAgent37Save);
    await expect(lost).rejects.toMatchObject({ candidates: ["mine"] });

    const clean = await snapshotCleaner("agent37", p, "src", undefined, () => save);

    await expect(clean("mine")).rejects.toThrow(/no deletion attempted/);
    await expect(snapshotsFromSource("agent37", p, "src")).resolves.toEqual([]);
    expect(deletesIn(calls)).toEqual([]);
  });
});

describe("Agent 37 reap of a journaled save", () => {
  /** Reaps a run whose journal holds one Agent 37 source and its save, against a fake API. */
  async function reap(journaledSave: Agent37Save, listed: ReturnType<typeof fork>[]) {
    const out = await scratch();
    const p = provider();
    const { calls, live } = fakeApi(listed);

    await writeFile(
      join(out, "ownership.json"),
      JSON.stringify({
        runId: "test",
        connectionFingerprints: { agent37: await fingerprintOf(p) },
        resources: [
          {
            provider: "agent37",
            id: "src",
            kind: "snapshot-source",
            parent: null,
            snapshotProof: snapshotProof("src", "test"),
            agent37Save: journaledSave,
          },
        ],
      }),
    );

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const unresolved = await reapRun(
      [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
      parseV2(["--providers", "agent37", "--run", "test", "--out", out]),
      (s) => s,
    );

    const journal = journalSchema.parse(
      JSON.parse(await readFile(join(out, "ownership.json"), "utf8")),
    );

    const results = reviewSchema.parse(
      JSON.parse(await readFile(join(out, "results.json"), "utf8").catch(() => "{}")),
    );

    return { out, deletes: deletesIn(calls), live, unresolved, journal, results };
  }

  it("keeps the source journaled and each candidate under review when the answer was lost", async () => {
    const { deletes, unresolved, journal, results } = await reap(save, [fork("one")]);

    expect(deletes).toEqual([]);
    expect(unresolved).toBe(true);
    expect(journal.resources.map((r) => [r.kind, r.id])).toContainEqual(["snapshot-source", "src"]);
    expect(results.cleanupReview.map((r) => [r.kind, r.id])).toEqual(
      expect.arrayContaining([
        ["snapshot-source", "src"],
        ["snapshot", "one"],
      ]),
    );
  });

  it("deletes the answered fork, journals its stop with its source, and forgets it", async () => {
    const { out, deletes, live, journal } = await reap({ ...save, snapshotId: "found" }, [
      fork("found"),
      fork("look-alike", { created: at(10_000) }),
    ]);

    expect(deletes).toEqual(["DELETE /v1/instances/found"]);
    expect(live.has("look-alike")).toBe(true);
    expect(journal.resources.filter((r) => r.kind.startsWith("snapshot"))).toEqual([]);
    expect(await stopsIn(out)).toEqual([["found", "src"]]);
  });
});

/**
 * A memory sandbox provider named agent37, bound with test credentials, whose snapshot makes a fork on
 * the fake Agent 37 API. `answered`: the SDK answers with the fork's ID; otherwise the answer is lost.
 */
async function memoryAgent37(live: Map<string, ReturnType<typeof fork>>, answered: boolean) {
  const { memory } = await import("@opencoredev/sandbox-sdk/memory");
  const base = memory();

  const p = boundFake({
    ...base,
    name: "agent37",
    capabilities: new Set([...base.capabilities, "snapshot"]),
    async snapshot(sourceId: string) {
      const id = `fork-${live.size}`;

      live.set(id, fork(id, { source: sourceId, created: Date.now() / 1000 }));

      if (!answered) throw new Error("answer lost");

      return { id };
    },
  });

  return { base, p };
}

/** The labels of a sandbox `base` still holds, as Agent 37 reads them back. */
const memoryLabels =
  (base: Provider) =>
  async (id: string): Promise<Record<string, string> | undefined> =>
    (await base.list({})).find((s) => s.id === id)?.labels;

/** One `runV2` on `p` named agent37, its stdout and stderr silenced. */
async function runAgent37(p: Provider, args: string[]) {
  const { runV2 } = await import("../src/v2-runner.js");

  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  return runV2(
    [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
    parseV2(["--providers", "agent37", "--runs", "1", "--bursts", "", ...args]),
    async () => {},
  );
}

describe("Agent 37 snapshot cleanup in a run", () => {
  async function run(answered: boolean) {
    vi.stubEnv("AGENT37_API_KEY", key);
    const out = await scratch();
    // The memory sandboxes the run creates read back through the fake API once `made` holds them.
    let made: Provider | undefined;
    const { calls, live } = fakeApi([], async (id) => (made ? memoryLabels(made)(id) : undefined));
    const { base, p } = await memoryAgent37(live, answered);

    made = base;

    const report = await runAgent37(p, [
      "--scenarios",
      "snapshot",
      "--timeout-ms",
      "2000",
      "--run",
      "agent37-cleanup",
      "--out",
      out,
    ]).catch(() => null);

    const journal = journalSchema.parse(
      JSON.parse(await readFile(join(out, "ownership.json"), "utf8")),
    );

    return { out, report, journal, deletes: deletesIn(calls), live };
  }

  it("keeps the source journaled and reviews the fork when the save's answer was lost", async () => {
    const { report, journal, deletes, live } = await run(false);

    expect(deletes).toEqual([]);
    expect(live.size).toBe(1);
    expect(journal.resources.map((r) => r.kind)).toContain("snapshot-source");
    expect(report?.cleanupReview?.map((r) => [r.kind, r.id])).toContainEqual([
      "snapshot",
      "fork-0",
    ]);
  }, 30_000);

  it("deletes the answered fork, journals its stop, and drops the source's entry", async () => {
    const { out, journal, deletes, live } = await run(true);

    expect(deletes).toEqual(["DELETE /v1/instances/fork-0"]);
    expect(live.size).toBe(0);
    expect(journal.resources.map((r) => r.kind)).not.toContain("snapshot-source");
    expect((await stopsIn(out)).filter(([, source]) => source !== null).map(([id]) => id)).toEqual([
      "fork-0",
    ]);
  }, 30_000);
});

describe("Agent 37 sandboxes found by run labels alone are never deleted", () => {
  const runLabels = (run: string) => ({ "sandbox-bench-run": run, "sandbox-sdk": "1" });

  it("leaves a labelled clone the run never created in review at the run's final sweep", async () => {
    vi.stubEnv("AGENT37_API_KEY", key);
    const out = await scratch();
    const { base, p } = await memoryAgent37(new Map(), true);
    fakeApi([], memoryLabels(base));
    const clone = await base.create({ labels: runLabels("agent37-clone") });

    const report = await runAgent37(p, [
      "--scenarios",
      "command",
      "--timeout-ms",
      "2000",
      "--run",
      "agent37-clone",
      "--out",
      out,
    ]).catch(() => null);

    expect((await base.list({})).map((s) => s.id)).toContain(clone.id);
    expect(report?.cleanupReview).toContainEqual(
      expect.objectContaining({ id: clone.id, kind: "sandbox", reason: labelOnlyReason }),
    );
  }, 30_000);

  it("reap deletes the journaled sandbox, reviews the clone, and journals each stop", async () => {
    vi.stubEnv("AGENT37_API_KEY", key);
    const out = await scratch();
    const { base, p } = await memoryAgent37(new Map(), true);
    fakeApi([], memoryLabels(base));
    const recorded = await base.create({ labels: runLabels("test") });
    const clone = await base.create({ labels: runLabels("test") });

    await writeFile(
      join(out, "ownership.json"),
      JSON.stringify({
        runId: "test",
        connectionFingerprints: { agent37: await fingerprintOf(p) },
        resources: [
          { provider: "agent37", id: recorded.id, kind: "sandbox", parent: null },
          // Created, then gone before the reap: absent on Agent 37's own 404.
          { provider: "agent37", id: "gone-before-reap", kind: "sandbox", parent: null },
        ],
      }),
    );

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await reapRun(
      [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
      parseV2(["--providers", "agent37", "--run", "test", "--timeout-ms", "2000", "--out", out]),
      (s) => s,
    );

    const left = (await base.list({})).map((s) => s.id);

    const results = reviewSchema.parse(
      JSON.parse(await readFile(join(out, "results.json"), "utf8")),
    );

    expect(left).toContain(clone.id);
    expect(left).not.toContain(recorded.id);
    expect(results.cleanupReview).toContainEqual(
      expect.objectContaining({ id: clone.id, kind: "sandbox", reason: labelOnlyReason }),
    );
    expect((await stopsIn(out)).map(([id]) => id).sort()).toEqual(
      [recorded.id, "gone-before-reap"].sort(),
    );
  }, 30_000);
});

describe("Agent 37 billing reads every day an instance ran, forks included (finding 3)", () => {
  const usage = (to: string, instances: Agent37Usage["instances"]): Agent37Usage => ({
    from: "2026-11-28",
    to,
    instances,
  });

  const entry = (id: string, micros: number) => ({
    id,
    compute_micros: micros,
    awake_minutes: 2,
  });

  it("queries through the day after the confirmed stop, not the last sample, never past today", () => {
    const row = {
      startedAt: "2026-11-28T23:40:00.000Z",
      finishedAt: "2026-11-28T23:50:00.000Z",
      confirmedStopAt: "2026-11-29T00:30:00.000Z",
    };

    expect(
      Object.fromEntries(agent37UsageQuery([row], Date.parse("2026-12-02T00:00:00.000Z")) ?? []),
    ).toEqual({ from: "2026-11-28", to: "2026-11-30" });
    expect(
      Object.fromEntries(agent37UsageQuery([row], Date.parse("2026-11-29T02:00:00.000Z")) ?? []),
    ).toEqual({ from: "2026-11-28", to: "2026-11-29" });
  });

  it("is partial when the stop is not journaled, not settled, or after the last day read", () => {
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    const read = usage("2026-11-29", [entry("abc", 218)]);

    expect(
      decodeAgent37(read, "abc", { deleted: true, stoppedAt: "2026-11-29T00:30:00.000Z", now }),
    ).toMatchObject({ complete: true, usd: 0.000218 });
    expect(decodeAgent37(read, "abc", { deleted: true, stoppedAt: null, now })).toMatchObject({
      complete: false,
      note: expect.stringMatching(/no journaled time/),
    });
    expect(
      decodeAgent37(read, "abc", { deleted: true, stoppedAt: "2026-11-30T11:30:00.000Z", now }),
    ).toMatchObject({ complete: false });
    expect(
      decodeAgent37(usage("2026-11-28", [entry("abc", 218)]), "abc", {
        deleted: true,
        stoppedAt: "2026-11-29T00:30:00.000Z",
        now,
      }),
    ).toMatchObject({ complete: false, note: expect.stringMatching(/after the last day read/) });
  });

  it("bills snapshot forks from the run's rows, journal and stop journal into the provider total", async () => {
    const out = await scratch();
    const stops = join(out, stopJournalFile);
    const clock = (iso: string) => () => Date.parse(iso);

    const sample = (
      scenario: string,
      sandboxId: string,
      details: { snapshotId: string } | null,
    ) => ({
      provider: "agent37",
      scenario,
      sandboxId,
      startedAt: "2026-11-28T10:00:00.000Z",
      finishedAt: "2026-11-28T10:01:00.000Z",
      details,
    });

    await writeFile(
      join(out, "samples.ndjson"),
      [sample("sandbox-lifetime", "src", null), sample("snapshot", "src", { snapshotId: "fork-a" })]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );

    await writeFile(
      join(out, "ownership.json"),
      JSON.stringify({
        runId: "test",
        connectionFingerprints: {},
        resources: [
          { provider: "agent37", id: "fork-kept", kind: "snapshot", parent: "src" },
          { provider: "maritime", id: "not-an-instance", kind: "snapshot", parent: "m" },
        ],
      }),
    );

    await recordGone({
      path: stops,
      provider: "agent37",
      sandboxId: "src",
      now: clock("2026-11-28T10:02:00.000Z"),
    });

    await recordGone({
      path: stops,
      provider: "agent37",
      sandboxId: "fork-a",
      snapshotOf: "src",
      now: clock("2026-11-28T10:03:00.000Z"),
    });

    // Found and deleted by cleanup alone: no sample names it.
    await recordGone({
      path: stops,
      provider: "agent37",
      sandboxId: "fork-found",
      snapshotOf: "src",
      now: clock("2026-11-28T10:04:00.000Z"),
    });

    const rows = await readRun(out);

    expect(rows.map((r) => [r.provider, r.id]).sort()).toEqual([
      ["agent37", "fork-a"],
      ["agent37", "fork-found"],
      ["agent37", "fork-kept"],
      ["agent37", "src"],
    ]);
    expect(rows.find((r) => r.id === "fork-a")).toMatchObject({
      scenarios: new Set(["snapshot"]),
      confirmedStopAt: "2026-11-28T10:03:00.000Z",
    });

    const billing = await collectBilling({
      report: out,
      env: { AGENT37_API_KEY: key },
      now: Date.parse("2026-11-28T12:00:00.000Z"),
      transport: async (url) => {
        if (url.includes("/v1/usage"))
          return usage("2026-11-28", [
            entry("src", 1000),
            entry("fork-a", 20),
            entry("fork-found", 30),
            entry("fork-kept", 40),
          ]);

        return { id: url.split("/").at(-1), status: "deleted" };
      },
    });

    const metered = billing.providers.find((p) => p.provider === "agent37");

    // fork-kept has no journaled stop, so the total stays unknown; the three others are complete.
    expect(metered?.meteredUSD).toBeNull();
    expect(metered?.recoveredMeteredUSD).toBeCloseTo(0.00105, 9);
  });
});

describe("Agent 37 billing with one status unreadable", () => {
  const row = (id: string) => ({
    provider: "agent37",
    id,
    scenarios: new Set(["sandbox-lifetime"]),
    startedAt: "2026-11-28T10:00:00.000Z",
    finishedAt: "2026-11-28T10:05:00.000Z",
    confirmedStopAt: "2026-11-28T10:06:00.000Z",
    app: null,
  });

  it("keeps the other instances' prices", async () => {
    const billing = await collectProvider(
      "agent37",
      [row("priced"), row("unread")],
      { AGENT37_API_KEY: key },
      async (url) => {
        if (url.includes("/v1/usage"))
          return {
            from: "2026-11-28",
            to: "2026-11-29",
            instances: [
              { id: "priced", compute_micros: 1000, awake_minutes: 2 },
              { id: "unread", compute_micros: 2000, awake_minutes: 2 },
            ],
          };

        if (url.endsWith("/unread")) throw new BillingHttpError(503);

        return { id: "priced", status: "deleted" };
      },
      false,
      0,
      { now: Date.parse("2026-11-28T12:00:00.000Z") },
    );

    expect(billing.sandboxes).toHaveLength(2);
    expect(billing.sandboxes.find((s) => s.id === "priced")?.cost).toMatchObject({
      kind: "metered",
      usd: 0.001,
      complete: true,
    });
    expect(billing.sandboxes.find((s) => s.id === "unread")?.cost).toMatchObject({
      kind: "unavailable",
      note: expect.stringContaining("Billing HTTP 503"),
    });
  });

  it("prices the later instances when an earlier answer has no status", async () => {
    const billing = await collectProvider(
      "agent37",
      [row("nulled"), row("priced")],
      { AGENT37_API_KEY: key },
      async (url) => {
        if (url.includes("/v1/usage"))
          return {
            from: "2026-11-28",
            to: "2026-11-29",
            instances: [
              { id: "nulled", compute_micros: 2000, awake_minutes: 2 },
              { id: "priced", compute_micros: 1000, awake_minutes: 2 },
            ],
          };

        if (url.endsWith("/nulled")) return { id: "nulled", status: null };

        return { id: "priced", status: "deleted" };
      },
      false,
      0,
      { now: Date.parse("2026-11-28T12:00:00.000Z") },
    );

    expect(billing.sandboxes.map((s) => [s.id, s.cost.kind])).toEqual([
      ["nulled", "unavailable"],
      ["priced", "metered"],
    ]);
    expect(billing.sandboxes[1]?.cost).toMatchObject({ usd: 0.001, complete: true });
  });
});

describe("Agent 37 admission counts memory awake, not instances", () => {
  it("bounds the cap, an explicit limit included, by the memory a cohort needs", () => {
    const medium = requestedSize("agent37", "medium").memoryGiB;

    expect(accountCap("agent37", {}, medium)).toBe(25);
    expect(accountCap("agent37", {}, null)).toBe(50);
    expect(accountCap("agent37", {}, requestedSize("agent37", "large").memoryGiB)).toBe(12);
    expect(accountCap("agent37", { agent37: 10 }, medium)).toBe(10);
    expect(accountCap("agent37", { agent37: 50 }, medium)).toBe(25);
    expect(accountCap("maritime", {}, medium)).toBe(25);
  });

  it("subtracts the memory awake, not the count of sandboxes, and admits none when unreadable", () => {
    const medium = requestedSize("agent37", "medium").memoryGiB;

    expect(accountRoom("agent37", {}, medium, { count: 40, awakeGiB: 0 })).toBe(25);
    expect(accountRoom("agent37", {}, medium, { count: 0, awakeGiB: 100 })).toBe(12);
    expect(accountRoom("agent37", {}, medium, { count: 0, awakeGiB: 199 })).toBe(0);
    expect(accountRoom("agent37", {}, medium, { count: 0, awakeGiB: null })).toBe(0);
    expect(accountRoom("maritime", {}, null, { count: 5, awakeGiB: null })).toBe(20);
  });

  it("reads the memory of every awake instance in the workspace", async () => {
    const p = provider();

    const instance = (id: string, status: string, memory: number | null) => ({
      id,
      status,
      resources: memory === null ? null : { cpu: 2, memory, disk: 4 },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        data: [
          instance("a", "running", 4),
          instance("b", "starting", 8),
          instance("c", "sleeping", 16),
          instance("d", "stopped", 4),
          instance("e", "deleting", 2),
          instance("f", "deleted", null),
        ],
      }),
    );
    await expect(agent37AwakeMemoryGiB(p)).resolves.toBe(14);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ data: [instance("a", "running", null)] }),
    );
    await expect(agent37AwakeMemoryGiB(p)).rejects.toThrow(/no readable memory/);
  });

  it("stops a 4/8 burst that the memory already awake leaves no room for", async () => {
    vi.stubEnv("AGENT37_API_KEY", key);
    const out = await scratch();
    const { memory } = await import("@opencoredev/sandbox-sdk/memory");

    // 100 GB already awake leaves room for 12 sandboxes of 8 GB, fewer than the burst's 20.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        data: [{ id: "other", status: "running", resources: { cpu: 4, memory: 100, disk: 6 } }],
      }),
    );

    const report = await runAgent37(boundFake({ ...memory(), name: "agent37" }), [
      "--scenarios",
      "burst",
      "--bursts",
      "20",
      "--concurrency",
      "32",
      "--size",
      "agent37=medium",
      "--run",
      "agent37-admission",
      "--out",
      out,
    ]).catch(() => null);

    expect(report?.admissionStopped).toContainEqual(
      expect.objectContaining({
        provider: "agent37",
        reason: expect.stringMatching(/100 GB awake, room for 12/),
      }),
    );
  }, 30_000);
});

describe("Agent 37's direct transports never send the key over plain HTTP", () => {
  it("allows https, and plain HTTP only to loopback and reserved test names", () => {
    expect(credentialedEndpoint("https://api.agent37.com/")).toBe("https://api.agent37.com");
    expect(credentialedEndpoint("http://localhost:8080")).toBe("http://localhost:8080");
    expect(credentialedEndpoint("http://127.0.0.1:9000/")).toBe("http://127.0.0.1:9000");
    expect(credentialedEndpoint("http://api.agent37.test")).toBe("http://api.agent37.test");
    expect(() => credentialedEndpoint("http://api.agent37.com")).toThrow(/not https/);
  });

  it("refuses a plain-HTTP override in snapshots, lookups, the raw client and billing", async () => {
    vi.stubEnv("AGENT37_API_KEY", key);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const p = bound(agent37(), { baseUrl: "http://api.agent37.com" });

    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, { ...save, snapshotId: "x" }),
    ).rejects.toThrow(/not https/);
    expect(await lookupSandbox(p, "abc", 5000)).not.toMatchObject({ result: "present" });

    vi.stubEnv("AGENT37_API_URL", "http://api.agent37.com");
    await expect(agent37Call("/instances")).rejects.toThrow(/not https/);

    vi.stubEnv("AGENT37_API_URL", undefined);
    vi.stubEnv("AGENT37_EXEC_URL", "http://sandbox.agent37.app");
    await expect(agent37Call("/instances/x/exec", { plane: "exec" })).rejects.toThrow(/not https/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const transport = vi.fn(async () => ({}));

    const billing = await collectProvider(
      "agent37",
      [
        {
          provider: "agent37",
          id: "abc",
          scenarios: new Set(["sandbox-lifetime"]),
          startedAt: "2026-11-28T10:00:00.000Z",
          finishedAt: "2026-11-28T10:05:00.000Z",
          confirmedStopAt: null,
          app: null,
        },
      ],
      { AGENT37_API_KEY: key, AGENT37_API_URL: "http://api.agent37.com" },
      transport,
      false,
      0,
      { now: Date.parse("2026-11-28T13:00:00.000Z") },
    );

    expect(transport).not.toHaveBeenCalled();
    expect(billing.sandboxes[0]?.cost.kind).toBe("unavailable");
  });
});
