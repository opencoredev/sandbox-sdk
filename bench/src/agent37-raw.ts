/**
 * Agent 37's Sandbox API with plain fetch, for `scripts/sdk-overhead.ts`: the floor the adapter is
 * measured against, and the raw creates it times. The adapter is direct HTTP with no peer SDK, so the
 * floor is the same API without it.
 */
import { z } from "zod";
import type { SandboxError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { agent37Config, credentialedEndpoint } from "./connections.js";
import {
  agent37IdLabel,
  agent37Instance,
  agent37InstanceList,
  agent37ErrorCode,
  agent37Refusal,
  agent37RunRefusal,
  agent37UnreadableReason,
} from "./existence.js";
import { rawOwnerLabel, rawReadyMs, rawRequestMs } from "./maritime-raw.js";
import { namedByFailedCreate } from "./ownership.js";

/** The exec host, as the adapter resolves it: AGENT37_EXEC_URL, else Agent 37's own. */
function execRoot() {
  return process.env.AGENT37_EXEC_URL ?? "https://sandbox.agent37.app";
}

/**
 * Agent 37's control plane (Bearer key) or exec plane (`X-Agent37-Key`) with the run's key. A redirect
 * is refused, never followed with the key or a body. A non-2xx answer throws with its status.
 */
export async function agent37Call(
  path: string,
  init: { method?: string; json?: object; plane?: "control" | "exec"; timeoutMs?: number } = {},
) {
  // The same key and host the adapter resolves from the environment.
  const { apiKey, baseUrl } = agent37Config();
  const exec = init.plane === "exec";
  // Refused before the key joins any header: a plain-HTTP override would send it unencrypted.
  const root = credentialedEndpoint(exec ? execRoot() : baseUrl);

  const headers = new Headers(
    exec ? { "X-Agent37-Key": apiKey } : { Authorization: `Bearer ${apiKey}` },
  );

  if (init.json !== undefined) headers.set("Content-Type", "application/json");

  const response = await fetch(`${root}/v1${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
    redirect: "error",
    // Covers the body too: reading it after the deadline rejects.
    signal: AbortSignal.timeout(init.timeoutMs ?? rawRequestMs),
  });

  if (!response.ok) {
    // A 404's code tells Agent 37's own `not_found` from a route-level or foreign answer.
    const code = response.status === 404 ? await agent37ErrorCode(response) : undefined;

    if (response.status !== 404) await response.body?.cancel();
    throw Object.assign(
      new Error(`Agent 37 ${path.split("/")[1]} failed: HTTP ${response.status}`),
      { status: response.status, code },
    );
  }

  return response;
}

/** One command to its end through the exec host's `POST /instances/{id}/exec`; a non-zero exit throws. */
export async function agent37Run(id: string, command: string) {
  const response = await agent37Call(`/instances/${encodeURIComponent(id)}/exec`, {
    method: "POST",
    plane: "exec",
    json: { command, user: "root" },
  });

  const result = z.object({ exit_code: z.number() }).parse(await response.json());

  if (result.exit_code !== 0) throw new Error(`exit ${result.exit_code}`);
}

const ownerOf = (instance: z.infer<typeof agent37Instance>) => instance.metadata?.[rawOwnerLabel];

/** A sandbox a raw create made, as `sdk-overhead.ts` times and cleans it up. */
export interface RawAgent37Box {
  id: string;
  exec(): Promise<void>;
  destroy(): Promise<void>;
  exists(): Promise<boolean>;
}

/**
 * A raw create with the adapter's defaults (a default instance at the default size) on `template`, with
 * a fresh owner marker in its metadata. An answer is admitted for use and cleanup only when it carries
 * that marker, and is timed until it runs, as the adapter waits before its first command. A create that
 * fails without a 4xx refusal may still have made one, so the instance carrying the marker is looked
 * for before the failure is reported: admitted for cleanup only when it is the one instance carrying
 * the marker and has no SDK stamp, else every match is named in the error and none is touched.
 */
export async function createRawAgent37(input: {
  template: string;
  labels: Readonly<Record<string, string>>;
  admit: (box: RawAgent37Box) => void;
}): Promise<RawAgent37Box> {
  const owner = crypto.randomUUID();
  let created: z.infer<typeof agent37Instance>;

  try {
    created = agent37Instance.parse(
      await (
        await agent37Call("/instances", {
          method: "POST",
          json: {
            template: input.template,
            type: "default",
            name: "sdk-overhead",
            metadata: { ...input.labels, [rawOwnerLabel]: owner },
          },
        })
      ).json(),
    );
  } catch (error) {
    if (z.object({ status: z.number().min(400).max(499) }).safeParse(error).success) throw error;
    const unadopted = await recoverByOwner(owner, input.admit).catch(() => "");

    if (unadopted === "") throw error;
    throw new Error(`${error instanceof Error ? error.message : String(error)}; ${unadopted}`, {
      cause: error,
    });
  }

  const id = created.id;

  if (ownerOf(created) !== owner || agent37Refusal(created, true) !== undefined) {
    const unadopted = await recoverByOwner(owner, input.admit).catch(() => "");

    throw new Error(
      `Agent 37 create answered with instance ${id}, which this create did not make; it was left alone${unadopted && `; ${unadopted}`}`,
    );
  }

  const box = rawBox(id, () => agent37Run(id, "true"));

  // Admitted before the wait, so cleanup knows the ID even when the instance never runs.
  input.admit(box);

  if (created.status !== "running") await untilRunning(id, owner);

  return box;
}

/**
 * Looks for the instance a create whose answer was lost made, by its `owner` marker. A native copy
 * inherits the marker, so it is admitted for cleanup (its `exec` always fails) only when it is the
 * one instance carrying it and has no SDK stamp. Otherwise none is admitted or deleted, and the
 * answer names every match, for the error to report; empty when nothing was left.
 */
async function recoverByOwner(owner: string, admit: (box: RawAgent37Box) => void) {
  const found = agent37InstanceList
    .parse(await (await agent37Call("/instances")).json())
    .data.filter((instance) => ownerOf(instance) === owner);

  const [only] = found;

  if (only !== undefined && found.length === 1 && only.metadata?.[agent37IdLabel] === undefined) {
    admit(
      rawBox(only.id, async () => {
        throw new Error("Agent 37 create answer was lost");
      }),
    );

    return "";
  }

  if (found.length === 0) return "";

  return `${found.length} instance(s) carry this create's owner marker (${found.map((i) => i.id).join(", ")}), so none was adopted or deleted`;
}

/** Statuses on the way to `running`, which the wait polls through, as the adapter's does. */
const coming: ReadonlySet<string> = new Set([
  "provisioning",
  "starting",
  "restarting",
  "updating",
  "waking",
]);

/**
 * Reads the instance until it runs; throws when it reaches any other status, when a read lacks this
 * create's `owner` marker, or when {@link rawReadyMs} passes.
 */
async function untilRunning(id: string, owner: string) {
  const until = Date.now() + rawReadyMs;

  for (;;) {
    const left = until - Date.now();

    if (left <= 0) throw new Error(`Agent 37 instance ${id} did not start in time`);

    const instance = agent37Instance.parse(
      await (
        await agent37Call(`/instances/${encodeURIComponent(id)}`, {
          timeoutMs: Math.min(rawRequestMs, left),
        })
      ).json(),
    );

    if (
      instance.id !== id ||
      ownerOf(instance) !== owner ||
      agent37Refusal(instance, true) !== undefined
    )
      throw new Error(`Agent 37 read of ${id} answered with an instance this create did not make`);

    if (instance.status === "running") return;

    if (!coming.has(instance.status))
      throw new Error(`Agent 37 instance ${id} is ${instance.status}, not running`);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(250, Math.max(0, until - Date.now()))),
    );
  }
}

