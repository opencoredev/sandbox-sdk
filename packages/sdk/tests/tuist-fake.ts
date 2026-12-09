// A local stand-in for Tuist's sandbox API (`/api/accounts/{account}/sandboxes`), for the adapter's tests and
// the no-peer consumer smoke. Each sandbox is a temporary directory that is the guest's `$HOME`; `/workspace`
// in commands maps into it, and commands run as real `bash -c` processes. Only the routes the adapter uses
// are served: create, read, list, delete, pause, resume, exec, commands (start, stdin, logs, read, cancel)
// and uploads, whose presigned URLs point back at this server's `/blobs/`.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, JsonValue } from "../src/shared/json.js";
import { isJsonObject } from "../src/shared/json.js";
import { isString } from "../src/shared/narrow.js";

interface FakeCommand {
  id: string;
  child: ChildProcessWithoutNullStreams;
  output: { stream: "stdout" | "stderr"; data: string; offset: number }[];
  offsets: { stdout: number; stderr: number };
  status: string;
  exitCode: number | null;
  events: EventEmitter;
}

interface FakeSandbox {
  id: string;
  root: string;
  platform: "linux" | "darwin";
  state: string;
  insertedAt: string;
  commands: Map<string, FakeCommand>;
}

export interface TuistFake {
  /** `http://127.0.0.1:<port>`, for `tuist({ baseUrl })`. */
  readonly url: string;
  /** Options that point `tuist()` at this fake. */
  readonly options: { token: string; account: string; baseUrl: string };
  readonly sandboxes: ReadonlyMap<string, FakeSandbox>;
  /** Makes the next presigned downloads answer 500, as a guest download that fails partway would. */
  failDownloads: boolean;
  close(): Promise<void>;
}

const prefix = "/api/accounts/fake/sandboxes";

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];

  for await (const chunk of request) chunks.push(Buffer.from(chunk));

  return Buffer.concat(chunks);
}

