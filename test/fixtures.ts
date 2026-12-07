import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type {
  Parser,
  ResourceRef,
  Observation,
  SourceEvent,
} from "async-data-runtime";

export const number: Parser<number> = {
  parse(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("Expected a number");
    }
    return value;
  },
};
export const string: Parser<string> = {
  parse(value) {
    if (typeof value !== "string") {
      throw new TypeError("Expected a string");
    }
    return value;
  },
};
export const json: Parser<unknown> = { parse: (value) => value };
export const compare = (a: string, b: string): number => Number(a) - Number(b);
export const wire = (
  ref: ResourceRef<unknown>,
  revision: number,
  value: unknown,
  authority = "viewer",
): Observation => ({
  authority,
  id: ref.id,
  input: ref.input,
  revision: String(revision),
  value,
});
export const tick = (): Promise<void> => setImmediate();
export const missingSource = (_event: SourceEvent): never => {
  throw new Error("Source not connected");
};
export function required<T>(value: T | undefined | null): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}
export class Slot<T> {
  private value: T | undefined;
  get current(): T {
    return required(this.value);
  }
  set current(next: T) {
    this.value = next;
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected record");
  }
  return Object.fromEntries(Object.entries(value));
}
export type Send = (event: SourceEvent) => void;
export type ScoreRow = { revision: string; value: number };
