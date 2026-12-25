import type { InspectOptionsStylized, inspect as nodeInspect } from "node:util";
import { SecretScan, minScanLength, type LiteralPattern } from "./secret-scan.js";
import { isBoolean, isNumber, isObject, isString } from "./shared/narrow.js";

/**
 * Why a {@link SandboxError} was thrown. A non-zero exit, a command timeout, or an
 * aborted `run` is never an error; those resolve with `ok: false`.
 *
 * - `auth`: credentials are missing or rejected.
 * - `not_found`: the sandbox or handle no longer exists, or the handle was closed.
 * - `quota`: a provider limit or billing stopped the request. Usually retryable.
 * - `unavailable`: the provider is down or unreachable. Usually retryable.
 * - `unsupported`: the provider cannot do what was asked (size, network policy, lifetime).
 * - `timeout`: a provider operation or a readiness check took too long.
 * - `aborted`: your `AbortSignal` fired.
 * - `outcome_unknown`: the request may or may not have happened.
 * - `process_exited`: a background process exited before it was ready.
 * - `port_not_ready`: a preview did not answer with a 2xx before `waitMs` ran out.
 * - `edit_not_found` / `edit_not_unique`: `files.edit` matched zero or several times.
 * - `file_not_found`: the path does not exist.
 * - `invalid_argument`: the input is invalid. Retrying will not help.
 * - `provider`: any other provider or adapter failure.
 */
export type ErrorCode =
  | "auth"
  | "not_found"
  | "quota"
  | "unavailable"
  | "unsupported"
  | "timeout"
  | "aborted"
  | "outcome_unknown"
  | "process_exited"
  | "port_not_ready"
  | "edit_not_found"
  | "edit_not_unique"
  | "file_not_found"
  | "invalid_argument"
  | "provider";

/** Second argument to the {@link SandboxError} constructor. */
export interface ErrorOptions {
  code: ErrorCode;
  /** Provider name. Default: `"unknown"`. */
  provider?: string;
  sandboxId?: string;
  /** Whether the same call can succeed on retry. Default: `false`. */
  retryable?: boolean;
  /** The next step, on its own. Default: a generic step for `code`. */
  hint?: string;
  /** How long the provider asked callers to wait before retrying, from its `Retry-After`. */
  retryAfterMs?: number;
  cause?: unknown;
}

const hints: Record<ErrorCode, string> = {
  auth: "Set the provider's API key environment variable or pass it to the provider factory.",
  not_found: "Create a new sandbox, or pass a key to createSandbox so it recreates one for you.",
  quota: "Wait and retry, destroy unused sandboxes with reapSandboxes, or raise the provider plan.",
  unavailable: "Retry with backoff. Check the provider's status page if it persists.",
  unsupported: "Remove the option or choose a provider that supports it. Check box.capabilities.",
  timeout: "Retry, or raise the relevant timeout option.",
  aborted: "Retry with a fresh AbortSignal if you still need the result.",
  outcome_unknown: "Check the sandbox state before retrying. If in doubt, destroy it.",
  process_exited:
    "Read the exit code and log tail in the message, fix the command, and start it again.",
  port_not_ready:
    "Check that the server listens on 0.0.0.0 and the right port, then read its logs.",
  edit_not_found: "Read the file again and use text that is in it.",
  edit_not_unique: "Add surrounding lines to find so it matches exactly once.",
  file_not_found: "Check the path. Relative paths resolve against /workspace.",
  invalid_argument: "Fix the input. Retrying the same call will not help.",
  provider: "Read the message and cause. Report it if it looks like an SDK bug.",
};

/**
 * The only error type the SDK throws. Branch on `code` and `retryable`; show `hint` to users.
 * Secrets registered with the sandbox are redacted from `message`, `hint`, and `cause`.
 */
export class SandboxError extends Error {
  /** What kind of failure this is. */
  readonly code: ErrorCode;
  /** Whether the same call can succeed if you retry it. */
  readonly retryable: boolean;
  /** The next step, on its own, for logs and UIs. */
  readonly hint: string;
  /** Provider name, or `"unknown"`. */
  readonly provider: string;
  /** The sandbox involved, when there is one. */
  readonly sandboxId?: string;
  /** How long the provider asked callers to wait before retrying, when it said. {@link withRetry} honours it. */
  readonly retryAfterMs?: number;
  constructor(message: string, options: ErrorOptions) {
    super(message, { cause: options.cause });
    this.name = "SandboxError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint ?? hints[options.code] ?? hints.provider;
    this.provider = options.provider ?? "unknown";
    this.sandboxId = options.sandboxId;
    this.retryAfterMs = options.retryAfterMs;
  }
  static {
    // The published build is minified, so the class itself is named something like `e`. Node prints
    // the constructor name next to `name`, which showed uncaught errors as `e [SandboxError]`.
    Object.defineProperty(this, "name", { value: "SandboxError" });
  }
  /** How Node prints the error (console.log, uncaught): `SandboxError [code]: message`, the stack, then the fields. */
  [Symbol.for("nodejs.util.inspect.custom")](
    _depth: number,
    options: InspectOptionsStylized,
    inspect: typeof nodeInspect,
  ): string {
    const stack = this.stack ?? "";
    const frames = stack.indexOf("\n    at ") >= 0 ? stack.slice(stack.indexOf("\n    at ")) : "";

    const fields =
      this.retryAfterMs === undefined
        ? {
            code: this.code,
            provider: this.provider,
            sandboxId: this.sandboxId,
            retryable: this.retryable,
            hint: this.hint,
            cause: this.cause,
          }
        : {
            code: this.code,
            provider: this.provider,
            sandboxId: this.sandboxId,
            retryable: this.retryable,
            retryAfterMs: this.retryAfterMs,
            hint: this.hint,
            cause: this.cause,
          };

    return `SandboxError [${this.code}]: ${this.message}${frames} ${inspect(fields, options)}`;
  }
}

