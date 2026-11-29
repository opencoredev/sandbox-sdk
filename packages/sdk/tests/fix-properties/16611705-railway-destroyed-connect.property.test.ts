// fix: 16611705
// "fix(railway): report a destroyed sandbox as not_found on connect": Railway keeps destroyed VMs, so
// connect reached the gone VM, its marker read failed as a lost connection, and the caller saw outcome_unknown.
import * as Railway from "railway";
import { expect, test } from "vitest";

import { SandboxError } from "../../src/errors.js";
import {
  createRailwayProvider,
  type RailwayBox,
  type RailwayModule,
} from "../../src/providers/railway/provider.js";
import * as fc from "./fc.js";

function destroyedBox(id: string, status: RailwayBox["status"]): RailwayBox {
  const fake: Pick<RailwayBox, "id" | "createdAt" | "status"> & {
    files: Pick<RailwayBox["files"], "read">;
  } = {
    id,
    createdAt: new Date(0).toISOString(),
    status,
    files: {
      read: async () => {
        throw new Railway.RailwayConnectionError({ message: "socket closed", closeCode: 1006 });
      },
    },
  };

  // SAFETY: connect reads only id, createdAt, status and files.read before it fails.
  return fake as RailwayBox;
}

test("connecting to a destroyed or destroying Railway VM is not_found", async () => {
  const charFrom = (alphabet: string) =>
    fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

  const id = fc.stringOf(charFrom("abcdef0123456789-"), { minLength: 1, maxLength: 36 });

  await fc.assert(
    fc.property(
      fc.tuple(id, fc.constantFrom<RailwayBox["status"]>("DESTROYED", "DESTROYING")),
      async ([sandboxId, status]) => {
        const module: RailwayModule<RailwayBox> = {
          ...Railway,
          Sandbox: {
            create: async () => {
              throw new Error("create is not part of this property");
            },
            connect: async (connected) => destroyedBox(connected, status),
          },
        };

        const provider = createRailwayProvider(
          { token: "token", environmentId: "env" },
          async () => module,
        );

        const outcome = await provider.connect(sandboxId).then(
          () => "connected",
          (error: Error) => (error instanceof SandboxError ? error.code : error.message),
        );

        expect(outcome).toBe("not_found");
      },
    ),
    { numRuns: 100 },
  );
});
