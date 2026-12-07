import type {
  CreateInput,
  Provider,
  Capability,
  SandboxInfo,
  TemplateBuildOptions,
  TemplateInfo,
  TemplateSpec,
} from "./provider.js";
import type {
  ConnectOptions,
  CreateOptions,
  ListOptions,
  MethodsFor,
  ProviderSandbox,
  ReapOptions,
  SandboxBase,
} from "./types.js";
import { SandboxError, Redactor, invalid, isNotFound } from "./errors.js";
import { observeAcquire } from "./events.js";
import {
  destroyWithRetry,
  forgetKey,
  forgetSandbox,
  knownKey,
  rememberKey,
  rollbackOwnedSandbox,
  trackCleanup,
  untilAborted,
  withKeyLock,
} from "./keys.js";

export { SandboxError } from "./errors.js";

export { withRetry, type RetryOptions } from "./retry.js";

export type { ErrorCode, ErrorOptions } from "./errors.js";

export type {
  Sandbox,
  SandboxBase,
  ProviderSandbox,
  CreateOptions,
  ConnectOptions,
  ListOptions,
  ReapOptions,
  PreviewOptions,
  Usage,
  Locator,
  RunOptions,
  RunHandle,
  RunResult,
  OutputChunk,
  Capability,
  CapabilityMethods,
  MethodsFor,
  SandboxInfo,
  FileInfo,
  Labels,
  Preview,
  Terminal,
  TerminalOptions,
} from "./types.js";

export type {
  WriteOptions,
  SnapshotOptions,
  TemplateSpec,
  TemplateBuildOptions,
  TemplateInfo,
} from "./provider.js";

export type { NativeApi, NativeRequestOptions, HttpMethod } from "./native.js";

export type { Files, FileDiff, FileEvent, CopyOptions, MoveOptions } from "./files.js";

export type {
  SandboxEvent,
  SandboxEventBase,
  SandboxEventListener,
  SandboxFileEvent,
  FileOperation,
} from "./events.js";

export type {
  ProcessHandle,
  ProcessInfo,
  StartOptions,
  Readiness,
  WaitOptions,
} from "./processes.js";

export type { Git } from "./git.js";

/**
 * Check a capability at runtime and narrow the sandbox type to include its methods.
 * Use it when the provider is chosen at runtime: `if (hasCapability(box, "pause")) await box.pause();`
 */
export function hasCapability<B extends SandboxBase<unknown>, K extends Capability>(
  box: B,
  capability: K,
): box is B & (K extends Capability ? MethodsFor<K> : never) {
  return box.capabilities.has(capability);
}

const sdkLabel = { "sandbox-sdk": "1" };

/** The optional provider methods each capability stands for. */
const capabilityMethods = [
  ["pause", ["pause", "resume"]],
  ["snapshot", ["snapshot"]],
  ["terminal", ["terminal"]],
  ["snapshot-delete", ["deleteSnapshot"]],
  ["templates", ["buildTemplate"]],
] as const satisfies readonly (readonly [Capability, readonly (keyof Provider)[]])[];

function isCallable<T>(value: T): value is NonNullable<T> {
  return typeof value === "function";
}