/** @internal Whether an error says the path or the sandbox does not exist. */
export function isNotFound(
  error: unknown,
): error is SandboxError & { code: "file_not_found" | "not_found" } {
  return (
    error instanceof SandboxError && (error.code === "file_not_found" || error.code === "not_found")
  );
}

const redactedMarker = "[REDACTED]";

/** Errors whose provider details were intentionally withheld before secret recovery completed. */
export const withheldErrors = new WeakSet<SandboxError>();

/** Timeout errors created by `ProcessHandle.wait()`'s own deadline timer. */
export const waitDeadlineErrors = new WeakSet<SandboxError>();

/**
 * Evidence fields as the provider sent them, before an adapter scrubbed them for display. The core
 * redacts the sandbox's secrets in these first, since scrubbing folds a multiline secret.
 */
const unscrubbedEvidence = new WeakMap<Error, Pick<NativeEvidence, "providerMessage">>();

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Engines cap regex size (V8 rejects long single-character runs, JSC rejects ~1 MiB patterns) and their SyntaxError quotes the pattern, so longer alternations use {@link literalPattern}. */
const maxRegExpSource = 16_384;

/** Leftmost match over literal `items` (longest first), like a global alternation RegExp, using indexOf. */
function literalPattern(items: readonly string[]): LiteralPattern {
  let next: number[] = [];

  const pattern: LiteralPattern = {
    lastIndex: 0,
    exec(text) {
      if (pattern.lastIndex === 0) next = items.map(() => -2);
      let best = -1;
      let bestItem = "";

      for (const [index, item] of items.entries()) {
        let at = next[index] ?? -2;

        if (at === -2 || (at !== -1 && at < pattern.lastIndex)) {
          at = text.indexOf(item, pattern.lastIndex);
          next[index] = at;
        }

        if (at !== -1 && (best === -1 || at < best)) {
          best = at;
          bestItem = item;
        }
      }

      if (best === -1) {
        pattern.lastIndex = 0;

        return null;
      }

      pattern.lastIndex = best + bestItem.length;

      return { index: best, 0: bestItem };
    },
    test(text) {
      pattern.lastIndex = 0;
      const found = pattern.exec(text) !== null;
      pattern.lastIndex = 0;

      return found;
    },
  };

  return pattern;
}

/** @internal One segment of a redacted string mapped back to its original `[start, end)` range. */
export interface RedactedSegment {
  readonly text: string;
  readonly redacted: boolean;
  readonly start: number;
  readonly end: number;
}

/** @internal Redacted text together with its source-mapped segments. */
export interface RedactedText {
  readonly text: string;
  readonly segments: RedactedSegment[];
}

/** Minimum secret length for deriving encoded printed forms (base64, hex, URL/JSON escapes). */
const minDerivedSecretLength = 8;

/** Cap derived variants per secret so adversarial or huge secret sets stay bounded. */
const maxDerivedPerSecret = 64;

/** Wrap a string at fixed column widths using `\n` and `\r\n`, matching `base64` / MIME output. */
function wrapLines(text: string, width: number): string[] {
  if (text.length <= width) return [];
  const lines: string[] = [];

  for (let offset = 0; offset < text.length; offset += width)
    lines.push(text.slice(offset, offset + width));

  return [lines.join("\n"), lines.join("\r\n")];
}

/**
 * Base64 / base64url inner cores across all three byte-alignment offsets (0, 1, 2).
 * Trims boundary characters whose bits can change when adjacent bytes precede or follow the secret.
 */
function base64Cores(bytes: Buffer): string[] {
  if (bytes.length < 6) return [];
  const out: string[] = [];

  for (let lead = 0; lead < 3; lead++) {
    const padded = Buffer.concat([Buffer.alloc(lead), bytes]);
    const full = padded.toString("base64");
    const raw = full.replace(/=+$/, "");
    // Offset 0 starts at char 0; offset 1 mixes into chars 0..1 (pure at 2); offset 2 mixes into chars 0..2 (pure at 3).
    const startChars = lead === 0 ? 0 : lead + 1;
    // Drop trailing partial quartet chars whose trailing bits depend on following bytes.
    const tailDrop = (lead + bytes.length) % 3 === 0 ? 0 : 1;
    const core = raw.slice(startChars, raw.length - tailDrop);

    if (core.length >= minDerivedSecretLength) {
      out.push(core);
      const urlCore = core.replaceAll("+", "-").replaceAll("/", "_");

      if (urlCore !== core) out.push(urlCore);

      if (lead === 0) {
        const rawUrl = raw.replaceAll("+", "-").replaceAll("/", "_");
        out.push(full, raw);

        if (rawUrl !== raw) out.push(full.replaceAll("+", "-").replaceAll("/", "_"), rawUrl);

        for (const width of [64, 76]) {
          out.push(...wrapLines(raw, width));

          if (rawUrl !== raw) out.push(...wrapLines(rawUrl, width));
        }
      }
    }
  }

  return out;
}

