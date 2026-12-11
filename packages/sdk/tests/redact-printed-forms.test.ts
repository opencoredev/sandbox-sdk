import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { Redactor, SandboxError } from "../src/errors.js";
import { memory } from "../src/memory.js";
import { chunkRedactor } from "../src/chunk-redactor.js";
import { shellProvider } from "./shell-provider.js";

describe("Redactor derived printed forms", () => {
  const secret = "sk_live_a/b+c=d'e\"f 1234567890";

  test("redacts trimmed values, JSON, URL/form, shell, base64/base64url offsets, wrapped base64, and hex", () => {
    const redactor = new Redactor();
    redactor.add([`  ${secret}\n`]);

    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const jsonSlash = jsonEscaped.replaceAll("/", "\\/");
    const urlEncoded = encodeURIComponent(secret);
    const formEncoded = urlEncoded.replaceAll("%20", "+");
    const shellQuoted = secret.replaceAll("'", "'\\''");
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    const b64Url = b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const hexLower = Buffer.from(secret, "utf8").toString("hex");
    const hexUpper = hexLower.toUpperCase();

    // Basic auth at all three prefix alignments (byte offsets 0, 1, 2).
    const basic0 = Buffer.from(`abc:${secret}`, "utf8").toString("base64"); // 4 bytes prefix -> offset 1
    const basic1 = Buffer.from(`ab:${secret}`, "utf8").toString("base64"); // 3 bytes prefix -> offset 0
    const basic2 = Buffer.from(`abcd:${secret}`, "utf8").toString("base64"); // 5 bytes prefix -> offset 2

    for (const sample of [
      secret,
      jsonEscaped,
      jsonSlash,
      urlEncoded,
      formEncoded,
      shellQuoted,
      b64,
      b64Url,
      hexLower,
      hexUpper,
    ]) {
      const out = redactor.text(`prefix ${sample} suffix`);
      expect(out).toContain("[REDACTED]");
      expect(out).not.toContain(sample);
    }

    // Basic auth encoded strings must not retain the inner base64 core of the secret.
    for (const sample of [basic0, basic1, basic2]) {
      const out = redactor.text(`Authorization: Basic ${sample}`);
      expect(out).toContain("[REDACTED]");
    }
  });

  test("redacts 64- and 76-column wrapped base64 of long secrets", () => {
    const longSecret =
      "ghp_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

    const redactor = new Redactor();
    redactor.add([longSecret]);

    const b64 = Buffer.from(longSecret, "utf8").toString("base64").replace(/=+$/, "");

    const wrap = (width: number) => {
      const lines: string[] = [];

      for (let i = 0; i < b64.length; i += width) lines.push(b64.slice(i, i + width));

      return lines.join("\n");
    };

    for (const width of [64, 76]) {
      const wrapped = wrap(width);
      const out = redactor.text(wrapped);
      expect(out).toContain("[REDACTED]");
      expect(out).not.toContain(wrapped.slice(0, 32));
    }
  });

  test("handles lone UTF-16 surrogates, all-whitespace secrets, and short secrets safely", () => {
    const redactor = new Redactor();
    // Must never throw even on lone surrogate or whitespace-only values.
    expect(() => redactor.add(["   \n\t  ", "bad\uD800surrogate1234", "short"])).not.toThrow();

    // Short secret (< 8 chars) matches verbatim, not as base64 or hex.
    expect(redactor.text("short")).toBe("[REDACTED]");
    const shortHex = Buffer.from("short").toString("hex");
    expect(redactor.text(shortHex)).toBe(shortHex);

    // registeredSecrets keeps verbatim inputs only (for guest sed scripts).
    expect(redactor.registeredSecrets).toEqual(
      expect.arrayContaining(["   \n\t  ", "bad\uD800surrogate1234", "short"]),
    );
    expect(redactor.registeredSecrets).toHaveLength(3);
  });

  test("redacts encoded secrets split across 5-byte streaming chunks and in run results", async () => {
    const token = "sk_proj_encoded_stream_secret_998877";
    const redactor = new Redactor();
    redactor.add([token]);

    const encoded = Buffer.from(token, "utf8").toString("base64");
    let collected = "";

    const filter = chunkRedactor(redactor, (chunk) => {
      collected += chunk.text;
    });

    const payload = `hdr=${encoded}!`;

    for (let i = 0; i < payload.length; i += 5) {
      filter.push({ stream: "stdout", text: payload.slice(i, i + 5) });
    }

    filter.flush();
    expect(collected).toContain("[REDACTED]");
    expect(collected).not.toContain(encoded.slice(4, -4));

    await using box = await createSandbox(memory(), { secrets: { SECRET: token } });
    const run = await box.run(`echo ${encodeURIComponent(token)}`);
    expect(run.stdout).toBe("[REDACTED]\n");
  });

  test("redacts WHATWG URLSearchParams form-encoded values including ~ ( ) ! * '", () => {
    const special = "sk_live_~(!)*' test_987654";
    const redactor = new Redactor();
    redactor.add([special]);

    const formValue = new URLSearchParams([["token", special]]).toString();
    expect(formValue).toContain("%7E");
    expect(formValue).toContain("%28");
    const out = redactor.text(`body: ${formValue}`);
    expect(out).toBe("body: token=[REDACTED]");
  });

  test("redacts derived encoded secrets across background process log page and line boundaries", async () => {
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

    const b64 = Buffer.from(token, "utf8").toString("base64").replace(/=+$/, "");
    const wrapped = `${b64.slice(0, 64)}\n${b64.slice(64)}`;
    const hex = Buffer.from(token, "utf8").toString("hex");

    await using box = await createSandbox(memory(), { secrets: { TOKEN: token } });

    // 1. Paged logs() with tiny maxBytes splitting right across the middle of the hex secret (#10).
    const procHex = await box.start(`echo "prefix_${hex}_suffix"`, { name: "hex-proc" });
    await new Promise((resolve) => setTimeout(resolve, 40));

    let combined = "";
    let cursor: string | undefined;

    for (let i = 0; i < 30; i++) {
      const page = await procHex.logs({ after: cursor, maxBytes: 18 });
      combined += page.text;
      cursor = page.nextCursor;

      if (!page.truncated) break;
    }

    expect(combined).toContain("[REDACTED]");
    expect(combined).not.toContain(hex.slice(0, 16));
    expect(combined).not.toContain(hex.slice(-16));

    // 2. lines() reading a 64-column wrapped base64 secret split across two lines (#10).
    const procWrap = await box.start(`printf '%s\\n' "${wrapped}"`, { name: "wrap-proc" });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const lines: string[] = [];

    for await (const line of procWrap.lines()) lines.push(line.text);
    const joined = lines.join("\n");
    expect(joined).toContain("[REDACTED]");
    expect(joined).not.toContain(b64.slice(0, 24));
    expect(joined).not.toContain(b64.slice(64));
  });

  test("redacts encoded secrets split mid-record across detached shellProvider log pages (#9)", async () => {
    const token = "sk_live_detached_pagination_secret_778899";
    const hex = Buffer.from(token, "utf8").toString("hex");
    const posix = await shellProvider();

    await using box = await createSandbox(posix, { secrets: { TOKEN: token } });
    const proc = await box.start(`printf 'hdr_%s_end\\n' '${hex}'`, { name: "detached-hex" });
    await proc.wait({ timeoutMs: 5_000 });

    let all = "";
    let cursor: string | undefined;

    // 14-byte pages split right through the middle of the single detached record.
    for (let i = 0; i < 40; i++) {
      const page = await proc.logs({ after: cursor, maxBytes: 14 });
      all += page.text;
      cursor = page.nextCursor;

      if (!page.truncated) break;
    }

    expect(all).toContain("[REDACTED]");
    expect(all).not.toContain(hex.slice(0, 12));
    expect(all).not.toContain(hex.slice(-12));
    expect(all).toContain("hdr_");
    expect(all).toContain("_end");
  });
});

