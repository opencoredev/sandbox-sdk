import { Redactor, SandboxError, isNotFound } from "./errors.js";
import type { Provider } from "./provider.js";
import type { SandboxBase } from "./types.js";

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
export async function sandboxActivity(
  provider: Provider,
  id: string,
): Promise<"idle" | "busy" | "gone"> {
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
