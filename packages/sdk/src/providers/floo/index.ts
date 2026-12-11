import { createHash } from "node:crypto";
import type {
  FlooClient,
  Image as FlooImage,
  Sandbox as FlooSandbox,
  SandboxCreateParams as FlooCreateParams,
} from "floo-sandbox";
import { loadPeer } from "../../peer.js";
import {
  createModalProvider,
  type ModalAdapter,
  type ModalOptions,
} from "../modal/provider.js";
import type { ModalClientSlice, NativeImage, NativeSandbox } from "../modal/transport.js";

export type {
  ModalCapability as FlooCapability,
  ModalDestroyEvent as FlooDestroyEvent,
  ModalPendingSandbox as FlooPendingSandbox,
  ModalPreparedApp as FlooPreparedApp,
  ModalResources as FlooResources,
  PrepareAppOptions,
} from "../modal/provider.js";

/**
 * Floo options. `environment`, `region` and `runtime` are Modal's and are not
 * taken: Floo sandboxes run in US East in Firecracker micro-VMs.
 */
export type FlooOptions = Pick<
  ModalOptions,
  "app" | "createApp" | "destroyWaitMs" | "image" | "onDestroy" | "resources" | "timeoutMs"
> & {
  /** Defaults to `FLOO_KEY`, then `FLOO_API_KEY`, which `floo-sandbox` reads itself. */
  apiKey?: string;
  /** Organization the key acts in. Defaults to `FLOO_ORG_ID`. */
  orgId?: string;
  /** Floo API base URL. Default: `https://api.getfloo.com`. */
  apiUrl?: string;
};

/** `box.native`: the `floo-sandbox` `Sandbox`, with a no-op `detach` the adapter adds. */
export type FlooNativeSandbox = FlooSandbox & Pick<NativeSandbox, "detach">;

export type FlooProvider = ModalAdapter<FlooNativeSandbox>;

// Floo's three sizes (docs/guides/sandboxes): small 1 vCPU/512 MiB, medium
// 2/2048, large 4/4096. A request past large is refused, so the adapter
// rejects it as unsupported before any request.
const identity = {
  name: "floo",
  label: "Floo",
  // No snapshot-delete (Floo images cannot be deleted) and no templates
  // (floo-sandbox images build lazily at create, with no image ID to return).
  capabilities: ["snapshot", "network-policy", "size"] as const,
  secretEnv: ["FLOO_KEY", "FLOO_API_KEY"],
  presets: {
    small: { cpu: 1, memoryMb: 512 },
    medium: { cpu: 2, memoryMb: 2048 },
    large: { cpu: 4, memoryMb: 4096 },
  },
  maxCpu: 4,
  maxMemoryMb: 4096,
  // A Floo machine stops by itself once commands stop; there is no idle
  // timeout to set, so idleTimeoutMs is rejected instead of dropped.
  idleTimeout: false,
};

/** The sandbox name a key maps to, as the shared adapter computes it. */
const keyName = (key: string) =>
  `sdk-${createHash("sha256").update(key).digest("hex").slice(0, 56)}`;

function notFound(what: string): Error {
  const error = new Error(`${what} not found`);
  error.name = "NotFoundError";

  return error;
}

/** Add the `detach` the shared adapter calls; Floo keeps no local transport per sandbox. */
function wrapSandbox(box: FlooSandbox): FlooNativeSandbox {
  return Object.assign(box, { detach: () => {} });
}

/**
 * Add the `build` the shared adapter's image type carries. Templates are not
 * a Floo capability, so nothing calls it; Floo builds an image when a sandbox
 * first uses it.
 */
function wrapImage(image: FlooImage): NativeImage {
  const commands = image.dockerfileCommands.bind(image);

  return Object.assign(image, {
    dockerfileCommands: (lines: string[]) => wrapImage(commands(lines)),
    build: async (): Promise<NativeImage> => {
      throw new Error("Floo images build when a sandbox first uses them");
    },
  });
}

/**
 * Translate a `FlooClient` to the Modal-shaped slice the shared adapter
 * drives. `floo-sandbox` takes Modal's names, so most calls pass through;
 * the differences are handled here:
 *
 * - create takes no `tags`, `workdir`, `idleTimeoutMs`, `regions` or
 *   `runtime`, and refuses unknown options by name. Tags are set with
 *   `setTags` after create, `/workspace` is made with a file call (which
 *   needs no machine), and an idle timeout is rejected by the adapter
 *   before this runs. Empty outbound allow lists become `blockNetwork`.
 * - there is no `sandboxes.fromName`: a keyed sandbox is found by listing
 *   the App and matching the `sandbox-sdk-key` tag's hash to the name.
 * - there is no `images.delete`: snapshot deletion is not a capability.
 */
