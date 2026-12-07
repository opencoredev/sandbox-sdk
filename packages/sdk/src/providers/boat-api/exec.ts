import type { ExecInput, ExecResult } from "../../provider.js";
import { defaults } from "../../run.js";
import { createDeadline, type Deadline } from "../../http.js";
import { errors } from "./errors.js";
import { followCommand, type FollowTiming } from "./follow.js";
import { command as send, stopCommand, writeFile, type BoatHttp } from "./transport.js";

export const workspace = `flock -x /tmp/.sandbox-sdk-workspace-ready.lock sh -c 'if [ ! -f /tmp/.sandbox-sdk/prepared-workspace ]; then sudo mkdir -p /workspace && sudo chown "$(id -u):$(id -g)" /workspace && command -v node git tar setsid nohup mkfifo sed base64 >/dev/null && mkdir -p /tmp/.sandbox-sdk && touch /tmp/.sandbox-sdk/prepared-workspace || exit 1; fi' || exit 1`;
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Boat's file API accepts at most 5 MiB per write, after decoding, and only
 * under /home/user or /tmp. Keep a margin below that limit. */
export const fileChunkBytes = 4 * 1024 * 1024;

/** Upload bytes into a new private directory as `part-N` files. The directory
 * is 0700 and every part exists as an empty 0600 file before its bytes arrive.
 * Bytes travel only through the file API, never through command text. The
 * caller owns `dir` and removes it, including after a failure. */
export async function stage(
  http: BoatHttp,
  id: string,
  dir: string,
  data: Uint8Array,
  failure: ReturnType<typeof errors>["failure"],
  deadline?: Deadline,
): Promise<string[]> {
  const parts = Array.from(
    { length: Math.max(1, Math.ceil(data.length / fileChunkBytes)) },
    (_, index) => `${dir}/part-${index}`,
  );

  const prepared = await send(
    http,
    id,
    {
      command: `mkdir -p /tmp/.sandbox-sdk && mkdir -m 700 -- ${quote(dir)} && (umask 077 && touch -- ${parts.map(quote).join(" ")})`,
      timeoutSeconds: 60,
    },
    false,
    deadline,
  );

  if (prepared.kind !== "finished" || prepared.exitCode !== 0)
    throw failure("Boat could not prepare private staging", "provider", id);

  for (const [index, path] of parts.entries())
    await writeFile(
      http,
      id,
      {
        path,
        content: Buffer.from(
          data.subarray(index * fileChunkBytes, (index + 1) * fileChunkBytes),
        ).toString("base64"),
        encoding: "base64",
      },
      deadline,
    );

  return parts;
}

/** Detached commands have no 600-second limit. Boat's stopCommand kills the
 * command and all descendants. Aborting a stream alone does not stop remote work.
 */
