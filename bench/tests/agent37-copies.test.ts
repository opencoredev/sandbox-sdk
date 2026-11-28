import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { CreateInput, Labels, Provider } from "@opencoredev/sandbox-sdk/provider";
import {
  agent37ReadRefusal,
  createRawAgent37,
  namedCreateCleanup,
  sweepListed,
} from "../src/agent37-raw.js";
import { fingerprintOf } from "../src/connections.js";
import { agent37IdLabel, agent37Refusal } from "../src/existence.js";
import { expandedCommand } from "../src/expanded/cli.js";
import { rawOwnerLabel } from "../src/maritime-raw.js";
import { destroyCheckedById, labelOnlyReason } from "../src/ownership.js";
import { sweepProviders } from "../src/realistic/cli.js";
import { attributionFor } from "../src/realistic/slots.js";
import { reapRun } from "../src/recovery.js";
import { parseV2 } from "../src/v2-config.js";
import { boundFake } from "./native-fakes.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "agent37-copies-"));

  dirs.push(dir);

  return dir;
}

/** The labels the unit checks below expect: one run's. */
const mine = { "sandbox-bench-run": "r1", "sandbox-sdk": "1" };

const runLabels = (run: string) => ({ "sandbox-bench-run": run, "sandbox-sdk": "1" });

/** A memory sandbox provider named agent37, bound with test credentials as `loadProvider` binds one. */
function memoryAgent37() {
  const base = memory();
  const destroyed: string[] = [];

  const p = boundFake({
    ...base,
    name: "agent37",
    async destroy(id: string) {
      destroyed.push(id);
      await base.destroy(id);
    },
  });

  return { base, p, destroyed };
}

/** The labels of a sandbox `base` still holds, as Agent 37 reads them back. */
const memoryLabels = (base: Provider) => async (id: string) =>
  (await base.list({})).find((s) => s.id === id)?.labels ?? {};

/**
 * Agent 37's instance reads: an ID `stampOf` answers for reads running with `labelsOf` and the
 * adapter's allocation marker in its metadata, and that SDK stamp (null: no stamp); undefined answers
 * `404 not_found`. Returns every call.
 */
function fakeReads(
  stampOf: (id: string) => Promise<string | null | undefined>,
  labelsOf: (id: string) => Promise<Record<string, string>> = async () => ({}),
) {
  const calls: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    calls.push(`${method} ${url.pathname}`);

    const id = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    const stamp = url.pathname.startsWith("/v1/instances/") ? await stampOf(id) : undefined;

    if (stamp === undefined)
      return Response.json({ error: { code: "not_found" } }, { status: 404 });

    const metadata = { ...(await labelsOf(id)), sandbox_sdk_alloc: "a" };

    return Response.json({
      id,
      status: "running",
      metadata: stamp === null ? metadata : { ...metadata, [agent37IdLabel]: stamp },
    });
  });

  return calls;
}

const copyReason = /native copy of another instance/;

const reviewSchema = z.looseObject({
  cleanupReview: z
    .array(z.looseObject({ id: z.string(), kind: z.string(), reason: z.string() }))
    .default([]),
});

describe("agent37Refusal, the one check every Agent 37 delete path makes", () => {
  const instance = (stamp?: string | number) => ({
    id: "i-1",
    status: "running",
    metadata: stamp === undefined ? {} : { [agent37IdLabel]: stamp },
  });

  it("refuses a native copy whether or not the run recorded its ID", () => {
    expect(agent37Refusal(instance("i-0"), true)).toMatch(copyReason);
    expect(agent37Refusal(instance("i-0"), false)).toMatch(copyReason);
  });

  it("deletes an instance stamped with its own ID, and an unstamped one only by an answered ID", () => {
    expect(agent37Refusal(instance("i-1"), false)).toBeUndefined();
    expect(agent37Refusal(instance("i-1"), true)).toBeUndefined();
    expect(agent37Refusal(instance(), true)).toBeUndefined();
    expect(agent37Refusal(instance(), false)).toMatch(/without its own ID/);
  });
});

