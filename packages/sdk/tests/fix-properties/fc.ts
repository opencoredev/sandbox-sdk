// A small property-testing harness shaped like fast-check (fc.assert, fc.property, shrinking
// arbitraries), kept in the repo because fast-check had no apm verdict when these tests were written.
// Each property in this folder guards one historical fix; its file's "// fix:" header names the commit.
// The default seed is fixed so every run is reproducible; FC_SEED picks another.

type Rng = () => number;

type Shrinker<T> = (value: T) => Iterable<T>;

export class Arbitrary<T> {
  constructor(
    readonly generate: (rng: Rng) => T,
    readonly shrink: Shrinker<T> = () => [],
  ) {}

  map<U>(transform: (value: T) => U): Arbitrary<U> {
    return new Arbitrary((rng) => transform(this.generate(rng)));
  }

  filter(keep: (value: T) => boolean): Arbitrary<T> {
    return new Arbitrary(
      (rng) => {
        for (let attempt = 0; attempt < 1000; attempt++) {
          const value = this.generate(rng);

          if (keep(value)) return value;
        }

        throw new Error("filter rejected 1000 values in a row");
      },
      (value) => [...this.shrink(value)].filter(keep),
    );
  }
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function* shrinkInteger(value: number, target: number): Iterable<number> {
  if (value === target) return;
  yield target;

  for (let delta = Math.trunc((value - target) / 2); delta !== 0; delta = Math.trunc(delta / 2))
    yield value - delta;
}

export function integer(range: { min?: number; max?: number } = {}): Arbitrary<number> {
  const min = range.min ?? -1000;
  const max = range.max ?? 1000;
  const target = min > 0 ? min : max < 0 ? max : 0;

  return new Arbitrary(
    (rng) => min + Math.floor(rng() * (max - min + 1)),
    (value) => shrinkInteger(value, target),
  );
}

export function nat(max = 1000): Arbitrary<number> {
  return integer({ min: 0, max });
}

export function boolean(): Arbitrary<boolean> {
  return new Arbitrary(
    (rng) => rng() < 0.5,
    (value) => (value ? [false] : []),
  );
}

export function constant<T>(value: T): Arbitrary<T> {
  return new Arbitrary(() => value);
}

export function constantFrom<T>(...values: [T, ...T[]]): Arbitrary<T> {
  const [first] = values;

  return new Arbitrary(
    (rng) => values[Math.floor(rng() * values.length)] ?? first,
    (value) => values.slice(0, Math.max(0, values.indexOf(value))),
  );
}

export function oneof<T>(...choices: [Arbitrary<T>, ...Arbitrary<T>[]]): Arbitrary<T> {
  const [first] = choices;

  return new Arbitrary((rng) =>
    (choices[Math.floor(rng() * choices.length)] ?? first).generate(rng),
  );
}

export function option<T>(source: Arbitrary<T>): Arbitrary<T | undefined> {
  return new Arbitrary<T | undefined>(
    (rng) => (rng() < 0.2 ? undefined : source.generate(rng)),
    function* (value) {
      if (value === undefined) return;
      yield undefined;
      yield* source.shrink(value);
    },
  );
}

export function array<T>(
  item: Arbitrary<T>,
  length: { minLength?: number; maxLength?: number } = {},
): Arbitrary<T[]> {
  const minLength = length.minLength ?? 0;
  const maxLength = length.maxLength ?? 10;

  return new Arbitrary(
    (rng) =>
      Array.from({ length: minLength + Math.floor(rng() * (maxLength - minLength + 1)) }, () =>
        item.generate(rng),
      ),
    function* (value) {
      for (
        let size = minLength;
        size < value.length;
        size = Math.max(size + 1, Math.ceil((size + value.length) / 2))
      ) {
        yield value.slice(0, size);
        yield value.slice(value.length - size);
      }

      for (const [index, element] of value.entries()) {
        if (value.length > minLength) yield [...value.slice(0, index), ...value.slice(index + 1)];

        for (const smaller of item.shrink(element))
          yield [...value.slice(0, index), smaller, ...value.slice(index + 1)];
      }
    },
  );
}

export function tuple<A, B>(first: Arbitrary<A>, second: Arbitrary<B>): Arbitrary<[A, B]> {
  return new Arbitrary<[A, B]>(
    (rng) => [first.generate(rng), second.generate(rng)],
    function* ([a, b]) {
      for (const smaller of first.shrink(a)) yield [smaller, b];

      for (const smaller of second.shrink(b)) yield [a, smaller];
    },
  );
}

export function tuple3<A, B, C>(
  first: Arbitrary<A>,
  second: Arbitrary<B>,
  third: Arbitrary<C>,
): Arbitrary<[A, B, C]> {
  return new Arbitrary<[A, B, C]>(
    (rng) => [first.generate(rng), second.generate(rng), third.generate(rng)],
    function* ([a, b, c]) {
      for (const smaller of first.shrink(a)) yield [smaller, b, c];

      for (const smaller of second.shrink(b)) yield [a, smaller, c];

      for (const smaller of third.shrink(c)) yield [a, b, smaller];
    },
  );
}

/** One code point: ASCII, Latin and other BMP letters, CJK, or an astral emoji (a surrogate pair in UTF-16). */
export function codePoint(): Arbitrary<string> {
  return new Arbitrary(
    (rng) => {
      const roll = rng();

      if (roll < 0.4) return String.fromCodePoint(0x20 + Math.floor(rng() * 0x5f));

      if (roll < 0.6) return String.fromCodePoint(0xa0 + Math.floor(rng() * 0x700));

      if (roll < 0.75) return String.fromCodePoint(0x4e00 + Math.floor(rng() * 0x5000));

      return String.fromCodePoint(0x1f300 + Math.floor(rng() * 0x300));
    },
    (value) => (value === "a" ? [] : ["a"]),
  );
}

export function asciiChar(): Arbitrary<string> {
  return new Arbitrary(
    (rng) => String.fromCharCode(0x20 + Math.floor(rng() * 0x5f)),
    (value) => (value === "a" ? [] : ["a"]),
  );
}

export function stringOf(
  char: Arbitrary<string>,
  length: { minLength?: number; maxLength?: number } = {},
): Arbitrary<string> {
  const chars = array(char, length);

  return new Arbitrary(
    (rng) => chars.generate(rng).join(""),
    (value) => Array.from(chars.shrink(Array.from(value)), (smaller) => smaller.join("")),
  );
}

export function string(length: { minLength?: number; maxLength?: number } = {}): Arbitrary<string> {
  return stringOf(asciiChar(), length);
}

export function unicodeString(
  length: { minLength?: number; maxLength?: number } = {},
): Arbitrary<string> {
  return stringOf(codePoint(), length);
}

export function uint8Array(
  length: { minLength?: number; maxLength?: number } = {},
): Arbitrary<Uint8Array<ArrayBuffer>> {
  const bytes = array(integer({ min: 0, max: 255 }), length);

  return new Arbitrary(
    (rng) => Uint8Array.from(bytes.generate(rng)),
    (value) => Array.from(bytes.shrink([...value]), (smaller) => Uint8Array.from(smaller)),
  );
}

type Verdict = boolean | void;

export interface Property<T> {
  arbitrary: Arbitrary<T>;
  check(value: T): Verdict | Promise<Verdict>;
}

export function property<T>(
  arbitrary: Arbitrary<T>,
  check: (value: T) => Verdict | Promise<Verdict>,
): Property<T> {
  return { arbitrary, check };
}

export const asyncProperty = property;

async function failure<T>(prop: Property<T>, value: T): Promise<Error | undefined> {
  try {
    return (await prop.check(value)) === false ? new Error("Property returned false") : undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

type Shown =
  | Uint8Array
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly Shown[]
  | { readonly [key: string]: Shown };

function show<T>(value: T): string {
  return JSON.stringify(value, (_key: string, item: Shown) => {
    if (item instanceof Uint8Array) return `Uint8Array[${[...item].join(",")}]`;

    return item === undefined ? "<undefined>" : item;
  });
}

/** Runs the property on numRuns generated inputs. On a failure it shrinks the input and throws an
 * error that starts with fast-check's "Property failed after N tests" line. */
export async function assert<T>(
  prop: Property<T>,
  run: { numRuns?: number; seed?: number } = {},
): Promise<void> {
  const seed = run.seed ?? Number(process.env.FC_SEED ?? 0x5eed);
  const numRuns = run.numRuns ?? 100;
  const rng = mulberry32(seed);

  for (let attempt = 1; attempt <= numRuns; attempt++) {
    let value = prop.arbitrary.generate(rng);
    let error = await failure(prop, value);

    if (error === undefined) continue;
    let shrinks = 0;

    for (let improved = true; improved && shrinks < 500;) {
      improved = false;

      for (const smaller of prop.arbitrary.shrink(value)) {
        const smallerError = await failure(prop, smaller);

        if (smallerError === undefined) continue;
        value = smaller;
        error = smallerError;
        shrinks++;
        improved = true;
        break;
      }
    }

    throw new Error(
      `Property failed after ${attempt} tests\n{ seed: ${seed} }\nCounterexample: ${show(value)}\nShrunk ${shrinks} time(s)\nGot error: ${error.message}`,
      { cause: error },
    );
  }
}
