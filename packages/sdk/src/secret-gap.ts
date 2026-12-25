import type { OutputChunk } from "./provider.js";
import type { Redactor } from "./errors.js";

/**
 * Hides the rest of a secret whose start was lost with the output before a `gap` chunk. Text that may
 * still be the middle of a secret is held until later text or the end of the stream decides.
 * Even one matching character is hidden, because nothing tells it apart from the end of a secret.
 */
export function gapFilter(redactor: Redactor) {
  const held = new Map<OutputChunk["stream"], string>();

  function settle(text: string, final: boolean): string | undefined {
    // A character cut by the gap decodes to replacement characters.
    const lead = /^\uFFFD*/.exec(text)?.[0] ?? "";
    const body = text.slice(lead.length);

    const inside = redactor.secrets.some((secret) => {
      const at = secret.indexOf(body, 1);

      return at !== -1 && at + body.length < secret.length;
    });

    if (inside) return final && body ? `${lead}[REDACTED]` : final ? text : undefined;
    let lost = "";
    let longest = 0;

    for (const secret of redactor.secrets)
      for (let at = 1; secret.length - at > longest; at++)
        if (body.startsWith(secret.slice(at))) {
          longest = secret.length - at;
          lost = secret.slice(0, at);
        }

    return longest > 0 ? lead + redactor.redactWindow(lost, body, "") : text;
  }

  return {
    /** What to redact and emit for `chunk` now. Undefined while its text is held. */
    push(chunk: OutputChunk): OutputChunk | undefined {
      const { stream } = chunk;

      if (!chunk.gap && !held.has(stream)) return chunk;
      const seen = (held.get(stream) ?? "") + chunk.text;
      const text = settle(seen, false);

      if (text === undefined) held.set(stream, seen);
      else held.delete(stream);

      return text === undefined ? undefined : { stream, text };
    },
    flush(): OutputChunk[] {
      const rest = [...held].map(([stream, text]) => ({ stream, text: settle(text, true) ?? "" }));
      held.clear();

      return rest;
    },
  };
}