function validate(provider: Provider, options: CreateOptions) {
  for (const name of Object.keys({ ...options.env, ...options.secrets }))
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) invalid("Invalid environment variable name");

  // Both directions: a declared capability needs its methods, and a method needs its capability,
  // because the handle only exposes a method whose capability is declared.
  for (const [capability, methods] of capabilityMethods) {
    const present = methods.filter((method) => isCallable(provider[method]));

    if (provider.capabilities.has(capability) && present.length !== methods.length)
      throw new SandboxError(
        `Invalid adapter capabilities. ${provider.name} declares "${capability}" but does not implement ${methods.join(" and ")}. Fix the adapter contract.`,
        { code: "provider" },
      );

    if (!provider.capabilities.has(capability) && present.length > 0)
      throw new SandboxError(
        `Invalid adapter capabilities. ${provider.name} implements ${present.join(" and ")} but does not declare "${capability}". Fix the adapter contract.`,
        { code: "provider" },
      );
  }

  if (options.size !== undefined && !provider.capabilities.has("size"))
    throw new SandboxError(
      "Creation refused. Provider cannot enforce size. Choose a provider with size support.",
      { code: "unsupported" },
    );

  if (
    options.network !== undefined &&
    options.network !== "all" &&
    !provider.capabilities.has("network-policy")
  )
    throw new SandboxError(
      "Creation refused. Provider cannot enforce network policy. Choose a provider with network-policy support.",
      { code: "unsupported" },
    );

  if (options.from !== undefined && !provider.capabilities.has("snapshot"))
    throw new SandboxError(
      "Creation refused. Provider cannot restore snapshots. Choose a provider with snapshot support.",
      { code: "unsupported" },
    );

  if (options.keyMode === "exact" && provider.keyMode !== "exact" && !options.locator?.withLock)
    throw new SandboxError(
      "Exact key mode unavailable. Two-function locator storage cannot enforce distributed uniqueness. Supply locator.withLock or use an exact provider.",
      { code: "unsupported" },
    );

  for (const port of options.ports ?? [])
    if (!Number.isInteger(port) || port < 1 || port > 65535) invalid("Invalid port");

  for (const value of [options.timeoutMs, options.idleTimeoutMs])
    if (value !== undefined && (!Number.isFinite(value) || value <= 0))
      invalid("Timeouts must be positive milliseconds");
}

