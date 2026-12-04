/** agentOS Core 0.4.1, verified against its published .d.ts (not the hosted API).
 * https://rivet.dev/agentos/docs/embedded
 * https://rivet.dev/agentos/docs/processes
 * https://rivet.dev/agentos/docs/filesystem
 * https://rivet.dev/agentos/docs/networking
 * https://rivet.dev/agentos/docs/software
 * https://github.com/rivet-dev/agentos
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type {
  AgentOs,
  AgentOsOptions,
  InstalledSoftware,
  JsonValue,
  ReaddirEntry,
  SoftwarePackageSource,
  VirtualStat,
} from "@rivet-dev/agentos-core";
import type { Provider, SandboxInfo, FileInfo } from "../../provider.js";
import { agentosError, failure } from "./errors.js";
import { loadPeer } from "../../peer.js";
import { nativeDetail } from "../../errors.js";
import { isJsonObject } from "../../shared/json.js";
import { isString } from "../../shared/narrow.js";
import { quote } from "../../shared/shell.js";

export interface AgentosOptions {
  /** Trusted local .aospkg file; otherwise install Rivet's pinned Git release. */
  gitPackagePath?: string;
  /** Extra agentOS software packages, installed with Core's default tools and Git. Default: none. */
  software?: AgentOsOptions["software"];
  /** Boot-time mounts, such as `hostDirMount("/data", "/srv/data")` from agentOS Core. Read-only unless the mount says otherwise. Default: none. */
  mounts?: AgentOsOptions["mounts"];
  /** Kernel resource limits (processes, open files, filesystem bytes, WASM memory and fuel). Default: Core's built-in limits. */
  limits?: AgentOsOptions["limits"];
}

type AgentosCapability = "network-policy";

/** The parts of an agentOS VM the adapter uses. */
export type AgentosVm = Pick<AgentOs, "dispose"> & {
  filesystem: Pick<AgentOs["filesystem"], "readFile" | "writeFile" | "mkdir" | "remove"> & {
    stat(
      path: string,
    ): Promise<Pick<VirtualStat, "size" | "mtimeMs" | "isDirectory" | "isSymbolicLink">>;
    readdirEntries(path: string): Promise<Pick<ReaddirEntry, "name" | "isSymbolicLink">[]>;
  };
  process: Pick<AgentOs["process"], "exec">;
  javascript: { evaluate(expression: string): Promise<{ outcome: string; value?: JsonValue }> };
  software: {
    install(source: SoftwarePackageSource): Promise<Pick<InstalledSoftware, "packageName">>;
  };
};

/** The parts of agentOS Core the adapter uses: the real module, or a test fixture. */
export interface AgentosModule<V extends AgentosVm> {
  AgentOs: { create(options: AgentOsOptions): Promise<V> };
}

/** VMs by sandbox ID, plus in-flight keyed creates and destroys. */
export interface AgentosRegistry<V extends AgentosVm> {
  entries: Map<string, { vm: V; info: SandboxInfo }>;
  keys: Map<string, Promise<SandboxInfo>>;
  destroying: Map<string, Promise<void>>;
}

export function createRegistry<V extends AgentosVm>(): AgentosRegistry<V> {
  return { entries: new Map(), keys: new Map(), destroying: new Map() };
}

const gitDigest = "sha256:35ae142556050de3604342574494373c318adff3ac3b50ea6b7420c0a033d2d8";
const gitUrl = `https://releases.rivet.dev/agent-os/0.4.1/software/packages/git/${gitDigest.slice(7)}.aospkg`;

function info(value: SandboxInfo): SandboxInfo {
  return { ...value, labels: { ...value.labels } };
}

/** What the guest's lstat returns for a path. */
function isGuestStat(
  value: JsonValue | undefined,
): value is { type: FileInfo["type"]; size: number; modifiedAt: number; mode: number } {
  return (
    isJsonObject(value) &&
    (value.type === "file" || value.type === "directory" || value.type === "symlink") &&
    typeof value.size === "number" &&
    typeof value.modifiedAt === "number" &&
    typeof value.mode === "number"
  );
}

