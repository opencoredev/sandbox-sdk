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

/**
 * Runtime specifier for the pre-0.8.6 `microsandbox` package, hidden from static bundler resolution so
 * apps bundling with only `@microsandbox/remote` installed never fail with `Could not resolve "microsandbox"`.
 */
function legacyPeerSpecifier(): string {
  return ["micro", "sandbox"].join("");
}

async function importLegacyMicrosandbox(): Promise<MicrosandboxModule> {
  // SAFETY: pre-0.8.6 `microsandbox` exports the same `RemoteContext` surface as `@microsandbox/remote`.
  return (await import(legacyPeerSpecifier())) as MicrosandboxModule;
}

/**
 * Loads `@microsandbox/remote`, falling back to the legacy `microsandbox` package when only the
 * older peer is installed so minor SDK upgrades remain non-breaking. When neither package is
 * installed, rethrows the `@microsandbox/remote` error so callers see the recommended install.
 */
export async function loadMicrosandboxPeer(
  primary: () => Promise<MicrosandboxModule> = () => import("@microsandbox/remote"),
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
