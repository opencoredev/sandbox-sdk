import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { agent37 } from "@opencoredev/sandbox-sdk/agent37";
import { requestedSize } from "../src/allocation.js";
import { collectBilling } from "../src/billing.js";
import { agent37UsageQuery, decodeAgent37, type Agent37Usage } from "../src/billing/providers.js";
import { readRun } from "../src/billing/input.js";
import { fingerprintOf } from "../src/connections.js";
import { reapRun } from "../src/recovery.js";
import { accountCap } from "../src/scenarios.js";
import {
  agent37Discovery,
  snapshotCleaner,
  snapshotsFromSource,
  type Agent37Save,
} from "../src/snapshots.js";
import { recordGone, stopJournalFile } from "../src/stops.js";
import { parseV2 } from "../src/v2-config.js";
import { bound, boundFake } from "./native-fakes.js";

const dirs: string[] = [];
const pauseMs = agent37Discovery.pauseMs;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  agent37Discovery.pauseMs = pauseMs;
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

/** An instance as Agent 37 lists it: a fork the adapter made is named and marked with its source. */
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
 * Agent 37's control plane: `listed` answers each instance listing in turn (the last repeating),
 * each instance answers its own read, and a DELETE removes it. Returns every call.
 */
function fakeApi(listed: ReturnType<typeof fork>[][]) {
  const calls: string[] = [];
  const live = new Map(listed.flat().map((instance) => [instance.id, instance]));
  let reads = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    calls.push(`${method} ${url.pathname}`);

    if (url.pathname === "/v1/instances" && method === "GET") {
      const page = listed[Math.min(reads, listed.length - 1)] ?? [];

      reads += 1;

      return Response.json({ data: page.filter((instance) => live.has(instance.id)) });
    }

    const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    const instance = live.get(id);

    if (!instance) return Response.json({ error: { code: "not_found" } }, { status: 404 });

    if (method === "DELETE") {
      live.delete(id);

      return Response.json({ id, deleted: true });
    }

    return Response.json(instance);
  });

  return calls;
}

const deletesIn = (calls: string[]) => calls.filter((call) => call.startsWith("DELETE"));

describe("Agent 37 snapshot ownership (finding 1)", () => {
  it("finds only the fork the journaled save made, never a bare native fork carrying its marker", async () => {
    const p = provider();

    fakeApi([
      [
        fork("mine"),
        // A bare native fork of the snapshot inherits its metadata and name, but not its time.
        fork("bare-fork", { created: at(3_600_000) }),
        fork("unnamed", { name: null }),
        fork("other-source", { source: "other" }),
        fork("going", { status: "deleting" }),
      ],
    ]);

    await expect(snapshotsFromSource("agent37", p, "src", [], undefined, save)).resolves.toEqual([
      { id: "mine" },
    ]);
  });

  it("deletes nothing when two instances fit the save, and nothing with no journaled save", async () => {
    const p = provider();
    const calls = fakeApi([[fork("one"), fork("two", { created: at(30_000) })]]);

    await expect(snapshotsFromSource("agent37", p, "src", [], undefined, save)).rejects.toThrow(
      /Several Agent 37 instances/,
    );
    await expect(snapshotsFromSource("agent37", p, "src")).resolves.toEqual([]);
    expect(deletesIn(calls)).toEqual([]);
  });

  it("uses the fork ID the SDK answered with, and ignores another fork in the window", async () => {
    const p = provider();

    fakeApi([[fork("answered"), fork("look-alike", { created: at(10_000) })]]);

    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, { ...save, snapshotId: "answered" }),
    ).resolves.toEqual([{ id: "answered" }]);
  });

  it("checks marker, name, window and ID again on a fresh read right before any DELETE", async () => {
    const p = provider();

    const calls = fakeApi([
      [
        fork("mine"),
        fork("bare-fork", { created: at(3_600_000) }),
        fork("early", { created: at(-120_000) }),
        fork("renamed", { name: "my fork" }),
        fork("look-alike", { created: at(10_000) }),
      ],
    ]);

    const clean = await snapshotCleaner("agent37", p, "src", undefined, () => ({
      ...save,
      snapshotId: "mine",
    }));

    for (const id of ["bare-fork", "early", "renamed", "look-alike"])
      await expect(clean(id)).rejects.toThrow(/no deletion attempted/);

    await clean("mine");

    const unjournaled = await snapshotCleaner("agent37", p, "src");

    await expect(unjournaled("look-alike")).rejects.toThrow(/no deletion attempted/);
    expect(deletesIn(calls)).toEqual(["DELETE /v1/instances/mine"]);
  });
});