// filesystem.stat follows links and omits POSIX permission bits in 0.4.1. Read metadata via the
// VM's own Node lstatSync so symlinks never follow targets and copy/move preserve FileInfo.mode.
async function fileStat(vm: AgentosVm, path: string): Promise<FileInfo> {
  const result = await vm.javascript.evaluate(
    `(() => {
      try {
        const s = require("node:fs").lstatSync(${JSON.stringify(path)});
        return {
          type: s.isSymbolicLink() ? "symlink" : s.isDirectory() ? "directory" : "file",
          size: s.size,
          modifiedAt: s.mtimeMs,
          mode: s.mode & 0o7777,
        };
      } catch (e) {
        return { code: e && e.code ? String(e.code) : "ERR" };
      }
    })()`,
  );

  if (result.outcome !== "succeeded")
    throw failure("agentOS could not read file metadata", "provider");

  if (isJsonObject(result.value) && isString(result.value.code)) {
    if (result.value.code === "ENOENT") throw failure(`File ${path} not found`, "file_not_found");
    throw failure(`agentOS could not stat ${path} (${result.value.code})`, "provider");
  }

  if (!isGuestStat(result.value)) throw failure("agentOS could not read file metadata", "provider");

  return {
    path,
    type: result.value.type,
    size: result.value.size,
    modifiedAt: result.value.modifiedAt,
    mode: result.value.mode,
  };
}

async function listEntries(vm: AgentosVm, dir: string): Promise<FileInfo[]> {
  const result = await vm.javascript.evaluate(
    `(() => {
      const fs = require("node:fs");
      const dir = ${JSON.stringify(dir)};
      try {
        const names = fs.readdirSync(dir);
        return names.map((name) => {
          const full = dir === "/" ? "/" + name : dir + "/" + name;
          const s = fs.lstatSync(full);
          return {
            path: full,
            type: s.isSymbolicLink() ? "symlink" : s.isDirectory() ? "directory" : "file",
            size: s.size,
            modifiedAt: s.mtimeMs,
            mode: s.mode & 0o7777,
          };
        });
      } catch (e) {
        return { code: e && e.code ? String(e.code) : "ERR" };
      }
    })()`,
  );

  if (result.outcome !== "succeeded")
    throw failure("agentOS could not list directory entries", "provider");

  if (isJsonObject(result.value) && isString(result.value.code)) {
    if (result.value.code === "ENOENT")
      throw failure(`Directory ${dir} not found`, "file_not_found");
    throw failure(`agentOS could not list ${dir} (${result.value.code})`, "provider");
  }

  if (!Array.isArray(result.value))
    throw failure("agentOS could not list directory entries", "provider");

  const entries: FileInfo[] = [];

  for (const item of result.value) {
    if (!isJsonObject(item) || !isString(item.path))
      throw failure("agentOS returned malformed directory metadata", "provider");
    const entryPath = item.path;

    if (!isGuestStat(item))
      throw failure("agentOS returned malformed directory metadata", "provider");
    entries.push({
      path: entryPath,
      type: item.type,
      size: item.size,
      modifiedAt: item.modifiedAt,
      mode: item.mode,
    });
  }

  return entries;
}

// Guest chmod in 0.4.1 resolves paths against the wrong shadow root unless cwd is
// /workspace, so apply modes through the VM's own Node fs instead.
async function chmod(vm: AgentosVm, path: string, mode: number) {
  const result = await vm.javascript.evaluate(
    `(() => { require("node:fs").chmodSync(${JSON.stringify(path)}, ${mode}); return true; })()`,
  );

  if (result.outcome !== "succeeded" || result.value !== true)
    throw failure("agentOS could not set the file mode", "provider");
}

