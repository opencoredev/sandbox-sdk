import { z } from "zod";
import { createRequire } from "node:module";
import type { SandboxClient as BasetenClient } from "@basetenlabs/sandbox";
import type { BoatApi, Configuration } from "@boatdev/sdk";
import type { Boxd } from "@boxd-sh/sdk";
import type { Daytona, Sandbox as DaytonaSandbox } from "@daytonaio/sdk";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { LocalNative } from "@opencoredev/sandbox-sdk/local";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import type { Snapshot } from "@superserve/sdk";
import type { TenkiSandbox } from "@tenkicloud/sandbox";
import type { Box } from "@upstash/box";
import type { Sandbox, SnapshotListOpts, SnapshotPaginator } from "e2b";
import type { Freestyle } from "freestyle";
import type { Sandbox as VercelSandbox, Snapshot as VercelSnapshot } from "@vercel/sandbox";
import { archilControlUrl, archilSandboxBody } from "./archil.js";
import {
  buddyWorkspaceApi,
  connectionOf,
  credentialedEndpoint,
  endpoint,
  modalClientParams,
  type ModalClientParams,
} from "./connections.js";
import { microsandboxFetch, readMicrosandboxJson, sameMicrosandboxTier } from "./microsandbox.js";
import { deadline } from "./timing.js";

const statusFields = z.object({
  status: z.number().int().min(100).max(599).optional().catch(undefined),
  statusCode: z.number().int().min(100).max(599).optional().catch(undefined),
  grpcCode: z.number().int().optional().catch(undefined),
  code: z
    .union([z.number(), z.string().regex(/^[\w-]{1,64}$/)])
    .optional()
    .catch(undefined),
  response: z.object({ status: z.number().optional() }).optional().catch(undefined),
});

export const lookupSchema = z.object({
  result: z.enum(["not-found", "terminal", "present", "unavailable"]),
  checkedAt: z.string(),
  method: z.string(),
  httpStatus: z.number().optional(),
  nativeCode: z.string().optional(),
  nativeState: z.string().optional(),
});

export type LookupEvidence = z.infer<typeof lookupSchema>;

// Styne answers an ended sandbox with 410 until it forgets it; Maritime keeps one readable for
// 7 days with `state: "ended"`. Microsandbox has no such state: a `failed` or `stopped` sandbox is
// still allocated (and its disk billed) until it is deleted and reads 404, so both stay present.
const terminal = new Set(["deleted", "destroyed", "terminated", "killed", "ended"]);

function redact(value: string) {
  for (const [key, secret] of Object.entries(process.env))
    if (/KEY|TOKEN|SECRET|PASSWORD/.test(key) && secret && secret.length > 5)
      value = value.replaceAll(secret, "[REDACTED]");

  return value;
}

/** Only called on errors from an exact native lookup, never SDK metadata/connect errors. */
export function lookupError(cause: unknown, name: string, method: string): LookupEvidence {
  const outer = statusFields.safeParse(cause);
  const inner = statusFields.safeParse(cause instanceof Error ? cause.cause : undefined);
  const fields = [outer, inner].flatMap((v) => (v.success ? [v.data] : []));

  const statuses = fields.flatMap((v) =>
    [v.status, v.statusCode, v.response?.status].filter((v) => v !== undefined),
  );

  const codes = fields.flatMap((v) =>
    [v.code, ...(name === "boxd" ? [v.grpcCode] : [])].flatMap((code) =>
      code === undefined ? [] : [String(code)],
    ),
  );

  const boxdMissing =
    name === "boxd" &&
    cause instanceof boxdNotFound &&
    outer.success &&
    outer.data.grpcCode === 5 &&
    codes.every((code) => code === "5");

  const consistentGrpc =
    name !== "boxd" || !fields.some((v) => v.grpcCode !== undefined) || boxdMissing;

  const absent =
    consistentGrpc &&
    (statuses.length
      ? statuses.every((v) => v === 404)
      : boxdMissing || (name === "tenki" && codes.length > 0 && codes.every((v) => v === "5")));

  const evidence: LookupEvidence = {
    result: absent ? "not-found" : "unavailable",
    method,
    checkedAt: new Date().toISOString(),
  };

  if (statuses[0] !== undefined) evidence.httpStatus = statuses[0];

  if (codes[0] !== undefined) evidence.nativeCode = redact(codes[0]);

  return evidence;
}

/**
 * The parts of each native SDK the bench calls, typed by the SDK itself: the installed module, or
 * a test fake.
 */
