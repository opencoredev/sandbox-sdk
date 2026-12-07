/**
 * The SSH side of the adapter, on the system OpenSSH client. Boxes offer only post-quantum key
 * exchanges (`mlkem768x25519-sha256`, `sntrup761x25519-sha512` and its older name
 * `sntrup761x25519-sha512@openssh.com`), which no JavaScript SSH library speaks. OpenSSH clients use
 * the sntrup761 exchange by default from 9.0, so 9.0 is the oldest client that connects without
 * extra configuration. Each command is one `ssh` process multiplexed over a per-box ControlMaster
 * connection.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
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
function generate(): KeyPair {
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

/** What an OpenSSH private key file's unencrypted header says. */
type KeyHeader = { kind: "plain"; publicKey: string } | { kind: "encrypted" } | { kind: "invalid" };

/** Reads the public line of an OpenSSH private key file from its header, checking every length. */
export function readKeyHeader(privateKey: string): KeyHeader {
  const match =
    /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/.exec(
      privateKey,
    );

  if (!match?.[1]) return { kind: "invalid" };
  const raw = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
  const magic = "openssh-key-v1\0";

  if (raw.subarray(0, magic.length).toString("latin1") !== magic) return { kind: "invalid" };
  let at = magic.length;

  const uint32 = (): number | undefined => {
    if (at + 4 > raw.length) return undefined;
    const value = raw.readUInt32BE(at);

    at += 4;

    return value;
  };

  const next = (): Buffer | undefined => {
    const length = uint32();

    if (length === undefined || at + length > raw.length) return undefined;
    const value = raw.subarray(at, at + length);

    at += length;

    return value;
  };

  // Cipher, KDF and KDF options, then the key count and the first public key.
  const cipher = next();
  const kdf = next();
  const kdfOptions = next();

  if (cipher === undefined || kdf === undefined || kdfOptions === undefined)
    return { kind: "invalid" };

  if (cipher.toString("latin1") !== "none" || kdf.toString("latin1") !== "none")
    return { kind: "encrypted" };

  if (uint32() !== 1) return { kind: "invalid" };
  const blob = next();

  if (blob === undefined || blob.length < 4) return { kind: "invalid" };
  const typeLength = blob.readUInt32BE(0);

  if (typeLength === 0 || 4 + typeLength > blob.length) return { kind: "invalid" };
  const type = blob.subarray(4, 4 + typeLength).toString("latin1");

  if (!/^[a-z][a-z0-9@.-]*$/.test(type)) return { kind: "invalid" };

  return { kind: "plain", publicKey: `${type} ${blob.toString("base64")}` };
}

/** An OpenSSH private key file's text and its public line. */
interface KeyPair {
  privateKey: string;
  publicKey: string;
}

/** The adapter's key, on disk for `ssh -i`, with its public line. */
export interface KeyFile {
  path: string;
  publicKey: string;
}

/**
 * OpenSSH caps a control socket path at 104 bytes and appends a 17-byte random suffix while it
 * binds, so the socket path itself stays under 86 bytes. `%`, `~` and whitespace mean something in
 * ssh's path options, so a temporary directory holding any of them falls back to `/tmp`.
 */
const socketBudget = 85;

function base(): string {
  const dir = tmpdir();

  // The process directory adds "/sbx-XXXXXX" and a socket "/c" with a counter of up to 10 digits.
  return /[\s%~]/.test(dir) || Buffer.byteLength(dir) + 24 > socketBudget ? "/tmp" : dir;
}

let processDir: string | undefined;

/** One private directory per process for the key files, known_hosts files and control sockets. */
function directory(): string {
  if (processDir === undefined) {
    const dir = mkdtempSync(join(base(), "sbx-"));

    processDir = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }

  return processDir;
}

/** Keys on disk, one per private key text; `undefined` is the process's generated default key. */
const keyFiles = new Map<string | undefined, KeyFile>();

/**
 * The key file for `privateKey`, written once per process. Without one, every provider instance in
 * the process shares one generated ed25519 key, so a factory called per request does not add a new
 * key to the account each time (tesser keeps the newest 32).
 */
export function keyFile(privateKey: string | undefined): KeyFile {
  const existing = keyFiles.get(privateKey);

  if (existing) return existing;
  let pair: KeyPair;

  if (privateKey === undefined) pair = generate();
  else {
    const header = readKeyHeader(privateKey);

    if (header.kind === "encrypted")
      throw fail(
        "privateKey is passphrase-protected; pass an unencrypted OpenSSH private key",
        "invalid_argument",
      );

    if (header.kind === "invalid")
      throw fail("privateKey must be an OpenSSH private key file's text", "invalid_argument");
    pair = { privateKey, publicKey: header.publicKey };
  }

  const path = join(directory(), `id${keyFiles.size}`);

  writeFileSync(path, pair.privateKey, { mode: 0o600 });
  const key: KeyFile = { path, publicKey: pair.publicKey };

  keyFiles.set(privateKey, key);

  return key;
}

