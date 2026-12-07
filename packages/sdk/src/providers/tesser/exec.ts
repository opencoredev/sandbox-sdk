/**
 * The guest scripts every tesser command runs under. Commands run over SSH as `ubuntu`, which has
 * passwordless sudo. Closing an SSH channel does not stop what it started, so each command gets a
 * session and process group of its own, recorded in a file, which the adapter kills itself on a
 * timeout or abort.
 *
 * The command, its environment and its stdin travel on the SSH channel's stdin, never in an argument:
 * arguments show up in the local process list, in the guest's `/proc/<pid>/cmdline`, and fail with
 * E2BIG past the kernel's argument limit.
 */
import { quote } from "../../shared/shell.js";

/** Where each command's process-group record and cancel marker live. */
export const execDir = "/tmp/.sandbox-sdk/exec";

/** The environment every command starts with: the create's `env`, as a JSON object of strings. */
export const envPath = "/var/lib/sandbox-sdk/env.json";

/**
 * Reads a frame from fd 0 with unbuffered reads, so every byte after it is still the user's stdin:
 * a 4-byte big-endian length and a JSON header `{ cwd, command, env, record, activity, stdin }`. It
 * forks a child that starts a new session (its PID leads the process group) and records that PID
 * before it checks for a cancel marker; the killer writes the marker before it reads the PID, so a
 * cancel that reaches the guest first either stops the command from starting (exit 137) or finds its
 * group to kill. When `activity` is set, the launcher maintains that file for idle reaping. The
 * child keeps fd 0 when the header says stdin follows and gets /dev/null otherwise, inherits stdout
 * and stderr, so output streams as it is written, and runs `sh` on a 0600 script file next to the
 * record with the environment file overlaid by the call's `env`, keeping the command out of
 * `/proc/<pid>/cmdline` too. The parent waits, removes the record, script and activity file, and
 * exits with the child's status (128 + signal for a killed child). A missing cwd is exit 1, like a
 * failed `cd`.
 */
const launcherSource = `import json,os,select,sys
def rd(n):
 b=b''
 while len(b)<n:
  c=os.read(0,n-len(b))
  if not c: os._exit(125)
  b+=c
 return b
def wr(fd,d):
 mv=memoryview(d)
 while mv:
  n=os.write(fd,mv)
  mv=mv[n:]
h=json.loads(rd(int.from_bytes(rd(4),'big')))
r=h['record']
act=h.get('activity')
try: os.makedirs(os.path.dirname(r),mode=0o700,exist_ok=True)
except OSError: pass
if act:
 try:
  os.makedirs(os.path.dirname(act),mode=0o700,exist_ok=True)
  f=os.open(act,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
  os.close(f)
 except OSError: pass
e=dict(os.environ)
try:
 with open(${JSON.stringify(envPath)}) as f: v=json.load(f)
 if isinstance(v,dict): e.update({k:x for k,x in v.items() if isinstance(k,str) and isinstance(x,str)})
except (OSError,ValueError): pass
e.update(h['env'])
if not h['stdin']:
 n=os.open(os.devnull,os.O_RDONLY)
 os.dup2(n,0)
 os.close(n)
o_r,o_w=os.pipe()
e_r,e_w=os.pipe()
p=os.fork()
if p==0:
 os.dup2(o_w,1)
 os.dup2(e_w,2)
 for fd in (o_r,o_w,e_r,e_w): os.close(fd)
 try:
  os.setsid()
  f=os.open(r,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
  os.write(f,str(os.getpid()).encode())
  os.close(f)
 except OSError:
  os.write(2,b'sandbox-sdk: cannot record the command\\n')
  os._exit(125)
 if os.path.exists(r+'.cancel'):
  for x in (r,r+'.cancel',act):
   if x:
    try: os.unlink(x)
    except OSError: pass
  os._exit(137)
 try: os.chdir(h['cwd'])
 except OSError as x:
  os.write(2,('sh: cd: %s: %s\\n'%(h['cwd'],x.strerror)).encode('utf-8','replace'))
  os._exit(1)
 c=h['command']
 try:
  f=os.open(r+'.sh',os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
  os.write(f,c.encode('utf-8','surrogateescape'))
  os.close(f)
 except OSError:
  os.write(2,b'sandbox-sdk: cannot stage the command\\n')
  os._exit(125)
 try: os.execvpe('sh',['sh',r+'.sh'],e)
 except (OSError,ValueError): os._exit(127)
os.close(0)
os.close(o_w)
os.close(e_w)
pipes={o_r:1,e_r:2}
while pipes:
 try: ready=select.select(list(pipes),[],[])[0]
 except InterruptedError: continue
 for fd in ready:
  try: d=os.read(fd,8192)
  except OSError: d=b''
  if d:
   try: wr(pipes[fd],d)
   except OSError: pass
  else:
   os.close(fd)
   del pipes[fd]
while True:
 try:
  s=os.waitpid(p,0)[1]
  break
 except InterruptedError: pass
for x in (r,r+'.sh',act):
 if x:
  try: os.unlink(x)
  except OSError: pass
os._exit(128+os.WTERMSIG(s) if os.WIFSIGNALED(s) else os.WEXITSTATUS(s))`;