/**
 * Derive common printed encodings of a secret so tools that print JSON, query strings,
 * shell-quoted strings, base64/base64url, or hex do not leak registered secrets.
 * Always total: never throws even on lone UTF-16 surrogates.
 */
function derivedForms(secret: string): string[] {
  const forms = new Set<string>();

  const addForm = (candidate: string) => {
    if (
      candidate.length >= minDerivedSecretLength &&
      candidate !== secret &&
      forms.size < maxDerivedPerSecret
    )
      forms.add(candidate);
  };

  const trimmed = secret.trim();

  // Trimmed secret is registered regardless of length (provided it is non-empty), e.g. env file trailing newline.
  if (trimmed && trimmed !== secret) forms.add(trimmed);

  const bases = trimmed && trimmed !== secret ? [secret, trimmed] : [secret];

  for (const base of bases) {
    if (base.length < minDerivedSecretLength) continue;

    // JSON string interior (standard + escaped forward slashes).
    try {
      const jsonInner = JSON.stringify(base).slice(1, -1);
      addForm(jsonInner);
      addForm(jsonInner.replaceAll("/", "\\/"));
    } catch {
      // Total: ignore any unserializable edge case.
    }

    // URL percent-encoding and WHATWG application/x-www-form-urlencoded (`~`, `(`, `)`, `'`, `!`, `*`, space -> `+`).
    try {
      const encoded = encodeURIComponent(base);
      addForm(encoded);
      addForm(encoded.replaceAll("%20", "+"));
    } catch {
      // Lone UTF-16 surrogates throw URIError in encodeURIComponent; skip safely.
    }

    try {
      const formEncoded = new URLSearchParams([["k", base]]).toString().slice(2);
      addForm(formEncoded);
    } catch {
      // Ignore any unserializable edge case.
    }

    // CRLF line-ending normalization.
    if (base.includes("\n")) {
      addForm(base.replaceAll("\r\n", "\n"));
      addForm(base.replace(/\r?\n/g, "\r\n"));
    }

    // POSIX shell single-quote escaping (`'` -> `'\''`).
    if (base.includes("'")) addForm(base.replaceAll("'", "'\\''"));

    // Base64 / base64url cores (offsets 0, 1, 2 + 64/76-col wrapping) and hex.
    const bytes = Buffer.from(base, "utf8");

    for (const core of base64Cores(bytes)) addForm(core);

    const hex = bytes.toString("hex");
    addForm(hex);
    addForm(hex.toUpperCase());
  }

  return [...forms];
}

