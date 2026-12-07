"use client";
import {
  Component,
  Suspense,
  createElement,
  startTransition,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type ComponentType,
} from "react";
import type { ResourceRef, Transfer } from "./model.js";
import { internals, type Scope } from "./scope.js";
import type { WindowRef } from "./pagination.js";
import {
  ViewOwner,
  type View,
  type ViewState,
  type ViewUpdate,
  type WindowView,
} from "./view.js";
export type {
  View,
  ViewUpdate,
  WindowView,
  Continuation,
  Publication,
  ViewActivity,
} from "./view.js";

interface Options {
  readonly observation?: Transfer | undefined;
}

export function useView<T>(
  scope: Scope,
  ref: WindowRef<T>,
  options?: Options,
): WindowView<T>;
export function useView<T>(
  scope: Scope,
  ref: ResourceRef<T>,
  options?: Options,
): View<T>;
export function useView<T>(
  scope: Scope,
  ref: ResourceRef<T>,
  options: Options = {},
): View<T> {
  const runtime = scope[internals];
  const owner = useMemo(() => new ViewOwner<T>(runtime), [runtime]);
  const [stored, setStored] = useState<ViewState<T> | null>(null);
  const state = stored?.owner === owner ? stored : null;
  runtime.signal.throwIfAborted();
  if (options.observation?.root === ref.key) {
    runtime.hydrate(ref, options.observation);
  }
  const initial = runtime.prepare(ref);
  const selected = state?.selected ?? initial;
  useLayoutEffect(
    () =>
      owner.mount((snapshot, transition) => {
        const publish = () => {
          setStored((previous) => {
            if (previous?.owner !== owner) {
              return snapshot;
            }
            if (previous.sequence > snapshot.sequence) {
              return previous;
            }
            if (!transition && previous.selected !== snapshot.selected) {
              return { ...snapshot, selected: previous.selected, next: null };
            }
            return snapshot;
          });
        };
        if (transition) {
          startTransition(publish);
        } else {
          publish();
        }
      }),
    [owner],
  );
  useLayoutEffect(() => {
    owner.request(ref, initial);
  });
  const view = {
    requested: ref,
    selected,
    activity: state?.activity ?? { kind: "idle" as const },
    next: state?.next ?? null,
    update: (intent: ViewUpdate) => owner.update(ref, selected, intent),
  };
  return view;
}

interface BoundaryProps {
  readonly view: View<unknown>;
  readonly pending: ReactNode;
  readonly failed: ComponentType<{
    readonly error: unknown;
    readonly retry: () => Promise<unknown>;
  }>;
  readonly children?: ReactNode;
}
type BoundaryState = {
  readonly read: object | null;
  readonly failure: { readonly error: unknown } | null;
};
export class ViewBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { read: null, failure: null };
  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): BoundaryState | null {
    return props.view.selected === state.read
      ? null
      : { read: props.view.selected, failure: null };
  }
  static getDerivedStateFromError(
    error: unknown,
  ): Pick<BoundaryState, "failure"> {
    return { failure: { error } };
  }
  override render(): ReactNode {
    const { children, pending, failed, view } = this.props;
    if (this.state.failure) {
      return createElement(failed, {
        error: this.state.failure.error,
        retry: () => view.update({ type: "refresh" }),
      });
    }
    return createElement(Suspense, { fallback: pending }, children);
  }
}