export function createSandbox<P extends Provider>(
  provider: P,
  options?: CreateOptions,
): Promise<ProviderSandbox<P>>;
export async function createSandbox(
  provider: Provider,
  options: CreateOptions = {},
): Promise<SandboxBase<unknown>> {
  const redactor = new Redactor();
  redactor.add(Object.values(options.secrets ?? {}));

  let commitRollback: ((reconcileLocator: boolean) => Promise<boolean>) | undefined;

  async function acquire(holdLock: (work: Promise<unknown>) => void = () => {}) {
    let owned: SandboxInfo | undefined;
    let allocatedId: string | undefined;

    const abortErr = (detail: string) =>
      new SandboxError(`Creation aborted. ${detail} Retry with a fresh signal.`, {
        code: "aborted",
      });

    const cleanErr = (ok: boolean, msg = "Late sandbox destroyed.") =>
      abortErr(ok ? msg : "Cleanup unconfirmed; inspect your provider.");

    const dropOwned = async (handle?: SandboxBase<unknown>): Promise<boolean> => {
      const oid = owned?.id;
      owned = undefined;

      if (!oid) {
        if (handle) await handle.close().catch(() => {});

        return true;
      }

      return rollbackOwnedSandbox(
        provider,
        oid,
        options,
        false,
        handle ? () => handle.close() : undefined,
      );
    };

    try {
      validate(provider, options);

      if (options.signal?.aborted) throw abortErr("Signal was already aborted.");
      let info: SandboxInfo | undefined;

      if (options.key) {
        const stored =
          (options.locator
            ? await untilAborted(options.locator.get(options.key), options.signal)
            : undefined) ?? knownKey(provider, options.key);

        if (stored) {
          try {
            info = await untilAborted(provider.connect(stored), options.signal);
          } catch (error) {
            if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
            forgetKey(provider, options.key);
          }

          // The cached ID's key and labels can't be read while it sleeps: find wakes and verifies it.
          if (
            provider.readsMetadataOnlyWhenRunning &&
            info !== undefined &&
            info.state !== "running"
          )
            info = undefined;
        }

        // A stopped sandbox may never run again (an ended non-persistent Vercel session). The adapter's
        // find decides: it returns the sandbox when it can resume, and removes and skips it when it cannot.
        if (info?.state === "stopped") {
          info = undefined;
          forgetKey(provider, options.key);
        }

        info ??= await untilAborted(
          provider.find(options.key, { signal: options.signal }),
          options.signal,
        );
      }

      let created = !info;

      if (!info) {
        const {
          secrets,
          locator: _locator,
          keyMode: _keyMode,
          trackChanges: _trackChanges,
          onEvent: _onEvent,
          ...input
        } = options;

        const request: CreateInput = {
          ...input,
          env: { ...options.env, ...secrets },
          secretNames: Object.keys(secrets ?? {}),
          labels: { ...options.labels, ...sdkLabel },
        };

        const pending = provider.create(request).catch(async (error) => {
          // A native unique-name conflict can race the initial lookup on another client.
          if (options.key && provider.keyMode === "exact" && !options.signal?.aborted) {
            // The create's own error (often outcome_unknown) says more than a failed follow-up lookup.
            const existing = await provider
              .find(options.key, { signal: options.signal })
              .catch(() => {
                throw error;
              });

            if (existing) {
              created = false;

              return existing;
            }
          }

          throw error;
        });

        if (options.signal) {
          const signal = options.signal;
          let abort = () => {};

          const cancellation = new Promise<never>((_, reject) => {
            abort = () => reject(abortErr("Any late sandbox will be destroyed."));
            signal.addEventListener("abort", abort, { once: true });

            if (signal.aborted) abort();
          });

          const cleanupLate = (value: SandboxInfo): Promise<boolean> =>
            created ? destroyWithRetry(provider, value.id) : Promise.resolve(true);

          const arrival = pending.then(async (value) => {
            if (signal.aborted) throw cleanErr(await cleanupLate(value));

            return value;
          });

          try {
            info = await Promise.race([arrival, cancellation]);
          } catch (raceError) {
            const late = arrival.then(
              async (value) => {
                await cleanupLate(value);
              },
              () => {},
            );

            trackCleanup(late);
            holdLock(late);
            throw raceError;
          } finally {
            signal.removeEventListener("abort", abort);
          }
        } else info = await pending;

        if (created) {
          owned = info;
          allocatedId = info.id;
        }
      }

      if (options.signal?.aborted) throw cleanErr(await dropOwned());

      if (options.key) {
        await options.locator?.set(options.key, info.id);
        rememberKey(provider, options.key, info.id);
      }

      if (options.signal?.aborted) throw cleanErr(await dropOwned());

      const { makeHandle } = await import("./handle.js");
      const handle = await makeHandle(provider, info, created, options, redactor);

      if (options.signal?.aborted) throw cleanErr(await dropOwned(handle), "Sandbox cleaned up.");

      if (owned) {
        const oid = owned.id;

        commitRollback = (reconcile) =>
          reconcile
            ? rollbackOwnedSandbox(provider, oid, options, true, () => handle.close())
            : handle.close().then(
                () => true,
                () => true,
              );
      } else {
        commitRollback = () =>
          handle.close().then(
            () => true,
            () => true,
          );
      }

      return handle;
    } catch (error) {
      await dropOwned();
      throw redactor.error(error, provider.name, allocatedId);
    }
  }

  return observeAcquire(
    "sandbox.create",
    options.onEvent,
    redactor,
    provider.name,
    (box) => box.created,
    options.key,
    async () => {
      try {
        return await (options.key
          ? withKeyLock(
              provider,
              options.key,
              {
                ...options,
                // Lock failed after callback returned: reconcile via withLock before destroying so
                // we never erase a replacement mapping written by another host.
                onLockFailure: () => commitRollback?.(true) ?? Promise.resolve(true),
                // Lock committed and released before abort was observed: another client may already
                // own the shared keyed sandbox, so close only our handle without destroying it.
                onPostCommitAbort: () => commitRollback?.(false) ?? Promise.resolve(true),
              },
              acquire,
            )
          : acquire());
      } catch (error) {
        throw redactor.error(error, provider.name);
      }
    },
  );
}

