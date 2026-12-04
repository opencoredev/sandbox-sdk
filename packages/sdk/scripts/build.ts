import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { externalPackages } from "./externals.ts";

type ExportTarget = (typeof pkg.exports)[keyof typeof pkg.exports];

/** Every export except `./package.json` maps conditions to files. */
function isConditionalExport(target: ExportTarget): target is Exclude<ExportTarget, string> {
  return typeof target !== "string";
}

// Chunk names are content hashes, so stale chunks from earlier builds would otherwise ship.
await rm(new URL("../dist", import.meta.url), { recursive: true, force: true });

// Entry points come from package.json exports and bin so each subpath and CLI binary builds together.
const binEntries = Object.values(pkg.bin ?? {}).map((target) =>
  target.replace("./dist/", "src/").replace(/\.js$/, ".ts"),
);

const entrypoints = [
  ...Object.values(pkg.exports).flatMap((target) =>
    isConditionalExport(target)
      ? [target.default.replace("./dist/", "src/").replace(/\.js$/, ".ts")]
      : [],
  ),
  ...binEntries,
];

// Every peer must be on the explicit list. The list, not peerDependencies, decides what stays external, so
// dropping a provider SDK from the peers can never bundle the copy installed for development.
const unlisted = Object.keys(pkg.peerDependencies).filter(
  (name) => !externalPackages.includes(name),
);

if (unlisted.length) {
  console.error(`Add these peers to scripts/externals.ts: ${unlisted.join(", ")}`);
  process.exit(1);
}

const external = externalPackages.flatMap((name) => [name, `${name}/*`]);

const result = await Bun.build({
  entrypoints,
  outdir: "dist",
  root: "src",
  target: "node",
  format: "esm",
  splitting: true,
  minify: true,
  external,
  metafile: true,
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The SDK has zero runtime dependencies: nothing from node_modules may be bundled into dist.
const bundled = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
  input.includes("node_modules"),
);

if (!result.metafile || bundled.length) {
  console.error(
    result.metafile
      ? `dist bundles code from node_modules:\n  ${bundled.slice(0, 20).join("\n  ")}`
      : "Bun.build returned no metafile; cannot check for bundled dependencies",
  );
  process.exit(1);
}

// Some Bun versions hoist a `require` shim, `createRequire(import.meta.url)`, to the top of a
// shared chunk. A CommonJS bundle of the SDK has no import.meta.url, so it throws on load.
const requireShim = /\bcreateRequire\b[^;]{0,40};\s*var\s+[\w$]+\s*=\s*[\w$]+\(import\.meta\.url\)/;

const shimmed = result.outputs.filter((output) =>
  requireShim.test(readFileSync(output.path, "utf8")),
);

if (shimmed.length > 0) {
  console.error(
    `Build emitted a top-level createRequire(import.meta.url), which breaks CommonJS bundles:\n${shimmed.map((output) => `  ${output.path}`).join("\n")}\nUse the Bun version in package.json's packageManager.`,
  );
  process.exit(1);
}

// Preserve Node shebang and executable bit on every CLI bin target.
for (const target of Object.values(pkg.bin ?? {})) {
  const filePath = join(import.meta.dirname, "..", target);
  const content = readFileSync(filePath, "utf8");

  if (!content.startsWith("#!/usr/bin/env node\n"))
    writeFileSync(filePath, `#!/usr/bin/env node\n${content}`);
  chmodSync(filePath, 0o755);
}
