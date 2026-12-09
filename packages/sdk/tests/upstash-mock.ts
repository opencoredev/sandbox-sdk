/** SDK-shaped transport backed by isolated Linux files and processes. */
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type {
  Box,
  BoxConfig,
  BoxData,
  BoxSize,
  EphemeralBoxConfig,
  ExecSessionHandle,
  ExecSessionOptions,
  FileStat,
  NetworkPolicy,
} from "@upstash/box";
import { isNumber, isObject, isString } from "../src/shared/narrow.js";
import {
  createUpstashProvider,
  type BoxHandleConfig,
  type UpstashBoxOptions,
  type UpstashCapability,
  type UpstashEphemeralCapability,
  type UpstashEphemeralOptions,
  type UpstashOptions,
} from "../src/providers/upstash/provider.js";
import type { Provider } from "../src/provider.js";
import { guestInputVariable, mapGuestInput } from "./guest-input.js";

const missing = () => Object.assign(new Error("not found"), { statusCode: 404 });

type EnvWrite = { path: string; mode: number; directoryMode: number };

const creates: BoxConfig[] = [];
const ephemeralCreates: EphemeralBoxConfig[] = [];
const envWrites: EnvWrite[] = [];
const deletes: string[] = [];

const emptyBoot = (): { polls: number; outcome: string } | undefined => undefined;

export const state = {
  boxes: new Map<string, MockBox>(),
  creates,
  ephemeralCreates,
  snapshots: new Map<string, string>(),
  snapshotMetadata: new Map<string, { id: string; name: string; box_id: string }>(),
  delayMs: 0,
  envWrites,
  /** How the next durable create boots: status reads that report "creating", then its outcome. */
  boot: { polls: 0, outcome: "running" },
  /** Optional GET /v2/box/{id} boot progression (when set, overrides `boot` for box-record polls). */
  boxBoot: emptyBoot(),
  statusReads: 0,
  boxReads: 0,
  deletes,
  /** Whether the next create request never answers, as if the response were lost after sending. */
  hangCreate: false,
  /** Cleanup DELETEs that answer 503 before one goes through. */
  deleteFailures: 0,
  /** How the next create answers once the box exists: "answer" in full, "reset" by dropping the connection,
   * "malformed" with a bad body, or "stall" with a body that never finishes. "refused" fails before any box exists. */
  createReply: "answer",
  /** Box.get calls that fail with `status` before one succeeds. */
  getFailures: { count: 0, status: 503 },
  /** The `timeout` each Box.get call was given, in call order. */
  getTimeouts: new Array<number | undefined>(),
  /** Whether Box.get never settles, as a stalled fetch the native timeout does not bound. */
  hangGet: false,
  /** Runs at the start of each Box.get call, before it fails or answers. */
  onGet: (): void => {},
};

/** One mock machine. Every handle for the same box ID shares it. */
type Machine = {
  root: string;
  params: BoxConfig;
  port: number;
  data: BoxData;
  ephemeral: boolean;
};

const machines = new Map<string, Machine>();

const connection: BoxHandleConfig = {
  baseUrl: "https://mock.invalid",
  headers: {},
  timeout: 30_000,
  debug: false,
};

