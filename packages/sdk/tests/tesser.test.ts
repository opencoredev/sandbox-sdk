import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import type { JsonValue } from "../src/shared/json.js";
import { tesser } from "../src/providers/tesser/index.js";
import { markerKeyOf, parseMarker, sealMarker } from "../src/providers/tesser/api.js";
import { envPrefix, envScript, exportScript } from "../src/providers/tesser/exec.js";

const org = "org_0123456789ab";
const token = `tsr_api_${"0".repeat(64)}`;
const fake = mkdtempSync(join(tmpdir(), "tesser-fake-"));
const outputCap = 256 * 1024;

const fakeBin = join(fake, "bin");

// `sudo -n` on the fake box runs the command as this user.
mkdirSync(fakeBin);

writeFileSync(join(fakeBin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', {
  mode: 0o755,
});

afterAll(() => rmSync(fake, { recursive: true, force: true }));

/** A provider whose fetch records every request and answers each with a 500. */
function recording() {
  const requests: { method: string; url: string }[] = [];

  const provider = tesser({
    token,
    orgId: org,
    fetch: async (url, init) => {
      requests.push({ method: init.method ?? "GET", url });

      return new Response("{}", { status: 500 });
    },
  });

  return { provider, requests };
}

interface FakeBox {
  id: string;
  power: "launching" | "awake" | "asleep";
  createdAt: string;
}

const boxJson = (box: FakeBox) => ({
  boxId: box.id,
  class: "workbench",
  power: box.power,
  createdAt: box.createdAt,
  owner: { type: "member", membershipId: "om_1" },
});

const markerFile = (id: string) => join(fake, `${id}.marker`);

