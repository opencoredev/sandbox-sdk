#!/usr/bin/env node
import { runCli } from "./cli/run.js";

const controller = new AbortController();
const outputClosed = new AbortController();

process.once("SIGINT", () => controller.abort());

process.once("SIGTERM", () => controller.abort());

const markOutputClosed = () => outputClosed.abort();

process.stdout.once("close", markOutputClosed);

process.stdout.once("error", markOutputClosed);

function writeStream(stream: NodeJS.WriteStream, text: string): boolean | Promise<boolean> {
  if (stream.destroyed || stream.writableEnded) return false;

  if (!stream.write(text)) {
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        stream.removeListener("drain", onDrain);
        stream.removeListener("error", onClosed);
        stream.removeListener("close", onClosed);
      };

      const onDrain = () => {
        cleanup();
        resolve(true);
      };

      const onClosed = () => {
        cleanup();
        resolve(false);
      };

      stream.once("drain", onDrain);
      stream.once("error", onClosed);
      stream.once("close", onClosed);
    });
  }

  return true;
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  stdin: process.stdin,
  stdout: (text) => writeStream(process.stdout, text),
  stderr: (text) => writeStream(process.stderr, text),
  signal: controller.signal,
  outputClosed: outputClosed.signal,
});

process.stdout.removeListener("close", markOutputClosed);

process.stdout.removeListener("error", markOutputClosed);

process.stdin.pause();

process.stdin.unref?.();

// On SIGINT/SIGTERM or closed stdout, sandbox cleanup has already finished; exit promptly even if stdin stays open.
if (
  controller.signal.aborted ||
  outputClosed.signal.aborted ||
  process.stdout.destroyed ||
  process.stdout.writableEnded
)
  process.exit(process.exitCode ?? 0);
