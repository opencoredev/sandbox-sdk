import { isNotFound, SandboxError } from "./errors.js";
import type { Provider } from "./provider.js";
import type { CreateOptions } from "./types.js";

// Keys this realm created or found. Provider list indexes can lag a fresh create, and setup
// no longer spends enough time to hide that lag from an immediate same-key lookup.
// Entries leave on destroy, and the oldest go first past the cap, so a long-lived process stays bounded.
const limit = 256;
const known = new WeakMap<Provider, Map<string, string>>();

export const knownKey = (provider: Provider, key: string) => known.get(provider)?.get(key);

export function rememberKey(provider: Provider, key: string, id: string) {
  let keys = known.get(provider);

  if (!keys) {
    keys = new Map();
    known.set(provider, keys);
  }

  keys.delete(key);
  keys.set(key, id);

  if (keys.size > limit) {
    const oldest = keys.keys().next().value;

    if (oldest !== undefined) keys.delete(oldest);
  }
}

export function forgetKey(provider: Provider, key: string) {
  known.get(provider)?.delete(key);
}

export function forgetSandbox(provider: Provider, id: string) {
  const keys = known.get(provider);

  if (!keys) return;

  for (const [key, value] of keys) if (value === id) keys.delete(key);
}

const abortErr = (detail: string) =>
  new SandboxError(`Creation aborted. ${detail} Retry with a fresh signal.`, { code: "aborted" });