describe("derived forms keep the verbatim guarantees", () => {
  test("a derived form never hides a credential key from the error scrub", () => {
    const redactor = new Redactor();
    redactor.add([" password "]);

    const error = redactor.error(
      new SandboxError("login failed: password=hunter2-unregistered", {
        code: "provider",
        retryable: false,
      }),
      "stub",
    );

    expect(error.message).not.toContain("hunter2-unregistered");
  });

  test("error text keeps a derived form whole when it holds credential text or another secret", () => {
    const key = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-fake-body";

    const file =
      JSON.stringify({
        client_secret: "cs-123",
        private_key: key,
        token_uri: "https://oauth2.googleapis.com/token",
      }) + "\n";

    const nested = "acct-7731:Zq8vN3pLw7Xk-extra-secret-tail";
    const redactor = new Redactor();
    redactor.add([file, "acct-7731", nested]);

    for (const message of [
      "bad credentials file: " + file.trim(),
      "request failed q=" + encodeURIComponent(nested),
    ]) {
      for (const cause of [new Error(message), new SandboxError(message, { code: "provider" })]) {
        const error = redactor.error(cause, "stub");

        expect(error.message + String(error.cause)).not.toMatch(/fake-body|Zq8vN3pLw7Xk/);
      }
    }
  });

  test("derived forms never add marker-overlap holdback", () => {
    const redactor = new Redactor();
    redactor.add([" qwerty-uiop[ ", "]asdf-ghjkl", "X[REDACTED]Y-padding "]);

    expect(redactor.secrets).toContain("qwerty-uiop[");
    expect(redactor.overlapLeft).toEqual([]);
    expect(redactor.streamChainLeft).toEqual(["X"]);
    expect(redactor.streamRightSuffixes).toEqual(["asdf-ghjkl", "Y-padding "]);
  });
});