interface ExecBody {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

/**
 * Runs an exec request on this machine the way boxd does: `bash` in a process group of its own,
 * killed at `timeoutMs`, each stream capped at 256 KiB. Marker reads and writes go to the box's file
 * under `fake`.
 */
async function runLocally(box: FakeBox, body: ExecBody) {
  const answer = (exitCode: number | null, stdout = "", stderr = "") => ({
    exitCode,
    signal: null,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    ms: 1,
  });

  if (body.command.includes("tesser.json")) {
    if (body.command.includes("cat --")) {
      if (existsSync(join(fake, `${box.id}.marker-fail`))) return answer(1);

      return existsSync(markerFile(box.id))
        ? answer(0, readFileSync(markerFile(box.id), "utf8"))
        : answer(44);
    }

    writeFileSync(markerFile(box.id), body.stdin ?? "");

    return answer(0);
  }

  if (body.command.includes("sudo -n mkdir -p /workspace")) {
    // SAFETY: the adapter's setup step sends this JSON document on stdin.
    const setup = JSON.parse(body.stdin ?? "{}") as { marker: string; env: string };

    writeFileSync(markerFile(box.id), setup.marker);
    writeFileSync(join(fake, `${box.id}.env`), setup.env);

    return answer(0);
  }

  const child = spawn("bash", ["-c", body.command], {
    cwd: body.cwd && existsSync(body.cwd) ? body.cwd : fake,
    env: { ...process.env, ...body.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const out: Buffer[] = [];
  const err: Buffer[] = [];

  child.stdout.on("data", (d: Buffer) => out.push(d));
  child.stderr.on("data", (d: Buffer) => err.push(d));
  child.stdin.on("error", () => undefined);
  child.stdin.end(body.stdin === undefined ? undefined : Buffer.from(body.stdin, "utf8"));
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;

    try {
      process.kill(-(child.pid ?? 0), "SIGKILL");
    } catch {}
  }, body.timeoutMs ?? 60_000);

  const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
    child.once("close", (c, s) => resolve([c, s])),
  );

  clearTimeout(timer);
  const stdout = Buffer.concat(out);
  const stderr = Buffer.concat(err);

  return {
    exitCode: code,
    signal,
    stdout: stdout.subarray(0, outputCap).toString("utf8"),
    stderr: stderr.subarray(0, outputCap).toString("utf8"),
    stdoutTruncated: stdout.length > outputCap,
    stderrTruncated: stderr.length > outputCap,
    timedOut,
    ms: 1,
  };
}

/** Some of the names tesser's exec `env` refuses because they can run code. */
const refusedEnv = /^(PAGER|EDITOR|NODE_OPTIONS|GIT_.*|BUN_.*)$/;

type Hook = (box: FakeBox, body: ExecBody) => Response | Promise<Response | undefined> | undefined;

/** A fake tesser API over `boxes`; exec runs locally; touch can be slowed with `touchDelayMs`. */
function fakeApi(
  boxes: FakeBox[],
  options: {
    touchDelayMs?: number;
    createDelayMs?: number;
    token?: string;
    markerSecret?: string;
    exec?: Hook;
  } = {},
) {
  const requests: { method: string; path: string; body?: ExecBody }[] = [];
  const ok = (body: JsonValue) => new Response(JSON.stringify(body), { status: 200 });

  const failure = (status: number, code: string, message = "x") =>
    new Response(JSON.stringify({ error: { code, message } }), { status });

  let created = 0;

  const provider = tesser({
    token: options.token ?? token,
    orgId: org,
    markerSecret: options.markerSecret,
    fetch: async (url, init) => {
      const method = init.method ?? "GET";
      const path = new URL(url).pathname.replace(`/v1/${org}`, "");
      // SAFETY: the adapter sends JSON bodies, and only exec bodies are read as ExecBody.
      const body = init.body ? (JSON.parse(String(init.body)) as ExecBody) : undefined;

      requests.push({ method, path, body });

      if (path === "/account") return ok({ membership: { id: "om_1", role: "admin" } });

      if (path === "/boxes" && method === "GET") return ok({ boxes: boxes.map(boxJson) });

      if (path === "/boxes" && method === "POST") {
        const box = makeBox("awake", undefined, ++created);

        boxes.push(box);

        // Like fetch, the answer is lost to a caller whose signal fires, though the box was made.
        if (options.createDelayMs)
          await new Promise((resolve, reject) => {
            setTimeout(resolve, options.createDelayMs);
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });

        return ok({ box: boxJson(box) });
      }

      const id = /\/box(?:es)?\/(box_[a-z0-9]+)/.exec(path)?.[1];
      const box = boxes.find((b) => b.id === id);

      if (!box) return failure(404, "box_not_found");

      if (path.endsWith("/exec")) {
        if (!body) return failure(400, "invalid_request");
        const refused = Object.keys(body.env ?? {}).find((key) => refusedEnv.test(key));

        if (refused) return failure(400, "invalid_request", `${refused} can run code on the box`);

        if (box.power === "asleep") return failure(409, "box_asleep_waking");

        if (box.power === "launching") return failure(409, "boxd_offline");
        const hooked = await options.exec?.(box, body);

        return hooked ?? ok(await runLocally(box, body));
      }

      if (path.endsWith("/fork")) {
        const copy = makeBox("launching", undefined, ++created);

        if (existsSync(markerFile(box.id)))
          writeFileSync(markerFile(copy.id), readFileSync(markerFile(box.id)));
        boxes.push(copy);

        return ok({ boxes: [boxJson(copy)] });
      }

      if (path.endsWith("/touch")) {
        if (options.touchDelayMs) await new Promise((r) => setTimeout(r, options.touchDelayMs));
        box.power = "awake";
      } else if (path.endsWith("/sleep")) box.power = "asleep";
      else if (path.endsWith("/rm")) {
        boxes.splice(boxes.indexOf(box), 1);

        return ok({ box: { ...boxJson(box), power: "gone" } });
      }

      return ok({ box: boxJson(box) });
    },
  });

  const execs = () => requests.filter((r) => r.path.endsWith("/exec"));

  return { provider, requests, boxes, execs };
}

interface MarkerFields {
  id?: string;
  kind: "sandbox" | "snapshot";
  key?: string;
  labels: Record<string, string>;
}

const markerKey = (secret = token) => markerKeyOf(secret, "https://api.tesser.sh", org);

/** Writes a box's marker as the adapter would, signed with `secret` (the token by default). */
const marker = (
  boxId: string,
  value: Omit<MarkerFields, "labels"> & { id: string; labels?: Record<string, string> },
  secret?: string,
) =>
  writeFileSync(
    markerFile(boxId),
    sealMarker({ ...value, labels: value.labels ?? {} }, markerKey(secret)),
  );

let boxCounter = 0;

/** A fresh box with the given marker. */
function makeBox(power: FakeBox["power"], value: MarkerFields | undefined, created = 0): FakeBox {
  const n = ++boxCounter;
  const id = `box_${n.toString(16).padStart(16, "0")}`;

  if (value) marker(id, { id, ...value });

  return { id, power, createdAt: new Date(Date.UTC(2026, 0, 1, 0, created)).toISOString() };
}

const run = (
  provider: ReturnType<typeof tesser>,
  id: string,
  command: string,
  extra: {
    timeoutMs?: number;
    stdin?: string;
    signal?: AbortSignal;
    env?: Record<string, string>;
  } = {},
) => {
  let stdout = "";
  let stderr = "";

  return provider
    .exec(id, {
      command,
      cwd: "/",
      env: extra.env ?? {},
      stdin: extra.stdin,
      signal: extra.signal,
      timeoutMs: extra.timeoutMs ?? 10_000,
      onChunk: (chunk) => {
        if (chunk.stream === "stdout") stdout += chunk.text;
        else stderr += chunk.text;
      },
    })
    .then((result) => ({ ...result, stdout, stderr }));
};

describe("tesser adapter", () => {
  test("options tesser cannot honor are refused before any request", async () => {
    const { provider, requests } = recording();

    for (const options of [
      { size: { cpu: 3, memoryMb: 6144 } },
      { size: { cpu: 2, memoryMb: 8192, diskGb: 80 } },
      { timeoutMs: 60_000 },
      { idleTimeoutMs: 600_000 },
      { network: "none" as const },
    ])
      await expect(createSandbox(provider, options)).rejects.toMatchObject({
        code: "unsupported",
      });

    expect(requests).toHaveLength(0);
  });

  test("an error answer maps by tesser's code, and a create that failed on the server is outcome_unknown", async () => {
    const answers = [
      { status: 503, code: "fleet_full", expected: "unavailable" },
      { status: 402, code: "credit_exhausted", expected: "quota" },
      { status: 401, code: "unauthorized", expected: "auth" },
      { status: 500, code: "internal", expected: "outcome_unknown" },
    ];

    for (const { status, code, expected } of answers) {
      const failing = tesser({
        token,
        orgId: org,
        fetch: async () =>
          new Response(JSON.stringify({ error: { code, message: "x" } }), { status }),
        requestTimeoutMs: 2_000,
      });

      await expect(createSandbox(failing, { size: "small" })).rejects.toMatchObject({
        code: expected,
      });
    }
  });

  test("a token and org id with surrounding whitespace are trimmed", async () => {
    const urls: string[] = [];
    const headers: string[] = [];

    const provider = tesser({
      token: ` ${token}\n`,
      orgId: ` ${org} `,
      fetch: async (url, init) => {
        urls.push(url);
        headers.push(new Headers(init.headers).get("authorization") ?? "");

        return new Response(JSON.stringify({ boxes: [] }), { status: 200 });
      },
    });

    await provider.api.request("GET", "/boxes");
    expect(urls[0]).toContain(`/v1/${org}/boxes`);
    expect(headers[0]).toBe(`Bearer ${token}`);
  });

  test("the create env beats what the login shell set, and a call's own value beats both", () => {
    const script = envScript({ A: "it's", B: "x\ny", PATH: "/created/bin", "not a name": "z" });

    const result = spawnSyncBash(
      `. /dev/stdin <<'EOF'\n${script}${exportScript({ B: "mine" })}EOF\nprintf '%s|%s|%s' "$A" "$B" "$PATH"`,
      { B: "login", PATH: `/login/bin:${process.env.PATH ?? ""}` },
    );

    expect(result).toBe("it's|mine|/created/bin");
    expect(script).not.toContain("not a name");
  });

  test("a command the cancel marked before it started exits before it runs", () => {
    const tag = `t-${randomBytes(8).toString("hex")}`;
    const killed = "/tmp/.sandbox-sdk/killed";
    const ran = join(fake, `ran-${tag}`);

    mkdirSync(killed, { recursive: true });
    writeFileSync(join(killed, tag), "");

    try {
      expect(() =>
        spawnSyncBash(`${envPrefix}touch ${ran}`, { SANDBOX_SDK_TESSER_RUN: tag }),
      ).toThrow();
      expect(existsSync(ran)).toBe(false);
    } finally {
      rmSync(join(killed, tag), { force: true });
    }
  });
});

function spawnSyncBash(command: string, env: Record<string, string>) {
  return execFileSync("bash", ["-c", command], { env: { ...process.env, ...env } }).toString();
}

describe("tesser adapter over a fake exec", () => {
  test("a run maps onto one exec call: command, cwd, env, stdin and timeout, and the exit code and output come back", async () => {
    const { provider, execs, boxes } = fakeApi([]);
    const box = await createSandbox(provider, { env: { FROM_CREATE: "c" } });
    const before = execs().length;
    const dir = mkdtempSync(join(fake, "cwd-"));

    const result = await box.run(`printf '%s:%s:' "$PWD" "$GREETING"; cat; echo oops >&2; exit 3`, {
      cwd: dir,
      env: { GREETING: "hi", EDITOR: "it's vi" },
      stdin: "from-stdin",
      timeoutMs: 20_000,
    });

    expect(result).toMatchObject({
      exitCode: 3,
      stdout: `${dir}:hi:from-stdin`,
      stderr: "oops\n",
      timedOut: false,
    });
    const sent = execs().slice(before);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ cwd: dir, stdin: "from-stdin", timeoutMs: 20_000 });
    expect(Object.keys(sent[0]?.body?.env ?? {})).toEqual(["SANDBOX_SDK_TESSER_RUN"]);
    expect(sent[0]?.body?.command).toContain(`export EDITOR='it'\\''s vi'`);
    expect(readFileSync(join(fake, `${boxes[0]?.id}.env`), "utf8")).toContain("FROM_CREATE");
    await box.destroy();
  });

