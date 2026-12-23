/** Runs a Worker in the real Workers runtime (`workerd`), offline.
 *
 *   await using worker = await startWorker({ source, compatibilityDate: "2026-08-04", egress: fake.fetch(fetch) });
 *   const response = await worker.fetch("/path");
 *
 * Every request the Worker sends goes to `egress`, so it never reaches the network. The Worker may import the
 * SDK by package name or from `../src`. Both load `src`, or the built package when SANDBOX_SDK_PACKAGE names its
 * directory (scripts/workers-smoke.ts).
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import pkg from "../package.json" with { type: "json" };
import { isString } from "../src/shared/narrow.js";

/** What Wrangler's unenv preset bundles: functions that carry `__unenv__` and throw when called. */
const stubs = {
  "node:fs": "export const promises = { lstat: stub('fs.lstat') };",
  "node:os": "export const tmpdir = () => '/tmp';",
  "node:child_process": "export const execFile = stub('child_process.execFile');",
};

export interface WorkerOptions {
  /** TypeScript source of the entry module. Its relative imports resolve from this directory. */
  source: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  /** Text bindings, such as an API key. */
  env?: Record<string, string>;
  /** Durable Object bindings: binding name to exported class name. */
  durableObjects?: Record<string, string>;
  /** Node modules to replace with stubs, as Wrangler does where the compatibility date lacks them. */
  stubs?: (keyof typeof stubs)[];
  /** Answers every request the Worker sends. */
  egress: typeof fetch;
}

export interface RunningWorker extends AsyncDisposable {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Sends a request, then resets the connection once `when` resolves, as a client that goes away does. */
  disconnect(path: string, when: () => Promise<void>, body?: string): Promise<void>;
}

// The package's main module exports the path of the platform binary, and has no type declarations.
const workerd: string = createRequire(import.meta.url)("workerd").default;
const packageDir = process.env.SANDBOX_SDK_PACKAGE;
const sdkDir = resolve(import.meta.dirname, "..");

const sdk: Plugin = {
  name: "sandbox-sdk",
  setup({ onResolve }) {
    if (packageDir)
      onResolve({ filter: /^\.\.\/src\// }, ({ path }) => ({
        path: resolve(packageDir, path.replace("../src/", "dist/")),
      }));

    onResolve({ filter: /^@opencoredev\/sandbox-sdk(\/|$)/ }, ({ path }) => {
      const subpath = `.${path.slice(pkg.name.length)}`;
      const target = Object.entries(pkg.exports).find(([name]) => name === subpath)?.[1];

      if (target === undefined || isString(target))
        return { errors: [{ text: `${path} is not an SDK export` }] };

      return {
        path: packageDir
          ? resolve(packageDir, target.default)
          : resolve(sdkDir, target.default.replace("./dist/", "src/").replace(/\.js$/, ".ts")),
      };
    });
  },
};

const wranglerStubs = (names: WorkerOptions["stubs"] = []): Plugin => ({
  name: "wrangler-stubs",
  setup({ onResolve, onLoad }) {
    for (const name of names) {
      onResolve({ filter: new RegExp(`^${name}$`) }, () => ({ path: name, namespace: "unenv" }));
      onLoad({ filter: new RegExp(`^${name}$`), namespace: "unenv" }, () => ({
        contents: `const stub = (name) => Object.assign(() => { throw new Error("[unenv] " + name + " is not implemented yet!"); }, { __unenv__: true });
${stubs[name]}`,
      }));
    }
  },
});

