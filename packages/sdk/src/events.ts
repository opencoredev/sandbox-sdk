import type { ErrorCode, Redactor } from "./errors.js";
import { SandboxError, scrubCredentials } from "./errors.js";

/** File operation names emitted on {@link SandboxFileEvent}. */
export type FileOperation =
  | "read"
  | "write"
  | "append"
  | "edit"
  | "copy"
  | "move"
  | "chmod"
  | "list"
  | "stat"
  | "exists"
  | "remove"
  | "upload"
  | "download"
  | "search"
  | "mark"
  | "changes";

/** Fields shared by every client lifecycle event. All strings are redacted. */
export interface SandboxEventBase {
  /** Epoch milliseconds when the event was emitted. */
  readonly timestamp: number;
  /** Provider name, redacted. */
  readonly provider: string;
  /** Sandbox ID when known and safe to report (omitted while secret recovery is pending). */
  readonly sandboxId?: string;
  /** Elapsed wall-clock time of the operation in milliseconds. */
  readonly durationMs: number;
  /** `"ok"` when the SDK call resolved, `"error"` when it threw a {@link SandboxError}. */
  readonly outcome: "ok" | "error";
  /** The {@link SandboxError.code} when `outcome === "error"`. */
  readonly errorCode?: ErrorCode;
}

/** Lifecycle event emitted for file operations on `box.files`. */
export type SandboxFileEvent = SandboxEventBase & {
  readonly type: "sandbox.file";
  readonly operation: FileOperation;
  readonly path?: string;
};

/**
 * Structured client-level lifecycle event delivered to `onEvent`.
 * Every string field is scrubbed of registered secrets and credential-shaped values.
 * On handles where lazy secret recovery has not yet completed, provider-supplied
 * identifiers (`sandboxId`, `key`, `snapshotId`) are omitted so unrecovered secrets
 * cannot leak through telemetry.
 */
export type SandboxEvent =
  | (SandboxEventBase & {
      readonly type: "sandbox.create";
      readonly created?: boolean;
      readonly key?: string;
    })
  | (SandboxEventBase & {
      readonly type: "sandbox.connect";
      readonly key?: string;
    })
  | (SandboxEventBase & {
      readonly type: "sandbox.run";
      readonly command: string;
      readonly cwd: string;
      /** Whether the command exited with code 0 without timing out. Absent on SDK error. */
      readonly ok?: boolean;
      readonly exitCode?: number | null;
      readonly timedOut?: boolean;
      readonly truncated?: boolean;
    })
  | (SandboxEventBase & {
      readonly type: "sandbox.start";
      readonly name?: string;
      readonly command: string;
      readonly ready?: boolean;
    })
  | SandboxFileEvent
  | (SandboxEventBase & {
      readonly type: "sandbox.preview";
      readonly port: number;
    })
  | (SandboxEventBase & { readonly type: "sandbox.pause" })
  | (SandboxEventBase & { readonly type: "sandbox.resume" })
  | (SandboxEventBase & {
      readonly type: "sandbox.snapshot";
      readonly snapshotId?: string;
    })
  | (SandboxEventBase & { readonly type: "sandbox.close" })
  | (SandboxEventBase & { readonly type: "sandbox.destroy" });

/** Callback receiving structured lifecycle events. Sync throws and rejected promises are ignored. */
export type SandboxEventListener = (event: SandboxEvent) => void;

/** @internal Scrub a string for telemetry using both registered secrets and credential patterns. */
export function cleanTelemetryText(redactor: Redactor, value: string): string {
  return scrubCredentials(redactor.text(value));
}

/** @internal Scrub an optional string for telemetry. */
export function cleanOptionalTelemetry(
  redactor: Redactor,
  value: string | undefined,
): string | undefined {
  return value === undefined ? undefined : cleanTelemetryText(redactor, value);
}

/**
 * @internal Invoke an `onEvent` listener without ever allowing synchronous throws
 * or asynchronous rejections to interfere with the sandbox operation.
 */
export function emitSandboxEvent(
  listener: SandboxEventListener | undefined,
  event: SandboxEvent,
): void {
  if (!listener) return;

  try {
    void Promise.resolve(listener(event)).catch(() => {});
  } catch {
    // Observability hooks must never alter SDK behavior or outcomes.
  }
}

/** @internal Observe `createSandbox` or `connectSandbox` outside the keyed lock while respecting lazy secret recovery. */
export async function observeAcquire<
  T extends { readonly id: string; readonly key?: string; readonly created: boolean },
>(
  type: "sandbox.create" | "sandbox.connect",
  listener: SandboxEventListener | undefined,
  redactor: Redactor,
  providerName: string,
  safeIdentity: (box: T) => boolean,
  requestedKey: string | undefined,
  action: () => Promise<T>,
): Promise<T> {
  if (!listener) return action();
  const started = Date.now();
  const safeProvider = cleanTelemetryText(redactor, providerName);

  try {
    const box = await action();
    const okId = safeIdentity(box);

    if (type === "sandbox.create")
      emitSandboxEvent(listener, {
        type,
        timestamp: Date.now(),
        provider: safeProvider,
        sandboxId: okId ? cleanTelemetryText(redactor, box.id) : undefined,
        created: box.created,
        key: okId ? cleanOptionalTelemetry(redactor, requestedKey) : undefined,
        durationMs: Date.now() - started,
        outcome: "ok",
      });
    else
      emitSandboxEvent(listener, {
        type,
        timestamp: Date.now(),
        provider: safeProvider,
        sandboxId: okId ? cleanTelemetryText(redactor, box.id) : undefined,
        key: okId ? cleanOptionalTelemetry(redactor, box.key) : undefined,
        durationMs: Date.now() - started,
        outcome: "ok",
      });

    return box;
  } catch (error) {
    emitSandboxEvent(listener, {
      type,
      timestamp: Date.now(),
      provider: safeProvider,
      durationMs: Date.now() - started,
      outcome: "error",
      errorCode: error instanceof SandboxError ? error.code : "provider",
    });
    throw error;
  }
}