describe("Agent 37 unresolved saves stay journaled (finding 2)", () => {
  it("rereads an empty listing and finds a fork that shows late", async () => {
    agent37Discovery.pauseMs = 0;
    const p = provider();
    const calls = fakeApi([[], [], [fork("late")]]);

    await expect(snapshotsFromSource("agent37", p, "src", [], undefined, save)).resolves.toEqual([
      { id: "late" },
    ]);
    expect(calls.filter((call) => call === "GET /v1/instances")).toHaveLength(3);
  });

  it("throws after four empty listings rather than treating a miss as final", async () => {
    agent37Discovery.pauseMs = 0;
    const p = provider();
    const calls = fakeApi([[]]);

    await expect(snapshotsFromSource("agent37", p, "src", [], undefined, save)).rejects.toThrow(
      /save unresolved/,
    );
    expect(calls.filter((call) => call === "GET /v1/instances")).toHaveLength(4);

    // A save whose fork ID is known and gone needs no reread.
    await expect(
      snapshotsFromSource("agent37", p, "src", [], undefined, { ...save, snapshotId: "gone" }),
    ).resolves.toEqual([]);
  });

  const journalSchema = z.looseObject({
    resources: z.array(z.looseObject({ id: z.string(), kind: z.string() })),
  });

  /** Reaps a run whose journal holds one Agent 37 source with a save whose answer was lost. */
  async function reap(listed: ReturnType<typeof fork>[][]) {
    agent37Discovery.pauseMs = 0;
    const out = await scratch();
    const p = provider();
    const calls = fakeApi(listed);

    const snapshotProof = {
      sourceId: "src",
      runLabel: "test",
      sdkLabel: "1",
      verifiedAt: new Date().toISOString(),
    };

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
            snapshotProof,
            agent37Save: save,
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

    return { deletes: deletesIn(calls), unresolved, journal };
  }

  it("keeps the source journaled for review when no listing shows the save's fork", async () => {
    const { deletes, unresolved, journal } = await reap([[]]);

    expect(deletes).toEqual([]);
    expect(unresolved).toBe(true);
    expect(journal.resources.map((r) => [r.kind, r.id])).toContainEqual(["snapshot-source", "src"]);
  });

  it("keeps it journaled when two instances fit the save, deleting neither", async () => {
    const { deletes, unresolved, journal } = await reap([
      [fork("one"), fork("two", { created: at(20_000) })],
    ]);

    expect(deletes).toEqual([]);
    expect(unresolved).toBe(true);
    expect(journal.resources.map((r) => r.id)).toContain("src");
  });

  it("deletes the one fork that fits once it shows, and leaves no snapshot journaled", async () => {
    const { deletes, journal } = await reap([[], [fork("found")]]);

    expect(deletes).toEqual(["DELETE /v1/instances/found"]);
    expect(journal.resources.filter((r) => r.kind.startsWith("snapshot"))).toEqual([]);
  });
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

describe("Agent 37 admission counts memory as well as instances (finding 4)", () => {
  it("derives 25 for 4/8, 50 for the default size, and keeps an explicit limit", () => {
    const medium = requestedSize("agent37", "medium").memoryGiB;

    expect(accountCap("agent37", {}, medium)).toBe(25);
    expect(accountCap("agent37", {}, null)).toBe(50);
    expect(accountCap("agent37", {}, requestedSize("agent37", "large").memoryGiB)).toBe(12);
    expect(accountCap("agent37", { agent37: 10 }, medium)).toBe(10);
    expect(accountCap("maritime", {}, medium)).toBe(25);
  });
});

describe("Agent 37 source cleanup in a run keeps an unresolved save (finding 2, v2-runner)", () => {
  /**
   * One snapshot iteration through `runV2` on a memory sandbox named agent37, whose save makes a fork
   * on a fake Agent 37. `answered`: the SDK answers with the fork's ID and listings show it. Otherwise
   * the answer is lost and every listing lags, never showing the fork.
   */
  async function run(answered: boolean) {
    agent37Discovery.pauseMs = 0;
    vi.stubEnv("AGENT37_API_KEY", key);
    const { memory } = await import("@opencoredev/sandbox-sdk/memory");
    const { runV2 } = await import("../src/v2-runner.js");
    const out = await scratch();
    const live = new Map<string, ReturnType<typeof fork>>();
    const deletes: string[] = [];
    let listings = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (url.pathname === "/v1/instances" && method === "GET") {
        listings += 1;

        return Response.json({ data: answered ? [...live.values()] : [] });
      }

      const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      const instance = live.get(id);

      if (!url.pathname.startsWith("/v1/instances/") || !instance)
        return Response.json({ error: { code: "not_found" } }, { status: 404 });

      if (method === "DELETE") {
        deletes.push(id);
        live.delete(id);

        return Response.json({ id, deleted: true });
      }

      return Response.json(instance);
    });

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const base = memory();

    await runV2(
      [
        {
          kind: "ready",
          name: "agent37",
          cloud: true,
          region: null,
          provider: boundFake({
            ...base,
            name: "agent37",
            capabilities: new Set([...base.capabilities, "snapshot"]),
            async snapshot(sourceId: string) {
              const id = `fork-${live.size}`;

              live.set(id, fork(id, { source: sourceId, created: Date.now() / 1000 }));

              if (!answered) throw new Error("answer lost");

              return { id };
            },
          }),
        },
      ],
      parseV2([
        "--providers",
        "agent37",
        "--scenarios",
        "snapshot",
        "--runs",
        "1",
        "--bursts",
        "",
        "--timeout-ms",
        "2000",
        "--run",
        "agent37-cleanup",
        "--out",
        out,
      ]),
      async () => {},
    ).catch(() => {});

    const journal = z
      .looseObject({ resources: z.array(z.looseObject({ id: z.string(), kind: z.string() })) })
      .parse(JSON.parse(await readFile(join(out, "ownership.json"), "utf8")));

    return { journal, deletes, listings, live };
  }

  it("keeps the source journaled when the save's answer was lost and no listing shows its fork", async () => {
    const { journal, deletes, listings, live } = await run(false);

    expect(deletes).toEqual([]);
    expect(live.size).toBe(1);
    expect(listings).toBeGreaterThanOrEqual(4);
    expect(journal.resources.map((r) => r.kind)).toContain("snapshot-source");
  }, 30_000);

  it("deletes the answered fork and drops the source's entry", async () => {
    const { journal, deletes, live } = await run(true);

    expect(deletes).toEqual(["fork-0"]);
    expect(live.size).toBe(0);
    expect(journal.resources.map((r) => r.kind)).not.toContain("snapshot-source");
  }, 30_000);
});