describe("Agent 37 copies in the realistic sweep", () => {
  it("deletes its own and answered instances, never a copy or an unstamped listed one", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const dir = await scratch();
    const run = "rw-copies";
    const { base, p, destroyed } = memoryAgent37();
    const own = await base.create({ labels: runLabels(run) });
    const copy = await base.create({ labels: runLabels(run) });
    const unstamped = await base.create({ labels: runLabels(run) });
    // Created before the SDK stamped instances: the run journaled its ID, so it is answered.
    const legacy = await base.create({ labels: {} });

    const stamps = new Map<string, string | null>([
      [own.id, own.id],
      [copy.id, own.id],
      [unstamped.id, null],
      [legacy.id, null],
    ]);

    // Every instance reads natively with the run's labels, as Agent 37 keeps them.
    fakeReads(
      async (id) => ((await base.list({})).some((s) => s.id === id) ? stamps.get(id) : undefined),
      async () => runLabels(run),
    );

    const notes: object[] = [];

    const result = await sweepProviders(
      run,
      [
        {
          name: "agent37",
          provider: p,
          attribution: attributionFor("agent37").attribution,
          settlementMs: null,
          paddingMs: 0,
        },
      ],
      async (entry) => {
        notes.push(entry);
      },
      dir,
      { known: new Map([["agent37", new Set([legacy.id])]]) },
    );

    expect(destroyed.sort()).toEqual([own.id, legacy.id].sort());
    expect((await base.list({})).map((s) => s.id).sort()).toEqual([copy.id, unstamped.id].sort());
    expect(notes).toContainEqual(
      expect.objectContaining({
        kind: "leftover",
        id: copy.id,
        removed: false,
        reason: expect.stringMatching(copyReason),
      }),
    );
    expect(notes).toContainEqual(
      expect.objectContaining({ kind: "leftover", id: unstamped.id, removed: false }),
    );
    expect(result.undeleted).toBe(2);
  });
});

describe("Agent 37 copies in the sustained-CPU and sdk-overhead sweeps", () => {
  it("destroyCheckedById deletes its own, an answered unstamped one, or one gone; never a copy", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const { base, p, destroyed } = memoryAgent37();
    const own = await base.create({ labels: {} });
    const copy = await base.create({ labels: {} });
    const unstamped = await base.create({ labels: {} });

    const stamps = new Map<string, string | null>([
      [own.id, own.id],
      [copy.id, own.id],
      [unstamped.id, null],
    ]);

    fakeReads(
      async (id) => stamps.get(id),
      async () => mine,
    );

    await expect(destroyCheckedById(p, copy.id, false, mine)).rejects.toThrow(copyReason);
    await expect(destroyCheckedById(p, copy.id, true, mine)).rejects.toThrow(copyReason);
    await expect(destroyCheckedById(p, unstamped.id, false, mine)).rejects.toThrow(
      /without its own ID/,
    );
    await destroyCheckedById(p, own.id, false, mine);
    await destroyCheckedById(p, "gone", false, mine);
    await expect(
      destroyCheckedById(p, unstamped.id, true, { ...mine, "sandbox-bench-run": "r2" }),
    ).rejects.toThrow(/this run's labels/);
    await destroyCheckedById(p, unstamped.id, true, mine);
    expect(destroyed).toEqual([own.id, "gone", unstamped.id]);
  });

  it("agent37ReadRefusal, the sdk-overhead read, refuses a copy, and an unstamped one found by labels", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);

    const stamps = new Map<string, string | null>([
      ["own", "own"],
      ["copy", "own"],
      ["bare", null],
    ]);

    fakeReads(
      async (id) => stamps.get(id),
      async () => mine,
    );

    await expect(agent37ReadRefusal("copy", false, mine)).resolves.toMatch(copyReason);
    await expect(agent37ReadRefusal("bare", false, mine)).resolves.toMatch(/without its own ID/);
    await expect(agent37ReadRefusal("own", false, mine)).resolves.toBeUndefined();
    await expect(agent37ReadRefusal("gone", false, mine)).resolves.toBeUndefined();
    await expect(agent37ReadRefusal("bare", true, mine)).resolves.toBeUndefined();
    await expect(agent37ReadRefusal("copy", true, mine)).resolves.toMatch(copyReason);
    await expect(
      agent37ReadRefusal("bare", true, { ...mine, "sandbox-bench-run": "r2" }),
    ).resolves.toMatch(/this run's labels/);
  });
});

