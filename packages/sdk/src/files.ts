import { posix, resolve, relative } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as local } from "node:fs";
import type { Provider, FileEvent, FileInfo, WriteOptions } from "./provider.js";
import { SandboxError, invalid, isNotFound, type ErrorCode, type Redactor } from "./errors.js";
import type { FileOperation } from "./events.js";
import { neverSent } from "./http.js";
import { pathOf, defaults } from "./run.js";
import { quote } from "./shared/shell.js";
import { isObject, isString } from "./shared/narrow.js";

export type { FileEvent };

export interface FileDiff {
  added: string[];
  modified: string[];
  removed: string[];
  patch: string;
}

export interface CopyOptions {
  /** Copy directories recursively. Required when `source` is a directory. Default: `false`. */
  recursive?: boolean;
  /** Replace an existing target path. Default: `true`. */
  overwrite?: boolean;
}

export interface MoveOptions {
  /** Replace an existing target path. Default: `true`. */
  overwrite?: boolean;
}

export interface Files {
  read(path: string): Promise<string>;
  read(path: string, options: { as: "bytes" }): Promise<Uint8Array>;
  write(path: string, data: string | Uint8Array, options?: WriteOptions): Promise<void>;
  write(files: Record<string, string | Uint8Array>, options?: WriteOptions): Promise<void>;
  /** Append bytes or UTF-8 text to a file, creating it and missing parent directories if needed. */
  append(path: string, data: string | Uint8Array, options?: WriteOptions): Promise<void>;
  edit(path: string, edit: { find: string; replace: string }): Promise<void>;
  /** Copy a file, or a directory with `{ recursive: true }`. Rejects symlinks. */
  copy(source: string, target: string, options?: CopyOptions): Promise<void>;
  /** Move or rename a file or directory. Rejects symlinks and overlapping trees. */
  move(source: string, target: string, options?: MoveOptions): Promise<void>;
  /** Change POSIX permission bits (0 to 0o7777) on a file or directory. Rejects symlinks. */
  chmod(path: string, mode: number): Promise<void>;
  list(path?: string, options?: { recursive?: boolean; glob?: string }): Promise<FileInfo[]>;
  stat(path: string): Promise<FileInfo>;
  exists(path: string): Promise<boolean>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  upload(source: string, target: string, options?: { ignore?: string[] }): Promise<void>;
  download(source: string, target: string): Promise<void>;
  search(
    query: string,
    options?: { path?: string; glob?: string; maxMatches?: number },
  ): Promise<{ path: string; line: number; text: string }[]>;
  watch(
    path: string,
    callback: (event: FileEvent) => void,
    options?: { recursive?: boolean; intervalMs?: number; onError?: (error: SandboxError) => void },
  ): () => void;
  mark(name?: string): Promise<string>;
  changes(options?: { since?: string }): Promise<FileDiff>;
}

/** A unified diff hunk that replaces a whole file. undefined content means the file is absent. */
function wholeFilePatch(path: string, before: string | undefined, after: string | undefined) {
  const lines = (text: string | undefined) => (text ? text.replace(/\n$/, "").split("\n") : []);
  const oldLines = lines(before);
  const newLines = lines(after);

  const noNewline = (text: string | undefined, count: number) =>
    count && !text?.endsWith("\n") ? "\\ No newline at end of file\n" : "";

  return [
    `--- ${before === undefined ? "/dev/null" : `a/${path}`}\n`,
    `+++ ${after === undefined ? "/dev/null" : `b/${path}`}\n`,
    `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +${newLines.length ? 1 : 0},${newLines.length} @@\n`,
    ...oldLines.map((line) => `-${line}\n`),
    noNewline(before, oldLines.length),
    ...newLines.map((line) => `+${line}\n`),
    noNewline(after, newLines.length),
  ].join("");
}

/** @internal Remove a file; one that is already gone is not an error. Some adapters report
 * a missing path as a generic provider error, so a stat confirms that case. */
export async function removeIfPresent(files: Pick<Files, "remove" | "exists">, path: string) {
  try {
    await files.remove(path);
  } catch (error) {
    if (isNotFound(error)) return;

    if (error instanceof SandboxError && error.code === "provider" && !(await files.exists(path)))
      return;
    throw error;
  }
}

/** Whether a write argument is file content rather than write options. */
function isContent(
  value: string | Uint8Array | WriteOptions | undefined,
): value is string | Uint8Array {
  return isString(value) || value instanceof Uint8Array;
}

const globParts = (glob: string) => glob.split(/(\*\*\/|\*\*|\*|\?)/);

export function globMatch(path: string, glob: string) {
  const pattern = globParts(glob)
    .map((part) =>
      part === "**/"
        ? "(?:.*/)?"
        : part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part === "?"
              ? "."
              : part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"),
    )
    .join("");

  return (
    new RegExp(`^${pattern}$`).test(path) ||
    (!glob.includes("/") && new RegExp(`^${pattern}$`).test(posix.basename(path)))
  );
}

