/**
 * The guest scripts the adapter runs through tesser's exec API. Every command runs as `ubuntu`, which
 * has passwordless sudo, under `bash -lc`, with its own process group, which boxd kills at the
 * command's timeout. stdin and stdout carry text, so file bytes travel as base64.
 */
import { quote } from "../../shared/shell.js";

/** Bytes of a file each exec call carries: its base64 stays under the 256 KiB stdin and stdout caps. */
export const chunkBytes = 180 * 1024;

/** The environment every command starts with: the create's `env`, as shell lines. */
export const envPath = "/var/lib/sandbox-sdk/env.sh";

/** Where a command too long for the API, or its stdin, waits to run. */
export const stageDir = "/tmp/.sandbox-sdk/stage";

/** The env variable that tags every process a command starts, so a cancel can find its process group. */
export const runTag = "SANDBOX_SDK_TESSER_RUN";

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A call's `env` as shell lines the command starts with. tesser's exec `env` refuses names that can
 * run code (`PAGER`, `EDITOR`, `NODE_OPTIONS`, `GIT_*`, ...), so a call's variables travel in the
 * command text instead.
 */
export const exportScript = (env: Record<string, string>): string =>
  Object.entries(env)
    .filter(([key]) => identifier.test(key))
    .map(([key, value]) => `export ${key}=${quote(value)}\n`)
    .join("");

/** `env` as the contents of {@link envPath}; a call's own `env` is exported after it, so it wins. */
export const envScript = exportScript;

/** Where a cancel leaves a file named by the run's tag, so a command that starts after it never runs. */
const killedDir = "/tmp/.sandbox-sdk/killed";

/**
 * What every command runs first: an exit when its run was already cancelled, then the create's
 * environment, which the call's own exports follow.
 */
export const envPrefix = `[ ! -f ${killedDir}/"$${runTag}" ] || exit 137; [ -r ${envPath} ] && . ${envPath}; `;

/**
 * The one guest step a new box needs: `/workspace` owned by `ubuntu`, then, from a JSON document on
 * stdin, the environment file, the core's secret-names record and last the marker, each written
 * atomically and readable only by `ubuntu`. The marker is last: a lookup that sees it knows setup
 * finished.
 */
export const setupCommand = `sudo -n mkdir -p /workspace /var/lib/sandbox-sdk && sudo -n chown ubuntu:ubuntu /workspace /var/lib/sandbox-sdk && python3 -I -S -c ${quote(
  `import json,os,sys
v=json.load(sys.stdin)
os.umask(0o077)
os.makedirs('/tmp/.sandbox-sdk',exist_ok=True)
def put(p,s):
 t=p+'.tmp'
 with open(t,'w') as f: f.write(s)
 os.replace(t,p)
put('${envPath}',v['env'])
if v['secretNames'] is not None: put('/tmp/.sandbox-sdk/secret-names.json',v['secretNames'])
put(v['markerPath'],v['marker'])`,
)}`;

/**
 * Writes base64 from stdin to a file atomically: into an exclusive temporary file next to the target,
 * then renamed over it. `put PATH MODE` does it in one call; a file larger than one chunk is
 * `begin PATH` (prints the temporary file), `chunk TMP OFFSET` per chunk, then `commit PATH TMP MODE`,
 * or `abort TMP`. A symlink is followed to its target. Exits 44 when the parent directory is missing,
 * 21 for a directory (or a symlink to one), 22 for a symlink loop, 23 for anything else that is not a
 * regular file and 24 when a parent is not a directory. Without a mode an existing file keeps its mode
 * and a new one gets 0644. A file with other hard links is rewritten in place so the links keep sharing
 * it: its space is allocated first, so a full disk fails the write (exit 28) before the file changes. A
 * failed `put` or `commit` removes the temporary file.
 */
