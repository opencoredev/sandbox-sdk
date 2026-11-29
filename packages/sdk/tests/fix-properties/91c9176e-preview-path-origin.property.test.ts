// fix: 91c9176e
// "fix(sdk): keep preview paths on the provider's origin and off its cached result": an absolute or
// protocol-relative path sent the preview's headers to another host, and a path leaked into the
// adapter's cached preview, so later previews without a path pointed at it.
import { expect, test } from "vitest";

import { createSandbox, SandboxError } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import * as fc from "./fc.js";

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

const word = fc.stringOf(
  fc.integer({ min: 0, max: alphabet.length - 1 }).map((index) => alphabet.charAt(index)),
  { minLength: 1, maxLength: 8 },
);

const path = fc.oneof(
  word.map((name) => name),
  word.map((name) => `/${name}?q=1`),
  word.map((name) => `../${name}/`),
  word.map((name) => `//${name}.example/steal`),
  word.map((name) => `https://${name}.example/steal`),
  word.map((name) => `http://box-1.preview.invalid/${name}`),
);

test("a preview path never leaves the preview's origin or changes the adapter's cached preview", async () => {
  const provider = memory();
  const cached = { url: "https://box-1.preview.invalid/app/" };

  provider.previewUrl = async () => cached;
  const box = await createSandbox(provider);

  try {
    await fc.assert(
      fc.asyncProperty(path, async (target) => {
        try {
          const preview = await box.preview(3000, { path: target });

          expect(new URL(preview.url).origin).toBe("https://box-1.preview.invalid");
        } catch (error) {
          expect(error).toBeInstanceOf(SandboxError);
          expect(new URL(target, cached.url).origin).not.toBe("https://box-1.preview.invalid");
        }

        expect(cached.url).toBe("https://box-1.preview.invalid/app/");
        expect((await box.preview(3000)).url).toBe("https://box-1.preview.invalid/app/");
      }),
      { numRuns: 150 },
    );
  } finally {
    await box.destroy();
  }
});
