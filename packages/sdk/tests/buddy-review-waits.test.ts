// Buddy tests that wait out the adapter's real recovery windows: 30 s for a lost create, 10 s for a
// lost snapshot. Each has a fake of its own, so they wait side by side instead of one after another.
import { describe, expect, test as base } from "vitest";
import { createSandbox } from "../src/index.js";
import type { Fetch } from "../src/http.js";
import { buddy, type BuddyOptions } from "../src/providers/buddy/index.js";
import { buddyFake, type BuddyFake } from "./buddy-fake.js";

const test = base.extend<{ fake: BuddyFake }>({
  // eslint-disable-next-line no-empty-pattern
  fake: async ({}, use) => {
    const fake = await buddyFake();

    await use(fake);
    await fake.close();
  },
});

const provider = (fake: BuddyFake, options: BuddyOptions = {}) =>
  buddy({ ...fake.options, ...options });

const isPost = (input: Parameters<Fetch>[0], init: Parameters<Fetch>[1], suffix: string) =>
  init?.method === "POST" && new URL(String(input)).pathname.endsWith(suffix);

describe.concurrent("Buddy create: ownership markers, keys, sizes", () => {
  test.concurrent("a lost create answer is reconciled by the identifier and this call's allocation marker", async ({
    fake,
  }) => {
    const before = fake.sandboxes.size;

    fake.rules.push({ method: "POST", path: /^\/sandboxes$/, fault: { kind: "lost" } });
    const box = await createSandbox(provider(fake));

    try {
      expect(fake.sandboxes.size).toBe(before + 1);
      expect(fake.sandboxes.get(box.id)?.identifier).toMatch(/^sbx-a-/);
      expect((await box.run("echo ok")).stdout).toBe("ok\n");
    } finally {
      await box.destroy();
    }

    // An answer without the note is checked by a read, and still trusted only with the marker.
    fake.rules.push({ method: "POST", path: /^\/sandboxes$/, fault: { kind: "body", body: {} } });
    const second = await createSandbox(provider(fake));

    await second.destroy();

    // A request lost before Buddy saw it leaves nothing to find: after reading the inventory for the
    // whole 30-second window, the outcome stays unknown.
    fake.rules.push({ method: "POST", path: /^\/sandboxes$/, fault: { kind: "dropped" } });
    await expect(createSandbox(provider(fake))).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(fake.sandboxes.size).toBe(before);
  }, 60_000);
});

test.concurrent("unkeyed create reconciles an allocation that becomes visible near the end of the 30s window", async ({
  fake,
}) => {
  let dropped = false;
  let droppedAt = 0;

  const box = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if (!dropped && isPost(input, init, "/sandboxes")) {
          await fetch(input, init);
          dropped = true;
          droppedAt = performance.now();
          throw new Error("socket closed after create");
        }

        if (dropped && (init?.method ?? "GET") === "GET" && url.pathname.endsWith("/sandboxes")) {
          if (performance.now() - droppedAt < 29_000) return Response.json({ sandboxes: [] });
        }

        return fetch(input, init);
      },
    }),
  );

  expect(box.id).toBeTruthy();
  await box.destroy();
}, 40_000);

test.concurrent("a snapshot accepted with malformed 200 recovers past a stale listing or reports outcome_unknown with its name", async ({
  fake,
}) => {
  let mangledPost = false;
  let staleLists = 0;

  const box = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if (
          !mangledPost &&
          (init?.method ?? "GET") === "POST" &&
          url.pathname.endsWith("/snapshots")
        ) {
          mangledPost = true;
          // Deliver the snapshot save to the fake, then return a malformed 200 body.
          await fetch(input, init);

          return new Response("not-json{{{", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          mangledPost &&
          staleLists < 1 &&
          (init?.method ?? "GET") === "GET" &&
          url.pathname.endsWith("/snapshots")
        ) {
          staleLists++;

          return Response.json({ snapshots: [] });
        }

        return fetch(input, init);
      },
    }),
  );

  try {
    const snap = await box.snapshot();

    expect(mangledPost).toBe(true);
    expect(staleLists).toBe(1);
    expect(snap.id).toBeTruthy();
  } finally {
    await box.destroy();
  }

  // If the listing never surfaces the snapshot, the error must be outcome_unknown and include the recovery name.
  const box2 = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith("/snapshots"))
          return new Response("not-json{{{", {
            status: 200,
            headers: { "content-type": "application/json" },
          });

        if ((init?.method ?? "GET") === "GET" && url.pathname.endsWith("/snapshots"))
          return Response.json({ snapshots: [] });

        return fetch(input, init);
      },
    }),
  );

  try {
    await expect(box2.snapshot()).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringMatching(/sandbox-sdk-[0-9a-f-]{36}/),
    });
  } finally {
    await box2.destroy();
  }
}, 20_000);

test.concurrent("a stalled snapshot recovery listing is bounded to the 10-second budget", async ({
  fake,
}) => {
  const box = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith("/snapshots"))
          return new Response("not-json{{{", {
            status: 200,
            headers: { "content-type": "application/json" },
          });

        if ((init?.method ?? "GET") === "GET" && url.pathname.endsWith("/snapshots")) {
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));

            if (init?.signal?.aborted) onAbort();
            else init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }

        return fetch(input, init);
      },
    }),
  );

  try {
    const started = performance.now();

    await expect(box.snapshot()).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringMatching(/sandbox-sdk-[0-9a-f-]{36}/),
    });

    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(12_000);
  } finally {
    await box.destroy();
  }
}, 20_000);

test.concurrent("polling an accepted snapshot retries past a transient 404 and keeps the snapshot ID if polling fails", async ({
  fake,
}) => {
  let pollMisses = 0;

  const box = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if (
          (init?.method ?? "GET") === "GET" &&
          /\/sandboxes\/[^/]+\/snapshots\/[^/]+$/.test(url.pathname) &&
          pollMisses < 1
        ) {
          pollMisses++;

          return Response.json({ errors: [{ message: "Resource not found" }] }, { status: 404 });
        }

        return fetch(input, init);
      },
    }),
  );

  try {
    const snap = await box.snapshot();

    expect(pollMisses).toBe(1);
    expect(snap.id).toBeTruthy();
  } finally {
    await box.destroy();
  }

  let acceptedId = "";

  const box2 = await createSandbox(
    provider(fake, {
      fetch: async (input, init) => {
        const url = new URL(input);

        if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith("/snapshots")) {
          const response = await fetch(input, init);
          // SAFETY: local fake POST /snapshots returns `{ id: string, status: string, ... }`.
          const body = (await response.json()) as { id: string };

          acceptedId = body.id;

          return Response.json(body);
        }

        if (
          (init?.method ?? "GET") === "GET" &&
          /\/sandboxes\/[^/]+\/snapshots\/[^/]+$/.test(url.pathname)
        )
          return Response.json({ errors: [{ message: "Resource not found" }] }, { status: 404 });

        return fetch(input, init);
      },
    }),
  );

  try {
    await expect(box2.snapshot()).rejects.toMatchObject({
      code: "outcome_unknown",
      message: expect.stringContaining(acceptedId),
    });
    expect(acceptedId).toBeTruthy();
  } finally {
    await box2.destroy();
  }
}, 20_000);