/** Agent 37's answer for an instance that is gone. */
const agent37Gone = z.object({ status: z.literal(404), code: z.literal("not_found") });

/**
 * For `scripts/sdk-overhead.ts`: the instance a failed create named ({@link namedByFailedCreate}),
 * with the delete that reads it first and refuses one that lacks the run's `labels`, the
 * adapter's allocation marker, or its own stamp ({@link agent37RunRefusal}). Undefined for any
 * other provider, or when the error names none.
 */
export function namedCreateCleanup(
  provider: Pick<Provider, "name" | "destroy">,
  failed: SandboxError | null,
  labels: Readonly<Record<string, string>>,
) {
  const id = namedByFailedCreate(provider.name, failed);

  if (id === undefined) return undefined;

  return {
    id,
    destroy: async () => {
      const read = await agent37ReadForDelete(id, true, labels);

      if (read.refused !== undefined) throw new Error(read.refused);

      // Already gone: no DELETE goes out.
      if (!read.gone) await provider.destroy(id);
    },
  };
}

/**
 * For `scripts/sdk-overhead.ts`: deletes every sandbox `list` shows, except an Agent 37 instance
 * {@link agent37ReadRefusal} keeps or cannot read, then gives the listing 12 more reads, `pollMs`
 * apart, to drain. Returns how many sandboxes remain, each counted once: every kept one, and every
 * other one still listed.
 */