function slice(client: FlooClient): ModalClientSlice<FlooNativeSandbox> {
  return {
    apps: {
      fromName: (name, params) =>
        client.apps.fromName(name, { createIfMissing: params?.createIfMissing }),
    },
    images: {
      fromRegistry: (tag) => wrapImage(client.images.fromRegistry(tag)),
      fromId: async (imageId) => wrapImage(await client.images.fromId(imageId)),
      delete: async () => {
        throw new Error("Floo snapshot images cannot be deleted");
      },
    },
    sandboxes: {
      create: async (app, image, params) => {
        // Pick the fields Floo takes; `tags`, `workdir`, `idleTimeoutMs`,
        // `regions` and `runtime` are handled by the adapter or rejected.
        const { tags, outboundCidrAllowlist, outboundDomainAllowlist } = params ?? {};
        const blocked =
          outboundCidrAllowlist?.length === 0 && outboundDomainAllowlist?.length === 0;
        const create: FlooCreateParams = {
          cpu: params?.cpu,
          cpuLimit: params?.cpuLimit,
          memoryMiB: params?.memoryMiB,
          memoryLimitMiB: params?.memoryLimitMiB,
          timeoutMs: params?.timeoutMs,
          env: params?.env,
          name: params?.name,
          encryptedPorts: params?.encryptedPorts,
          ...(blocked
            ? { blockNetwork: true }
            : { outboundCidrAllowlist, outboundDomainAllowlist }),
        };
        // Floo refuses options it does not take by name; send no undefined ones.
        for (const key of Object.keys(create) as (keyof FlooCreateParams)[])
          if (create[key] === undefined) delete create[key];
        // The App and Image are the objects this slice handed out.
        const box = await client.sandboxes.create(
          app as Parameters<FlooClient["sandboxes"]["create"]>[0],
          image as unknown as FlooImage,
          create,
        );

        try {
          if (tags && Object.keys(tags).length) await box.setTags(tags);
          await box.filesystem.makeDirectory("/workspace", { createParents: true });
        } catch (error) {
          await box.terminate().catch(() => {});
          throw error;
        }

        return wrapSandbox(box);
      },
      fromId: async (sandboxId) => wrapSandbox(await client.sandboxes.fromId(sandboxId)),
      fromName: async (appName, name) => {
        const app = await client.apps.fromName(appName, { createIfMissing: false });

        for await (const box of client.sandboxes.list({ appId: app.appId })) {
          const key = (await box.getTags())["sandbox-sdk-key"];

          if (key !== undefined && keyName(key) === name) return wrapSandbox(box);
        }

        throw notFound(`Sandbox ${name} in App ${appName}`);
      },
      list: async function* (params) {
        for await (const box of client.sandboxes.list({
          appId: params?.appId,
          tags: params?.tags,
        }))
          yield wrapSandbox(box);
      },
    },
    close: () => client.close(),
  };
}

/** Build the Floo provider over a client loader; `floo()` loads the peer. */
export function createFlooProvider(
  load: () => Promise<FlooClient>,
  options: FlooOptions = {},
): FlooProvider {
  const { apiKey: _apiKey, orgId: _orgId, apiUrl: _apiUrl, ...settings } = options;

  return createModalProvider(async () => slice(await load()), settings, identity);
}

/**
 * Floo sandboxes through the official `floo-sandbox` SDK, an optional peer
 * loaded on first use. A sandbox is a workspace of files plus a Firecracker
 * micro-VM that attaches only while a command runs, so file calls need no
 * machine. Set `FLOO_KEY` (or `FLOO_API_KEY`), or pass `apiKey`.
 */
export function floo(options: FlooOptions = {}): FlooProvider {
  return createFlooProvider(async () => {
    const { FlooClient } = await loadPeer("floo-sandbox", "floo", () => import("floo-sandbox"));
    const apiKey = options.apiKey ?? process.env.FLOO_KEY ?? process.env.FLOO_API_KEY;

    return new FlooClient({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(options.orgId === undefined ? {} : { orgId: options.orgId }),
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
    });
  }, options);
}