export function connectSandbox<P extends Provider>(
  provider: P,
  id: string,
  options?: ConnectOptions,
): Promise<ProviderSandbox<P>>;
export async function connectSandbox(
  provider: Provider,
  id: string,
  options: ConnectOptions = {},
): Promise<SandboxBase<unknown>> {
  const redactor = new Redactor();
  redactor.add(Object.values(options.secrets ?? {}));

  return observeAcquire(
    "sandbox.connect",
    options.onEvent,
    redactor,
    provider.name,
    () => options.recoverSecrets === false,
    undefined,
    async () => {
      try {
        validate(provider, options);

        if (options.signal?.aborted)
          throw new SandboxError(
            "Connect aborted. Signal was already aborted. Retry with a fresh signal.",
            { code: "aborted" },
          );

        const info = await untilAborted(
          provider.connect(id),
          options.signal,
          "Connect aborted. The signal was cancelled while connecting. Retry with a fresh signal.",
        );

        const { makeHandle } = await import("./handle.js");

        // A sleeping sandbox's key can't be read on such a provider, so it may be keyed: disposal closes
        // the handle rather than destroy what may be someone's keyed sandbox.
        const unread = provider.readsMetadataOnlyWhenRunning === true && info.state !== "running";

        const handle = await makeHandle(
          provider,
          info,
          false,
          { ...options, key: info.key },
          redactor,
          options.recoverSecrets ?? true,
          unread,
        );

        if (options.signal?.aborted) {
          await handle.close().catch(() => {});
          throw new SandboxError(
            "Connect aborted. Handle closed after cancellation. Retry with a fresh signal.",
            { code: "aborted" },
          );
        }

        return handle;
      } catch (error) {
        throw redactor.error(error, provider.name, id);
      }
    },
  );
}

export async function listSandboxes(
  provider: Provider,
  options: ListOptions = {},
): Promise<SandboxInfo[]> {
  try {
    return (await provider.list({ ...options.labels, ...sdkLabel })).filter(
      (info) => info.labels["sandbox-sdk"] === "1",
    );
  } catch (error) {
    throw new Redactor().error(error, provider.name);
  }
}

export async function reapSandboxes(
  provider: Provider,
  options: ReapOptions = {},
): Promise<number> {
  if (
    options.olderThanMs !== undefined &&
    (!Number.isFinite(options.olderThanMs) || options.olderThanMs < 0)
  )
    invalid("olderThanMs must be non-negative");
  const isActive = options.idleOnly ? (await import("./run.js")).isRunActive : () => false;
  const minAge = options.olderThanMs ?? 0;
  let count = 0;

  try {
    for (const info of await listSandboxes(provider, options)) {
      if (Date.now() - info.createdAt < minAge) continue;

      if (options.idleOnly) {
        if (isActive(provider.name, info.id)) continue;
        const activity = await sandboxActivity(provider, info.id);

        // Already gone counts as reaped.
        if (activity === "gone") {
          count++;
          continue;
        }

        if (activity === "busy") continue;
      }

      // A run from this realm may have started while the sandbox was inspected.
      if (isActive(provider.name, info.id)) continue;
      forgetSandbox(provider, info.id);

      try {
        await provider.destroy(info.id);
      } catch (error) {
        if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
      }

      count++;
    }

    return count;
  } catch (error) {
    throw new Redactor().error(error, provider.name);
  }
}

/** The members of a provider type, or of a union of them, that do not declare `K`. */
type Lacking<P, K extends Capability> =
  P extends Provider<infer _N, infer C, infer _X> ? ([K] extends [C] ? never : P) : never;

/** `unknown` when every member of `P` declares `K`, else a property that names the missing capability. */
type Requires<P, K extends Capability> = [Lacking<P, K>] extends [never]
  ? unknown
  : { readonly missingCapability: K };

/** The template spec a provider accepts: its own widened spec, or the portable one. */
export type TemplateSpecOf<P> = P extends {
  buildTemplate(
    spec: infer S extends TemplateSpec,
    options: TemplateBuildOptions,
  ): Promise<TemplateInfo>;
}
  ? S
  : TemplateSpec;

/** The hook behind a provider-level capability, or `unsupported` before any request. */
function hook<T>(
  provider: Provider,
  capability: Capability,
  what: string,
  found: T | undefined,
): T {
  if (!provider.capabilities.has(capability))
    throw new SandboxError(
      `${what} unavailable. Provider ${provider.name} lacks the "${capability}" capability. Choose a provider that has it.`,
      { code: "unsupported", provider: provider.name },
    );

  if (!isCallable(found))
    throw new SandboxError(
      "Invalid adapter capabilities. A declared method is missing. Fix the adapter contract.",
      { code: "provider", provider: provider.name },
    );

  // SAFETY: `isCallable` guarantees `found` is a callable function, so it cannot be undefined.
  return found as T;
}

/**
 * Delete a snapshot by the ID `box.snapshot()` returned. Resolves `true` when it was deleted and `false`
 * when it was already gone. Needs a provider with the `"snapshot-delete"` capability.
 */
