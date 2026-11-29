// fix: 1af690ff
// "fix(sdk): match peer errors from every loaded SDK copy": the Railway adapter remembered only the last
// loaded copy of the SDK's error classes, so a bundled error from an earlier copy mapped to "provider".
import * as Railway from "railway";
import { expect, test } from "vitest";

import type { ErrorCode } from "../../src/errors.js";
import { railwayError, rememberRailwayErrors } from "../../src/providers/railway/errors.js";
import * as fc from "./fc.js";

// A bundled copy of the SDK: the same classes, renamed so their names match nothing.
function renamed<C extends new (...args: any[]) => Error>(base: C) {
  return class extends base {};
}

function railwayCopy() {
  return {
    RailwayAuthError: renamed(Railway.RailwayAuthError),
    SandboxFileNotFoundError: renamed(Railway.SandboxFileNotFoundError),
    SandboxNotFoundError: renamed(Railway.SandboxNotFoundError),
    ExecControlUnsupportedError: renamed(Railway.ExecControlUnsupportedError),
    ExecNotStartedError: renamed(Railway.ExecNotStartedError),
    ExecInterruptedError: renamed(Railway.ExecInterruptedError),
    RailwayConnectionError: renamed(Railway.RailwayConnectionError),
    SandboxTimeoutError: renamed(Railway.SandboxTimeoutError),
  };
}

type Copy = ReturnType<typeof railwayCopy>;

type Kind = [ErrorCode, (copy: Copy, text: string) => Error];

const kinds: [Kind, ...Kind[]] = [
  ["auth", (copy) => new copy.RailwayAuthError("RAILWAY_API_TOKEN")],
  ["not_found", (copy, text) => new copy.SandboxNotFoundError({ id: text, environmentId: "env" })],
  [
    "file_not_found",
    (copy, text) =>
      new copy.SandboxFileNotFoundError({ operation: "read", path: `/${text}`, message: text }),
  ],
  ["unavailable", (copy, text) => new copy.ExecNotStartedError({ message: text })],
  ["unsupported", (copy, text) => new copy.ExecControlUnsupportedError({ message: text })],
];

test("an error from any loaded Railway SDK copy maps to its code", async () => {
  const others = fc.tuple(fc.nat(3), fc.nat(3)).filter(([before, after]) => before + after > 0);

  await fc.assert(
    fc.property(
      fc.tuple3(others, fc.constantFrom(...kinds), fc.string({ minLength: 1, maxLength: 12 })),
      ([[before, after], [code, make], text]) => {
        const target = railwayCopy();

        for (let index = 0; index < before; index++) rememberRailwayErrors(railwayCopy());
        rememberRailwayErrors(target);

        for (let index = 0; index < after; index++) rememberRailwayErrors(railwayCopy());

        expect(railwayError(make(target, text), "box").code).toBe(code);
      },
    ),
    { numRuns: 150 },
  );
});
