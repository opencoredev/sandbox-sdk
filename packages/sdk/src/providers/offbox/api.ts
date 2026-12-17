/** Offbox's public HTTP API (api/openapi.yaml in the Offbox repository): workspaces, sleep and
 * start, commands, files, and share links for previews. Everything is one `fetch` with an API
 * token. */
import { SandboxError } from "../../errors.js";
import { userAgent } from "../../version.js";

export type OffboxConfig = {
  apiUrl: string;
  token: string | undefined;
  image: string;
  pool: string | undefined;
  project: string;
  readyTimeoutMs: number;
};

/** The fields of a workspace the adapter reads. */
export type Workspace = {
  id: string;
  name: string;
  project: string;
  status: string;
  desired_state?: string;
  guest_connected?: boolean;
  created_at: string;
};

export type Resources = { cpus: number; memory_mb: number; disk_gb?: number };

export type CreateBody = {
  name: string;
  project: string;
  pool?: string;
  /** A ready snapshot (id or name) the machine's disk starts from. */
  snapshot?: string;
  spec: {
    /** Unset with a snapshot: the machine takes the snapshot's image. */
    image?: string;
    agent: { kind: "claude" };
    size?: "small" | "standard" | "large" | "xlarge";
    resources?: Resources;
    env?: Record<string, string>;
    /** After this long idle the machine sleeps; unset, Offbox's default is 15 minutes. */
    idle_timeout_seconds?: number;
  };
};

export type Snapshot = {
  id: string;
  name: string;
  state: "pending" | "ready" | "failed" | "deleting";
  message?: string;
};

const provider = "offbox";

/** An API failure as a SandboxError. Offbox answers 429 when a create would pass the account's cap on
 * machines on at once (and when a client is rate limited), and 402 when its credit is spent: both
 * are `quota`. A 409 is a workspace in the wrong state, not a limit. The cause carries the status
 * alone, so a caller can tell a refusal from a failure without reading Offbox's words. */
export function offboxError(status: number, detail: string, id?: string): SandboxError {
  const code =
    status === 401 || status === 403
      ? "auth"
      : status === 404
        ? "not_found"
        : status === 429 || status === 402
          ? "quota"
          : status === 400
            ? "invalid_argument"
            : status >= 500
              ? "unavailable"
              : "provider";

  return new SandboxError(`Offbox API ${status}: ${detail}`, {
    code,
    provider,
    sandboxId: id,
    retryable: status >= 500 || status === 429,
    cause: `HTTP ${status}`,
  });
}

/** A lifecycle request that got no answer. A create may have made the workspace all the same, so
 * its outcome is unknown; every other call reads or is safe to send again. */
function unreached(method: string, path: string, cause: unknown, id?: string): SandboxError {
  const create = method === "POST" && path === "/v1/workspaces";

  return new SandboxError(
    create
      ? "Offbox did not answer the create. The workspace may or may not exist; list before creating again."
      : "Offbox could not be reached.",
    {
      code: create ? "outcome_unknown" : "unavailable",
      provider,
      sandboxId: id,
      retryable: !create,
      cause,
    },
  );
}

/** What `POST /exec` takes. `cwd` is not sent: Offbox reads it relative to the checkout, and the
 * SDK's is absolute, so the adapter changes directory in the command. */
export type ExecBody = {
  command: string;
  env?: Record<string, string>;
  stdin?: string;
  timeout_ms: number;
};

/** One line of a streamed exec answer. */
export type ExecEvent =
  | { type: "stdout" | "stderr"; data: string }
  | { type: "ping" }
  | { type: "exit"; exit_code: number; timed_out: boolean; note?: string }
  | { type: "error"; status?: number; detail?: string; title?: string };

async function problem(response: Response, id?: string): Promise<SandboxError> {
  const text = await response.text();
  let detail = text.slice(0, 300);

  try {
    // SAFETY: an RFC 9457 problem document; both fields are read as optional and only shown.
    const parsed = JSON.parse(text) as { detail?: string; title?: string };
    detail = parsed.detail ?? parsed.title ?? detail;
  } catch {
    // not JSON: keep the text
  }

  return offboxError(response.status, detail, id);
}

