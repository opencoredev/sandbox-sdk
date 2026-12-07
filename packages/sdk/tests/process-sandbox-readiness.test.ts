import { createServer } from "node:net";
import { describe, expect, test } from "vitest";
import { createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { isString } from "../src/shared/narrow.js";
import { shellProvider } from "./shell-provider.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (!address || isString(address)) {
        server.close(() => reject(new Error("Could not allocate ephemeral port")));

        return;
      }

      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

describe('in-sandbox port and HTTP readiness with from: "sandbox" (#71)', () => {
  test("passes port readiness inside the sandbox even when the preview URL is unreachable", async () => {
    const port = await freePort();
    const box = await createSandbox(await shellProvider());

    try {
      const proc = await box.start(
        `node -e 'require("net").createServer().listen(${port}, "127.0.0.1")'`,
        {
          name: "tcp-srv",
          ready: { port, from: "sandbox" },
          readyTimeoutMs: 10_000,
        },
      );

      expect(proc.ready).toBe(true);
      expect(proc.status).toBe("running");
      expect(proc.url).toBe(`http://unused.invalid:${port}/`);
      await proc.stop();
    } finally {
      await box.destroy();
    }
  });

  test("passes HTTP readiness inside the sandbox and preserves from: sandbox across restart()", async () => {
    const port = await freePort();
    const box = await createSandbox(await shellProvider());

    try {
      const serverScript = [
        'const http = require("http");',
        "let ready = false;",
        "setTimeout(() => { ready = true; }, 150);",
        'http.createServer((req, res) => { res.statusCode = req.url === "/health" && ready ? 200 : 503; res.end("ok"); })',
        `.listen(${port}, "127.0.0.1");`,
      ].join(" ");

      const proc = await box.start(`node -e '${serverScript}'`, {
        name: "http-srv",
        ready: { http: { port, path: "/health" }, from: "sandbox" },
        readyTimeoutMs: 10_000,
      });

      expect(proc.ready).toBe(true);
      expect(proc.url).toBe(`http://unused.invalid:${port}/`);

      await proc.restart();
      expect(proc.ready).toBe(true);
      await proc.stop();
    } finally {
      await box.destroy();
    }
  });

  test("rejects with process_exited when the process crashes before in-sandbox readiness", async () => {
    const port = await freePort();
    const box = await createSandbox(await shellProvider());

    try {
      await expect(
        box.start("echo boom >&2; exit 2", {
          name: "crash-srv",
          ready: { port, from: "sandbox" },
          readyTimeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: "process_exited" });
    } finally {
      await box.destroy();
    }
  });

  test("validates port, local HTTP path, and stream-mode support before launching", async () => {
    const box = await createSandbox(memory());

    try {
      await expect(
        box.start("echo hi", { ready: { port: 0, from: "sandbox" } }),
      ).rejects.toMatchObject({ code: "invalid_argument" });

      await expect(
        box.start("echo hi", {
          ready: { http: { port: 8080, path: "https://evil.example/health" }, from: "sandbox" },
        }),
      ).rejects.toMatchObject({ code: "invalid_argument" });
    } finally {
      await box.destroy();
    }

    const streamBase = memory();

    const streamProvider: Provider = {
      ...streamBase,
      processMode: "stream",
    };

    const streamBox = await createSandbox(streamProvider);

    try {
      await expect(
        streamBox.start("echo hi", { ready: { port: 8080, from: "sandbox" } }),
      ).rejects.toMatchObject({ code: "unsupported" });
    } finally {
      await streamBox.destroy();
    }
  });

  test("bypasses sandbox http_proxy for loopback readiness checks", async () => {
    const port = await freePort();

    const box = await createSandbox(await shellProvider(), {
      env: { http_proxy: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1" },
    });

    try {
      const proc = await box.start(
        `node -e 'require("http").createServer((_,res)=>{res.statusCode=200;res.end("ok")}).listen(${port},"127.0.0.1")'`,
        {
          name: "proxied-srv",
          ready: { http: { port, path: "/health" }, from: "sandbox" },
          readyTimeoutMs: 10_000,
        },
      );

      expect(proc.ready).toBe(true);
      await proc.stop();
    } finally {
      await box.destroy();
    }
  });

  test("default preview readiness still accepts full same-origin preview URLs", async () => {
    const port = await freePort();
    const base = await shellProvider();

    const provider: Provider = {
      ...base,
      async previewUrl(_id, previewPort) {
        return { url: `http://127.0.0.1:${previewPort}` };
      },
    };

    const box = await createSandbox(provider);

    try {
      const proc = await box.start(
        `node -e 'require("http").createServer((_,res)=>{res.statusCode=200;res.end("ok")}).listen(${port},"127.0.0.1")'`,
        {
          name: "abs-preview",
          ready: { http: { port, path: `http://127.0.0.1:${port}/health` } },
          readyTimeoutMs: 10_000,
        },
      );

      expect(proc.ready).toBe(true);
      await proc.stop();
    } finally {
      await box.destroy();
    }
  });
});