// The same pattern for Python's re.fullmatch over UTF-16 code units: `.` excludes JS line terminators and every literal is a \u escape.
function pythonGlob(glob: string) {
  const any = "[^\\n\\r\\u2028\\u2029]";

  const literal = (text: string) =>
    Array.from(
      { length: text.length },
      (_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join("");

  return globParts(glob)
    .map((part) =>
      part === "**/"
        ? `(?:${any}*/)?`
        : part === "**"
          ? `${any}*`
          : part === "*"
            ? "[^/]*"
            : part === "?"
              ? any
              : literal(part),
    )
    .join("");
}

// Guest scripts are fixed source: every caller value (paths, globs, limits, user text) arrives as one
// JSON object in the environment, never in the command or argv. Environment values travel with the exec
// request, while stdin costs extra round trips on E2B and Upstash; input over 32 KiB goes on stdin, since
// one variable must stay under the kernel's 128 KiB limit. Exit 70 means "use the RPC path": it is raised
// before any change, so the fallback reproduces each provider's own errors exactly.
// edit: read and count matches, then write the way the adapter's own write does. "in-place" rewrites the
// same inode (owner, mode and links stay); if that write fails, the original bytes go back before exit 70,
// and 71 means they could not. "replace" writes a sibling temp file with the original owner and mode and
// renames it over the target; hard-linked files stay in place (70). Symlinks resolve to their target.
const editScript = `import json,os,stat,sys
try:
 a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read());p=os.path.realpath(a["path"]);f=a["find"].encode();r=a["replace"].encode();w=a["write"]
 s=os.stat(p)
 if not stat.S_ISREG(s.st_mode) or (w!="in-place" and s.st_nlink>1):sys.exit(70)
 with open(p,"rb") as h:d=h.read()
except Exception:sys.exit(70)
m=[];n=1;q=0;i=d.find(f)
while i>=0:n+=d.count(b"\\n",q,i);q=i;m.append(n);i=d.find(f,i+1)
if len(m)!=1:print(" ".join(map(str,m)));sys.exit(3)
i=d.find(f);o=d[:i]+r+d[i+len(f):]
def put(fd,b):
 os.lseek(fd,0,0);v=memoryview(b)
 while v:v=v[os.write(fd,v):]
 os.ftruncate(fd,len(b))
if w=="in-place":
 try:fd=os.open(p,os.O_WRONLY)
 except Exception:sys.exit(70)
 try:put(fd,o)
 except Exception:
  try:put(fd,d)
  except Exception:sys.exit(71)
  sys.exit(70)
 sys.exit(0)
t="%s/.sdk-edit.%s"%(os.path.dirname(p),os.urandom(12).hex())
try:fd=os.open(t,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
except Exception:sys.exit(70)
try:
 with os.fdopen(fd,"wb") as h:h.write(o)
 if (s.st_uid,s.st_gid)!=(os.geteuid(),os.getegid()):os.chown(t,s.st_uid,s.st_gid)
 os.chmod(t,stat.S_IMODE(s.st_mode));os.rename(t,p)
except Exception:
 os.unlink(t);sys.exit(70)`;

// search: list the whole tree first in the adapter's list order (lstat types, like the RPC walk), then
// read regular files in that order and print [path, line, base64 line] for each line holding the query
// bytes, up to the limit. The glob arrives as a regular expression in the input and is only compiled.
const searchScript = `import base64,json,os,re,stat,sys
def u(s):
 if all(c<="\\uffff" for c in s):return s
 b=s.encode("utf-16-le","surrogatepass");return "".join(chr(int.from_bytes(b[i:i+2],"little")) for i in range(0,len(b),2))
files=[]
def walk(d,rel):
 names=os.listdir(d)
 for b in sorted(names) if order=="name" else names:
  p=os.path.join(d,b);s=os.lstat(p);name=b.decode("utf-8","replace");r=rel+name
  if stat.S_ISREG(s.st_mode) and (g is None or g.fullmatch(u(r)) or (base and g.fullmatch(u(name)))):files.append((p,os.path.join(root,r)))
  elif stat.S_ISDIR(s.st_mode):walk(p,r+"/")
try:
 a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read())
 root=a["root"];q=a["query"].encode();g=re.compile(a["pattern"]) if a["pattern"] else None;base=a["base"]is True;mx=int(a["max"]);order=a["order"]
 walk(os.fsencode(root),"");n=0
 for p,shown in files:
  with open(p,"rb") as h:lines=h.read().split(b"\\n")
  for i,line in enumerate(lines):
   if q in line:
    print(json.dumps([shown,i+1,base64.b64encode(line).decode()]));n+=1
    if n>=mx:sys.exit(0)
except Exception:sys.exit(70)`;

const gitObjectId = /^[0-9a-f]{40,64}$/;

/** A Node system error, such as `ENOENT` from `fs` or `child_process`. */
function hasErrno(error: unknown, ...codes: string[]): error is { code: string } {
  return isObject(error) && "code" in error && isString(error.code) && codes.includes(error.code);
}

/**
 * Runs a host filesystem call for upload or download. A missing path becomes `file_not_found`
 * and a permission failure becomes `auth`, instead of a raw Node error the core reports as `provider`.
 */
async function onHost<T>(path: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (hasErrno(error, "ENOENT", "ENOTDIR"))
      throw new SandboxError(`Local path not found. ${path} does not exist on this machine.`, {
        code: "file_not_found",
        hint: "Check the local path. Relative local paths resolve against the current directory.",
      });

    if (hasErrno(error, "EACCES", "EPERM"))
      throw new SandboxError(`Local path access denied. This process cannot use ${path}.`, {
        code: "auth",
        hint: "Check the local path's permissions for the user running this process.",
      });

    throw error;
  }
}

// Text the guest compares as UTF-8 bytes must decode to itself: no lone surrogates, BOM or replacement character.
const byteExact = (text: string) => !/\p{Cs}|[\uFEFF\uFFFD]/u.test(text);

// A path with a lone surrogate names different bytes in the guest than through the RPC path.
const wellFormed = (text: string) => !/\p{Cs}/u.test(text);

/** The one command a guest script runs as. It holds no caller value. */
const python = (script: string) => `python3 -I -S -c ${quote(script)}`;

/** Edit input: the target, the exact text and the adapter's write semantics. */
interface EditInput {
  path: string;
  find: string;
  replace: string;
  write: "in-place" | "replace";
}

/** Search input: `pattern` is the glob as a Python regular expression, empty for none. */
interface SearchInput {
  root: string;
  query: string;
  pattern: string;
  base: boolean;
  max: number;
  order: "name" | "directory";
}

interface AppendInput {
  path: string;
  dataB64: string;
  mode?: number;
}

interface CopyInput {
  src: string;
  dest: string;
  recursive: boolean;
  overwrite: boolean;
}

interface MoveInput {
  src: string;
  dest: string;
  overwrite: boolean;
}

interface ChmodInput {
  path: string;
  mode: number;
}

type GuestInput = EditInput | SearchInput | AppendInput | CopyInput | MoveInput | ChmodInput;

// Shared dir_fd + O_NOFOLLOW POSIX helpers embedded into guest mutation scripts.
const pyDirFd = `NOFOLLOW=getattr(os,"O_NOFOLLOW",0)
ODIR=getattr(os,"O_DIRECTORY",0)
def open_parent(path,create=False):
 parts=[x for x in path.split("/") if x]
 if not parts:sys.exit(5)
 fd=os.open("/",os.O_RDONLY|ODIR)
 try:
  for part in parts[:-1]:
   try:
    nxt=os.open(part,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=fd)
   except OSError as e:
    if e.errno==errno.ENOENT and create:
     try:os.mkdir(part,0o777,dir_fd=fd)
     except FileExistsError:pass
     try:nxt=os.open(part,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=fd)
     except OSError as e2:
      if e2.errno==errno.ELOOP:sys.exit(4)
      if e2.errno==errno.ENOTDIR:
       try:
        st=os.lstat(part,dir_fd=fd)
        sys.exit(4 if stat.S_ISLNK(st.st_mode) else 5)
       except FileNotFoundError:sys.exit(2)
      raise
    elif e.errno==errno.ELOOP:sys.exit(4)
    elif e.errno==errno.ENOTDIR:
     try:
      st=os.lstat(part,dir_fd=fd)
      sys.exit(4 if stat.S_ISLNK(st.st_mode) else 5)
     except FileNotFoundError:sys.exit(2)
    elif e.errno==errno.ENOENT:sys.exit(2)
    else:raise
   os.close(fd);fd=nxt
  return fd,parts[-1]
 except BaseException:
  os.close(fd);raise
def rename_noreplace(sfd,sname,dfd,dname):
 import ctypes
 libc=ctypes.CDLL(None,use_errno=True)
 fn=getattr(libc,"renameat2",None)
 if fn is None:raise OSError(errno.ENOSYS,"no renameat2")
 fn.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
 fn.restype=ctypes.c_int
 rc=fn(sfd,os.fsencode(sname),dfd,os.fsencode(dname),1)
 if rc!=0:
  err=ctypes.get_errno()
  raise OSError(err,os.strerror(err))
def validate_tree_fd(dfd):
 for name in os.listdir(dfd):
  st=os.lstat(name,dir_fd=dfd)
  if stat.S_ISLNK(st.st_mode):sys.exit(4)
  if stat.S_ISDIR(st.st_mode):
   sub=os.open(name,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dfd)
   try:validate_tree_fd(sub)
   finally:os.close(sub)
  elif not stat.S_ISREG(st.st_mode):sys.exit(5)
def rmtree_fd(pfd,name):
 st=os.lstat(name,dir_fd=pfd)
 if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
  sub=os.open(name,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=pfd)
  try:
   # Ensure owner write/exec bits on directories being removed so read-only (e.g. 0555) trees delete cleanly.
   try:os.fchmod(sub,stat.S_IMODE(st.st_mode)|0o700)
   except OSError:pass
   for child in os.listdir(sub):rmtree_fd(sub,child)
  finally:os.close(sub)
  os.rmdir(name,dir_fd=pfd)
 else:
  os.unlink(name,dir_fd=pfd)
def copy_file_fd(spfd,sname,dpfd,dname,ow,mark_mutated):
 try:sfd=os.open(sname,os.O_RDONLY|NOFOLLOW,dir_fd=spfd)
 except OSError as e:
  if e.errno==errno.ELOOP:sys.exit(4)
  if e.errno==errno.ENOENT:sys.exit(2)
  raise
 try:
  sst=os.fstat(sfd)
  if not stat.S_ISREG(sst.st_mode):sys.exit(5)
  tmp=".sdk-cp.%s"%(os.urandom(12).hex())
  ofd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|NOFOLLOW,0o600,dir_fd=dpfd)
  try:
   try:
    while True:
     b=os.read(sfd,65536)
     if not b:break
     v=memoryview(b)
     while v:v=v[os.write(ofd,v):]
    os.fchmod(ofd,stat.S_IMODE(sst.st_mode))
   finally:os.close(ofd)
   if ow:
    try:
     dst=os.lstat(dname,dir_fd=dpfd)
     if stat.S_ISLNK(dst.st_mode):sys.exit(4)
     if not stat.S_ISREG(dst.st_mode):sys.exit(7)
    except FileNotFoundError:pass
    mark_mutated()
    os.replace(tmp,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
   else:
    mark_mutated()
    try:
     os.link(tmp,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
     os.unlink(tmp,dir_fd=dpfd)
    except FileExistsError:
     try:os.unlink(tmp,dir_fd=dpfd)
     except Exception:pass
     sys.exit(6)
    except OSError as le:
     if le.errno in (errno.EPERM,errno.EOPNOTSUPP,errno.EXDEV,errno.ENOSYS):
      try:rename_noreplace(dpfd,tmp,dpfd,dname)
      except FileExistsError:
       try:os.unlink(tmp,dir_fd=dpfd)
       except Exception:pass
       sys.exit(6)
     else:raise
  except BaseException:
   try:os.unlink(tmp,dir_fd=dpfd)
   except Exception:pass
   raise
 finally:os.close(sfd)
def copy_dir_contents_fd(sfd,dfd,mark_mutated):
 for name in os.listdir(sfd):
  st=os.lstat(name,dir_fd=sfd)
  if stat.S_ISLNK(st.st_mode):sys.exit(4)
  if stat.S_ISDIR(st.st_mode):
   os.mkdir(name,0o700,dir_fd=dfd)
   sub_s=os.open(name,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=sfd)
   sub_d=os.open(name,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dfd)
   try:
    copy_dir_contents_fd(sub_s,sub_d,mark_mutated)
    os.fchmod(sub_d,stat.S_IMODE(st.st_mode))
   finally:
    os.close(sub_s);os.close(sub_d)
  elif stat.S_ISREG(st.st_mode):
   copy_file_fd(sfd,name,dfd,name,True,mark_mutated)
  else:sys.exit(5)`;

// Atomic POSIX append: dir_fd + O_NOFOLLOW + O_APPEND | O_CREAT, rejecting symlinks and non-regular files.
// Exit codes: 0 ok, 4 symlink, 5 not regular file, 70 safe fallback before mutation, 72 error after mutation.
const appendScript = `import base64,errno,json,os,stat,sys
${pyDirFd}
mutated=False
try:
 try:
  a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read())
  p=a["path"];data=base64.b64decode(a["dataB64"]);mode=a.get("mode")
 except Exception:sys.exit(70)
 pfd,leaf=open_parent(p,create=True)
 try:
  try:
   st=os.lstat(leaf,dir_fd=pfd)
   if stat.S_ISLNK(st.st_mode):sys.exit(4)
   if not stat.S_ISREG(st.st_mode):sys.exit(5)
  except FileNotFoundError:pass
  flags=os.O_WRONLY|os.O_CREAT|os.O_APPEND|NOFOLLOW
  try:fd=os.open(leaf,flags,mode if mode is not None else 0o666,dir_fd=pfd)
  except OSError as e:
   if e.errno==errno.ELOOP:sys.exit(4)
   if e.errno==errno.EISDIR:sys.exit(5)
   sys.exit(70)
  try:
   fst=os.fstat(fd)
   if not stat.S_ISREG(fst.st_mode):sys.exit(5)
   if mode is not None and ((stat.S_IMODE(fst.st_mode)&~mode)&0o777):
    os.fchmod(fd,(stat.S_IMODE(fst.st_mode)&mode&0o777)|0o200)
   mutated=True
   v=memoryview(data)
   while v:v=v[os.write(fd,v):]
   # Apply fchmod after write so Linux does not strip requested setuid/setgid bits on write.
   if mode is not None:os.fchmod(fd,mode)
  finally:os.close(fd)
 finally:os.close(pfd)
except SystemExit:raise
except Exception:sys.exit(72 if mutated else 70)`;

// Atomic guest copy: dir_fd + O_NOFOLLOW, preserves modes, replaces target directory cleanly, atomic overwrite:false.
// Exit codes: 0 ok, 2 missing src, 4 symlink, 5 special, 6 exists (!overwrite), 7 type mismatch, 8 dir needs recursive, 9 overlap, 70 fallback, 72 error after mutation.
const copyScript = `import errno,json,os,stat,sys
${pyDirFd}
mutated=False
def mark():
 global mutated
 mutated=True
try:
 try:
  a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read())
  src=a["src"];dest=a["dest"];rec=bool(a["recursive"]);ow=bool(a["overwrite"])
 except Exception:sys.exit(70)
 spfd,sname=open_parent(src,create=False)
 try:
  try:sst=os.lstat(sname,dir_fd=spfd)
  except FileNotFoundError:sys.exit(2)
  if stat.S_ISLNK(sst.st_mode):sys.exit(4)
  if not (stat.S_ISREG(sst.st_mode) or stat.S_ISDIR(sst.st_mode)):sys.exit(5)
  if stat.S_ISDIR(sst.st_mode):
   if not rec:sys.exit(8)
   if src==dest:
    if not ow:sys.exit(6)
    sfd=os.open(sname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=spfd)
    try:validate_tree_fd(sfd)
    finally:os.close(sfd)
    sys.exit(0)
   if dest.startswith(src.rstrip("/")+"/") or src.startswith(dest.rstrip("/")+"/"):sys.exit(9)
  else:
   if src==dest:
    if not ow:sys.exit(6)
    sys.exit(0)
  dpfd,dname=open_parent(dest,create=True)
  try:
   try:dst=os.lstat(dname,dir_fd=dpfd)
   except FileNotFoundError:dst=None
   if dst is not None:
    if stat.S_ISLNK(dst.st_mode):sys.exit(4)
    if not ow:sys.exit(6)
    if stat.S_IFMT(sst.st_mode)!=stat.S_IFMT(dst.st_mode):sys.exit(7)
   if stat.S_ISREG(sst.st_mode):
    copy_file_fd(spfd,sname,dpfd,dname,ow,mark)
    sys.exit(0)
   sfd=os.open(sname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=spfd)
   try:
    validate_tree_fd(sfd)
    if dst is not None:
     dfd_check=os.open(dname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dpfd)
     try:validate_tree_fd(dfd_check)
     finally:os.close(dfd_check)
    tmp=".sdk-cp.%s"%(os.urandom(12).hex())
    os.mkdir(tmp,0o700,dir_fd=dpfd)
    tfd=os.open(tmp,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dpfd)
    try:
     copy_dir_contents_fd(sfd,tfd,lambda:None)
     os.fchmod(tfd,stat.S_IMODE(sst.st_mode))
    except BaseException:
     os.close(tfd)
     try:rmtree_fd(dpfd,tmp)
     except Exception:pass
     raise
    os.close(tfd)
    if not ow:
     mark()
     try:rename_noreplace(dpfd,tmp,dpfd,dname)
     except FileExistsError:
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      sys.exit(6)
     except OSError as e:
      if e.errno in (errno.ENOSYS,errno.EINVAL,errno.EOPNOTSUPP):
       try:rmtree_fd(dpfd,tmp)
       except Exception:pass
       # Atomic no-replace directory creation without renameat2: mkdir fails atomically on EEXIST.
       try:os.mkdir(dname,0o700,dir_fd=dpfd)
       except FileExistsError:sys.exit(6)
       dfd_new=os.open(dname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dpfd)
       try:
        copy_dir_contents_fd(sfd,dfd_new,mark)
        os.fchmod(dfd_new,stat.S_IMODE(sst.st_mode))
       finally:os.close(dfd_new)
      else:
       try:rmtree_fd(dpfd,tmp)
       except Exception:pass
       raise
    else:
     bak=None
     mark()
     try:
      if dst is not None:
       bak=".sdk-bak.%s"%(os.urandom(12).hex())
       os.replace(dname,bak,src_dir_fd=dpfd,dst_dir_fd=dpfd)
      os.replace(tmp,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
     except BaseException:
      if bak is not None:
       try:os.replace(bak,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
       except Exception:pass
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      raise
     if bak is not None:
      try:rmtree_fd(dpfd,bak)
      except Exception:sys.exit(73)
   finally:os.close(sfd)
  finally:os.close(dpfd)
 finally:os.close(spfd)
except SystemExit:raise
except Exception:sys.exit(72 if mutated else 70)`;

// Atomic guest move: dir_fd + O_NOFOLLOW, rejects nested symlinks, atomic overwrite:false via renameat2/link, staged EXDEV fallback.
// Exit codes: 0 ok, 2 missing src, 4 symlink, 5 special, 6 exists (!overwrite), 7 type mismatch, 9 overlap, 70 fallback, 71 copied but failed to remove src, 72 error after mutation.
const moveScript = `import errno,json,os,stat,sys
${pyDirFd}
mutated=False
def mark():
 global mutated
 mutated=True
try:
 try:
  a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read())
  src=a["src"];dest=a["dest"];ow=bool(a["overwrite"])
 except Exception:sys.exit(70)
 spfd,sname=open_parent(src,create=False)
 try:
  try:sst=os.lstat(sname,dir_fd=spfd)
  except FileNotFoundError:sys.exit(2)
  if stat.S_ISLNK(sst.st_mode):sys.exit(4)
  if not (stat.S_ISREG(sst.st_mode) or stat.S_ISDIR(sst.st_mode)):sys.exit(5)
  if stat.S_ISDIR(sst.st_mode):
   sfd_chk=os.open(sname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=spfd)
   try:validate_tree_fd(sfd_chk)
   finally:os.close(sfd_chk)
   if src==dest:
    if not ow:sys.exit(6)
    sys.exit(0)
   if dest.startswith(src.rstrip("/")+"/") or src.startswith(dest.rstrip("/")+"/"):sys.exit(9)
  else:
   if src==dest:
    if not ow:sys.exit(6)
    sys.exit(0)
  dpfd,dname=open_parent(dest,create=True)
  try:
   try:dst=os.lstat(dname,dir_fd=dpfd)
   except FileNotFoundError:dst=None
   if dst is not None:
    if stat.S_ISLNK(dst.st_mode):sys.exit(4)
    if not ow:sys.exit(6)
    if stat.S_IFMT(sst.st_mode)!=stat.S_IFMT(dst.st_mode):sys.exit(7)
    if stat.S_ISDIR(dst.st_mode):
     dfd_chk=os.open(dname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dpfd)
     try:validate_tree_fd(dfd_chk)
     finally:os.close(dfd_chk)
   bak=None
   exdev=False
   try:
    if not ow:
     mark()
     try:rename_noreplace(spfd,sname,dpfd,dname)
     except FileExistsError:sys.exit(6)
     except OSError as e:
      if e.errno==errno.EXDEV:exdev=True
      elif e.errno in (errno.ENOSYS,errno.EINVAL,errno.EOPNOTSUPP):
       if stat.S_ISREG(sst.st_mode):
        try:
         os.link(sname,dname,src_dir_fd=spfd,dst_dir_fd=dpfd,follow_symlinks=False)
        except FileExistsError:sys.exit(6)
        except OSError as le:
         if le.errno==errno.EXDEV:exdev=True
         else:raise
        if not exdev:
         try:os.unlink(sname,dir_fd=spfd)
         except Exception:sys.exit(71)
       else:
        sys.exit(10)
      else:raise
    else:
     mark()
     if dst is not None and stat.S_ISREG(sst.st_mode) and sst.st_dev==dst.st_dev and sst.st_ino==dst.st_ino:
      # Hard links to the same inode: rename() is a POSIX no-op, so unlink source name.
      os.unlink(sname,dir_fd=spfd)
     else:
      if dst is not None and stat.S_ISDIR(dst.st_mode):
       bak=".sdk-mv.%s"%(os.urandom(12).hex())
       os.replace(dname,bak,src_dir_fd=dpfd,dst_dir_fd=dpfd)
      os.replace(sname,dname,src_dir_fd=spfd,dst_dir_fd=dpfd)
      if bak is not None:
       try:rmtree_fd(dpfd,bak)
       except Exception:sys.exit(73)
    if not exdev:sys.exit(0)
   except OSError as e:
    if bak is not None:
     try:
      os.lstat(dname,dir_fd=dpfd)
     except FileNotFoundError:
      try:os.replace(bak,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd);bak=None
      except Exception:pass
    if e.errno!=errno.EXDEV:raise
    exdev=True
   if stat.S_ISREG(sst.st_mode):
    copy_file_fd(spfd,sname,dpfd,dname,ow,mark)
    try:os.unlink(sname,dir_fd=spfd)
    except Exception:sys.exit(71)
   else:
    sfd=os.open(sname,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=spfd)
    tmp=".sdk-mv.%s"%(os.urandom(12).hex())
    try:
     os.mkdir(tmp,0o700,dir_fd=dpfd)
     tfd=os.open(tmp,os.O_RDONLY|ODIR|NOFOLLOW,dir_fd=dpfd)
     try:
      copy_dir_contents_fd(sfd,tfd,lambda:None)
      os.fchmod(tfd,stat.S_IMODE(sst.st_mode))
     except BaseException:
      os.close(tfd)
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      raise
     os.close(tfd)
    finally:os.close(sfd)
    if not ow:
     mark()
     try:rename_noreplace(dpfd,tmp,dpfd,dname)
     except FileExistsError:
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      sys.exit(6)
     except OSError as e:
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      if e.errno in (errno.ENOSYS,errno.EINVAL,errno.EOPNOTSUPP):sys.exit(10)
      raise
    else:
     bak2=None
     mark()
     try:
      if dst is not None:
       bak2=".sdk-bak.%s"%(os.urandom(12).hex())
       os.replace(dname,bak2,src_dir_fd=dpfd,dst_dir_fd=dpfd)
      os.replace(tmp,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
     except BaseException:
      if bak2 is not None:
       try:os.replace(bak2,dname,src_dir_fd=dpfd,dst_dir_fd=dpfd)
       except Exception:pass
      try:rmtree_fd(dpfd,tmp)
      except Exception:pass
      raise
     if bak2 is not None:
      try:rmtree_fd(dpfd,bak2)
      except Exception:sys.exit(73)
    try:rmtree_fd(spfd,sname)
    except Exception:sys.exit(71)
  finally:os.close(dpfd)
 finally:os.close(spfd)
except SystemExit:raise
except Exception:sys.exit(72 if mutated else 70)`;

// Atomic guest chmod: dir_fd + O_NOFOLLOW + fchmod (sets exact 12-bit mode, clears special bits).
// Exit codes: 0 ok, 2 missing, 4 symlink, 5 invalid parent, 70 fallback before mutation, 72 error after mutation.
const chmodScript = `import errno,json,os,stat,sys
${pyDirFd}
mutated=False
try:
 try:
  a=json.loads(os.environ.get("SANDBOX_SDK_INPUT") or sys.stdin.buffer.read())
  p=a["path"];mode=int(a["mode"])
 except Exception:sys.exit(70)
 pfd,leaf=open_parent(p,create=False)
 try:
  try:
   fd=os.open(leaf,os.O_RDONLY|NOFOLLOW|getattr(os,"O_NONBLOCK",0),dir_fd=pfd)
  except OSError as e:
   if e.errno==errno.ELOOP:sys.exit(4)
   if e.errno==errno.ENOENT:sys.exit(2)
   if e.errno==errno.EACCES:
    opath=getattr(os,"O_PATH",0)
    if opath:
     fd2=os.open(leaf,opath|NOFOLLOW,dir_fd=pfd)
     try:
      st2=os.fstat(fd2)
      if stat.S_ISLNK(st2.st_mode):sys.exit(4)
      mutated=True
      os.chmod("/proc/self/fd/%d"%fd2,mode)
      sys.exit(0)
     finally:os.close(fd2)
    sys.exit(70)
   raise
  try:
   mutated=True
   os.fchmod(fd,mode)
  finally:os.close(fd)
 finally:os.close(pfd)
except SystemExit:raise
except Exception:sys.exit(72 if mutated else 70)`;

function validateMode(mode: number) {
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o7777)
    invalid("mode must be an integer from 0 to 0o7777, such as 0o600");
}

function isSameOrInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const prefix = parent === "/" ? "/" : `${parent}/`;

  return child.startsWith(prefix);
}

// Refusals an adapter reports before anything starts in the guest.
const refusedCodes = new Set<ErrorCode>([
  "auth",
  "invalid_argument",
  "unsupported",
  "quota",
  "not_found",
]);

/** Whether an exec rejection proves the command never started: refused up front, or never sent. */
const neverRan = (cause: unknown) =>
  neverSent(cause) || (cause instanceof SandboxError && refusedCodes.has(cause.code));

const editFailed = (path: string, lines: number[]) =>
  new SandboxError(
    `Edit failed at ${path}. ${lines.length ? `Matches on lines ${lines.join(", ")}` : "Text not found"}. Supply a unique exact match.`,
    { code: lines.length ? "edit_not_unique" : "edit_not_found" },
  );

/** One guest search row: the shown path, its 1-based line, and the line's bytes in base64. */
function isSearchRow(value: unknown): value is [string, number, string] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    isString(value[0]) &&
    Number.isSafeInteger(value[1]) &&
    isString(value[2])
  );
}

// Ranged reads behind each SDK Files object. The public read has no range, so agent tools reach it here.
const boundedReads = new WeakMap<Files, (path: string, maxBytes: number) => Promise<Uint8Array>>();