describe("sdk-overhead's sweep", () => {
  it("counts an instance it kept once, though it still lists", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { base, p, destroyed } = memoryAgent37();
    const kept = await base.create({ labels: mine });
    const own = await base.create({ labels: mine });

    // The kept one's read fails, so it is never deleted.
    fakeReads(async (id) => {
      if (id === kept.id) throw new Error("read failed");

      return id;
    }, memoryLabels(base));

    const left = await sweepListed({
      provider: p,
      list: () => base.list(mine),
      labels: mine,
      pollMs: 1,
    });

    expect(destroyed).toEqual([own.id]);
    expect(left).toBe(1);
  });
});

describe("sdk-overhead's cleanup of a failed Agent 37 create", () => {
  it("deletes the instance the error named after its exact read, never a copy or another provider's", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    const destroyed: string[] = [];

    // `other-run-1` is another run's instance, stamped with its own ID: an error naming it proves
    // nothing about who made it.
    const stamps = new Map<string, string | null>([
      ["named-1", null],
      ["copy-1", "named-1"],
      ["other-run-1", "other-run-1"],
    ]);

    fakeReads(
      async (id) => stamps.get(id),
      async (id) => (id === "other-run-1" ? { ...mine, "sandbox-bench-run": "r2" } : mine),
    );

    const failed = (sandboxId: string, provider = "agent37") =>
      new SandboxError("stamp unverified", { code: "outcome_unknown", provider, sandboxId });

    const target = (name: string) => ({
      name,
      destroy: async (id: string) => {
        destroyed.push(id);
      },
    });

    const named = namedCreateCleanup(target("agent37"), failed("named-1"), mine);

    expect(named?.id).toBe("named-1");
    await named?.destroy();
    await expect(
      namedCreateCleanup(target("agent37"), failed("copy-1"), mine)?.destroy(),
    ).rejects.toThrow(copyReason);
    await expect(
      namedCreateCleanup(target("agent37"), failed("other-run-1"), mine)?.destroy(),
    ).rejects.toThrow(/this run's labels/);
    expect(namedCreateCleanup(target("styne"), failed("named-2", "styne"), mine)).toBeUndefined();
    expect(namedCreateCleanup(target("agent37"), null, mine)).toBeUndefined();
    expect(destroyed).toEqual(["named-1"]);
  });

  it("sends no delete for a named instance Agent 37 reads as not_found", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    const destroyed: string[] = [];
    const calls = fakeReads(async () => undefined);

    const failed = new SandboxError("stamp unverified", {
      code: "outcome_unknown",
      provider: "agent37",
      sandboxId: "gone-1",
    });

    await namedCreateCleanup(
      { name: "agent37", destroy: async (id) => void destroyed.push(id) },
      failed,
      mine,
    )?.destroy();

    expect(calls).toEqual(["GET /v1/instances/gone-1"]);
    expect(destroyed).toEqual([]);
  });

  it("never reads a 404 without Agent 37's not_found code as gone", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    const destroyed: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error: { code: "route_not_found" } }, { status: 404 }),
    );

    const failed = new SandboxError("stamp unverified", {
      code: "outcome_unknown",
      provider: "agent37",
      sandboxId: "named-1",
    });

    await expect(
      namedCreateCleanup(
        { name: "agent37", destroy: async (id) => void destroyed.push(id) },
        failed,
        mine,
      )?.destroy(),
    ).rejects.toThrow(/HTTP 404/);
    await expect(agent37ReadRefusal("named-1", false, mine)).rejects.toThrow(/HTTP 404/);
    expect(destroyed).toEqual([]);
  });
});

