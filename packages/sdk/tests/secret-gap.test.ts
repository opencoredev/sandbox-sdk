import { expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { OutputChunk } from "../src/provider.js";

const key = `-----BEGIN KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQ\n".repeat(3)}Zz9-pässwörd-漢字-😀\n-----END KEY-----`;
const secrets = { TOKEN: "ghp_0123456789abcdefghijklmnopqrstuvwxyzABCD", KEY: key };

/** Runs a command whose provider reports exactly these chunks. */
async function output(...chunks: OutputChunk[]) {
  const provider = memory({ handlers: { emit: () => 0 } });
  const exec = provider.exec.bind(provider);

  provider.exec = async (id, input) => {
    if (!input.command.includes("emit")) return exec(id, input);

    for (const chunk of chunks) input.onChunk(chunk);

    return { exitCode: null, timedOut: true };
  };

  await using box = await createSandbox(provider, { secrets });

  return await box.run("emit");
}

test.each(Object.values(secrets))(
  "output that starts anywhere inside a secret after a gap hides the rest of it: %s",
  async (secret) => {
    const units = [...secret];

    for (let at = 1; at < units.length; at++) {
      const rest = units.slice(at).join("");

      for (const size of [1, 7, rest.length]) {
        const text = [...`${rest}\nnext line\n`];
        const chunks: OutputChunk[] = [];

        for (let from = 0; from < text.length; from += size)
          chunks.push({
            stream: "stderr",
            text: text.slice(from, from + size).join(""),
            gap: from === 0,
          });

        const result = await output({ stream: "stdout", text: "out\n" }, ...chunks);
        expect(result.stderr, `from ${at}, ${size} at a time`).toBe("[REDACTED]\nnext line\n");
        expect(result.output).toBe("out\n[REDACTED]\nnext line\n");
      }
    }
  },
);

test("the middle of a secret that output ends in is hidden after a gap", async () => {
  const { stderr } = await output({ stream: "stderr", text: key.slice(30, 60), gap: true });

  expect(stderr).toBe("[REDACTED]");
});

test("a character cut by the gap does not reveal the secret behind it", async () => {
  const text = `\uFFFD\uFFFD${key.slice(key.indexOf("字"))} ok`;

  const { stdout } = await output({ stream: "stdout", text, gap: true });

  expect(stdout).toBe("\uFFFD\uFFFD[REDACTED] ok");
});

test("a whole secret and ordinary text after a gap are handled as usual", async () => {
  const text = `> all tests passed\n${secrets.TOKEN}\n`;

  const { stdout } = await output(
    { stream: "stdout", text: text.slice(0, 2), gap: true },
    { stream: "stdout", text: text.slice(2) },
  );

  expect(stdout).toBe("> all tests passed\n[REDACTED]\n");
});
