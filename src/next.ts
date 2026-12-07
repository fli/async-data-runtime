import { internals, type Scope } from "./scope.js";
import type { ResourceRef, Transfer } from "./model.js";

export function readForClient<T>(
  scope: Scope,
  ref: ResourceRef<T>,
): Promise<Transfer> {
  return scope[internals].transfer(ref);
}