// Atomically stage a mode-locked empty file (if missing) or tighten an existing file before writing
// payload bytes so private data is never exposed at 0644 and read-only modes stay owner-writable.
async function lockPreWriteMode(vm: AgentosVm, path: string, mode: number): Promise<boolean> {
  const preMode = (mode & 0o777) | 0o200;

  const result = await vm.javascript.evaluate(
    `(() => {
      const fs = require("node:fs");
      let existed = false;
      let target = ${preMode};
      try {
        const s = fs.lstatSync(${JSON.stringify(path)});
        existed = true;
        target = ((s.mode & ${mode}) & 0o777) | 0o200;
      } catch {}
      if (!existed) {
        const fd = fs.openSync(${JSON.stringify(path)}, "w", ${preMode});
        fs.closeSync(fd);
        fs.chmodSync(${JSON.stringify(path)}, ${preMode});
      } else {
        fs.chmodSync(${JSON.stringify(path)}, target);
      }
      return existed || target !== ${mode};
    })()`,
  );

  if (result.outcome !== "succeeded" || (result.value !== true && result.value !== false))
    throw failure("agentOS could not set the file mode", "provider");

  return result.value;
}

// Bounded byte-range read via the VM's own Node fs so RPC file fallbacks (append/copy/move)
// enforce the 64 MiB bound without invoking embedded Pyodide.
async function readRange(
  vm: AgentosVm,
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);

  const result = await vm.javascript.evaluate(
    `(() => {
      const fs = require("node:fs");
      let fd;
      try {
        fd = fs.openSync(${JSON.stringify(path)}, "r");
        const st = fs.fstatSync(fd);
        const avail = Math.max(0, Math.min(${length}, st.size - ${offset}));
        const buf = Buffer.allocUnsafe(avail);
        let total = 0;
        while (total < avail) {
          const n = fs.readSync(fd, buf, total, avail - total, ${offset} + total);
          if (n <= 0) break;
          total += n;
        }
        return { data: buf.subarray(0, total).toString("base64") };
      } catch (e) {
        return { code: e && e.code ? String(e.code) : "ERR" };
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    })()`,
  );

  if (result.outcome !== "succeeded" || !isJsonObject(result.value))
    throw failure("agentOS could not read the requested file range", "provider");

  if (isString(result.value.code)) {
    if (result.value.code === "ENOENT") throw failure(`File ${path} not found`, "file_not_found");
    throw failure(`agentOS could not read ${path} (${result.value.code})`, "provider");
  }

  if (!isString(result.value.data))
    throw failure("agentOS could not read the requested file range", "provider");

  return new Uint8Array(Buffer.from(result.value.data, "base64"));
}

export type AgentosProvider = Provider<AgentOs, AgentosCapability>;