export interface Target {
  ip: string;
  port: number;
  /** `type base64` lines the server must present one of. */
  hostKeys: readonly string[];
}

const hostname = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const hostKeyLine = /^[a-z][a-z0-9@.-]* [A-Za-z0-9+/]+={0,3}(?: [\x21-\x7e]+)*$/;

/** Whether the API's SSH address is safe to put in ssh's arguments and a known_hosts file. */
export function isTarget(target: Target): boolean {
  return (
    (isIP(target.ip) !== 0 || hostname.test(target.ip)) &&
    Number.isInteger(target.port) &&
    target.port >= 1 &&
    target.port <= 65_535 &&
    target.hostKeys.length > 0 &&
    target.hostKeys.every((line) => hostKeyLine.test(line.trim()))
  );
}

/** One running remote command. */
export interface Remote {
  /** Resolves with ssh's exit status: the command's, or 255 when ssh itself failed. */
  readonly done: Promise<number | null>;
  /** Stops the local ssh process. The remote command keeps running; the caller kills its group. */
  kill(): void;
}

/**
 * `user` carries commands and file calls; `control` carries the adapter's own short steps, such as
 * killing a timed-out command, so they never wait behind the commands they stop.
 */
export type Lane = "user" | "control";

export interface RunOptions {
  stdin?: Uint8Array;
  onStdout?(data: Uint8Array): void;
  onStderr?(data: Uint8Array): void;
  /** Stops waiting for a session: the command is never started once this fires. */
  signal?: AbortSignal;
  lane?: Lane;
}

/** Sessions at once on one connection, under sshd's default MaxSessions of 10. */
const limits: Record<Lane, number> = { user: 8, control: 2 };

/** How long the master connection outlives its last session, in seconds. */
export const persistSeconds = 120;

/** One multiplexed SSH connection to one box, shared by every command and file call on it. */
export interface Connection {
  run(command: string, options?: RunOptions): Promise<Remote>;
  /** Whether the master connection still answers. A master that does not is closed. */
  alive(): Promise<boolean>;
  /** Milliseconds since the last session ended, or 0 while one runs. */
  idleMs(): number;
  close(): void;
  readonly closed: boolean;
}

const missingClient = (sandboxId: string, cause: unknown) =>
  fail(
    "could not run the OpenSSH client; install OpenSSH 9.0 or newer with `ssh` on PATH",
    "unavailable",
    { sandboxId, cause: cause instanceof Error ? cause.message : undefined },
  );

function start(args: string[], options: RunOptions, sandboxId: string): Remote {
  const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });

  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", (cause) => reject(missingClient(sandboxId, cause)));
    child.once("close", (code) => resolve(code));
  });

  child.stdout.on("data", (data: Buffer) => options.onStdout?.(data));
  child.stderr.on("data", (data: Buffer) => options.onStderr?.(data));
  child.stdin.on("error", () => undefined);
  child.stdin.end(options.stdin);

  return { done, kill: () => child.kill("SIGKILL") };
}

const aborted = (sandboxId: string) =>
  fail("the command was cancelled before it started", "aborted", { sandboxId });

/** What a failed first connection means, from ssh's stderr. */
function dialFailure(stderr: string, sandboxId: string, redact: (text: string) => string) {
  const cause = redact(stderr).slice(0, 500);

  if (
    /no matching key exchange method|KexAlgorithms|kex_exchange_identification.*algorithm/i.test(
      stderr,
    )
  )
    return fail(
      "the local OpenSSH client shares no key exchange with the box, which accepts only mlkem768x25519-sha256 and sntrup761x25519-sha512; install OpenSSH 9.0 or newer",
      "unavailable",
      { sandboxId, retryable: false, cause },
    );

  return fail("could not open an SSH connection to the box; try again", "unavailable", {
    sandboxId,
    retryable: true,
    cause,
  });
}

let dialed = 0;