export async function deleteSnapshot<P extends Provider>(
  provider: P & Requires<P, "snapshot-delete">,
  snapshotId: string,
): Promise<boolean> {
  try {
    const remove = hook(provider, "snapshot-delete", "Snapshot deletion", provider.deleteSnapshot);

    if (!snapshotId) invalid("snapshotId cannot be empty");

    return await remove.call(provider, snapshotId);
  } catch (error) {
    throw new Redactor().error(error, provider.name);
  }
}

/**
 * Build a reusable template and wait until it is ready. Sandboxes start from it with
 * `createSandbox(provider, { from: template.id })`. Needs a provider with the `"templates"` capability;
 * the spec type widens to the provider's own fields.
 */
export async function buildTemplate<P extends Provider>(
  provider: P & Requires<P, "templates">,
  spec: TemplateSpecOf<P>,
  options: TemplateBuildOptions = {},
): Promise<TemplateInfo> {
  try {
    const build = hook(provider, "templates", "Template building", provider.buildTemplate);
    const portable: TemplateSpec = spec;

    if (!portable.name) invalid("Template name cannot be empty");

    if (portable.run?.some((step) => !step.trim()))
      invalid("Template run steps must be non-empty commands");

    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    )
      invalid("Timeouts must be positive milliseconds");

    return await build.call(provider, portable, options);
  } catch (error) {
    throw new Redactor().error(error, provider.name);
  }
}

const runsDir = "/tmp/.sandbox-sdk/runs";

/** Fail safe: a scan that cannot prove every process untagged, or that fails at all, means busy. */
async function procScanBusy(provider: Provider, id: string): Promise<boolean> {
  if (!provider.procActivity) return false;
  const { activityScanCommand } = await import("./run.js");

  try {
    const result = await provider.exec(id, {
      command: activityScanCommand,
      cwd: "/",
      env: {},
      timeoutMs: 30_000,
      onChunk() {},
    });

    return result.timedOut || result.exitCode !== 0;
  } catch {
    return true;
  }
}

/** Whether a sandbox is idle, still has a live process or run, or no longer exists. */
async function sandboxActivity(provider: Provider, id: string): Promise<"idle" | "busy" | "gone"> {
  let box: SandboxBase<unknown>;

  try {
    const info = await provider.connect(id);

    // Reading a sleeping sandbox would wake it; one that went to sleep since listing is left alone.
    if (provider.readsMetadataOnlyWhenRunning && info.state !== "running") return "busy";

    // A sandbox its adapter confirms fully stopped runs nothing, and probing it would fail or start it.
    // One the adapter cannot confirm (still stopping or saving) is left for a later sweep.
    if ((info.state === "stopped" || info.state === "paused") && provider.isStopped)
      return (await provider.isStopped(id)) ? "idle" : "busy";
    const { makeHandle } = await import("./handle.js");
    box = await makeHandle(provider, info, false, {}, new Redactor(), false);
  } catch (error) {
    if (error instanceof SandboxError && error.code === "not_found") return "gone";
    throw error;
  }

  try {
    // Markers still count on procActivity adapters: an older client may have written one.
    const probes = Promise.all([box.processes(), runMarkers(box), procScanBusy(provider, id)]);
    let found: Awaited<typeof probes>;

    try {
      found = await probes;
    } catch (error) {
      // A probe refused because the sandbox went to sleep mid-check proves nothing: leave it alone.
      if (provider.readsMetadataOnlyWhenRunning) return "busy";
      throw error;
    }

    const [processes, runs, scanned] = found;

    const live = processes.some(
      (process) => process.status === "running" || process.status === "starting",
    );

    return live || runs.length > 0 || scanned ? "busy" : "idle";
  } finally {
    await box.close();
  }
}

/** Activity markers of in-flight runs; none when the runs directory does not exist. */
async function runMarkers(box: SandboxBase<unknown>) {
  try {
    return await box.files.list(runsDir);
  } catch (error) {
    if (isNotFound(error)) return [];

    // Some adapters report a missing path as a generic provider error.
    if (
      error instanceof SandboxError &&
      error.code === "provider" &&
      !(await box.files.exists(runsDir))
    )
      return [];
    throw error;
  }
}
