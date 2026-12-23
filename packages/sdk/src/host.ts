import { SandboxError } from "./errors.js";

// Upload and download use this machine's files and `tar`. The imports are dynamic because a bundler hoists a
// static one to the top of the app, and Cloudflare Workers refuses to load a Worker that imports a module its
// compatibility date lacks. Where Workers lacks one, Wrangler bundles a stub that carries `__unenv__` instead.

const noFiles = (cause?: unknown) =>
  new SandboxError("Local file transfer failed. This runtime has no local filesystem.", {
    code: "unsupported",
    hint: "Send contents with files.write and get them with files.read.",
    cause,
  });

const noPrograms = (cause?: unknown) =>
  new SandboxError("Directory transfer failed. This runtime cannot start tar.", {
    code: "unsupported",
    hint: "Transfer the files one by one with files.write and files.read.",
    cause,
  });

export async function hostFiles() {
  const [{ promises: local }, { tmpdir }] = await Promise.all([
    import("node:fs"),
    import("node:os"),
  ]).catch((cause: unknown) => {
    throw noFiles(cause);
  });

  if ("__unenv__" in local.lstat) throw noFiles();

  return { local, tmpdir };
}

export async function hostExec(
  file: string,
  args: readonly string[],
  options: { timeout?: number; env: NodeJS.ProcessEnv },
) {
  const [{ execFile }, { promisify }] = await Promise.all([
    import("node:child_process"),
    import("node:util"),
  ]).catch((cause: unknown) => {
    throw noPrograms(cause);
  });

  if ("__unenv__" in execFile) throw noPrograms();

  try {
    return await promisify(execFile)(file, args, options);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_METHOD_NOT_IMPLEMENTED")
      throw noPrograms(error);
    throw error;
  }
}
