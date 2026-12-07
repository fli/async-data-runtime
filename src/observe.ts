import type { Immutable } from "./identity.js";
import type { ResourceRef } from "./model.js";
import { internals, type Scope } from "./scope.js";

export type ObservationState<T> =
  | { readonly kind: "pending" }
  | { readonly kind: "ready"; readonly value: Immutable<T> }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "unavailable" };

export function observe<T>(
  scope: Scope,
  ref: ResourceRef<T>,
  listener: (state: ObservationState<T>) => void,
): () => void {
  const runtime = scope[internals];
  let generation = 0;
  let stopped = false;
  function follow() {
    const attempt = ++generation;
    if (stopped) {
      return;
    }
    if (runtime.signal.aborted) {
      listener({ kind: "unavailable" });
      return;
    }
    const read = runtime.prepare(ref);
    function deliver(state: ObservationState<T>) {
      if (stopped || runtime.signal.aborted || generation !== attempt) {
        return;
      }
      if (runtime.prepare(ref) === read) {
        listener(state);
      } else {
        follow();
      }
    }
    void read.promise.then(
      (value) => {
        deliver({ kind: "ready", value });
      },
      (error: unknown) => {
        deliver({ kind: "failed", error });
      },
    );
  }
  const unsubscribe = runtime.subscribe(ref, follow);
  try {
    listener({ kind: "pending" });
    follow();
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return () => {
    stopped = true;
    unsubscribe();
  };
}
