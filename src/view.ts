import type { Read, ResourceRef } from "./model.js";
import type { Execution } from "./operations.js";
import type { Runtime } from "./scope.js";
import { extendWindow, type WindowData } from "./pagination.js";

export type ViewActivity =
  | { readonly kind: "idle" }
  | { readonly kind: "preparing" }
  | { readonly kind: "failed"; readonly error: unknown };
export type Publication =
  | { readonly kind: "current" | "scheduled" | "superseded" }
  | { readonly kind: "failed"; readonly error: unknown };
export type ViewUpdate =
  | { readonly type: "refresh" }
  | { readonly type: "reconcile"; readonly after: Execution<unknown> };
const continuation: unique symbol = Symbol("continuation");
export interface Continuation<T> {
  readonly [continuation]: Read<WindowData<T>>;
}

export interface View<T> {
  readonly requested: ResourceRef<T>;
  readonly selected: Read<T>;
  readonly activity: ViewActivity;
  update(intent: ViewUpdate): Promise<Publication>;
}
export interface WindowView<T> extends View<WindowData<T>> {
  readonly next: Continuation<T> | null;
  update(
    intent:
      | ViewUpdate
      | { readonly type: "extend"; readonly continuation: Continuation<T> },
  ): Promise<Publication>;
}

interface State<T> {
  readonly owner: ViewOwner<T>;
  readonly selected: Read<T>;
  readonly activity: ViewActivity;
  readonly next: object | null;
  readonly sequence: number;
}

function isWindow<T>(ref: ResourceRef<T>): ref is ResourceRef<T> & {
  [extendWindow]: () => ResourceRef<T>;
} {
  return extendWindow in ref && typeof ref[extendWindow] === "function";
}

export class ViewOwner<T> {
  private requested: ResourceRef<T> | undefined;
  private target: ResourceRef<T> | undefined;
  private selected: Read<T> | undefined;
  private next: object | null = null;
  private ready = false;
  private unsubscribe: (() => void) | undefined;
  private publish: ((state: State<T>, transition: boolean) => void) | undefined;
  private job:
    | { read: Read<T>; promise: Promise<Publication>; cancel(): void }
    | undefined;
  private generation = 0;
  private lifetime = 0;
  private sequence = 0;
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  mount(publish: (state: State<T>, transition: boolean) => void): () => void {
    this.publish = publish;
    return () => {
      this.lifetime++;
      this.cancelPreparation();
      this.publish = undefined;
      this.unsubscribe?.();
      this.target = undefined;
      this.requested = undefined;
    };
  }

  request(ref: ResourceRef<T>, initial: Read<T>): void {
    if (this.requested?.key === ref.key) {
      return;
    }
    this.lifetime++;
    this.cancelPreparation();
    this.requested = ref;
    this.selected ??= initial;
    this.ready = false;
    this.watch(ref);
    void this.prepare(ref);
  }

  private watch(ref: ResourceRef<T>) {
    this.unsubscribe?.();
    this.target = ref;
    this.unsubscribe = this.runtime.subscribe(ref, () => {
      if (this.runtime.signal.aborted) {
        this.emit({ kind: "failed", error: this.runtime.signal.reason }, false);
        return;
      }
      void this.prepare(ref);
    });
  }

  private emit(activity: ViewActivity, transition: boolean) {
    if (this.selected) {
      this.publish?.(
        {
          owner: this,
          selected: this.selected,
          activity,
          next: this.next,
          sequence: ++this.sequence,
        },
        transition,
      );
    }
  }

  private cancelPreparation() {
    this.generation++;
    this.job?.cancel();
    this.job = undefined;
  }

  private prepare(ref: ResourceRef<T>, base?: Read<T>): Promise<Publication> {
    const read = this.runtime.prepare(ref);
    if (this.job?.read === read) {
      return this.job.promise;
    }
    if (this.ready && read === this.selected && !this.job) {
      return Promise.resolve({ kind: "current" });
    }
    this.cancelPreparation();
    const generation = this.generation;
    this.next = null;
    this.emit({ kind: "preparing" }, false);
    const preparation = read.promise.then(
      (value): Publication | Promise<Publication> => {
        if (generation !== this.generation || this.runtime.signal.aborted) {
          return { kind: "superseded" };
        }
        if (base && this.runtime.prepare(base.ref) !== base) {
          this.job = undefined;
          if (this.target) {
            void this.prepare(this.target);
          }
          return { kind: "superseded" };
        }
        if (this.runtime.prepare(ref) !== read) {
          return this.prepare(ref, base);
        }
        this.ready = true;
        this.selected = read;
        if (base) {
          this.watch(ref);
        }
        this.next =
          isWindow(ref) &&
          typeof value === "object" &&
          value !== null &&
          "hasMore" in value &&
          value.hasMore === true
            ? Object.freeze({ [continuation]: read })
            : null;
        this.emit({ kind: "idle" }, true);
        return { kind: "scheduled" };
      },
      (error: unknown): Publication => {
        if (generation !== this.generation || this.runtime.signal.aborted) {
          return { kind: "superseded" };
        }
        if (base && this.selected === base) {
          this.next = Object.freeze({ [continuation]: base });
        }
        this.emit({ kind: "failed", error }, false);
        return { kind: "failed", error };
      },
    );
    let cancel: () => void;
    const interrupted = new Promise<Publication>((resolve) => {
      cancel = () => {
        resolve({ kind: "superseded" });
      };
    });
    const promise = Promise.race([preparation, interrupted]).finally(() => {
      if (generation === this.generation) {
        this.job = undefined;
      }
    });
    this.job = {
      read,
      promise,
      cancel: () => {
        cancel();
      },
    };
    return promise;
  }

  async update(
    requested: ResourceRef<T>,
    selected: Read<T>,
    intent:
      ViewUpdate | { readonly type: "extend"; readonly continuation: object },
  ): Promise<Publication> {
    const lifetime = this.lifetime;
    const eligible = () =>
      this.publish !== undefined &&
      this.requested?.key === requested.key &&
      !this.runtime.signal.aborted &&
      lifetime === this.lifetime;
    if (!eligible() || !this.target) {
      return { kind: "superseded" };
    }
    if (intent.type === "reconcile") {
      if (
        (selected.ref.family ?? selected.ref.key) !==
        (requested.family ?? requested.key)
      ) {
        return { kind: "superseded" };
      }
      if (!this.runtime.operations.owns(intent.after)) {
        throw new TypeError("Execution belongs to another scope");
      }
      await intent.after.result;
      while (eligible()) {
        // oxlint-disable-next-line no-await-in-loop -- A superseded publication selects the next reconciliation target.
        const outcome = await this.prepare(this.target);
        if (outcome.kind !== "superseded") {
          return outcome;
        }
      }
      return { kind: "superseded" };
    }
    if (intent.type === "extend") {
      if (
        !this.next ||
        intent.continuation !== this.next ||
        selected !== this.selected ||
        this.runtime.prepare(selected.ref) !== selected ||
        !isWindow(selected.ref)
      ) {
        return { kind: "superseded" };
      }
      const ref = selected.ref[extendWindow]();
      this.runtime.refresh(ref, true);
      return this.prepare(ref, selected);
    }
    this.runtime.refresh(this.target);
    return this.prepare(this.target);
  }
}

export type ViewState<T> = State<T>;