export class MockBox {
  readonly id: string;
  readonly data: BoxData;
  readonly size: BoxSize;
  readonly root: string;
  readonly params: BoxConfig;
  readonly port: number;
  readonly children = new Set<number>();
  private readonly machine: Machine;
  /** Attaches a handle to an existing mock machine, as the public Box constructor does. */
  constructor(data: BoxData, _config: BoxHandleConfig) {
    const machine = machines.get(data.id);

    if (!machine) throw missing();
    this.machine = machine;
    this.id = data.id;
    this.data = machine.data;
    this.root = machine.root;
    this.params = machine.params;
    this.port = machine.port;
    this.size = machine.params.size ?? "small";
  }
  /** Ephemeral boxes reject pause and resume, as Upstash does. */
  get ephemeral() {
    return this.machine.ephemeral;
  }
  set ephemeral(value: boolean) {
    this.machine.ephemeral = value;
  }
  static async create(params: BoxConfig = {}) {
    state.creates.push(params);
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
    const address = socket.address();

    if (!address || isString(address)) throw new Error("No port");
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    const id = crypto.randomUUID();

    const machine: Machine = {
      root: await fs.mkdtemp(join(tmpdir(), "sdk-upstash-")),
      params,
      port: address.port,
      data: {
        id,
        status: "running",
        labels: params.labels ?? [],
        created_at: Date.now() / 1000,
        updated_at: Date.now() / 1000,
      },
      ephemeral: false,
    };

    machines.set(id, machine);
    const box = new MockBox(machine.data, connection);
    await fs.mkdir(box.map("/tmp"), { recursive: true });
    state.boxes.set(box.id, box);

    return box;
  }
  static async get(id: string, options?: { timeout?: number }) {
    state.getTimeouts.push(options?.timeout);
    state.onGet();

    if (state.hangGet) return new Promise<never>(() => {});

    if (state.getFailures.count > 0) {
      state.getFailures.count--;
      throw Object.assign(new Error("get failed"), { statusCode: state.getFailures.status });
    }

    const value = state.boxes.get(id);

    if (!value) throw missing();

    return value;
  }
  static async list(options: { label?: string } = {}) {
    return [...state.boxes.values()].flatMap((box) =>
      !options.label || box.data.labels?.includes(options.label) ? [box.data] : [],
    );
  }
  static async fromSnapshot(id: string, params: BoxConfig) {
    const root = state.snapshots.get(id);

    if (!root) throw missing();
    const value = await this.create(params);
    await fs.cp(root, value.root, { recursive: true });

    if (params.initCommand) await value.exec.command(params.initCommand);

    return value;
  }
  map(path: string) {
    return join(this.root, path);
  }
  rewrite(text: string) {
    return (
      text
        .replace("data.hex()", `data.replace(${JSON.stringify(this.root)}.encode(),bytes()).hex()`)
        .replace(
          "base64.b64encode(data)",
          `base64.b64encode(data.replace(${JSON.stringify(this.root)}.encode(),b""))`,
        )
        // Emulate the guest's passwordless install using the host-owned test root.
        .replace(/sudo -n install/g, "install")
        .replace(/\/workspace|\/tmp\/\.sandbox-sdk|\/tmp\/sdk-bare/g, (path) => this.map(path))
        .replace(/\.listen\(3000/g, `.listen(${this.port}`)
    );
  }
  labels = {
    add: async (label: string) => {
      this.data.labels ??= [];

      if (!this.data.labels.includes(label)) this.data.labels.push(label);

      return this.data.labels;
    },
  } satisfies Pick<Box["labels"], "add">;
  files: Pick<Box["files"], "read" | "write" | "mkdir" | "stat" | "list" | "remove"> = {
    read: async (
      path: string,
      settings?: { encoding?: "base64"; offset?: number; length?: number },
    ) => {
      try {
        let bytes = await fs.readFile(this.map(path));

        if (settings?.length !== undefined)
          bytes = bytes.subarray(settings.offset ?? 0, (settings.offset ?? 0) + settings.length);

        return bytes.toString(settings?.encoding ?? "utf8");
      } catch {
        throw missing();
      }
    },
    write: async (settings: { path: string; content: string; encoding?: "base64" }) => {
      try {
        await fs.writeFile(this.map(settings.path), settings.content, settings.encoding ?? "utf8");
      } catch {
        throw missing();
      }

      if (settings.path.endsWith("/env") && settings.path.includes("/upstash-runs/"))
        state.envWrites.push({
          path: settings.path,
          mode: (await fs.stat(this.map(settings.path))).mode & 0o777,
          directoryMode: (await fs.stat(this.map(posix.dirname(settings.path)))).mode & 0o777,
        });
    },
    mkdir: async (path: string, settings?: { parents?: boolean }) => {
      await fs.mkdir(this.map(path), { recursive: settings?.parents });
    },
    stat: async (path: string): Promise<FileStat> => {
      try {
        const s = await fs.lstat(this.map(path));

        return {
          type: s.isDirectory() ? "directory" : s.isSymbolicLink() ? "symlink" : "file",
          size: s.size,
          mod_time: s.mtime.toISOString(),
          inode: s.ino,
          version: String(s.mtimeMs),
        };
      } catch {
        throw missing();
      }
    },
    list: async (path = "/workspace") => {
      try {
        return await Promise.all(
          (await fs.readdir(this.map(path))).map(async (name) => {
            const full = posix.join(path, name);
            const file = await this.files.stat(full);

            return {
              name,
              path: full,
              size: file.size,
              is_dir: file.type === "directory",
              mod_time: file.mod_time,
            };
          }),
        );
      } catch {
        throw missing();
      }
    },
    remove: async (path: string, settings?: { recursive?: boolean }) => {
      try {
        await fs.rm(this.map(path), { recursive: settings?.recursive });
      } catch {
        throw missing();
      }
    },
  } satisfies Pick<Box["files"], "read" | "write" | "mkdir" | "stat" | "list" | "remove">;
  exec = {
    command: async (command: string) => {
      const child = spawn("sh", ["-c", this.rewrite(command)], {
        cwd: this.root,
        env: { ...process.env, ...this.params.env },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });

      const exitCode = await new Promise<number>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve(code ?? 137));
      });

