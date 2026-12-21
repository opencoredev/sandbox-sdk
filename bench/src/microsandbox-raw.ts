/**
 * A microsandbox sandbox made without the SDK adapter, for scripts/sdk-overhead.ts: the control plane
 * with plain `fetch` (the same `POST /v1/sandboxes?start=true&wait_for=running` the adapter sends), and
 * commands through the official `@microsandbox/remote` peer's own `RemoteContext`. A sandbox is admitted for use
 * and cleanup only once an answer carries this create's own owner marker in `spec.labels`.
 */
import { z } from "zod";
import type { MicrosandboxConfig } from "./connections.js";
import { microsandboxFetch, readMicrosandboxJson, sameMicrosandboxTier } from "./microsandbox.js";

/**
 * `text` without the configured key or anything shaped like a microsandbox credential (an organization
 * key, `msb_...`, or a personal access token, `msb_pat_...`), so it can be shown or saved.
 */
export function redactMicrosandbox(text: string, apiKey: string) {
  // Every match is found in the original text, so one never hides part of another.
  const spans = [...text.matchAll(/msb_(?:pat_)?[A-Za-z0-9_-]+/g)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );

  for (
    let at = apiKey === "" ? -1 : text.indexOf(apiKey);
    at >= 0;
    at = text.indexOf(apiKey, at + 1)
  )
    spans.push([at, at + apiKey.length]);

  spans.sort((a, b) => a[0] - b[0]);
  let shown = "";
  let from = 0;

  for (const [start, end] of spans) {
    if (end <= from) continue;

    if (start >= from) shown += `${text.slice(from, start)}[redacted]`;
    from = end;
  }

  return shown + text.slice(from);
}

/** The label the raw create stores its owner marker in. */
export const rawOwnerLabel = "sdk-overhead-owner";

const sandboxRecord = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  compute: z.object({ type: z.string() }).nullish(),
  spec: z.object({ labels: z.record(z.string(), z.string()).default({}) }).nullish(),
});

/** What the raw path needs from `@microsandbox/remote`: a `RemoteContext` whose sandboxes run commands. */
export interface RawPeer {
  RemoteContext: new (options: {
    url: string;
    apiKey: string;
    computeType: "standard" | "shared";
  }) => {
    readonly sandboxes: {
      get(name: string): Promise<{ exec(command: string): Promise<{ readonly code: number }> }>;
    };
  };
}

export interface RawMicrosandboxBox {
  id: string;
  exec(): Promise<void>;
  destroy(): Promise<void>;
  exists(): Promise<boolean>;
}

/** One sandbox read by name; undefined on a 404. */
async function byName(connection: MicrosandboxConfig, name: string) {
  const response = await microsandboxFetch(
    connection,
    `/sandboxes/by-name/${encodeURIComponent(name)}`,
  );

  if (response.status === 404) {
    await response.body?.cancel();

    return undefined;
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`microsandbox read failed: HTTP ${response.status}`);
  }

  return await readMicrosandboxJson(response, sandboxRecord);
}

export async function createRawMicrosandbox(input: {
  connection: MicrosandboxConfig;
  computeType: "performance" | "standard" | "shared";
  labels: Readonly<Record<string, string>>;
  peer: RawPeer;
  admit: (box: RawMicrosandboxBox) => void;
}): Promise<RawMicrosandboxBox> {
  const { connection } = input;
  const owner = crypto.randomUUID();
  const name = `sdk-overhead-${crypto.randomUUID()}`;

  const peerComputeType: "standard" | "shared" =
    input.computeType === "performance" ? "standard" : input.computeType;

  const box = (id: string): RawMicrosandboxBox => ({
    id,
    exec: async () => {
      let code: number;

      try {
        const context = new input.peer.RemoteContext({
          url: connection.baseUrl,
          apiKey: connection.apiKey,
          computeType: peerComputeType,
        });

        code = (await (await context.sandboxes.get(name)).exec("true")).code;
      } catch (error) {
        // The peer's own error may echo its request, key included; only its redacted text leaves.
        throw new Error(
          redactMicrosandbox(
            error instanceof Error ? error.message : String(error),
            connection.apiKey,
          ),
        );
      }

      if (code !== 0) throw new Error(`exit ${code}`);
    },
    destroy: async () => {
      const response = await microsandboxFetch(connection, `/sandboxes/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });

      await response.body?.cancel();

      if (!response.ok && response.status !== 404)
        throw new Error(`microsandbox delete failed: HTTP ${response.status}`);
    },
    exists: async () => {
      const response = await microsandboxFetch(connection, `/sandboxes/${encodeURIComponent(id)}`);
      await response.body?.cancel();

      if (response.status === 404) return false;

      if (!response.ok) throw new Error(`microsandbox read failed: HTTP ${response.status}`);

      return true;
    },
  });

  const query = new URLSearchParams({ start: "true", wait_for: "running", wait_timeout: "60" });
  let created: z.infer<typeof sandboxRecord> | undefined;

  try {
    const response = await microsandboxFetch(connection, `/sandboxes?${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        spec: {
          source: "oci",
          reference: "node:22-bookworm",
          name,
          labels: { ...input.labels, [rawOwnerLabel]: owner },
          lifecycle: { ephemeral: false, max_duration_secs: 3600 },
        },
        compute: { type: input.computeType },
      }),
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      await response.body?.cancel();

      if (response.status < 500)
        throw new Error(`microsandbox create refused: HTTP ${response.status}`);
    } else created = await readMicrosandboxJson(response, sandboxRecord);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("microsandbox create refused"))
      throw error;
  }

  // A lost or unreadable answer may still have made it: read the name until an owned record appears.
  const deadline = Date.now() + 180_000;
  let admitted: RawMicrosandboxBox | undefined;

  for (;;) {
    const record = created ?? (await byName(connection, name).catch(() => undefined));
    created = undefined;

    if (record?.spec && record.spec.labels[rawOwnerLabel] === owner) {
      if (admitted === undefined) {
        admitted = box(record.id);
        input.admit(admitted);
      }

      // This create's sandbox on the other tier would time the wrong machine: it is deleted, never used.
      if (!sameMicrosandboxTier(record.compute?.type, input.computeType)) {
        const mismatch = `microsandbox sandbox runs on ${record.compute?.type ?? "an unknown"} compute, not ${input.computeType}`;

        try {
          await admitted.destroy();
        } catch (error) {
          throw new Error(
            `${mismatch}; its delete failed: ${error instanceof Error ? error.message : "unknown error"}`,
            { cause: error },
          );
        }

        throw new Error(`${mismatch}; it was deleted`);
      }

      if (record.status === "running") return admitted;

      if (!["created", "starting"].includes(record.status))
        throw new Error(
          `microsandbox sandbox did not start (${redactMicrosandbox(record.status, connection.apiKey)})`,
        );
    }

    if (Date.now() > deadline) throw new Error("microsandbox sandbox did not start in time");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
