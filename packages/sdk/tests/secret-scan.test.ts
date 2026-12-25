import { expect, test } from "vitest";
import { Redactor } from "../src/errors.js";
import { createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import { chunkRedactor } from "../src/run.js";
import { SecretScan, type LiteralPattern } from "../src/secret-scan.js";

/** Deterministic pseudo-random integers below `n`. */
function integers(seed: number) {
  let state = seed;

  return (n: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;

    return (state >>> 8) % n;
  };
}

/** The matches of a global pattern as `index:text`. */
function matches(pattern: LiteralPattern | RegExp, text: string): string[] {
  const found: string[] = [];
  pattern.lastIndex = 0;

  for (let hit = pattern.exec(text); hit; hit = pattern.exec(text))
    found.push(`${hit.index}:${hit[0]}`);

  return found;
}

const alternation = (items: readonly string[]) => new RegExp(items.join("|"), "g");

const longestFirst = (items: Iterable<string>) =>
  [...new Set(items)].sort((a, b) => b.length - a.length);

test("finds the matches a longest-first alternation finds, on text full of near misses", () => {
  const int = integers(7);

  for (let round = 0; round < 2000; round++) {
    const alphabet = ["ab", "abc", "ab漢é"][int(3)] ?? "ab";

    const word = (length: number) =>
      Array.from({ length }, () => alphabet[int(alphabet.length)]).join("");

    const items = longestFirst(Array.from({ length: 1 + int(6) }, () => word(4 + int(9))));
    const text = Array.from({ length: int(12) }, () => (int(3) ? word(int(9)) : items[0])).join("");
    const scan = new SecretScan(items, alternation);
    expect(matches(scan, text), JSON.stringify({ items, text })).toEqual(
      matches(alternation(items), text),
    );
    expect(scan.test(text)).toBe(alternation(items).test(text));

    // The held suffix, by definition: the earliest end of the text that some secret starts with.
    const starts = (proper: boolean) =>
      Array.from(text, (_, at) => at).findIndex((at) =>
        items.some(
          (item) =>
            item.startsWith(text.slice(at)) && !(proper && at + item.length === text.length),
        ),
      );

    for (const proper of [false, true]) {
      const units = scan.prefixStart(text, 0, proper);

      if (units !== undefined) expect(units, JSON.stringify({ items, text })).toBe(starts(proper));
    }
  }
});

test.each([
  // The "c" of each near miss is seldom the first, middle or last character, so all of it is compared.
  ["almost matching a long secret", ["a".repeat(3000)], `${"a".repeat(2000)}c`.repeat(20)],
  [
    "passing for the end of many secrets",
    Array.from({ length: 50 }, (_, i) => `z${String(i).padStart(6, "0")}${"a".repeat(300)}`),
    "a".repeat(20_000),
  ],
])("a text that keeps %s is finished by the linear search", (_, secrets, misses) => {
  const secret = secrets[0] ?? "";
  const text = `${misses}${secret}b`;
  let handed = 0;

  const scan = new SecretScan(secrets, (items) => {
    handed++;

    return alternation(items);
  });

  expect(matches(scan, text)).toEqual([`${text.indexOf(secret)}:${secret}`]);
  expect(handed).toBe(1);
});

test("secrets cut anywhere stay hidden and clean output around them is unchanged", async () => {
  const secrets = {
    TOKEN: "ghp_0123456789abcdefghijklmnopqrstuvwxyz",
    PASSWORD: "pässwörd-漢字-😀-end",
    DATABASE_URL: "postgres://app:s3cr3t-value@db.internal:5432/app",
  };

  const printed = `start 漢\n${secrets.TOKEN}\nmid gh ${secrets.PASSWORD}! ${secrets.DATABASE_URL}\nghp_012 é end`;
  let expected = printed;

  for (const secret of Object.values(secrets)) expected = expected.replace(secret, "[REDACTED]");
  let size = 1;

  const provider = memory({
    handlers: {
      emit({ stdout }) {
        for (let at = 0; at < printed.length; at += size) stdout(printed.slice(at, at + size));

        return 0;
      },
    },
  });

  await using box = await createSandbox(provider, { secrets });

  for (size = 1; size <= printed.length; size++) {
    const result = await box.run("emit");
    expect(result.stdout, `chunks of ${size}`).toBe(expected);
    expect(result.output, `chunks of ${size}`).toBe(expected);
  }
});

test("a secret split between stdout and stderr is hidden in the combined output", async () => {
  const secret = "sk-proj-0123456789abcdefghijklmnopqrstuvwxyz";

  const provider = memory({
    handlers: {
      emit({ stdout, stderr }) {
        stdout("clean line\n");
        stdout(`x ${secret.slice(0, 20)}`);
        stderr(secret.slice(20));
        stdout("\nclean again\n");

        return 0;
      },
    },
  });

  await using box = await createSandbox(provider, { secrets: { KEY: secret } });
  const { output } = await box.run("emit");
  expect(output).toContain("clean line\n");
  expect(output).toContain("clean again\n");
  expect(output).not.toContain(secret);
});

test("clean text after a marker is still checked against secrets that contain part of the marker", () => {
  const redactor = new Redactor();
  redactor.add(["DACTED]babb"]);
  const output: string[] = [];

  const filter = chunkRedactor(
    redactor,
    ({ stream, text }) => output.push(`${stream} ${text}`),
    true,
  );

  filter.push({ stream: "stdout", text: "DACTED]babb" });
  filter.push({ stream: "stderr", text: "ED]babb" });
  // "[REDACTED]" + "babb" would print the secret's own text.
  filter.push({ stream: "stdout", text: "babb" });
  filter.push({ stream: "stdout", text: "\n" });
  filter.flush();
  expect(output.filter((line) => line.startsWith("stdout")).join("")).not.toContain("babb");
});
