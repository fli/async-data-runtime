import { canonical, type Immutable, type Parser } from "./identity.js";
import type { ReadContext, ResourceRef } from "./model.js";

export interface WindowData<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
}

export const extendWindow: unique symbol = Symbol("extendWindow");
export interface WindowRef<T> extends ResourceRef<WindowData<T>> {
  readonly family: string;
  readonly [extendWindow]: () => WindowRef<T>;
}

export function forwardWindow<I, C, P, T>(options: {
  readonly id: string;
  readonly input: Parser<I>;
  page(input: I, cursor: C | null): ResourceRef<P>;
  items(page: Immutable<P>): readonly T[];
  next(page: Immutable<P>): C | null;
}) {
  return function reference(raw: I): WindowRef<T> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Canonicalization validates and freezes the plain-data result of this input parser.
    const input = canonical(options.input.parse(raw)) as I;
    const family = JSON.stringify([options.id, input]);
    function withExtent(extent: number): WindowRef<T> {
      if (!Number.isSafeInteger(extent) || extent < 1) {
        throw new RangeError("Invalid window extent");
      }
      async function compute({ load }: ReadContext): Promise<WindowData<T>> {
        const items: T[] = [];
        const visited = new Set<string>();
        let cursor: C | null = null;
        for (let index = 0; index < extent; index++) {
          // oxlint-disable-next-line no-await-in-loop -- Each page supplies the cursor needed to request the next one.
          const page = await load(options.page(input, cursor));
          for (const item of options.items(page)) {
            items.push(item);
          }
          cursor = options.next(page);
          if (cursor === null) {
            break;
          }
          const key = JSON.stringify(canonical(cursor));
          if (visited.has(key)) {
            throw new Error("Repeated pagination cursor");
          }
          visited.add(key);
        }
        return Object.freeze({
          items: Object.freeze(items),
          hasMore: cursor !== null,
        });
      }
      return Object.freeze({
        kind: "resource",
        id: options.id,
        input: canonical(input),
        key: JSON.stringify([options.id, input, extent]),
        declaration: reference,
        family,
        [extendWindow]: () => withExtent(extent + 1),
        compute,
        output: {
          parse(): never {
            throw new TypeError("Window values must be composed from pages");
          },
        },
      });
    }
    return withExtent(1);
  };
}