      return { exitCode, stdout, stderr, result: stdout };
    },
    session: async (settings: ExecSessionOptions): Promise<ExecSessionHandle> => {
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const [command = "sh", ...args] = settings.argv ?? ["sh", "-c", settings.cmd ?? ""];
      const env = { ...process.env, ...this.params.env };

      for (const entry of settings.env ?? []) {
        const cut = entry.indexOf("=");
        env[entry.slice(0, cut)] = entry.slice(cut + 1);
      }

      if (env.GIT_INDEX_FILE) env.GIT_INDEX_FILE = this.rewrite(env.GIT_INDEX_FILE);

      // A guest file command's stdin is held until it ends, so its JSON paths can be mapped.
      const guestStdin =
        env[guestInputVariable] !== undefined ? new Array<Uint8Array>() : undefined;

      const map = (path: string) => this.map(path);

      if (env[guestInputVariable])
        env[guestInputVariable] = mapGuestInput(env[guestInputVariable], map);

      const child = spawn(
        command,
        args.map((arg) => this.rewrite(arg)),
        {
          cwd: this.map(settings.cwd ?? "/workspace"),
          env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      const pid = child.pid;

      if (!pid) throw new Error("No process pid");
      this.children.add(pid);
      let done = false;
      child.stdout.on("data", (data: Buffer) =>
        settings.onStdout?.(Buffer.from(data.toString().split(this.root).join(""))),
      );
      child.stderr.on("data", (data: Buffer) =>
        settings.onStderr?.(Buffer.from(data.toString().split(this.root).join(""))),
      );
      child.stdin.on("error", () => {});

      const wait = new Promise<number>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          done = true;
          this.children.delete(pid);
          resolve(code ?? 137);
        });
      });

      const kill = (signal = "TERM") => {
        try {
          process.kill(-pid, signal === "KILL" ? "SIGKILL" : "SIGTERM");
        } catch {}
      };

      return {
        pid,
        execId: crypto.randomUUID(),
        write: (data) => {
          if (guestStdin) guestStdin.push(Buffer.from(data));
          else child.stdin.write(data);
        },
        endStdin: () =>
          child.stdin.end(
            guestStdin ? mapGuestInput(Buffer.concat(guestStdin).toString(), map) : undefined,
          ),
        resize() {},
        kill,
        terminate: () => kill("KILL"),
        wait: () => wait,
        close: () => {
          if (!done) kill("KILL");
        },
      };
    },
  } satisfies {
    session: Box["exec"]["session"];
    command(
      command: string,
    ): Promise<{ exitCode: number; stdout: string; stderr: string; result: string }>;
  };
  /** Status reads left that still report "creating", then the outcome a boot reaches. */
  booting = { polls: 0, outcome: "running" };
  /** Box-record reads left that still report "creating" on GET /v2/box/{id}. */
  boxBooting: { polls: number; outcome: string } | undefined;
  async getStatus() {
    state.statusReads++;

    if (this.booting.polls > 0) {
      this.booting.polls--;

      return { status: "creating" };
    }

    return { status: this.booting.outcome };
  }
  async getPublicURL(port: number, settings?: { bearerToken?: boolean }) {
    const url = `http://127.0.0.1:${this.port}/?port=${port}`;

    return settings?.bearerToken ? { url, port, token: "mock-preview" } : { url, port };
  }
  async pause() {
    if (this.ephemeral)
      throw Object.assign(new Error("Ephemeral boxes cannot be paused"), { statusCode: 400 });
    await this.terminate();
    this.data.status = "paused";
  }
  async resume() {
    if (this.ephemeral)
      throw Object.assign(new Error("Ephemeral boxes cannot be resumed"), { statusCode: 400 });
    const paused = this.data.status === "paused";
    this.data.status = "running";

    if (paused && this.params.initCommand) await this.exec.command(this.params.initCommand);
  }
  async snapshot(options?: { name: string }) {
    const id = crypto.randomUUID();
    const root = await fs.mkdtemp(join(tmpdir(), "sdk-upstash-snapshot-"));
    await fs.cp(this.root, root, {
      recursive: true,
      filter: async (path) => !(await fs.lstat(path)).isFIFO(),
    });
    state.snapshots.set(id, root);
    const snapshot = { id, name: options?.name ?? "native-snapshot", box_id: this.id };
    state.snapshotMetadata.set(id, snapshot);

    return snapshot;
  }
  async terminate() {
    const path = this.map("/tmp/.sandbox-sdk/procs");

    for (const name of await fs.readdir(path).catch(() => [])) {
      const pid = Number(await fs.readFile(join(path, name, "pid"), "utf8").catch(() => ""));

      if (pid > 0) this.children.add(pid);
    }

    for (const pid of this.children) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }

    this.children.clear();
  }
  async delete() {
    await this.terminate();
    state.boxes.delete(this.id);
    machines.delete(this.id);
    await fs.rm(this.root, { recursive: true, force: true });
  }
}

