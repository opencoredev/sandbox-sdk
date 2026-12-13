import { createTesserProvider, type TesserOptions, type TesserProvider } from "./provider.js";

export type { TesserCapability, TesserNative, TesserOptions, TesserProvider } from "./provider.js";

/** tesser (https://tesser.sh) boxes over tesser's HTTP API with `fetch`: boxes, commands and files. */
export function tesser(options: TesserOptions = {}): TesserProvider {
  return createTesserProvider(options);
}