export interface NativeModules {
  e2b: {
    Sandbox: Pick<typeof Sandbox, "getInfo" | "deleteSnapshot"> & {
      listSnapshots(opts?: SnapshotListOpts): Pick<SnapshotPaginator, "hasNext" | "nextItems">;
    };
    SandboxNotFoundError: abstract new (...args: never[]) => Error;
  };
  "@daytonaio/sdk": {
    Daytona: new (...args: ConstructorParameters<typeof Daytona>) => {
      readonly snapshot: Pick<Daytona["snapshot"], "get" | "list" | "delete">;
      get(...args: Parameters<Daytona["get"]>): Promise<Pick<DaytonaSandbox, "createSnapshot">>;
    };
  };
  "@upstash/box": { Box: Pick<typeof Box, "get" | "deleteSnapshots"> };
  "@boatdev/sdk": {
    Configuration: new (...args: ConstructorParameters<typeof Configuration>) => Configuration;
    BoatApi: new (...args: ConstructorParameters<typeof BoatApi>) => Pick<BoatApi, "get">;
  };
  "@boxd-sh/sdk": {
    Boxd: new (...args: ConstructorParameters<typeof Boxd>) => {
      readonly machines: Pick<Boxd["machines"], "get">;
      readonly snapshots: Pick<Boxd["snapshots"], "get" | "delete">;
    };
  };
  freestyle: {
    Freestyle: new (...args: ConstructorParameters<typeof Freestyle>) => {
      readonly vms: Pick<Freestyle["vms"], "get"> & {
        readonly snapshots: Pick<Freestyle["vms"]["snapshots"], "get" | "delete">;
      };
    };
  };
  "@tenkicloud/sandbox": {
    TenkiSandbox: new (
      ...args: ConstructorParameters<typeof TenkiSandbox>
    ) => Pick<TenkiSandbox, "get" | "getSnapshot" | "deleteSnapshot">;
  };
  "@superserve/sdk": { Snapshot: Pick<typeof Snapshot, "get" | "list" | "deleteById"> };
  "@basetenlabs/sandbox": {
    SandboxClient: new (
      ...args: ConstructorParameters<typeof BasetenClient>
    ) => Pick<BasetenClient, "getInfo">;
  };
  /** Modal's client: params it is not given resolve from the environment, then ~/.modal.toml. */
  modal: {
    ModalClient: new (params?: ModalClientParams & { grpcMiddleware?: GrpcMiddleware[] }) => {
      readonly images: {
        fromId(imageId: string): Promise<{ readonly imageId: string }>;
        delete(imageId: string): Promise<void>;
      };
      readonly sandboxes: {
        /** Makes no request; `poll` is the exact read. */
        fromId(sandboxId: string): Promise<ModalNativeSandbox>;
        /** Running sandboxes: of one App with `appId`, else of the whole Environment. */
        list(params?: {
          appId?: string;
          environment?: string;
          tags?: Record<string, string>;
        }): AsyncIterable<{ readonly sandboxId: string }>;
      };
      readonly environments: {
        readonly objects: {
          /** Every Environment in the workspace. */
          list(): AsyncIterable<{
            readonly name: string;
            /** Live (not stopped or disabled) Apps. Listing creates none. */
            readonly apps: {
              list(): AsyncIterable<{ readonly appId: string; readonly name?: string }>;
            };
          }>;
        };
      };
      /**
       * Modal's control-plane client. `workspaceBillingReport` is the call behind the documented
       * `modal billing report` (https://modal.com/docs/reference/cli/billing); Modal's JS SDK marks
       * the client `@ignore`. It streams one item per App and interval.
       */
      readonly cpClient: {
        workspaceBillingReport(request: {
          startTimestamp: Date;
          endTimestamp: Date;
          resolution: string;
          tagNames: string[];
          environmentIds: string[];
          appIds: string[];
        }): AsyncIterable<object>;
      };
      close(): void;
    };
    NotFoundError: abstract new (...args: never[]) => Error;
  };
  /**
   * The gRPC client library Modal's SDK uses, resolved from Modal's own install so `instanceof`
   * matches the errors it throws. Modal answers a lookup of an unknown sandbox with NOT_FOUND.
   */
  "nice-grpc": {
    ClientError: abstract new (...args: never[]) => Error & { readonly code: number };
    Status: { readonly NOT_FOUND: number };
  };
  "@vercel/sandbox": {
    Sandbox: Pick<typeof VercelSandbox, "get">;
    Snapshot: Pick<typeof VercelSnapshot, "get">;
  };
}

/** One Modal sandbox handle, from `fromId`. */
export interface ModalNativeSandbox {
  readonly sandboxId: string;
  /** The exit code once the sandbox has finished, else null. */
  poll(): Promise<number | null>;
  getTags(): Promise<Record<string, string>>;
  terminate(): Promise<void>;
}

/** The options of one gRPC call as nice-grpc 2 middleware sees them; other fields pass through. */
export interface GrpcCallOptions {
  signal?: AbortSignal;
}

/** One gRPC call in a nice-grpc 2 client middleware: its request, and the next layer. */
export interface GrpcMiddlewareCall<Request, Response> {
  readonly request: Request;
  next(
    request: Request,
    options: GrpcCallOptions,
  ): AsyncGenerator<Response, Response | void, undefined>;
}

/** A nice-grpc 2 client middleware, as `ModalClient`'s `grpcMiddleware` takes it. */
export type GrpcMiddleware = <Request, Response>(
  call: GrpcMiddlewareCall<Request, Response>,
  options: GrpcCallOptions,
) => AsyncGenerator<Response, Response | void, undefined>;

/** A middleware that cancels every call of a client once `signal` aborts. */
export function cancelOn(signal: AbortSignal): GrpcMiddleware {
  return async function* cancel<Request, Response>(
    call: GrpcMiddlewareCall<Request, Response>,
    options: GrpcCallOptions,
  ): AsyncGenerator<Response, Response | void, undefined> {
    return yield* call.next(call.request, {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
    });
  };
}