describe("Agent 37 copies in the expanded run", () => {
  it("never journals or deletes a sandbox only its final listing found", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const { base, p, destroyed } = memoryAgent37();

    // A native copy of one of the run's sandboxes, which lists with the run's labels.
    const clone = {
      id: "clone",
      labels: {},
      state: "running" as const,
      createdAt: Date.now(),
    };

    const listing: Provider = {
      ...p,
      async list(labels) {
        return [
          ...(await base.list(labels)),
          { ...clone, labels: { ...labels, "sandbox-sdk": "1" } },
        ];
      },
    };

    const bound = boundFake(listing);

    fakeReads(async (id) =>
      id === "clone"
        ? "elsewhere"
        : (await base.list({})).some((s) => s.id === id)
          ? id
          : undefined,
    );
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expandedCommand(
      ["--providers", "agent37", "--scenarios", "file-io", "--timeout-ms", "5000", "--out", out],
      {
        load: async (name) =>
          name === "agent37"
            ? { kind: "ready", name, cloud: true, region: null, provider: bound }
            : { kind: "skipped", name, note: "no credentials" },
        catalog: [
          {
            id: "file-io",
            category: "filesystem",
            label: "One write",
            description: "Writes one file.",
            unit: "files/s",
            better: "higher",
            verifyOutput: () => ({ ok: true, value: 1, proof: "written-a.txt" }),
            async run(box) {
              await box.files.write("/workspace/a.txt", "a");

              return { value: 1, proof: "written-a.txt" };
            },
          },
        ],
      },
    );

    const results = z
      .looseObject({
        cleanupErrors: z.array(
          z.looseObject({ sandboxId: z.string().nullable(), reason: z.string() }),
        ),
      })
      .parse(JSON.parse(await readFile(join(out, "results.json"), "utf8")));

    const journal = z
      .looseObject({ resources: z.array(z.looseObject({ id: z.string() })) })
      .parse(JSON.parse(await readFile(join(out, "ownership.json"), "utf8")));

    expect(destroyed).not.toContain("clone");
    expect(journal.resources.map((r) => r.id)).not.toContain("clone");
    expect(results.cleanupErrors).toContainEqual(
      expect.objectContaining({ sandboxId: "clone", reason: labelOnlyReason }),
    );
  }, 30_000);
});

