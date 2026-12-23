// Runs tests/workers.test.ts against the package npm would publish, in the real Workers runtime. The unit
// tests load src, so only this run sees minified output and the exports map. Offline: the Worker talks to a local E2B.
//
//   bun scripts/workers-smoke.ts                build, pack, then test the tarball's files
//   SKIP_BUILD=1 bun scripts/workers-smoke.ts   reuse dist
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

const sdkDir = resolve(import.meta.dir, "..");

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const { status, error } = spawnSync(command, args, {
    cwd: sdkDir,
    env,
    stdio: "inherit",
    timeout: 300_000,
  });

  if (status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed: ${error?.message ?? `exit ${status}`}`);
}

if (process.env.SKIP_BUILD !== "1") run("bun", ["run", "build"]);

const work = mkdtempSync(join(tmpdir(), "sandbox-sdk-workers-smoke-"));

try {
  run("npm", ["pack", "--ignore-scripts", "--pack-destination", work]);
  const tarball = `${pkg.name.replace("@", "").replace("/", "-")}-${pkg.version}.tgz`;
  run("tar", ["-xzf", join(work, tarball), "-C", work]);
  run("bunx", ["vitest", "run", "tests/workers.test.ts", "--maxWorkers=2"], {
    ...process.env,
    SANDBOX_SDK_PACKAGE: join(work, "package"),
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
