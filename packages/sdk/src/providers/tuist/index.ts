import { createTuistProvider, type TuistOptions, type TuistProvider } from "./provider.js";

export type {
  TuistCapability,
  TuistNative,
  TuistOptions,
  TuistPlane,
  TuistPlatform,
  TuistProvider,
} from "./provider.js";

/** Tuist sandboxes: Linux by default, or macOS with Xcode through `tuist({ platform: "darwin" })`. */
export function tuist(options: TuistOptions = {}): TuistProvider {
  return createTuistProvider(options);
}