/** The installed SDKs. Each must satisfy its `NativeModules` entry, which `sdk` checks. */
interface InstalledModules {
  e2b: typeof import("e2b");
  "@daytonaio/sdk": typeof import("@daytonaio/sdk");
  "@upstash/box": typeof import("@upstash/box");
  "@boatdev/sdk": typeof import("@boatdev/sdk");
  "@boxd-sh/sdk": typeof import("@boxd-sh/sdk");
  freestyle: typeof import("freestyle");
  "@tenkicloud/sandbox": typeof import("@tenkicloud/sandbox");
  "@superserve/sdk": typeof import("@superserve/sdk");
  "@basetenlabs/sandbox": typeof import("@basetenlabs/sandbox");
  // `modal` is an SDK dependency the bench cannot resolve types for; the slice above is hand-typed
  // from modal 0.11.1 and checked by the live snapshot run.
  modal: NativeModules["modal"];
  // Modal's dependency, resolved next to it; hand-typed from nice-grpc 2.
  "nice-grpc": NativeModules["nice-grpc"];
  "@vercel/sandbox": typeof import("@vercel/sandbox");
}

type NativePackage = keyof NativeModules;

const sdkPackage = new URL("../../packages/sdk/package.json", import.meta.url);

// Resolve from the SDK package so the bench shares the adapters' module instances.
async function sdk<P extends NativePackage>(name: P): Promise<NativeModules[P]> {
  // nice-grpc is Modal's dependency, not the SDK's: resolve it from Modal's install.
  const parent =
    name === "nice-grpc" ? import.meta.resolve("modal", sdkPackage.href) : sdkPackage.href;

  const installed: InstalledModules[P] = await import(import.meta.resolve(name, parent));

  return installed;
}

// Match the installed native class, never an error name/message or an arbitrary gRPC-shaped object.
const { NotFoundError: boxdNotFound }: typeof import("@boxd-sh/sdk") = await import(
  createRequire(sdkPackage).resolve("@boxd-sh/sdk")
);

/** Loads installed native SDKs; tests replace `load`. */
export const nativeModules = { load: sdk };

/**
 * A Daytona client with this adapter instance's endpoint, credentials and region, for lookups and
 * snapshot reads and deletes only. Polling mode: by default the constructor opens an event-stream
 * WebSocket to the API, which a read never needs and which would stay open after it. The URL
 * loses its trailing slashes, as the adapter's own requests do.
 */
export async function daytonaClient(provider: Provider) {
  const { Daytona } = await nativeModules.load("@daytonaio/sdk");
  const config = connectionOf(provider, "daytona");

  return new Daytona({ ...config, apiUrl: endpoint(config.apiUrl), useDeprecatedPolling: true });
}

/**
 * This adapter instance's E2B connection on the API URL its own requests use. The `e2b` package
 * accepts `apiUrl` (its types mark it internal); without it, the package follows E2B_DEBUG to
 * localhost while the adapter, and the sandboxes it created, use the domain.
 */
export function e2bConnection(provider: Provider) {
  const config = connectionOf(provider, "e2b");

  return { ...config, apiUrl: endpoint(config.apiUrl) };
}

/**
 * This adapter instance's Upstash connection for `@upstash/box` calls. The connection's base URL
 * already lost one trailing slash, as the adapter's own requests drop it; `@upstash/box` drops
 * one more, so one goes back on and the call lands where the adapter's requests do.
 */
export function upstashConnection(provider: Provider) {
  const { apiKey, baseUrl } = connectionOf(provider, "upstash");

  return { apiKey, baseUrl: `${baseUrl}/` };
}

/** `local().native(id)`: the adapter's handle on its Docker container. */
type LocalHandle = { readonly client: Pick<LocalNative["client"], "call"> };

/**
 * Whether a native handle is the local adapter's. `Provider` erases the handle's type, so this
 * checks the one member the bench calls.
 */
function isLocalHandle(handle: unknown): handle is LocalHandle {
  return (
    typeof handle === "object" &&
    handle !== null &&
    "client" in handle &&
    typeof handle.client === "object" &&
    handle.client !== null &&
    "call" in handle.client &&
    typeof handle.client.call === "function"
  );
}

/** The Docker client behind a local sandbox. */
export function localDocker(provider: Provider, id: string) {
  const handle = provider.native(id);

  if (!isLocalHandle(handle)) throw new Error("Local native handle unavailable");

  return handle.client;
}

/** The one read the bench makes on Daytona's generated sandbox API; its response is decoded. */
type DaytonaSandboxApi = { getSandbox(id: string): Promise<object> };

/** Whether a value is Daytona's sandbox API. The SDK declares that field private and untyped. */
function isDaytonaSandboxApi(api: unknown): api is DaytonaSandboxApi {
  return (
    typeof api === "object" &&
    api !== null &&
    "getSandbox" in api &&
    typeof api.getSandbox === "function"
  );
}

/**
 * The compute tier a Microsandbox adapter creates and lists on (its `computeType`), read structurally
 * because the bench holds it as a plain `Provider`. Undefined for any other adapter, or one on the
 * account's default tier.
 */
