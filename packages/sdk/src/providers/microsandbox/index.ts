import {
  createMicrosandboxProvider,
  type MicrosandboxModule,
  type MicrosandboxOptions,
  type MicrosandboxProvider,
} from "./provider.js";

export type {
  MicrosandboxCapability,
  MicrosandboxClientSdk,
  MicrosandboxComputeType,
  MicrosandboxHooks,
  MicrosandboxModule,
  MicrosandboxNative,
  MicrosandboxOptions,
  MicrosandboxPeerContext,
  MicrosandboxPeerContextOptions,
  MicrosandboxPeerExecEvent,
  MicrosandboxPeerExecHandle,
  MicrosandboxPeerExecOptions,
  MicrosandboxPeerFs,
  MicrosandboxPeerSandbox,
  MicrosandboxPlane,
  MicrosandboxProvider,
  MicrosandboxSandboxSdk,
  MicrosandboxSdkModule,
} from "./provider.js";

function isMissingPackage(error: Error, packageName: string): boolean {
  const code = "code" in error ? error.code : undefined;

  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false;

  return error.message.includes(`'${packageName}'`) || error.message.includes(`"${packageName}"`);
}

// Resolve both optional peers at runtime so bundlers never require the one an app omitted.
function importRemoteMicrosandbox(): Promise<typeof import("@microsandbox/remote")> {
  return import(["@microsandbox", "remote"].join("/"));
}

function importLegacyMicrosandbox(): Promise<MicrosandboxModule> {
  return import(["micro", "sandbox"].join(""));
}

/**
 * Loads `@microsandbox/remote`, falling back to the legacy `microsandbox` package when only the
 * older peer is installed so minor SDK upgrades remain non-breaking. When neither package is
 * installed, rethrows the `@microsandbox/remote` error so callers see the recommended install.
 */
export async function loadMicrosandboxPeer(
  primary: () => Promise<MicrosandboxModule> = importRemoteMicrosandbox,
  fallback: () => Promise<MicrosandboxModule> = importLegacyMicrosandbox,
): Promise<MicrosandboxModule> {
  try {
    return await primary();
  } catch (primaryError) {
    if (!(primaryError instanceof Error) || !isMissingPackage(primaryError, "@microsandbox/remote"))
      throw primaryError;

    try {
      return await fallback();
    } catch (fallbackError) {
      if (fallbackError instanceof Error && isMissingPackage(fallbackError, "microsandbox"))
        throw primaryError;
      throw fallbackError;
    }
  }
}

/**
 * microsandbox Cloud (https://microsandbox.dev) microVM sandboxes. The control plane is plain REST; commands
 * and files go through the optional peer `@microsandbox/remote` (falling back to legacy `microsandbox` when
 * installed), which `create` loads before allocating anything.
 */
export function microsandbox(options: MicrosandboxOptions = {}): MicrosandboxProvider {
  return createMicrosandboxProvider(options, options.peer ?? loadMicrosandboxPeer);
}
