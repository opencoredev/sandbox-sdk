#!/usr/bin/env node
import { runCli } from "./cli/run.js";

const controller = new AbortController();

process.once("SIGINT", () => controller.abort());

process.once("SIGTERM", () => controller.abort());

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  stdin: process.stdin,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  signal: controller.signal,
});