export function adapterComputeTier(provider: Provider): "standard" | "shared" | undefined {
  const tier = "computeType" in provider ? provider.computeType : undefined;

  if (tier === "performance" || tier === "standard") return "standard";

  return tier === "shared" ? "shared" : undefined;
}

/** The fields of a Microsandbox `SandboxResponse` the exact lookup reads, `compute.type` included. */
const microsandboxInfo = z.object({
  id: z.string(),
  status: z.string(),
  compute: z.object({ type: z.string() }).nullish(),
});

/**
 * Every native client below takes its endpoint, credentials and scope from the connection of the
 * adapter instance being read (`connectionOf`), never from the environment alone: a lookup sent to
 * another endpoint, account or team answers 404 for a sandbox that is running. Base URLs lose
 * their trailing slashes, as the adapters' own requests do. Modal's client gets the token, secret
 * and environment the adapter was bound with; only the ones it was not given resolve in the SDK
 * (environment, then ~/.modal.toml), as they do for the adapter and its fingerprint.
 */

/** The fields of Styne's `GET /sandboxes/{id}` the lookup reads. */
const styneSandbox = z.object({ sandboxID: z.string(), state: z.string() });

/**
 * Styne's error body: `{ error_code }`, such as `not_found` (https://docs.styne.ai/errors), and the
 * resource it answers for when it names one: a sandbox's `sandboxID`, a snapshot's `name` or
 * `snapshotID`, or an `id`.
 */
const styneErrorBody = z.object({
  error_code: z.string(),
  sandboxID: z.string().optional(),
  name: z.string().optional(),
  snapshotID: z.string().optional(),
  id: z.string().optional(),
});

/** What a Styne request is about: its sandbox, and for a snapshot call the snapshot's name, its ID. */
export interface StyneTarget {
  sandboxId: string;
  snapshot?: string;
}

/**
 * Styne's own `error_code` in a failed answer about `target`, or undefined when the body does not decode
 * or names any other resource: such an answer decides nothing.
 */
export async function styneErrorCode(
  response: Response,
  target: StyneTarget,
): Promise<string | undefined> {
  const parsed = styneErrorBody.safeParse(await response.json().catch(() => null));

  if (!parsed.success) return undefined;
  const { error_code, sandboxID, name, snapshotID, id } = parsed.data;

  const named: [string | undefined, string | undefined][] = [
    [sandboxID, target.sandboxId],
    [name, target.snapshot],
    [snapshotID, target.snapshot],
    [id, target.snapshot ?? target.sandboxId],
  ];

  return named.every(([value, expected]) => value === undefined || value === expected)
    ? error_code
    : undefined;
}

/** Styne's codes for a sandbox that ended: killed, timed out, its node lost, or its guest agent gone. */
export const styneEnded: ReadonlySet<string> = new Set([
  "sandbox_ended",
  "sandbox_timeout",
  "node_loss",
  "agent_exit",
]);

/**
 * The fields of an Agent 37 instance object (`GET /v1/instances/{id}`, and each entry of
 * `GET /v1/instances`) the bench reads: its ID, status, metadata, name and `created` (epoch seconds).
 */
export const agent37Instance = z.object({
  id: z.string(),
  status: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  resources: z.object({ memory: z.number().nonnegative() }).nullish(),
});

/** Agent 37's instance list: `{ data: [...] }`, the whole workspace in one page. */
export const agent37InstanceList = z.object({ data: z.array(agent37Instance) });

/** Agent 37 statuses of an instance whose delete was accepted: going or gone. */
export const agent37Ending: ReadonlySet<string> = new Set(["deleting", "deleted"]);

/** Agent 37 statuses whose memory its workspace limit never counts: asleep, stopped, failed or gone. */
const agent37Asleep: ReadonlySet<string> = new Set(["sleeping", "stopped", "failed", "deleted"]);

/**
 * The memory, in GB, of every instance awake in the adapter instance's Agent 37 workspace (one
 * `GET /v1/instances`): what its memory limit counts, whoever made them. An awake instance with no
 * readable size makes the total unknown and throws.
 */
export async function agent37AwakeMemoryGiB(provider: Provider, signal?: AbortSignal) {
  const { apiKey, baseUrl } = connectionOf(provider, "agent37");
  const root = credentialedEndpoint(baseUrl);

  const response = await fetch(`${root}/v1/instances`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    redirect: "error",
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error("Agent 37 instance listing failed"), { status: response.status });
  }

  let total = 0;

  for (const instance of agent37InstanceList.parse(await response.json()).data) {
    if (agent37Asleep.has(instance.status)) continue;

    if (!instance.resources) throw new Error("An awake Agent 37 instance has no readable memory");
    total += instance.resources.memory;
  }

  return total;
}

/**
 * The metadata entry the Agent 37 adapter stamps every instance it makes with: that instance's own ID
 * (`idLabel` in its api.ts). A native copy inherits its source's metadata, this stamp included.
 */
export const agent37IdLabel = "sandbox_sdk_id";

/** The metadata entry naming the one adapter `create()` call that made an instance (`allocLabel` in its api.ts). */
const agent37AllocLabel = "sandbox_sdk_alloc";

