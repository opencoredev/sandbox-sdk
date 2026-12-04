import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { Redactor, SandboxError } from "../src/errors.js";
import { memory } from "../src/memory.js";
import { shellProvider } from "./shell-provider.js";

const secret = "sk-test-9f8E7d6C5b4A3/2+1x";

function redactorFor(...values: string[]) {
  const redactor = new Redactor();
  redactor.add(values);

  return redactor;
}

describe("registered secrets are redacted in the forms tools print them", () => {
  test("escaped and encoded forms are redacted", () => {
    const redactor = redactorFor(secret);
    const bytes = Buffer.from(secret);

    const printed = [
      JSON.stringify({ key: secret }),
      JSON.stringify(secret).replaceAll("/", "\\/"),
      "https://api.example/?key=" + encodeURIComponent(secret),
      new URLSearchParams({ key: secret }).toString(),
      bytes.toString("hex"),
      bytes.toString("base64"),
      bytes.toString("base64url"),
    ];

    for (const text of printed) expect(redactor.text(text)).toContain("[REDACTED]");

    for (const text of printed) {
      const out = redactor.text(text);

      expect(out).not.toContain(secret);
      expect(out).not.toContain(bytes.toString("hex"));
      expect(out).not.toContain(bytes.toString("base64").slice(0, 20));
    }
  });

  test("base64 of a secret after a prefix of any length is redacted", () => {
    const redactor = redactorFor(secret);

    for (const user of ["", "a", "ab", "abc", "user"]) {
      const header = Buffer.from(user + ":" + secret).toString("base64");
      const out = redactor.text("Authorization: Basic " + header);

      expect(out).toContain("[REDACTED]");
      expect(out.length).toBeLessThan(("Authorization: Basic " + header).length - 20);
    }
  });

  test("base64 wrapped at 76 columns is redacted", () => {
    const long = "pem-" + "Zk9vQmFy".repeat(20);
    const encoded = Buffer.from(long).toString("base64");
    const wrapped = (encoded.match(/.{1,76}/g) ?? []).join("\n");

    const out = redactorFor(long).text(wrapped);

    expect(out.replaceAll("\n", "")).not.toContain(encoded.slice(10, 90));
  });

  test("base64 and base64url wrapped at 64 or 76 columns are redacted whole with LF or CRLF", () => {
    const long = "pem-" + "~~?>>ÿ".repeat(16) + "x";
    const redactor = redactorFor(long);

    expect(Buffer.from(long).toString("base64")).toMatch(/[+/]/);

    for (const encoding of ["base64", "base64url"] as const)
      for (const width of [64, 76]) {
        const lines =
          Buffer.from(long)
            .toString(encoding)
            .match(new RegExp(`.{1,${width}}`, "g")) ?? [];

        for (const eol of ["\n", "\r\n"])
          expect(redactor.text("a " + lines.join(eol) + " b")).toBe("a [REDACTED] b");
      }
  });

  test("a secret registered with surrounding whitespace is redacted when printed bare", () => {
    for (const registered of [secret + "\n", secret + "\r\n", " " + secret + " "])
      expect(redactorFor(registered).text("token=" + secret + ";")).toBe("token=[REDACTED];");
  });

  test("standalone base64 is redacted whole, padding included, and surrounding text is kept", () => {
    const redactor = redactorFor(secret);

    expect(redactor.text("a " + Buffer.from(secret).toString("base64") + " b")).toBe(
      "a [REDACTED] b",
    );
    expect(redactor.text("a " + Buffer.from(secret).toString("base64url") + " b")).toBe(
      "a [REDACTED] b",
    );
  });

  test("a secret holding a lone surrogate registers without throwing", () => {
    const redactor = redactorFor("broken-\uD800-secret");

    expect(redactor.text("x broken-\uD800-secret y")).toBe("x [REDACTED] y");
  });

  test("registered secrets keep their longest-first order for the in-sandbox scrubber", () => {
    expect(redactorFor("short-one", "a-much-longer-secret", "short-one").registeredSecrets).toEqual(
      ["a-much-longer-secret", "short-one"],
    );
  });

  test("a secret that JSON escapes is redacted in its escaped form", () => {
    const quoted = 'say "hi" \\ bye-42';

    expect(redactorFor(quoted).text(JSON.stringify({ k: quoted }))).toBe('{"k":"[REDACTED]"}');
  });

  test("a derived form never hides a credential key from the error scrub", () => {
    const error = redactorFor(" password ").error(
      new SandboxError("login failed: password=hunter2-unregistered", {
        code: "provider",
        retryable: false,
      }),
      "stub",
    );

    expect(error.message).not.toContain("hunter2-unregistered");
  });

  test("derived forms never add marker-overlap holdback", () => {
    const values = [" qwerty-uiop[ ", "]asdf-ghjkl", "X[REDACTED]Y-padding "];
    const derived = redactorFor(...values);
    const verbatim = new Redactor(false);
    verbatim.add(values);

    expect(derived.secrets).toContain("qwerty-uiop[");
    expect(derived.overlapLeft).toEqual(verbatim.overlapLeft);
    expect(derived.streamChainLeft).toEqual(verbatim.streamChainLeft);
    expect(derived.streamRightSuffixes).toEqual(verbatim.streamRightSuffixes);
  });

  test("short secrets match only verbatim", () => {
    const redactor = redactorFor("abc", " short ");

    expect(redactor.text("616263 YWJj short-abc")).toBe("616263 YWJj short-[REDACTED]");
    expect(redactor.registeredSecrets).toEqual([" short ", "abc"]);
  });
});

test("encoded secrets split across output chunks are redacted in run results and streams", async () => {
  const header = "Basic " + Buffer.from("deploy:" + secret).toString("base64");
  const hex = Buffer.from(secret).toString("hex");
  const text = "auth " + header + "\nhex " + hex + "\n";

  const provider = memory({
    handlers: {
      async emit({ stdout }) {
        for (let at = 0; at < text.length; at += 5) stdout(text.slice(at, at + 5));

        return 0;
      },
    },
  });

  await using box = await createSandbox(provider, { secrets: { TOKEN: secret + "\n" } });

  const result = await box.run("emit");
  let streamed = "";

  for await (const chunk of box.run("emit")) streamed += chunk.text;

  for (const output of [result.stdout, streamed]) {
    expect(output).not.toContain(hex.slice(0, 16));
    expect(output).not.toContain(header.slice(12, 30));
    expect(output).toContain("[REDACTED]");
  }
});

test("wrapped base64 stays redacted in shell process logs, and hex in logs and lines", async () => {
  const long = "pem-" + "Zk9vQmFyQmF6".repeat(12);
  const encoded = Buffer.from(long).toString("base64");
  const wrapped = (encoded.match(/.{1,76}/g) ?? []).join("\n");
  const hex = Buffer.from(long).toString("hex");

  await using box = await createSandbox(await shellProvider(), { secrets: { PEM: long } });

  const proc = await box.start(`printf '%s\\n%s\\n' '${wrapped}' '${hex}'`, {
    name: "printed-forms",
  });

  await proc.wait();

  const logs = (await proc.logs()).text;
  let lines = "";

  for await (const line of proc.lines()) lines += line.text + "\n";

  expect(logs).toBe("[REDACTED]\n[REDACTED]\n");
  expect(lines).not.toContain(hex.slice(0, 32));
  expect(lines).toContain("[REDACTED]");
});