export async function sweepListed(input: {
  readonly provider: Pick<Provider, "name" | "destroy">;
  readonly list: () => Promise<readonly { readonly id: string }[]>;
  readonly labels: Readonly<Record<string, string>>;
  readonly pollMs: number;
}) {
  const kept = new Set<string>();

  for (const info of await input.list()) {
    const refused =
      input.provider.name === "agent37"
        ? await agent37ReadRefusal(info.id, false, input.labels).catch(
            () => agent37UnreadableReason,
          )
        : undefined;

    if (refused !== undefined) {
      console.error(`[agent37] sweep kept ${info.id}: ${refused}`);
      kept.add(info.id);
      continue;
    }

    await input.provider.destroy(info.id).catch(() => {});
  }

  // Deletion is asynchronous on some providers. A kept instance still lists, and is counted once.
  for (let attempt = 0; ; attempt++) {
    const left = (await input.list()).filter((info) => !kept.has(info.id)).length;

    if (left === 0 || attempt === 12) return left + kept.size;
    await new Promise((done) => setTimeout(done, input.pollMs));
  }
}

/**
 * {@link agent37RunRefusal} for an instance a sweep found by the run's `labels`, or one the run
 * recorded (`answered`), read with the run's key just before its delete; undefined once it is
 * gone. A failed read throws.
 */
export async function agent37ReadRefusal(
  id: string,
  answered: boolean,
  labels: Readonly<Record<string, string>>,
) {
  return (await agent37ReadForDelete(id, answered, labels)).refused;
}

/**
 * The read behind {@link agent37ReadRefusal}: `gone` only on Agent 37's own `404 not_found`, as the
 * native existence check reads it, else the instance's refusal. Any other failed read throws.
 */
async function agent37ReadForDelete(
  id: string,
  answered: boolean,
  labels: Readonly<Record<string, string>>,
): Promise<{ readonly gone: boolean; readonly refused?: string }> {
  try {
    const instance = agent37Instance.parse(
      await (await agent37Call(`/instances/${encodeURIComponent(id)}`)).json(),
    );

    if (instance.id !== id) throw new Error("Agent 37 instance read answered another ID");

    return { gone: false, refused: agent37RunRefusal(instance, answered, labels) };
  } catch (error) {
    if (agent37Gone.safeParse(error).success) return { gone: true };
    throw error;
  }
}

function rawBox(id: string, exec: () => Promise<void>): RawAgent37Box {
  return {
    id,
    exec,
    destroy: async () => {
      try {
        await (
          await agent37Call(`/instances/${encodeURIComponent(id)}`, { method: "DELETE" })
        ).body?.cancel();
      } catch (error) {
        // A second delete answers 404.
        if (!agent37Gone.safeParse(error).success) throw error;
      }
    },
    exists: async () => {
      try {
        const instance = agent37Instance.parse(
          await (await agent37Call(`/instances/${encodeURIComponent(id)}`)).json(),
        );

        // `deleting` still holds the instance, as the native existence check reads it.
        return instance.status !== "deleted";
      } catch (error) {
        if (agent37Gone.safeParse(error).success) return false;
        throw error;
      }
    },
  };
}
