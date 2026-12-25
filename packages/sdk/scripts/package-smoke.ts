// Runs the package smoke scripts against one build: the bundle and consumer checks side by side, then the
// Workers tests alone, because they time real requests. Each script's output is printed whole once it is
// done, and any failure fails the run.
//
//   bun scripts/package-smoke.ts                build, then run every smoke script
//   SKIP_BUILD=1 bun scripts/package-smoke.ts   reuse dist
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";

const sdkDir = resolve(import.meta.dir, "..");
const stages = [["smoke:bundle", "smoke:consumer"], ["smoke:workers"]];

if (process.env.SKIP_BUILD !== "1") {
  const built = spawnSync("bun", ["run", "build"], { cwd: sdkDir, stdio: "inherit" });

  if (built.status !== 0) process.exit(1);
}

function run(script: string) {
  return new Promise<{ script: string; ok: boolean; output: string }>((done) => {
    const started = performance.now();

    const child = spawn("bun", ["run", script], {
      cwd: sdkDir,
      env: { ...process.env, SKIP_BUILD: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    child.stdout.on("data", (data: Buffer) => (output += data.toString()));
    child.stderr.on("data", (data: Buffer) => (output += data.toString()));
    child.on("error", (error) => (output += String(error)));
    child.on("close", (code) => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);

      done({
        script,
        ok: code === 0,
        output: `${output}\n${script}: exit ${code}, ${seconds} s\n`,
      });
    });
  });
}

const failed: string[] = [];

for (const scripts of stages)
  for (const result of scripts.map(run)) {
    const { script, ok, output } = await result;
    console.log(output);

    if (!ok) failed.push(script);
  }

if (failed.length) {
  console.error(`Package smoke failed: ${failed.join(", ")}`);
  process.exit(1);
}
