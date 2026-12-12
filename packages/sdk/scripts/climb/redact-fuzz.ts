/**
 * Locked hill-climb check: secrets never leak.
 *
 * Seeded fuzz over fake provider keys in their real formats. Each case registers one to three
 * secrets on a memory sandbox, prints them (raw or encoded the way tools print credentials)
 * split across arbitrary transport chunks on stdout and stderr, and then reads every place the
 * SDK hands text back: run results, streamed run chunks, process logs and lines, thrown errors
 * and how Node prints them. A case leaks when any sink still holds a fragment of a printed secret.
 *
 * Keys are generated at run time from the seed; none is real and none is committed.
 *
 * Prints per-category leak counts, then SCORE <cases that leaked> as the last line. A harness
 * crash exits non-zero; a case whose SDK call fails unexpectedly counts as a leak.
 *
 *   bun packages/sdk/scripts/climb/redact-fuzz.ts --seed 1 --cases 20000 [--examples 3 --where encoding=hex]
 */
import { inspect } from "node:util";
import { createSandbox, SandboxError } from "../../src/index.js";
import { memory, type CommandContext } from "../../src/memory.js";

const args = process.argv.slice(2);

function flag(name: string, fallback: number): number {
  const at = args.indexOf("--" + name);

  if (at === -1) return fallback;
  const value = Number(args[at + 1]);

  if (!Number.isSafeInteger(value) || value < 0) throw new Error("bad --" + name);

  return value;
}

const seed = flag("seed", 1);
const cases = flag("cases", 20000);
const examples = flag("examples", 0);
const whereAt = args.indexOf("--where");
const where = whereAt === -1 ? [] : (args[whereAt + 1] ?? "").split(",").filter(Boolean);