/** Ephemeral create takes no initCommand and returns a box usable at once. */
export class MockEphemeralBox {
  static async create(params: EphemeralBoxConfig = {}) {
    state.ephemeralCreates.push(structuredClone(params));
    const { ttl: _ttl, ...rest } = params;
    const value = await MockBox.create(rest);
    value.ephemeral = true;
    Object.assign(value.data, { ephemeral: true });

    return value;
  }
  static async fromSnapshot(id: string, params: EphemeralBoxConfig = {}) {
    state.ephemeralCreates.push(structuredClone(params));
    const { ttl: _ttl, ...rest } = params;
    const value = await MockBox.fromSnapshot(id, rest);
    value.ephemeral = true;
    Object.assign(value.data, { ephemeral: true });

    return value;
  }
}

/** The adapter sends Box.create's and Box.fromSnapshot's request itself, then attaches with Box.get. Serve
 * those routes from MockBox, turning the wire body back into the BoxConfig the native SDK would receive,
 * so `state.creates` still records what reached Upstash. Other requests pass through. */
type Wire = {
  snapshot_id?: string;
  labels?: string[];
  size?: BoxSize;
  keep_alive?: boolean;
  init_command?: string;
  runtime?: BoxConfig["runtime"];
  browser?: boolean;
  env_vars?: Record<string, string>;
  attach_headers?: BoxConfig["attachHeaders"];
  network_policy?: {
    mode: "allow-all" | "deny-all" | "custom";
    allowed_domains?: string[];
    allowed_cidrs?: string[];
    denied_cidrs?: string[];
  };
};

function configOf(wire: Wire, apiKey: string | null): BoxConfig {
  const config: BoxConfig = {};

  if (apiKey !== null) config.apiKey = apiKey;

  if (wire.labels) config.labels = wire.labels;

  if (wire.size) config.size = wire.size;

  if (wire.keep_alive) config.keepAlive = true;

  if (wire.init_command !== undefined) config.initCommand = wire.init_command;

  if (wire.runtime) config.runtime = wire.runtime;

  if (wire.browser) config.browser = true;

  if (wire.env_vars) config.env = wire.env_vars;

  if (wire.attach_headers) config.attachHeaders = wire.attach_headers;
  const policy = wire.network_policy;

  if (policy?.mode === "custom") {
    const custom: Extract<NetworkPolicy, { mode: "custom" }> = { mode: "custom" };

    if (policy.allowed_domains) custom.allowedDomains = policy.allowed_domains;

    if (policy.allowed_cidrs) custom.allowedCidrs = policy.allowed_cidrs;

    if (policy.denied_cidrs) custom.deniedCidrs = policy.denied_cidrs;
    config.networkPolicy = custom;
  } else if (policy) config.networkPolicy = { mode: policy.mode };

  return config;
}