/**
 * Why the bench must not delete this Agent 37 instance, or undefined when it may. A stamp naming
 * another instance marks a native copy, which carries every label its source has, so it is never
 * deleted. An instance the run only found by its labels, not `answered` by a create the run
 * journaled, must also carry its own ID as its stamp.
 */
export function agent37Refusal(instance: z.infer<typeof agent37Instance>, answered: boolean) {
  const stamp = instance.metadata?.[agent37IdLabel];

  if (stamp !== undefined && stamp !== null && stamp !== instance.id)
    return `A native copy of another instance (its ${agent37IdLabel} is not its own ID); no deletion attempted`;

  if (!answered && stamp !== instance.id)
    return `Found by its labels without its own ID as ${agent37IdLabel}; no deletion attempted`;

  return undefined;
}

/**
 * {@link agent37Refusal}, and then why an instance is not the run's own to delete: its metadata
 * lacks one of `labels` (the run's, as its creates set them), or the adapter's allocation marker
 * that every create of its writes. A create error names the instance involved, not always one the
 * call made, so a named ID proves nothing until this read shows both.
 */
export function agent37RunRefusal(
  instance: z.infer<typeof agent37Instance>,
  answered: boolean,
  labels: Readonly<Record<string, string>>,
) {
  const refused = agent37Refusal(instance, answered);

  if (refused !== undefined) return refused;
  const metadata = instance.metadata ?? {};

  if (Object.entries(labels).some(([key, value]) => metadata[key] !== value))
    return "Does not carry this run's labels; no deletion attempted";

  if (!z.string().min(1).safeParse(metadata[agent37AllocLabel]).success)
    return "Carries no allocation marker of the adapter's create; no deletion attempted";

  return undefined;
}

/** The refusal of an Agent 37 delete whose read before it failed: nothing is deleted unchecked. */
export const agent37UnreadableReason =
  "Agent 37 instance unreadable before its delete; no deletion attempted";

/**
 * One Agent 37 instance read natively by its exact ID through the adapter instance's connection (one
 * GET, which never wakes it); undefined on Agent 37's own `404 not_found`. Any other failed read
 * throws.
 */
