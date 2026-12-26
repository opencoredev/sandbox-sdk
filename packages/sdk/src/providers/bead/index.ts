import type { ClientOptions, Sandbox, SandboxInfo as BeadInfo } from "@beadrun/sdk";
import {
  SandboxError,
  describeNative,
  redacting,
  type ErrorCode,
  type Labels,
  type Provider,
  type SandboxInfo,
} from "../../provider.js";
import { files } from "../../shared/guest.js";
import { parseMetadata } from "../../shared/metadata.js";
import { isObject, isString, isStringRecord } from "../../shared/narrow.js";
import { execute } from "./exec.js";

export interface BeadOptions extends Pick<ClientOptions, "apiKey" | "apiUrl" | "requestTimeout"> {
  template?: string;
  autoPause?: boolean;
  autoResume?: boolean;
}

const sourceKey = "opencore.source";
const source = "sandbox-sdk";
const keyTag = "opencore.key";
const metadataKey = "opencore.sdk";

interface FailureOptions {
  retryable?: boolean;
  cause?: unknown;
}

function failure(
  message: string,
  code: ErrorCode,
  sandboxId?: string,
  options: FailureOptions = {},
) {
  return new SandboxError(message, { code, provider: "bead", sandboxId, ...options });
}

function info(raw: BeadInfo): SandboxInfo {
  const metadata = isStringRecord(raw.metadata) ? raw.metadata[metadataKey] : undefined;

  const stored = isString(metadata)
    ? parseMetadata(metadata, () => {
        throw failure("Invalid sandbox metadata", "provider", raw.sandboxID);
      })
    : undefined;

  return {
    id: raw.sandboxID,
    key: stored?.key ?? undefined,
    labels: stored?.labels ?? {},
    state: raw.state === "paused" ? "paused" : raw.state === "running" ? "running" : "stopped",
    createdAt: Date.parse(String(raw.startedAt)),
  };
}