export async function execute(
  http: BoatHttp,
  id: string,
  input: ExecInput,
  sandboxEnv: Record<string, string> = {},
  environmentFiles = new Map<string, Promise<string>>(),
  diagnostics = errors(),
  follow: { http?: BoatHttp; timing?: FollowTiming } = {},
): Promise<ExecResult> {
  const { boatError, failure } = diagnostics;

  if (input.signal?.aborted) return { exitCode: null, timedOut: true };
  const deadline = createDeadline(input.timeoutMs, input.signal);
  const stream = new AbortController();
  let cancelled = false;
  let cancel = () => {};

  const cancellation = new Promise<"cancelled">((resolve) => {
    cancel = () => {
      cancelled = true;
      resolve("cancelled");
    };
  });

  deadline.signal.addEventListener("abort", cancel, { once: true });

  if (deadline.signal.aborted) cancel();
  let processId: number | undefined;
  let finished = false;
  let launchAttempted = false;
  let stdinDir: string | undefined;
  // True once the command's shell removed stdin staging itself.
  let stdinRemoved = false;
  let envDir: string | undefined;
  const setupError = `/tmp/.sandbox-sdk-setup-${crypto.randomUUID()}`;

  async function stop() {
    if (processId === undefined) return;

    try {
      if ((await stopCommand(http, id, processId)) !== false)
        throw failure("Boat did not confirm process-tree cancellation", "outcome_unknown", id);
    } catch {
      throw failure(
        "Remote cancellation could not be confirmed; destroy the sandbox before retrying",
        "outcome_unknown",
        id,
      );
    }
  }

  try {
    // Boat has no per-command env field. Transfer values through its files API,
    // inside a private directory, never through recorded command text or argv.
    let overrides = Object.entries(input.env).filter(
      ([key, value]) =>
        !Object.entries(defaults).some(([name, setting]) => key === name && value === setting) &&
        sandboxEnv[key] !== value,
    );

    const fixed = Object.entries(defaults).filter(([key, value]) => input.env[key] === value);
    let environment = fixed.map(([key, value]) => `export ${quote(`${key}=${value}`)}`).join("; ");

    if (environment) environment += "; ";
    // Only the core's fixed, non-secret index path may bypass private env-file
    // transport. Arbitrary user values may be secrets, regardless of their size.
    const indexPath = "/tmp/.sandbox-sdk/changes.git/sdk.index";

    const inline = overrides.filter(
      ([key, value]) => key === "GIT_INDEX_FILE" && value === indexPath,
    );

    overrides = overrides.filter(([key, value]) => key !== "GIT_INDEX_FILE" || value !== indexPath);

    for (const [key, value] of inline) environment += `export ${quote(`${key}=${value}`)}; `;

    if (overrides.length) {
      const key = JSON.stringify(overrides);
      const cached = input.envMode === "sandbox" ? environmentFiles.get(key) : undefined;

      if (cached) {
        const path = await Promise.race([cached, cancellation]);

        if (path === "cancelled") return { exitCode: null, timedOut: true };
        environment += `. ${quote(path)} || exit 1; `;
      } else if (input.envMode === "sandbox") {
        // Shared per-sandbox env preparation stays independent of any single caller's deadline
        // so cancelling one run never aborts another run waiting on the same cached env file.
        const directory = `/tmp/.sandbox-sdk/env-${crypto.randomUUID()}`;
        const envPath = `${directory}/env`;

        const prepareShared = async () => {
          const script =
            "const f=require('fs');f.mkdirSync('/tmp/.sandbox-sdk',{recursive:true});f.mkdirSync(process.argv[1],{mode:0o700});f.writeFileSync(process.argv[1]+'/env','',{flag:'wx',mode:0o600})";

          try {
            const result = await send(http, id, {
              command: `node -e ${quote(script)} ${quote(directory)}`,
              timeoutSeconds: 60,
            });

            if (result.kind !== "finished" || result.exitCode !== 0)
              throw failure("Boat could not prepare command environment", "provider", id);
            await writeFile(http, id, {
              path: envPath,
              content:
                overrides.map(([key, value]) => `export ${quote(`${key}=${value}`)}`).join("\n") +
                "\n",
              encoding: "utf8",
            });

            return envPath;
          } catch (error) {
            environmentFiles.delete(key);
            await send(
              http,
              id,
              { command: `rm -rf -- ${quote(directory)}`, timeoutSeconds: 10 },
              true,
            ).catch(() => {});
            throw error;
          }
        };

        const prepared = prepareShared();
        void prepared.catch(() => {});
        environmentFiles.set(key, prepared);

        const path = await Promise.race([prepared, cancellation]);

        if (path === "cancelled") return { exitCode: null, timedOut: true };
        environment += `. ${quote(path)} || exit 1; `;
      } else {
        envDir = `/tmp/.sandbox-sdk/env-${crypto.randomUUID()}`;
        const envPath = `${envDir}/env`;
        const directory = envDir;

        const script =
          "const f=require('fs');f.mkdirSync('/tmp/.sandbox-sdk',{recursive:true});f.mkdirSync(process.argv[1],{mode:0o700});f.writeFileSync(process.argv[1]+'/env','',{flag:'wx',mode:0o600})";

        const result = await send(
          http,
          id,
          {
            command: `node -e ${quote(script)} ${quote(directory)}`,
            timeoutSeconds: 60,
          },
          false,
          deadline,
        );

        if (result.kind !== "finished" || result.exitCode !== 0)
          throw failure("Boat could not prepare command environment", "provider", id);
        await writeFile(
          http,
          id,
          {
            path: envPath,
            content:
              overrides.map(([key, value]) => `export ${quote(`${key}=${value}`)}`).join("\n") +
              "\n",
            encoding: "utf8",
          },
          deadline,
        );

        environment += `chmod 600 ${quote(envPath)} && . ${quote(envPath)} && /bin/rm -f -- ${quote(envPath)} && /bin/rmdir -- ${quote(directory)} || exit 1; `;
      }
    }

    // stdin is a private file uploaded through the files API, never command
    // text. The shell opens it, removes the staging directory, then runs the
    // command, so the bytes leave the disk while the command reads them.
    const bytes = Buffer.from(input.stdin ?? "");
    let stdin = "/dev/null";
    let unlink = "";
    let concat = "";

    if (bytes.length) {
      stdinDir = `/tmp/.sandbox-sdk/stdin-${crypto.randomUUID()}`;
      const parts = await stage(http, id, stdinDir, bytes, failure, deadline);
      stdin = parts.length === 1 ? `${stdinDir}/part-0` : `${stdinDir}/stdin`;

      if (parts.length > 1)
        concat = `(umask 077 && cat -- ${parts.map(quote).join(" ")} > ${quote(stdin)}) || { echo setup-failed > ${quote(setupError)}; exit 125; }; `;
      unlink = `/bin/rm -rf -- ${quote(stdinDir)}; `;
    }

    if (cancelled || deadline.signal.aborted) return { exitCode: null, timedOut: true };
    const command = `(${workspace}) || { echo setup-failed > ${quote(setupError)}; exit 125; }; ${concat}{ ${unlink}(${environment}cd ${quote(input.cwd)} && exec sh -c ${quote(input.command)}); } < ${quote(stdin)}`;
    launchAttempted = true;
    const started = await send(http, id, { command, detached: true });

    if (
      started.kind !== "started" ||
      !Number.isSafeInteger(started.processId) ||
      started.processId < 1
    )
      throw failure("Boat did not confirm a detached process ID", "outcome_unknown", id);
    processId = started.processId;

    if (input.signal?.aborted) cancel();

    const completion = (async (): Promise<ExecResult> => {
      for await (const frame of followCommand(follow.http ?? http, id, started.processId, {
        signal: stream.signal,
        timing: follow.timing,
      })) {
        if (frame.type === "stdout" || frame.type === "stderr") {
          input.onChunk({ stream: frame.type, text: frame.data });
        } else if (frame.type === "exit") {
          finished = true;
          // Exit 125 may be a setup failure before the shell removed staging.
          stdinRemoved = frame.exitCode !== 125;

          return { exitCode: frame.exitCode, timedOut: frame.timedOut };
        } else if (frame.type === "error")
          throw failure("Boat command stream failed", "provider", id);
      }

      throw failure("Boat stream ended without an exit result", "outcome_unknown", id);
    })();

    void completion.catch(() => {});
    const result = await Promise.race([completion, cancellation]);

    if (result === "cancelled" || cancelled) {
      await stop();
      stream.abort();
      await completion.catch(() => {});

      return { exitCode: null, timedOut: true };
    }

    if (!result.timedOut && result.exitCode === 125) {
      const status = await send(http, id, {
        command: `if [ -f ${quote(setupError)} ]; then cat ${quote(setupError)}; rm -f -- ${quote(setupError)}; fi`,
        timeoutSeconds: 10,
      });

      if (status.kind !== "finished" || status.exitCode !== 0)
        throw failure("Boat could not confirm command initialization", "outcome_unknown", id);

      if (status.stdout.trim() === "setup-failed")
        throw failure(
          "Boat workspace initialization failed; the requested command did not run",
          "provider",
          id,
        );
    }

    return result;
  } catch (error) {
    if (processId !== undefined && !finished) await stop();

    if (
      !launchAttempted &&
      (cancelled || deadline.signal.aborted) &&
      ["aborted", "timeout"].includes(boatError(error, id).code)
    )
      return { exitCode: null, timedOut: true };

    if (
      launchAttempted &&
      processId === undefined &&
      !["auth", "quota", "invalid_argument", "not_found"].includes(boatError(error, id).code)
    )
      throw failure(
        "Command launch outcome is unknown; inspect or destroy the sandbox before retrying",
        "outcome_unknown",
        id,
      );
    throw error;
  } finally {
    stream.abort();
    deadline.signal.removeEventListener("abort", cancel);

    // Cleanup runs even after an abort, each with its own short deadline.
    if (envDir)
      await send(
        http,
        id,
        { command: `rm -rf -- ${quote(envDir)}`, timeoutSeconds: 10 },
        true,
      ).catch(() => {});

    if (stdinDir && !stdinRemoved)
      await send(
        http,
        id,
        { command: `rm -rf -- ${quote(stdinDir)}`, timeoutSeconds: 10 },
        true,
      ).catch(() => {});
  }
}