  test("a network failure after the command was sent is outcome_unknown and never sent again", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    let sends = 0;

    const { provider } = fakeApi([box], {
      exec: (_box, body) => {
        if (!body.command.includes("touch")) return undefined;
        sends++;
        throw new TypeError("fetch failed: socket hang up");
      },
    });

    await expect(run(provider, box.id, "touch /tmp/once")).rejects.toMatchObject({
      code: "outcome_unknown",
      retryable: false,
    });
    expect(sends).toBe(1);
  });

  test("a 5xx on a command is outcome_unknown and never sent again; on a file read it is unavailable", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    let sends = 0;

    const { provider } = fakeApi([box], {
      exec: (_box, body) => {
        if (!body.command.includes("append") && !body.command.includes("import base64")) return;
        sends++;

        return new Response(JSON.stringify({ error: { code: "internal", message: "x" } }), {
          status: 502,
        });
      },
    });

    await expect(run(provider, box.id, "echo append >> /tmp/log")).rejects.toMatchObject({
      code: "outcome_unknown",
      retryable: false,
    });
    expect(sends).toBe(1);
    await expect(provider.files.read(box.id, "/etc/hostname")).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
    });
  });

  test("a sleeping box is woken and the command sent again, once it ran nowhere", async () => {
    const box = makeBox("asleep", { kind: "sandbox", labels: {} });
    const { provider, requests } = fakeApi([box]);

    expect(await run(provider, box.id, "echo up")).toMatchObject({ exitCode: 0, stdout: "up\n" });
    expect(requests.filter((r) => r.path.endsWith("/touch"))).toHaveLength(1);
    expect(box.power).toBe("awake");
  });

  test("a command longer than five minutes is unsupported and nothing is sent", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider, execs } = fakeApi([box]);

    await expect(run(provider, box.id, "sleep 600", { timeoutMs: 300_001 })).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(execs()).toHaveLength(0);
  });

  test("an own-AWS org's 403 and an old boxd's 400 are unsupported with what to do", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });

    const answers: [number, string, string, RegExp][] = [
      [403, "forbidden", "commands over the API run only on boxes in tesser's cloud", /own-AWS/],
      [
        400,
        "invalid_request",
        "box_1's boxd is too old to run commands over the API",
        /boxd\/update/,
      ],
    ];

    for (const [status, code, message, hint] of answers) {
      const { provider } = fakeApi([box], {
        exec: () => new Response(JSON.stringify({ error: { code, message } }), { status }),
      });

      await expect(run(provider, box.id, "true")).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringMatching(hint),
      });
    }
  });

  test("a cancel kills the command's whole process group, children included", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const late = join(fake, `late-${box.id}`);
    const controller = new AbortController();

    setTimeout(() => controller.abort(), 500);
    const started = Date.now();

    const result = await run(provider, box.id, `(sleep 2; touch ${late}) & sleep 30`, {
      signal: controller.signal,
    });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(8_000);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(existsSync(late)).toBe(false);
  });

  test("a cancel that reaches the box before the command does keeps the command from running", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const ran = join(fake, `ran-${box.id}`);
    let killedAt: Promise<void> | undefined;
    let killDone = () => {};

    const { provider } = fakeApi([box], {
      exec: async (_box, body) => {
        if (body.command.includes("SANDBOX_SDK_TESSER_RUN=$1")) {
          const answer = await runLocally(box, body);

          killDone();

          return new Response(JSON.stringify(answer));
        }

        if (body.command.includes(ran)) {
          killedAt = new Promise((resolve) => (killDone = resolve));
          await new Promise((resolve) => setTimeout(resolve, 600));
          await killedAt;
        }

        return undefined;
      },
    });

    const result = await run(provider, box.id, `touch ${ran}`, { timeoutMs: 300 });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(ran)).toBe(false);
  });

  test("a timed-out command's output that arrives after the kill still reaches the caller", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const result = await run(provider, box.id, "echo step-one; sleep 30", { timeoutMs: 500 });

    expect(result).toMatchObject({ exitCode: null, timedOut: true, stdout: "step-one\n" });
  });

  test("a create cancelled while tesser makes the box removes the box once it arrives", async () => {
    const { provider, boxes, requests } = fakeApi([], { createDelayMs: 400 });
    const controller = new AbortController();

    setTimeout(() => controller.abort(), 100);
    await expect(createSandbox(provider, { signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(boxes).toHaveLength(0);
    expect(requests.some((r) => r.path.endsWith("/rm"))).toBe(true);
  });

  test("a cancelled command that cannot be confirmed killed is outcome_unknown", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });

    const { provider } = fakeApi([box], {
      exec: (_box, body) =>
        body.command.includes("SANDBOX_SDK_TESSER_RUN=$1")
          ? new Response(
              JSON.stringify({
                exitCode: 1,
                signal: null,
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
                ms: 1,
              }),
            )
          : undefined,
    });

    await expect(run(provider, box.id, "sleep 3", { timeoutMs: 300 })).rejects.toMatchObject({
      code: "outcome_unknown",
    });
  });

  test("output past 256 KiB is cut and says so", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const result = await run(provider, box.id, `head -c 300000 /dev/zero | tr '\\0' a`);

    expect(result.stdout).toHaveLength(outputCap);
    expect(result.stderr).toContain("stdout passed 256 KiB and was cut");
  });

  test("stdin past 256 KiB and a command past the API's limit are staged in files and still run", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider, execs } = fakeApi([box]);
    const stdin = "s".repeat(400_000);
    const long = `: ${"x".repeat(70_000)}; wc -c`;
    const result = await run(provider, box.id, long, { stdin });

    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout.trim()).toBe("400000");

    for (const sent of execs()) {
      expect(sent.body?.command.length ?? 0).toBeLessThan(65_536);
      expect(Buffer.byteLength(sent.body?.stdin ?? "")).toBeLessThanOrEqual(256 * 1024);
    }
  });

  test("files over exec: a binary file larger than a chunk round-trips, ranges read, and a directory is refused", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const dir = mkdtempSync(join(fake, "files-"));
    const path = join(dir, "blob.bin");
    const bytes = new Uint8Array(randomBytes(1_000_000));

    await provider.files.write(box.id, path, bytes, { mode: 0o600 });
    expect(Buffer.compare(readFileSync(path), Buffer.from(bytes))).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["blob.bin"]);

    expect(
      Buffer.compare(Buffer.from(await provider.files.read(box.id, path)), Buffer.from(bytes)),
    ).toBe(0);
    expect(
      Buffer.from(
        await provider.files.readRange!(box.id, path, { offset: 200_000, length: 300_000 }),
      ),
    ).toEqual(Buffer.from(bytes.subarray(200_000, 500_000)));

    const linked = join(dir, "linked.bin");

    execFileSync("ln", [path, linked]);
    const smaller = new Uint8Array(randomBytes(300_000));

    await provider.files.write(box.id, path, smaller);
    expect(Buffer.compare(readFileSync(linked), Buffer.from(smaller))).toBe(0);
    rmSync(linked);

    await expect(provider.files.read(box.id, "/dev/zero")).rejects.toMatchObject({
      code: "invalid_argument",
    });

    mkdirSync(join(dir, "sub"));
    await expect(provider.files.write(box.id, join(dir, "sub"), bytes)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(provider.files.read(box.id, join(dir, "missing"))).rejects.toMatchObject({
      code: "file_not_found",
    });
    expect(readdirSync(dir).sort()).toEqual(["blob.bin", "sub"]);
  });
});