/** Opens the master connection to a box and proves it with `true`. */
export async function connect(input: {
  key: KeyFile;
  target: Target;
  sandboxId: string;
  /** Scrubs ssh's stderr before it becomes an error's cause. */
  redact: (text: string) => string;
}): Promise<Connection> {
  const { key, target, sandboxId } = input;

  if (!isTarget(target))
    throw fail("the API gave the box an SSH address that is not valid", "provider", { sandboxId });
  const n = ++dialed;
  const known = join(directory(), `k${n}`);
  const socket = join(directory(), `c${n}`);

  if (Buffer.byteLength(socket) > socketBudget)
    throw fail(
      "the SSH control socket path is too long; set TMPDIR to a short path",
      "unavailable",
      {
        sandboxId,
      },
    );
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
      `ControlPath=${socket}`,
      `ControlPersist=${persistSeconds}`,
    ].flatMap((option) => ["-o", option]),
  ];

  const destination = `ubuntu@${target.ip}`;
  const stderr: Buffer[] = [];
  const forgetFiles = () => rmSync(known, { force: true });

  let probe: number | null;

  try {
    probe = await start(
      [...options, destination, "true"],
      { onStderr: (d) => stderr.push(Buffer.from(d)) },
      sandboxId,
    ).done;
  } catch (error) {
    forgetFiles();
    throw error;
  }

  if (probe !== 0) {
    forgetFiles();
    throw dialFailure(Buffer.concat(stderr).toString("utf8"), sandboxId, input.redact);
  }

  let closed = false;

  const lanes: Record<Lane, { active: number; waiting: (() => void)[] }> = {
    user: { active: 0, waiting: [] },
    control: { active: 0, waiting: [] },
  };

  const closedError = () =>
    fail("the SSH connection to the box closed", "unavailable", { sandboxId, retryable: true });

  /** Takes a session on `lane`, waiting for one to free up, unless the connection closes or `signal` fires. */
  async function admit(lane: Lane, signal: AbortSignal | undefined) {
    const queue = lanes[lane];

    for (;;) {
      if (closed) throw closedError();

      if (signal?.aborted) throw aborted(sandboxId);

      if (queue.active < limits[lane]) {
        queue.active++;

        return;
      }

      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };

        const cancel = () => {
          const at = queue.waiting.indexOf(wake);

          if (at >= 0) queue.waiting.splice(at, 1);
          reject(aborted(sandboxId));
        };

        queue.waiting.push(wake);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
  }

  let lastUsed = Date.now();

  const release = (lane: Lane) => {
    lastUsed = Date.now();
    lanes[lane].active--;
    lanes[lane].waiting.shift()?.();
  };

  const control = (operation: string) =>
    start([...options, "-O", operation, destination], {}, sandboxId).done.catch(() => 255);

  const shut = () => {
    if (closed) return;
    closed = true;

    for (const queue of Object.values(lanes)) for (const wake of queue.waiting.splice(0)) wake();
    void control("exit").finally(forgetFiles);
  };

  return {
    get closed() {
      return closed;
    },
    idleMs() {
      return lanes.user.active + lanes.control.active > 0 ? 0 : Date.now() - lastUsed;
    },
    async run(command, runOptions = {}) {
      const lane = runOptions.lane ?? "user";

      await admit(lane, runOptions.signal);

      // Checked again after the wait: a command cancelled while it queued never starts.
      if (closed || runOptions.signal?.aborted) {
        release(lane);
        throw closed ? closedError() : aborted(sandboxId);
      }

      let remote: Remote;

      try {
        remote = start([...options, destination, command], runOptions, sandboxId);
      } catch (error) {
        release(lane);
        throw error;
      }

      void remote.done.then(
        () => release(lane),
        () => release(lane),
      );

      return remote;
    },
    async alive() {
      if (closed) return false;

      if ((await control("check")) === 0) return true;
      shut();

      return false;
    },
    close: shut,
  };
}

/**
 * Runs `command` and collects both streams. Never throws for a non-zero exit. When `signal` fires
 * after the command started, the local ssh process is stopped and the exit code is null.
 */
export async function collect(
  connection: Connection,
  command: string,
  options: { stdin?: Uint8Array; signal?: AbortSignal; lane?: Lane } = {},
): Promise<{ exitCode: number | null; stdout: Uint8Array; stderr: string }> {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];

  const remote = await connection.run(command, {
    ...options,
    onStdout: (d) => out.push(Buffer.from(d)),
    onStderr: (d) => err.push(Buffer.from(d)),
  });

  const stop = () => remote.kill();

  options.signal?.addEventListener("abort", stop, { once: true });
  let exitCode: number | null;

  try {
    exitCode = await remote.done;
  } finally {
    options.signal?.removeEventListener("abort", stop);
  }

  return { exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
}