/** The settings Wrangler bundles with. Its polyfills are left out unless a test asks, so a missing module fails. */
async function bundle({ source, stubs: names }: WorkerOptions): Promise<string> {
  const result = await build({
    stdin: {
      contents: source,
      resolveDir: import.meta.dirname,
      sourcefile: "worker.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2024",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    plugins: [wranglerStubs(names), sdk],
    write: false,
    logLevel: "silent",
  });

  return result.outputFiles[0]!.text;
}

async function forward(egress: typeof fetch, request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];

  for await (const chunk of request) chunks.push(Buffer.from(chunk));

  const headers = new Headers();

  for (const [name, value] of Object.entries(request.headers))
    if (value !== undefined && !["host", "connection", "transfer-encoding"].includes(name))
      headers.set(name, String(value));
  headers.delete("content-length");

  // The Worker going away doesn't cancel what a provider already started, so neither does this.
  const answer = await egress(`https://${request.headers.host}${request.url}`, {
    method: request.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
    redirect: "manual",
  });

  const answerHeaders = [...answer.headers].filter(
    ([name]) => !["content-encoding", "content-length", "transfer-encoding"].includes(name),
  );

  response.writeHead(answer.status, Object.fromEntries(answerHeaders));

  const reader = answer.body?.getReader();

  for (let next = await reader?.read(); next && !next.done; next = await reader?.read())
    response.write(next.value);
  response.end();
}

const text = (value: string) => JSON.stringify(value);

function config(options: WorkerOptions, egressPort: number): string {
  const objects = Object.entries(options.durableObjects ?? {});

  const bindings = [
    ...Object.entries(options.env ?? {}).map(
      ([name, value]) => `(name = ${text(name)}, text = ${text(value)})`,
    ),
    ...objects.map(
      ([name, className]) => `(name = ${text(name)}, durableObjectNamespace = ${text(className)})`,
    ),
  ];

  const namespaces = objects.map(
    ([, className]) =>
      `(className = ${text(className)}, uniqueKey = ${text(className)}, enableSql = true)`,
  );

  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker", esModule = embed "worker.js")],
      compatibilityDate = ${text(options.compatibilityDate)},
      compatibilityFlags = ${JSON.stringify(options.compatibilityFlags ?? [])},
      bindings = [${bindings.join(", ")}],
      durableObjectNamespaces = [${namespaces.join(", ")}],
      durableObjectStorage = (inMemory = void),
      globalOutbound = "egress"
    )),
    (name = "egress", external = (address = "127.0.0.1:${egressPort}", http = ()))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);
`;
}

function portOf(address: ReturnType<ReturnType<typeof createServer>["address"]>): number {
  if (address === null || isString(address)) throw new Error("egress has no TCP port");

  return address.port;
}

export async function startWorker(options: WorkerOptions): Promise<RunningWorker> {
  const code = await bundle(options);
  const dir = await mkdtemp(join(tmpdir(), "sandbox-sdk-workerd-"));

  const egress = createServer((request, response) => {
    forward(options.egress, request, response).catch(() => response.destroy());
  });

  await new Promise<void>((done) => egress.listen(0, "127.0.0.1", done));
  await writeFile(join(dir, "worker.js"), code);
  await writeFile(join(dir, "worker.capnp"), config(options, portOf(egress.address())));

  // workerd picks a free port and reports it on file descriptor 3.
  const child = spawn(workerd, ["serve", "--control-fd=3", join(dir, "worker.capnp")], {
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });

  const exited = new Promise<void>((done) => child.once("close", () => done()));
  let log = "";

  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (data: Buffer) => (log += data.toString()));

  async function stop() {
    child.kill("SIGKILL");
    await exited;
    egress.closeAllConnections();
    await new Promise((done) => egress.close(done));
    await rm(dir, { recursive: true, force: true });
  }

  const listening = new Promise<number>((done, fail) => {
    let control = "";
    child.stdio[3]?.on("data", (data: Buffer) => {
      control += data.toString();
      const match = /"port":(\d+)/.exec(control);

      if (match) done(Number(match[1]));
    });
    child.once("error", fail);
    void exited.then(() => fail(new Error(`workerd did not start:\n${log}`)));
  });

  let port: number;

  try {
    port = await listening;
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    fetch: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init),
    async disconnect(path, when, body = "") {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: worker.test\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );

      try {
        await when();
      } finally {
        // workerd takes a graceful close for a client that can still read the answer. A reset is a client that left.
        socket.resetAndDestroy();
      }
    },
    [Symbol.asyncDispose]: stop,
  };
}