export function bead(
  options: BeadOptions = {},
): Provider<Sandbox, "pause" | "snapshot" | "snapshot-delete"> {
  const apiKey = (options.apiKey ?? process.env.BEAD_API_KEY)?.trim();

  if (!apiKey) throw failure("Set BEAD_API_KEY or pass apiKey to use bead.", "auth");
  const boxes = new Map<string, Sandbox>();
  let loaded: Promise<typeof import("@beadrun/sdk")> | undefined;

  const sdk = () =>
    (loaded ??= import("@beadrun/sdk").catch(() => {
      throw failure("Install @beadrun/sdk to use bead.", "unsupported");
    }));

  const transport = sdk().then(({ Transport }) => {
    const apiOrigin = new URL(options.apiUrl ?? process.env.BEAD_API_URL ?? "https://api.bead.run")
      .origin;

    const fetcher: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());

      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );

      if (url.origin !== apiOrigin) headers.delete("X-API-Key");

      return fetch(input, { ...init, headers, redirect: "error" });
    };

    return new Transport({
      apiKey,
      apiUrl: options.apiUrl,
      requestTimeout: options.requestTimeout,
      fetch: fetcher,
    });
  });
  // Construction is synchronous. Report loading failures on the first provider operation.

  void transport.catch(() => {});

  async function safe<T>(
    id: string | undefined,
    action: () => Promise<T>,
    options: { mutation?: boolean; requestStarted?: () => boolean } = {},
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      const { BeadError, TimeoutError } = await sdk();
      const status = error instanceof BeadError && error.status > 0 ? error.status : undefined;
      const timedOut = error instanceof TimeoutError || status === 408 || status === 504;
      // Transport retries a single idempotent POST with one key, but a caller retry starts a new
      // JSON call and therefore gets a new key. Never invite that outer retry after a mutation
      // could have reached the API; 4xx validation/auth responses are confirmed refusals.

      const unknown =
        options.mutation === true &&
        options.requestStarted?.() !== false &&
        (timedOut || status === undefined || status >= 500);

      const code: ErrorCode = unknown
        ? "outcome_unknown"
        : status === 401 || status === 403
          ? "auth"
          : status === 404
            ? "not_found"
            : status === 402 || status === 429
              ? "quota"
              : status === 400 || status === 422
                ? "invalid_argument"
                : timedOut
                  ? "timeout"
                  : !status || status >= 500
                    ? "unavailable"
                    : "provider";

      const native = describeNative(error, {
        code,
        known: status !== undefined,
        status: status === undefined ? undefined : `HTTP ${status}`,
        redact: redacting([apiKey]),
      });

      const detail = native.detail ? `: ${native.detail}` : "";

      throw failure(`bead request failed${status ? ` (HTTP ${status})` : ""}${detail}.`, code, id, {
        retryable: !unknown && (code === "unavailable" || code === "quota" || code === "timeout"),
        cause: native.cause,
      });
    }
  }

  const path = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;

  async function remember(raw: BeadInfo) {
    const old = boxes.get(raw.sandboxID);

    if (old) {
      Object.assign(old.info, raw);

      return old;
    }

    const { Sandbox } = await sdk();
    const box = new Sandbox(raw, await transport);
    boxes.set(box.id, box);

    return box;
  }

  async function get(id: string) {
    return boxes.get(id) ?? remember(await (await transport).json<BeadInfo>("GET", path(id)));
  }

  async function list(filter: Record<string, string>, signal?: AbortSignal) {
    const query = new URLSearchParams({
      metadata: new URLSearchParams(filter).toString(),
      state: "running,paused",
    });

    const items: SandboxInfo[] = [];

    for (let page = 0; page < 1000; page++) {
      const response = await (
        await transport
      ).request("GET", `/v2/sandboxes?${query}`, undefined, undefined, true, undefined, signal);

      const pageItems: unknown = await response.json();

      if (!Array.isArray(pageItems))
        throw failure("bead returned an invalid sandbox list.", "provider");

      for (const raw of pageItems) {
        if (!isObject(raw) || !("sandboxID" in raw) || !isString(raw.sandboxID))
          throw failure("bead returned an invalid sandbox record.", "provider");
        items.push(info({ ...raw, sandboxID: raw.sandboxID }));
      }

      const next = response.headers.get("x-next-token");

      if (!next) return items;
      query.set("nextToken", next);
    }

    throw failure("bead returned too many pages of sandboxes.", "provider");
  }

  async function guest(id: string) {
    const box = await get(id);

    return {
      name: "bead",
      async raw(command: string) {
        const result = await box.run(command);

        if (result.exitCode !== 0) throw failure("Sandbox file operation failed.", "provider", id);

        return result.stdout;
      },
      async upload(file: string, bytes: Uint8Array) {
        try {
          await box.files.upload(file, bytes);
        } catch (error) {
          const { BeadError } = await sdk();

          if (!(error instanceof BeadError) || error.status !== 404) throw error;
          throw failure("File path does not exist.", "file_not_found", id);
        }
      },
      async read(file: string, range?: { offset: number; length: number }) {
        try {
          if (!range) return await box.files.download(file);

          if (range.length === 0) return new Uint8Array();
          const route = box.guest();

          const response = await box.transport.request(
            "GET",
            `${route.url}/files?path=${encodeURIComponent(file)}`,
            undefined,
            route.headers,
          );

          const reader = response.body?.getReader();

          if (!reader) return new Uint8Array();
          const result = new Uint8Array(range.length);
          let offset = range.offset;
          let written = 0;

          try {
            while (written < result.length) {
              const { done, value } = await reader.read();

              if (done) break;
              const chunk = value.subarray(offset, offset + result.length - written);
              result.set(chunk, written);
              written += chunk.length;
              offset = Math.max(0, offset - value.length);
            }
          } finally {
            await reader.cancel();
            reader.releaseLock();
          }

          return result.subarray(0, written);
        } catch (error) {
          const { BeadError } = await sdk();

          if (!(error instanceof BeadError) || error.status !== 404) throw error;
          throw failure("File path does not exist.", "file_not_found", id);
        }
      },
    };
  }

  return {
    name: "bead",
    keyMode: "best-effort",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete"]),
    create: (input) => {
      let requestStarted = false;

      return safe(
        undefined,
        async () => {
          if (input.signal?.aborted) throw failure("Sandbox creation was cancelled.", "aborted");

          if (
            input.size ||
            (input.network !== undefined && input.network !== "all") ||
            input.idleTimeoutMs !== undefined
          )
            throw failure(
              "This provider cannot apply the requested sandbox options.",
              "unsupported",
            );
          const client = await transport;

          const metadata = {
            [keyTag]: input.key,
            [sourceKey]: source,
            [metadataKey]: JSON.stringify({ key: input.key, labels: input.labels }),
          };

          requestStarted = true;

          const raw = await client.json<BeadInfo>(
            "POST",
            "/v2/sandboxes",
            {
              templateID: input.from ?? options.template ?? "base",
              timeout: Math.max(1, Math.ceil((input.timeoutMs ?? 300_000) / 1000)),
              autoPause: options.autoPause,
              autoResume: options.autoResume,
              envVars: input.env,
              metadata,
            },
            true,
          );

          const box = await remember(raw);

          try {
            const result = await box.run(
              'if [ ! -w /workspace ]; then sudo -n install -d -o "$(id -u)" -g "$(id -g)" /workspace; fi; test -w /workspace',
              { cwd: "/" },
            );

            if (result.exitCode !== 0)
              throw failure("Could not prepare /workspace.", "provider", box.id);

            if (input.signal?.aborted)
              throw failure("Sandbox creation was cancelled.", "aborted", box.id);
            // The create response can omit list metadata.

            return {
              ...info(raw),
              state: "running",
              key: input.key,
              labels: input.labels,
              createdAt: Date.now(),
            };
          } catch (error) {
            await box.kill();
            boxes.delete(box.id);
            throw error;
          }
        },
        { mutation: true, requestStarted: () => requestStarted },
      );
    },
    find: (key, opts) =>
      safe(undefined, async () => {
        const entries = await list({ [sourceKey]: source, [keyTag]: key }, opts?.signal);

        return entries.find((item) => item.key === key);
      }),
    connect: (id) =>
      safe(id, async () => {
        const raw = await (await transport).json<BeadInfo>("GET", path(id));
        await remember(raw);

        return info(raw);
      }),
    list: (labels: Labels) =>
      safe(undefined, async () => {
        const entries = await list({ [sourceKey]: source });

        return entries.filter((item) =>
          Object.entries(labels).every(
            ([key, value]) => Object.hasOwn(item.labels, key) && item.labels[key] === value,
          ),
        );
      }),
    destroy: (id) =>
      safe(id, async () => {
        const box = await get(id);
        await box.kill();
        boxes.delete(id);
      }),
    exec: (id, input) => safe(id, async () => execute(await get(id), input)),
    files: files(guest, safe),
    previewUrl: (id, port) =>
      safe(id, async () =>
        (await transport).json<{ url: string }>("GET", `${path(id)}/preview/${port}`),
      ),
    native(id) {
      const box = boxes.get(id);

      if (!box)
        throw failure(
          "Connect to the sandbox before accessing its native client.",
          "not_found",
          id,
        );

      return box;
    },
    pause: (id) => safe(id, async () => (await get(id)).pause()),
    resume: (id) => safe(id, async () => (await get(id)).resume()),
    snapshot: (id, opts) =>
      safe(
        id,
        async () => {
          if (opts?.expiresInMs)
            throw failure("bead snapshots do not support a custom expiry.", "unsupported", id);
          const snapshot = await (await get(id)).snapshot();

          return { id: snapshot.id };
        },
        { mutation: true },
      ),
    async deleteSnapshot(id) {
      try {
        await safe(undefined, async () =>
          (await transport).json("DELETE", `/templates/${encodeURIComponent(id)}`, undefined, true),
        );

        return true;
      } catch (error) {
        if (error instanceof SandboxError && error.code === "not_found") return false;
        throw error;
      }
    },
  };
}