async function readAgent37Instance(provider: Provider, id: string, signal?: AbortSignal) {
  const { apiKey, baseUrl } = connectionOf(provider, "agent37");

  const response = await fetch(
    `${credentialedEndpoint(baseUrl)}/v1/instances/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal },
  );

  if (response.status === 404 && (await agent37ErrorCode(response)) === "not_found")
    return undefined;

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error("Agent 37 instance read failed"), { status: response.status });
  }

  const instance = agent37Instance.parse(await response.json());

  if (instance.id !== id) throw new Error("Agent 37 instance read answered another ID");

  return instance;
}

/**
 * {@link agent37RunRefusal} for `id`, read just before its delete (one GET, which never wakes it),
 * against the run's `labels`. Undefined for any other provider and for an instance already gone; a
 * failed read throws, so no delete goes out unchecked.
 */
export async function agent37DeleteRefusal(
  provider: Provider,
  id: string,
  answered: boolean,
  labels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) {
  if (provider.name !== "agent37") return undefined;
  const instance = await readAgent37Instance(provider, id, signal);

  return instance === undefined ? undefined : agent37RunRefusal(instance, answered, labels);
}

/**
 * The labels an Agent 37 instance's ownership is proven by, from a native read of its exact ID. The
 * SDK's listing hides an instance until its stamp lands, after setup, so a create that failed after
 * allocating leaves one only this read shows. Undefined when the instance is gone or going, is a
 * snapshot fork, carries no adapter allocation marker, or is a native copy ({@link agent37Refusal});
 * otherwise its string metadata, for the run's labels to be checked against.
 */
export async function agent37OwnershipLabels(
  provider: Provider,
  id: string,
  signal?: AbortSignal,
): Promise<Record<string, string> | undefined> {
  const instance = await readAgent37Instance(provider, id, signal);
  const metadata = instance?.metadata ?? {};

  if (
    instance === undefined ||
    agent37Ending.has(instance.status) ||
    metadata[agent37SnapshotLabel] !== undefined ||
    !z.string().min(1).safeParse(metadata[agent37AllocLabel]).success ||
    agent37Refusal(instance, true) !== undefined
  )
    return undefined;

  return Object.fromEntries(
    Object.entries(metadata).flatMap(([key, value]) => {
      const label = z.string().safeParse(value);

      return label.success ? [[key, label.data]] : [];
    }),
  );
}

/**
 * The metadata entry the Agent 37 adapter marks its snapshots with (`snapshotLabel` in its api.ts):
 * a stopped fork whose value is the ID of the sandbox it was taken from.
 */
export const agent37SnapshotLabel = "sandbox_sdk_snapshot";

/** Agent 37's error code in a failed answer (`{ error: { code } }`), or undefined when it has none. */
export async function agent37ErrorCode(response: Response): Promise<string | undefined> {
  const body = z
    .object({ error: z.object({ code: z.string() }) })
    .safeParse(await response.json().catch(() => null));

  return body.success ? body.data.error.code : undefined;
}

/** Buddy's error answer: `{ errors: [{ message }] }`. */
export const buddyErrors = z.object({ errors: z.array(z.object({ message: z.string() })).min(1) });

/** Beam's gateway container listing, as the existence check reads it. */
const beamContainers = z.object({
  containers: z.array(z.object({ containerId: z.string(), status: z.string() })),
});

const nativeInfo = z.object({
  id: z.string().optional(),
  Id: z.string().optional(),
  sandboxId: z.string().optional(),
  state: z.string().optional(),
  status: z.string().optional(),
});

const memoryNotFound = z.object({ code: z.literal("not_found") });

/** Offbox's workspace answer and its RFC 9457 problem body (api/openapi.yaml): `code` is the kind. */
const offboxWorkspace = z.object({ id: z.string(), status: z.string() });
const offboxProblem = z.object({ code: z.string() });

/** Maritime's error body: `{ code }`, such as `sandbox_not_found`. */
const maritimeErrorBody = z.object({ code: z.string() });

/** Maritime's sandbox answer: its `state` is the only field that says whether it ended. */
const maritimeSandbox = z.object({ id: z.string(), state: z.string() });

/** The fields the bench reads from Docker's container inspect. */
const dockerContainer = z.object({
  Id: z.string(),
  State: z.object({ Status: z.string().optional() }).optional(),
});

/** Exact, read-only native lookup. No guest setup, connect/activate, resume or delete. */
export async function lookupSandbox(
  provider: Provider,
  id: string,
  timeoutMs: number,
): Promise<LookupEvidence> {
  const name = provider.name;
  const method = `${name}:native-exact-get`;

  try {
    const info = await deadline(timeoutMs, async (signal) => {
      // Memory connect only reads its machine map.
      if (name === "memory") return nativeInfo.parse(await provider.connect(id));

      switch (name) {
        case "tenki": {
          const { TenkiSandbox } = await nativeModules.load("@tenkicloud/sandbox");
          const tenki = new TenkiSandbox(connectionOf(provider, "tenki"));

          return nativeInfo.parse(await tenki.get(id));
        }

        case "upstash": {
          const { Box } = await nativeModules.load("@upstash/box");
          const box = await Box.get(id, upstashConnection(provider));

          if (box.id !== id) throw new Error("Native lookup ID mismatch");

          const { status } = z.object({ status: z.string() }).parse(await box.getStatus());

          return { id, status };
        }

        case "e2b": {
          const { Sandbox, SandboxNotFoundError } = await nativeModules.load("e2b");

          try {
            return nativeInfo.parse(await Sandbox.getInfo(id, e2bConnection(provider)));
          } catch (error) {
            if (error instanceof SandboxNotFoundError)
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });
            throw error;
          }
        }

        case "daytona": {
          const daytona = await daytonaClient(provider);

          // Daytona.get also hydrates the toolbox URL. A missing toolbox is not a missing sandbox.
          const sandboxApi = "sandboxApi" in daytona ? daytona.sandboxApi : undefined;

          if (!isDaytonaSandboxApi(sandboxApi)) throw new Error("Daytona sandbox API unavailable");

          const response = z.object({ data: nativeInfo }).parse(await sandboxApi.getSandbox(id));

          return response.data;
        }

        case "baseten": {
          const { SandboxClient } = await nativeModules.load("@basetenlabs/sandbox");
          const client = new SandboxClient(connectionOf(provider, "baseten"));
          // A deleted sandbox reads TERMINATED until its record expires, then 404.
          const info = await client.getInfo({ name: id, callOptions: { signal } });

          return { id: info.name, status: info.status };
        }

        case "beam": {
          // Beam lists pending and running containers only; a stopped one leaves the list.
          // On this adapter instance's gateway and token, as its own container list.
          const { token, gatewayUrl } = connectionOf(provider, "beam");

          const response = await fetch(`${endpoint(gatewayUrl)}/api/v1/gateway/containers`, {
            headers: { Authorization: `Bearer ${token}` },
            signal,
          });

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          const found = beamContainers
            .parse(await response.json())
            .containers.find((c) => c.containerId === id);

          if (!found) throw Object.assign(new Error("Native sandbox not found"), { status: 404 });

          return { id: found.containerId, status: found.status };
        }

        case "archil": {
          // A plain GET: it never wakes a paused sandbox, unlike a command. A deleted one reads
          // "deleted" until Archil drops it, then 404.
          const { apiKey, region } = connectionOf(provider, "archil");

          const response = await fetch(
            `${archilControlUrl(region)}/api/sandboxes/${encodeURIComponent(id)}`,
            { headers: { Authorization: `Bearer ${apiKey}` }, signal },
          );

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          const found = archilSandboxBody.parse(await response.json());

          return { id: found.id, status: found.status };
        }

        case "boxd": {
          const { Boxd } = await nativeModules.load("@boxd-sh/sdk");
          const boxd = new Boxd(connectionOf(provider, "boxd"));

          return nativeInfo.parse(await boxd.machines.get(id));
        }

        case "freestyle": {
          const { Freestyle } = await nativeModules.load("freestyle");
          const config = connectionOf(provider, "freestyle");
          const freestyle = new Freestyle({ ...config, baseUrl: endpoint(config.baseUrl) });

          return nativeInfo.parse(await freestyle.vms.get(id));
        }

        case "boat": {
          const { BoatApi, Configuration } = await nativeModules.load("@boatdev/sdk");

          const { apiKey, baseUrl } = connectionOf(provider, "boat");

          const config = new Configuration({
            accessToken: apiKey,
            basePath: endpoint(baseUrl),
            fetchApi: (url: string, init?: RequestInit) => fetch(url, { ...init, signal }),
          });

          const response = await new BoatApi(config).get({ sandboxId: id });

          return nativeInfo.parse(response.sandbox);
        }

        case "styne": {
          // GET only: Styne's POST /connect would wake a paused sandbox and move its deadline.
          const { apiKey, baseUrl } = connectionOf(provider, "styne");

          // No redirect is followed: another resource's answer would decide this sandbox.
          const response = await fetch(`${baseUrl}/sandboxes/${encodeURIComponent(id)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal,
            redirect: "error",
          });

          // Only Styne's own codes about this sandbox decide ({@link styneErrorCode}): a 410 with an ended
          // code (answered until Styne forgets it) is an ended sandbox, and `404 not_found` a forgotten
          // one. A route-level, undecodable or foreign 404 or 410 is unavailable.
          if (response.status === 404 || response.status === 410) {
            const code = await styneErrorCode(response, { sandboxId: id });

            if (response.status === 410 && code !== undefined && styneEnded.has(code))
              return { sandboxId: id, state: "killed" };

            if (response.status === 404 && code === "not_found")
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });

            throw new Error("Styne lookup answered a route or unknown error");
          }

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });
          const body = styneSandbox.parse(await response.json());

          return { sandboxId: body.sandboxID, state: body.state };
        }

        case "offbox": {
          // GET only: it never wakes a machine that is asleep. A destroyed workspace reads
          // `destroying`, then `destroyed` until Offbox forgets it, then `404 not_found`; a 404
          // without that code is a route error.
          const { apiUrl, token } = connectionOf(provider, "offbox");

          if (!token)
            throw Object.assign(new Error("Offbox API token is missing"), { code: "auth" });

          const response = await fetch(
            new URL(`/v1/workspaces/${encodeURIComponent(id)}`, apiUrl),
            { headers: { Authorization: `Bearer ${token}` }, signal, redirect: "error" },
          );

          if (response.status === 404) {
            const body = offboxProblem.safeParse(await response.json().catch(() => null));

            if (body.success && body.data.code === "not_found")
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });

            throw new Error("Offbox lookup answered a route or unknown error");
          }

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });
          const workspace = offboxWorkspace.parse(await response.json());

          return { id: workspace.id, state: workspace.status };
        }

        case "agent37": {
          // GET only: it never wakes a sleeping instance. On this adapter instance's key and host; a
          // redirect would answer from somewhere other than the fingerprinted endpoint.
          const { apiKey, baseUrl } = connectionOf(provider, "agent37");

          const root = credentialedEndpoint(baseUrl);

          const response = await fetch(`${root}/v1/instances/${encodeURIComponent(id)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            redirect: "error",
            signal,
          });

          // Only Agent 37's own `404 not_found` is absence; any other 404 stays unavailable.
          if (response.status === 404) {
            const code = await agent37ErrorCode(response);

            throw Object.assign(new Error("Native lookup failed"), {
              status: code === "not_found" ? 404 : 502,
            });
          }

          if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });
          }

          // `deleting` stays present until it reads `deleted` or 404.
          const instance = agent37Instance.parse(await response.json());

          return { id: instance.id, status: instance.status };
        }

        case "maritime": {
          // GET only: it never resumes a paused sandbox. An ended one reads `state: "ended"`.
          const { apiKey, baseUrl } = connectionOf(provider, "maritime");

          // A redirect would answer from somewhere other than the fingerprinted endpoint.
          const response = await fetch(`${baseUrl}/v1/sandboxes/${encodeURIComponent(id)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            redirect: "error",
            signal,
          });

          // Only Maritime's own codes decide: `404 sandbox_not_found` is absence and
          // `410 sandbox_ended` an ended sandbox. A route-level 404 or any other answer is unavailable.
          if (response.status === 404 || response.status === 410) {
            const answer = maritimeErrorBody.safeParse(await response.json().catch(() => null));
            const code = answer.success ? answer.data.code : undefined;

            if (response.status === 404 && code === "sandbox_not_found")
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });

            if (response.status === 410 && code === "sandbox_ended") return { id, state: "ended" };

            throw new Error("Maritime lookup answered a route or unknown error");
          }

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });
          const sandbox = maritimeSandbox.parse(await response.json());

          return { id: sandbox.id, state: sandbox.state };
        }

        case "microsandbox":
        case "microsandbox-shared": {
          // Both tiers' adapters share one name, so the tier comes from the adapter itself.
          const tier = adapterComputeTier(provider);

          if (tier === undefined) throw new Error("Native lookup compute tier unknown");

          // GET only: it never starts, stops or changes the sandbox. A deleted one reads 404.
          const response = await microsandboxFetch(
            connectionOf(provider, "microsandbox"),
            `/sandboxes/${encodeURIComponent(id)}`,
            { signal },
          );

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          const sandbox = await readMicrosandboxJson(response, microsandboxInfo);

          // A sandbox on the other tier is never this adapter's evidence, present or not.
          if (!sameMicrosandboxTier(sandbox.compute?.type, tier))
            throw new Error("Native lookup compute tier mismatch");

          return { id: sandbox.id, status: sandbox.status };
        }

        case "buddy": {
          // GET only: it never starts a stopped sandbox. Absence is a 404 that names the sandbox or
          // resource as missing; any other answer stays unavailable. On this adapter instance's
          // workspace and token; a redirect would answer from somewhere other than that endpoint.
          const config = connectionOf(provider, "buddy");

          const response = await fetch(
            `${buddyWorkspaceApi(config)}/sandboxes/${encodeURIComponent(id)}`,
            {
              headers: { Authorization: `Bearer ${config.token}` },
              redirect: "error",
              signal,
            },
          );

          if (response.status === 404) {
            const body = buddyErrors.safeParse(await response.json().catch(() => null));
            const message = body.success ? body.data.errors[0]?.message : undefined;

            throw Object.assign(new Error("Native lookup failed"), {
              status:
                message === "Resource not found" || message === "Sandbox not found" ? 404 : 502,
            });
          }

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          return nativeInfo.parse(await response.json());
        }

        case "instabox": {
          // GET only: it never wakes, starts or changes the machine.
          const { apiKey, baseUrl } = connectionOf(provider, "instabox");

          // A redirect would carry the key to another origin and answer for another resource.
          const response = await fetch(`${baseUrl}/v1/machines/${encodeURIComponent(id)}`, {
            headers: { "X-API-Key": apiKey },
            redirect: "error",
            signal,
          });

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          return nativeInfo.parse(await response.json());
        }

        case "superserve": {
          // Sandbox.connect POSTs /activate; use the SDK's read-only getInfo endpoint directly, on
          // the key's region's control plane.
          const { apiKey, baseUrl } = connectionOf(provider, "superserve");

          const response = await fetch(`${endpoint(baseUrl)}/sandboxes/${encodeURIComponent(id)}`, {
            headers: { "X-API-Key": apiKey },
            redirect: "error",
            signal,
          });

          if (!response.ok)
            throw Object.assign(new Error("Native lookup failed"), { status: response.status });

          return nativeInfo.parse(await response.json());
        }

        case "modal": {
          const { ModalClient } = await nativeModules.load("modal");
          const { ClientError, Status } = await nativeModules.load("nice-grpc");

          // The deadline cancels the request in flight and closes the client, so a stalled poll
          // keeps no call or client open past it.
          const client = new ModalClient({
            ...modalClientParams(connectionOf(provider, "modal")),
            grpcMiddleware: [cancelOn(signal)],
          });

          const close = () => client.close();

          signal.addEventListener("abort", close, { once: true });

          try {
            // fromId makes no request; poll is one exact read: null while it runs, else its exit.
            const sandbox = await client.sandboxes.fromId(id);
            const exit = await sandbox.poll();

            return { id: sandbox.sandboxId, status: exit === null ? "running" : "terminated" };
          } catch (error) {
            // Only Modal's NOT_FOUND is absence. A malformed ID is INVALID_ARGUMENT, and any
            // transport or auth failure stays unavailable.
            if (error instanceof ClientError && error.code === Status.NOT_FOUND)
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });
            throw error;
          } finally {
            signal.removeEventListener("abort", close);
            client.close();
          }
        }

        case "vercel": {
          // Sandbox.get only reads: it resumes a stopped sandbox only when asked to.
          const { Sandbox } = await nativeModules.load("@vercel/sandbox");

          const box = await Sandbox.get({
            ...connectionOf(provider, "vercel"),
            name: id,
            resume: false,
            signal,
          });

          return nativeInfo.parse({ id: box.name, status: box.status });
        }

        case "local": {
          const docker = localDocker(provider, id);

          let inspected;

          try {
            inspected = await docker.call("GET", `/containers/${encodeURIComponent(id)}/json`);
          } catch (error) {
            // The local client maps exactly an HTTP 404 from this exact inspect to `not_found`.
            if (error instanceof SandboxError && error.code === "not_found")
              throw Object.assign(new Error("Native sandbox not found"), { status: 404 });
            throw error;
          }

          const container = dockerContainer.parse(inspected);

          // Docker nests the state ("running", "paused", "exited"). None is terminal: an exited
          // container still exists until removed, so cleanup treats it as present.
          return { Id: container.Id, state: container.State?.Status };
        }

        default:
          throw new Error("Native lookup unavailable");
      }
    });

    if ((info.id ?? info.Id ?? info.sandboxId) !== id) throw new Error("Native lookup ID mismatch");

    const state = z
      .string()
      .regex(/^[\w-]{1,64}$/)
      .safeParse(info.state ?? info.status);

    const evidence: LookupEvidence = {
      result: state.success && terminal.has(state.data.toLowerCase()) ? "terminal" : "present",
      checkedAt: new Date().toISOString(),
      method,
    };

    if (state.success) evidence.nativeState = redact(state.data);

    return evidence;
  } catch (error) {
    if (name === "memory" && memoryNotFound.safeParse(error).success)
      return { result: "not-found", checkedAt: new Date().toISOString(), method };

    return lookupError(error, name, method);
  }
}

export function isAbsent(evidence: LookupEvidence) {
  return evidence.result === "not-found" || evidence.result === "terminal";
}
