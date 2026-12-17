import { createOffboxProvider, type OffboxOptions, type OffboxProvider } from "./provider.js";

export { resolveConfig } from "./provider.js";

export type { OffboxConfig, OffboxNative, OffboxOptions, OffboxProvider } from "./provider.js";

/** Offbox (https://offbox.sh) machines over Offbox's HTTP API with `fetch`: workspaces, commands,
 * files and share links for previews. */
export function offbox(options: OffboxOptions = {}): OffboxProvider {
  return createOffboxProvider(options);
}
