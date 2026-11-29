import { setTimeout as sleep } from "node:timers/promises";
import type { TenkiSession as Session } from "./provider.js";
import { SandboxError } from "../../errors.js";
import { deadline } from "./deadline.js";
import { failure, tenkiError } from "./errors.js";

/** SDK 1.4.1 waits for stream EOF even after RUNNING, and does not recover a
 * silent stream. Reserve the rest of the original budget for bounded refreshes.
 * Successful streams keep their existing path and make no additional RPCs.
 */
export async function waitReady(
  value: Session,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  const running = () => value.state === "RUNNING";

  if (signal?.aborted) throw failure("Creation aborted", "aborted");

  // Match native create(): a running allocation with route credentials needs
  // no control-plane readiness stream before its first data-plane operation.
  if (running() && value.dataPlaneRPC !== undefined && value.dataPlaneRPC()) return;

  try {
    await deadline(
      (signal) => value.waitReady(timeoutMs, signal),
      Math.min(5000, timeoutMs / 2),
      signal,
    );

    return;
  } catch (error) {
    if (signal?.aborted) throw failure("Creation aborted", "aborted");

    if (tenkiError(error).code !== "timeout") throw error;
  }

  // The stream may already have delivered RUNNING plus route credentials, but
  // failed to close. Its parsed state is sufficient; do not add a polling RPC.
  if (running()) return;
  let lastError: unknown;

  while (Date.now() < end) {
    if (signal?.aborted) throw failure("Creation aborted", "aborted");

    try {
      await deadline(() => value.refresh(), Math.min(10_000, end - Date.now()), signal);

      if (signal?.aborted) throw failure("Creation aborted", "aborted");

      if (running()) return;

      if (["TERMINATED", "TERMINATING"].includes(value.state))
        throw failure("Session terminated before readiness", "not_found");
    } catch (error) {
      const code = tenkiError(error).code;

      if (["auth", "not_found", "invalid_argument", "aborted"].includes(code)) throw error;
      lastError = error;
    }

    const remaining = end - Date.now();

    if (remaining > 0) {
      try {
        await sleep(Math.min(1000, remaining), undefined, { signal });
      } catch {
        throw failure("Creation aborted", "aborted");
      }
    }
  }

  // The create boundary sanitizes this native error before exposing it. Keep
  // it until then so polling transport failures do not disappear as timeouts.
  throw new SandboxError("Luxor session did not become ready within its readiness budget.", {
    code: "timeout",
    provider: "tenki",
    sandboxId: value.id,
    cause: lastError,
  });
}

// Links /workspace to durable disk once per sandbox, under a lock.
export const workspaceSetup = `workspace=globals().get('v',{}).get('workspace','/workspace')
home=os.path.join(os.path.dirname(workspace),'home','tenki')
tmp=os.path.join(os.path.dirname(workspace),'tmp')
os.makedirs(home+'/.sandbox-sdk',exist_ok=True)
os.makedirs(tmp,exist_ok=True)
import fcntl
with open(home+'/.sandbox-sdk/setup.lock','w') as setup_lock:
 fcntl.flock(setup_lock,fcntl.LOCK_EX)
 if not os.path.exists(home+'/.sandbox-sdk/prepared'):
  if not os.path.exists(workspace):
   os.makedirs(home+'/workspace',exist_ok=True)
   try: os.symlink(home+'/workspace',workspace)
   except FileExistsError: pass
  elif not os.path.islink(workspace) and not os.path.exists(home+'/workspace'):
   os.rename(workspace,home+'/workspace'); os.symlink(home+'/workspace',workspace)
  with open(home+'/.sandbox-sdk/prepared','w'): pass
if not os.path.exists(tmp+'/.sandbox-sdk'):
 try: os.symlink(home+'/.sandbox-sdk',tmp+'/.sandbox-sdk')
 except FileExistsError: pass
`;

/** Shared by both supervisors once `v` is loaded: workspace setup, a /proc snapshot that
 * `stable()` compares against to see whether the command left processes behind, and the
 * command environment, with SUDO_UID naming the tenki user under root. */
export const supervisorSetup = `${workspaceSetup}
def processes():
 ids=set()
 for e in os.scandir('/proc'):
  if not e.name.isdecimal(): continue
  try: ids.add((e.name,e.inode()))
  except FileNotFoundError: continue
  if len(ids)>4096: return None
 return ids
before=processes()
def stable():
 after=processes()
 return before is not None and after is not None and after.issubset(before)
env={**os.environ,**v['env'],'PWD':v['cwd']}
if os.geteuid()==0 and 'SUDO_UID' not in env:
 try: env['SUDO_UID']=str(pwd.getpwnam('tenki').pw_uid)
 except KeyError: pass`;
