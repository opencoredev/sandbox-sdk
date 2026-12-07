import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { connectSandbox, createSandbox } from "../src/index.js";
import type { JsonValue } from "../src/shared/json.js";
import { tesser } from "../src/providers/tesser/index.js";
import { markerKeyOf, parseMarker, sealMarker } from "../src/providers/tesser/api.js";
import {
  execDir,
  execFrame,
  killCommand,
  launcher,
  writeCommand,
} from "../src/providers/tesser/exec.js";
import { isTarget, keyFile, readKeyHeader } from "../src/providers/tesser/ssh.js";

const org = "org_0123456789ab";
const token = `tsr_api_${"0".repeat(64)}`;

/** A provider whose fetch records every request and answers each with `answer`. */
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

/** Runs `command` locally under `sh -c` with `stdin`, like sshd would in the box. */
function guest(command: string, stdin?: Uint8Array) {
  const child = spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];

  child.stdout.on("data", (d: Buffer) => out.push(d));
  child.stderr.on("data", (d: Buffer) => err.push(d));
  child.stdin.end(stdin);

  const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once("close", (status) =>
      resolve({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    ),
  );

  return { child, done };
}

// A fake `ssh` on PATH that runs the remote command locally, so the adapter's real launcher, killer and
// writer run as they would in a box. A box's marker is `$FAKE/<ip>.marker`; every call's arguments are
// logged to `$FAKE/log`; `$FAKE/kill-fails` makes the killer fail. `$FAKE/<ip>.dead` is a master that
// died with its box unreachable at that address: `-O check` and every new session fail until a touch
// wakes the box.
const fake = mkdtempSync(join(tmpdir(), "tesser-fake-"));
const savedPath = process.env.PATH;

const fakeSsh = `#!/bin/sh
printf '%s\\n' "$*" >> "${fake}/log"
ip=
for a; do case $a in ubuntu@*) ip=\${a#ubuntu@} ;; esac; last=$a; done
for a; do [ "$a" = -O ] && { [ -e "${fake}/$ip.dead" ] && exit 255; exit 0; }; done
[ -e "${fake}/$ip.dead" ] && exit 255
[ "$last" = true ] && exit 0
case $last in
  *tesser.json*)
    [ -e "${fake}/$ip.marker-fail" ] && exit 255
    [ -e "${fake}/$ip.marker" ] || exit 44
    cat "${fake}/$ip.marker"
    exit 0 ;;
  *"kill -KILL"*) [ -e "${fake}/kill-fails" ] && exit 1 ;;
esac
exec sh -c "$last"
`;

