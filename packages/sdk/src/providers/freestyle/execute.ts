import { guestSpec } from "../../shared/wire.js";
import type { ExecInput, ExecResult } from "../../provider.js";
import { guestProcess, guestPump, zygoteSupervisor } from "../../shared/guest.js";
import { pagedExecute, pagedPrologue, pagedRun, type PagedGuest } from "../../shared/paged-exec.js";
import { failure } from "./errors.js";

export const supervisorPath = "/var/lib/sandbox-sdk-exec-v2.py";

// The one-shot launcher travels in the exec request; nothing is installed.
// Small results return inline; large output uses bounded native ranged reads.
export const supervisor = `import os,sys,marshal,_signal as signal,select,time,fcntl
${guestProcess}
${guestPump}
root=sys.argv[1]
v=marshal.loads(bytes.fromhex(sys.stdin.read()))
if v.get('files') is not None:
 previous_umask=os.umask(0o077)
 os.makedirs('/workspace',exist_ok=True)
 os.makedirs('/tmp/.sandbox-sdk',exist_ok=True)
 for path,content in v['files']:
  os.makedirs(os.path.dirname(path),exist_ok=True)
  tmp=path+'.'+str(os.getpid())
  try:
   with open(tmp,'w') as f: f.write(content)
   os.replace(tmp,path)
  finally:
   if os.path.exists(tmp): os.unlink(tmp)
 os.umask(previous_umask)
os.makedirs(root,mode=0o700,exist_ok=True)
# Keep small completed responses until their request deadline has passed.
# Sweep expired responses inline, so no ack RPC or background daemon is needed.
${pagedPrologue}
${pagedRun}
`;

const launch = zygoteSupervisor(supervisor);

export interface ExecutionGuest extends PagedGuest {
  /** The sandbox ID. */
  readonly id: string;
  exec(command: string, stdin: string, timeoutMs: number, signal?: AbortSignal): Promise<string>;
}

export async function execute(
  g: ExecutionGuest,
  input: ExecInput,
  files?: [string, string][],
): Promise<ExecResult> {
  return pagedExecute({
    guest: g,
    input,
    fail: (message, code) => failure(message, code),
    launch: (root, signal) =>
      g.exec(
        launch.command(g.id, root),
        guestSpec({
          files,
          command: input.command,
          env: input.env,
          cwd: input.cwd,
          stdin: input.stdin ?? "",
          timeoutMs: input.timeoutMs,
          activityPath: input.activityPath,
        }).toString("hex"),
        input.timeoutMs + 5000,
        signal,
      ),
  });
}
