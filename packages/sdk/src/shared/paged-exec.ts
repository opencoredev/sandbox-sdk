import type { ExecInput, ExecResult } from "../provider.js";
import { SandboxError, type ErrorCode } from "../errors.js";
import { python } from "./guest.js";
import { isBoolean, isNumber, isObject, isString } from "./narrow.js";
import { quote } from "./shell.js";

/** A guest that runs paged supervisors: Freestyle and Superserve. */
export interface PagedGuest {
  raw(command: string): Promise<string>;
  read(
    path: string,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
}

export interface PagedExecution {
  guest: PagedGuest;
  input: ExecInput;
  /** Runs the provider's supervisor for `root` and returns its first response page. */
  launch: (root: string, signal: AbortSignal) => Promise<string>;
  /** Builds the provider's own error, so messages keep its name and advice. */
  fail: (message: string, code?: ErrorCode) => SandboxError;
}

type Stream = "stdout" | "stderr";

type Decoders = Record<Stream, TextDecoder>;

const streams: readonly Stream[] = ["stdout", "stderr"];

/** One hex-encoded output chunk: `["stdout", "6869"]`. */
type OutputRecord = readonly [stream: Stream, hex: string, ...rest: unknown[]];

/** The cancellation program's answer: the last output records, and the streams that may have older ones it skipped. */
type Recovery = { chunks: unknown[]; lost: unknown[] };

/** The supervisor's first response: its result, up to three records and the output size. */
type FirstPage = {
  result: { exitCode: number | null; timedOut: boolean };
  chunks: unknown[];
  offset: number;
  size: number;
};

/** At most 8192 bytes, hex-encoded, plus slack. */
function isOutputRecord(value: unknown): value is OutputRecord {
  return (
    Array.isArray(value) &&
    (value[0] === "stdout" || value[0] === "stderr") &&
    isString(value[1]) &&
    value[1].length <= 21848
  );
}

function isRecovery(value: unknown): value is Recovery {
  return (
    isObject(value) &&
    "chunks" in value &&
    Array.isArray(value.chunks) &&
    "lost" in value &&
    Array.isArray(value.lost)
  );
}

function isFirstPage(value: unknown): value is FirstPage {
  return (
    isObject(value) &&
    "result" in value &&
    isObject(value.result) &&
    "exitCode" in value.result &&
    (value.result.exitCode === null || isNumber(value.result.exitCode)) &&
    "timedOut" in value.result &&
    isBoolean(value.result.timedOut) &&
    "chunks" in value &&
    Array.isArray(value.chunks) &&
    "offset" in value &&
    isNumber(value.offset) &&
    "size" in value &&
    isNumber(value.size)
  );
}

// Cancels run argv[1] and prints the last output records after byte offset argv[2], at most 64 KiB.
const cancelProgram = `import os,sys,fcntl,signal,shutil,time,json
root=sys.argv[1]
os.makedirs(root,mode=0o700,exist_ok=True)
with open(root+'/lock','w') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 with open(root+'/cancelled','w') as f: f.write('1')
 try:
  with open(root+'/pid') as f: pid=int(f.read())
 except FileNotFoundError: pid=None
 if pid and not os.path.exists(root+'/exit'):
  try: os.killpg(pid,signal.SIGKILL)
  except ProcessLookupError: pass
# Wait for reaping and pipe drainage before recovering the bounded output tail.
end=time.monotonic()+2
while pid and not os.path.exists(root+'/exit') and time.monotonic()<end: time.sleep(.01)
if pid and not os.path.exists(root+'/exit'): sys.exit(1)
# Stderr can be recorded ahead of stdout that was written before it and still filled the pipe, so
# each stream first gets a share of the tail. The rest goes to the newest records.
chunks=[]; lost=[]
start=int(sys.argv[2])
try:
 with open(root+'/out','rb') as f:
  size=os.fstat(f.fileno()).st_size
  window=max(start,size-1048576); f.seek(window)
  if window>start: f.readline()
  lines=list(f); newest=range(len(lines)-1,-1,-1); keep=set()
  names=dict(stdout=b'["stdout"',stderr=b'["stderr"')
  for name in names.values():
   share=16400
   for i in newest:
    if not lines[i].startswith(name): continue
    share-=len(lines[i])
    if share<0: break
    keep.add(i)
  left=65536-sum(len(lines[i]) for i in keep)
  for i in newest:
   if i in keep: continue
   left-=len(lines[i])
   if left<0: break
   keep.add(i)
  chunks=[json.loads(lines[i]) for i in sorted(keep)]
  lost=[s for s in names if window>start or any(i not in keep and lines[i].startswith(names[s]) for i in newest)]
except FileNotFoundError: pass
print(json.dumps(dict(chunks=chunks,lost=lost)))
# Retain a tombstone if a delayed supervisor can still arrive.
if pid: shutil.rmtree(root,ignore_errors=True)`;

/** Runs a command through a supervisor that answers with its first output page,
 * then reads the rest of its output with bounded ranged reads.
 */
export async function pagedExecute(execution: PagedExecution): Promise<ExecResult> {
  const { guest: g, input, launch, fail } = execution;

  if (input.signal?.aborted) return { exitCode: null, timedOut: true };
  const root = `/tmp/.sandbox-sdk/run-${crypto.randomUUID()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  let delivered = 0;
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const gaps = new Set<Stream>();

  const emit = (stream: Stream, text: string) => {
    if (text) input.onChunk(gaps.delete(stream) ? { stream, text, gap: true } : { stream, text });
  };

  async function cancel() {
    // The lock makes cancellation safe even if the exec has not started yet.
    // No PID means no process to kill, not permission to delete the whole VM.
    const text = await g.raw(python(cancelProgram, root, String(delivered)));
    const recovery: unknown = JSON.parse(text);

    if (!isRecovery(recovery) || recovery.chunks.length > 65536)
      throw fail("Invalid cancellation output");
    const lost = streams.filter((stream) => recovery.lost.includes(stream));

    // A contiguous recovery must retain partial UTF-8 bytes. A stream whose records the bounded
    // tail skipped is flushed before it starts a new decoding segment.
    flush(decoders, emit, lost);

    for (const stream of lost) gaps.add(stream);

    for (const chunk of recovery.chunks) {
      if (!isOutputRecord(chunk)) throw fail("Invalid output record");
      emitRecord(chunk, decoders, emit);
    }

    flush(decoders, emit);
  }

  let paged = false;

  async function recoverCancellation(): Promise<ExecResult> {
    try {
      await cancel();
    } catch {
      throw fail("Process cancellation could not be confirmed", "outcome_unknown");
    }

    paged = false;

    return { exitCode: null, timedOut: true };
  }

  try {
    let text: string;

    try {
      text = await launch(root, signal);
    } catch (error) {
      // A rejected bootstrap (such as a template without Python) runs nothing,
      // so there is no process to cancel and the actionable error must surface.
      if (error instanceof SandboxError && error.code === "unsupported") throw error;

      try {
        await cancel();
      } catch {
        throw fail("Process cancellation could not be confirmed", "outcome_unknown");
      }

      if (signal.aborted) return { exitCode: null, timedOut: true };
      throw error;
    }

    const page: unknown = JSON.parse(text);

    if (
      !isFirstPage(page) ||
      page.chunks.length > 3 ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0 ||
      !Number.isSafeInteger(page.size) ||
      page.size < page.offset
    )
      throw fail("Invalid command response");

    paged = page.offset < page.size || page.result.timedOut;

    if (signal.aborted) return await recoverCancellation();

    for (const record of page.chunks) {
      if (!isOutputRecord(record)) throw fail("Invalid output record");
      emitRecord(record, decoders, emit);
    }

    delivered = page.offset;
    let offset = page.offset;
    let pending = "";

    while (offset < page.size) {
      if (signal.aborted) return await recoverCancellation();
      let data: Uint8Array;

      try {
        data = await g.read(
          root + "/out",
          { offset, length: Math.min(65536, page.size - offset) },
          signal,
        );
      } catch (error) {
        if (signal.aborted) return await recoverCancellation();
        throw error;
      }

      if (signal.aborted) return await recoverCancellation();

      if (!data.length) throw fail("Incomplete output read");
      offset += data.length;
      pending += new TextDecoder().decode(data);
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        const record: unknown = JSON.parse(line);

        if (!isOutputRecord(record)) throw fail("Invalid output record");
        emitRecord(record, decoders, emit);
        delivered += Buffer.byteLength(line) + 1;
      }
    }

    if (pending) throw fail("Incomplete output record");
    flush(decoders, emit);

    return { exitCode: page.result.exitCode, timedOut: page.result.timedOut };
  } finally {
    clearTimeout(timer);

    // Best effort: the result is already known; a leftover directory only holds its output.
    if (paged) await g.raw(`rm -rf -- ${quote(root)}`).catch(() => {});
  }
}

type Emit = (stream: Stream, text: string) => void;

function emitRecord([stream, hex]: OutputRecord, decoders: Decoders, emit: Emit) {
  emit(stream, decoders[stream].decode(Buffer.from(hex, "hex"), { stream: true }));
}

function flush(decoders: Decoders, emit: Emit, only = streams) {
  for (const stream of only) emit(stream, decoders[stream].decode());
}
