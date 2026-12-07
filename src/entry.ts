import type { Observation, Read, ResourceRef } from "./model.js";

type Accepted = { wire: Observation; value: unknown };

export class Entry {
  generation = 0;
  failed = false;
  pins = 0;
  wake: (() => void) | undefined;
  cached: Read<unknown> | undefined;
  active: Read<unknown> | undefined;
  accepted: Accepted | undefined;
  readonly parents: Set<Entry> = new Set();
  readonly dependencies: Set<Entry> = new Set();
  readonly listeners: Set<() => void> = new Set();
  readonly ref: ResourceRef<unknown>;
  constructor(ref: ResourceRef<unknown>) {
    this.ref = ref;
  }
}

export function dependsOn(
  entry: Entry,
  target: Entry,
  visited: Set<Entry> = new Set(),
): boolean {
  if (entry === target) {
    return true;
  }
  if (visited.has(entry)) {
    return false;
  }
  visited.add(entry);
  return [...entry.dependencies].some((child) =>
    dependsOn(child, target, visited),
  );
}