/**
 * The SSH command for every user command. It holds no part of the command, so it is the same short
 * string every time; {@link execFrame} is its stdin. `-I -S`: the guest's working directory, PYTHON*
 * variables and site packages can't shadow the standard library.
 */
export const launcher = `python3 -I -S -c ${quote(launcherSource)}`;

/** The launcher's stdin for one command: the framed header, then the user's stdin when there is one. */
export function execFrame(input: {
  cwd: string;
  command: string;
  tag: string;
  env: Record<string, string>;
  stdin: string | undefined;
  activityPath?: string;
}): Buffer {
  const header = Buffer.from(
    JSON.stringify({
      cwd: input.cwd,
      command: input.command,
      env: input.env,
      record: `${execDir}/${input.tag}`,
      activity: input.activityPath ?? null,
      stdin: input.stdin !== undefined,
    }),
    "utf8",
  );

  const length = Buffer.alloc(4);

  length.writeUInt32BE(header.length);

  return Buffer.concat([
    length,
    header,
    input.stdin === undefined ? Buffer.alloc(0) : Buffer.from(input.stdin, "utf8"),
  ]);
}

/**
 * Kills one command's process group: `$1` is its record. It writes the cancel marker first, then reads
 * the PID. No record means the launcher has not passed its marker check yet (the marker stops it) or
 * already finished, so it exits 0. A record that is not a plain number above 1 exits 1 without a kill
 * (`kill -KILL -1` would signal every process). Otherwise it kills the group as `ubuntu` and through
 * sudo, so a command's root children die too, and exits 0 once the group is gone; a group still alive
 * after about two seconds exits 1.
 */
const killer = [
  `t=$1`,
  `mkdir -p ${execDir} 2>/dev/null`,
  `{ : > "$t.cancel"; } 2>/dev/null || exit 1`,
  `p=`,
  `read -r p < "$t" 2>/dev/null`,
  `[ -n "$p" ] || { [ -n "$2" ] && rm -f -- "$2"; exit 0; }`,
  `case $p in *[!0-9]* | 0*) exit 1 ;; esac`,
  `[ "$p" -gt 1 ] || exit 1`,
  `i=0`,
  `while :; do`,
  // dash's kill builtin takes the group as -PID; sudo's /bin/kill wants -- first.
  `  kill -KILL -"$p" 2>/dev/null; sudo -n kill -KILL -- -"$p" 2>/dev/null`,
  `  e=$(kill -0 -"$p" 2>&1) || case $e in *"No such process"*) break ;; esac`,
  `  [ "$i" -lt 40 ] || exit 1`,
  `  i=$((i + 1)); sleep 0.05`,
  `done`,
  `rm -f "$t" "$t.cancel" "$t.sh"`,
  `[ -n "$2" ] && rm -f -- "$2" || true`,
].join("\n");

export const killCommand = (tag: string, activityPath?: string) =>
  `sh -c ${quote(killer)} sh ${quote(`${execDir}/${tag}`)} ${quote(activityPath ?? "")}`;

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

/** `env` as the contents of {@link envPath}. */
export const envFile = (env: Record<string, string>): string => JSON.stringify(env);

/**
 * Writes stdin to `argv[1]` atomically: into an exclusive temporary file next to the target, then
 * renamed over it. A symlink is followed to its target. Exits 44 when the parent directory is
 * missing, 21 for a directory (or a symlink to one), 22 for a symlink loop, 23 for anything else
 * that is not a regular file and 24 when a parent is not a directory. Without a mode (`argv[2]`
 * empty) an existing file keeps its mode and a new one gets 0644. A file with other hard links is
 * rewritten in place so the links keep sharing it. The temporary file is removed on every failure.
 */
const writeSource = `import errno,os,stat,sys,tempfile
def no(c,w):
 sys.stderr.write(w+'\\n')
 sys.exit(c)
p=os.fsencode(sys.argv[1])
m=sys.argv[2]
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
fd,t=tempfile.mkstemp(dir=d,prefix=b'.sandbox-sdk-write.')
try:
 with os.fdopen(fd,'wb') as f:
  while True:
   b=sys.stdin.buffer.read(1048576)
   if not b: break
   f.write(b)
 if st is not None and st.st_nlink>1:
  with open(t,'rb') as s, open(q,'wb') as f:
   while True:
    b=s.read(1048576)
    if not b: break
    f.write(b)
  if m: os.chmod(q,int(m,8))
 else:
  os.chmod(t,int(m,8) if m else stat.S_IMODE(st.st_mode) if st is not None else 0o644)
  try: os.rename(t,q)
  except IsADirectoryError: no(21,'is a directory')
finally:
 if os.path.lexists(t): os.unlink(t)`;

/** The guest command that writes one file from stdin; see {@link writeSource} for its exit codes. */
export const writeCommand = (path: string, mode: number | undefined) =>
  `python3 -I -S -c ${quote(writeSource)} ${quote(path)} ${quote(
    mode === undefined ? "" : (mode & 0o7777).toString(8),
  )}`;