const writeSource = `import base64,errno,os,stat,sys,tempfile
def no(c,w):
 sys.stderr.write(w+'\\n')
 sys.exit(c)
def data(): return base64.b64decode(sys.stdin.buffer.read())
def check(p):
 if not os.path.basename(p): no(21,'is a directory')
 try: st=os.stat(p)
 except FileNotFoundError: st=None
 except NotADirectoryError: no(24,'a parent is not a directory')
 except OSError as x:
  if x.errno==errno.ELOOP: no(22,'too many levels of symbolic links')
  raise
 if st is not None and stat.S_ISDIR(st.st_mode): no(21,'is a directory')
 if st is not None and not stat.S_ISREG(st.st_mode): no(23,'not a regular file')
 q=os.path.realpath(p)
 d=os.path.dirname(q)
 if not os.path.lexists(d): no(44,'the parent directory does not exist')
 if not os.path.isdir(d): no(24,'a parent is not a directory')
 return st,q,d
def commit(p,t,m):
 try:
  st,q,d=check(p)
  if st is not None and st.st_nlink>1:
   n=os.stat(t).st_size
   fd=os.open(q,os.O_WRONLY)
   try:
    if n:
     try: os.posix_fallocate(fd,0,n)
     except OSError as x:
      if x.errno==errno.ENOSPC: no(28,'no space left on device')
      raise
    with open(t,'rb') as s:
     o=0
     while True:
      b=s.read(1048576)
      if not b: break
      os.pwrite(fd,b,o)
      o+=len(b)
    os.ftruncate(fd,n)
   finally: os.close(fd)
   if m: os.chmod(q,int(m,8))
  else:
   os.chmod(t,int(m,8) if m else stat.S_IMODE(st.st_mode) if st is not None else 0o644)
   try: os.rename(t,q)
   except IsADirectoryError: no(21,'is a directory')
 finally:
  if os.path.lexists(t): os.unlink(t)
op=sys.argv[1]
p=os.fsencode(sys.argv[2])
if op in ('put','begin'):
 st,q,d=check(p)
 fd,t=tempfile.mkstemp(dir=d,prefix=b'.sandbox-sdk-write.')
 if op=='begin':
  os.close(fd)
  sys.stdout.write(os.fsdecode(t))
 else:
  try:
   with os.fdopen(fd,'wb') as f: f.write(data())
  except BaseException:
   os.unlink(t)
   raise
  commit(p,t,sys.argv[3])
elif op=='chunk':
 fd=os.open(p,os.O_WRONLY)
 mv=memoryview(data())
 o=int(sys.argv[3])
 while mv:
  n=os.pwrite(fd,mv,o)
  mv=mv[n:]
  o+=n
 os.close(fd)
elif op=='commit': commit(p,os.fsencode(sys.argv[3]),sys.argv[4])
elif op=='abort':
 try: os.unlink(p)
 except FileNotFoundError: pass`;

/** A {@link writeSource} step. `mode` is octal permission bits, or empty to keep or default them. */
export const writeCommand = (...args: string[]) =>
  `python3 -I -S -c ${quote(writeSource)} ${args.map(quote).join(" ")}`;

export const modeArg = (mode: number | undefined) =>
  mode === undefined ? "" : (mode & 0o7777).toString(8);

/**
 * Prints a file's size, a newline, then base64 of up to `argv[3]` bytes from offset `argv[2]`. Exits
 * 44 when the file does not exist, 45 for a directory and 46 for anything else that is not a regular
 * file (a device or pipe, which can stream without end or block).
 */
const readSource = `import base64,os,stat,sys
try: fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NONBLOCK)
except FileNotFoundError: sys.exit(44)
except IsADirectoryError: sys.exit(45)
st=os.fstat(fd)
if stat.S_ISDIR(st.st_mode): sys.exit(45)
if not stat.S_ISREG(st.st_mode): sys.exit(46)
o=int(sys.argv[2])
n=int(sys.argv[3])
b=b''
while len(b)<n:
 c=os.pread(fd,n-len(b),o+len(b))
 if not c: break
 b+=c
sys.stdout.write('%d\\n'%st.st_size+base64.b64encode(b).decode())`;

export const readCommand = (path: string, offset: number, length: number) =>
  `python3 -I -S -c ${quote(readSource)} ${quote(path)} ${offset} ${length}`;

/**
 * Kills every process group holding a process tagged with run `$1`. It first leaves the run's file in
 * the killed directory, so a command whose request has not started yet exits before it runs. Tagged
 * processes are found by
 * their environment, read through sudo so root-owned children count, and each one's whole group is
 * killed, so children that cleared their environment die with it. Exits 0 once no tagged process is
 * left, 1 when some are still alive after about two seconds.
 */
const killer = [
  `t="${runTag}=$1"`,
  `mkdir -p ${killedDir} && : > ${killedDir}/"$1" || exit 1`,
  `i=0`,
  `while :; do`,
  `  g=$(sudo -n grep -l -s -a -F -e "$t" /proc/[0-9]*/environ 2>/dev/null | while IFS=/ read -r _ _ p _; do ps -o pgid= -p "$p" 2>/dev/null; done | sort -u)`,
  `  [ -n "$g" ] || exit 0`,
  `  for x in $g; do [ "$x" -gt 1 ] && sudo -n kill -KILL -- "-$x" 2>/dev/null; done`,
  `  [ "$i" -lt 40 ] || exit 1`,
  `  i=$((i + 1)); sleep 0.05`,
  `done`,
].join("\n");

export const killCommand = (tag: string) => `sh -c ${quote(killer)} sh ${quote(tag)}`;
