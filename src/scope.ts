import { ScopeUnavailableError } from "./authority.js";
import { Entry, dependsOn } from "./entry.js";
import { fromWire } from "./model.js";
import { canonical, snapshot } from "./identity.js";
import type {
  Binding,
  ChangeSource,
  CommandRef,
  Observation,
  Read,
  ReadContext,
  ResourceRef,
  SourceEvent,
  Transfer,
} from "./model.js";
import { Operations, type Execution, type RecoveryRef } from "./operations.js";

type Ref = ResourceRef<unknown>;
export interface ScopeOptions {
  readonly authority: string;
  readonly bindings: readonly Binding[];
  readonly sources?: readonly ChangeSource[];
  readonly maxIdleReads?: number;
}

export class Runtime {
  readonly operations: Operations = new Operations(this);
  readonly authority: string;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly bindings = new Map<string, Binding>();
  private readonly entries = new Map<string, Entry>();
  private readonly floors = new Map<string, string>();
  private readonly deliveries = new WeakSet<Transfer>();
  private readonly required = new Map<string, string>();
  private readonly pending = new Set<Entry>();
  private readonly cleanups: (() => void)[] = [];
  private readonly capacity: number;

  constructor(options: ScopeOptions) {
    this.authority = options.authority;
    this.capacity = options.maxIdleReads ?? 256;
    if (
      !this.authority ||
      !Number.isSafeInteger(this.capacity) ||
      this.capacity < 1
    ) {
      throw new TypeError("Invalid scope options");
    }
    for (const binding of options.bindings) {
      const id = binding.definition.id;
      if (this.bindings.has(id)) {
        throw new TypeError("Duplicate binding: " + id);
      }
      this.bindings.set(id, binding);
    }
    try {
      for (const source of options.sources ?? []) {
        const stop = source((event) => {
          this.receive(event);
        }, this.authority);
        if (this.signal.aborted) {
          stop();
        } else {
          this.cleanups.push(stop);
        }
        this.signal.throwIfAborted();
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  binding(id: string): Binding {
    const binding = this.bindings.get(id);
    if (!binding) {
      throw new TypeError("Missing binding: " + id);
    }
    return binding;
  }

  private entry(ref: Ref): Entry {
    this.signal.throwIfAborted();
    let entry = this.entries.get(ref.key);
    if (entry && entry.ref.declaration !== ref.declaration) {
      throw new TypeError("Conflicting resource declarations: " + ref.id);
    }
    if (entry) {
      this.entries.delete(ref.key);
    } else {
      if (
        ref.compute
          ? this.bindings.has(ref.id)
          : this.binding(ref.id).definition !== ref.declaration
      ) {
        throw new TypeError("Conflicting binding: " + ref.id);
      }
      entry = new Entry(ref);
    }
    this.entries.set(ref.key, entry);
    return entry;
  }

  private prune() {
    if (this.entries.size <= this.capacity) {
      return;
    }
    let idle = 0;
    for (const [key, entry] of Array.from(this.entries).toReversed()) {
      if (
        entry.active ||
        entry.pins ||
        entry.parents.size > 0 ||
        entry.listeners.size > 0 ||
        this.pending.has(entry)
      ) {
        continue;
      }
      if (++idle <= this.capacity) {
        continue;
      }
      this.entries.delete(key);
      for (const child of entry.dependencies) {
        child.parents.delete(entry);
      }
    }
  }

  private notify(entry: Entry) {
    if (this.pending.size === 0) {
      queueMicrotask(() => {
        const changed = [...this.pending];
        this.pending.clear();
        for (const item of changed) {
          const listeners = Array.from(item.listeners);
          for (const listener of listeners) {
            listener();
          }
        }
        this.prune();
      });
    }
    this.pending.add(entry);
  }

  private dirty(entry: Entry, visited: Set<Entry>) {
    if (visited.has(entry)) {
      return;
    }
    visited.add(entry);
    entry.generation++;
    entry.failed = false;
    entry.cached = undefined;
    this.notify(entry);
    for (const parent of entry.parents) {
      this.dirty(parent, visited);
    }
  }

  invalidate(refs: readonly Ref[]): void {
    const selected = new Set<Entry>();
    for (const ref of refs) {
      if (ref.family === undefined) {
        const entry = this.entries.get(ref.key);
        if (entry) {
          selected.add(entry);
        }
      } else {
        for (const entry of this.entries.values()) {
          if (entry.ref.family === ref.family) {
            selected.add(entry);
          }
        }
      }
    }
    this.invalidateDependencies(selected);
  }

  refresh(ref: Ref, onlyFailures: boolean = false): void {
    this.invalidateDependencies([this.entry(ref)], onlyFailures);
  }

  private invalidateDependencies(roots: Iterable<Entry>, onlyFailures = false) {
    const dirty = new Set<Entry>();
    const seen = new Set<Entry>();
    const visit = (entry: Entry) => {
      if (seen.has(entry)) {
        return;
      }
      seen.add(entry);
      if (!onlyFailures || entry.failed) {
        this.dirty(entry, dirty);
      }
      for (const child of entry.dependencies) {
        visit(child);
      }
    };
    for (const root of roots) {
      visit(root);
    }
  }

  private require(ref: Ref, revision: string) {
    const binding = this.binding(ref.id);
    if (
      binding.kind !== "authority" ||
      ref.declaration !== binding.definition
    ) {
      throw new TypeError("Expected authoritative resource");
    }
    const floor = this.required.get(ref.key) ?? this.floors.get(ref.key);
    if (floor !== undefined && binding.handler.compare(revision, floor) <= 0) {
      return;
    }
    this.required.set(ref.key, revision);
    this.invalidate([ref]);
  }

  private receive(event: SourceEvent) {
    if (this.signal.aborted) {
      return;
    }
    switch (event.kind) {
      case "observation":
        this.admit(event.observation);
        break;
      case "invalidate":
        this.invalidate(event.refs);
        break;
      case "require":
        this.require(event.ref, event.revision);
        break;
      case "resync": {
        const visited = new Set<Entry>();
        for (const entry of this.entries.values()) {
          this.dirty(entry, visited);
        }
        break;
      }
      case "unavailable":
        this.dispose();
        break;
    }
  }

  private accept(entry: Entry, wire: Observation, external: boolean): unknown {
    const binding = this.binding(wire.id);
    if (binding.kind !== "authority") {
      throw new TypeError("An observation needs a resource authority");
    }
    if (typeof wire.revision !== "string") {
      throw new TypeError("Invalid revision");
    }
    const required = this.required.get(entry.ref.key);
    if (
      required !== undefined &&
      binding.handler.compare(wire.revision, required) < 0
    ) {
      if (external) {
        return entry.accepted?.value;
      }
      throw new Error("Read does not satisfy the required revision");
    }
    const floor = this.floors.get(entry.ref.key);
    const order =
      floor === undefined ? 1 : binding.handler.compare(wire.revision, floor);
    if (!Number.isFinite(order)) {
      throw new TypeError("Invalid revision comparison");
    }
    if (order < 0) {
      if (external || entry.accepted) {
        return entry.accepted?.value;
      }
      throw new Error("Observation is older than the accepted revision");
    }
    const raw = canonical(wire.value);
    if (order === 0 && entry.accepted) {
      if (JSON.stringify(raw) !== JSON.stringify(entry.accepted.wire.value)) {
        throw new Error("Conflicting values at equal revision");
      }
      return entry.accepted.value;
    }
    const value = snapshot(entry.ref.output.parse(raw));
    entry.accepted = {
      value,
      wire: Object.freeze({ ...wire, input: entry.ref.input, value: raw }),
    };
    this.floors.set(entry.ref.key, wire.revision);
    this.required.delete(entry.ref.key);
    if (external) {
      this.dirty(entry, new Set());
      entry.wake?.();
      entry.cached = Object.freeze({
        ref: entry.ref,
        promise: Promise.resolve(value),
      });
    }
    return value;
  }

  admit(wire: Observation): Entry {
    this.signal.throwIfAborted();
    if (wire.authority !== this.authority) {
      throw new Error("Observation authority mismatch");
    }
    const binding = this.binding(wire.id);
    if (binding.kind !== "authority") {
      throw new TypeError("Expected authoritative binding");
    }
    const ref = binding.definition[fromWire](wire.input);
    const entry = this.entry(ref);
    this.accept(entry, wire, true);
    this.prune();
    return entry;
  }

  private async evaluate(
    entry: Entry,
    context: ReadContext,
    generation: number,
  ) {
    const { ref } = entry;
    if (ref.compute) {
      return snapshot(await ref.compute(context));
    }
    const binding = this.binding(ref.id);
    if (binding.kind === "command") {
      throw new TypeError("Expected a read binding");
    }
    if (binding.kind === "computed") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- entry() matched this parsed input to its original resource declaration.
      return snapshot(await binding.load(ref.input as never, context));
    }
    const { value, revision } = await binding.handler.read(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- entry() matched this parsed input to its original resource declaration.
      ref.input as never,
      context,
    );
    this.signal.throwIfAborted();
    if (entry.generation !== generation) {
      return entry.accepted?.value;
    }
    return this.accept(
      entry,
      {
        id: ref.id,
        input: ref.input,
        authority: this.authority,
        revision,
        value,
      },
      false,
    );
  }

  prepare<T>(ref: ResourceRef<T>): Read<T> {
    const entry = this.entry(ref);
    const previous = entry.cached ?? entry.active;
    if (previous) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- entry() checks declaration identity before reusing a read from the heterogeneous cache.
      return previous as Read<T>;
    }
    const evaluateGeneration = async () => {
      for (;;) {
        this.signal.throwIfAborted();
        if (entry.cached) {
          return entry.cached.promise;
        }
        const generation = entry.generation;
        const used = new Set<Entry>();
        const context: ReadContext = {
          signal: this.signal,
          authority: this.authority,
          load: <V>(childRef: ResourceRef<V>) => {
            const child = this.entry(childRef);
            if (dependsOn(child, entry)) {
              throw new Error("Cyclic resource dependency: " + childRef.id);
            }
            used.add(child);
            entry.dependencies.add(child);
            child.parents.add(entry);
            return this.prepare(childRef).promise;
          },
        };
        try {
          const interrupted = new Promise<void>((resolve) => {
            entry.wake = resolve;
          });
          // oxlint-disable-next-line no-await-in-loop -- An invalidated generation must settle before its replacement starts.
          const value = await Promise.race([
            this.evaluate(entry, context, generation),
            interrupted,
          ]);
          this.signal.throwIfAborted();
          if (generation !== entry.generation) {
            continue;
          }
          for (const dep of entry.dependencies) {
            if (!used.has(dep)) {
              dep.parents.delete(entry);
              entry.dependencies.delete(dep);
            }
          }
          entry.cached = read;
          return value;
        } catch (error) {
          if (error instanceof ScopeUnavailableError) {
            this.dispose(error);
          }
          if (generation !== entry.generation && !this.signal.aborted) {
            continue;
          }
          entry.failed = true;
          entry.cached = read;
          throw error;
        }
      }
    };
    const promise = Promise.resolve()
      .then(evaluateGeneration)
      .finally(() => {
        entry.wake = undefined;
        entry.active = undefined;
        this.prune();
      });
    const read: Read<unknown> = Object.freeze({ ref, promise });
    entry.active = read;
    // Suspense may discard a render before any consumer attaches to its promise.
    void promise.catch(() => {});
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The evaluator uses this exact declaration and its typed parser or loader.
    return read as Read<T>;
  }

  subscribe(ref: Ref, listener: () => void): () => void {
    const entry = this.entry(ref);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      this.prune();
    };
  }

