#!/usr/bin/env node
import { runCli } from "./cli/run.js";

const controller = new AbortController();

process.once("SIGINT", () => controller.abort());

process.once("SIGTERM", () => controller.abort());

function writeStream(stream: NodeJS.WriteStream, text: string): void | Promise<void> {
  if (stream.destroyed || stream.writableEnded) return;

  if (!stream.write(text)) {
    return new Promise<void>((resolve) => {
      const done = () => {
        stream.removeListener("drain", done);
        stream.removeListener("error", done);
        stream.removeListener("close", done);
        resolve();
      };

      stream.once("drain", done);
      stream.once("error", done);
      stream.once("close", done);
    });
  }
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  stdin: process.stdin,
  stdout: (text) => writeStream(process.stdout, text),
  stderr: (text) => writeStream(process.stderr, text),
  signal: controller.signal,
});

process.stdin.pause();

process.stdin.unref?.();

// On SIGINT/SIGTERM, sandbox cleanup has already finished; exit promptly even if stdout pipe is blocked.
if (controller.signal.aborted) process.exit(process.exitCode ?? 0);