describe("tesser markers and lookups over a fake exec", () => {
  test("deleteSnapshot never removes a sleeping sandbox: it wakes it, reads the marker, puts it back and refuses", async () => {
    const sandbox = makeBox("asleep", { kind: "sandbox", labels: {} });
    const unmarked = makeBox("asleep", undefined);
    const { provider, requests, boxes } = fakeApi([sandbox, unmarked]);

    for (const box of [sandbox, unmarked]) {
      await expect(provider.deleteSnapshot?.(box.id)).rejects.toMatchObject({
        code: "invalid_argument",
      });
      expect(box.power).toBe("asleep");
    }

    expect(requests.some((r) => r.path.endsWith("/rm"))).toBe(false);
    expect(boxes).toHaveLength(2);
  });

  test("a snapshot is a sleeping copy marked a snapshot, woken before exec, and a sandbox restores from it", async () => {
    const { provider, boxes } = fakeApi([]);
    const box = await createSandbox(provider, { labels: { app: "x" } });
    const snap = await box.snapshot();
    const copy = boxes.find((b) => b.id === snap.id);

    expect(copy?.power).toBe("asleep");
    expect(parseMarker(readFileSync(markerFile(snap.id), "utf8"), markerKey())).toMatchObject({
      id: snap.id,
      kind: "snapshot",
    });
    const restored = await createSandbox(provider, { from: snap.id });

    expect(restored.id).not.toBe(snap.id);
    expect((await restored.run("echo ok")).stdout).toBe("ok\n");
  });

  test("deleteSnapshot removes a box whose own marker names it a snapshot, and reports one already gone", async () => {
    const snapshot = makeBox("asleep", { kind: "snapshot", labels: {} });
    // A restored sandbox's disk still carries its snapshot's marker until setup: not a snapshot itself.
    const copy = makeBox("asleep", undefined);

    marker(copy.id, { id: snapshot.id, kind: "snapshot", labels: {} });
    const { provider, requests } = fakeApi([snapshot, copy]);

    await expect(provider.deleteSnapshot?.(copy.id)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await provider.deleteSnapshot?.(snapshot.id)).toBe(true);
    expect(requests.filter((r) => r.path.endsWith("/rm"))).toHaveLength(1);
    expect(await provider.deleteSnapshot?.(snapshot.id)).toBe(false);
  });

  test("find wakes a sleeping keyed sandbox instead of missing it, and puts back the boxes that are not the key's", async () => {
    const other = makeBox("asleep", { kind: "sandbox", key: "other", labels: {} }, 1);
    const snapshot = makeBox("asleep", { kind: "snapshot", labels: {} }, 2);
    const mine = makeBox("asleep", { kind: "sandbox", key: "mine", labels: { a: "b" } }, 3);
    const { provider } = fakeApi([other, snapshot, mine]);

    expect(await provider.list({})).toEqual([]);
    expect([other, snapshot, mine].map((b) => b.power)).toEqual(["asleep", "asleep", "asleep"]);

    expect(await provider.find("mine")).toMatchObject({
      id: mine.id,
      key: "mine",
      labels: { a: "b" },
      state: "running",
    });
    expect([other.power, snapshot.power, mine.power]).toEqual(["asleep", "asleep", "awake"]);
  });

  test("a sleeping box connect reported is the first one find wakes", async () => {
    const others = [1, 2, 3, 4, 5].map((n) =>
      makeBox("asleep", { kind: "sandbox", key: `k${n}`, labels: {} }, n),
    );

    const stored = makeBox("asleep", { kind: "sandbox", key: "stored", labels: {} }, 9);
    const { provider, requests } = fakeApi([...others, stored]);

    expect(await provider.connect(stored.id)).toMatchObject({ id: stored.id, state: "paused" });
    expect(requests.some((r) => r.path.endsWith("/touch"))).toBe(false);
    expect(await provider.find("stored")).toMatchObject({ id: stored.id });
    expect(requests.filter((r) => r.path.endsWith("/touch"))).toHaveLength(1);
  });

  test("connect never wakes a snapshot, and a command on one is refused and the snapshot put back to sleep", async () => {
    const snapshot = makeBox("asleep", { kind: "snapshot", labels: {} });
    const { provider, requests, execs } = fakeApi([snapshot]);

    expect(await provider.connect(snapshot.id)).toMatchObject({ state: "paused" });
    expect(requests.some((r) => r.path.endsWith("/touch"))).toBe(false);

    await expect(run(provider, snapshot.id, "touch /tmp/x")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(snapshot.power).toBe("asleep");
    expect(execs().filter((r) => r.body?.command.includes("touch /tmp/x"))).toEqual([]);
  });

  test("a marker the guest rewrote to claim another key or labels is no marker", async () => {
    const victim = makeBox("asleep", { kind: "sandbox", key: "victim", labels: {} }, 1);
    const attacker = makeBox("awake", undefined, 2);
    const resigned = makeBox("awake", undefined, 3);

    writeFileSync(
      markerFile(attacker.id),
      JSON.stringify({ id: attacker.id, kind: "sandbox", key: "victim", labels: {}, mac: "AAAA" }),
    );
    marker(resigned.id, { id: resigned.id, kind: "sandbox", key: "victim" }, "another-secret");
    const { provider } = fakeApi([victim, attacker, resigned]);

    expect(await provider.list({})).toEqual([]);
    expect(await provider.find("victim")).toMatchObject({ id: victim.id, key: "victim" });
    await expect(provider.connect(attacker.id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("a marker verifies only with its own MAC: changing the id, kind, key or a label breaks it", () => {
    const key = markerKey();
    const text = sealMarker({ id: "box_1", kind: "sandbox", key: "k", labels: { a: "b" } }, key);

    expect(parseMarker(text, key)).toEqual({
      id: "box_1",
      kind: "sandbox",
      key: "k",
      labels: { a: "b" },
    });

    for (const [from, to] of [
      ['"id":"box_1"', '"id":"box_2"'],
      ['"kind":"sandbox"', '"kind":"snapshot"'],
      ['"key":"k"', '"key":"other"'],
      ['"labels":{"a":"b"}', '"labels":{"a":"c"}'],
    ] as const)
      expect(parseMarker(text.replace(from, to), key)).toBeUndefined();

    expect(parseMarker(text, markerKey("another-secret"))).toBeUndefined();
  });

  test("markerSecret signs markers in place of the token, so a new token finds the same sandbox", async () => {
    const box = makeBox("asleep", undefined);

    marker(box.id, { id: box.id, kind: "sandbox", key: "stable" }, "app-secret");

    const rotated = fakeApi([box], {
      token: `tsr_api_${"1".repeat(64)}`,
      markerSecret: "app-secret",
    });

    expect(await rotated.provider.find("stable")).toMatchObject({ id: box.id });
  });

  test("a pause waits out a wake a timed-out command left running, so the box stays asleep", async () => {
    const box = makeBox("asleep", { kind: "sandbox", labels: {} });
    const { provider, execs } = fakeApi([box], { touchDelayMs: 400 });

    expect(await run(provider, box.id, "true")).toMatchObject({ exitCode: 0 });
    await provider.pause?.(box.id);
    const sent = execs().length;

    // The command times out while its wake still runs: it is never sent.
    expect(await run(provider, box.id, "true", { timeoutMs: 50 })).toMatchObject({
      timedOut: true,
    });
    await provider.pause?.(box.id);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(box.power).toBe("asleep");
    expect(execs().length).toBe(sent + 1);
  });

  test("lookups from two provider instances never put each other's chosen box back to sleep", async () => {
    const boxA = makeBox("asleep", { kind: "sandbox", key: "inst-a", labels: {} }, 1);
    const boxB = makeBox("asleep", { kind: "sandbox", key: "inst-b", labels: {} }, 2);
    const boxes = [boxA, boxB];
    const one = fakeApi(boxes, { touchDelayMs: 50 });
    const two = fakeApi(boxes, { touchDelayMs: 50 });

    const [foundA, foundB] = await Promise.all([
      one.provider.find("inst-a"),
      two.provider.find("inst-b"),
    ]);

    expect(foundA).toMatchObject({ id: boxA.id });
    expect(foundB).toMatchObject({ id: boxB.id });
    expect([boxA.power, boxB.power]).toEqual(["awake", "awake"]);
  });

  test("list fails when an awake box can't be read, rather than leave it out", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: { reap: "me" } });
    const { provider } = fakeApi([box]);
    const failFlag = join(fake, `${box.id}.marker-fail`);

    writeFileSync(failFlag, "");

    try {
      await expect(provider.list({ reap: "me" })).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      rmSync(failFlag, { force: true });
    }

    expect(await provider.list({ reap: "me" })).toMatchObject([{ id: box.id }]);
  });
});
