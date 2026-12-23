/** The Worker that tests/workers.test.ts runs in workerd. Each route answers with what the SDK returned. */
import { mkdir, writeFile } from "node:fs/promises";
import { SandboxError, connectSandbox, createSandbox, listSandboxes } from "../src/index.js";
import { memory } from "../src/memory.js";
import { e2b } from "../src/providers/e2b/index.js";
import { instabox } from "../src/providers/instabox/index.js";

interface Env {
  API_KEY: string;
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;

    return "ok";
  } catch (error) {
    return error instanceof SandboxError ? error.code : String(error);
  }
}

/** Older compatibility dates have no local filesystem to prepare. The transfers then have to say so. */
async function prepareLocalFile() {
  try {
    await mkdir("/tmp/local", { recursive: true });
    await writeFile("/tmp/local/a.txt", "from the worker");
  } catch {}
}

async function lifecycle(env: Env) {
  const provider = e2b({ apiKey: env.API_KEY });
  const box = await createSandbox(provider, { labels: { app: "worker" } });
  await box.files.write("greeting.txt", "héllo\n");
  const read = await box.run("cat greeting.txt");
  const failed = await box.run("exit 7");
  let streamed = "";

  for await (const chunk of box.run("echo one; sleep 0.2; echo two")) streamed += chunk.text;

  const slow = await box.run("sleep 20", { timeoutMs: 300 });

  const server = await box.start(
    `echo up; node -e 'require("http").createServer((_, r) => r.end("page")).listen(3000, "0.0.0.0")'`,
    { name: "server", ready: { port: 3000 } },
  );

  const logs = await server.logs();
  const preview = await box.preview(3000);
  const page = await (await fetch(preview.url, { headers: preview.headers })).text();
  await server.stop();
  const again = await connectSandbox(provider, box.id);
  const bytes = await again.files.read("greeting.txt", { as: "bytes" });
  await again.close();
  const listed = await listSandboxes(provider, { labels: { app: "worker" } });
  await box.destroy();

  return {
    stdout: read.stdout,
    exitCode: failed.exitCode,
    streamed,
    timedOut: slow.timedOut,
    logs: logs.text,
    page,
    bytes: bytes.length,
    listed: listed.map((info) => info.id === box.id),
    afterDestroy: await codeOf(connectSandbox(provider, box.id)),
  };
}

async function transfer(env: Env) {
  await using box = await createSandbox(e2b({ apiKey: env.API_KEY }));
  await box.run("mkdir -p remote && echo 1 > remote/a.txt");
  await prepareLocalFile();

  return {
    uploadDirectory: await codeOf(box.files.upload("/tmp/local", "uploaded")),
    downloadDirectory: await codeOf(box.files.download("remote", "/tmp/downloaded")),
    uploadFile: await codeOf(box.files.upload("/tmp/local/a.txt", "a.txt")),
    downloadFile: await codeOf(box.files.download("remote/a.txt", "/tmp/b.txt")),
    uploadMissing: await codeOf(box.files.upload("/tmp/missing.txt", "missing.txt")),
    read: await box.files.read("a.txt").catch(() => undefined),
  };
}

async function inMemory() {
  await using box = await createSandbox(memory());
  await box.files.write("hello.txt", "hello");

  return (await box.run("cat hello.txt && pwd")).output;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/lifecycle":
        return Response.json(await lifecycle(env));
      case "/transfer":
        return Response.json(await transfer(env));
      case "/memory":
        return Response.json(await inMemory());
      case "/instabox":
        return Response.json(await codeOf(listSandboxes(instabox({ apiKey: env.API_KEY }))));
      default:
        return new Response("Not found", { status: 404 });
    }
  },
};