/** Waits for a read-only lookup or queue slot, or rejects `aborted` as soon as `signal` fires. */
export async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  message = "Creation aborted. Key lookup cancelled. Retry with a fresh signal.",
): Promise<T> {
  if (!signal) return work;
  let abort = () => {};

  const cancellation = new Promise<never>((_, reject) => {
    abort = () => {
      void work.catch(() => {});
      reject(new SandboxError(message, { code: "aborted" }));
    };

    signal.addEventListener("abort", abort, { once: true });

    if (signal.aborted) abort();
  });

  try {
    return await Promise.race([work, cancellation]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

declare global {
  var __sandboxSdkPendingCleanups: Set<Promise<unknown>> | undefined;
  var __sandboxSdkUnconfirmedCleanups: number | undefined;
}

function pendingCleanups(): Set<Promise<unknown>> {
  let set = globalThis.__sandboxSdkPendingCleanups;

  if (!set) {
    set = new Set<Promise<unknown>>();
    globalThis.__sandboxSdkPendingCleanups = set;
  }

  return set;
}

export function noteUnconfirmedCleanup() {
  globalThis.__sandboxSdkUnconfirmedCleanups =
    (globalThis.__sandboxSdkUnconfirmedCleanups ?? 0) + 1;
}

export function unconfirmedCleanupCount(): number {
  return globalThis.__sandboxSdkUnconfirmedCleanups ?? 0;
}

export async function deleteOwnedLocator(
  key: string,
  locator: CreateOptions["locator"],
  id: string,
) {
  if (!locator?.delete) return;

  const del = async () => {
    if ((await locator.get(key)) === id) await locator.delete?.(key);
  };

  await (locator.withLock ? locator.withLock(key, del) : del()).catch(() => {});
}

export async function rollbackOwnedSandbox(
  provider: Provider,
  id: string,
  options: Pick<CreateOptions, "key" | "locator">,
  reconcileLocator: boolean,
  closeHandle?: () => Promise<void>,
): Promise<boolean> {
  if (closeHandle) await closeHandle().catch(() => {});

  if (options.key) {
    if (reconcileLocator) await deleteOwnedLocator(options.key, options.locator, id);
    else await options.locator?.delete?.(options.key).catch(() => {});
    forgetKey(provider, options.key);
  }

  forgetSandbox(provider, id);

  return destroyWithRetry(provider, id);
}

export async function destroyWithRetry(provider: Provider, id: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await provider.destroy(id);

      return true;
    } catch (error) {
      if (error instanceof SandboxError && isNotFound(error)) return true;

      if (!(error instanceof SandboxError) || !error.retryable || attempt === 2) {
        noteUnconfirmedCleanup();

        return false;
      }

      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }

  return false;
}

export function trackCleanup(work: Promise<unknown>) {
  const set = pendingCleanups();
  const settled = work.catch(() => {}).finally(() => set.delete(settled));
  set.add(settled);
}

export async function waitPendingCleanups(
  timeoutMs = 30_000,
  baseline = unconfirmedCleanupCount(),
): Promise<{ ok: boolean; timedOut: boolean; failed: number }> {
  const set = pendingCleanups();
  let timedOut = false;

  if (set.size > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const deadline = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      });

      while (set.size > 0) {
        const res = await Promise.race([
          Promise.allSettled(set).then(() => "done" as const),
          deadline,
        ]);

        if (res === "timeout") {
          timedOut = true;
          break;
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const failed = Math.max(0, unconfirmedCleanupCount() - baseline);

  return { ok: !timedOut && failed === 0, timedOut, failed };
}

// Serializes same-key callers in this JS realm, including locator read/create/write and the
// locator delete on destroy. Cross-host exactness requires the provider's unique native key
// (see provider keyMode) or the locator's lock, taken here exactly when creation needs it.
const queues = new WeakMap<Provider, Map<string, Promise<unknown>>>();

export async function withKeyLock<T>(
  provider: Provider,
  key: string,
  options: Pick<CreateOptions, "keyMode" | "locator" | "signal"> & {
    onLockFailure?: () => Promise<boolean>;
    onPostCommitAbort?: () => Promise<boolean>;
  },
  action: (holdLock: (work: Promise<unknown>) => void) => Promise<T>,
): Promise<T> {
  if (options.signal?.aborted) throw abortErr("Signal was already aborted.");

  let queue = queues.get(provider);

  if (!queue) {
    queue = new Map();
    queues.set(provider, queue);
  }

  const previous = queue.get(key) ?? Promise.resolve();
  let releaseSlot!: () => void;

  const myTurnDone = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });

  // Chain after `previous` so an aborted waiter never lets a later caller bypass an active holder,
  // and only remove this queue entry after its chained `tail` itself has settled.
  const tail = previous.catch(() => {}).then(() => myTurnDone);
  queue.set(key, tail);

  void tail.finally(() => {
    if (queue.get(key) === tail) queue.delete(key);
  });

  const held: Promise<unknown>[] = [];

  const holdLock = (work: Promise<unknown>) => {
    held.push(work.catch(() => {}));
  };

  try {
    await untilAborted(
      previous.catch(() => {}),
      options.signal,
      "Creation aborted while waiting on key lock.",
    );
  } catch (error) {
    releaseSlot();
    throw error;
  }

  if (options.signal?.aborted) {
    releaseSlot();
    throw abortErr("Signal was already aborted.");
  }

  const withLock = options.locator?.withLock?.bind(options.locator);

  if (options.keyMode === "exact" && provider.keyMode === "best-effort" && withLock) {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      let entered = false;
      let abortedBeforeEntry = false;
      let outcome: { value: T } | undefined;

      const once = <A>(fn: (arg: A) => void, arg: A) => {
        if (!done) {
          done = true;
          fn(arg);
        }
      };

      const signal = options.signal;

      const onAbort = () => {
        if (!entered) {
          abortedBeforeEntry = true;
          releaseSlot();
          once(reject, abortErr("Waiting for locator lock."));
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      // Wrap in Promise.resolve().then(...) so a synchronous throw from withLock still releases the queue slot.
      void Promise.resolve()
        .then(() =>
          withLock(key, async () => {
            entered = true;
            signal?.removeEventListener("abort", onAbort);

            if (abortedBeforeEntry || signal?.aborted) return;

            try {
              outcome = { value: await action(holdLock) };
            } catch (error) {
              once(reject, error);
            } finally {
              if (held.length) await Promise.allSettled(held);
            }
          }),
        )
        .then(
          async () => {
            signal?.removeEventListener("abort", onAbort);

            if (outcome) {
              if (signal?.aborted) {
                const cleaned = (await options.onPostCommitAbort?.().catch(() => false)) ?? true;
                once(
                  reject,
                  abortErr(
                    cleaned ? "Sandbox cleaned up." : "Cleanup unconfirmed; inspect your provider.",
                  ),
                );
              } else {
                once(resolve, outcome.value);
              }
            } else {
              once(reject, abortErr("Lock cancelled."));
            }
          },
          async (lockError) => {
            signal?.removeEventListener("abort", onAbort);

            if (outcome && options.onLockFailure) await options.onLockFailure().catch(() => {});
            once(reject, lockError);
          },
        )
        .finally(releaseSlot);
    });
  }

  try {
    return await action(holdLock);
  } finally {
    void (held.length ? Promise.allSettled(held) : Promise.resolve()).finally(releaseSlot);
  }
}

// Open handles per sandbox. Adapters keep local resources (clients, foreground commands,
// process monitors) by sandbox ID, so only the last handle to close may detach them.
const attached = new WeakMap<Provider, Map<string, number>>();

export function attachHandle(provider: Provider, id: string) {
  let handles = attached.get(provider);

  if (!handles) {
    handles = new Map();
    attached.set(provider, handles);
  }

  handles.set(id, (handles.get(id) ?? 0) + 1);
}

/** Drop one handle's claim. Returns whether it was the last open handle for the sandbox. */
export function detachHandle(provider: Provider, id: string) {
  const handles = attached.get(provider);
  const count = handles?.get(id) ?? 0;

  if (count > 1) {
    handles?.set(id, count - 1);

    return false;
  }

  handles?.delete(id);

  return true;
}
