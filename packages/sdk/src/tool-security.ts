import { SandboxError, type Redactor } from "./errors.js";
import type { OutputChunk, SandboxBase } from "./types.js";
import { chunkRedactor } from "./run.js";

const redactors = new WeakMap<SandboxBase<unknown>, Redactor>();

type VtState = "plain" | "escape" | "csi" | "string" | "string_escape";

interface VtStepResult {
  text: string;
  state: VtState;
}

function stepVtStrip(text: string, initial: VtState): VtStepResult {
  let state = initial;
  let out = "";

  for (const char of text) {
    switch (state) {
      case "plain":
        if (char === "\x1b") state = "escape";
        else if (char === "\x9b") state = "csi";
        else if ("\x90\x98\x9d\x9e\x9f".includes(char)) state = "string";
        else out += char;
        break;
      case "escape":
        state =
          char === "["
            ? "csi"
            : "]PX^_".includes(char)
              ? "string"
              : char >= " " && char <= "/"
                ? "escape"
                : "plain";
        break;
      case "csi":
        if (char >= "@" && char <= "~") state = "plain";
        break;
      case "string":
        if (char === "\x07" || char === "\x9c") state = "plain";
        else if (char === "\x1b") state = "string_escape";
        break;
      case "string_escape":
        state = char === "\\" ? "plain" : "string";
        break;
      default: {
        const exhaustive: never = state;

        return exhaustive;
      }
    }
  }

  return { text: out, state };
}

export function registerToolRedactor(box: SandboxBase<unknown>, redactor: Redactor) {
  redactors.set(box, redactor);
}

function redactorOf(box: SandboxBase<unknown>) {
  const redactor = redactors.get(box);

  if (!redactor)
    throw new SandboxError(
      "Unknown sandbox handle. Secret redaction cannot be guaranteed. Use createSandbox or connectSandbox.",
      { code: "invalid_argument" },
    );

  return redactor;
}

export function stripVtSequences(text: string): string {
  return stepVtStrip(text, "plain").text;
}

export function redactToolText(box: SandboxBase<unknown>, text: string) {
  return redactorOf(box).text(stripVtSequences(text));
}

export function redactHandleText(box: SandboxBase<unknown>, text: string) {
  return redactorOf(box).text(text);
}

/** ANSI sequences and secrets can both cross transport boundaries. Normalize before redacting. */
export function toolOutputFilter(box: SandboxBase<unknown>, emit: (chunk: OutputChunk) => void) {
  const states: Record<OutputChunk["stream"], VtState> = { stdout: "plain", stderr: "plain" };
  const redactor = redactorOf(box);
  const interleaved = chunkRedactor(redactor, emit, true);
  const filter = chunkRedactor(redactor, (chunk) => interleaved.push(chunk), false);

  return {
    push(chunk: OutputChunk) {
      const stepped = stepVtStrip(chunk.text, states[chunk.stream]);
      states[chunk.stream] = stepped.state;

      if (stepped.text) filter.push({ stream: chunk.stream, text: stepped.text });
    },
    flush() {
      filter.flush();
      interleaved.flush();
    },
    get truncated() {
      return filter.truncated || interleaved.truncated;
    },
  };
}
