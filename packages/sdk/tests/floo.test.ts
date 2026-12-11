import { describe, expect, test } from "vitest";
import type { FlooClient } from "floo-sandbox";
import { createFlooProvider } from "../src/providers/floo/index.js";

// A fake floo-sandbox client: records create params and tags, serves files
// from a map, and answers exec with a canned process. No network.
function fakeClient() {
  const creates: Record<string, unknown>[] = [];
  const boxes: FakeBox[] = [];
  let loads = 0;
  let failure: Error | undefined;

  class FakeBox {
    sandboxId = `sb-${boxes.length + 1}`;
    tags: Record<string, string> = {};
    files = new Map<string, Uint8Array>();
    directories: string[] = [];
    terminated = false;
    filesystem = {
      makeDirectory: async (path: string) => {
        this.directories.push(path);
      },
      readBytes: async (path: string) => {
        const data = this.files.get(path);

        if (!data) {
          const error = new Error("not found");
          error.name = "SandboxFilesystemNotFoundError";
          throw error;
        }

        return data;
      },
      writeBytes: async (data: Uint8Array, path: string) => {
        this.files.set(path, data);
      },
      listFiles: async () => [],
      stat: async (path: string) => ({
        name: path,
        path,
        type: "file" as const,
        size: this.files.get(path)?.length ?? 0,
        mode: 0o644,
        permissions: "rw-r--r--",
        owner: "root",
        group: "root",
        modifiedTime: 0,
        symlinkTarget: null,
      }),
      remove: async (path: string) => {
        this.files.delete(path);
      },
    };

    async exec() {
      return {
        stdin: { writeText: async () => {}, close: async () => {} },
        stdout: new ReadableStream<string>({
          start: (controller) => {
            controller.enqueue("hello\n");
            controller.close();
          },
        }),
        stderr: new ReadableStream<string>({
          start: (controller) => {
            controller.enqueue("__sandbox_sdk_pgid__=42\n");
            controller.close();
          },
        }),
        wait: async () => 0,
      };
    }

    async getTags() {
      return { ...this.tags };
    }

    async setTags(tags: Record<string, string>) {
      this.tags = { ...tags };
    }

    async poll() {
      return this.terminated ? 137 : null;
    }

    async terminate() {
      this.terminated = true;
    }

    async tunnels() {
      return { 3000: { url: "https://example.invalid" } };
    }

    async snapshotFilesystem() {
      return { imageId: "snap-1" };
    }
  }

  const client = {
    apps: {
      fromName: async (name: string) => ({ appId: `app-${name}`, name }),
    },
    images: {
      fromRegistry: (tag: string) => ({
        imageId: "",
        tag,
        dockerfileCommands: (commands: string[]) => ({
          imageId: "",
          tag,
          commands,
          dockerfileCommands: () => {
            throw new Error("unused");
          },
        }),
      }),
      fromId: async (imageId: string) => ({ imageId }),
    },
    sandboxes: {
      create: async (_app: unknown, _image: unknown, params: Record<string, unknown>) => {
        if (failure) throw failure;
        creates.push(params);
        const box = new FakeBox();
        boxes.push(box);

        return box;
      },
      fromId: async (id: string) => {
        const box = boxes.find((candidate) => candidate.sandboxId === id);

        if (!box) {
          const error = new Error("not found");
          error.name = "NotFoundError";
          throw error;
        }

        return box;
      },
      list: async function* () {
        yield* boxes.filter((box) => !box.terminated);
      },
    },
    close: () => {},
  };

  return {
    creates,
    boxes,
    get loads() {
      return loads;
    },
    failWith(error: Error) {
      failure = error;
    },
    load: async () => {
      loads += 1;

      return client as unknown as FlooClient;
    },
  };
}

const labels = { "sandbox-sdk": "1" };