describe("Agent 37 copies in a v2 run and its reap", () => {
  it("reviews, never deletes, a recorded sandbox that reads as a copy before its delete", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const { base, p } = memoryAgent37();
    const { runV2 } = await import("../src/v2-runner.js");

    // Each sandbox reads as its own at the create's ownership check, then as a copy of another.
    const reads = new Map<string, number>();

    fakeReads(async (id) => {
      if (!(await base.list({})).some((s) => s.id === id)) return undefined;
      reads.set(id, (reads.get(id) ?? 0) + 1);

      return reads.get(id) === 1 ? id : "elsewhere";
    }, memoryLabels(base));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const report = await runV2(
      [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
      parseV2([
        "--providers",
        "agent37",
        "--runs",
        "1",
        "--bursts",
        "",
        "--scenarios",
        "command",
        "--timeout-ms",
        "2000",
        "--run",
        "agent37-copy",
        "--out",
        out,
      ]),
      async () => {},
    ).catch(() => null);

    const left = (await base.list({})).map((s) => s.id);

    expect(left.length).toBeGreaterThan(0);
    expect(report?.cleanupReview).toEqual(
      expect.arrayContaining(
        left.map((id) =>
          expect.objectContaining({
            id,
            kind: "sandbox",
            reason: expect.stringMatching(copyReason),
          }),
        ),
      ),
    );
  }, 30_000);

  it("deletes a sandbox its create answered with once a later ownership check passes", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const { base, p, destroyed } = memoryAgent37();
    const { runV2 } = await import("../src/v2-runner.js");
    const reads = new Map<string, number>();

    // The create's own ownership check reads the instance before its labels show: with a 1 ms
    // visibility budget it reads at most twice. Every later read shows them.
    fakeReads(
      async (id) => ((await base.list({})).some((s) => s.id === id) ? id : undefined),
      async (id) => {
        reads.set(id, (reads.get(id) ?? 0) + 1);

        return (reads.get(id) ?? 0) <= 2 ? {} : memoryLabels(base)(id);
      },
    );
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await runV2(
      [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
      parseV2([
        "--providers",
        "agent37",
        "--runs",
        "1",
        "--bursts",
        "",
        "--scenarios",
        "command",
        "--timeout-ms",
        "2000",
        "--ownership-visibility-ms",
        "1",
        "--run",
        "agent37-late-labels",
        "--out",
        out,
      ]),
      async () => {},
    ).catch(() => null);

    expect(reads.size).toBeGreaterThan(0);
    expect(destroyed).toEqual([...reads.keys()]);
    expect(await base.list({})).toEqual([]);
  }, 30_000);

  it("reap reviews, never deletes, a journaled sandbox that reads as a copy", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const { base, p, destroyed } = memoryAgent37();
    const own = await base.create({ labels: runLabels("test") });
    const copy = await base.create({ labels: runLabels("test") });

    fakeReads(
      async (id) => (id === own.id ? own.id : id === copy.id ? own.id : undefined),
      memoryLabels(base),
    );

    await writeFile(
      join(out, "ownership.json"),
      JSON.stringify({
        runId: "test",
        connectionFingerprints: { agent37: await fingerprintOf(p) },
        resources: [
          { provider: "agent37", id: own.id, kind: "sandbox", parent: null },
          { provider: "agent37", id: copy.id, kind: "sandbox", parent: null },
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

    const results = reviewSchema.parse(
      JSON.parse(await readFile(join(out, "results.json"), "utf8")),
    );

    expect(destroyed).toEqual([own.id]);
    expect(results.cleanupReview).toContainEqual(
      expect.objectContaining({
        id: copy.id,
        kind: "sandbox",
        reason: expect.stringMatching(copyReason),
      }),
    );
  }, 30_000);
});

describe("Agent 37 instances the SDK's listing hides because their stamp never landed", () => {
  /**
   * Reaps run "test", its journal holding one instance a create made before it failed, unstamped:
   * the adapter lists it nowhere, as the SDK's listing hides an instance until its stamp lands.
   * `deletable`: its delete succeeds.
   */
  async function reap(deletable: boolean) {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const base = memory();
    const lost = await base.create({ labels: runLabels("test") });
    const deletes: string[] = [];

    const p = boundFake({
      ...base,
      name: "agent37",
      async list(labels: Labels) {
        return (await base.list(labels)).filter((s) => s.id !== lost.id);
      },
      async destroy(id: string) {
        deletes.push(id);

        if (!deletable) throw new Error("delete refused");
        await base.destroy(id);
      },
    });

    fakeReads(
      async (id) => ((await base.list({})).some((s) => s.id === id) ? null : undefined),
      memoryLabels(base),
    );

    await writeFile(
      join(out, "ownership.json"),
      JSON.stringify({
        runId: "test",
        connectionFingerprints: { agent37: await fingerprintOf(p) },
        resources: [{ provider: "agent37", id: lost.id, kind: "sandbox", parent: null }],
      }),
    );

    const printed: string[] = [];

    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      printed.push(String(chunk));

      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await reapRun(
      [{ kind: "ready", name: "agent37", cloud: true, region: null, provider: p }],
      parseV2(["--providers", "agent37", "--run", "test", "--timeout-ms", "2000", "--out", out]),
      (s) => s,
    );

    return {
      lost: lost.id,
      deletes,
      left: (await base.list({})).map((s) => s.id),
      printed: printed.join(""),
    };
  }

  it("reap proves a journaled instance by its exact read and deletes it", async () => {
    const { lost, deletes, left, printed } = await reap(true);

    expect(deletes).toEqual([lost]);
    expect(left).toEqual([]);
    expect(printed).toContain("agent37: 0 leftovers for test");
  }, 30_000);

  it("reap counts a journaled instance it could not delete as a leftover, never 0", async () => {
    const { lost, deletes, left, printed } = await reap(false);

    expect(deletes).toEqual([lost]);
    expect(left).toEqual([lost]);
    expect(printed).toContain("agent37: 1 leftovers for test");
  }, 30_000);

  it("the expanded run deletes the instance a failed create named", async () => {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    const out = await scratch();
    const { base, p, destroyed } = memoryAgent37();
    let named: string | undefined;

    const failing = boundFake({
      ...p,
      async create(input: CreateInput) {
        const info = await base.create(input);

        named = info.id;
        throw new SandboxError("stamp unverified", {
          code: "outcome_unknown",
          provider: "agent37",
          sandboxId: info.id,
        });
      },
      // As the SDK's listing does, the unstamped instance is hidden.
      async list(labels: Labels) {
        return (await base.list(labels)).filter((s) => s.id !== named);
      },
    });

    fakeReads(
      async (id) => ((await base.list({})).some((s) => s.id === id) ? null : undefined),
      memoryLabels(base),
    );
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expandedCommand(
      ["--providers", "agent37", "--scenarios", "file-io", "--timeout-ms", "5000", "--out", out],
      {
        load: async (name) =>
          name === "agent37"
            ? { kind: "ready", name, cloud: true, region: null, provider: failing }
            : { kind: "skipped", name, note: "no credentials" },
        catalog: [
          {
            id: "file-io",
            category: "filesystem",
            label: "One write",
            description: "Writes one file.",
            unit: "files/s",
            better: "higher",
            verifyOutput: () => ({ ok: true, value: 1, proof: "written-a.txt" }),
            async run() {
              return { value: 1, proof: "written-a.txt" };
            },
          },
        ],
      },
    );

    expect(named).toBeDefined();
    expect(destroyed).toEqual([named]);
    expect(await base.list({})).toEqual([]);
  }, 30_000);
});

describe("a raw Agent 37 create whose answer was lost", () => {
  const owner = "00000000-0000-4000-8000-000000000001";

  /** A raw create on a fake API whose create fails with a 500 and whose listing answers `listed`. */
  async function lostCreate(listed: { id: string; stamp?: string; owner?: string }[]) {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    vi.spyOn(crypto, "randomUUID").mockReturnValue(owner);
    const calls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      calls.push(`${method} ${url.pathname}`);

      if (method === "POST") return Response.json({ error: { code: "internal" } }, { status: 500 });

      return Response.json({
        data: listed.map((instance) => {
          const metadata = { [rawOwnerLabel]: instance.owner ?? owner };

          return {
            id: instance.id,
            status: "running",
            metadata:
              instance.stamp === undefined
                ? metadata
                : { ...metadata, [agent37IdLabel]: instance.stamp },
          };
        }),
      });
    });

    const admitted: string[] = [];

    const error = await createRawAgent37({
      template: "agent37-base",
      labels: {},
      admit: (box) => admitted.push(box.id),
    }).then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );

    return { admitted, error, calls };
  }

  it("adopts the one unstamped instance carrying its owner marker", async () => {
    const { admitted, error } = await lostCreate([
      { id: "mine" },
      { id: "other", owner: "someone" },
    ]);

    expect(admitted).toEqual(["mine"]);
    expect(error).toMatch(/HTTP 500/);
  });

  it("adopts and deletes none of two instances carrying its marker, and names them", async () => {
    const { admitted, error, calls } = await lostCreate([{ id: "mine" }, { id: "copy" }]);

    expect(admitted).toEqual([]);
    expect(error).toMatch(/2 instance\(s\) carry this create's owner marker \(mine, copy\)/);
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  });

  it("never adopts a stamped instance carrying its marker", async () => {
    const { admitted, error } = await lostCreate([{ id: "copy", stamp: "mine" }]);

    expect(admitted).toEqual([]);
    expect(error).toMatch(/1 instance\(s\) carry/);
  });
});

describe("a raw Agent 37 create that is answered", () => {
  const owner = "00000000-0000-4000-8000-000000000002";

  function answered(stamp?: string) {
    vi.stubEnv("AGENT37_API_KEY", "sk_live_testkey0123456789");
    vi.stubEnv("AGENT37_API_URL", undefined);
    vi.spyOn(crypto, "randomUUID").mockReturnValue(owner);
    const calls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      calls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/v1/instances") return Response.json({ data: [] });

      const metadata = { [rawOwnerLabel]: owner };

      return Response.json({
        id: "made",
        status: "running",
        metadata: stamp === undefined ? metadata : { ...metadata, [agent37IdLabel]: stamp },
      });
    });

    return calls;
  }

  it("sends nothing but the create in its timed window", async () => {
    const calls = answered();
    const admitted: string[] = [];

    await createRawAgent37({
      template: "agent37-base",
      labels: {},
      admit: (box) => admitted.push(box.id),
    });

    expect(admitted).toEqual(["made"]);
    expect(calls).toEqual(["POST /v1/instances"]);
  });

  it("counts an instance Agent 37 is still deleting as there", async () => {
    answered();
    let exists: (() => Promise<boolean>) | undefined;

    await createRawAgent37({
      template: "agent37-base",
      labels: {},
      admit: (box) => {
        exists = box.exists;
      },
    });

    let status = "deleting";

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ id: "made", status, metadata: {} }),
    );

    await expect(exists?.()).resolves.toBe(true);
    status = "deleted";
    await expect(exists?.()).resolves.toBe(false);
  });

  it("leaves alone an answer stamped as a copy of another instance", async () => {
    answered("elsewhere");
    const admitted: string[] = [];

    await expect(
      createRawAgent37({
        template: "agent37-base",
        labels: {},
        admit: (box) => admitted.push(box.id),
      }),
    ).rejects.toThrow(/did not make; it was left alone/);
    expect(admitted).toEqual([]);
  });
});