/** @internal Read at most `maxBytes + 1` bytes when the adapter has ranged reads, so a caller can
 * refuse an oversized file without downloading all of it. Without them, read the whole file. */
export function readAtMost(files: Files, path: string, maxBytes: number) {
  const bounded = boundedReads.get(files);

  return bounded ? bounded(path, maxBytes) : files.read(path, { as: "bytes" });
}

export type FileObserver = <T>(
  operation: FileOperation,
  path: string | undefined,
  action: () => Promise<T>,
) => Promise<T>;

/** `guard` throws synchronously when the handle is closed; `ready` resolves once the handle may touch the sandbox (secret recovery). */
export function makeFiles(
  provider: Provider,
  id: string,
  redactor: Redactor,
  guard: () => void = () => {},
  ready: () => Promise<void> = async () => {},
  observe?: FileObserver,
): Files & Disposable {
  const fs = provider.files;
  const watchers = new Set<() => void>();
  const execHost = promisify(execFile);

  // Directory transfers shell out to the host's tar; a missing binary or local permission denial
  // is a host problem, not a provider failure.
  const hostExec = async (
    file: string,
    args: readonly string[],
    options?: { timeout?: number },
  ) => {
    try {
      return await execHost(file, args, {
        ...options,
        env: { ...process.env, LC_ALL: "C" },
      });
    } catch (error) {
      if (hasErrno(error, "ENOENT"))
        throw new SandboxError(
          `Directory transfer failed. ${file} is not installed on this machine.`,
          {
            code: "unsupported",
            hint: `Install ${file} on the host, or transfer single files.`,
          },
        );

      const stderr = isObject(error) && "stderr" in error ? String(error.stderr) : "";

      if (
        hasErrno(error, "EACCES", "EPERM") ||
        /permission denied|operation not permitted/i.test(stderr)
      )
        throw new SandboxError(
          `Directory transfer failed. Local permission denied while running ${file}.`,
          {
            code: "auth",
            hint: "Check local permissions on the source and target paths.",
          },
        );

      throw error;
    }
  };

  async function remote(command: string) {
    const result = await provider.exec(id, {
      command,
      cwd: "/workspace",
      env: defaults,
      timeoutMs: 120_000,
      onChunk() {},
    });

    if (result.exitCode !== 0)
      throw new SandboxError(
        "File transfer failed. The remote archive command failed. Ensure tar is installed and paths are accessible.",
        { code: "provider" },
      );
  }

  // One guest round trip. A guest without python3 (126/127) uses the RPC paths from then on; any
  // other failure before the guest commits a change falls back for this call only.
  let guestPython = provider.name !== "memory";

  // A stopped guest mutation may already have committed, so only read-only calls fall back after one.
  async function guest(
    script: string,
    value: GuestInput,
    mutates: boolean,
    label = "File edit",
  ): Promise<{ exitCode: number; stdout: string }> {
    if (!guestPython) return { exitCode: 70, stdout: "" };
    let stdout = "";
    const input = JSON.stringify(value);
    const inline = Buffer.byteLength(input) <= 32_768;
    const accepts = (await fs.guestInput?.(id)) ?? "stdin";

    if (accepts === "none" || (accepts === "env" && !inline)) return { exitCode: 70, stdout: "" };

    let result: Awaited<ReturnType<Provider["exec"]>>;

    try {
      result = await provider.exec(id, {
        command: python(script),
        cwd: "/",
        env: { ...defaults, SANDBOX_SDK_INPUT: inline ? input : "" },
        stdin: inline ? undefined : input,
        timeoutMs: 120_000,
        onChunk(chunk) {
          if (chunk.stream === "stdout") stdout += chunk.text;
        },
      });
    } catch (error) {
      // A mutation may have committed before a timeout, a cut stream or a lost answer, so a retry could apply it twice.
      if (!mutates || neverRan(error)) throw error;
      throw new SandboxError(
        `${label} outcome unknown. The guest command may have run before the call failed. Read the file to check its state before retrying.`,
        {
          code: "outcome_unknown",
          provider: provider.name,
          sandboxId: id,
          cause: redactor.error(error, provider.name, id),
        },
      );
    }

    if (result.timedOut || result.exitCode === null || result.exitCode >= 128) {
      if (!mutates) return { exitCode: 70, stdout: "" };
      throw new SandboxError(
        `${label} outcome unknown. The guest command was stopped before it reported. Read the file to check its state before retrying.`,
        { code: "outcome_unknown" },
      );
    }

    if (result.exitCode === 126 || result.exitCode === 127) guestPython = false;

    return { exitCode: result.exitCode, stdout };
  }

  const safe = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      guard();
      await ready().finally(guard);

      return await action();
    } catch (error) {
      throw redactor.error(error, provider.name, id);
    }
  };

  const track = <T>(
    operation: FileOperation,
    path: string | undefined,
    action: () => Promise<T>,
  ) => (observe ? observe(operation, path, action) : action());

  const appendLocks = new Map<string, Promise<void>>();

  async function withAppendLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = appendLocks.get(key) ?? Promise.resolve();
    let release!: () => void;

    const current = new Promise<void>((resolve) => {
      release = resolve;
    });

    const tail = previous.then(() => current);
    appendLocks.set(key, tail);
    await previous;

    try {
      return await action();
    } finally {
      release();

      if (appendLocks.get(key) === tail) appendLocks.delete(key);
    }
  }

  const canGuestFallback = (exitCode: number) =>
    exitCode === 70 || exitCode === 126 || exitCode === 127;

  async function applyMode(paths: readonly string[], mode: number) {
    if (!paths.length) return;

    if (fs.chmod) {
      for (const target of paths) await fs.chmod(id, target, mode);

      return;
    }

    let result: Awaited<ReturnType<Provider["exec"]>>;
    // Five-digit octal (e.g. 00755) clears setuid/setgid/sticky bits on GNU chmod as well as setting rwx.
    const octal = `0${mode.toString(8).padStart(4, "0")}`;

    try {
      result = await provider.exec(id, {
        command: `chmod ${octal} -- ${paths.map(quote).join(" ")}`,
        cwd: "/workspace",
        env: defaults,
        timeoutMs: 30_000,
        onChunk() {},
      });
    } catch (error) {
      if (neverRan(error)) throw error;
      throw new SandboxError(
        "File mode outcome unknown. chmod may have run before the call failed. Inspect permissions before retrying.",
        { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
      );
    }

    if (result.timedOut || result.exitCode === null)
      throw new SandboxError(
        "File mode outcome unknown. chmod did not finish before the timeout. Inspect permissions before retrying.",
        { code: "outcome_unknown" },
      );

    if (result.exitCode === 127)
      throw new SandboxError("chmod unavailable. The sandbox image has no chmod command.", {
        code: "unsupported",
      });

    if (result.exitCode !== 0)
      throw new SandboxError(
        `File mode not applied. chmod exited with ${result.exitCode}. Check that the paths are writable and retry.`,
        { code: "provider" },
      );
  }

  async function statOptional(absPath: string): Promise<FileInfo | undefined> {
    try {
      return await fs.stat(id, absPath);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async function rejectSymlinkAncestors(absPath: string) {
    let current = "/";

    for (const part of absPath.split("/").filter(Boolean).slice(0, -1)) {
      current = posix.join(current, part);
      const info = await statOptional(current);

      if (!info) break;

      if (info.type === "symlink")
        invalid("Symlink path rejected. Use a regular path without symlink components");
    }
  }

  /** Maximum number of files and directories traversed or staged by the RPC copy/move fallback. */
  const maxRpcTreeEntries = 10_000;

  async function rejectSymlinkDescendants(rootDir: string, seen = { count: 0 }) {
    for (const entry of await fs.list(id, rootDir)) {
      seen.count++;

      if (seen.count > maxRpcTreeEntries) {
        throw new SandboxError(
          `Directory operation exceeds the ${maxRpcTreeEntries} entry RPC fallback limit at ${entry.path}. Use a provider with shell file operations or split the transfer.`,
          { code: "unsupported" },
        );
      }

      if (entry.type === "symlink")
        invalid("Symlink path rejected. Use regular files and directories without symlinks");

      if (entry.type === "directory") await rejectSymlinkDescendants(entry.path, seen);
    }
  }

  interface StagedTreeEntry {
    kind: "dir" | "file";
    dest: string;
    bytes?: Uint8Array;
    mode?: number;
  }

  const maxRpcBufferBytes = 64 * 1024 * 1024;

  /** Read a file in bounded range chunks up to `limit` bytes, failing on oversize or truncated reads. */
  async function readBoundedRpc(
    path: string,
    label: string,
    opLabel: string,
    knownSize: number | undefined,
    limit = maxRpcBufferBytes,
  ): Promise<Uint8Array> {
    if (knownSize !== undefined && knownSize > limit) {
      throw new SandboxError(
        `${opLabel} exceeds the 64 MiB RPC fallback limit at ${label}. Use a provider with shell file operations or split the transfer.`,
        { code: "unsupported" },
      );
    }

    const readRange = fs.readRange;

    if (!readRange) {
      throw new SandboxError(
        `${opLabel} on an RPC-only provider requires bounded range reads (files.readRange) to enforce the 64 MiB limit at ${label}.`,
        { code: "unsupported" },
      );
    }

    const chunks: Uint8Array[] = [];
    let offset = 0;

    while (offset <= limit) {
      const chunk = await readRange(id, path, { offset, length: limit + 1 - offset });

      if (chunk.length === 0) break;

      if (offset + chunk.length > limit) {
        throw new SandboxError(
          `${opLabel} exceeds the 64 MiB RPC fallback limit at ${label}. Use a provider with shell file operations or split the transfer.`,
          { code: "unsupported" },
        );
      }

      chunks.push(chunk);
      offset += chunk.length;
    }

    if (knownSize !== undefined && offset < knownSize) {
      throw new SandboxError(
        `${opLabel} read was truncated at ${label} (received ${offset} of ${knownSize} bytes).`,
        { code: "provider" },
      );
    }

    return chunks.length === 1 ? (chunks[0] ?? new Uint8Array(0)) : Buffer.concat(chunks, offset);
  }

  /**
   * Stage an RPC directory tree in memory before mutating destination, enforcing the 64 MiB and
   * entry-count bounds.
   */
  async function stageTreeRpc(src: string, dest: string): Promise<StagedTreeEntry[]> {
    const staged: StagedTreeEntry[] = [];
    let totalBytes = 0;

    async function collect(s: string, d: string) {
      for (const entry of await fs.list(id, s)) {
        if (staged.length >= maxRpcTreeEntries) {
          throw new SandboxError(
            `Directory operation exceeds the ${maxRpcTreeEntries} entry RPC fallback limit at ${entry.path}. Use a provider with shell file operations or split the transfer.`,
            { code: "unsupported" },
          );
        }

        const nextDest = posix.join(d, posix.basename(entry.path));

        if (entry.type === "symlink")
          invalid("Symlink path rejected. Use regular files and directories without symlinks");

        if (entry.type === "directory") {
          staged.push({ kind: "dir", dest: nextDest, mode: entry.mode });
          await collect(entry.path, nextDest);
        } else {
          const remaining = maxRpcBufferBytes - totalBytes;

          const bytes = await readBoundedRpc(
            entry.path,
            entry.path,
            "Directory operation",
            entry.size,
            remaining,
          );

          totalBytes += bytes.length;
          staged.push({ kind: "file", dest: nextDest, bytes, mode: entry.mode });
        }
      }
    }

    await collect(src, dest);

    return staged;
  }

  /**
   * Write a single file on the RPC fallback without exposing private source bytes at default permissions,
   * widening an existing private target before replacing its contents, failing on read-only modes (e.g. 0400),
   * or leaving overwritten destination bytes corrupted on error.
   */
  async function writeFileRpc(
    dest: string,
    targetLabel: string,
    opLabel: string,
    bytes: Uint8Array,
    srcMode: number | undefined,
    destStat: FileInfo | undefined,
  ) {
    const backup = destStat
      ? await readBoundedRpc(dest, targetLabel, opLabel, destStat.size)
      : undefined;

    const writeOptions = srcMode !== undefined ? { mode: srcMode } : undefined;
    let mutated = false;

    const rollback = async () => {
      if (destStat && backup !== undefined) {
        const restoreOpts = destStat.mode !== undefined ? { mode: destStat.mode } : undefined;

        if (!fs.writeSupportsMode && (destStat.mode !== undefined || srcMode !== undefined)) {
          const restorePreMode = ((destStat.mode ?? 0o600) & (srcMode ?? 0o600) & 0o777) | 0o200;

          await applyMode([dest], restorePreMode);
        }

        await fs.write(id, dest, backup, restoreOpts);

        if (destStat.mode !== undefined && !fs.writeSupportsMode)
          await applyMode([dest], destStat.mode);
      } else if (await statOptional(dest)) {
        await fs.remove(id, dest, { recursive: false });
      }
    };

    try {
      if (!fs.writeCreatesParents) await fs.mkdir(id, posix.dirname(dest));

      if (srcMode !== undefined && !fs.writeSupportsMode) {
        // Use a writable mode that never widens an existing private target (e.g. 0600 -> 0644)
        // and never exposes new private bytes (e.g. 0644 -> 0600 or 0400) before overwrite finishes.
        const preMode = destStat
          ? ((destStat.mode ?? 0o600) & srcMode & 0o777) | 0o200
          : (srcMode & 0o777) | 0o200;

        if (!destStat) {
          mutated = true;
          await fs.write(id, dest, new Uint8Array(0));
        }

        mutated = true;
        await applyMode([dest], preMode);
        await fs.write(id, dest, bytes, writeOptions);
        await applyMode([dest], srcMode);
      } else {
        mutated = true;
        await fs.write(id, dest, bytes, writeOptions);
      }
    } catch (error) {
      if (mutated) {
        try {
          await rollback();
        } catch (rollbackError) {
          throw new SandboxError(
            `${opLabel} outcome unknown at ${targetLabel}. Writing the target failed and rolling back to the prior state also failed. Inspect ${targetLabel} before retrying.`,
            {
              code: "outcome_unknown",
              retryable: false,
              cause: redactor.error(rollbackError, provider.name, id),
            },
          );
        }
      }

      throw error;
    }
  }

  async function writeStagedTreeRpc(
    dest: string,
    rootMode: number | undefined,
    entries: readonly StagedTreeEntry[],
  ) {
    // Lock private directories writable right after mkdir, write each file via a mode-locked
    // empty placeholder on !writeSupportsMode providers, then apply exact directory modes bottom-up
    // so read-only source directories (e.g. 0555/0500) and files (e.g. 0400) copy safely.
    const dirModes: { path: string; mode: number }[] = [];
    await fs.mkdir(id, dest);

    if (rootMode !== undefined) {
      await applyMode([dest], (rootMode & 0o777) | 0o700);
      dirModes.push({ path: dest, mode: rootMode });
    }

    for (const item of entries) {
      if (item.kind === "dir") {
        await fs.mkdir(id, item.dest);

        if (item.mode !== undefined) {
          await applyMode([item.dest], (item.mode & 0o777) | 0o700);
          dirModes.push({ path: item.dest, mode: item.mode });
        }
      } else {
        const writeOptions = item.mode !== undefined ? { mode: item.mode } : undefined;
        const payload = item.bytes ?? new Uint8Array(0);

        if (item.mode !== undefined && !fs.writeSupportsMode) {
          const preMode = (item.mode & 0o777) | 0o200;
          await fs.write(id, item.dest, new Uint8Array(0));
          await applyMode([item.dest], preMode);
          await fs.write(id, item.dest, payload, writeOptions);
          await applyMode([item.dest], item.mode);
        } else {
          await fs.write(id, item.dest, payload, writeOptions);
        }
      }
    }

    for (let index = dirModes.length - 1; index >= 0; index--) {
      const entry = dirModes[index];

      if (entry) await applyMode([entry.path], entry.mode);
    }
  }

  async function replaceDirTreeRpc(
    dest: string,
    targetLabel: string,
    opLabel: string,
    srcMode: number | undefined,
    staged: readonly StagedTreeEntry[],
    destStat: FileInfo | undefined,
  ) {
    // Back up existing destination tree in memory before removing it so either a partial remove
    // or a destination write failure can restore the original directory instead of losing data.
    const backup = destStat ? await stageTreeRpc(dest, dest) : undefined;

    try {
      if (destStat) await fs.remove(id, dest, { recursive: true });
      await writeStagedTreeRpc(dest, srcMode, staged);
    } catch (error) {
      if (destStat && backup) {
        try {
          if (await statOptional(dest)) await fs.remove(id, dest, { recursive: true });
          await writeStagedTreeRpc(dest, destStat.mode, backup);
        } catch (rollbackError) {
          throw new SandboxError(
            `${opLabel} outcome unknown at ${targetLabel}. Replacing the destination failed and restoring the previous directory also failed. Inspect ${targetLabel} before retrying.`,
            { code: "outcome_unknown", cause: redactor.error(rollbackError, provider.name, id) },
          );
        }
      } else {
        try {
          if (await statOptional(dest)) await fs.remove(id, dest, { recursive: true });
        } catch (rollbackError) {
          throw new SandboxError(
            `${opLabel} outcome unknown at ${targetLabel}. Creating the destination failed and rolling back partial files also failed. Inspect ${targetLabel} before retrying.`,
            { code: "outcome_unknown", cause: redactor.error(rollbackError, provider.name, id) },
          );
        }
      }

      throw error;
    }
  }

  async function list(
    path = ".",
    options: { recursive?: boolean; glob?: string } = {},
  ): Promise<FileInfo[]> {
    const root = pathOf(path);
    const result: FileInfo[] = [];

    async function visit(dir: string) {
      for (const entry of await fs.list(id, dir)) {
        if (!options.glob || globMatch(posix.relative(root, entry.path), options.glob))
          result.push(entry);

        if (options.recursive && entry.type === "directory") await visit(entry.path);
      }
    }

    await visit(root);

    return result;
  }

  async function read(path: string): Promise<string>;
  async function read(path: string, options: { as: "bytes" }): Promise<Uint8Array>;
  async function read(path: string, options?: { as: "bytes" }): Promise<string | Uint8Array> {
    const bytes = await safe(() => fs.read(id, pathOf(path)));

    // File reads are data, not output logs. Keep a leading BOM so edit and write round-trip it.
    return options?.as === "bytes"
      ? bytes
      : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  }

  async function write(
    path: string,
    data: string | Uint8Array,
    options?: WriteOptions,
  ): Promise<void>;
  async function write(
    files: Record<string, string | Uint8Array>,
    options?: WriteOptions,
  ): Promise<void>;
  async function write(
    input: string | Record<string, string | Uint8Array>,
    data?: string | Uint8Array | WriteOptions,
    maybeOptions?: WriteOptions,
  ): Promise<void> {
    // write(path, data, options) or write({ path: data }, options).
    const single = isString(input);

    const entries: [string, string | Uint8Array][] = single
      ? [[input, isContent(data) ? data : ""]]
      : Object.entries(input);

    const options = (single ? maybeOptions : isContent(data) ? undefined : data) ?? {};

    const { mode } = options;
    // One mkdir per distinct parent within a call; later calls re-check, since commands may remove directories.
    const made = new Set<string>();
    await safe(async () => {
      if (mode !== undefined) validateMode(mode);
      const written: string[] = [];

      for (const [path, value] of entries) {
        const dest = pathOf(path),
          parent = posix.dirname(dest);

        if (!fs.writeCreatesParents && !made.has(parent)) {
          await fs.mkdir(id, parent);
          made.add(parent);
        }

        await fs.write(
          id,
          dest,
          isString(value) ? new TextEncoder().encode(value) : value,
          options,
        );
        written.push(dest);
      }

      // Providers without native modes get one chmod for the whole call, after every file exists.
      if (mode === undefined || fs.writeSupportsMode || !written.length) return;

      const result = await provider.exec(id, {
        command: `chmod ${mode.toString(8)} ${written.map(quote).join(" ")}`,
        cwd: "/workspace",
        env: defaults,
        timeoutMs: 30_000,
        onChunk() {},
      });

      if (result.timedOut || result.exitCode !== 0)
        throw new SandboxError(
          `File mode not applied. chmod ${result.timedOut ? "timed out" : `exited with ${result.exitCode}`}; the files were written with default permissions. Check that the paths are writable and retry.`,
          { code: "provider" },
        );
    });
  }

  const gitDir = "/tmp/.sandbox-sdk/changes.git";

  async function git(command: string, stdin?: string): Promise<string> {
    let output = "";

    const result = await provider.exec(id, {
      command: `git --git-dir=${quote(gitDir)} --work-tree=/workspace ${command}`,
      cwd: "/workspace",
      env: { ...defaults, GIT_INDEX_FILE: `${gitDir}/sdk.index` },
      stdin,
      timeoutMs: 120_000,
      onChunk(chunk) {
        if (chunk.stream === "stdout") output += chunk.text;
      },
    });

    if (result.exitCode !== 0)
      throw new SandboxError(
        "File checkpoint failed. Git could not update the hidden index. Ensure git is installed and /workspace is readable.",
        { code: "provider" },
      );

    return output;
  }

  // One exec: init the hidden repo if needed, stage /workspace, write the tree and
  // optionally its mark file. Exit 78 means the guest lacks find; use the RPC path.
  async function tree(mark?: string): Promise<string> {
    // Provider internals under /workspace (e.g. Upstash's .step-git) are pruned like .git.
    const prune = [
      "-name .git",
      ...(fs.internal ?? []).map(
        (name) => `-path ${quote(`./${posix.relative("/workspace", pathOf(name))}`)}`,
      ),
    ].join(" -o ");

    const script = `command -v git >/dev/null 2>&1 || exit 69
command -v find >/dev/null 2>&1 || exit 78
g=${quote(gitDir)}
# A fresh index per call: a killed attempt leaves no index.lock to block later checkpoints.
export GIT_INDEX_FILE="$g/tree.$$.index"; paths="$g/tree.$$.paths"; trap 'rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock" "$paths"' EXIT
[ -d "$g" ] || git init -q --bare "$g" >/dev/null || exit 69
cd /workspace && find . \\( ${prune} \\) -prune -o ! -type d -print0 > "$paths" || exit 1
git --git-dir="$g" --work-tree=/workspace read-tree --empty || exit 1
git --git-dir="$g" --work-tree=/workspace update-index --add --remove -z --stdin < "$paths" || exit 1
tree=$(git --git-dir="$g" --work-tree=/workspace write-tree) || exit 1
${mark ? `mkdir -p ${quote(posix.dirname(mark))} && printf '%s' "$tree" > ${quote(mark)} || exit 1\n` : ""}printf '%s\\n' "$tree"`;

    let output = "";

    const result = await provider.exec(id, {
      command: script,
      cwd: "/workspace",
      env: defaults,
      timeoutMs: 120_000,
      onChunk(chunk) {
        if (chunk.stream === "stdout") output += chunk.text;
      },
    });

    if (result.exitCode === 78) {
      const legacy = await legacyTree();

      if (mark) await write(mark, legacy);

      return legacy;
    }

    if (result.exitCode === 69)
      throw new SandboxError(
        "File checkpoint failed. Git is unavailable. Install git in the sandbox image.",
        { code: "unsupported" },
      );

    if (result.exitCode !== 0)
      throw new SandboxError(
        "File checkpoint failed. Git could not update the hidden index. Ensure git is installed and /workspace is readable.",
        { code: "provider" },
      );

    return output.trim();
  }

  async function legacyTree(): Promise<string> {
    if (!(await filesExist(gitDir))) {
      const result = await provider.exec(id, {
        command: `git init --bare ${quote(gitDir)}`,
        cwd: "/workspace",
        env: defaults,
        timeoutMs: 10_000,
        onChunk() {},
      });

      if (result.exitCode !== 0)
        throw new SandboxError(
          "File checkpoint failed. Git is unavailable. Install git in the sandbox image.",
          { code: "unsupported" },
        );
    }

    // Feed individual files: git add would collapse nested repositories into gitlinks.
    // The one-exec script above does the same with find, pruning every .git entry.
    const paths: string[] = [];
    const internal = new Set((fs.internal ?? []).map((name) => pathOf(name)));

    async function collect(dir: string) {
      for (const entry of await fs.list(id, dir)) {
        if (posix.basename(entry.path) === ".git" || internal.has(entry.path)) continue;

        if (entry.type === "directory") await collect(entry.path);
        else paths.push(posix.relative("/workspace", entry.path));
      }
    }

    await collect("/workspace");
    await git("read-tree --empty");

    if (paths.length) await git("update-index --add --remove -z --stdin", paths.join("\0") + "\0");

    return (await git("write-tree")).trim();
  }

  async function filesExist(path: string) {
    try {
      await fs.stat(id, path);

      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async function snapshot(): Promise<Record<string, string>> {
    const result: Record<string, string> = {};

    for (const item of await list(".", { recursive: true }))
      if (item.type === "file")
        result[item.path] = Buffer.from(await fs.read(id, item.path)).toString("base64");

    return result;
  }

  const checkpoint = (name: string) => `/tmp/.sandbox-sdk/marks/${encodeURIComponent(name)}.json`;

  async function load(name: string): Promise<Record<string, string>> {
    const raw: unknown = JSON.parse(new TextDecoder().decode(await fs.read(id, checkpoint(name))));

    if (!isObject(raw) || Array.isArray(raw)) invalid("Invalid file checkpoint");
    const parsed: Record<string, string> = {};

    for (const [path, content] of Object.entries(raw)) {
      if (!isString(content)) invalid("Invalid file checkpoint content");
      parsed[path] = content;
    }

    return parsed;
  }

  // createSandbox only records "start" with trackChanges, so explain the opt-in.
  async function missingStart<T>(since: string | undefined, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      // Confirm absence only on failure, so the success path stays one read. If the
      // probe fails too, assume the mark exists and rethrow the original error.
      if (
        (since ?? "start") === "start" &&
        !(await filesExist(checkpoint("start")).catch(() => true))
      )
        throw new SandboxError(
          "No start checkpoint. createSandbox records one only with trackChanges: true. Pass trackChanges: true or call files.mark() and changes({ since }).",
          { code: "invalid_argument" },
        );
      throw error;
    }
  }

  const baseline = (since?: string) =>
    missingStart(since, () => read(checkpoint(since ?? "start")));

  function publicRead(path: string): Promise<string>;
  function publicRead(path: string, options: { as: "bytes" }): Promise<Uint8Array>;
  function publicRead(path: string, options?: { as: "bytes" }): Promise<string | Uint8Array> {
    return track<string | Uint8Array>("read", pathOf(path), () =>
      options ? read(path, options) : read(path),
    );
  }

  function publicWrite(
    path: string,
    data: string | Uint8Array,
    options?: WriteOptions,
  ): Promise<void>;
  function publicWrite(
    files: Record<string, string | Uint8Array>,
    options?: WriteOptions,
  ): Promise<void>;
  function publicWrite(
    input: string | Record<string, string | Uint8Array>,
    data?: string | Uint8Array | WriteOptions,
    maybeOptions?: WriteOptions,
  ): Promise<void> {
    return track("write", isString(input) ? pathOf(input) : undefined, () =>
      isString(input)
        ? write(input, isContent(data) ? data : "", maybeOptions)
        : write(input, isContent(data) ? undefined : data),
    );
  }

  const result: Files & Disposable = {
    [Symbol.dispose]() {
      for (const stop of watchers) stop();
    },
    read: publicRead,
    write: publicWrite,
    append: (path, data, options) =>
      track("append", pathOf(path), () =>
        safe(async () => {
          const mode = options?.mode;

          if (mode !== undefined) validateMode(mode);
          const dest = pathOf(path);
          const bytes = isString(data) ? new TextEncoder().encode(data) : data;

          if (guestPython && fs.checkpoints !== "files" && wellFormed(dest)) {
            const appendInput: AppendInput = {
              path: dest,
              dataB64: Buffer.from(bytes).toString("base64"),
            };

            if (mode !== undefined) appendInput.mode = mode;

            const { exitCode } = await guest(appendScript, appendInput, true, "File append");

            if (exitCode === 0) return;

            if (exitCode === 4) invalid("Appending to a symlink is unsupported");

            if (exitCode === 5) invalid(`Cannot append to non-regular file ${path}`);

            if (!canGuestFallback(exitCode))
              throw new SandboxError(
                `File append outcome unknown at ${path}. The guest command exited with ${exitCode} after starting. Read the file to check its state before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          await withAppendLock(dest, async () => {
            await rejectSymlinkAncestors(dest);
            const existing = await statOptional(dest);

            if (existing?.type === "symlink") invalid("Appending to a symlink is unsupported");

            if (existing?.type === "directory") invalid(`Cannot append to directory ${path}`);

            if (
              bytes.length > maxRpcBufferBytes ||
              (existing?.size ?? 0) + bytes.length > maxRpcBufferBytes
            ) {
              throw new SandboxError(
                `File append exceeds the 64 MiB RPC fallback limit at ${path}. Use a provider with shell append or rotate the file.`,
                { code: "unsupported" },
              );
            }

            const maxExisting = maxRpcBufferBytes - bytes.length;

            const before = existing
              ? await readBoundedRpc(dest, path, "File append", existing.size, maxExisting)
              : new Uint8Array(0);

            const combined = new Uint8Array(before.length + bytes.length);
            combined.set(before, 0);
            combined.set(bytes, before.length);
            const parent = posix.dirname(dest);

            if (!fs.writeCreatesParents) await fs.mkdir(id, parent);

            let appliedPreMode: number | undefined;

            if (mode !== undefined && !fs.writeSupportsMode) {
              // Lock permissions before writing appended bytes so private data is never exposed at
              // default permissions and read-only target modes (e.g. 0400) stay owner-writable.
              const preMode = existing
                ? ((existing.mode ?? 0o600) & mode & 0o777) | 0o200
                : (mode & 0o777) | 0o200;

              if (!existing) await fs.write(id, dest, new Uint8Array(0));

              try {
                await applyMode([dest], preMode);
                appliedPreMode = preMode;
              } catch (error) {
                if (!existing) await fs.remove(id, dest, { recursive: false }).catch(() => {});
                throw error;
              }
            }

            try {
              await fs.write(id, dest, combined, options);
            } catch (error) {
              // Mode-aware or multi-step provider writes (e.g. upload then chmod) can commit bytes
              // before a follow-up request fails (including retryable 429/503); only non-retryable
              // upfront refusals stay unmapped so withRetry can never replay a committed append.
              if (
                error instanceof SandboxError &&
                !error.retryable &&
                refusedCodes.has(error.code)
              ) {
                if (appliedPreMode !== undefined) {
                  try {
                    if (!existing) {
                      await fs.remove(id, dest, { recursive: false });
                    } else if (existing.mode !== undefined && existing.mode !== appliedPreMode) {
                      await applyMode([dest], existing.mode);
                    }
                  } catch (rollbackError) {
                    throw new SandboxError(
                      `File append outcome unknown at ${path}. Writing was refused, and rolling back the pre-write file state also failed. Inspect ${path} before retrying.`,
                      {
                        code: "outcome_unknown",
                        retryable: false,
                        cause: redactor.error(rollbackError, provider.name, id),
                      },
                    );
                  }
                }

                throw error;
              }

              throw new SandboxError(
                `File append outcome unknown at ${path}. The write may have committed before the provider failed. Read the file to check its state before retrying.`,
                {
                  code: "outcome_unknown",
                  retryable: false,
                  cause: redactor.error(error, provider.name, id),
                },
              );
            }

            if (mode !== undefined && !fs.writeSupportsMode) {
              try {
                await applyMode([dest], mode);
              } catch (error) {
                // Bytes are already committed; mark non-retryable outcome_unknown so withRetry cannot append twice.
                throw new SandboxError(
                  `File append outcome unknown at ${path}. Data was appended, but applying mode ${mode.toString(8)} failed. Inspect file contents and permissions before retrying.`,
                  {
                    code: "outcome_unknown",
                    retryable: false,
                    cause: redactor.error(error, provider.name, id),
                  },
                );
              }
            }
          });
        }),
      ),
    copy: (source, target, options = {}) =>
      track("copy", pathOf(source), () =>
        safe(async () => {
          const src = pathOf(source);
          const dest = pathOf(target);
          const recursive = options.recursive ?? false;
          const overwrite = options.overwrite ?? true;

          if (guestPython && fs.checkpoints !== "files" && wellFormed(src) && wellFormed(dest)) {
            const { exitCode } = await guest(
              copyScript,
              { src, dest, recursive, overwrite },
              true,
              "File copy",
            );

            if (exitCode === 0) return;

            if (exitCode === 2)
              throw new SandboxError(`File ${source} not found. Check the source path.`, {
                code: "file_not_found",
              });

            if (exitCode === 4) invalid("Copying symlinks or through symlink paths is unsupported");

            if (exitCode === 5) invalid("Copying special files is unsupported");

            if (exitCode === 6)
              invalid(`Target path ${target} already exists and overwrite is false`);

            if (exitCode === 7) invalid(`Cannot overwrite ${target} with a different file type`);

            if (exitCode === 8)
              invalid(`Source ${source} is a directory. Pass { recursive: true } to copy it`);

            if (exitCode === 9) invalid("Cannot copy a directory into or over its own hierarchy");

            if (exitCode === 73)
              throw new SandboxError(
                `File copy outcome unknown at ${target}. Target was replaced, but removing the previous directory backup failed. Inspect the parent directory before retrying.`,
                { code: "outcome_unknown" },
              );

            if (!canGuestFallback(exitCode))
              throw new SandboxError(
                `File copy outcome unknown at ${target}. The guest command exited with ${exitCode} after starting. Read the path to check its state before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          await rejectSymlinkAncestors(src);
          await rejectSymlinkAncestors(dest);
          const srcStat = await fs.stat(id, src);

          if (srcStat.type === "symlink") invalid("Copying symlinks is unsupported");

          if (srcStat.type === "directory") {
            if (!recursive)
              invalid(`Source ${source} is a directory. Pass { recursive: true } to copy it`);

            if (src === dest) {
              if (!overwrite)
                invalid(`Target path ${target} already exists and overwrite is false`);
              await rejectSymlinkDescendants(src);

              return;
            }

            if (isSameOrInside(src, dest) || isSameOrInside(dest, src))
              invalid("Cannot copy a directory into or over its own hierarchy");
          } else if (src === dest) {
            if (!overwrite) invalid(`Target path ${target} already exists and overwrite is false`);

            return;
          }

          const destStat = await statOptional(dest);

          if (destStat) {
            if (destStat.type === "symlink") invalid("Destination path is a symlink");

            if (!overwrite) invalid(`Target path ${target} already exists and overwrite is false`);

            if (srcStat.type !== destStat.type)
              invalid(`Cannot overwrite ${target} with a different file type`);
          }

          if (srcStat.type === "directory") {
            const staged = await stageTreeRpc(src, dest);
            await replaceDirTreeRpc(dest, target, "File copy", srcStat.mode, staged, destStat);

            return;
          }

          const bytes = await readBoundedRpc(src, source, "File copy", srcStat.size);
          await writeFileRpc(dest, target, "File copy", bytes, srcStat.mode, destStat);
        }),
      ),
    move: (source, target, options = {}) =>
      track("move", pathOf(source), () =>
        safe(async () => {
          const src = pathOf(source);
          const dest = pathOf(target);
          const overwrite = options.overwrite ?? true;

          if (guestPython && fs.checkpoints !== "files" && wellFormed(src) && wellFormed(dest)) {
            const { exitCode } = await guest(
              moveScript,
              { src, dest, overwrite },
              true,
              "File move",
            );

            if (exitCode === 0) return;

            if (exitCode === 2)
              throw new SandboxError(`File ${source} not found. Check the source path.`, {
                code: "file_not_found",
              });

            if (exitCode === 4) invalid("Moving symlinks or through symlink paths is unsupported");

            if (exitCode === 5) invalid("Moving special files is unsupported");

            if (exitCode === 6)
              invalid(`Target path ${target} already exists and overwrite is false`);

            if (exitCode === 7) invalid(`Cannot overwrite ${target} with a different file type`);

            if (exitCode === 9) invalid("Cannot move a directory into or over its own hierarchy");

            if (exitCode === 10)
              throw new SandboxError(
                "Atomic no-replace directory move is unsupported on this kernel or filesystem.",
                { code: "unsupported" },
              );

            if (exitCode === 71)
              throw new SandboxError(
                `File move outcome unknown at ${source}. Target ${target} was written, but removing the source failed. Inspect both paths before retrying.`,
                { code: "outcome_unknown" },
              );

            if (exitCode === 73)
              throw new SandboxError(
                `File move outcome unknown at ${source}. Target ${target} was replaced, but removing the previous directory backup failed. Inspect the parent directory before retrying.`,
                { code: "outcome_unknown" },
              );

            if (!canGuestFallback(exitCode))
              throw new SandboxError(
                `File move outcome unknown at ${source}. The guest command exited with ${exitCode} after starting. Inspect both paths before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          await rejectSymlinkAncestors(src);
          await rejectSymlinkAncestors(dest);
          const srcStat = await fs.stat(id, src);

          if (srcStat.type === "symlink") invalid("Moving symlinks is unsupported");

          if (srcStat.type === "directory") {
            if (src === dest) {
              if (!overwrite)
                invalid(`Target path ${target} already exists and overwrite is false`);
              await rejectSymlinkDescendants(src);

              return;
            }

            if (isSameOrInside(src, dest) || isSameOrInside(dest, src))
              invalid("Cannot move a directory into or over its own hierarchy");
          } else if (src === dest) {
            if (!overwrite) invalid(`Target path ${target} already exists and overwrite is false`);

            return;
          }

          const destStat = await statOptional(dest);

          if (destStat) {
            if (destStat.type === "symlink") invalid("Destination path is a symlink");

            if (!overwrite) invalid(`Target path ${target} already exists and overwrite is false`);

            if (srcStat.type !== destStat.type)
              invalid(`Cannot overwrite ${target} with a different file type`);
          }

          if (srcStat.type === "directory") {
            const staged = await stageTreeRpc(src, dest);
            await replaceDirTreeRpc(dest, target, "File move", srcStat.mode, staged, destStat);
          } else {
            const bytes = await readBoundedRpc(src, source, "File move", srcStat.size);
            await writeFileRpc(dest, target, "File move", bytes, srcStat.mode, destStat);
          }

          try {
            await fs.remove(id, src, { recursive: srcStat.type === "directory" });
          } catch (error) {
            throw new SandboxError(
              `File move outcome unknown at ${source}. Target ${target} was written, but removing the source failed. Inspect both paths before retrying.`,
              { code: "outcome_unknown", cause: redactor.error(error, provider.name, id) },
            );
          }
        }),
      ),
    chmod: (path, mode) =>
      track("chmod", pathOf(path), () =>
        safe(async () => {
          validateMode(mode);
          const dest = pathOf(path);

          if (!fs.chmod && guestPython && fs.checkpoints !== "files" && wellFormed(dest)) {
            const { exitCode } = await guest(chmodScript, { path: dest, mode }, true, "File chmod");

            if (exitCode === 0) return;

            if (exitCode === 2)
              throw new SandboxError(`File ${path} not found. Check the path.`, {
                code: "file_not_found",
              });

            if (exitCode === 4) invalid("Changing permissions on a symlink is unsupported");

            if (exitCode === 5) invalid(`Invalid path ${path}`);

            if (!canGuestFallback(exitCode))
              throw new SandboxError(
                `File mode outcome unknown at ${path}. The guest command exited with ${exitCode} after starting. Inspect permissions before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          await rejectSymlinkAncestors(dest);
          const stat = await fs.stat(id, dest);

          if (stat.type === "symlink") invalid("Changing permissions on a symlink is unsupported");
          await applyMode([dest], mode);
        }),
      ),
    list: (path, options) => track("list", pathOf(path), () => safe(() => list(path, options))),
    stat: (path) => track("stat", pathOf(path), () => safe(() => fs.stat(id, pathOf(path)))),
    exists: (path) =>
      track("exists", pathOf(path), () =>
        safe(async () => {
          try {
            await fs.stat(id, pathOf(path));

            return true;
          } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
          }
        }),
      ),
    remove: (path, options) =>
      track("remove", pathOf(path), () =>
        safe(() => fs.remove(id, pathOf(path), { recursive: options?.recursive ?? false })),
      ),
    edit: (path, { find, replace }) =>
      track("edit", pathOf(path), () =>
        safe(async () => {
          if (!find) invalid("find cannot be empty");

          const dest = pathOf(path);

          if (fs.editInGuest && byteExact(find) && wellFormed(replace) && wellFormed(dest)) {
            const { exitCode, stdout } = await guest(
              editScript,
              { path: dest, find, replace, write: fs.editInGuest },
              true,
            );

            if (exitCode === 0) return;

            if (exitCode === 3)
              throw editFailed(path, stdout.trim() ? stdout.trim().split(" ").map(Number) : []);

            if (exitCode === 71)
              throw new SandboxError(
                `File edit outcome unknown at ${path}. Writing the file failed and its original contents could not be restored. Read the file to check its state before retrying.`,
                { code: "outcome_unknown" },
              );
          }

          const text = await read(path);
          const matches: number[] = [];
          let offset = text.indexOf(find);

          while (offset !== -1) {
            matches.push(text.slice(0, offset).split("\n").length);
            offset = text.indexOf(find, offset + 1);
          }

          if (matches.length !== 1) throw editFailed(path, matches);
          // The file exists, so its parent does too: write without the mkdir.
          await fs.write(id, dest, new TextEncoder().encode(text.replace(find, () => replace)));
        }),
      ),
    upload: (source, target, options) =>
      track("upload", pathOf(target), () =>
        safe(async () => {
          const root = resolve(source);

          const rootStat = await onHost(root, () => local.lstat(root));

          if (fs.transfer !== "files" && rootStat.isDirectory()) {
            const temporary = await local.mkdtemp(resolve(tmpdir(), "sandbox-sdk-upload-"));
            const archive = `/tmp/.sandbox-sdk/upload-${crypto.randomUUID()}.tar`;

            try {
              const localArchive = resolve(temporary, "files.tar");
              await hostExec(
                "tar",
                [
                  "-cf",
                  localArchive,
                  "-C",
                  root,
                  ...(options?.ignore ?? []).flatMap((pattern) => ["--exclude", pattern]),
                  ".",
                ],
                { timeout: 120_000 },
              );
              await write(archive, new Uint8Array(await local.readFile(localArchive)));
              await fs.mkdir(id, pathOf(target));
              await remote(`tar -xf ${quote(archive)} -C ${quote(pathOf(target))} --no-same-owner`);
            } finally {
              await local.rm(temporary, { recursive: true, force: true });
              // The transfer's outcome stands; a leftover archive in the sandbox's /tmp is harmless.
              await fs.remove(id, archive, { recursive: false }).catch(() => {});
            }

            return;
          }

          async function visit(src: string, dest: string) {
            const stat = await onHost(src, () => local.lstat(src));

            if (stat.isSymbolicLink()) invalid("Uploading symlinks is unsupported");

            if (stat.isDirectory()) {
              await fs.mkdir(id, pathOf(dest));

              for (const entry of await onHost(src, () => local.readdir(src)))
                if (
                  !options?.ignore?.some(
                    (pattern) =>
                      globMatch(relative(root, resolve(src, entry)), pattern) || pattern === entry,
                  )
                )
                  await visit(resolve(src, entry), posix.join(dest, entry));
            } else await write(dest, new Uint8Array(await onHost(src, () => local.readFile(src))));
          }

          await visit(root, target);
        }),
      ),
    download: (source, target) =>
      track("download", pathOf(source), () =>
        safe(async () => {
          if (fs.transfer !== "files" && (await fs.stat(id, pathOf(source))).type === "directory") {
            const temporary = await local.mkdtemp(resolve(tmpdir(), "sandbox-sdk-download-"));
            const archive = `/tmp/.sandbox-sdk/download-${crypto.randomUUID()}.tar`;

            try {
              // The records directory may not exist yet on a fresh sandbox; make it in the same exec.
              await remote(
                `mkdir -p ${quote(posix.dirname(archive))} && tar -cf ${quote(archive)} -C ${quote(pathOf(source))} .`,
              );
              const localArchive = resolve(temporary, "files.tar");
              await local.writeFile(localArchive, await fs.read(id, archive));
              await onHost(target, () => local.mkdir(resolve(target), { recursive: true }));
              await hostExec(
                "tar",
                [
                  "-xf",
                  localArchive,
                  "-C",
                  resolve(target),
                  "--no-same-owner",
                  "--no-same-permissions",
                ],
                { timeout: 120_000 },
              );
            } finally {
              await local.rm(temporary, { recursive: true, force: true });
              // The transfer's outcome stands; a leftover archive in the sandbox's /tmp is harmless.
              await fs.remove(id, archive, { recursive: false }).catch(() => {});
            }

            return;
          }

          async function visit(src: string, dest: string) {
            const stat = await fs.stat(id, src);

            if (stat.type === "symlink") invalid("Downloading symlinks is unsupported");

            if (stat.type === "directory") {
              await onHost(dest, () => local.mkdir(dest, { recursive: true }));

              for (const entry of await fs.list(id, src))
                await visit(entry.path, resolve(dest, posix.basename(entry.path)));
            } else {
              const data = await fs.read(id, src);

              await onHost(dest, async () => {
                await local.mkdir(resolve(dest, ".."), { recursive: true });
                await local.writeFile(dest, data);
              });
            }
          }

          await visit(pathOf(source), resolve(target));
        }),
      ),
    search: (query, options = {}) =>
      track("search", pathOf(options.path), () =>
        safe(async () => {
          const result: { path: string; line: number; text: string }[] = [];
          const max = options.maxMatches ?? 200;

          if (!Number.isSafeInteger(max) || max < 1) invalid("maxMatches must be positive");

          const root = pathOf(options.path);
          const hasMultilineSecret = redactor.secrets.some((secret) => secret.includes("\n"));

          const redactFileLines = (content: string): string[] => {
            if (redactor.secrets.length === 0) return content.split("\n");
            const { segments } = redactor.redactSegments(content);
            const out: string[] = [""];

            for (const seg of segments) {
              if (seg.redacted) {
                const span = content.slice(seg.start, seg.end);
                const newlineCount = span.split("\n").length - 1;
                out[out.length - 1] = `${out[out.length - 1] ?? ""}[REDACTED]`;

                for (let i = 0; i < newlineCount; i++) out.push("[REDACTED]");
              } else {
                const parts = seg.text.split("\n");
                out[out.length - 1] = `${out[out.length - 1] ?? ""}${parts[0] ?? ""}`;

                for (let i = 1; i < parts.length; i++) out.push(parts[i] ?? "");
              }
            }

            return out;
          };

          // An empty query also matches the empty tail after a final newline, and no line holds a newline: keep the RPC walk for both.
          // The guest walks in the adapter's list order, so maxMatches stops at the same files; without one, keep the RPC walk.
          // When multiline or wrapped derived secrets are registered, redact with full file context on the host before matching.
          if (
            !hasMultilineSecret &&
            fs.listOrder &&
            query &&
            !query.includes("\n") &&
            byteExact(query) &&
            wellFormed(root)
          ) {
            const glob = options.glob ?? "";

            const { exitCode, stdout } = await guest(
              searchScript,
              {
                root,
                query,
                pattern: glob && pythonGlob(glob),
                base: glob !== "" && !glob.includes("/"),
                max,
                order: fs.listOrder,
              },
              false,
            );

            if (exitCode === 0) {
              let valid = true;
              let rawRows = 0;
              let dropped = 0;

              for (const line of stdout.split("\n")) {
                if (!line) continue;
                const row: unknown = JSON.parse(line);

                if (!isSearchRow(row)) {
                  result.length = 0;
                  valid = false;
                  break;
                }

                const text = new TextDecoder("utf-8", { ignoreBOM: row[1] !== 1 }).decode(
                  Buffer.from(row[2], "base64"),
                );

                if (!text.includes(query)) {
                  result.length = 0;
                  valid = false;
                  break;
                }

                rawRows++;
                const scrubbed = redactor.text(text);

                if (scrubbed.includes(query)) {
                  result.push({ path: row[0], line: row[1], text: scrubbed });
                } else {
                  dropped++;
                }
              }

              // If redaction dropped matches after the guest hit maxMatches, fall through to the
              // host walk so visible matches later in the tree are not hidden by the guest cap.
              if (valid && !(dropped > 0 && rawRows >= max && result.length < max)) return result;
              result.length = 0;
            }
          }

          for (const entry of await list(options.path, { recursive: true, glob: options.glob }))
            if (entry.type === "file") {
              if (entry.size > maxRpcBufferBytes) {
                throw new SandboxError(
                  `File search exceeds the 64 MiB host fallback limit at ${entry.path}. Narrow options.path or options.glob to exclude oversized files.`,
                  { code: "unsupported" },
                );
              }

              // Strip a leading UTF-8 BOM from line 1 and redact with surrounding lines before selecting matches.
              const rawContent =
                hasMultilineSecret && fs.readRange
                  ? Buffer.from(
                      await readBoundedRpc(entry.path, entry.path, "File search", entry.size),
                    ).toString("utf8")
                  : await read(entry.path);

              const lines = redactFileLines(rawContent.replace(/^\uFEFF/, ""));

              for (const [index, text] of lines.entries())
                if (text.includes(query)) {
                  result.push({ path: entry.path, line: index + 1, text });

                  if (result.length >= max) return result;
                }
            }

          return result;
        }),
      ),
    watch(path, callback, options = {}) {
      guard();
      let stopped = false;
      let previous: Map<string, string> | undefined;
      let timer: ReturnType<typeof setTimeout>;
      let wake = () => {};
      const controller = new AbortController();

      const poll = async () => {
        try {
          await ready();

          if (stopped) return;

          const current = new Map(
            (await list(path, options)).map((item) => [
              item.path,
              `${item.size}:${item.modifiedAt}`,
            ]),
          );

          if (previous) {
            for (const [path, value] of current)
              if (!previous.has(path) || previous.get(path) !== value) {
                if (!stopped) callback({ type: previous.has(path) ? "modified" : "added", path });
              }

            for (const path of previous.keys())
              if (!current.has(path) && !stopped) callback({ type: "removed", path });
          }

          previous = current;
        } catch (error) {
          options.onError?.(redactor.error(error, provider.name, id));
        }

        if (!stopped) {
          timer = setTimeout(() => void poll(), options.intervalMs ?? 250);
          timer.unref?.();
        }
      };

      const pause = (ms: number) =>
        new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        });

      // The adapter's own events when it has them. `unsupported` (an old guest, say) switches to polling
      // for good; any other failure is reported and the watch starts again a second later.
      const subscribe = async (native: NonNullable<typeof fs.watch>) => {
        while (!stopped) {
          try {
            await ready();

            if (stopped) return;
            await native.call(fs, id, pathOf(path), {
              recursive: options.recursive ?? false,
              signal: controller.signal,
              onEvent(event) {
                if (!stopped) callback(event);
              },
            });
          } catch (error) {
            if (stopped) return;

            if (error instanceof SandboxError && error.code === "unsupported") {
              void poll();

              return;
            }

            options.onError?.(redactor.error(error, provider.name, id));
          }

          if (!stopped) await pause(1000);
        }
      };

      const stop = () => {
        stopped = true;
        clearTimeout(timer);
        wake();
        controller.abort();
        watchers.delete(stop);
      };

      watchers.add(stop);

      if (fs.watch) void subscribe(fs.watch);
      else void poll();

      return stop;
    },
    mark: (name = `mark-${Date.now()}-${Math.random().toString(36).slice(2)}`) =>
      track("mark", undefined, () =>
        safe(async () => {
          if (fs.checkpoints === "files")
            await write(checkpoint(name), JSON.stringify(await snapshot()));
          else await tree(checkpoint(name));

          return name;
        }),
      ),
    changes: (options = {}) =>
      track("changes", undefined, () =>
        safe(async () => {
          if (fs.checkpoints !== "files") {
            const before = (await baseline(options.since)).trim(),
              after = await tree();

            // Both IDs come from guest stdout and go into a shell command, so both must be object IDs.
            if (!gitObjectId.test(before) || !gitObjectId.test(after))
              invalid("Invalid git checkpoint");

            const names = (
              await git(`diff --no-renames --name-status -z ${before} ${after}`)
            ).split("\0");

            const diff: FileDiff = {
              added: [],
              modified: [],
              removed: [],
              patch: redactor.text(await git(`diff --no-ext-diff --binary ${before} ${after}`)),
            };

            for (let index = 0; index + 1 < names.length; index += 2) {
              const status = names[index],
                path = names[index + 1];

              if (path)
                (status === "A" ? diff.added : status === "D" ? diff.removed : diff.modified).push(
                  pathOf(path),
                );
            }

            return diff;
          }

          const before = await missingStart(options.since, () => load(options.since ?? "start")),
            after = await snapshot();

          const added = Object.keys(after).filter((path) => !(path in before));
          const removed = Object.keys(before).filter((path) => !(path in after));

          const modified = Object.keys(after).filter(
            (path) => path in before && before[path] !== after[path],
          );

          const patch = [...added, ...modified, ...removed]
            .map((path) =>
              wholeFilePatch(
                posix.relative("/workspace", path),
                path in before ? Buffer.from(before[path] ?? "", "base64").toString() : undefined,
                path in after ? Buffer.from(after[path] ?? "", "base64").toString() : undefined,
              ),
            )
            .join("");

          return { added, modified, removed, patch: redactor.text(patch) };
        }),
      ),
  };

  boundedReads.set(result, (path, maxBytes) =>
    safe(() =>
      fs.readRange
        ? fs.readRange(id, pathOf(path), { offset: 0, length: maxBytes + 1 })
        : fs.read(id, pathOf(path)),
    ),
  );

  return result;
}
