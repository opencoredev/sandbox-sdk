import type { Sandbox } from "@beadrun/sdk";
import { SandboxError, type ExecInput, type ExecResult } from "../../provider.js";
import { python } from "../../shared/guest.js";
import { quote } from "../../shared/shell.js";

// The directory exists before launch. Holding its lock through spawn and receipt publication lets
// cancellation either prevent a late launch or find the exact process group to stop.
const launch = `import fcntl,os,signal,subprocess,sys
d,command=sys.argv[1:]
try: fd=os.open(d,os.O_RDONLY)
except FileNotFoundError: sys.exit(125)
with open('/dev/null','rb') as empty:
 fcntl.flock(fd,fcntl.LOCK_EX)
 if not os.path.isdir(d): sys.exit(125)
 with open(d+'/stdin','rb') if os.path.exists(d+'/stdin') else empty as source:
  p=subprocess.Popen(['/bin/sh','-c',command],stdin=source,start_new_session=True)
  try:
   with open('/proc/%d/stat'%p.pid) as stat: birth=stat.read().rsplit(')',1)[1].split()[19]
   with open(d+'/pid','w') as receipt: receipt.write('%d %s'%(p.pid,birth))
  except BaseException:
   try: os.killpg(p.pid,signal.SIGKILL)
   except ProcessLookupError: pass
   p.wait()
   raise
 os.close(fd)
 code=p.wait()
 sys.exit(code if code>=0 else 128-code)`;

const cancel = `import fcntl,os,shutil,signal,sys,time
d=sys.argv[1]
try: fd=os.open(d,os.O_RDONLY)
except FileNotFoundError: sys.exit(0)
fcntl.flock(fd,fcntl.LOCK_EX)
if not os.path.isdir(d): sys.exit(0)
try:
 with open(d+'/pid') as receipt: pid,birth=receipt.read().split()
except FileNotFoundError:
 shutil.rmtree(d); sys.exit(0)
pid=int(pid)
def fields(pid):
 try:
  with open('/proc/%s/stat'%pid) as stat: return stat.read().rsplit(')',1)[1].split()
 except FileNotFoundError: return None
def live():
 group=fields(pid)
 if group and group[19]!=birth: return False
 for child in os.listdir('/proc'):
  if child.isdigit():
   info=fields(child)
   if info and int(info[2])==pid and info[0]!='Z': return True
 return False
end=time.monotonic()+5
while live():
 try: os.killpg(pid,signal.SIGKILL)
 except ProcessLookupError: break
 if time.monotonic()>=end: sys.exit(1)
 time.sleep(.01)
shutil.rmtree(d)`;

const stopped: ExecResult = { exitCode: null, timedOut: true };

export async function execute(box: Sandbox, input: ExecInput): Promise<ExecResult> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(input.timeoutMs),
    ...(input.signal ? [input.signal] : []),
  ]);

  if (signal.aborted) return stopped;
  const dir = `/tmp/opencore-bead-${crypto.randomUUID()}`;

  const unknown = () =>
    new SandboxError(
      "Command termination could not be confirmed. Destroy the sandbox before retrying.",
      {
        provider: "bead",
        sandboxId: box.id,
        code: "outcome_unknown",
      },
    );

  try {
    const prepared = await box.run(`mkdir -m 700 -- ${quote(dir)}`, { timeout: 10 });

    if (prepared.exitCode !== 0) throw new Error("Could not prepare command input");

    if (input.stdin !== undefined && !signal.aborted)
      await box.files.write(`${dir}/stdin`, input.stdin);

    let exitCode: number | null = null;

    if (!signal.aborted) {
      for await (const event of box.run(python(launch, dir, input.command), {
        cwd: input.cwd,
        env: input.env,
        stream: true,
        timeout: Math.max(1, Math.ceil(input.timeoutMs / 1000)) + 10,
        signal,
      })) {
        if (event.type === "exit") exitCode = event.exitCode;
        else if (event.type !== "start") input.onChunk({ stream: event.type, text: event.data });
      }
    }

    if (!signal.aborted) {
      await box.run(`rm -rf -- ${quote(dir)}`, { timeout: 10 });

      return { exitCode, timedOut: false };
    }
  } catch (error) {
    await terminate();

    if (!signal.aborted) throw error;

    return stopped;
  }

  await terminate();

  return stopped;

  async function terminate() {
    try {
      const result = await box.run(python(cancel, dir), { timeout: 10 });

      if (result.exitCode === 0) return;
    } catch {
      // The transport may have failed while the command was starting.
    }

    throw unknown();
  }
}
