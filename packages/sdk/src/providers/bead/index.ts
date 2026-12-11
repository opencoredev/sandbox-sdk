import { isString } from "../../shared/narrow.js";
import { SandboxError, type CreateInput, type Provider } from "../../provider.js";
import {
  e2bCompatible,
  type E2BConfig,
  type E2BNative,
  type E2BOptions,
  type E2BProvider,
} from "../e2b/index.js";

export type BeadOptions = Pick<E2BOptions, "apiKey" | "domain" | "template" | "requestTimeoutMs">;

export type BeadCapability = "pause" | "size" | "snapshot" | "snapshot-delete";

export type BeadProvider = Provider<E2BNative, BeadCapability> &
  Pick<E2BProvider, "api"> &
  Required<Pick<Provider, "snapshot" | "deleteSnapshot">>;

/** bead's public sizes; a create picks one by vCPU count (`cpuCount`). Without a size, a machine is small. */
const sizes = {
  xs: { cpuCount: 1, memoryMb: 2048, diskGb: 20 },
  small: { cpuCount: 2, memoryMb: 4096, diskGb: 40 },
  medium: { cpuCount: 4, memoryMb: 8192, diskGb: 40 },
  large: { cpuCount: 8, memoryMb: 16384, diskGb: 80 },
  xlarge: { cpuCount: 16, memoryMb: 32768, diskGb: 160 },
};

function fail(
  message: string,
  code: "auth" | "unsupported" | "provider" | "outcome_unknown",
  sandboxId?: string,
  cause?: unknown,
): never {
  throw new SandboxError(message, { code, provider: "bead", sandboxId, cause });
}

function allocate(size: CreateInput["size"]) {
  if (size === undefined) return undefined;

  if (isString(size)) return { cpuCount: sizes[size].cpuCount };

  const match = Object.values(sizes).find(
    (s) =>
      s.cpuCount === size.cpu &&
      s.memoryMb === size.memoryMb &&
      (size.diskGb ?? s.diskGb) === s.diskGb,
  );

  if (!match)
    fail(
      "bead sizes are 1/2048, 2/4096, 4/8192, 8/16384 and 16/32768 (vCPU / memory MB, disk 20-160 GB by size). Use small, medium or large, or one of those shapes.",
      "unsupported",
    );

  return { cpuCount: match.cpuCount };
}

/**
 * The key, domain and API URL `bead(options)` sends its control-plane requests with. Throws `auth`
 * when the key is missing. It holds the credentials: never log, print or store it.
 */
export function resolveConfig(options: Pick<BeadOptions, "apiKey" | "domain"> = {}): E2BConfig {
  const apiKey = options.apiKey ?? process.env.BEAD_API_KEY;

  if (!apiKey?.trim()) fail("bead API key is missing. Set BEAD_API_KEY or pass apiKey.", "auth");

  const domain = options.domain ?? "bead.run";

  return { apiKey, domain, apiUrl: `https://api.${domain}` };
}

interface BeadSnapshot {
  snapshotId?: unknown;
  status?: string;
  localUsable?: boolean;
}

/**
 * bead (https://bead.run) Firecracker microVMs through its E2B-compatible API. Commands and files use the
 * E2B adapter; machine sizes, preview URLs and snapshots use bead's own API.
 */
export function bead(options: BeadOptions = {}): BeadProvider {
  const config = resolveConfig(options);

  const upstream = e2bCompatible(
    { ...options, apiKey: config.apiKey, domain: config.domain, apiUrl: config.apiUrl },
    allocate,
    // No E2B_* variable is read: every connection setting is bead's own. The e2b package from native.sdk() and
    // api.sdk() gets them with debug off, and is refused while E2B_SANDBOX_URL is set.
    { provider: "bead", label: "bead", keyVariable: "BEAD_API_KEY", env: {} },
  );

  const {
    buildTemplate: _build,
    deleteTemplate: _deleteTemplate,
    terminal: _terminal,
    ...shared
  } = upstream;

  return {
    ...shared,
    name: "bead",
    capabilities: new Set<BeadCapability>(["pause", "size", "snapshot", "snapshot-delete"]),
    create(input) {
      if (input.network !== undefined && input.network !== "all")
        fail(
          "bead machines have outbound internet access; network policies are unavailable.",
          "unsupported",
        );

      return upstream.create(input);
    },
    // A bead port has no unauthenticated URL. The preview URL carries the port's capability, so it needs
    // no traffic-token header.
    async previewUrl(id, port) {
      const preview = await upstream.api.request<{ url?: unknown }>(
        "GET",
        `/sandboxes/${encodeURIComponent(id)}/preview/${port}`,
      );

      if (!isString(preview?.url) || !preview.url)
        fail("bead returned no preview URL.", "provider", id);

      return { url: preview.url };
    },
    // bead's snapshots live at /snapshots, not E2B's /sandboxes/{id}/snapshots and /templates/{id}.
    async snapshot(id, settings) {
      if (settings?.expiresInMs)
        fail(
          "bead keeps snapshots until you delete them. Omit expiresInMs, or pass 0.",
          "unsupported",
          id,
        );

      // waitUntil localUsable: bead answers once the snapshot can be restored on its host, or at its request
      // deadline (about 13 s) with the snapshot as it then stands; only then is it polled.
      let snapshot = await upstream.api.request<BeadSnapshot>("POST", "/snapshots", {
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: { sourceSandboxId: id, waitUntil: "localUsable" },
      });

      if (!isString(snapshot?.snapshotId) || !snapshot.snapshotId)
        fail("bead accepted a snapshot without an ID.", "provider", id);

      const snapshotId = snapshot.snapshotId;
      const deadline = Date.now() + 600_000;

      try {
        while (snapshot.localUsable !== true && snapshot.status !== "ready") {
          if (!["capturing", "publishing"].includes(snapshot.status ?? ""))
            fail(`bead snapshot ${snapshotId} is ${snapshot.status}.`, "provider", id);

          if (Date.now() > deadline)
            fail(`bead snapshot ${snapshotId} was not usable within 600 seconds.`, "provider", id);
          await new Promise((resolve) => setTimeout(resolve, 500));
          snapshot = await upstream.api.request<BeadSnapshot>(
            "GET",
            `/snapshots/${encodeURIComponent(snapshotId)}`,
          );
        }
      } catch (error) {
        // A retry captures again under a new Idempotency-Key, so a capture this call can't confirm is
        // deleted first; if that fails too, the error is not retryable and names the snapshot.
        try {
          await deleteSnapshot(snapshotId);
        } catch (cleanup) {
          fail(
            `bead snapshot ${snapshotId} could not be confirmed or deleted. Delete it before retrying.`,
            "outcome_unknown",
            id,
            cleanup,
          );
        }

        throw error;
      }

      return { id: snapshotId };
    },
    deleteSnapshot,
  };

  async function deleteSnapshot(snapshotId: string) {
    try {
      await upstream.api.request("DELETE", `/snapshots/${encodeURIComponent(snapshotId)}`, {
        headers: { "Idempotency-Key": crypto.randomUUID() },
      });

      return true;
    } catch (cause) {
      if (cause instanceof SandboxError && cause.code === "not_found") return false;
      throw cause;
    }
  }
}
