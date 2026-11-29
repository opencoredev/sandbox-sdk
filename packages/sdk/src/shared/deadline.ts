import { SandboxError } from "../errors.js";

export interface Deadline<T> {
  /** Receives a signal that aborts when the deadline passes or `signal` aborts. */
  action: (signal: AbortSignal) => PromiseLike<T>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** The provider's own errors, so messages keep its name and advice. */
  aborted: () => SandboxError;
  expired: () => SandboxError;
}

/** Abort and race: an unresponsive transport that ignores the signal must not hold the caller. */
export async function deadline<T>(options: Deadline<T>): Promise<T> {
  const { action, timeoutMs, signal } = options;

  if (signal?.aborted) throw options.aborted();
  const controller = new AbortController();
  const abort = () => controller.abort(options.aborted());
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(options.expired()), timeoutMs);
  let rejectStopped = () => {};

  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", rejectStopped, { once: true });
  });

  try {
    return await Promise.race([stopped, action(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", rejectStopped);
  }
}

/** Resolves after `ms`, or as soon as `signal` fires. */
export function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);

    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }

    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Bytes `range` of a streamed body, cancelled once the range is in. Only the range is kept, so a
 * body larger than it is never buffered whole. `broke` is the provider's error for a broken read.
 */
export async function readRange(
  body: ReadableStream<Uint8Array> | null | undefined,
  range: { offset: number; length: number },
  broke: () => SandboxError,
): Promise<Uint8Array> {
  const end = range.offset + range.length;
  const kept: Uint8Array[] = [];
  let seen = 0;
  let size = 0;
  const reader = body?.getReader();

  try {
    while (reader && seen < end) {
      const { done, value } = await reader.read();

      if (done) break;
      const from = Math.max(range.offset - seen, 0);
      const to = Math.min(end - seen, value.byteLength);

      if (to > from) {
        kept.push(value.slice(from, to));
        size += to - from;
      }

      seen += value.byteLength;
    }
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw broke();
  } finally {
    await reader?.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(size);
  let at = 0;

  for (const part of kept) {
    bytes.set(part, at);
    at += part.byteLength;
  }

  return bytes;
}
