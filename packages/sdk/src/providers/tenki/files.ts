import { posix } from "node:path";
import type { TenkiSession as Session } from "./provider.js";
import type { FileInfo, ProviderFiles } from "../../provider.js";
import { raw } from "./exec.js";
import { workspaceSetup } from "./ready.js";
import { failure, tenkiError } from "./errors.js";
import { deadline } from "./deadline.js";
import { fileInfo, isFileInfo } from "../../shared/guest.js";

// /workspace is the SDK's own link into durable disk. Report its target, a
// directory, as the native path does, so stat never depends on cache state.
const script = `import os,sys,json,stat
${workspaceSetup}
op,p=sys.argv[1:3]
def info(p):
 s=os.stat(p) if os.path.normpath(p)==workspace else os.lstat(p)
 return dict(path=p,type='symlink' if stat.S_ISLNK(s.st_mode) else 'directory' if stat.S_ISDIR(s.st_mode) else 'file',size=s.st_size,modifiedAt=s.st_mtime*1000)
try:
 if op=='read':
  import base64
  with open(p,'rb') as f: print(base64.b64encode(f.read()).decode())
 elif op=='write':
  os.makedirs(os.path.dirname(p),exist_ok=True)
  m=int(sys.argv[3],8) if sys.argv[3] else None
  fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o666 if m is None else m)
  if m is not None: os.fchmod(fd,m)
  with os.fdopen(fd,'wb') as f: f.write(sys.stdin.buffer.read())
 elif op=='mkdir': os.makedirs(p,exist_ok=True)
 elif op=='stat': print(json.dumps(info(p)))
 elif op=='list': print(json.dumps([info(os.path.join(p,n)) for n in os.listdir(p)]))
 elif op=='remove':
  if os.path.isdir(p) and not os.path.islink(p):
   if sys.argv[3]=='true':
    import shutil
    shutil.rmtree(p)
   else: os.rmdir(p)
  else: os.unlink(p)
except FileNotFoundError: print('SDK_FILE_NOT_FOUND')
except OSError: print('SDK_FILE_ERROR')
`;

type NativeFile = Awaited<ReturnType<Session["fs"]["stat"]>>;

// Go's os.ModeSymlink. Native list entries carry the mode but omit isSymlink.
const symlinkMode = 1 << 27;

function writeTimeoutMs(data: Uint8Array): number {
  const units = data.byteLength / (8 * 1024 * 1024);

  return Math.ceil(30_000 * Math.max(1, Math.min(8, units)));
}

function nativeInfo(path: string, value: NativeFile): FileInfo {
  const seconds = value.modifiedUnixNs / 1_000_000_000n;
  const nanos = value.modifiedUnixNs - seconds * 1_000_000_000n;

  return {
    path,
    type:
      value.isSymlink || value.mode & symlinkMode ? "symlink" : value.isDir ? "directory" : "file",
    size: Number(value.size),
    // Python's st_mtime is seconds + nanoseconds * 1e-9; match it exactly.
    modifiedAt: (Number(seconds) + Number(nanos) * 1e-9) * 1000,
  };
}