const upstream = globalThis.fetch;

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? "GET";
  const create = /^https:\/\/us-east-1\.box\.upstash\.com\/v2\/box(\/from-snapshot)?$/.exec(url);

  if (create && method === "POST") {
    if (state.hangCreate)
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );

    if (state.createReply === "refused")
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });

    const wire: Wire = JSON.parse(String(init?.body));
    const config = configOf(wire, new Headers(init?.headers).get("X-Box-Api-Key"));
    let box: MockBox;

    try {
      box = create[1]
        ? await MockBox.fromSnapshot(wire.snapshot_id ?? "", config)
        : await MockBox.create(config);
    } catch (error) {
      const status =
        isObject(error) && "statusCode" in error && isNumber(error.statusCode)
          ? error.statusCode
          : 500;

      return Response.json(
        { error: error instanceof Error ? error.message : "failed" },
        { status },
      );
    }

    box.booting = { ...state.boot };
    box.boxBooting = state.boxBoot ? { ...state.boxBoot } : undefined;

    if (state.createReply === "reset")
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });

    if (state.createReply === "malformed")
      return new Response("{", { headers: { "Content-Type": "application/json" } });

    // A real fetch's signal also aborts the body read.
    if (state.createReply === "stall")
      return new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );

    const initialBoot = box.boxBooting ?? box.booting;

    return Response.json({
      ...box.data,
      status: initialBoot.polls > 0 ? "creating" : initialBoot.outcome,
    });
  }

  const id = /^https:\/\/us-east-1\.box\.upstash\.com\/v2\/box\/([^/]+)$/.exec(url)?.[1];

  if (id === "snapshots" && method === "GET")
    return Response.json({ snapshots: [...state.snapshotMetadata.values()] });

  if (id !== undefined && method === "GET") {
    state.boxReads++;
    const box = state.boxes.get(decodeURIComponent(id));

    if (!box) return Response.json({ error: "not found" }, { status: 404 });
    const progress = box.boxBooting ?? box.booting;
    let status: string;

    if (progress.polls > 0) {
      progress.polls--;
      status = "creating";
    } else status = progress.outcome;

    return Response.json({ ...box.data, status });
  }

  if (id !== undefined && method === "DELETE") {
    state.deletes.push(decodeURIComponent(id));

    if (state.deleteFailures > 0) {
      state.deleteFailures--;

      return Response.json({ error: "unavailable" }, { status: 503 });
    }

    const box = state.boxes.get(decodeURIComponent(id));

    if (!box) return Response.json({ error: "not found" }, { status: 404 });
    await box.delete();

    return Response.json({});
  }

  return upstream(input, init);
}, upstream);

export async function cleanup() {
  for (const box of state.boxes.values()) await box.delete();

  for (const root of state.snapshots.values()) await fs.rm(root, { recursive: true, force: true });
  state.snapshots.clear();
  state.snapshotMetadata.clear();
  state.creates.length = 0;
  state.ephemeralCreates.length = 0;
  state.delayMs = 0;
  state.envWrites.length = 0;
  state.boot = { polls: 0, outcome: "running" };
  state.boxBoot = undefined;
  state.statusReads = 0;
  state.boxReads = 0;
  state.hangCreate = false;
  state.deleteFailures = 0;
  state.deletes.length = 0;
  state.createReply = "answer";
  state.getFailures = { count: 0, status: 503 };
  state.getTimeouts.length = 0;
  state.hangGet = false;
  state.onGet = () => {};
}

const load = async () => ({ Box: MockBox, EphemeralBox: MockEphemeralBox });

/** The Upstash adapter with this fixture in place of the SDK, typed per mode like `upstash()`. */
export function upstash(
  options: UpstashEphemeralOptions,
): Provider<MockBox, UpstashEphemeralCapability>;
export function upstash(options?: UpstashBoxOptions): Provider<MockBox, UpstashCapability>;
export function upstash(options: UpstashOptions): Provider<MockBox, UpstashEphemeralCapability>;
export function upstash(options: UpstashOptions = {}) {
  return createUpstashProvider(options, load);
}