/** The most of one file a read takes into memory. */
export const maxReadBytes = 512 << 20;

/** A response's body, refused once it passes {@link maxReadBytes} rather than held in memory. */
async function bounded(response: Response, id: string, path: string): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;
    total += value.byteLength;

    if (total > maxReadBytes) {
      await reader.cancel();
      throw new SandboxError(
        `File too large to read in one call: ${path} is over ${maxReadBytes >> 20} MiB. Read it in parts with a command.`,
        { code: "invalid_argument", provider, sandboxId: id },
      );
    }

    parts.push(value);
  }

  const out = new Uint8Array(total);
  let at = 0;

  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }

  return out;
}

/** Run a file transfer under its own deadline, reported as a `timeout`, not an abort. */
async function timed<T>(
  id: string,
  what: string,
  call: (signal: AbortSignal) => Promise<T>,
  ms = 300_000,
): Promise<T> {
  const signal = AbortSignal.timeout(ms);

  try {
    return await call(signal);
  } catch (cause) {
    if (signal.aborted && !(cause instanceof SandboxError))
      throw new SandboxError(`Offbox ${what} took longer than ${Math.round(ms / 1000)} s`, {
        code: "timeout",
        provider,
        sandboxId: id,
        retryable: true,
        cause,
      });
    throw cause;
  }
}

