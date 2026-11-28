import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectSandbox,
  createSandbox,
  deleteSnapshot,
  listSandboxes,
  SandboxError,
} from "../src/index.js";
import { agent37 } from "../src/providers/agent37/index.js";
import { agent37Fake, type Agent37Fake } from "./agent37-fake.js";

let fake: Agent37Fake;

beforeAll(async () => {
  fake = await agent37Fake();
});

afterAll(async () => {
  await fake.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

type FetchArgs = Parameters<typeof fetch>;

// The adapter sends every JSON body as a string.
const bodyOf = (init: FetchArgs[1]) => String(init?.body ?? "");

/** The adapter against the fake, with each request passed through `intercept` first. */
function provider(
  intercept?: (url: string, init: FetchArgs[1], next: typeof fetch) => Promise<Response>,
) {
  const fetchVia: typeof fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);

    return intercept ? intercept(url, init, fetch) : fetch(input, init);
  };

  return agent37({
    apiKey: fake.apiKey,
    baseUrl: fake.url,
    execUrl: `${fake.url}/exec`,
    fetch: fetchVia,
  });
}

const posts = (path: string) =>
  fake.requests
    .filter((r) => r.method === "POST" && r.path === path)
    .map((r) => JSON.parse(r.body));

describe("Agent 37 review regressions", () => {
  test("a lost exec answer past Agent 37's name window is outcome_unknown, never a second run", async () => {
    let skew = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
    let lost = false;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const answer = await next(url, init);

        if (!lost && url.endsWith("/exec") && bodyOf(init).includes("echo once")) {
          lost = true;
          // The answer goes missing, and arrives as a failure after Agent 37 forgot the name.
          skew += 300_000;
          throw new TypeError("fetch failed");
        }

        return answer;
      }),
    );

    await expect(Promise.resolve(box.run("echo once >> /workspace/count"))).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    const root = fake.instances.get(box.id)?.root ?? "";
    expect(await readFile(join(root, "workspace/count"), "utf8")).toBe("once\n");
  });

  test("a refused resend after a lost answer does not extend the window for sending again", async () => {
    let skew = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
    let calls = 0;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        if (!url.endsWith("/exec") || !bodyOf(init).includes("echo twice")) return next(url, init);
        calls++;

        if (calls === 1) {
          await next(url, init);
          skew += 200_000;
          throw new TypeError("fetch failed");
        }

        if (calls === 2) {
          skew += 110_000;
          throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }

        return next(url, init);
      }),
    );

    await expect(Promise.resolve(box.run("echo twice >> /workspace/count2"))).rejects.toMatchObject(
      {
        code: "outcome_unknown",
      },
    );
    const root = fake.instances.get(box.id)?.root ?? "";
    expect(await readFile(join(root, "workspace/count2"), "utf8")).toBe("twice\n");
  });

  test("a command answered still running is never sent again once a refusal outlasts its name", async () => {
    let skew = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
    let calls = 0;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        if (!url.endsWith("/exec") || !bodyOf(init).includes("echo thrice")) return next(url, init);
        calls++;

        if (calls === 1) {
          await next(url, init);
          skew += 10_000;

          return Response.json(
            { error: { code: "try_again", message: "try_again" } },
            { status: 504 },
          );
        }

        if (calls === 2) {
          skew += 290_000;
          throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }

        return next(url, init);
      }),
    );

    await expect(
      Promise.resolve(box.run("echo thrice >> /workspace/count3")),
    ).rejects.toMatchObject({
      code: "outcome_unknown",
    });
    expect(calls).toBe(2);
  });

  test("a native fork of a finished sandbox is never listed, found by key, connected or used as a snapshot", async () => {
    const adapter = provider();
    await using box = await createSandbox(adapter, { key: "native-fork", labels: { team: "a" } });
    const { id: snapshotId } = await box.snapshot();

    // Bare native forks, as a client of Agent 37's API would make them: they copy name and metadata.
    const fork = async (id: string) => {
      const answer = await fetch(`${fake.url}/v1/instances/${id}/fork`, {
        method: "POST",
        headers: { authorization: `Bearer ${fake.apiKey}`, "content-type": "application/json" },
        body: "{}",
      });

      return String((await answer.json()).id);
    };

    const clone = await fork(box.id);
    const snapshotClone = await fork(snapshotId);

    try {
      expect((await listSandboxes(adapter, { labels: { team: "a" } })).map((s) => s.id)).toEqual([
        box.id,
      ]);
      await using again = await createSandbox(provider(), { key: "native-fork" });
      expect(again.id).toBe(box.id);
      await expect(connectSandbox(adapter, clone)).rejects.toMatchObject({ code: "not_found" });
      await expect(createSandbox(adapter, { from: snapshotClone })).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(deleteSnapshot(adapter, snapshotClone)).rejects.toMatchObject({
        code: "invalid_argument",
      });
    } finally {
      await deleteSnapshot(adapter, snapshotId);

      for (const id of [clone, snapshotClone])
        await fetch(`${fake.url}/v1/instances/${id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${fake.apiKey}` },
        });
    }
  });

  test("the mark is written only once setup has run, and a lost answer to it is read back, not deleted", async () => {
    const before = fake.requests.length;
    let lost = false;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const answer = await next(url, init);

        if (!lost && init?.method === "PATCH") {
          lost = true;
          throw new TypeError("fetch failed");
        }

        return answer;
      }),
    );

    const mine = fake.requests.slice(before).filter((r) => r.path.includes(box.id));
    const setup = mine.findIndex((r) => r.path.endsWith("/exec"));
    const patch = mine.findIndex((r) => r.method === "PATCH");

    expect(setup).toBeGreaterThanOrEqual(0);
    expect(patch).toBeGreaterThan(setup);
    expect(mine.some((r) => r.method === "DELETE")).toBe(false);
    expect(fake.instances.get(box.id)?.metadata.sandbox_sdk_id).toBe(box.id);
  });

  test("a mark that cannot be confirmed leaves the sandbox for the caller as outcome_unknown", async () => {
    const before = new Set(fake.instances.keys());
    let patched = false;

    const outcome = createSandbox(
      provider(async (url, init, next) => {
        if (init?.method === "PATCH") {
          await next(url, init);
          patched = true;
          throw new TypeError("fetch failed");
        }

        if (patched && (init?.method ?? "GET") === "GET") throw new TypeError("fetch failed");

        return next(url, init);
      }),
    );

    await expect(outcome).rejects.toMatchObject({ code: "outcome_unknown" });
    const [left] = [...fake.instances.keys()].filter((id) => !before.has(id));
    expect(left).toBeDefined();
    expect(fake.requests.some((r) => r.method === "DELETE" && r.path.includes(String(left)))).toBe(
      false,
    );
    await fetch(`${fake.url}/v1/instances/${left}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${fake.apiKey}` },
    });
  });

  test("a run that ends while an exited command's output file is removed is never a plain timeout", async () => {
    let stalled = false;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        // The removal of the kept stdout file after a full read-back hangs until it is cancelled.
        if (!stalled && url.endsWith("/exec") && /rm -f -- '[^']*\.out'/.test(bodyOf(init))) {
          stalled = true;

          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }

        return next(url, init);
      }),
    );

    await expect(
      Promise.resolve(
        box.run("echo done >> /workspace/side; head -c 300000 /dev/zero | tr '\\0' a", {
          timeoutMs: 3000,
          maxOutputBytes: 2_000_000,
        }),
      ),
    ).rejects.toMatchObject({
      code: "timeout",
      retryable: false,
      message: expect.stringContaining("exited 0"),
    });
    expect(stalled).toBe(true);
  });

  test("an exited command whose kill cannot be confirmed keeps its group record", async () => {
    let stalled = false;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const body = url.endsWith("/exec") ? bodyOf(init) : "";

        // The first read-back hangs until the run ends; every kill is then refused.
        if (!stalled && /\.out' '0' '\d+'/.test(body)) {
          stalled = true;

          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }

        if (stalled && body.includes("kill"))
          return Response.json(
            { error: { code: "internal_error", message: "x" } },
            { status: 500 },
          );

        return next(url, init);
      }),
    );

    await expect(
      Promise.resolve(
        box.run("sh -c 'exec sleep 30' >/dev/null 2>&1 & head -c 700000 /dev/zero | tr '\\0' a", {
          timeoutMs: 3000,
          maxOutputBytes: 2_000_000,
        }),
      ),
    ).rejects.toMatchObject({
      code: "timeout",
      retryable: false,
      message: expect.stringContaining("could not be confirmed stopped"),
    });
    const root = fake.instances.get(box.id)?.root ?? "";
    const left = await readdir(join(root, "tmp/.sandbox-sdk/exec"));
    const record = left.find((name) => !name.includes("."));

    // Nothing else stops the background `sleep 30` the adapter could not: its group is in the record.
    if (record !== undefined)
      process.kill(
        -Number(await readFile(join(root, "tmp/.sandbox-sdk/exec", record), "utf8")),
        "SIGKILL",
      );
    expect(record).toBeDefined();
  });

  test("a mark write with no answer and an unmarked read keeps the sandbox, since the write may still land", async () => {
    const before = new Set(fake.instances.keys());

    const outcome = createSandbox(
      provider(async (url, init, next) => {
        if (init?.method === "PATCH") throw new TypeError("fetch failed");

        return next(url, init);
      }),
    );

    await expect(outcome).rejects.toMatchObject({ code: "outcome_unknown" });
    const [left] = [...fake.instances.keys()].filter((id) => !before.has(id));
    expect(left).toBeDefined();
    expect(fake.requests.some((r) => r.method === "DELETE" && r.path.includes(String(left)))).toBe(
      false,
    );
    await fetch(`${fake.url}/v1/instances/${left}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${fake.apiKey}` },
    });
  });

  test("a snapshot whose mark answer is lost is read back and kept", async () => {
    const adapter = provider();
    await using box = await createSandbox(adapter);
    let lost = false;

    const lossy = provider(async (url, init, next) => {
      const answer = await next(url, init);

      if (!lost && init?.method === "PATCH") {
        lost = true;
        throw new TypeError("fetch failed");
      }

      return answer;
    });

    const { id } = await (await connectSandbox(lossy, box.id)).snapshot();

    expect(lost).toBe(true);
    expect(fake.instances.get(id)?.metadata.sandbox_sdk_id).toBe(id);
    await deleteSnapshot(adapter, id);
  });

  test("a rate-limited read-back is read again, and one that keeps failing says the command ran", async () => {
    const rateLimited = () =>
      Response.json({ error: { code: "rate_limited", message: "rate_limited" } }, { status: 429 });

    let refusals = 0;
    let budget = 1;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        if (url.endsWith("/exec") && /\.out' '\d+' '\d+'/.test(bodyOf(init)) && refusals < budget) {
          refusals++;

          return rateLimited();
        }

        return next(url, init);
      }),
    );

    const command = "echo run >> /workspace/ran; head -c 300000 /dev/zero | tr '\\0' a";
    const once = await box.run(command, { maxOutputBytes: 2_000_000 });

    expect(once.stdout).toBe("a".repeat(300_000));
    budget = refusals + 100;

    await expect(
      Promise.resolve(box.run(command, { maxOutputBytes: 2_000_000 })),
    ).rejects.toMatchObject({
      code: "provider",
      retryable: false,
      message: expect.stringContaining("do not run it again"),
    });
    const root = fake.instances.get(box.id)?.root ?? "";
    expect(await readFile(join(root, "workspace/ran"), "utf8")).toBe("run\nrun\n");
  });

  test("a create answered with an unreadable body is found by its allocation marker", async () => {
    const before = new Set(fake.instances.keys());

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const answer = await next(url, init);

        if (init?.method === "POST" && url.endsWith("/v1/instances") && answer.status === 201)
          return new Response("{not json", { status: 201 });

        return answer;
      }),
    );

    const made = [...fake.instances.keys()].filter((id) => !before.has(id));
    expect(made).toEqual([box.id]);
    expect((await box.run("echo ok")).stdout).toBe("ok\n");
  });

  test("a timeout while big output is read back stops the read and cleans up the command", async () => {
    let readSignal: AbortSignal | undefined;

    await using box = await createSandbox(
      provider(async (url, init, next) => {
        // The first read of the kept stdout file hangs until it is cancelled.
        if (!readSignal && url.endsWith("/exec") && /\.out' '0' '\d+'/.test(bodyOf(init))) {
          readSignal = init?.signal ?? undefined;

          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }

        return next(url, init);
      }),
    );

    await expect(
      Promise.resolve(
        box.run("head -c 700000 /dev/zero | tr '\\0' a", {
          timeoutMs: 3000,
          maxOutputBytes: 2_000_000,
        }),
      ),
    ).rejects.toMatchObject({
      code: "timeout",
      retryable: false,
      message: expect.stringContaining("do not run it again"),
    });
    expect(readSignal?.aborted).toBe(true);
    const root = fake.instances.get(box.id)?.root ?? "";
    expect(await readdir(join(root, "tmp/.sandbox-sdk/exec"))).toEqual([]);
  });

  test.each([
    ["one chunk", "x"],
    ["several chunks", "y".repeat(1_200_000)],
  ])(
    "a write over a directory fails and leaves nothing inside it (%s)",
    async (_label, content) => {
      await using box = await createSandbox(provider());
      await box.run("mkdir -p /workspace/target");

      await expect(box.files.write("target", content)).rejects.toBeInstanceOf(SandboxError);
      const root = fake.instances.get(box.id)?.root ?? "";
      expect(await readdir(join(root, "workspace/target"))).toEqual([]);
    },
  );

  test("a write whose part fails removes its staging only once the parts in flight have landed", async () => {
    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const part = /\.sandbox-sdk-[0-9a-f-]+\.(\d+)'/.exec(bodyOf(init))?.[1];

        if (part === "0")
          return Response.json(
            { error: { code: "invalid_request", message: "refused" } },
            { status: 400 },
          );

        if (part !== undefined) await new Promise((resolve) => setTimeout(resolve, 500));

        return next(url, init);
      }),
    );

    await expect(box.files.write("big.bin", "z".repeat(1_200_000))).rejects.toBeInstanceOf(
      SandboxError,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const root = fake.instances.get(box.id)?.root ?? "";
    expect(await readdir(join(root, "workspace"))).toEqual([]);
  });

  test("a write whose parts fail reports the failure that came first, not the lowest part", async () => {
    await using box = await createSandbox(
      provider(async (url, init, next) => {
        const part = /\.sandbox-sdk-[0-9a-f-]+\.(\d+)'/.exec(bodyOf(init))?.[1];

        // Part 2 is refused at once; part 0 is refused later, with another status.
        if (part === "2")
          return Response.json(
            { error: { code: "invalid_request", message: "refused" } },
            { status: 400 },
          );

        if (part === "0") {
          await new Promise((resolve) => setTimeout(resolve, 300));

          return Response.json({ error: { code: "conflict", message: "later" } }, { status: 409 });
        }

        return next(url, init);
      }),
    );

    await expect(box.files.write("big.bin", "z".repeat(1_200_000))).rejects.toMatchObject({
      message: expect.stringContaining("HTTP 400"),
    });
  });

  test("a preview token minted 256 tokens ago is still redacted, bare or in its URL", async () => {
    let echo = "";

    const p = provider(async (url, init, next) =>
      echo && url.endsWith("/signed-url")
        ? Promise.reject(new TypeError(`fetch failed: ${echo}`))
        : next(url, init),
    );

    await using box = await createSandbox(p);
    const tokens: string[] = [];

    for (let i = 0; i < 257; i++)
      tokens.push(
        new URL((await p.previewUrl(box.id, 3000)).url).searchParams.get("a37_token") ?? "",
      );
    echo = `first /?a37_token=${tokens[0]} bare ${tokens[0]} last /?a37_token=${tokens[256]}`;

    const error = await p.previewUrl(box.id, 3000).then(
      () => undefined,
      (cause: SandboxError) => cause,
    );

    // The client keeps the failure's cause, redacted: every token is kept until it expires, so the
    // first one is redacted even where no `a37_token=` precedes it.
    expect(String(error?.cause)).toContain("first /");
    expect(String(error?.cause)).toContain("bare ");
    expect(String(error?.cause)).not.toContain(tokens[0]);
    expect(String(error?.cause)).not.toContain(tokens[256]);
  });

  test("a public preview host stays redacted after its handle closes and the token TTL passes", async () => {
    let echo = "";
    let skew = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);

    const fetchVia: typeof fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);

      return echo && url.endsWith("/public-ports")
        ? Promise.reject(new TypeError(`fetch failed: ${echo}`))
        : fetch(input, init);
    };

    const open = agent37({
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      execUrl: `${fake.url}/exec`,
      public: true,
      fetch: fetchVia,
    });

    await using first = await createSandbox(open);
    await using second = await createSandbox(open);
    const host = new URL((await open.previewUrl(first.id, 3000)).url).host;

    await open.close?.(first.id);
    skew = 7_200_000;
    await open.previewUrl(second.id, 3000);
    echo = `bare ${host}`;

    const error = await open.previewUrl(second.id, 3001).then(
      () => undefined,
      (cause: SandboxError) => cause,
    );

    expect(String(error?.cause)).toContain("bare ");
    expect(String(error?.cause)).not.toContain(host);
  });

  test("a deleted instance's public host stays redacted for five minutes, then drops out", async () => {
    let echo = "";
    let skew = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);

    const fetchVia: typeof fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);

      return echo && url.endsWith("/public-ports")
        ? Promise.reject(new TypeError(`fetch failed: ${echo}`))
        : fetch(input, init);
    };

    const open = agent37({
      apiKey: fake.apiKey,
      baseUrl: fake.url,
      execUrl: `${fake.url}/exec`,
      public: true,
      fetch: fetchVia,
    });

    const first = await createSandbox(open);
    await using second = await createSandbox(open);
    const host = new URL((await open.previewUrl(first.id, 3000)).url).host;

    await first.destroy();
    echo = `bare ${host}`;

    const causeAt = async (port: number) =>
      String(
        await open.previewUrl(second.id, port).then(
          () => undefined,
          (cause: SandboxError) => cause.cause,
        ),
      );

    expect(await causeAt(3000)).not.toContain(host);

    skew = 299_000;
    expect(await causeAt(3001)).not.toContain(host);

    // Past the window nothing is retained, so no other call has to come first to prune it.
    skew = 301_000;
    expect(await causeAt(3002)).toContain(`bare ${host}`);
  });

  test("a signed preview URL over plain http is refused unless it is loopback", async () => {
    let answer = "";

    const p = provider(async (url, init, next) =>
      url.endsWith("/signed-url")
        ? new Response(JSON.stringify({ url: answer, domain_urls: [], port: 3000 }), {
            status: 201,
            headers: { "content-type": "application/json" },
          })
        : next(url, init),
    );

    await using box = await createSandbox(p);

    answer = "http://sb.agent37.app/?a37_token=a37tok_plain";
    await expect(p.previewUrl(box.id, 3000)).rejects.toMatchObject({
      message: expect.stringContaining("unexpected URL"),
    });

    answer = "http://127.0.0.1:3000/?a37_token=a37tok_local";
    expect((await p.previewUrl(box.id, 3000)).url).toBe(answer);
  });

  test("a directory download copies file by file, never through a guest-built tar", async () => {
    const target = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agent37-download-"));

    try {
      await using box = await createSandbox(provider());
      await box.files.write("out/a.txt", "alpha");
      await box.files.write("out/sub/b.txt", "beta");
      const sent = fake.requests.length;

      await box.files.download("out", join(target, "out"));

      expect(await readFile(join(target, "out/a.txt"), "utf8")).toBe("alpha");
      expect(await readFile(join(target, "out/sub/b.txt"), "utf8")).toBe("beta");
      expect(fake.requests.slice(sent).some((r) => /\btar\b/.test(r.body))).toBe(false);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  test("the fake refuses a fixed key, since its exec route runs host commands", async () => {
    const answer = await fetch(`${fake.url}/v1/instances`, {
      headers: { authorization: "Bearer fake-key" },
    });

    expect(answer.status).toBe(401);
    expect(fake.apiKey).not.toBe("fake-key");
  });

  test("a restore from a snapshot takes idleTimeoutMs", async () => {
    const adapter = provider();
    await using box = await createSandbox(adapter);
    const { id } = await box.snapshot();

    try {
      await using restored = await createSandbox(adapter, { from: id, idleTimeoutMs: 600_000 });
      const [fork] = posts(`/v1/instances/${id}/fork`).slice(-1);

      expect(restored.id).not.toBe(id);
      expect(fork).toMatchObject({ auto_sleep: true, idle_timeout_seconds: 600 });
    } finally {
      await deleteSnapshot(adapter, id);
    }
  });

  test("labels named like the adapter's own markers are refused before a create", async () => {
    const creates = posts("/v1/instances").length;

    await expect(
      createSandbox(provider(), { labels: { sandbox_sdk_snapshot: "someone" } }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(posts("/v1/instances").length).toBe(creates);
  });
});