/** @internal The adapter behind `agentos()`. `load` imports agentOS Core; VMs live in `registry`. */
export function createAgentosProvider<V extends AgentosVm>(
  options: AgentosOptions,
  load: () => Promise<AgentosModule<V>>,
  registry: AgentosRegistry<V>,
): Provider<V, AgentosCapability> {
  const { entries, keys, destroying } = registry;
  let module: Promise<AgentosModule<V>> | undefined;

  const sdk = () =>
    (module ??= loadPeer("@rivet-dev/agentos-core", "agentos", load).catch((cause: unknown) => {
      throw failure(
        "Install @rivet-dev/agentos-core@0.4.1 and its platform sidecar package",
        "unavailable",
        undefined,
        nativeDetail(cause),
      );
    }));

  function entry(id: string) {
    const value = entries.get(id);

    if (!value)
      throw failure("Sandbox does not exist in this application process", "not_found", id);

    return value;
  }

  async function safe<T>(id: string, action: (vm: V) => Promise<T>, file = false): Promise<T> {
    try {
      return await action(entry(id).vm);
    } catch (error) {
      throw agentosError(error, id, file);
    }
  }

  const provider: Provider<V, AgentosCapability> = {
    name: "agentos",
    inlineActivity: true,
    keyMode: "exact",
    processMode: "unsupported",
    capabilities: new Set<AgentosCapability>(["network-policy"]),
    async create(input) {
      if (input.size !== undefined || input.from !== undefined)
        throw failure(
          "agentOS cannot enforce machine sizes or restore SDK snapshots",
          "unsupported",
        );

      if (input.idleTimeoutMs !== undefined || input.timeoutMs !== undefined)
        throw failure(
          "agentOS adapter does not enforce sandbox lifetime or idle deadlines",
          "unsupported",
        );

      if (input.signal?.aborted) throw failure("Creation aborted", "aborted");
      const network = input.network ?? "all";

      let permissions: AgentOsOptions["permissions"] = {
        network: network === "none" ? "deny" : "allow",
      };

      if (network !== "all" && network !== "none") {
        // Reject permission-pattern metacharacters rather than broaden an allow-list.
        for (const host of network.allow)
          if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host))
            throw failure("Network allow-list entries must be literal hostnames", "unsupported");
        permissions = {
          network: {
            default: "deny",
            rules: network.allow.map((host) => ({
              mode: "allow",
              operations: ["*"],
              patterns: [`dns://${host}`, `tcp://${host}:*`],
            })),
          },
        };
      }

      async function create(): Promise<SandboxInfo> {
        let vm: V | undefined;

        try {
          const { AgentOs } = await sdk();
          const settings: AgentOsOptions = { permissions };

          if (Object.keys(input.env ?? {}).length)
            settings.environment = {
              PATH: "/opt/agentos/bin:/usr/local/bin:/usr/bin:/bin",
              HOME: "/home/agentos",
              ...input.env,
            };

          if (options.software?.length) settings.software = options.software;

          if (options.mounts?.length) settings.mounts = options.mounts;

          if (options.limits) settings.limits = options.limits;
          vm = await AgentOs.create(settings);
          await vm.software.install(
            options.gitPackagePath
              ? { type: "path", path: options.gitPackagePath }
              : { type: "url", url: gitUrl, expectedDigest: gitDigest },
          );
          await vm.filesystem.mkdir("/workspace", { recursive: true });

          if (input.signal?.aborted) throw failure("Creation aborted", "aborted");

          const created: SandboxInfo = {
            id: `agentos-${randomUUID()}`,
            key: input.key,
            labels: { ...input.labels, "sandbox-sdk": "1" },
            state: "running",
            createdAt: Date.now(),
          };

          entries.set(created.id, { vm, info: created });

          return info(created);
        } catch (error) {
          // The creation error is what the caller needs; a failed dispose must not replace it.
          if (vm) await vm.dispose().catch(() => {});
          throw agentosError(error);
        }
      }

      if (!input.key) return create();
      const current = await provider.find(input.key);

      if (current)
        throw failure("Key already exists in this application process", "invalid_argument");
      const pending = keys.get(input.key);

      if (pending) {
        await pending;
        throw failure(
          "Key was created concurrently in this application process",
          "invalid_argument",
        );
      }

      const task = create();
      keys.set(input.key, task);

      try {
        return await task;
      } finally {
        keys.delete(input.key);
      }
    },
    async find(key) {
      for (const value of entries.values()) if (value.info.key === key) return info(value.info);

      return undefined;
    },
    async connect(id) {
      return info(entry(id).info);
    },
    async list(labels) {
      return [...entries.values()].flatMap((value) =>
        Object.entries(labels).every(([key, label]) => value.info.labels[key] === label)
          ? [info(value.info)]
          : [],
      );
    },
    async destroy(id) {
      const value = entries.get(id);

      if (!value) return;
      const pending = destroying.get(id);

      if (pending) return pending;

      const task = safe(id, (vm) => vm.dispose()).then(() => {
        entries.delete(id);
      });

      destroying.set(id, task);

      try {
        await task;
      } finally {
        destroying.delete(id);
      }
    },
    async exec(id, input) {
      if (input.signal?.aborted) return { exitCode: null, timedOut: true };

      return safe(id, async (vm) => {
        const stdout = new TextDecoder();
        const stderr = new TextDecoder();

        // 0.4.1 shell exec does not close supplied stdin. A virtual file gives
        // every command finite input without exposing a host file or pipe.
        const inputPath = `/tmp/.sandbox-sdk/stdin-${randomUUID()}`;

        if (input.stdin !== undefined) {
          await vm.filesystem.mkdir("/tmp/.sandbox-sdk", { recursive: true });
          await vm.filesystem.writeFile(inputPath, input.stdin);
        }

        try {
          if (input.signal?.aborted) return { exitCode: null, timedOut: true };

          // Every adapter instance shares this process's VM registry, so core's
          // active-run registry also covers reconnects and output drainage.
          const result = await vm.process.exec(
            `exec < ${input.stdin === undefined ? "/dev/null" : quote(inputPath)}\n${input.command}`,
            {
              cwd: input.cwd,
              env: input.env,
              timeoutMs: input.timeoutMs,
              signal: input.signal,
              output: { capture: "none" },
              onStdout(data) {
                const text = stdout.decode(data, { stream: true });

                if (text) input.onChunk({ stream: "stdout", text });
              },
              onStderr(data) {
                const text = stderr.decode(data, { stream: true });

                if (text) input.onChunk({ stream: "stderr", text });
              },
            },
          );

          for (const [stream, text] of [
            ["stdout", stdout.decode()],
            ["stderr", stderr.decode()],
          ] as const)
            if (text) input.onChunk({ stream, text });
          const timedOut = result.outcome === "timed_out" || result.outcome === "cancelled";

          if (!timedOut && result.exitCode === undefined)
            throw failure("agentOS did not report a command exit", "outcome_unknown", id);

          return { exitCode: timedOut ? null : (result.exitCode ?? null), timedOut };
        } finally {
          // A leftover stdin file in the VM's /tmp is harmless; the command's result matters more.
          if (input.stdin !== undefined) await vm.filesystem.remove(inputPath).catch(() => {});
        }
      });
    },
    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      transfer: "files",
      // agentOS ships embedded Pyodide whose VFS O_APPEND and sys.exit(0) behave differently from POSIX Python;
      // route edit/search/append/copy/move through the bounded RPC path backed by Node fs readRange.
      guestInput: async () => "none",
      read: (id, path) =>
        safe(id, async (vm) => new Uint8Array(await vm.filesystem.readFile(path)), true),
      readRange: (id, path, range) =>
        safe(id, (vm) => readRange(vm, path, range.offset, range.length), true),
      write: (id, path, data, options) =>
        safe(
          id,
          async (vm) => {
            await vm.filesystem.mkdir(posix.dirname(path), { recursive: true });

            if (options?.mode !== undefined) {
              const needsPostChmod = await lockPreWriteMode(vm, path, options.mode);
              await vm.filesystem.writeFile(path, data);

              if (needsPostChmod) await chmod(vm, path, options.mode);

              return;
            }

            await vm.filesystem.writeFile(path, data);
          },
          true,
        ),
      stat: (id, path) => safe(id, async (vm) => fileStat(vm, path), true),
      chmod: (id, path, mode) => safe(id, (vm) => chmod(vm, path, mode), true),
      list: (id, path) => safe(id, (vm) => listEntries(vm, path), true),
      mkdir: (id, path) => safe(id, (vm) => vm.filesystem.mkdir(path, { recursive: true }), true),
      remove: (id, path, options) => safe(id, (vm) => vm.filesystem.remove(path, options), true),
    },
    async previewUrl(id) {
      entry(id);
      throw failure(
        "Embedded agentOS has no preview URLs; forward HTTP with native.network.httpRequest",
        "unsupported",
        id,
      );
    },
    native(id) {
      return entry(id).vm;
    },
  };

  return provider;
}