function spawnIn(sandbox: FakeSandbox, command: string, env: Record<string, string>, cwd?: string) {
  const mapped = (text: string) => text.replace(/\/workspace/g, join(sandbox.root, "workspace"));

  return spawn("bash", ["-c", mapped(command)], {
    cwd: cwd === undefined ? join(sandbox.root, "workspace") : mapped(cwd),
    env: { ...process.env, ...env, HOME: sandbox.root },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
}

export async function tuistFake(): Promise<TuistFake> {
  const sandboxes = new Map<string, FakeSandbox>();
  const blobs = new Map<string, Buffer>();
  let url = "";

  const json = (response: ServerResponse, status: number, value?: JsonValue) =>
    response
      .writeHead(status, value === undefined ? {} : { "content-type": "application/json" })
      .end(value === undefined ? undefined : JSON.stringify(value));

  const failure = (response: ServerResponse, status: number, code: string) =>
    json(response, status, { code, message: code });

  const info = (sandbox: FakeSandbox) => ({
    id: sandbox.id,
    state: sandbox.state,
    platform: sandbox.platform,
    inserted_at: sandbox.insertedAt,
    amp_orb_id: null,
    agent_environment_id: null,
    anthropic_session_id: null,
  });

  const commandInfo = (command: FakeCommand) => ({
    id: command.id,
    status: command.status,
    exit_code: command.exitCode,
  });

  const fake: TuistFake = {
    get url() {
      return url;
    },
    get options() {
      return { token: "tuist_fake-token", account: "fake", baseUrl: url };
    },
    sandboxes,
    failDownloads: false,
    async close() {
      for (const sandbox of sandboxes.values())
        for (const command of sandbox.commands.values()) stop(command);
      await new Promise((resolve) => server.close(resolve));
      await Promise.all(
        [...sandboxes.values()].map((s) => rm(s.root, { recursive: true, force: true })),
      );
    },
  };

  function stop(command: FakeCommand) {
    if (command.status !== "running" || command.child.pid === undefined) return;

    try {
      process.kill(-command.child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  function start(sandbox: FakeSandbox, request: JsonObject): FakeCommand {
    const env = isJsonObject(request.env)
      ? Object.fromEntries(
          Object.entries(request.env).flatMap(([k, v]) => (isString(v) ? [[k, v]] : [])),
        )
      : {};

    const child = spawnIn(
      sandbox,
      String(request.command),
      env,
      isString(request.cwd) ? request.cwd : undefined,
    );

    const command: FakeCommand = {
      id: String(request.id),
      child,
      output: [],
      offsets: { stdout: 0, stderr: 0 },
      status: "running",
      exitCode: null,
      events: new EventEmitter(),
    };

    const record = (stream: "stdout" | "stderr") => (data: Buffer) => {
      command.offsets[stream] += data.length;
      command.output.push({ stream, data: data.toString(), offset: command.offsets[stream] });
      command.events.emit("change");
    };

    child.stdout.on("data", record("stdout"));
    child.stderr.on("data", record("stderr"));

    if (request.stdin !== true) child.stdin.end();

    child.on("close", (code) => {
      if (command.status === "running") {
        command.status = code === null ? "cancelled" : "exited";
        command.exitCode = code;
      }

      command.events.emit("change");
    });

    return command;
  }

  async function logs(response: ServerResponse, command: FakeCommand, from: URLSearchParams) {
    const sent = {
      stdout: Number(from.get("stdout_offset") ?? 0),
      stderr: Number(from.get("stderr_offset") ?? 0),
    };

    response.writeHead(200, { "content-type": "application/x-ndjson" });

    for (;;) {
      for (const chunk of command.output)
        if (chunk.offset > sent[chunk.stream]) {
          response.write(`${JSON.stringify({ type: chunk.stream, ...chunk })}\n`);
          sent[chunk.stream] = chunk.offset;
        }

      if (command.status !== "running") {
        response.end(
          `${JSON.stringify({ type: "exit", status: command.status, exit_code: command.exitCode })}\n`,
        );

        return;
      }

      await new Promise((resolve) => command.events.once("change", resolve));
    }
  }

  const server = createServer(async (request, response) => {
    const where = new URL(request.url ?? "/", "http://fake");
    const payload = await body(request);
    const method = request.method ?? "GET";

    if (where.pathname.startsWith("/blobs/")) {
      const key = where.pathname.slice("/blobs/".length);

      if (method === "PUT") {
        blobs.set(key, payload);

        return json(response, 200);
      }

      const blob = blobs.get(key);

      if (fake.failDownloads || !blob) return failure(response, 500, "storage_error");

      return response.writeHead(200).end(blob);
    }

    if (request.headers.authorization !== `Bearer ${fake.options.token}`)
      return failure(response, 401, "unauthorized");

    if (!where.pathname.startsWith(prefix)) return failure(response, 404, "not_found");

    const [, id, route, commandId, commandRoute] = where.pathname.slice(prefix.length).split("/");
    const parsed: JsonValue = payload.length ? JSON.parse(payload.toString()) : {};
    const input: JsonObject = isJsonObject(parsed) ? parsed : {};

    if (id === undefined || id === "") {
      if (method === "GET")
        return json(response, 200, {
          sandboxes: [...sandboxes.values()].map(info),
          pagination_metadata: { has_next_page: false },
        });

      const sandbox: FakeSandbox = {
        id: crypto.randomUUID(),
        root: await mkdtemp(join(tmpdir(), "sdk-tuist-")),
        platform: input.platform === "darwin" ? "darwin" : "linux",
        state: "running",
        insertedAt: new Date().toISOString(),
        commands: new Map(),
      };

      await mkdir(join(sandbox.root, "workspace"));
      sandboxes.set(sandbox.id, sandbox);

      return json(response, 201, info(sandbox));
    }

    const sandbox = sandboxes.get(id);

    if (!sandbox) return failure(response, 404, "not_found");

    if (route === undefined && method === "GET") return json(response, 200, info(sandbox));

    if (route === undefined && method === "DELETE") {
      for (const command of sandbox.commands.values()) stop(command);
      sandboxes.delete(id);
      await rm(sandbox.root, { recursive: true, force: true });

      return json(response, 204);
    }

    if ((route === "pause" || route === "resume") && method === "POST") {
      sandbox.state = route === "pause" ? "paused" : "running";

      return json(response, 200, info(sandbox));
    }

    // A command resumes a paused sandbox.
    sandbox.state = "running";

    if (route === "exec" && method === "POST") {
      const child = spawnIn(sandbox, String(input.command), {});
      const out: Buffer[] = [];
      const err: Buffer[] = [];

      child.stdout.on("data", (data: Buffer) => out.push(data));
      child.stderr.on("data", (data: Buffer) => err.push(data));
      child.stdin.end();

      const code = await new Promise<number | null>((resolve) => child.on("close", resolve));

      return json(response, 200, {
        exit_code: code,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      });
    }

    if (route === "uploads" && method === "POST") {
      const key = crypto.randomUUID();

      return json(response, 200, {
        upload_url: `${url}/blobs/${key}`,
        download_url: `${url}/blobs/${key}`,
      });
    }

    if (route !== "commands") return failure(response, 404, "not_found");

    if (commandId === undefined) {
      const existing = sandbox.commands.get(String(input.id));
      const command = existing ?? start(sandbox, input);

      sandbox.commands.set(command.id, command);

      return json(response, 202, commandInfo(command));
    }

    const command = sandbox.commands.get(commandId);

    if (!command) return failure(response, 404, "not_found");

    if (commandRoute === undefined) return json(response, 200, commandInfo(command));

    if (commandRoute === "logs") return logs(response, command, where.searchParams);

    if (commandRoute === "stdin") {
      if (isString(input.data)) command.child.stdin.write(Buffer.from(input.data, "base64"));

      if (input.close === true) command.child.stdin.end();

      return json(response, 200, commandInfo(command));
    }

    if (commandRoute === "cancel") {
      if (command.status === "running") {
        // `stop` kills only a running command, so it goes first.
        stop(command);
        command.status = "cancelled";
      }

      return json(response, 200, commandInfo(command));
    }

    return failure(response, 404, "not_found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: a server listening on a TCP host and port reports an AddressInfo, never a pipe name or null.
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return fake;
}
