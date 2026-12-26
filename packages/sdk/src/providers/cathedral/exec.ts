/**
 * Guest command supervisor, process-group cancellation, and chunked file transfer helpers
 * for Cathedral confidential sandboxes. Every user command runs in its own `setsid` session
 * and process group so timeout/abort kills the entire remote process group cleanly, and
 * large stdout/stderr streams are drained from guest files without truncation.
 */
import { quote } from "../../shared/shell.js";

/** Where every command's process-group record, cancel marker, stdin and output live. */
export const execDir = "/tmp/.sandbox-sdk/exec";

/** Output up to this many bytes per stream comes back inline; larger output is drained from its file. */
export const inlineBytes = 262_144;

/** Bytes per chunked read: base64 fits well inside one exec answer. */
export const readChunkBytes = 368_640;

/** Bytes per chunked upload: base64 keeps each request compact. */
export const writeChunkBytes = 524_288;

/** First line of the answer trailer printed on stdout once the command exits. */
export const trailerPrefix = "sandbox-sdk-exit:";

export const wrapper = [
  `d=${execDir}; t="$d/$3"`,
  `f() { echo "sandbox-sdk: cannot record the command under $d" >&2; exit 125; }`,
  `{ echo $$ > "$t"; } 2>/dev/null || f`,
  `if [ -e "$t.cancel" ]; then rm -f "$t" "$t.cancel"; exit 137; fi`,
  `cd -- "$1" || { rm -f "$t"; exit 1; }`,
  `sh -c "$2"`,
].join("\n");

export const supervisor = [
  `i=$1; shift`,
  `d=${execDir}; t="$d/$3"`,
  `f() { echo "sandbox-sdk: cannot record the command under $d" >&2; exit 125; }`,
  `[ -d "$d" ] || mkdir -p "$d" 2>/dev/null || f`,
  `n=/dev/null`,
  `if [ -n "$4" ]; then printf %s "$4" | base64 -d > "$t.in" 2>/dev/null || f; n="$t.in"; fi`,
  `setsid -w sh -c "$i" -- "$1" "$2" "$3" < "$n" > "$t.out" 2> "$t.err"; s=$?`,
  `rm -f "$t.in"`,
  `g=`,
  `{ read -r g < "$t"; } 2>/dev/null`,
  `case $g in '' | *[!0-9]* | 0*) g= ;; esac`,
  `if [ -n "$g" ] && [ "$g" -gt 1 ]; then e=$(kill -0 -"$g" 2>&1) || case $e in *"No such process"*) rm -f "$t" ;; esac; fi`,
  `o=$(wc -c < "$t.out" 2>/dev/null) || o=-1`,
  `r=$(wc -c < "$t.err" 2>/dev/null) || r=-1`,
  `if [ "$o" -ge 0 ] && [ "$o" -le ${inlineBytes} ]; then cat "$t.out"; rm -f "$t.out"; fi`,
  `if [ "$r" -ge 0 ] && [ "$r" -le ${inlineBytes} ]; then cat "$t.err" >&2; rm -f "$t.err"; fi`,
  `printf '\\n%s%s %s %s %s\\n' '${trailerPrefix}' "$3" "$s" "$o" "$r"`,
].join("\n");

/** Builds the supervised shell command for one user command. */
export function wrappedCommand(input: {
  cwd: string;
  command: string;
  tag: string;
  stdin: string | undefined;
  env: Record<string, string>;
}): string {
  const stdin =
    input.stdin === undefined ? "" : Buffer.from(input.stdin, "utf8").toString("base64");

  const assignments = Object.entries(input.env).map(([key, value]) => quote(`${key}=${value}`));

  const command = assignments.length
    ? `exec env ${assignments.join(" ")} sh -c ${quote(input.command)}`
    : input.command;

  return `set -- ${[wrapper, input.cwd, command, input.tag, stdin].map(quote).join(" ")}\n${supervisor}`;
}

export const killer = [
  `d=${execDir}; t="$d/$1"`,
  `[ -d "$d" ] || mkdir -p "$d" || exit 1`,
  `{ : > "$t.cancel"; } 2>/dev/null || exit 1`,
  `p=`,
  `read -r p < "$t" 2>/dev/null`,
  `[ -n "$p" ] || exit 0`,
  `case $p in *[!0-9]* | 0*) exit 1 ;; esac`,
  `[ "$p" -gt 1 ] || exit 1`,
  `gone() { e=$(kill -0 -"$p" 2>&1) && return 1; case $e in *"No such process"*) return 0;; esac; return 2; }`,
  `i=0`,
  `while :; do`,
  `  kill -KILL -"$p" 2>/dev/null`,
  `  gone; r=$?`,
  `  [ "$r" -eq 0 ] && break`,
  `  [ "$r" -eq 1 ] && [ "$i" -lt 40 ] || exit 1`,
  `  i=$((i + 1)); sleep 0.05`,
  `done`,
  `rm -f "$t" "$t.cancel" "$t.out" "$t.err" "$t.in"`,
  `exit 0`,
].join("\n");

export function killCommand(tag: string): string {
  return `set -- ${quote(tag)}\n${killer}`;
}

const reader = [
  `[ -e "$1" ] || { echo SDK_FILE_NOT_FOUND; exit 0; }`,
  `[ -f "$1" ] || { echo SDK_NOT_A_FILE; exit 0; }`,
  `s=$(wc -c < "$1") || exit 1`,
  `echo "$s"`,
  `tail -c +$(($2 + 1)) -- "$1" | head -c "$3" | base64 -w0`,
].join("\n");

export function readCommand(path: string, offset: number, length: number): string {
  return `set -- ${[path, String(offset), String(length)].map(quote).join(" ")}\n${reader}`;
}

const writer = [
  `set -e`,
  `mkdir -p -- "$(dirname -- "$1")"`,
  `printf %s "$2" | base64 -d > "$1"`,
  `[ -n "$3" ] || exit 0`,
  `[ -z "$4" ] || chmod "$4" -- "$1"`,
  `mv -fT -- "$1" "$3" || { rm -f -- "$1"; exit 1; }`,
].join("\n");

export function writeCommand(input: {
  file: string;
  chunk: Uint8Array;
  target?: string;
  mode?: number;
}): string {
  const args = [
    input.file,
    Buffer.from(input.chunk).toString("base64"),
    input.target ?? "",
    input.mode === undefined ? "" : input.mode.toString(8),
  ];

  return `set -- ${args.map(quote).join(" ")}\n${writer}`;
}

const joiner = [
  `set -e`,
  `: > "$1"`,
  `i=0`,
  `while [ "$i" -lt "$2" ]; do cat -- "$1.$i" >> "$1"; rm -f -- "$1.$i"; i=$((i + 1)); done`,
  `[ -z "$4" ] || chmod "$4" -- "$1"`,
  `mv -fT -- "$1" "$3" || { rm -f -- "$1"; exit 1; }`,
].join("\n");

export function joinCommand(input: {
  staging: string;
  parts: number;
  target: string;
  mode?: number;
}): string {
  const args = [
    input.staging,
    String(input.parts),
    input.target,
    input.mode === undefined ? "" : input.mode.toString(8),
  ];

  return `set -- ${args.map(quote).join(" ")}\n${joiner}`;
}

export function discardCommand(staging: string): string {
  return `set -- ${quote(staging)}\nrm -f -- "$1" "$1".*`;
}