export function files(
  get: (id: string) => Promise<Session>,
  safe: <T>(id: string, action: () => Promise<T>) => Promise<T>,
  workspaceRoot: (box: Session) => string | undefined,
  invalidateWorkspace: (box: Session) => void,
): ProviderFiles {
  // `extra` is the mode in octal for write and "true"/"false" for remove.
  const call = (id: string, op: string, path: string, data?: Uint8Array, extra = "") =>
    safe(id, async () => {
      const result = await raw(
        await get(id),
        ["python3", "-c", script, op, path, extra],
        data,
        data && writeTimeoutMs(data),
      );

      if (result.trim() === "SDK_FILE_NOT_FOUND")
        throw failure("File does not exist", "file_not_found");

      if (result.trim() === "SDK_FILE_ERROR")
        throw failure(
          "File operation failed; check permissions and recursive removal",
          "invalid_argument",
        );

      return result;
    });

  function nativePath(box: Session, path: string) {
    const normalized = posix.normalize(path);

    if (path !== normalized) return undefined;

    if (normalized === "/workspace" || normalized.startsWith("/workspace/")) {
      const root = workspaceRoot(box);

      if (!root) return undefined;
      const resolved = posix.join(root, normalized.slice(10));

      return resolved === root || resolved.startsWith(`${root}/`) ? resolved : undefined;
    }

    return normalized.startsWith("/home/tenki/") ? normalized : undefined;
  }

  async function transfer<T>(
    operation: "read" | "write",
    action: () => Promise<T>,
    fallback: () => Promise<T>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const pending = Promise.resolve().then(action);

    try {
      return await deadline(() => pending, timeoutMs);
    } catch (error) {
      // Native APIs reject symlinks escaping /home/tenki. Preserve arbitrary
      // guest paths with the privileged transport in that case.
      const code = tenkiError(error).code;

      if (operation === "write" && code === "timeout") {
        // Session.writeFile has no AbortSignal. Keep this mutation attached to
        // the caller's promise until it settles, so drains cannot miss a late write.
        await pending.catch(() => {});
        throw failure(
          "File write exceeded its deadline; the native write was drained and may have completed",
          "outcome_unknown",
        );
      }

      if (code === "auth" || code === "invalid_argument" || code === "unsupported")
        return fallback();
      throw error;
    }
  }

  // Native metadata skips the guest Python start. It reports a missing path the
  // same way the guest does; any other native error (path escapes, non-directories,
  // timeouts) differs, so the guest transport answers instead.
  const inspect = <T>(
    id: string,
    path: string,
    action: (box: Session, resolved: string) => Promise<T>,
    fallback: () => Promise<T>,
  ) =>
    safe(id, async () => {
      const box = await get(id);
      const resolved = nativePath(box, path);

      if (!resolved) return fallback();

      try {
        return await deadline(() => action(box, resolved), 30_000);
      } catch (error) {
        if (tenkiError(error).code === "file_not_found")
          throw failure("File does not exist", "file_not_found");

        return fallback();
      }
    });

  return {
    writeCreatesParents: true,
    writeSupportsMode: true,
    // The guest's list op returns os.listdir order.
    listOrder: "directory",
    read: (id, path) =>
      safe(id, async () => {
        const resolved = nativePath(await get(id), path);

        const fallback = async () =>
          new Uint8Array(Buffer.from(await call(id, "read", path), "base64"));

        return resolved
          ? transfer("read", async () => (await get(id)).readFile(resolved), fallback)
          : fallback();
      }),
    write: (id, path, data, options) =>
      safe(id, async () => {
        const resolved = nativePath(await get(id), path);
        const mode = options?.mode;

        const fallback = async () => {
          await call(id, "write", path, data, mode === undefined ? "" : mode.toString(8));
        };

        // writeFile has no mode; the streaming write sets it on the file it writes.
        const native = async () => {
          const box = await get(id);

          if (mode === undefined) return box.writeFile(resolved ?? path, data);
          await box.writeFileStream(resolved ?? path, new Blob([new Uint8Array(data)]).stream(), {
            mode,
            truncate: true,
          });
        };

        if (resolved) await transfer("write", native, fallback, writeTimeoutMs(data));
        else await fallback();
      }),
    mkdir: async (id, path) => {
      if (["/", "/workspace"].includes(posix.normalize(path))) invalidateWorkspace(await get(id));

      try {
        await call(id, "mkdir", path);
      } finally {
        if (["/", "/workspace"].includes(posix.normalize(path))) invalidateWorkspace(await get(id));
      }
    },
    remove: async (id, path, options) => {
      // Any removed symlink may be part of the workspace resolution chain.
      invalidateWorkspace(await get(id));

      try {
        await call(id, "remove", path, undefined, String(options.recursive));
      } finally {
        invalidateWorkspace(await get(id));
      }
    },
    stat: (id, path) =>
      inspect(
        id,
        path,
        async (box, resolved) => nativeInfo(path, await box.fs.stat(resolved)),
        async () => {
          const value: unknown = JSON.parse(await call(id, "stat", path));

          if (!isFileInfo(value)) throw failure("Invalid file metadata");

          return fileInfo(value);
        },
      ),
    list: (id, path) =>
      inspect(
        id,
        path,
        async (box, resolved) =>
          (await box.fs.list(resolved, { includeHidden: true })).map((entry) =>
            nativeInfo(posix.join(path, posix.basename(entry.path)), entry),
          ),
        async () => {
          const value: unknown = JSON.parse(await call(id, "list", path));

          if (!Array.isArray(value)) throw failure("Invalid file listing");

          return value.map((item) => {
            if (!isFileInfo(item)) throw failure("Invalid file metadata");

            return fileInfo(item);
          });
        },
      ),
  };
}
