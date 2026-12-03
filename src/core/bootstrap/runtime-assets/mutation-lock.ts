import { withFileLock } from "../../infra/fs.ts";

const RUNTIME_ASSET_MUTATION_KEY = "data/state/runtime-assets-mutation";

export function withRuntimeAssetMutationLock<T>(
  root: string,
  operation: () => T | Promise<T>
): Promise<T> {
  return withFileLock(root, RUNTIME_ASSET_MUTATION_KEY, operation);
}