/** @internal Redacts registered secrets from text and errors. */
export class Redactor {
  private registered = new Set<string>();
  private values = new Set<string>();
  private primaryPattern: LiteralPattern | undefined;
  private scan: SecretScan | undefined;
  private markerSubPattern: RegExp | undefined;
  private leftPrefixes: string[] = [];
  private rightSuffixes: string[] = [];
  private aroundPairs: [string, string][] = [];
  private chainLeft: string[] = [];
  private rightStreamSuffixes: string[] = [];
  private outsideSecrets: string[] = [];
  private cachedSecrets: string[] = [];
  private cachedRegistered: string[] = [];
  private cachedMaxLength = 1;
  private mergesAdjacentMarkers = false;
  private compiled = false;
  add(values: Iterable<string>) {
    for (const value of values) {
      if (!value || this.registered.has(value)) continue;
      this.registered.add(value);
      this.values.add(value);

      for (const form of derivedForms(value)) this.values.add(form);

      this.compiled = false;
    }
  }
  private compile() {
    if (this.compiled) return;
    const outside: string[] = [];
    const inside: string[] = [];

    for (const secret of this.values) {
      if (redactedMarker.includes(secret)) inside.push(secret);
      else outside.push(secret);
    }

    outside.sort((a, b) => b.length - a.length);
    this.outsideSecrets = outside;
    this.scan = undefined;

    if (outside.length === 0) this.primaryPattern = undefined;
    else if ((outside.at(-1)?.length ?? 0) >= minScanLength)
      this.primaryPattern = this.scan = new SecretScan(outside, literalPattern);
    else {
      const primarySource = outside.map(escapeRegExp).join("|");

      this.primaryPattern =
        primarySource.length > maxRegExpSource
          ? literalPattern(outside)
          : new RegExp(primarySource, "g");
    }

    const left = new Set<string>();
    const right = new Set<string>();
    const around: [string, string][] = [];

    // Only registered values hold back for marker overlap, so a derived form never widens holdback.
    for (const secret of outside.filter((value) => this.registered.has(value))) {
      // Include full-marker overlap (overlap === redactedMarker.length) when the secret
      // starts or ends with `[REDACTED]` plus additional text.
      const limit = Math.min(secret.length - 1, redactedMarker.length);

      for (let overlap = 1; overlap <= limit; overlap++) {
        if (redactedMarker.endsWith(secret.slice(0, overlap))) right.add(secret.slice(overlap));

        if (redactedMarker.startsWith(secret.slice(secret.length - overlap))) {
          left.add(secret.slice(0, secret.length - overlap));
        }
      }

      // Capture secrets containing `[REDACTED]` in the middle (e.g. `X[REDACTED]Y`) so
      // batch expansion stays linear and streaming holds the leading prefix `X`.
      let markerAt = secret.indexOf(redactedMarker);

      while (markerAt !== -1) {
        const before = secret.slice(0, markerAt);
        const after = secret.slice(markerAt + redactedMarker.length);

        if (before && after) around.push([before, after]);

        markerAt = secret.indexOf(redactedMarker, markerAt + 1);
      }
    }

    this.leftPrefixes = [...left].sort((a, b) => b.length - a.length);
    this.rightSuffixes = [...right].sort((a, b) => b.length - a.length);
    this.aroundPairs = around;
    this.chainLeft = [...new Set([...left, ...around.map(([before]) => before)])].sort(
      (a, b) => b.length - a.length,
    );
    this.rightStreamSuffixes = [
      ...new Set([...this.rightSuffixes, ...this.aroundPairs.map(([, after]) => after)]),
    ].sort((a, b) => b.length - a.length);
    this.cachedSecrets = [...this.values].sort((a, b) => b.length - a.length);
    this.cachedRegistered = [...this.registered].sort((a, b) => b.length - a.length);

    let maxLength = 1;

    for (const item of this.cachedSecrets) {
      if (item.length > maxLength) maxLength = item.length;
    }

    this.cachedMaxLength = maxLength;

    const doubleMarker = redactedMarker + redactedMarker;
    this.mergesAdjacentMarkers = outside.some((secret) => doubleMarker.includes(secret));

    if (inside.length > 0) {
      const alternatives = [...new Set([...inside, redactedMarker])].sort(
        (a, b) => b.length - a.length,
      );

      this.markerSubPattern = new RegExp(alternatives.map(escapeRegExp).join("|"), "g");
    } else this.markerSubPattern = undefined;

    this.compiled = true;
  }
  private findPrimarySpans(next: string): [number, number][] {
    if (!this.primaryPattern) return [];

    // Phase 1: locate all existing `[REDACTED]` markers so matched spans absorb overlapped markers.
    const markers: [number, number][] = [];
    let pos = next.indexOf(redactedMarker);

    while (pos !== -1) {
      markers.push([pos, pos + redactedMarker.length]);
      pos = next.indexOf(redactedMarker, pos + redactedMarker.length);
    }

    // Store `[start, end, leftMarker]` per span so leftward merges skip already-absorbed markers in O(1).
    const spans: [number, number, number][] = [];
    this.primaryPattern.lastIndex = 0;
    let match: ReturnType<LiteralPattern["exec"]>;
    let scanMarker = 0;

    while ((match = this.primaryPattern.exec(next)) !== null) {
      let start = match.index;
      let end = start + match[0].length;

      while (scanMarker < markers.length && (markers[scanMarker]?.[1] ?? 0) <= start) {
        scanMarker++;
      }

      let leftMarker = scanMarker;
      let rightMarker = scanMarker;

      const absorbMarkers = () => {
        let expanded = true;

        while (expanded) {
          expanded = false;

          while (leftMarker > 0 && (markers[leftMarker - 1]?.[1] ?? 0) > start) {
            leftMarker--;
            const marker = markers[leftMarker];

            if (marker) {
              if (marker[0] < start) {
                start = marker[0];
                expanded = true;
              }

              if (marker[1] > end) {
                end = marker[1];
                expanded = true;
              }
            }
          }

          while (rightMarker < markers.length && (markers[rightMarker]?.[0] ?? 0) < end) {
            const marker = markers[rightMarker];
            rightMarker++;

            if (marker) {
              if (marker[0] < start) {
                start = marker[0];
                expanded = true;
              }

              if (marker[1] > end) {
                end = marker[1];
                expanded = true;
              }
            }
          }
        }
      };

      absorbMarkers();

      // Phase 2: greedily expand cross-secret overlapping matches and right/left/around suffixes & prefixes
      // that would form new secret matches against `[REDACTED]`, then merge overlapping spans.
      let activeSecret = match[0];
      let grew = true;

      while (grew) {
        grew = false;

        if (this.outsideSecrets.length > 1) {
          for (const secret of this.outsideSecrets) {
            if (secret.length < 2 || secret === activeSecret) continue;

            const from = Math.max(start + 1, end - secret.length + 1);

            if (from >= end) continue;

            const windowEnd = Math.min(next.length, end - 1 + secret.length);

            if (windowEnd <= end) continue;

            const at = next.slice(from, windowEnd).lastIndexOf(secret);

            if (at !== -1) {
              const matchEnd = from + at + secret.length;

              if (matchEnd > end) {
                end = matchEnd;
                activeSecret = secret;
                absorbMarkers();
                grew = true;
                break;
              }
            }
          }

          if (grew) continue;
        }

        for (const suffix of this.rightSuffixes) {
          if (end < next.length && next.startsWith(suffix, end)) {
            end += suffix.length;
            absorbMarkers();
            grew = true;
            break;
          }
        }

        const prevEnd = spans.at(-1)?.[1] ?? 0;

        for (const prefix of this.leftPrefixes) {
          if (start - prefix.length >= prevEnd && next.startsWith(prefix, start - prefix.length)) {
            start -= prefix.length;
            absorbMarkers();
            grew = true;
            break;
          }
        }

        for (const [before, after] of this.aroundPairs) {
          if (
            start >= before.length &&
            end + after.length <= next.length &&
            next.startsWith(before, start - before.length) &&
            next.startsWith(after, end)
          ) {
            start -= before.length;
            end += after.length;
            absorbMarkers();
            grew = true;
            break;
          }
        }

        while (spans.length > 0) {
          const previous = spans.at(-1);

          if (
            !previous ||
            (this.mergesAdjacentMarkers ? start > previous[1] : start >= previous[1])
          )
            break;
          spans.pop();
          start = Math.min(start, previous[0]);
          leftMarker = Math.min(leftMarker, previous[2]);
          absorbMarkers();
          grew = true;
        }
      }

      spans.push([start, end, leftMarker]);
      scanMarker = rightMarker;

      if (this.primaryPattern.lastIndex < end) this.primaryPattern.lastIndex = end;
    }

    return spans.map(([start, end]) => [start, end]);
  }
  private findMarkerSubSpans(next: string): [number, number][] {
    if (!this.markerSubPattern) return [];
    const spans: [number, number][] = [];
    this.markerSubPattern.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = this.markerSubPattern.exec(next)) !== null) {
      if (match[0] !== redactedMarker) spans.push([match.index, match.index + match[0].length]);
    }

    return spans;
  }
  /**
   * Replaces every registered secret with `[REDACTED]`. Secrets that are not substrings of
   * `[REDACTED]` run without exempting literal markers, while secrets inside `[REDACTED]` match
   * whole markers verbatim. Passes repeat to a fixed point so neither literal markers nor
   * replacement-created boundaries can retain a secret substring, and redacting twice is a no-op.
   */
  text(value: string): string {
    if (this.values.size === 0) return value;
    this.compile();
    let result = value;

    for (let pass = 0; pass < 512; pass++) {
      let next = result;
      const spans = this.findPrimarySpans(next);

      if (spans.length > 0) {
        let out = "";
        let cursor = 0;

        for (const [start, end] of spans) {
          out += next.slice(cursor, start) + redactedMarker;
          cursor = end;
        }

        next = out + next.slice(cursor);
      }

      if (this.markerSubPattern) next = next.replace(this.markerSubPattern, redactedMarker);

      if (next === result) return result;
      result = next;
    }

    // Secrets that keep re-forming past the pass budget fail closed cleanly.
    return redactedMarker;
  }
  /** Redact `value` and return each output segment mapped back to its original `[start, end)` range. */
  redactSegments(value: string): RedactedText {
    if (this.values.size === 0 || !value) {
      return {
        text: value,
        segments: value ? [{ text: value, redacted: false, start: 0, end: value.length }] : [],
      };
    }

    this.compile();
    let result = value;

    let segments: RedactedSegment[] = [
      { text: value, redacted: false, start: 0, end: value.length },
    ];

    const applySpans = (
      current: string,
      currentSegments: RedactedSegment[],
      spans: readonly [number, number][],
    ): RedactedText => {
      if (spans.length === 0) return { text: current, segments: currentSegments };
      const nextSegments: RedactedSegment[] = [];
      let segIndex = 0;
      let segOffset = 0;

      const emitUnchanged = (from: number, to: number) => {
        if (to <= from) return;

        while (segIndex < currentSegments.length) {
          const seg = currentSegments[segIndex];

          if (!seg) break;
          const segEnd = segOffset + seg.text.length;

          if (segEnd <= from) {
            segOffset = segEnd;
            segIndex++;
            continue;
          }

          if (segOffset >= to) break;
          const sliceStart = Math.max(from, segOffset) - segOffset;
          const sliceEnd = Math.min(to, segEnd) - segOffset;
          const piece = seg.text.slice(sliceStart, sliceEnd);

          if (piece) {
            nextSegments.push(
              seg.redacted
                ? { text: piece, redacted: true, start: seg.start, end: seg.end }
                : {
                    text: piece,
                    redacted: false,
                    start: seg.start + sliceStart,
                    end: seg.start + sliceEnd,
                  },
            );
          }

          if (segEnd <= to) {
            segOffset = segEnd;
            segIndex++;
          } else break;
        }
      };

      const consumeReplaced = (from: number, to: number) => {
        let origStart = value.length;
        let origEnd = 0;

        while (segIndex < currentSegments.length) {
          const seg = currentSegments[segIndex];

          if (!seg) break;
          const segEnd = segOffset + seg.text.length;

          if (segEnd <= from) {
            segOffset = segEnd;
            segIndex++;
            continue;
          }

          if (segOffset >= to) break;
          const sliceStart = Math.max(from, segOffset) - segOffset;
          const sliceEnd = Math.min(to, segEnd) - segOffset;
          const pieceStart = seg.redacted ? seg.start : seg.start + sliceStart;
          const pieceEnd = seg.redacted ? seg.end : seg.start + sliceEnd;

          if (pieceStart < origStart) origStart = pieceStart;

          if (pieceEnd > origEnd) origEnd = pieceEnd;

          if (segEnd <= to) {
            segOffset = segEnd;
            segIndex++;
          } else break;
        }

        nextSegments.push({
          text: redactedMarker,
          redacted: true,
          start: origStart,
          end: origEnd,
        });
      };

      let cursor = 0;
      let out = "";

      for (const [start, end] of spans) {
        emitUnchanged(cursor, start);
        consumeReplaced(start, end);
        out += current.slice(cursor, start) + redactedMarker;
        cursor = end;
      }

      emitUnchanged(cursor, current.length);

      return { text: out + current.slice(cursor), segments: nextSegments };
    };

    for (let pass = 0; pass < 512; pass++) {
      let next = result;
      let nextSegments = segments;
      const primarySpans = this.findPrimarySpans(next);

      if (primarySpans.length > 0) {
        const applied = applySpans(next, nextSegments, primarySpans);
        next = applied.text;
        nextSegments = applied.segments;
      }

      const subSpans = this.findMarkerSubSpans(next);

      if (subSpans.length > 0) {
        const applied = applySpans(next, nextSegments, subSpans);
        next = applied.text;
        nextSegments = applied.segments;
      }

      if (next === result) return { text: result, segments };
      result = next;
      segments = nextSegments;
    }

    return {
      text: redactedMarker,
      segments: [{ text: redactedMarker, redacted: true, start: 0, end: value.length }],
    };
  }
  /**
   * Redact `core` while considering surrounding `prefix` and `suffix` context so secrets
   * split across page or line boundaries cannot leak unredacted fragments.
   */
  redactWindow(prefix: string, core: string, suffix: string): string {
    if (!core || this.values.size === 0) return core;

    if (!prefix && !suffix) return this.text(core);
    const coreStart = prefix.length;
    const coreEnd = coreStart + core.length;
    const { segments } = this.redactSegments(prefix + core + suffix);
    let out = "";

    for (const seg of segments) {
      if (seg.end <= coreStart || seg.start >= coreEnd) continue;

      if (seg.redacted) {
        out += redactedMarker;
      } else {
        const from = Math.max(seg.start, coreStart) - seg.start;
        const to = Math.min(seg.end, coreEnd) - seg.start;
        out += seg.text.slice(from, to);
      }
    }

    return out;
  }
  hasMatch(value: string): boolean {
    if (this.values.size === 0 || !value) return false;
    this.compile();

    if (this.primaryPattern) {
      this.primaryPattern.lastIndex = 0;

      if (this.primaryPattern.test(value)) return true;
    }

    if (this.markerSubPattern) {
      this.markerSubPattern.lastIndex = 0;
      let match: RegExpExecArray | null;

      while ((match = this.markerSubPattern.exec(value)) !== null) {
        if (match[0] !== redactedMarker) return true;
      }
    }

    return false;
  }
  /**
   * {@link SecretScan.prefixStart} over every secret. Undefined when some secret is too short to scan
   * for or lies inside `[REDACTED]`, or when the text needs the caller's linear fallback.
   */
  prefixStart(text: string, from: number, proper: boolean): number | undefined {
    this.compile();

    return this.markerSubPattern ? undefined : this.scan?.prefixStart(text, from, proper);
  }
  /** Whether `text` holds no secret and does not end with the start of one. False when only a full redaction can tell. */
  isClean(text: string): boolean {
    this.compile();

    return (
      this.scan !== undefined &&
      this.markerSubPattern === undefined &&
      this.scan.prefixStart(text, 0, false) === -1 &&
      !this.scan.test(text)
    );
  }
  get secrets(): readonly string[] {
    this.compile();

    return this.cachedSecrets;
  }
  /** The verbatim secret values passed to {@link add}, without derived printed encodings. */
  get registeredSecrets(): readonly string[] {
    this.compile();

    return this.cachedRegistered;
  }
  get maxLength(): number {
    this.compile();

    return this.cachedMaxLength;
  }
  get overlapLeft(): readonly string[] {
    this.compile();

    return this.leftPrefixes;
  }
  get streamChainLeft(): readonly string[] {
    this.compile();

    return this.chainLeft;
  }
  get streamRightSuffixes(): readonly string[] {
    this.compile();

    return this.rightStreamSuffixes;
  }
  /** {@link text} that also redacts credential values, so a secret's form covering a credential's key can't hide the value from the credential scrub. */
  private errorText(value: string): string {
    const ranges = credentialValueRanges(value);

    if (ranges.length === 0) return this.text(value);
    let out = "";

    for (const segment of this.redactSegments(value).segments) {
      if (segment.redacted) {
        out += segment.text;
        continue;
      }

      let at = segment.start;

      for (const [start, end] of ranges) {
        if (end <= at || start >= segment.end) continue;
        out += value.slice(at, start) + redactedMarker;
        at = Math.min(end, segment.end);
      }

      out += value.slice(at, segment.end);
    }

    return out;
  }
  /** Map any thrown value to a scrubbed SandboxError. */
  error(cause: unknown, provider: string, sandboxId?: string): SandboxError {
    if (cause instanceof SandboxError && withheldErrors.has(cause)) return cause;
    const redact = (text: string) => this.errorText(text);
    const safeProvider = scrubCredentials(redact(provider));

    const scrubId = (id: string | undefined) =>
      id === undefined ? undefined : scrubCredentials(redact(id));

    if (cause instanceof SandboxError) {
      // Adapters build these from native text, so scrub them too. Messages keep their lines and length: log tails live there.
      const mapped = new SandboxError(scrubCredentials(redact(cause.message)), {
        code: cause.code,
        retryable: cause.retryable,
        retryAfterMs: cause.retryAfterMs,
        hint: scrubCredentials(redact(cause.hint)),
        provider: safeProvider,
        // Create paths know no ID yet; keep the one an adapter named, such as a box it could not delete.
        sandboxId: scrubId(sandboxId ?? cause.sandboxId),
        // Do not preserve arbitrary native objects: they may contain credentials in fields or cycles.
        // Adapter evidence (see evidenceCause) keeps its fields as the JSON in its message.
        cause:
          cause.cause === undefined
            ? undefined
            : scrubCause(causeText(cause.cause, redact), redact),
      });

      if (waitDeadlineErrors.has(cause)) waitDeadlineErrors.add(mapped);

      return mapped;
    }

    // A raw failure reached the core, usually an SDK or adapter bug. Its scrubbed text is the only clue, so keep it in both places.
    const message = scrub(
      redact(
        cause instanceof Error ? cause.message : isString(cause) ? cause : "Non-Error value thrown",
      ),
    );

    return new SandboxError(
      `${message}. Provider request failed. Check the provider settings and retry.`,
      {
        code: "provider",
        hint: hints.provider,
        provider: safeProvider,
        sandboxId: scrubId(sandboxId),
        cause: nativeDetail(cause, redact),
      },
    );
  }
}

