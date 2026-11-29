// fix: e4fe4a3e
// "fix(handle): recheck closed state after lazy secret recovery": an operation that started before
// close or destroy waited for secret recovery, then ran anyway once recovery settled.
import { expect, test } from "vitest";

import { connectSandbox, createSandbox, SandboxError } from "../../src/index.js";
import { memory } from "../../src/memory.js";
import type { Provider } from "../../src/provider.js";
import { secretRecoveryCommand } from "../../src/run.js";
import * as fc from "./fc.js";

type Operation = "run" | "read" | "exists" | "start";

test("operations waiting on recovery never reach the provider once the handle closed", async () => {
  const operations = fc.array(fc.constantFrom<Operation>("run", "read", "exists", "start"), {
    minLength: 1,
    maxLength: 4,
  });

  await fc.assert(
    fc.asyncProperty(
      fc.tuple3(operations, fc.constantFrom<"close" | "destroy">("close", "destroy"), fc.nat(10)),
      async ([chosen, which, pauseMs]) => {
        const backing = memory();
        const created = await createSandbox(backing, { secrets: { TOKEN: "secret-value" } });

        await created.files.write("notes.txt", "hello");
        let release = () => {};

        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });

        const reached: string[] = [];
        const { readSecretEnvironment } = backing;

        const provider: Provider = {
          ...backing,
          async exec(id, input) {
            if (input.command === secretRecoveryCommand) await gate;
            else reached.push(input.command);

            return backing.exec(id, input);
          },
          files: {
            ...backing.files,
            read: (id, path) => {
              reached.push(path);

              return backing.files.read(id, path);
            },
          },
          close: async () => {},
        };

        if (readSecretEnvironment)
          provider.readSecretEnvironment = async (id) => {
            await gate;

            return readSecretEnvironment(id);
          };

        try {
          const box = await connectSandbox(provider, created.id);

          const pending = chosen.map((operation, index) => {
            const work =
              operation === "run"
                ? box.run("echo after-close")
                : operation === "read"
                  ? box.files.read("notes.txt")
                  : operation === "exists"
                    ? box.files.exists("notes.txt")
                    : box.start("sleep 1", { name: `late-${index}` });

            return Promise.resolve(work).then(
              () => "ran",
              (error: Error) => (error instanceof SandboxError ? error.code : error.message),
            );
          });

          await new Promise((resolve) => setTimeout(resolve, pauseMs));
          await box[which]();
          release();

          expect(await Promise.all(pending)).toEqual(chosen.map(() => "not_found"));
          expect(reached).toEqual([]);
        } finally {
          release();
          await backing.destroy(created.id).catch(() => {});
        }
      },
    ),
    { numRuns: 40 },
  );
});
