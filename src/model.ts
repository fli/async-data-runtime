import { batchReads, type BatchBinding } from "./batch.js";
import {
  canonical,
  type Immutable,
  type Json,
  type Parser,
} from "./identity.js";

export interface ResourceRef<T> {
  readonly kind: "resource";
  readonly id: string;
  readonly key: string;
  readonly input: Json;
  readonly output: Parser<T>;
  readonly declaration: object;
  readonly compute?: (context: ReadContext) => Promise<T>;
  readonly family?: string;
}

export interface ReadContext {
  readonly signal: AbortSignal;
  readonly authority: string;
  load<T>(this: void, ref: ResourceRef<T>): Promise<Immutable<T>>;
}

export interface Read<T> {
  readonly ref: ResourceRef<T>;
  readonly promise: Promise<Immutable<T>>;
}

interface Declaration<I, T> {
  readonly id: string;
  readonly input: Parser<I>;
  readonly output: Parser<T>;
}

export const fromWire: unique symbol = Symbol("fromWire");

export interface Resource<I, T> extends Declaration<I, T> {
  readonly kind: "resource";
  (input: I): ResourceRef<T>;
  readonly [fromWire]: (input: unknown) => ResourceRef<T>;
}

export function resource<I, T>(options: Declaration<I, T>): Resource<I, T> {
  function reference(input: unknown): ResourceRef<T> {
    const normalized = canonical(options.input.parse(input));
    return Object.freeze({
      kind: "resource",
      id: options.id,
      input: normalized,
      key: JSON.stringify([options.id, normalized]),
      output: options.output,
      declaration: reference,
    });
  }
  return Object.freeze(
    Object.assign(reference, options, {
      kind: "resource" as const,
      [fromWire]: reference,
    }),
  );
}

export interface Observation {
  readonly authority: string;
  readonly id: string;
  readonly input: Json;
  readonly revision: string;
  readonly value: unknown;
}

export interface Transfer {
  readonly authority: string;
  readonly root: string;
  readonly observations: readonly Observation[];
}

export type SourceEvent =
  | { readonly kind: "observation"; readonly observation: Observation }
  | {
      readonly kind: "invalidate";
      readonly refs: readonly ResourceRef<unknown>[];
    }
  | {
      readonly kind: "require";
      readonly ref: ResourceRef<unknown>;
      readonly revision: string;
    }
  | { readonly kind: "resync" }
  | { readonly kind: "unavailable" };

export type ChangeSource = (
  emit: (event: SourceEvent) => void,
  authority: string,
) => () => void;

export interface CommandRef<T> {
  readonly kind: "command";
  readonly id: string;
  readonly input: Json;
  readonly output: Parser<T>;
  readonly declaration: object;
  readonly affects: readonly ResourceRef<unknown>[];
}

export interface Command<I, T> extends Declaration<I, T> {
  readonly kind: "command";
  (input: I): CommandRef<T>;
}

export function command<I, T>(
  options: Declaration<I, T> & {
    affects(input: I): readonly ResourceRef<unknown>[];
  },
): Command<I, T> {
  function reference(raw: I): CommandRef<T> {
    const input = options.input.parse(raw);
    return Object.freeze({
      kind: "command",
      id: options.id,
      input: canonical(input),
      output: options.output,
      declaration: reference,
      affects: Object.freeze([...options.affects(input)]),
    });
  }
  return Object.freeze(
    Object.assign(reference, options, { kind: "command" as const }),
  );
}

export type Reply<T> = (
  | { readonly kind: "committed"; readonly value: T }
  | { readonly kind: "committed-unusable"; readonly reason: unknown }
  | { readonly kind: "rejected"; readonly reason: unknown }
  | { readonly kind: "unknown"; readonly reason: unknown }
) & { readonly observations?: readonly Observation[] };

export interface OperationContext {
  readonly operationId: string;
  readonly authority: string;
  readonly signal: AbortSignal;
}

export interface CommandHandler<I, T> {
  execute(this: void, input: I, context: OperationContext): Promise<Reply<T>>;
  recover?(this: void, input: I, context: OperationContext): Promise<Reply<T>>;
}

export interface AuthorityBinding<I, T> {
  read(input: I, context: ReadContext): Promise<{ revision: string; value: T }>;
  compare(incoming: string, current: string): number;
}

export type Loader<I, T> = (input: I, context: ReadContext) => T | Promise<T>;
type BoundResource = Declaration<unknown, unknown> & {
  readonly kind: "resource";
  readonly [fromWire]: (input: unknown) => ResourceRef<unknown>;
};
type BoundCommand = Declaration<unknown, unknown> & {
  readonly kind: "command";
};

export type Binding =
  | {
      readonly kind: "computed";
      readonly definition: BoundResource;
      readonly load: Loader<never, unknown>;
    }
  | {
      readonly kind: "authority";
      readonly definition: BoundResource;
      readonly handler: AuthorityBinding<never, unknown>;
    }
  | {
      readonly kind: "command";
      readonly definition: BoundCommand;
      readonly handler: CommandHandler<never, unknown>;
    };

export function bind<I, T>(
  def: Resource<I, T>,
  handler:
    | Loader<NoInfer<I>, NoInfer<T>>
    | AuthorityBinding<NoInfer<I>, NoInfer<T>>
    | BatchBinding<NoInfer<I>, NoInfer<T>>,
): Binding;
export function bind<I, T>(
  def: Command<I, T>,
  handler: CommandHandler<NoInfer<I>, NoInfer<T>>,
): Binding;
export function bind(
  def: BoundResource | BoundCommand,
  handler:
    | Loader<never, unknown>
    | AuthorityBinding<never, unknown>
    | BatchBinding<never, unknown>
    | CommandHandler<never, unknown>,
): Binding {
  if (def.kind === "resource" && typeof handler === "function") {
    return { kind: "computed", definition: def, load: handler };
  }
  if (def.kind === "resource" && "read" in handler) {
    return { kind: "authority", definition: def, handler };
  }
  if (def.kind === "resource" && "readMany" in handler) {
    return {
      kind: "authority",
      definition: def,
      handler: batchReads((input) => def[fromWire](input).key, handler),
    };
  }
  if (def.kind === "command" && "execute" in handler) {
    return { kind: "command", definition: def, handler };
  }
  throw new TypeError("Binding does not match declaration");
}
