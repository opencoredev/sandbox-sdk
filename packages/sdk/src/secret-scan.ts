/** The `lastIndex`/`exec`/`test` surface of a global RegExp that the redactor uses. */
export interface LiteralPattern {
  lastIndex: number;
  exec(text: string): { readonly index: number; readonly 0: string } | null;
  test(text: string): boolean;
}

/** Shortest secret the scanner handles. Below this the jumps are too short to pay for the tables. */
export const minScanLength = 4;

/** Two UTF-16 units to a table slot. ASCII pairs never share one. Others may, so every hit is compared in full. */
const slots = 1 << 14;
const slotOf = (first: number, second: number) => ((first << 7) ^ second) & (slots - 1);

/**
 * Finds many literal secrets in one pass (Wu-Manber). For the last two characters of a window as long
 * as the shortest secret, a table says how far the window can move without passing the start of any
 * secret. Most output moves it many characters at a time, however many secrets are registered.
 *
 * Results equal a global alternation RegExp of `items`, longest first: leftmost match, then longest.
 * Text that keeps almost matching a long repetitive secret, or many secrets that share a pair, would
 * make the comparisons quadratic. Past a budget {@link exec} hands the rest of that text to `linear`, and {@link prefixStart} returns
 * undefined so the caller uses its own linear search.
 */
export class SecretScan implements LiteralPattern {
  lastIndex = 0;
  private readonly window: number;
  /**
   * By the last pair of the window: above zero, how far to move. Otherwise minus the index in
   * `buckets` of the secrets whose first `window` characters end in that pair.
   */
  private readonly moves: Int16Array;
  /** Longest first. */
  private readonly buckets: string[][] = [];
  /** 1 for each pair a secret starts with. */
  private readonly starts = new Uint8Array(slots);
  /** Longest first. */
  private readonly byFirst = new Map<number, string[]>();
  private work = 0;
  private rest: LiteralPattern | undefined;

  constructor(
    private readonly items: readonly string[],
    private readonly linear: (items: readonly string[]) => LiteralPattern,
  ) {
    this.window = Math.min(255, items.at(-1)?.length ?? 0);
    const last = this.window - 1;
    this.moves = new Int16Array(slots).fill(last);

    for (const item of items) {
      for (let index = 1; index < last; index++) {
        const slot = slotOf(item.charCodeAt(index - 1), item.charCodeAt(index));

        if (last - index < this.moves[slot]!) this.moves[slot] = last - index;
      }

      const slot = slotOf(item.charCodeAt(last - 1), item.charCodeAt(last));

      if (this.moves[slot]! > 0) this.moves[slot] = -(this.buckets.push([]) - 1);

      this.buckets[-this.moves[slot]!]!.push(item);
      this.starts[slotOf(item.charCodeAt(0), item.charCodeAt(1))] = 1;
      const sameFirst = this.byFirst.get(item.charCodeAt(0));

      if (sameFirst) sameFirst.push(item);
      else this.byFirst.set(item.charCodeAt(0), [item]);
    }
  }

  exec(text: string): { readonly index: number; readonly 0: string } | null {
    if (this.lastIndex === 0) {
      this.work = 0;
      this.rest = undefined;
    }

    if (this.rest) return this.finish(this.rest, text);
    const { moves, buckets } = this;
    const last = this.window - 1;

    for (let end = this.lastIndex + last; end < text.length;) {
      const move = moves[slotOf(text.charCodeAt(end - 1), text.charCodeAt(end))]!;

      if (move > 0) {
        end += move;
        continue;
      }

      const start = end - last;
      const bucket = buckets[-move]!;

      for (let index = 0; index < bucket.length; index++) {
        const item = bucket[index]!;

        if (!probablyAt(text, start, item)) {
          this.work++;
          continue;
        }

        if (text.startsWith(item, start)) {
          this.lastIndex = start + item.length;

          return { index: start, 0: item };
        }

        this.work += item.length;
      }

      if (this.work > 1024 + 4 * text.length) {
        this.rest = this.linear(this.items);
        this.lastIndex = start + 1;

        return this.finish(this.rest, text);
      }

      end++;
    }

    this.lastIndex = 0;

    return null;
  }

  test(text: string): boolean {
    this.lastIndex = 0;
    const found = this.exec(text) !== null;
    this.lastIndex = 0;

    return found;
  }

  private finish(rest: LiteralPattern, text: string) {
    rest.lastIndex = this.lastIndex;
    const match = rest.exec(text);
    this.lastIndex = rest.lastIndex;

    return match;
  }

  /**
   * The first index at or after `from` where the rest of `text` is the start of a secret (or, unless
   * `proper`, a whole one), or -1. Undefined when telling would take more than linear work.
   */
  prefixStart(text: string, from: number, proper: boolean): number | undefined {
    const { starts } = this;
    const { length } = text;
    const longest = (this.items[0]?.length ?? 0) - (proper ? 1 : 0);
    const first = Math.max(from, length - longest);
    let work = 0;

    for (let start = first; start < length; start++) {
      const code = text.charCodeAt(start);

      if (start + 1 < length && starts[slotOf(code, text.charCodeAt(start + 1))] === 0) continue;
      const candidates = this.byFirst.get(code);

      if (!candidates) continue;
      const size = length - start;
      let tail: string | undefined;

      for (const item of candidates) {
        // Longest first, so the rest are too short as well.
        if (item.length < size || (proper && item.length === size)) break;

        if (item.charCodeAt(size - 1) !== text.charCodeAt(length - 1)) continue;
        tail ??= text.slice(start);

        if (item.startsWith(tail)) return start;
        work += size;

        if (work > 1024 + 4 * (length - first)) return undefined;
      }
    }

    return -1;
  }
}

/** Compares the first, middle and last characters, so a full comparison nearly always finds a match. */
function probablyAt(text: string, start: number, item: string): boolean {
  const middle = item.length >> 1;
  const last = item.length - 1;

  return (
    text.charCodeAt(start) === item.charCodeAt(0) &&
    text.charCodeAt(start + last) === item.charCodeAt(last) &&
    text.charCodeAt(start + middle) === item.charCodeAt(middle)
  );
}