beforeAll(() => {
  mkdirSync(join(fake, "bin"));
  writeFileSync(join(fake, "bin", "ssh"), fakeSsh, { mode: 0o755 });
  process.env.PATH = `${join(fake, "bin")}:${savedPath ?? ""}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(fake, { recursive: true, force: true });
});

const hostKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`;

interface FakeBox {
  id: string;
  ip: string;
  power: "awake" | "asleep";
  createdAt: string;
}

const boxJson = (box: FakeBox) => ({
  boxId: box.id,
  class: "workbench",
  power: box.power,
  createdAt: box.createdAt,
  ip: box.power === "awake" ? box.ip : null,
  sshPort: 22,
  hostKeys: [hostKey],
  owner: { type: "member", membershipId: "om_1" },
});

/** A fake tesser API over `boxes`; touch can be slowed with `touchDelayMs`. */
function fakeApi(
  boxes: FakeBox[],
  options: { touchDelayMs?: number; token?: string; markerSecret?: string } = {},
) {
  const requests: { method: string; path: string }[] = [];
  const ok = (body: JsonValue) => new Response(JSON.stringify(body), { status: 200 });

  const provider = tesser({
    token: options.token ?? token,
    orgId: org,
    markerSecret: options.markerSecret,
    fetch: async (url, init) => {
      const method = init.method ?? "GET";
      const path = new URL(url).pathname.replace(`/v1/${org}`, "");

      requests.push({ method, path });

      if (path === "/account/key") return ok({});

      if (path === "/account") return ok({ membership: { id: "om_1", role: "admin" } });

      if (path === "/boxes" && method === "GET") return ok({ boxes: boxes.map(boxJson) });
      const id = /\/box(?:es)?\/(box_[a-z0-9]+)/.exec(path)?.[1];
      const box = boxes.find((b) => b.id === id);

      if (!box)
        return new Response(JSON.stringify({ error: { code: "box_not_found", message: "x" } }), {
          status: 404,
        });

      if (path.endsWith("/touch")) {
        if (options.touchDelayMs) await new Promise((r) => setTimeout(r, options.touchDelayMs));
        box.power = "awake";
        rmSync(join(fake, `${box.ip}.dead`), { force: true });
      } else if (path.endsWith("/sleep")) box.power = "asleep";
      else if (path.endsWith("/rm")) {
        boxes.splice(boxes.indexOf(box), 1);

        return ok({ box: { ...boxJson(box), power: "gone" } });
      }

      return ok({ box: boxJson(box) });
    },
  });

  return { provider, requests, boxes };
}

/** What the fake box's marker file holds; `id` defaults to the box's own. */
interface MarkerFields {
  id?: string;
  kind: "sandbox" | "snapshot";
  key?: string;
  labels: Record<string, string>;
}

const markerKey = (secret = token) => markerKeyOf(secret, "https://api.tesser.sh", org);

/** Writes a box's marker as the adapter would, signed with `secret` (the token by default). */
const marker = (
  ip: string,
  value: Omit<MarkerFields, "labels"> & { id: string; labels?: Record<string, string> },
  secret?: string,
) =>
  writeFileSync(
    join(fake, `${ip}.marker`),
    sealMarker({ ...value, labels: value.labels ?? {} }, markerKey(secret)),
  );

const fakeLog = () =>
  existsSync(join(fake, "log")) ? readFileSync(join(fake, "log"), "utf8") : "";

let boxCounter = 0;

/** A fresh box with its own fake address and the given marker. */
function makeBox(power: FakeBox["power"], value: MarkerFields | undefined, created = 0): FakeBox {
  const n = ++boxCounter;
  const id = `box_${n.toString(16).padStart(16, "0")}`;
  const ip = `127.0.${Math.floor(n / 250)}.${(n % 250) + 1}`;

  if (value) marker(ip, { id, ...value });

  return { id, ip, power, createdAt: new Date(Date.UTC(2026, 0, 1, 0, created)).toISOString() };
}

const noop = () => undefined;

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
        fetch: async (url) =>
          url.endsWith("/account/key")
            ? new Response(JSON.stringify({ publicKeys: [] }), { status: 200 })
            : new Response(JSON.stringify({ error: { code, message: "x" } }), { status }),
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

  test("the generated key is an OpenSSH ed25519 key, shared by every provider in the process", () => {
    const generated = keyFile(undefined);

    expect(keyFile(undefined)).toBe(generated);
    expect(generated.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+$/);
    expect(keyFile(readFileSync(generated.path, "utf8")).publicKey).toBe(generated.publicKey);

    const keygen = spawnSync("ssh-keygen", ["-y", "-f", generated.path], { encoding: "utf8" });

    if (keygen.status === 0)
      expect(keygen.stdout.trim().split(" ").slice(0, 2).join(" ")).toBe(generated.publicKey);
  });

  test("provider instances made per request register one key between them", async () => {
    const own = `tsr_api_${"1".repeat(64)}`;
    let puts = 0;

    for (let i = 0; i < 5; i++) {
      const { provider, requests } = fakeApi([], { token: own });

      expect(await provider.find("nobody")).toBeUndefined();
      puts += requests.filter((r) => r.method === "PUT" && r.path === "/account/key").length;
    }

    expect(puts).toBe(1);
  });

  test("a key that is not an unencrypted OpenSSH private key is invalid_argument", () => {
    expect(() => keyFile("not a key")).toThrow(
      expect.objectContaining({ code: "invalid_argument" }),
    );

    const encrypted = keygen(["-N", "correct horse"]);

    if (encrypted) {
      expect(readKeyHeader(encrypted).kind).toBe("encrypted");
      expect(() => keyFile(encrypted)).toThrow(
        expect.objectContaining({
          code: "invalid_argument",
          message: expect.stringMatching(/passphrase/),
        }),
      );
    }

    // A header whose lengths run past the end of the file is refused, not read out of bounds.
    const truncated = Buffer.concat([
      Buffer.from("openssh-key-v1\0"),
      Buffer.from([0, 0, 0, 4]),
      Buffer.from("no"),
    ]).toString("base64");

    expect(
      readKeyHeader(
        `-----BEGIN OPENSSH PRIVATE KEY-----\n${truncated}\n-----END OPENSSH PRIVATE KEY-----\n`,
      ).kind,
    ).toBe("invalid");
  });

  test("an SSH address from the API is checked before it reaches ssh or known_hosts", () => {
    const good = { ip: "44.200.80.95", port: 20005, hostKeys: [hostKey] };

    expect(isTarget(good)).toBe(true);
    expect(isTarget({ ...good, ip: "2001:db8::1" })).toBe(true);
    expect(isTarget({ ...good, ip: "box.example.com" })).toBe(true);

    for (const bad of [
      { ...good, ip: "-oProxyCommand=touch /tmp/x" },
      { ...good, ip: "1.2.3.4 evil" },
      { ...good, ip: "1.2.3.4\nevil" },
      { ...good, port: 0 },
      { ...good, port: 65_536 },
      { ...good, port: 22.5 },
      { ...good, hostKeys: [] },
      { ...good, hostKeys: [`${hostKey}\n* ssh-ed25519 AAAA`] },
      { ...good, hostKeys: ["@cert-authority * ssh-ed25519 AAAA"] },
    ])
      expect(isTarget(bad)).toBe(false);
  });

  test("the launcher kills a command's whole process group, children included", async () => {
    const tag = `t${Date.now()}`;

    const run = guest(
      launcher,
      execFrame({
        cwd: "/tmp",
        command: "sleep 30 & sleep 30",
        tag,
        env: { A: "b" },
        stdin: undefined,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 500));
    const record = readFileSync(`${execDir}/${tag}`, "utf8").trim();

    expect(spawnSync("sh", ["-c", killCommand(tag)]).status).toBe(0);
    expect((await run.done).status).not.toBe(0);
    expect(spawnSync("sh", ["-c", `kill -0 -${record}`]).status).not.toBe(0);
  });

  test("a cancel that arrives before the command starts keeps it from running", async () => {
    const tag = `c${Date.now()}`;

    expect(spawnSync("sh", ["-c", killCommand(tag)]).status).toBe(0);

    const run = await guest(
      launcher,
      execFrame({ cwd: "/tmp", command: "echo ran", tag, env: {}, stdin: undefined }),
    ).done;

    expect(run.status).toBe(137);
    expect(run.stdout).toBe("");
  });

  test("the launcher takes the command, env and stdin from its stdin, and closes stdin when none is given", async () => {
    const secret = "s3cr3t-value-that-must-not-be-in-argv";
    // Each value stays under Linux's 128 KiB limit on one environment string; together they are
    // far past it, which a single ssh argument could not carry.
    const big = "x".repeat(100 * 1024);
    const longCommand = `: '${"c".repeat(300 * 1024)}'; printf long`;

    const withInput = await guest(
      launcher,
      execFrame({
        cwd: "/tmp",
        command: 'printf "%s|%s|" "$SECRET" "${#BIG}"; cat; printf "|%s" "$PWD"',
        tag: `s${Date.now()}`,
        env: { SECRET: secret, BIG: big, BIG2: big, BIG3: big, BIG4: big },
        stdin: "héllo\n",
      }),
    ).done;

    expect(withInput.status).toBe(0);
    expect(withInput.stdout).toBe(`${secret}|${big.length}|héllo\n|/tmp`);
    expect(launcher).not.toContain(secret);

    // No stdin: the command reads end of file at once instead of waiting.
    const closed = await guest(
      launcher,
      execFrame({
        cwd: "/",
        command: "cat; echo done",
        tag: `n${Date.now()}`,
        env: {},
        stdin: undefined,
      }),
    ).done;

    expect(closed.stdout).toBe("done\n");

    const long = await guest(
      launcher,
      execFrame({
        cwd: "/",
        command: longCommand,
        tag: `l${Date.now()}`,
        env: {},
        stdin: undefined,
      }),
    ).done;

    expect(long).toMatchObject({ status: 0, stdout: "long" });

    const missing = await guest(
      launcher,
      execFrame({
        cwd: "/no/such/dir",
        command: "echo ran",
        tag: `m${Date.now()}`,
        env: {},
        stdin: undefined,
      }),
    ).done;

    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe("");
  });

  test("the writer replaces a file atomically, keeps its mode, and refuses directories without leaving a temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tesser-write-"));

    try {
      const file = join(dir, "a.txt");

      const write = (path: string, data: string, mode?: number) =>
        guest(writeCommand(path, mode), Buffer.from(data)).done;

      expect((await write(file, "one")).status).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o644);
      chmodSync(file, 0o600);
      expect((await write(file, "two")).status).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("two");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect((await write(file, "three", 0o640)).status).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o640);

      mkdirSync(join(dir, "sub"));
      symlinkSync(join(dir, "sub"), join(dir, "link"));
      symlinkSync(join(dir, "loop"), join(dir, "loop"));
      expect((await write(join(dir, "sub"), "x")).status).toBe(21);
      expect((await write(join(dir, "link"), "x")).status).toBe(21);
      expect((await write(join(dir, "loop"), "x")).status).toBe(22);
      expect((await write(join(dir, "missing", "f"), "x")).status).toBe(44);
      expect((await write(join(file, "f"), "x")).status).toBe(24);

      // A symlink to a file is followed: the target changes, the link stays a link.
      symlinkSync(file, join(dir, "file-link"));
      expect((await write(join(dir, "file-link"), "four")).status).toBe(0);
      expect(lstatSync(join(dir, "file-link")).isSymbolicLink()).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("four");

      expect(readdirSync(dir).filter((name) => name.startsWith(".sandbox-sdk-write."))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tesser adapter over a fake ssh", () => {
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
    expect(requests.filter((r) => r.path.endsWith("/sleep"))).toHaveLength(2);
    expect(boxes).toHaveLength(2);
  });

  test("deleteSnapshot removes a box whose own marker names it a snapshot, and reports one already gone", async () => {
    const snapshot = makeBox("asleep", { kind: "snapshot", labels: {} });
    // A restored sandbox's disk still carries its snapshot's marker until setup: not a snapshot itself.
    const copy = makeBox("asleep", undefined);

    marker(copy.ip, { id: snapshot.id, kind: "snapshot", labels: {} });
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

    // list never wakes anything.
    expect(await provider.list({})).toEqual([]);
    expect([other, snapshot, mine].map((b) => b.power)).toEqual(["asleep", "asleep", "asleep"]);

    const found = await provider.find("mine");

    expect(found).toMatchObject({ id: mine.id, key: "mine", labels: { a: "b" }, state: "running" });
    expect(other.power).toBe("asleep");
    expect(snapshot.power).toBe("asleep");
    expect(mine.power).toBe("awake");
    await provider.close?.(mine.id);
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
    await provider.close?.(stored.id);
  });

  test("connect never wakes a snapshot, and a command on one is refused and the snapshot put back to sleep", async () => {
    const snapshot = makeBox("asleep", { kind: "snapshot", labels: {} });
    const { provider, requests } = fakeApi([snapshot]);

    expect(await provider.connect(snapshot.id)).toMatchObject({ state: "paused" });
    expect(requests.some((r) => r.path.endsWith("/touch"))).toBe(false);

    await expect(
      provider.exec(snapshot.id, {
        command: "touch /tmp/x",
        cwd: "/",
        env: {},
        timeoutMs: 5_000,
        onChunk: noop,
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(snapshot.power).toBe("asleep");
    expect(
      fakeLog()
        .split("\n")
        .filter((line) => line.includes(`ubuntu@${snapshot.ip}`) && line.includes("python3")),
    ).toEqual([]);
  });

  test("a command's env and stdin never reach ssh's arguments", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const secret = `sk-${Date.now()}-do-not-leak`;
    let stdout = "";

    const result = await provider.exec(box.id, {
      command: `printf '%s:' "$TOKEN"; cat`,
      cwd: "/tmp",
      env: {
        TOKEN: secret,
        A: "y".repeat(100_000),
        B: "y".repeat(100_000),
        C: "y".repeat(100_000),
      },
      stdin: "piped",
      timeoutMs: 10_000,
      onChunk: (chunk) => {
        if (chunk.stream === "stdout") stdout += chunk.text;
      },
    });

    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(stdout).toBe(`${secret}:piped`);
    expect(fakeLog()).not.toContain(secret);
    await provider.close?.(box.id);
  });

  test("an abort while the box wakes settles the call and the command never starts", async () => {
    const box = makeBox("asleep", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box], { touchDelayMs: 1_500 });
    const proof = join(fake, `ran-${box.id}`);
    const controller = new AbortController();
    const started = Date.now();

    setTimeout(() => controller.abort(), 100);

    const result = await provider.exec(box.id, {
      command: `touch ${proof}`,
      cwd: "/",
      env: {},
      timeoutMs: 60_000,
      signal: controller.signal,
      onChunk: noop,
    });

    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(existsSync(proof)).toBe(false);
    await provider.close?.(box.id);
  });

  test("timeouts on every session at once still kill each command, and a command queued behind them is cancelled without running", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const queued = join(fake, `queued-${box.id}`);
    const started = Date.now();

    const long = Array.from({ length: 8 }, () =>
      provider.exec(box.id, {
        command: "sleep 37.5",
        cwd: "/",
        env: {},
        timeoutMs: 1_000,
        onChunk: noop,
      }),
    );

    const controller = new AbortController();

    setTimeout(() => controller.abort(), 300);

    const late = provider.exec(box.id, {
      command: `touch ${queued}`,
      cwd: "/",
      env: {},
      timeoutMs: 60_000,
      signal: controller.signal,
      onChunk: noop,
    });

    expect(await late).toEqual({ exitCode: null, timedOut: true });

    for (const result of await Promise.all(long))
      expect(result).toEqual({ exitCode: null, timedOut: true });

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(queued)).toBe(false);
    expect(spawnSync("sh", ["-c", "pgrep -f '^sleep 37.5$'"]).status).not.toBe(0);
    await provider.close?.(box.id);
  });

  test("a timed-out command whose group cannot be confirmed killed is outcome_unknown", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);

    writeFileSync(join(fake, "kill-fails"), "");

    try {
      await expect(
        provider.exec(box.id, {
          command: "sleep 3",
          cwd: "/",
          env: {},
          timeoutMs: 300,
          onChunk: noop,
        }),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
    } finally {
      rmSync(join(fake, "kill-fails"), { force: true });
      await provider.close?.(box.id);
    }
  });

  test("files.write refuses a directory with invalid_argument", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const dir = mkdtempSync(join(tmpdir(), "tesser-files-"));

    try {
      await expect(provider.files.write(box.id, dir, new Uint8Array([1]))).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await provider.files.write(box.id, join(dir, "new", "f.bin"), new Uint8Array([0, 255, 1]));
      expect([...readFileSync(join(dir, "new", "f.bin"))]).toEqual([0, 255, 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await provider.close?.(box.id);
    }
  });

  test("even short commands run from a staged script so guest /proc/cmdline never holds the command text", async () => {
    const markerText = `cmd-secret-${Date.now()}`;

    const run = await guest(
      launcher,
      execFrame({
        cwd: "/tmp",
        command: `tr '\\0' ' ' < /proc/$$/cmdline; : ${markerText}`,
        tag: `g${Date.now()}`,
        env: {},
        stdin: undefined,
      }),
    ).done;

    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain(markerText);
  });

  test("a failed marker read during keyed lookup rejects instead of duplicating the sandbox", async () => {
    const box = makeBox("asleep", { kind: "sandbox", key: "k-fail", labels: {} });
    const { provider, requests } = fakeApi([box]);
    const failFlag = join(fake, `${box.ip}.marker-fail`);

    writeFileSync(failFlag, "");

    try {
      await expect(createSandbox(provider, { key: "k-fail" })).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(requests.some((r) => r.method === "POST" && r.path === "/boxes")).toBe(false);
      expect(box.power).toBe("asleep");
    } finally {
      rmSync(failFlag, { force: true });
    }
  });

  test("concurrent key lookups for distinct keys leave both chosen boxes awake", async () => {
    const boxA = makeBox("asleep", { kind: "sandbox", key: "key-a", labels: {} }, 1);
    const boxB = makeBox("asleep", { kind: "sandbox", key: "key-b", labels: {} }, 2);
    const { provider } = fakeApi([boxA, boxB], { touchDelayMs: 50 });

    const [foundA, foundB] = await Promise.all([provider.find("key-a"), provider.find("key-b")]);

    expect(foundA).toMatchObject({ id: boxA.id, state: "running" });
    expect(foundB).toMatchObject({ id: boxB.id, state: "running" });
    expect(boxA.power).toBe("awake");
    expect(boxB.power).toBe("awake");
    await provider.close?.(boxA.id);
    await provider.close?.(boxB.id);
  });

  test("box.run settles within its deadline without waiting on a post-timeout marker removal", async () => {
    const box = makeBox("asleep", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box], { touchDelayMs: 1_500 });
    const handle = await connectSandbox(provider, box.id, { recoverSecrets: false });
    const started = Date.now();

    const result = await handle.run("echo late", { timeoutMs: 40 });

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
    await handle.close();
  });

  test("an awake box whose marker read fails rejects createSandbox({ key }) instead of duplicating", async () => {
    const box = makeBox("awake", { kind: "sandbox", key: "k-awake-fail", labels: {} });
    const { provider, requests } = fakeApi([box]);
    const failFlag = join(fake, `${box.ip}.marker-fail`);

    writeFileSync(failFlag, "");

    try {
      await expect(createSandbox(provider, { key: "k-awake-fail" })).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(requests.some((r) => r.method === "POST" && r.path === "/boxes")).toBe(false);
    } finally {
      rmSync(failFlag, { force: true });
    }
  });

  test("activity marker and PID record stay alive while a background descendant still holds stdout open", async () => {
    const tag = `bg${Date.now()}`;
    const activityPath = join(fake, `act-${tag}`);

    const run = guest(
      launcher,
      execFrame({
        cwd: "/tmp",
        command: "(sleep 2; echo late) & exit 0",
        tag,
        env: {},
        stdin: undefined,
        activityPath,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(existsSync(activityPath)).toBe(true);
    expect(existsSync(`${execDir}/${tag}`)).toBe(true);
    expect(spawnSync("sh", ["-c", killCommand(tag, activityPath)]).status).toBe(0);
    await run.done;
    expect(existsSync(activityPath)).toBe(false);
    expect(existsSync(`${execDir}/${tag}`)).toBe(false);
  });

  test("a marker the guest rewrote to claim another key or labels is no marker", async () => {
    const victim = makeBox("asleep", { kind: "sandbox", key: "victim", labels: {} }, 1);
    const attacker = makeBox("awake", undefined, 2);
    const resigned = makeBox("awake", undefined, 3);

    // What one command in the attacker's sandbox can write: the victim's key, any MAC it likes.
    writeFileSync(
      join(fake, `${attacker.ip}.marker`),
      JSON.stringify({
        id: attacker.id,
        kind: "sandbox",
        key: "victim",
        labels: { team: "a" },
        mac: "AAAA",
      }),
    );
    // A marker signed under another secret (another org's token, say) proves nothing either.
    marker(resigned.ip, { id: resigned.id, kind: "sandbox", key: "victim" }, "another-secret");
    const { provider } = fakeApi([victim, attacker, resigned]);

    expect(await provider.list({})).toEqual([]);
    expect(await provider.find("victim")).toMatchObject({ id: victim.id, key: "victim" });
    await expect(provider.connect(attacker.id)).rejects.toMatchObject({ code: "not_found" });
    await provider.close?.(victim.id);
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
      ['"labels":{"a":"b"}', '"labels":{"a":"b","b":"c"}'],
    ] as const) {
      expect(text).toContain(from);
      expect(parseMarker(text.replace(from, to), key)).toBeUndefined();
    }

    expect(parseMarker(text, markerKey("another-secret"))).toBeUndefined();
  });

  test("markerSecret signs markers in place of the token, so a new token finds the same sandbox", async () => {
    const box = makeBox("asleep", undefined);

    marker(box.ip, { id: box.id, kind: "sandbox", key: "stable" }, "app-secret");

    const rotated = fakeApi([box], {
      token: `tsr_api_${"1".repeat(64)}`,
      markerSecret: "app-secret",
    });

    expect(await rotated.provider.find("stable")).toMatchObject({ id: box.id });
    await rotated.provider.close?.(box.id);
  });

  test("a connection whose master died while the box slept is reopened through a wake", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider, requests } = fakeApi([box]);

    const run = (command: string) =>
      provider.exec(box.id, { command, cwd: "/", env: {}, timeoutMs: 10_000, onChunk: noop });

    expect(await run("true")).toEqual({ exitCode: 0, timedOut: false });
    const touches = requests.filter((r) => r.path.endsWith("/touch")).length;

    // The master exits (ControlPersist, or the box sleeping under it) and the org puts the box to sleep.
    writeFileSync(join(fake, `${box.ip}.dead`), "");
    box.power = "asleep";
    await new Promise((resolve) => setTimeout(resolve, 2_100));

    expect(await run("true")).toEqual({ exitCode: 0, timedOut: false });
    expect(requests.filter((r) => r.path.endsWith("/touch")).length).toBe(touches + 1);
    expect(box.power).toBe("awake");
    await provider.close?.(box.id);
  });

  test("an SSH drop while a command runs is outcome_unknown, never retryable, and its group is killed", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box]);
    const log = fakeLog().length;

    // The command takes the connection down with it: ssh exits 255 and the master is gone.
    await expect(
      provider.exec(box.id, {
        command: `touch ${join(fake, `${box.ip}.dead`)}; exit 255`,
        cwd: "/",
        env: {},
        timeoutMs: 10_000,
        onChunk: noop,
      }),
    ).rejects.toMatchObject({ code: "outcome_unknown", retryable: false });
    expect(fakeLog().slice(log)).toContain("kill -KILL");
    await provider.close?.(box.id);
  });

  test("a pause waits out an open a timed-out command left running, so the box stays asleep", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: {} });
    const { provider } = fakeApi([box], { touchDelayMs: 400 });

    const run = (timeoutMs: number) =>
      provider.exec(box.id, { command: "true", cwd: "/", env: {}, timeoutMs, onChunk: noop });

    // A sandbox this instance has proved: reopening it wakes it with nothing to put back on failure.
    expect(await run(10_000)).toEqual({ exitCode: 0, timedOut: false });
    await provider.pause?.(box.id);
    expect(box.power).toBe("asleep");

    // The command times out while its open still waits on the wake.
    expect(await run(50)).toEqual({ exitCode: null, timedOut: true });
    await provider.pause?.(box.id);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(box.power).toBe("asleep");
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
    expect(boxA.power).toBe("awake");
    expect(boxB.power).toBe("awake");
    await one.provider.close?.(boxA.id);
    await two.provider.close?.(boxB.id);
  });

  test("list fails when an awake box can't be read, rather than leave it out", async () => {
    const box = makeBox("awake", { kind: "sandbox", labels: { reap: "me" } });
    const { provider } = fakeApi([box]);
    const failFlag = join(fake, `${box.ip}.marker-fail`);

    writeFileSync(failFlag, "");

    try {
      await expect(provider.list({ reap: "me" })).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      rmSync(failFlag, { force: true });
    }

    expect(await provider.list({ reap: "me" })).toMatchObject([{ id: box.id }]);
    await provider.close?.(box.id);
  });
});

/** An ssh-keygen key with the given extra arguments, or undefined when ssh-keygen is missing. */
function keygen(args: string[]): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "tesser-key-"));

  try {
    const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", join(dir, "k"), ...args]);

    return made.status === 0 ? readFileSync(join(dir, "k"), "utf8") : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
