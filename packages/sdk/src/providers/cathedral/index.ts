import {
  createCathedralProvider,
  resolveConfig,
  type CathedralOptions,
  type CathedralProvider,
} from "./provider.js";

export { resolveConfig };

export type {
  CathedralCapability,
  CathedralConfig,
  CathedralNative,
  CathedralOptions,
  CathedralPlane,
  CathedralProvider,
} from "./provider.js";

/** Cathedral (https://cathedral.computer) confidential AMD SEV-SNP sandboxes through its REST API: no other package to install. */
export function cathedral(options: CathedralOptions = {}): CathedralProvider {
  return createCathedralProvider(options);
}
