/**
 * The SSH side of the adapter, on the system OpenSSH client. Boxes offer only post-quantum key
 * exchanges (`mlkem768x25519-sha256`, `sntrup761x25519-sha512`), which no JavaScript SSH library
 * speaks, so each command is one `ssh` process multiplexed over a per-box ControlMaster connection.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "./errors.js";

/** SSH wire strings: each a uint32 length, then the bytes. */
function wire(...parts: (string | Uint8Array)[]): Buffer {
  return Buffer.concat(
    parts.map((part) => {
      const bytes = Buffer.from(part);
      const length = Buffer.alloc(4);

      length.writeUInt32BE(bytes.length);

      return Buffer.concat([length, bytes]);
    }),
  );
}

/** A new ed25519 key: the OpenSSH private key file and its public line. */
function generate() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d ?? "", "base64url");
  const pub = Buffer.from(jwk.x ?? "", "base64url");
  const blob = wire("ssh-ed25519", pub);
  const check = randomBytes(4);

  let secret = Buffer.concat([
    check,
    check,
    wire("ssh-ed25519", pub, Buffer.concat([seed, pub]), "sandbox-sdk"),
  ]);

  for (let pad = 1; secret.length % 8 !== 0; pad++)
    secret = Buffer.concat([secret, Buffer.of(pad)]);
  const count = Buffer.alloc(4);

  count.writeUInt32BE(1);

  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    wire("none", "none", ""),
    count,
    wire(blob),
    wire(secret),
  ]).toString("base64");

  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.replace(/.{70}/g, "$&\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
  };
}

/** The public line of an OpenSSH private key file, read from its unencrypted header. */
function publicOf(privateKey: string): string | undefined {
  const match =
    /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/.exec(
      privateKey,
    );

  if (!match?.[1]) return undefined;
  const raw = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
  const magic = "openssh-key-v1\0";

  if (raw.subarray(0, magic.length).toString("latin1") !== magic) return undefined;
  let at = magic.length;

  const next = () => {
    const length = raw.readUInt32BE(at);
    const value = raw.subarray(at + 4, at + 4 + length);

    at += 4 + length;

    return value;
  };

  try {
    // Cipher, KDF and KDF options, then the key count and the first public key.
    next();
    next();
    next();

    if (raw.readUInt32BE(at) !== 1) return undefined;
    at += 4;
    const blob = next();
    const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString("latin1");

    return `${type} ${blob.toString("base64")}`;
  } catch {
    return undefined;
  }
}

/** The adapter's key, on disk for `ssh -i`, with its public line. */
export interface KeyFile {
  path: string;
  publicKey: string;
  /** A private directory for this provider instance: the key, known_hosts files and control sockets. */
  dir: string;
}

/** Every provider instance's directory, removed by one exit hook. */
const dirs = new Set<string>();

function removeDirs() {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

export function keyFile(privateKey: string | undefined): KeyFile {
  const pair =
    privateKey === undefined ? generate() : { privateKey, publicKey: publicOf(privateKey) };

  if (pair.publicKey === undefined)
    throw fail("privateKey must be an OpenSSH private key file's text", "invalid_argument");
  // Short: a control socket path must fit in 104 bytes.
  const dir = mkdtempSync(join(tmpdir(), "sbx-"));
  const path = join(dir, "id");

  writeFileSync(path, pair.privateKey, { mode: 0o600 });

  if (dirs.size === 0) process.once("exit", removeDirs);
  dirs.add(dir);

  return { path, publicKey: pair.publicKey, dir };
}

export interface Target {
  ip: string;
  port: number;
  /** `type base64` lines the server must present one of. */
  hostKeys: readonly string[];
}

/** One running remote command. */
export interface Remote {
  /** Resolves with ssh's exit status: the command's, or 255 when ssh itself failed. */
  readonly done: Promise<number | null>;
  /** Stops the local ssh process. The remote command keeps running; the caller kills its group. */
  kill(): void;
}

export interface RunOptions {
  stdin?: Uint8Array;
  onStdout?(data: Uint8Array): void;
  onStderr?(data: Uint8Array): void;
}

/** Commands at once on one connection, under sshd's default MaxSessions of 10. */
const maxSessions = 8;

/** One multiplexed SSH connection to one box, shared by every command and file call on it. */
export interface Connection {
  run(command: string, options?: RunOptions): Promise<Remote>;
  /** Whether the master connection still answers. */
  alive(): Promise<boolean>;
  close(): void;
  readonly closed: boolean;
}

function start(args: string[], options: RunOptions, sandboxId: string): Remote {
  const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });

  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", (cause) =>
      reject(
        fail(
          "could not run the OpenSSH client; install OpenSSH 9.0 or newer (`ssh` on PATH)",
          "unavailable",
          { sandboxId, cause: cause.message },
        ),
      ),
    );
    child.once("close", (code) => resolve(code));
  });

  child.stdout.on("data", (data: Buffer) => options.onStdout?.(data));
  child.stderr.on("data", (data: Buffer) => options.onStderr?.(data));
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.stdin);

  return { done, kill: () => child.kill("SIGKILL") };
}

