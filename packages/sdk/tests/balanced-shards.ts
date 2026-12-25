import type { BaseSequencer, TestSpecification } from "vitest/node";

/** Seconds a file not in the list is taken to need. */
const unlisted = 1;

/**
 * A vitest sequencer that gives every shard about the same work and starts the longest files first.
 * Vitest's own splits by a hash of the path, which can put the slowest files in one shard.
 *
 * `seconds` holds the slow files' durations by path from the package root. It only steers the
 * balance: a file that is missing or out of date still runs, in exactly one shard.
 */
export function balancedShards(Base: typeof BaseSequencer, seconds: Record<string, number>) {
  return class BalancedShards extends Base {
    #path(file: TestSpecification) {
      return file.moduleId.slice(this.ctx.config.root.length + 1);
    }

    #slowestFirst(files: TestSpecification[]) {
      return files
        .map((file) => ({ file, path: this.#path(file) }))
        .map(({ file, path }) => ({ file, path, cost: seconds[path] ?? unlisted }))
        .sort((a, b) => b.cost - a.cost || (a.path < b.path ? -1 : 1));
    }

    override async shard(files: TestSpecification[]) {
      const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };

      const shards = Array.from({ length: count }, () => ({
        cost: 0,
        files: new Array<TestSpecification>(),
      }));

      for (const { file, cost } of this.#slowestFirst(files)) {
        const lightest = shards.reduce((least, shard) => (shard.cost < least.cost ? shard : least));

        lightest.cost += cost;
        lightest.files.push(file);
      }

      return shards[index - 1]?.files ?? [];
    }

    override async sort(files: TestSpecification[]) {
      return this.#slowestFirst(files).map(({ file }) => file);
    }
  };
}
