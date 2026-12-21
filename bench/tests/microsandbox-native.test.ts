import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";

type Manifest = {
  version?: string;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const triples = {
  "darwin-arm64": "darwin-arm64",
  "linux-arm64": "linux-arm64-gnu",
  "linux-x64": "linux-x64-gnu",
  "win32-arm64": "win32-arm64-msvc",
  "win32-x64": "win32-x64-msvc",
} satisfies Record<string, string>;

const report = z
  .object({ header: z.object({ glibcVersionRuntime: z.string().optional() }) })
  .parse(process.report.getReport());

const glibc = report.header.glibcVersionRuntime !== undefined;

const published =
  `${process.platform}-${process.arch}` in triples && (process.platform !== "linux" || glibc);

it("declares each microsandbox remote platform package in @microsandbox/remote", () => {
  const entry = fileURLToPath(import.meta.resolve("@microsandbox/remote"));

  const remoteManifest: Manifest = JSON.parse(
    readFileSync(join(dirname(entry), "package.json"), "utf8"),
  );

  for (const platform of Object.values(triples)) {
    expect(remoteManifest.optionalDependencies?.[`@microsandbox/remote-${platform}`]).toBe(
      remoteManifest.version,
    );
  }
});

it.runIf(published)(
  "loads the microsandbox remote native binding the adapter's create needs",
  async () => {
    const { RemoteContext } = await import("@microsandbox/remote");
    const context = new RemoteContext({ url: "https://api.microsandbox.dev", apiKey: "msb_test" });

    expect(context).toBeTypeOf("object");
  },
);