/** Credential-shaped text in native messages: URLs (which can carry tokens), auth headers, and key=value pairs. */
const credentialPatterns: [RegExp, string][] = [
  [/https?:\/\/[^\s"'<>]+/gi, "[URL REDACTED]"],
  [
    /(\bauthorization["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n;]+)/gi,
    "$1[REDACTED]",
  ],
  [
    // Token68 has no quotes or backslashes, so optional (escaped) quotes around it keep this linear.
    /(\bBearer\s+)\\*["']?[^\s"'\\,;]+(?:\\*["'])?/gi,
    "Bearer [REDACTED]",
  ],
  [
    /((?:["']?(?:api[-_]?key|access[-_]?token|token|password|secret)["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi,
    "$1[REDACTED]",
  ],
];

/** The merged `[start, end)` ranges of credential values whose key the patterns capture, in order. */
function credentialValueRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];

  for (const [pattern] of credentialPatterns)
    for (const match of text.matchAll(pattern))
      if (match[1] !== undefined && match[0].length > match[1].length)
        ranges.push([match.index + match[1].length, match.index + match[0].length]);

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];

  for (const [start, end] of ranges) {
    const last = merged.at(-1);

    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  return merged;
}

export function scrubCredentials(text: string): string {
  for (const [pattern, replacement] of credentialPatterns)
    text = text.replace(pattern, replacement);

  return text;
}

/** @internal Removes credential-shaped text (URLs, auth headers, key=value secrets, control characters) and bounds the length. */
export function scrub(text: string, max = 1000): string {
  return scrubCredentials(text)
    .replace(/\p{Cc}+/gu, " ")
    .slice(0, max);
}

type EvidenceValue = string | number | boolean | null;

/** Evidence keys that name a credential, as the whole-text credential patterns match them. */
const credentialKey = /(?:api[-_]?key|token|password|secret|authorization)$/i;

/** The fields of a flat JSON object, the form {@link evidenceCause} writes. Undefined for any other text. */
function evidenceFields(text: string): [string, EvidenceValue][] | undefined {
  if (!text.startsWith("{")) return undefined;
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }

  if (!isObject(parsed) || Array.isArray(parsed)) return undefined;
  const fields: [string, EvidenceValue][] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (!(isString(value) || isNumber(value) || isBoolean(value) || value === null))
      return undefined;
    fields.push([key, value]);
  }

  return fields;
}

/**
 * Redacts and scrubs a SandboxError's cause text. Adapter evidence ({@link evidenceCause}) is a flat
 * JSON object, so each decoded string field is redacted, scrubbed and then bounded on its own: a secret
 * JSON-escaped in the text is still found, a credential pattern can't swallow the JSON around it, and
 * the length bound can't cut the JSON or leave part of a secret. Any other text is handled whole.
 */
function scrubCause(text: string, redact: (text: string) => string): string {
  const fields = evidenceFields(text);

  if (fields === undefined) return scrub(redact(text));

  const clean = fields.map(([key, value]): [string, EvidenceValue] => {
    const name = scrub(redact(key)).slice(0, 64);

    // A field named like a credential is one, as the whole-text scrub treats `"token": …`, whatever its type.
    if (credentialKey.test(key) && value !== null) return [name, "[REDACTED]"];

    if (isString(value)) return [name, scrub(redact(value))];

    // A number or boolean that is a registered secret is redacted too; any other keeps its type.
    return [name, value !== null && redact(String(value)) !== String(value) ? "[REDACTED]" : value];
  });

  const fit = (entries: [string, EvidenceValue][], bound: number) =>
    JSON.stringify(
      Object.fromEntries(
        entries.map(([key, value]) => [key, isString(value) ? value.slice(0, bound) : value]),
      ),
    );

  for (const bound of [300, 120, 40]) {
    const json = fit(clean, bound);

    if (json.length <= 1000) return json;
  }

  // Too many fields to fit: drop whole fields from the end until it does, so it stays valid JSON.
  const kept = [...clean];

  while (kept.length > 0 && fit(kept, 40).length > 1000) kept.pop();

  return fit(kept, 40);
}

/**
 * `Name: message` of a native failure, redacted, scrubbed and bounded, with up to two nested causes.
 * Undefined for thrown values that are not Errors, which carry no message to keep.
 */
export function nativeDetail(
  cause: unknown,
  redact: (text: string) => string = (text) => text,
  depth = 0,
): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  const text = scrub(redact(cause.message ? `${cause.name}: ${cause.message}` : cause.name));
  const nested = depth < 2 ? nativeDetail(cause.cause, redact, depth + 1) : undefined;

  return nested === undefined ? text : `${text}; caused by ${nested}`;
}

const meanings: Record<ErrorCode, string> = {
  auth: "the credentials are missing or were rejected",
  not_found: "the sandbox does not exist",
  quota: "a provider limit or billing stopped the request",
  unavailable: "the service is down or unreachable",
  unsupported: "the provider cannot do what was asked",
  timeout: "the operation took too long",
  aborted: "the request was aborted",
  outcome_unknown: "the request may or may not have happened",
  process_exited: "the process exited before it was ready",
  port_not_ready: "the port did not become ready",
  edit_not_found: "the text to replace was not found",
  edit_not_unique: "the text to replace matched more than once",
  file_not_found: "the path does not exist",
  invalid_argument: "the provider rejected the request as invalid",
  provider: "the provider returned an unexpected error",
};

/** What {@link describeNative} keeps: text for the message, and the error's cause. */
export interface NativeDescription {
  detail?: string;
  cause?: string;
}

/**
 * What an adapter keeps from a native failure. Only a failure the adapter did not recognize
 * (`code` is `provider`, unless `known` says otherwise) and that carries no `status` keeps its text:
 * that is an SDK bug or a network error, and the text is the only clue. A recognized error type or a response may carry server text that
 * echoes the request, so it keeps only its name and status. `detail` is the kept text, for the message;
 * `cause` is the detail, or else the name and status.
 */
export function describeNative(
  cause: unknown,
  options: { code: ErrorCode; known?: boolean; status?: string; redact?: (text: string) => string },
): NativeDescription {
  const known = options.known ?? options.code !== "provider";

  const detail =
    !known && options.status === undefined ? nativeDetail(cause, options.redact) : undefined;

  const label = [cause instanceof Error ? cause.name : undefined, options.status]
    .filter((part) => part !== undefined)
    .join(" ");

  return { detail, cause: detail ?? (label || undefined) };
}

/**
 * @internal Bounded machine fields an adapter copies from a native failure, each already checked
 * against an allowlist and the secrets it knows. Never a response's body, headers or URL, and a
 * response's message only as `providerMessage`; `native` is at most the scrubbed text
 * {@link describeNative} keeps.
 */
export interface NativeEvidence {
  operation?: string;
  status?: number;
  providerCode?: string | number;
  requestId?: string;
  source?: string;
  nativeName?: string;
  native?: string;
  /** The provider's name for `providerCode`, such as gRPC `FAILED_PRECONDITION`. */
  providerStatus?: string;
  /** A machine-readable reason the provider attached, such as boxd's `x-boxd-error-reason` trailer. */
  providerReason?: string;
  /**
   * The provider's own text for a failed control-plane call (create, pause, resume, snapshot), redacted,
   * scrubbed and bounded. Never kept for guest file or command calls, whose text can echo user paths.
   */
  providerMessage?: string;
  /** Luxor create: the session this call created, and how far it got. */
  admittedByThisCall?: true;
  stage?: string;
  sandboxId?: string;
  state?: string;
  cleanupCode?: ErrorCode;
}

/**
 * @internal The one form an adapter passes {@link NativeEvidence} to the core in: the `cause` of its
 * SandboxError, an Error whose message is the fields as JSON. {@link Redactor.error} reduces every
 * cause to its message, so the JSON is what reaches users; the fields stay readable on the adapter's
 * own error.
 */
export function evidenceCause(
  evidence: NativeEvidence,
  unscrubbed?: Pick<NativeEvidence, "providerMessage">,
): Error & NativeEvidence {
  const cause = Object.assign(new Error(JSON.stringify(evidence)), evidence);

  if (unscrubbed !== undefined) unscrubbedEvidence.set(cause, unscrubbed);

  return cause;
}

/**
 * A cause's text for {@link Redactor.error}: adapter evidence with its unscrubbed message restored.
 * Redacting secrets first can break a credential pattern's match, and scrubbing first can split a
 * secret, so a message holding both is withheld whole.
 */
function causeText(cause: unknown, redact: (text: string) => string): string {
  if (!(cause instanceof Error)) return String(cause);
  const raw = unscrubbedEvidence.get(cause)?.providerMessage;
  const fields = evidenceFields(cause.message);

  if (raw === undefined || fields === undefined) return cause.message;
  const credentials = scrubCredentials(raw);
  const hasCredential = credentials !== raw;
  const hasSecret = redact(raw) !== raw;

  return JSON.stringify({
    ...Object.fromEntries(fields),
    providerMessage: hasCredential && hasSecret ? redactedMarker : credentials,
  });
}

/** A redact function for values an adapter knows, such as its API key. Empty values are skipped. */
export function redacting(values: Iterable<string | undefined>): (text: string) => string {
  const redactor = new Redactor();

  for (const value of values) if (value) redactor.add([value]);

  return (text) => redactor.text(text);
}

/** Why an adapter request failed, as a clause, never the code itself: the kept detail, or what `code` means. */
export function reason(code: ErrorCode, detail?: string): string {
  return detail ?? meanings[code];
}

/**
 * @internal The shared HTTP status mapper. Provider hooks refine it (a 404 for a missing file, a stale route).
 * A 504 is a timeout; the HTTP client turns it into `outcome_unknown` for a request that may have had an effect.
 */
export function statusCode(status: number): ErrorCode {
  if (status === 400 || status === 422) return "invalid_argument";

  if (status === 401 || status === 403) return "auth";

  if (status === 402 || status === 429) return "quota";

  if (status === 404 || status === 410) return "not_found";

  if (status === 408 || status === 504) return "timeout";

  if (status === 413) return "unsupported";

  if (status >= 500 && status <= 599) return "unavailable";

  return "provider";
}

/** @internal Throws an `invalid_argument` SandboxError. */
export function invalid(message: string): never {
  throw new SandboxError(`${message}. The request is invalid. Check the supplied options.`, {
    code: "invalid_argument",
  });
}
