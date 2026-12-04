/**
 * The guest scripts every tesser command runs under. Commands run over SSH as `ubuntu`, which has
 * passwordless sudo. Closing an SSH channel does not stop what it started, so each command gets a
 * process group of its own, recorded in a file, which the adapter kills itself on a timeout or abort.
 */
import { quote } from "../../shared/shell.js";

/** Where each command's process-group record and cancel marker live. */
export const execDir = "/tmp/.sandbox-sdk/exec";

/** The environment file every command sources: the create's `env`, one `export` line each. */
export const envPath = "/var/lib/sandbox-sdk/env";

/**
 * Runs as `setsid -w sh -c wrapper -- record cwd command`, so `$$` leads a new session and process
 * group. It records that PID before it checks for a cancel marker, and the killer writes the marker
 * before it reads the PID, so a cancel that reaches the guest first either stops the command from
 * starting (exit 137) or finds its group to kill. A missing cwd is a non-zero exit, like a failed `cd`.
 */
const wrapper = [
  `{ echo $$ > "$1"; } 2>/dev/null || { echo "sandbox-sdk: cannot record the command" >&2; exit 125; }`,
  `if [ -e "$1.cancel" ]; then rm -f "$1" "$1.cancel"; exit 137; fi`,
  `if [ -r ${envPath} ]; then set -a; . ${envPath}; set +a; fi`,
  `cd -- "$2" || exit 1`,
  `sh -c "$3"`,
].join("\n");

/**
 * The SSH command for one user command: {@link wrapper} in a new session, whose exit status it passes
 * on once the record is gone. stdin is the channel's.
 */
export function wrappedCommand(input: {
  cwd: string;
  command: string;
  tag: string;
  env: Record<string, string>;
}): string {
  const assignments = Object.entries(input.env).map(([key, value]) => quote(`${key}=${value}`));

  const command = assignments.length
    ? `exec env ${assignments.join(" ")} sh -c ${quote(input.command)}`
    : input.command;

  const record = `${execDir}/${input.tag}`;

  return [
    `mkdir -p ${execDir} 2>/dev/null`,
    `setsid -w sh -c ${quote(wrapper)} sh ${quote(record)} ${quote(input.cwd)} ${quote(command)}`,
    `s=$?; rm -f ${quote(record)}; exit $s`,
  ].join("; ");
}

/**
 * Kills one command's process group: `$1` is its record. It writes the cancel marker first, then reads
 * the PID. No record means the wrapper has not passed its marker check yet (the marker stops it) or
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
  `[ -n "$p" ] || exit 0`,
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
  `rm -f "$t" "$t.cancel"`,
].join("\n");

export const killCommand = (tag: string) =>
  `sh -c ${quote(killer)} sh ${quote(`${execDir}/${tag}`)}`;

/**
 * The one guest step a new box needs: `/workspace` owned by `ubuntu`, then, from a JSON document on
 * stdin, the environment file, the core's secret-names record and last the marker, each written
 * atomically. The marker is last: a lookup that sees it knows setup finished.
 */
export const setupCommand = `sudo -n mkdir -p /workspace /var/lib/sandbox-sdk && sudo -n chown ubuntu:ubuntu /workspace /var/lib/sandbox-sdk && python3 -c ${quote(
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

/** `env` as the lines of {@link envPath}. */
export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${quote(value)}\n`)
    .join("");
}