describe("Floo adapter", () => {
  test("declares Floo capabilities and omits methods it cannot back", () => {
    const provider = createFlooProvider(fakeClient().load);

    expect(provider.name).toBe("floo");
    expect(provider.keyMode).toBe("exact");
    expect([...provider.capabilities].sort()).toEqual(["network-policy", "size", "snapshot"]);
    expect(provider.deleteSnapshot).toBeUndefined();
    expect(provider.buildTemplate).toBeUndefined();
    expect(provider.deleteTemplate).toBeUndefined();
    expect(provider.pause).toBeUndefined();
  });

  test("create translates Modal-shaped params to floo-sandbox params", async () => {
    const fake = fakeClient();
    const provider = createFlooProvider(fake.load);
    const info = await provider.create({
      key: "user:1",
      labels,
      ports: [3000],
      size: "small",
      network: "none",
      env: { MODE: "test" },
      timeoutMs: 600_000,
    });

    expect(info.key).toBe("user:1");
    expect(fake.creates).toHaveLength(1);
    const params = fake.creates[0];

    // Floo refuses unknown options by name: none of these may be sent.
    for (const field of ["tags", "workdir", "idleTimeoutMs", "regions", "runtime"])
      expect(params).not.toHaveProperty(field);
    expect(params).toMatchObject({
      cpu: 1,
      cpuLimit: 1,
      memoryMiB: 512,
      memoryLimitMiB: 512,
      blockNetwork: true,
      encryptedPorts: [3000],
      env: { MODE: "test" },
      timeoutMs: 600_000,
    });
    expect(params.name).toMatch(/^sdk-[0-9a-f]{56}$/);
    // Tags land through setTags, and /workspace through a file call.
    expect(fake.boxes[0].tags).toMatchObject({ "sandbox-sdk": "1", "sandbox-sdk-key": "user:1" });
    expect(fake.boxes[0].directories).toEqual(["/workspace"]);
  });

  test("allow lists pass through; find resolves a key by its tag", async () => {
    const fake = fakeClient();
    const provider = createFlooProvider(fake.load);
    await provider.create({
      key: "user:2",
      labels,
      ports: [],
      network: { allow: ["example.com", "10.0.0.0/8"] },
    });

    expect(fake.creates[0]).toMatchObject({
      outboundDomainAllowlist: ["example.com"],
      outboundCidrAllowlist: ["10.0.0.0/8"],
    });
    expect(fake.creates[0]).not.toHaveProperty("blockNetwork");

    const found = await provider.find("user:2");

    expect(found?.key).toBe("user:2");
    expect(await provider.find("user:missing")).toBeUndefined();
  });

  test("exec and files go through the native sandbox", async () => {
    const fake = fakeClient();
    const provider = createFlooProvider(fake.load);
    const info = await provider.create({ labels, ports: [] });
    const chunks: string[] = [];
    const result = await provider.exec(info.id, {
      command: "echo hello",
      cwd: "/workspace",
      env: {},
      timeoutMs: 5_000,
      onChunk: (chunk) => chunks.push(chunk.text),
    });

    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(chunks.join("")).toBe("hello\n");

    await provider.files.write(info.id, "/workspace/a.txt", new TextEncoder().encode("hi"));
    expect(new TextDecoder().decode(await provider.files.read(info.id, "/workspace/a.txt"))).toBe(
      "hi",
    );
    await expect(provider.files.read(info.id, "/workspace/missing")).rejects.toMatchObject({
      code: "file_not_found",
      provider: "floo",
    });
    expect(await provider.previewUrl(info.id, 3000)).toEqual({ url: "https://example.invalid" });
  });

  test("idleTimeoutMs and oversize requests reject before any request", async () => {
    const fake = fakeClient();
    const provider = createFlooProvider(fake.load);

    await expect(
      provider.create({ labels, ports: [], idleTimeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "floo" });
    await expect(
      provider.create({ labels, ports: [], size: { cpu: 8, memoryMb: 4096 } }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "floo" });
    await expect(
      provider.create({ labels, ports: [], size: { cpu: 4, memoryMb: 8192 } }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "floo" });
    expect(fake.loads).toBe(0);
    expect(fake.creates).toHaveLength(0);
  });

  test("native errors map by name and report the floo provider", async () => {
    const fake = fakeClient();
    const auth = new Error("bad key");
    auth.name = "AuthError";
    fake.failWith(auth);
    const provider = createFlooProvider(fake.load);

    await expect(provider.create({ labels, ports: [] })).rejects.toMatchObject({
      code: "auth",
      provider: "floo",
    });
  });
});
