// fix: 39e2c578
// "fix(sdk): reject failed Daytona snapshot states before accepting completion": a wait for a transient
// state to clear checked done() first, so a sandbox that went to error or build_failed counted as done.
import { expect, test } from "vitest";

import { SandboxError } from "../../src/errors.js";
import { daytonaHttp } from "../../src/providers/daytona/api.js";
import * as fc from "./fc.js";

type Action = "snapshot" | "resize";

const transient = { snapshot: "snapshotting", resize: "resizing" };

function control(states: string[], action: Action) {
  const queue = [...states];

  return daytonaHttp({
    baseUrl: () => "https://daytona.test/api",
    credentials: () => ({ apiKey: "key" }),
    requestTimeoutMs: 5_000,
    secrets: () => [],
    fetch: async (_input, init) =>
      Response.json({
        id: "sbx-1",
        labels: {},
        state: init.method === "POST" ? transient[action] : (queue.shift() ?? "error"),
      }),
  }).control;
}

test("a wait for a transient state to clear rejects when the sandbox lands in a failed state", async () => {
  const run = fc.tuple3(
    fc.constantFrom<Action>("snapshot", "resize"),
    fc.constantFrom("error", "build_failed"),
    fc.nat(1),
  );

  await fc.assert(
    fc.property(run, async ([action, failed, polls]) => {
      const states = [...Array.from({ length: polls }, () => transient[action]), failed];
      const api = control(states, action);

      const pending =
        action === "snapshot"
          ? api.snapshot("sbx-1", "snap", 5_000)
          : api.resize("sbx-1", { cpu: 1, memory: 1, disk: 1 }, 5_000);

      const outcome = await pending.then(
        () => "resolved",
        (error: Error) => (error instanceof SandboxError ? error.code : error.message),
      );

      expect(outcome).toBe("provider");
    }),
    { numRuns: 24 },
  );
});
