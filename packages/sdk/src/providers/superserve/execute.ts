import { guestSpec } from "../../shared/wire.js";
import type { ExecInput, ExecResult } from "../../provider.js";
import { guestProcess, guestPump, zygoteSupervisor } from "../../shared/guest.js";
import { pagedExecute, pagedPrologue, pagedRun, type PagedGuest } from "../../shared/paged-exec.js";
import { failure } from "./errors.js";

// The one-shot launcher travels in the native exec request. Small results
// return inline; large output uses bounded native ranged reads.
export const supervisor = `import os,sys,marshal,_signal as signal,select,time,fcntl
${guestProcess}
${guestPump}
root=sys.argv[1]
v=marshal.loads(bytes.fromhex(sys.argv[2])) if len(sys.argv)>2 else marshal.loads(bytes.fromhex(sys.stdin.read()))
if 'envKeys' in v: v['env']={k:os.environ[k] for k in v['envKeys']}
os.makedirs(root,mode=0o700,exist_ok=True)
# Keep small completed responses until their request deadline has passed.
# Sweep expired responses inline, at most every 30 seconds, so no ack RPC or
# background daemon is needed and a busy sandbox does not rescan every run.
${pagedPrologue}
 if os.environ.get('SANDBOX_SDK_BOOTSTRAP') not in (None,'{}'):
  bootstrap=os.environ.pop('SANDBOX_SDK_BOOTSTRAP')
  if bootstrap=='{"env":{}}': initial={}
  else:
   import json
   initial=json.loads(bootstrap).get('env')
  if initial is not None: saved=initial
  if initial is not None and (initial or os.path.exists('/var/lib/sandbox-sdk-env.json')):
   import json
   os.makedirs(os.path.dirname('/var/lib/sandbox-sdk-env.json'),exist_ok=True)
   tmp='/var/lib/sandbox-sdk-env.json.'+str(os.getpid())
   fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
   with os.fdopen(fd,'w') as f: json.dump(saved,f)
   os.replace(tmp,'/var/lib/sandbox-sdk-env.json')
${pagedRun}
`;

const launch = zygoteSupervisor(supervisor);

export interface ExecutionGuest extends PagedGuest {
  /** The sandbox ID. */
  readonly id: string;
  exec(command: string, stdin: string, timeoutMs: number, signal?: AbortSignal): Promise<string>;
  run?(
    command: string,
    env: Record<string, string>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string>;
}

export async function execute(g: ExecutionGuest, input: ExecInput): Promise<ExecResult> {
  return pagedExecute({
    guest: g,
    input,
    fail: (message, code) => failure(message, code),
    launch: (root, signal) => {
      const spec = {
        command: input.command,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        activityPath: input.activityPath,
      };

      const oneShot = guestSpec({ ...spec, envKeys: Object.keys(input.env) }).toString("hex");
      const command = launch.command(g.id, root, oneShot);

      if (g.run && input.stdin === undefined && Buffer.byteLength(command) < 96 * 1024)
        return g.run(command, input.env, input.timeoutMs + 5000, signal);

      return g.exec(
        launch.command(g.id, root),
        guestSpec({ ...spec, env: input.env, stdin: input.stdin ?? "" }).toString("hex"),
        input.timeoutMs + 5000,
        signal,
      );
    },
  });
}
