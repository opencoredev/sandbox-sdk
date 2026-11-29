// fix: c75489ef
// "fix(boxd): publish keyed metadata only after egress is confirmed, and drop failed machines locally":
// the guest metadata write that makes a keyed machine findable raced setEgressAllow, and a machine whose
// create failed stayed in the adapter's local map.
import type { Machine } from "@boxd-sh/sdk";
import { expect, test } from "vitest";

import { SandboxError } from "../../src/errors.js";
import {
  createBoxdProvider,
  type BoxdClient,
  type BoxdModule,
  type BoxdTransfers,
} from "../../src/providers/boxd/provider.js";
import * as fc from "./fc.js";

const charFrom = (alphabet: string) => fc.nat(alphabet.length - 1).map((at) => alphabet.charAt(at));

/** The client members a create with an allow-list reaches. */
class FakeBoxd {
  readonly guestCalls: string[] = [];

  constructor(
    readonly machineId: string,
    readonly confirm: (requested: string[]) => Promise<string[]>,
  ) {}

  readonly machines: Pick<
    BoxdClient["machines"],
    "create" | "delete" | "setEgressAllow" | "exec" | "streamExec"
  > = {
    create: async (params) => {
      // SAFETY: the adapter reads only id, name, status and createdAt from a created machine.
      const machine = { id: this.machineId, name: params.name, status: "running" } as Machine;

      return machine;
    },
    delete: async () => {},
    setEgressAllow: async (_id, entries) => this.confirm(entries),
    exec: async () => {
      this.guestCalls.push("exec");

      throw new Error("guest unreachable");
    },
    streamExec: () => {
      this.guestCalls.push("streamExec");

      throw new Error("guest unreachable");
    },
  };
}

type ClientOptions = ConstructorParameters<BoxdModule<BoxdClient>["Boxd"]>[0];

const noTransfers: BoxdTransfers = {
  upload: async () => 0,
  download: async () => new Uint8Array(),
  closeMachine: async () => {},
  releaseIdle: async () => {},
};

test("a create whose allow-list is not confirmed writes no guest metadata and keeps no machine", async () => {
  const host = fc.stringOf(charFrom("abcdefghijklmnopqrstuvwxyz"), { minLength: 1, maxLength: 10 });

  const run = fc.tuple3(
    fc.array(
      host.map((name) => `${name}.example.com`),
      { minLength: 1, maxLength: 4 },
    ),
    fc.boolean(),
    fc.stringOf(charFrom("abcdef0123456789"), { minLength: 8, maxLength: 16 }),
  );

  await fc.assert(
    fc.property(run, async ([allow, rejects, machineId]) => {
      const client = new FakeBoxd(machineId, async (requested) => {
        if (rejects) throw Object.assign(new Error("egress update failed"), { status: 500 });

        return requested.slice(1);
      });

      // SAFETY: the constructed client is the fake, which implements every member a failed create reaches.
      const module = {
        Boxd: class {
          constructor(_options: ClientOptions) {
            return client;
          }
        },
      } as BoxdModule<BoxdClient>;

      const provider = createBoxdProvider(
        { apiKey: "key" },
        async () => module,
        () => noTransfers,
      );

      const outcome = await provider
        .create({ key: `key-${machineId}`, labels: { "sandbox-sdk": "1" }, network: { allow } })
        .then(
          () => "created",
          (error: Error) => (error instanceof SandboxError ? "rejected" : error.message),
        );

      expect(outcome).toBe("rejected");
      expect(client.guestCalls).toEqual([]);
      expect(() => provider.native(machineId)).toThrow(SandboxError);
    }),
    { numRuns: 80 },
  );
});