/** A token goes in the clear only to this machine itself. */
function insecure(apiUrl: string): boolean {
  const url = new URL(apiUrl);

  return url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function createApi(config: OffboxConfig) {
  function headers(extra: Record<string, string> = {}) {
    if (insecure(config.apiUrl))
      throw new SandboxError(
        `Offbox API URL ${new URL(config.apiUrl).origin} is not HTTPS; the API token would be sent in the clear. Use https://, or http:// only to localhost.`,
        { code: "invalid_argument", provider },
      );

    if (!config.token)
      throw new SandboxError(
        "Offbox credentials are missing. Set OFFBOX_TOKEN to an API token (from `offbox login`, or made on the dashboard's Settings page).",
        { code: "auth", provider },
      );

    return { Authorization: `Bearer ${config.token}`, "User-Agent": userAgent, ...extra };
  }

  const workspace = (id: string, rest: string) =>
    new URL(`/v1/workspaces/${encodeURIComponent(id)}${rest}`, config.apiUrl);

  const file = (id: string, path: string, mode?: number) =>
    workspace(
      id,
      `/files?path=${encodeURIComponent(path)}${mode === undefined ? "" : `&mode=${mode.toString(8).padStart(3, "0")}`}`,
    );

  async function request<T>(
    method: string,
    path: string,
    body?: CreateBody | { ttl_seconds: number } | { name: string },
    id?: string,
    timeoutMs = 30_000,
  ): Promise<T | undefined> {
    const response = await fetch(new URL(path, config.apiUrl), {
      method,
      headers: headers(body === undefined ? {} : { "Content-Type": "application/json" }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((cause: unknown) => {
      throw unreached(method, path, cause, id);
    });

    if (response.status === 204) return undefined;

    if (!response.ok) throw await problem(response, id);

    // A body cut short after a success status is an answer lost, not a refusal: a create may
    // have made the workspace all the same.
    try {
      const text = await response.text();

      // SAFETY: T is the response schema api/openapi.yaml declares for this path.
      return text ? (JSON.parse(text) as T) : undefined;
    } catch (cause) {
      throw unreached(method, path, cause, id);
    }
  }

  return {
    async create(body: CreateBody): Promise<Workspace> {
      const ws = await request<Workspace>("POST", "/v1/workspaces", body);

      if (!ws?.id)
        throw unreached("POST", "/v1/workspaces", new Error("the answer named no workspace"));

      return ws;
    },
    get: async (id: string) =>
      (await request<Workspace>("GET", `/v1/workspaces/${encodeURIComponent(id)}`, undefined, id))!,
    list: async () =>
      (
        await request<{ workspaces: Workspace[] }>(
          "GET",
          `/v1/workspaces?project=${encodeURIComponent(config.project)}`,
        )
      )?.workspaces ?? [],
    destroy: (id: string) =>
      request<unknown>("DELETE", `/v1/workspaces/${encodeURIComponent(id)}`, undefined, id),
    sleep: (id: string) =>
      request<unknown>("POST", `/v1/workspaces/${encodeURIComponent(id)}/sleep`, undefined, id),
    start: (id: string) =>
      request<unknown>("POST", `/v1/workspaces/${encodeURIComponent(id)}/start`, undefined, id),
    /** Start a command; the answer is a stream of {@link ExecEvent} lines. Closing it (the signal)
     * ends the command on the machine. Never retried: a failed request may have run. */
    async exec(id: string, body: ExecBody, signal: AbortSignal): Promise<Response> {
      const response = await fetch(workspace(id, "/exec"), {
        method: "POST",
        headers: headers({ "Content-Type": "application/json", Accept: "application/x-ndjson" }),
        body: JSON.stringify(body),
        signal,
      });

      if (!response.ok) {
        const error = await problem(response, id);

        // A gateway's 5xx may come after the command started: running it again could do it twice.
        if (response.status >= 500)
          throw new SandboxError(`Command outcome unknown: ${error.message}`, {
            code: "outcome_unknown",
            provider,
            sandboxId: id,
            cause: error,
          });
        throw error;
      }

      return response;
    },
    /** The file's bytes. Offbox writes a file beside its target and renames it over it, and a read
     * changes nothing, so both are safe to send again. */
    async readFile(id: string, path: string): Promise<Uint8Array> {
      return await timed(id, `read ${path}`, async (signal) => {
        const response = await fetch(file(id, path), { headers: headers(), signal });

        if (!response.ok) throw await problem(response, id);

        return await bounded(response, id, path);
      });
    },
    async writeFile(id: string, path: string, data: Uint8Array, mode?: number): Promise<void> {
      // Five minutes, and a minute more for every 64 MiB beyond the first.
      const ms = 300_000 + Math.floor(data.byteLength / (64 << 20)) * 60_000;

      await timed(
        id,
        `write ${path}`,
        async (signal) => {
          const response = await fetch(file(id, path, mode), {
            method: "PUT",
            headers: headers({ "Content-Type": "application/octet-stream" }),
            body: new Blob([new Uint8Array(data)]),
            signal,
          });

          if (!response.ok) throw await problem(response, id);
        },
        ms,
      );
    },
    /** The server answers once the disk is copied, or 202 with it still pending, within a minute,
     * so this request waits longer than the others. The name is the caller's, so a snapshot whose
     * answer was lost can be found again. */
    takeSnapshot: async (id: string, name: string) =>
      (await request<Snapshot>(
        "POST",
        `/v1/workspaces/${encodeURIComponent(id)}/snapshots`,
        { name },
        id,
        90_000,
      ))!,
    snapshot: async (snapshotId: string) =>
      (await request<Snapshot>("GET", `/v1/snapshots/${encodeURIComponent(snapshotId)}`))!,
    deleteSnapshot: (snapshotId: string) =>
      request<unknown>("DELETE", `/v1/snapshots/${encodeURIComponent(snapshotId)}`),
    share: async (id: string, port: number) =>
      (await request<{ url: string; expires_at: string }>(
        "POST",
        `/v1/workspaces/${encodeURIComponent(id)}/ports/${port}/shares`,
        { ttl_seconds: 86_400 },
        id,
      ))!,
  };
}

export type OffboxApi = ReturnType<typeof createApi>;

/** A share link's secret is traded for a cookie by a redirect. fetch keeps no cookies, so the
 * adapter makes that trade itself and hands the cookie back as a header for every request. */
export async function redeemShare(
  link: string,
): Promise<{ url: string; headers: Record<string, string> }> {
  const response = await fetch(link, {
    redirect: "manual",
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(30_000),
  });

  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .find((c) => c.startsWith("ht_share="));

  const location = response.headers.get("location");

  if (response.status !== 302 || !cookie || !location)
    throw new SandboxError(`Offbox share link was not accepted (HTTP ${response.status})`, {
      code: "provider",
      provider,
    });
  const url = new URL(location, link);

  return { url: url.origin, headers: { Cookie: cookie } };
}
