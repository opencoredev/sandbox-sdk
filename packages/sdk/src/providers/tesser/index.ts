import { createTesserProvider, type TesserOptions, type TesserProvider } from "./provider.js";

export type { TesserCapability, TesserNative, TesserOptions, TesserProvider } from "./provider.js";

/** tesser (https://tesser.sh) boxes: the API over `fetch`, commands and files over SSH with the system OpenSSH client. */
export function tesser(options: TesserOptions = {}): TesserProvider {
  return createTesserProvider(options);
}
