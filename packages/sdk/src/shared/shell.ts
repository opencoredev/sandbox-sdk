/** Quote one value as a single POSIX shell word. Safe for any string, including quotes and newlines. */
export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Shell lines that kill the process group whose leader's PID is in `$p`, after checking `$p` is a plain
 * number above 1 (`kill -KILL -1` would signal every process). They exit 0 only once `kill -0` answers
 * "No such process" for the group; any other answer, or a group still alive after `tries` retries 50 ms
 * apart, exits 1. `gone` returns 0 when the group is gone, 1 while a member still exists (a killed process
 * stays until reaped), 2 when `kill` failed another way. With `sudo`, every signal and check goes through
 * `sudo -n` when it works, so root-owned members die too. dash, the images' sh, refuses `--` before a
 * negative PID in its builtin: `kill -KILL -PID` names the group. The external `kill` that sudo runs
 * takes `--`, and needs it before a negative PID.
 */
export function killGroup(tries: number, sudo: boolean): string[] {
  const kill = sudo ? "k" : "kill";
  const group = sudo ? "" : ` -"$p"`;

  return [
    `case $p in *[!0-9]* | 0*) exit 1 ;; esac`,
    `[ "$p" -gt 1 ] || exit 1`,
    ...(sudo
      ? [
          `u=; sudo -n true 2>/dev/null && u=1`,
          `k() { if [ -n "$u" ]; then sudo -n kill "$1" -- -"$p"; else kill "$1" -"$p"; fi; }`,
        ]
      : []),
    `gone() { e=$(${kill} -0${group} 2>&1) && return 1; case $e in *"No such process"*) return 0;; esac; return 2; }`,
    `i=0`,
    `while :; do`,
    `  ${kill} -KILL${group} 2>/dev/null`,
    `  gone; r=$?`,
    `  [ "$r" -eq 0 ] && break`,
    `  [ "$r" -eq 1 ] && [ "$i" -lt ${tries} ] || exit 1`,
    `  i=$((i + 1)); sleep 0.05`,
    `done`,
  ];
}