function rng(start: number): () => number {
  let state = start >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let random = rng(seed);
const int = (n: number) => Math.floor(random() * n);
const chance = (p: number) => random() < p;

function pick<T>(items: readonly T[]): T {
  const item = items[int(items.length)];

  if (item === undefined) throw new Error("pick from an empty list");

  return item;
}

function weighted<T extends { weight: number }>(items: readonly T[]): T {
  let roll = random() * items.reduce((sum, item) => sum + item.weight, 0);

  for (const item of items) {
    roll -= item.weight;

    if (roll < 0) return item;
  }

  return pick(items);
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALNUM = UPPER + LOWER + DIGITS;
const HEX = "0123456789abcdef";
const B64 = ALNUM + "+/";
const B64URL = ALNUM + "-_";

function draw(alphabet: string, n: number): string {
  let out = "";

  for (let i = 0; i < n; i++) out += alphabet[int(alphabet.length)];

  return out;
}

const b64url = (text: string) => Buffer.from(text).toString("base64url");

function pem(label: string): string {
  const body = draw(B64, 64 * (3 + int(4)) + int(60));
  const lines = body.match(/.{1,64}/g) ?? [];

  return "-----BEGIN " + label + "-----\n" + lines.join("\n") + "\n-----END " + label + "-----";
}

interface Format {
  readonly name: string;
  readonly make: () => string;
}

/** Fake keys in each provider's published shape. */
const formats: readonly Format[] = [
  { name: "openai-legacy", make: () => "sk-" + draw(ALNUM, 48) },
  { name: "openai-project", make: () => "sk-proj-" + draw(B64URL, 156) },
  { name: "openai-svcacct", make: () => "sk-svcacct-" + draw(B64URL, 150) },
  { name: "anthropic", make: () => "sk-ant-api03-" + draw(B64URL, 93) + "AA" },
  { name: "anthropic-admin", make: () => "sk-ant-admin01-" + draw(B64URL, 93) + "AA" },
  {
    name: "github-classic",
    make: () => pick(["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) + draw(ALNUM, 36),
  },
  { name: "github-fine", make: () => "github_pat_" + draw(ALNUM, 22) + "_" + draw(ALNUM, 59) },
  { name: "gitlab", make: () => "glpat-" + draw(B64URL, 20) },
  { name: "aws-access-key", make: () => pick(["AKIA", "ASIA"]) + draw(UPPER + DIGITS, 16) },
  { name: "aws-secret-key", make: () => draw(B64, 40) },
  {
    name: "aws-session-token",
    make: () => "IQoJb3JpZ2luX2Vj" + draw(B64, 300 + int(100)) + pick(["", "=", "=="]),
  },
  {
    name: "slack-bot",
    make: () => "xoxb-" + draw(DIGITS, 12) + "-" + draw(DIGITS, 13) + "-" + draw(ALNUM, 24),
  },
  {
    name: "slack-webhook",
    make: () =>
      "https://hooks.slack.com/services/T" +
      draw(UPPER + DIGITS, 8) +
      "/B" +
      draw(UPPER + DIGITS, 10) +
      "/" +
      draw(ALNUM, 24),
  },
  {
    name: "stripe",
    make: () => pick(["sk_live_", "rk_live_", "sk_test_"]) + draw(ALNUM, 24 + int(76)),
  },
  { name: "google-api", make: () => "AIza" + draw(B64URL, 35) },
  { name: "google-oauth-secret", make: () => "GOCSPX-" + draw(B64URL, 28) },
  {
    name: "private-key-pem",
    make: () => pem(pick(["PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY"])),
  },
  { name: "e2b", make: () => "e2b_" + draw(HEX, 40) },
  { name: "daytona", make: () => "dtn_" + draw(HEX, 64) },
  { name: "vercel", make: () => draw(ALNUM, 24) },
  { name: "modal-id", make: () => "ak-" + draw(ALNUM, 22) },
  { name: "modal-secret", make: () => "as-" + draw(ALNUM, 22) },
  { name: "huggingface", make: () => "hf_" + draw(UPPER + LOWER, 34) },
  { name: "groq", make: () => "gsk_" + draw(ALNUM, 52) },
  { name: "replicate", make: () => "r8_" + draw(ALNUM, 37) },
  { name: "npm", make: () => "npm_" + draw(ALNUM, 36) },
  { name: "pypi", make: () => "pypi-AgEIcHlwaS5vcmc" + draw(B64URL, 150) },
  { name: "digitalocean", make: () => "dop_v1_" + draw(HEX, 64) },
  { name: "cloudflare", make: () => draw(B64URL, 40) },
  { name: "sendgrid", make: () => "SG." + draw(B64URL, 22) + "." + draw(B64URL, 43) },
  { name: "twilio", make: () => "SK" + draw(HEX, 32) },
  {
    name: "jwt",
    make: () =>
      b64url(JSON.stringify({ alg: "HS256", typ: "JWT" })) +
      "." +
      b64url(JSON.stringify({ sub: draw(ALNUM, 12), iat: 1700000000 + int(1e8) })) +
      "." +
      draw(B64URL, 43),
  },
  { name: "databricks", make: () => "dapi" + draw(HEX, 32) },
  { name: "supabase", make: () => "sbp_" + draw(HEX, 40) },
  { name: "planetscale", make: () => "pscale_tkn_" + draw(B64URL, 43) },
  { name: "linear", make: () => "lin_api_" + draw(ALNUM, 40) },
  { name: "notion", make: () => "ntn_" + draw(ALNUM, 46) },
  { name: "fly", make: () => "FlyV1 fm2_" + draw(B64, 120) },
  { name: "upstash", make: () => "A" + draw(B64, 70) + "=" },
  { name: "mistral", make: () => draw(ALNUM, 32) },
  {
    name: "railway",
    make: () => [8, 4, 4, 4, 12].map((n) => draw(HEX, n)).join("-"),
  },
  { name: "doppler", make: () => "dp.st." + draw(ALNUM, 40) },
  {
    name: "database-url",
    make: () =>
      "postgres://u" +
      draw(LOWER, 6) +
      ":" +
      draw(ALNUM, 24) +
      "@db-" +
      draw(LOWER, 8) +
      ".internal:5432/app",
  },
  {
    name: "password",
    make: () => draw(ALNUM + "!@#$%^&*()_+-=[]{};:'\",.<>/?\\|~", 16 + int(16)),
  },
];

interface Encoded {
  /** What the tool prints. */
  readonly text: string;
  /** The part of the printed text that only the secret determines. */
  readonly core: string;
  /** Wrapped output: line breaks inside the core are layout, not content. */
  readonly join?: boolean;
}

interface Encoding {
  readonly name: string;
  readonly weight: number;
  readonly encode: (secret: string) => Encoded;
}

const same = (text: string): Encoded => ({ text, core: text });

const coreChars = (bytes: number, skip: number) => [
  Math.ceil((skip * 8) / 6),
  Math.floor(((skip + bytes) * 8) / 6),
];

/** How tools print a credential. */
const encodings: readonly Encoding[] = [
  { name: "raw", weight: 40, encode: same },
  { name: "json", weight: 6, encode: (s) => same(JSON.stringify(s).slice(1, -1)) },
  {
    name: "json-slash",
    weight: 4,
    encode: (s) => same(JSON.stringify(s).slice(1, -1).replace(/\//g, "\\/")),
  },
  { name: "url", weight: 6, encode: (s) => same(encodeURIComponent(s)) },
  {
    name: "form",
    weight: 3,
    encode: (s) => same(new URLSearchParams({ k: s }).toString().slice(2)),
  },
  { name: "crlf", weight: 4, encode: (s) => same(s.replace(/\n/g, "\r\n")) },
  {
    name: "basic-auth",
    weight: 6,
    encode: (s) => {
      const prefix = Buffer.from(draw(LOWER, int(6)) + ":");
      const text = Buffer.concat([prefix, Buffer.from(s)]).toString("base64");
      const [from, to] = coreChars(Buffer.byteLength(s), prefix.length);

      return { text: "Basic " + text, core: text.slice(from, to) };
    },
  },
  {
    name: "base64",
    weight: 6,
    encode: (s) => {
      const text = Buffer.from(s).toString("base64");

      return { text, core: text.slice(0, coreChars(Buffer.byteLength(s), 0)[1]) };
    },
  },
  {
    name: "base64-cli",
    weight: 5,
    encode: (s) => {
      const flat = Buffer.from(s + "\n").toString("base64");
      const text = (flat.match(/.{1,76}/g) ?? []).join("\n");

      return { text, core: flat.slice(0, coreChars(Buffer.byteLength(s), 0)[1]), join: true };
    },
  },
  {
    name: "base64url",
    weight: 4,
    encode: (s) => {
      const text = Buffer.from(s).toString("base64url");

      return { text, core: text.slice(0, coreChars(Buffer.byteLength(s), 0)[1]) };
    },
  },
  { name: "hex", weight: 4, encode: (s) => same(Buffer.from(s).toString("hex")) },
  {
    name: "shell-quoted",
    weight: 4,
    encode: (s) => {
      const text = "'" + s.replace(/'/g, "'\\''") + "'";

      return { text, core: text.slice(1, -1) };
    },
  },
];

interface Registration {
  readonly name: string;
  readonly weight: number;
  readonly wrap: (secret: string) => string;
}

/** How the value was registered: env files and secret stores often keep whitespace. */
const registrations: readonly Registration[] = [
  { name: "exact", weight: 80, wrap: (s) => s },
  { name: "trailing-newline", weight: 10, wrap: (s) => s + "\n" },
  { name: "trailing-crlf", weight: 5, wrap: (s) => s + "\r\n" },
  { name: "padded", weight: 5, wrap: (s) => " " + s + " " },
];

const words = [
  "ok",
  "done",
  "connecting",
  "status",
  "request",
  "id",
  "token",
  "Bearer",
  "x-api-key:",
  "{",
  "}",
  ":",
  "=",
  ",",
  "\n",
  " ",
  "\t",
  "é",
  "漢字",
  "😀",
  "[",
  "]",
  "REDACTED",
  "export",
  "KEY=",
];

function filler(max: number): string {
  let out = "";

  for (let n = int(max); n > 0; n--) out += pick(words) + (chance(0.5) ? " " : "");

  return out;
}

function cutPoints(text: string, mode: string): number[] {
  const cuts = new Set<number>();

  if (mode === "chars") for (let i = 1; i < text.length; i++) cuts.add(i);
  else if (mode === "small") for (let i = 1 + int(4); i < text.length; i += 1 + int(7)) cuts.add(i);
  else if (mode === "random")
    for (let n = int(12); n > 0; n--) cuts.add(1 + int(Math.max(1, text.length - 1)));
  else if (mode === "one" && text.length > 1) cuts.add(1 + int(text.length - 1));

  return [...cuts].sort((a, b) => a - b);
}

type Stream = "stdout" | "stderr";

interface Write {
  readonly stream: Stream;
  readonly text: string;
  readonly tick: boolean;
}

interface Printed {
  readonly format: string;
  readonly encoding: string;
  readonly registration: string;
  readonly encoded: Encoded;
  /** The core of a second key of the same format and encoding: text both share is not secret. */
  readonly control: string;
}

interface Case {
  readonly registered: Record<string, string>;
  readonly printed: Printed[];
  readonly writes: Write[];
  readonly cross: boolean;
  readonly command: string;
  readonly sinks: string[];
  readonly errorText: string;
}

const other = (stream: Stream): Stream => (stream === "stdout" ? "stderr" : "stdout");

function makeCase(index: number): Case {
  random = rng((seed * 0x9e3779b1) ^ (index * 0x85ebca6b) ^ 0x1b873593);
  const count = 1 + (chance(0.35) ? 1 + int(2) : 0);
  const registered: Record<string, string> = {};
  const printed: Printed[] = [];
  const family = chance(0.2) ? pick(formats) : undefined;

  for (let i = 0; i < count; i++) {
    const format = family ?? pick(formats);
    const secret = format.make();
    const registration = weighted(registrations);
    registered["KEY_" + i] = registration.wrap(secret);
    const encoding = weighted(encodings);
    const encoded = encoding.encode(secret);
    const caseRandom = random;
    random = rng(seed ^ (index * 0x27d4eb2f) ^ (i * 0x165667b1) ^ 0x5bd1e995);
    const control = encoding.encode(format.make()).core;
    random = caseRandom;
    printed.push({
      format: format.name,
      encoding: encoding.name,
      registration: registration.name,
      encoded,
      control,
    });
  }

  const pieces: { text: string; stream: Stream; secret: boolean }[] = [];
  const home: Stream = chance(0.5) ? "stdout" : "stderr";
  const cross = chance(0.1);

  for (const item of printed) {
    const repeat = chance(0.15) ? 2 : 1;

    for (let r = 0; r < repeat; r++) {
      pieces.push({ text: filler(6), stream: chance(0.5) ? "stdout" : "stderr", secret: false });
      const glued = chance(0.2);
      const left = glued ? draw(ALNUM, 1 + int(3)) : "";
      const right = glued ? draw(ALNUM, 1 + int(3)) : "";
      const stream = chance(0.7) ? home : other(home);
      pieces.push({ text: left + item.encoded.text + right, stream, secret: true });
    }
  }

  pieces.push({ text: filler(4) + "\n", stream: home, secret: false });
  const mode = pick(["chars", "small", "random", "one", "none"]);
  const writes: Write[] = [];

  for (const piece of pieces) {
    let from = 0;

    for (const at of [...cutPoints(piece.text, mode), piece.text.length]) {
      const text = piece.text.slice(from, at);
      from = at;

      if (!text) continue;
      const stream = piece.secret && cross ? pick<Stream>(["stdout", "stderr"]) : piece.stream;
      writes.push({ stream, text, tick: chance(0.05) });

      if (piece.secret && !cross && chance(0.15))
        writes.push({ stream: other(stream), text: filler(2) || ".", tick: false });
    }
  }

  const sinks = ["run"];

  if (chance(0.5)) sinks.push("stream");

  if (chance(0.15)) sinks.push("process");

  if (chance(0.25)) sinks.push("error");

  const first = pick(printed);

  const command =
    chance(0.3) && /^[\w.~:/+=%-]+$/.test(first.encoded.text)
      ? "emit --auth " + first.encoded.text
      : "emit";

  const errorText = "upstream rejected credential " + pick(printed).encoded.text + " " + filler(3);

  return { registered, printed, writes, cross, command, sinks, errorText };
}

function fragmentFound(sink: string, item: Printed): boolean {
  const core = item.encoded.core;

  if (!core) return false;
  const text = item.encoded.join ? sink.replace(/\r?\n/g, "") : sink;

  if (text.includes(core)) return true;
  const piece = Math.min(core.length, Math.max(8, Math.floor(core.length / 4)));
  const stride = Math.max(1, Math.floor(piece / 2));
  const found = (part: string) => !item.control.includes(part) && text.includes(part);

  for (let at = 0; at + piece <= core.length; at += stride)
    if (found(core.slice(at, at + piece))) return true;

  return found(core.slice(core.length - piece));
}

interface Leak {
  readonly sink: string;
  readonly item?: Printed;
}

async function runCase(spec: Case): Promise<Leak[]> {
  const sinks: [string, string][] = [];

  const emit = async ({ stdout, stderr }: CommandContext) => {
    for (const write of spec.writes) {
      (write.stream === "stdout" ? stdout : stderr)(write.text);

      if (write.tick) await new Promise((resolve) => setImmediate(resolve));
    }

    return 0;
  };

  const fail = async (context: CommandContext) => {
    await emit(context);

    throw new Error(spec.errorText);
  };

  const box = await createSandbox(memory({ handlers: { emit, fail } }), {
    secrets: spec.registered,
  });

  try {
    const result = await box.run(spec.command);
    sinks.push(
      ["run.stdout", result.stdout],
      ["run.stderr", result.stderr],
      ["run.output", result.output],
      ["run.command", result.command],
    );

    if (spec.sinks.includes("stream")) {
      let joined = "";

      for await (const chunk of box.run("emit")) joined += chunk.text;
      sinks.push(["stream", joined]);
    }

    if (spec.sinks.includes("process")) {
      const proc = await box.start("emit");
      await proc.wait({ timeoutMs: 5000 });
      sinks.push(["process.logs", (await proc.logs()).text]);
      let lines = "";

      for await (const line of proc.lines()) lines += line.text + "\n";
      sinks.push(["process.lines", lines]);
    }

    if (spec.sinks.includes("error")) {
      try {
        await box.run("fail");
        sinks.push(["error.missing", spec.errorText]);
      } catch (error) {
        sinks.push(
          ["error.string", String(error)],
          ["error.inspect", inspect(error, { depth: 6 })],
        );

        if (error instanceof Error) sinks.push(["error.stack", error.stack ?? ""]);

        if (error instanceof SandboxError)
          sinks.push(
            ["error.message", error.message],
            ["error.hint", error.hint ?? ""],
            ["error.cause", String(error.cause ?? "")],
            ["error.json", JSON.stringify(error) ?? ""],
          );
      }
    }
  } finally {
    await box.destroy();
  }

  const leaks: Leak[] = [];
  const perStream = new Set(["run.stdout", "run.stderr", "process.lines"]);

  for (const [sink, text] of sinks)
    for (const item of spec.printed) {
      // A secret split across stdout and stderr is whole only where the streams meet.
      if (spec.cross && perStream.has(sink)) continue;

      if (fragmentFound(text, item)) leaks.push({ sink, item });
    }

  return leaks;
}

function matches(leak: Leak): boolean {
  return where.every((term) => {
    const [key, value = ""] = term.split("=");

    if (key === "sink") return leak.sink.startsWith(value);

    if (key === "format") return leak.item?.format === value;

    if (key === "encoding") return leak.item?.encoding === value;

    if (key === "registration") return leak.item?.registration === value;

    throw new Error("bad --where key " + key);
  });
}

const tally = new Map<string, number>();
let leaked = 0;
let shown = 0;

for (let index = 0; index < cases; index++) {
  const spec = makeCase(index);
  let leaks: Leak[];

  try {
    leaks = await runCase(spec);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    leaks = [{ sink: "crash:" + message.slice(0, 80) }];
  }

  if (leaks.length === 0) continue;
  leaked++;
  const seen = new Set<string>();

  for (const leak of leaks) {
    const keys = ["sink " + (leak.sink.split(":")[0] ?? "")];

    if (leak.item)
      keys.push(
        "format " + leak.item.format,
        "encoding " + leak.item.encoding,
        "registration " + leak.item.registration,
      );

    for (const key of keys) seen.add(key);
  }

  for (const key of seen) tally.set(key, (tally.get(key) ?? 0) + 1);
  const example = leaks.find(matches);

  if (example && shown < examples) {
    shown++;
    console.error(
      "example case " +
        index +
        ": sink=" +
        example.sink +
        " format=" +
        example.item?.format +
        " encoding=" +
        example.item?.encoding +
        " registration=" +
        example.item?.registration +
        " cross=" +
        spec.cross +
        " writes=" +
        spec.writes.length,
    );
  }
}

for (const [key, value] of [...tally].sort((a, b) => a[0].localeCompare(b[0])))
  console.log("leaks " + key + " " + value);

console.log("cases " + cases + " seed " + seed);

console.log("SCORE " + leaked);
