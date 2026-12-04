import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { tesser } from "../src/providers/tesser/index.js";
import { killCommand, wrappedCommand } from "../src/providers/tesser/exec.js";
import { keyFile } from "../src/providers/tesser/ssh.js";

const org = "org_0123456789ab";

/** A provider whose fetch records every request and answers each with `answer`. */
function recording() {
  const requests: { method: string; url: string }[] = [];

  const provider = tesser({
    token: `tsr_api_${"0".repeat(64)}`,
    orgId: org,
    fetch: async (url, init) => {
      requests.push({ method: init.method ?? "GET", url });

      return new Response("{}", { status: 500 });
    },
  });

  return { provider, requests };
}

describe("tesser adapter", () => {
  test("options tesser cannot honor are refused before any request", async () => {
    const { provider, requests } = recording();

    for (const options of [
      { size: { cpu: 3, memoryMb: 6144 } },
      { size: { cpu: 2, memoryMb: 8192, diskGb: 80 } },
      { timeoutMs: 60_000 },
      { idleTimeoutMs: 600_000 },
      { network: "none" as const },
    ])
      await expect(createSandbox(provider, options)).rejects.toMatchObject({
        code: "unsupported",
      });

    expect(requests).toHaveLength(0);
  });

  test("an error answer maps by tesser's code, and a create that failed on the server is outcome_unknown", async () => {
    const answers = [
      { status: 503, code: "fleet_full", expected: "unavailable" },
      { status: 402, code: "credit_exhausted", expected: "quota" },
      { status: 401, code: "unauthorized", expected: "auth" },
      { status: 500, code: "internal", expected: "outcome_unknown" },
    ];

    for (const { status, code, expected } of answers) {
      let calls = 0;

      const failing = tesser({
        token: `tsr_api_${"0".repeat(64)}`,
        orgId: org,
        fetch: async () =>
          calls++ === 0
            ? new Response(JSON.stringify({ publicKeys: [] }), { status: 200 })
            : new Response(JSON.stringify({ error: { code, message: "x" } }), { status }),
        requestTimeoutMs: 2_000,
      });

      await expect(createSandbox(failing, { size: "small" })).rejects.toMatchObject({
        code: expected,
      });
    }
  });

  test("the generated key is an OpenSSH ed25519 key whose public line reads back from the file", () => {
    const generated = keyFile(undefined);

    expect(generated.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+$/);
    expect(keyFile(readFileSync(generated.path, "utf8")).publicKey).toBe(generated.publicKey);

    const keygen = spawnSync("ssh-keygen", ["-y", "-f", generated.path], { encoding: "utf8" });

    if (keygen.status === 0)
      expect(keygen.stdout.trim().split(" ").slice(0, 2).join(" ")).toBe(generated.publicKey);
  });

  test("a key that is not an OpenSSH private key is invalid_argument", () => {
    expect(() => keyFile("not a key")).toThrow(
      expect.objectContaining({ code: "invalid_argument" }),
    );
  });

  test("the killer stops a command's whole process group, children included", async () => {
    const tag = `t${Date.now()}`;

    const command = wrappedCommand({
      cwd: "/tmp",
      command: "sleep 30 & sleep 30",
      tag,
      env: { A: "b" },
    });

    const child = spawn("sh", ["-c", command], { stdio: "ignore" });
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));

    await new Promise((resolve) => setTimeout(resolve, 300));
    const record = readFileSync(`/tmp/.sandbox-sdk/exec/${tag}`, "utf8").trim();
    const killed = spawnSync("sh", ["-c", killCommand(tag)]);

    expect(killed.status).toBe(0);
    expect(await exited).not.toBe(0);
    expect(spawnSync("sh", ["-c", `kill -0 -${record}`]).status).not.toBe(0);
  });

  test("a cancel that arrives before the command starts keeps it from running", () => {
    const tag = `c${Date.now()}`;

    expect(spawnSync("sh", ["-c", killCommand(tag)]).status).toBe(0);

    const run = spawnSync(
      "sh",
      ["-c", wrappedCommand({ cwd: "/tmp", command: "echo ran", tag, env: {} })],
      {
        encoding: "utf8",
      },
    );

    expect(run.status).toBe(137);
    expect(run.stdout).toBe("");
  });
});