let dialed = 0;

/** Opens the master connection to a box and proves it with `true`. */
export async function connect(
  key: KeyFile,
  target: Target,
  sandboxId: string,
): Promise<Connection> {
  const n = ++dialed;
  const known = join(key.dir, `k${n}`);
  const host = target.port === 22 ? target.ip : `[${target.ip}]:${target.port}`;

  writeFileSync(known, target.hostKeys.map((line) => `${host} ${line.trim()}\n`).join(""), {
    mode: 0o600,
  });

  const options = [
    "-F",
    "/dev/null",
    "-i",
    key.path,
    "-p",
    String(target.port),
    ...[
      "IdentitiesOnly=yes",
      `UserKnownHostsFile=${known}`,
      "GlobalKnownHostsFile=/dev/null",
      "StrictHostKeyChecking=yes",
      "BatchMode=yes",
      "ConnectTimeout=20",
      "ServerAliveInterval=10",
      "ServerAliveCountMax=3",
      "LogLevel=ERROR",
      "ControlMaster=auto",
      `ControlPath=${join(key.dir, `c${n}`)}`,
      "ControlPersist=120",
    ].flatMap((option) => ["-o", option]),
  ];

  const destination = `ubuntu@${target.ip}`;
  const stderr: Buffer[] = [];

  const probe = start(
    [...options, destination, "true"],
    { onStderr: (d) => stderr.push(Buffer.from(d)) },
    sandboxId,
  );

  if ((await probe.done) !== 0)
    throw fail("could not open an SSH connection to the box; try again", "unavailable", {
      sandboxId,
      retryable: true,
      cause: Buffer.concat(stderr).toString("utf8").slice(0, 500),
    });
  let closed = false;
  let active = 0;
  const waiting: (() => void)[] = [];

  const release = () => {
    active--;
    waiting.shift()?.();
  };

  const control = (operation: string) =>
    start([...options, "-O", operation, destination], {}, sandboxId).done.catch(() => 255);

  return {
    get closed() {
      return closed;
    },
    async run(command, runOptions = {}) {
      while (active >= maxSessions && !closed) await new Promise<void>((r) => waiting.push(r));

      if (closed)
        throw fail("the SSH connection to the box closed", "unavailable", {
          sandboxId,
          retryable: true,
        });
      active++;
      const remote = start([...options, destination, command], runOptions, sandboxId);

      void remote.done.then(release, release);

      return remote;
    },
    async alive() {
      if (closed) return false;

      if ((await control("check")) === 0) return true;
      closed = true;

      return false;
    },
    close() {
      if (closed) return;
      closed = true;

      for (const wake of waiting.splice(0)) wake();
      void control("exit");
    },
  };
}

/** Runs `command` and collects both streams. Never throws for a non-zero exit. */
export async function collect(
  connection: Connection,
  command: string,
  stdin?: Uint8Array,
): Promise<{ exitCode: number | null; stdout: Uint8Array; stderr: string }> {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];

  const remote = await connection.run(command, {
    stdin,
    onStdout: (d) => out.push(Buffer.from(d)),
    onStderr: (d) => err.push(Buffer.from(d)),
  });

  const exitCode = await remote.done;

  return { exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
}