  async transfer(ref: Ref): Promise<Transfer> {
    const root = this.entry(ref);
    root.pins++;
    try {
      for (;;) {
        const read = this.prepare(ref);
        // oxlint-disable-next-line no-await-in-loop -- Snapshot the dependency graph only after the current generation settles.
        await read.promise;
        this.signal.throwIfAborted();
        if (root.cached !== read) {
          continue;
        }
        const observations: Observation[] = [];
        const visited = new Set<Entry>();
        const walk = (entry: Entry) => {
          if (visited.has(entry)) {
            return;
          }
          visited.add(entry);
          if (entry.accepted) {
            observations.push(entry.accepted.wire);
          } else if (entry.dependencies.size === 0) {
            throw new Error(
              "Transfer requires versioned leaf bindings: " + entry.ref.id,
            );
          }
          for (const child of entry.dependencies) {
            walk(child);
          }
        };
        walk(root);
        return { root: ref.key, authority: this.authority, observations };
      }
    } finally {
      root.pins--;
      this.prune();
    }
  }

  hydrate(ref: Ref, transfer: Transfer): void {
    if (transfer.authority !== this.authority || transfer.root !== ref.key) {
      throw new Error("Transfer target mismatch");
    }
    if (this.deliveries.has(transfer)) {
      return;
    }
    if (
      transfer.observations.some((wire) => wire.authority !== this.authority)
    ) {
      throw new Error("Observation authority mismatch");
    }
    const pinned: Entry[] = [];
    const release = () => {
      for (const entry of pinned) {
        entry.pins--;
      }
      this.prune();
    };
    try {
      for (const wire of transfer.observations) {
        const entry = this.admit(wire);
        entry.pins++;
        pinned.push(entry);
      }
      const read = this.prepare(ref);
      this.deliveries.add(transfer);
      void read.promise.then(release, release);
    } catch (error) {
      release();
      throw error;
    }
  }

  dispose(reason: ScopeUnavailableError = new ScopeUnavailableError()): void {
    if (this.signal.aborted) {
      return;
    }
    this.controller.abort(reason);
    for (const entry of this.entries.values()) {
      entry.wake?.();
      this.notify(entry);
    }
    this.entries.clear();
    this.floors.clear();
    this.required.clear();
    const errors: unknown[] = [];
    for (const stop of this.cleanups.splice(0)) {
      try {
        stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Source cleanup failed");
    }
  }
}

export const internals: unique symbol = Symbol("async-data.scope");
export interface Scope {
  readonly authority: string;
  readonly [internals]: Runtime;
  execute<T>(ref: CommandRef<T>): Execution<T>;
  recover<T>(ref: RecoveryRef<T>): Execution<T>;
  dispose(): void;
}

export function createScope(options: ScopeOptions): Scope {
  const runtime = new Runtime(options);
  return Object.freeze({
    authority: runtime.authority,
    [internals]: runtime,
    execute: <T>(ref: CommandRef<T>) => runtime.operations.execute(ref),
    recover: <T>(ref: RecoveryRef<T>) => runtime.operations.recover(ref),
    dispose: () => {
      runtime.dispose();
    },
  });
}
