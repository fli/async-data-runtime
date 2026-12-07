export interface Parser<T> {
  parse(value: unknown): T;
}

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };
export type Immutable<T> = T extends object
  ? { readonly [K in keyof T]: Immutable<T[K]> }
  : T;

const immutable = new WeakSet<object>();

function copy(value: unknown, json: boolean, ancestors: Set<object>): unknown {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number" && (!json || Number.isFinite(value))) {
    return json && value === 0 ? 0 : value;
  }
  if (!json && (typeof value === "bigint" || value === undefined)) {
    return value;
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    throw new TypeError("Expected acyclic plain data");
  }
  if (!json && immutable.has(value)) {
    return value;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("Symbol keys cannot identify data");
  }
  ancestors.add(value);
  try {
    let result: object;
    if (Array.isArray(value)) {
      result = Array.from(value, (item) => copy(item, json, ancestors));
    } else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("Expected a plain data object");
      }
      const keys = Object.keys(value);
      if (json) {
        keys.sort();
      }
      result = Object.fromEntries(
        keys.map((key) => [
          key,
          copy(Reflect.get(value, key), json, ancestors),
        ]),
      );
    }
    immutable.add(result);
    return Object.freeze(result);
  } finally {
    ancestors.delete(value);
  }
}

export function canonical(value: unknown): Json {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The JSON branch rejects every non-JSON leaf before returning.
  return copy(value, true, new Set()) as Json;
}

export function snapshot<T>(value: T): Immutable<T> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The copier preserves the validated plain-data shape and recursively freezes each container.
  return copy(value, false, new Set()) as Immutable<T>;
}
