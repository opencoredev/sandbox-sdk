import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { Redactor } from "../src/errors.js";
import { memory } from "../src/memory.js";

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

  test("a secret registered with surrounding whitespace is redacted when printed bare", () => {
    for (const registered of [secret + "\n", secret + "\r\n", " " + secret + " "])
      expect(redactorFor(registered).text("token=" + secret + ";")).toBe("token=[REDACTED];");
  });

  test("short secrets match only verbatim", () => {
    const redactor = redactorFor("abc", " short ");

    expect(redactor.text("616263 YWJj short-abc")).toBe("616263 YWJj short-[REDACTED]");
    expect(redactor.registeredSecrets).toEqual(["abc", " short "]);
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
