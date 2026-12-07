import { ScopeUnavailableError } from "./authority.js";
import type {
  Binding,
  CommandRef,
  Observation,
  Reply,
  ResourceRef,
} from "./model.js";

const recoveryType: unique symbol = Symbol("recovery");
export interface RecoveryRef<T> {
  readonly operationId: string;
  readonly [recoveryType]: CommandRef<T>;
}

export type CommandOutcome<T> =
  | { readonly kind: "committed"; readonly value: T }
  | { readonly kind: "committed-unusable"; readonly reason: unknown }
  | { readonly kind: "rejected"; readonly reason: unknown }
  | {
      readonly kind: "unknown";
      readonly reason: unknown;
      readonly recovery: RecoveryRef<T> | null;
    };

export interface Execution<T> {
  readonly operationId: string;
  readonly result: Promise<CommandOutcome<T>>;
}

interface OperationHost {
  readonly authority: string;
  readonly signal: AbortSignal;
  dispose(reason: ScopeUnavailableError): void;
  binding(id: string): Binding;
  invalidate(refs: readonly ResourceRef<unknown>[]): void;
  admit(observation: Observation): void;
}

export class Operations {
  private readonly executions = new WeakSet<object>();
  private readonly recovery = new WeakMap<object, Execution<unknown> | null>();
  private readonly host: OperationHost;
  constructor(host: OperationHost) {
    this.host = host;
  }

  owns(execution: Execution<unknown>): boolean {
    return this.executions.has(execution);
  }

  execute<T>(ref: CommandRef<T>): Execution<T> {
    const token: RecoveryRef<T> = Object.freeze({
      operationId: crypto.randomUUID(),
      [recoveryType]: ref,
    });
    return this.attempt(token, false);
  }

  recover<T>(token: RecoveryRef<T>): Execution<T> {
    if (!this.recovery.has(token)) {
      throw new Error("Unknown or foreign recovery reference");
    }
    const active = this.recovery.get(token);
    if (active) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This immutable token indexes only executions of its original command.
      return active as Execution<T>;
    }
    return this.attempt(token, true);
  }

  private attempt<T>(token: RecoveryRef<T>, retry: boolean): Execution<T> {
    const host = this.host;
    host.signal.throwIfAborted();
    const ref = token[recoveryType];
    const binding = host.binding(ref.id);
    if (binding.kind !== "command" || binding.definition !== ref.declaration) {
      throw new TypeError("Unbound command");
    }
    const handler = binding.handler;
    const run = retry ? handler.recover : handler.execute;
    if (!run) {
      throw new Error("Command has no recovery protocol");
    }
    const context = {
      operationId: token.operationId,
      authority: host.authority,
      signal: host.signal,
    };

    const result = Promise.resolve().then(
      async (): Promise<CommandOutcome<T>> => {
        let reply: Reply<unknown>;
        try {
          host.signal.throwIfAborted();
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The command declaration identity check ties this parsed input to its erased handler.
          reply = await run(ref.input as never, context);
        } catch (reason) {
          if (reason instanceof ScopeUnavailableError) {
            host.dispose(reason);
          }
          reply = { kind: "unknown", reason };
        }
        // Record the outcome even if the originating presentation was disposed.
        if (!host.signal.aborted) {
          if (reply.kind !== "rejected") {
            host.invalidate(ref.affects);
          }
          try {
            for (const observation of reply.observations ?? []) {
              host.admit(observation);
            }
          } catch (reason) {
            if (reply.kind === "committed") {
              return { kind: "committed-unusable", reason };
            }
          }
        }
        if (reply.kind === "unknown") {
          const recoverable =
            handler.recover !== undefined && !host.signal.aborted;
          if (recoverable) {
            this.recovery.set(token, null);
          }
          return {
            kind: "unknown",
            reason: reply.reason,
            recovery: recoverable ? token : null,
          };
        }
        if (reply.kind === "committed-unusable") {
          return { kind: reply.kind, reason: reply.reason };
        }
        if (reply.kind === "rejected") {
          return { kind: "rejected", reason: reply.reason };
        }
        try {
          return { kind: "committed", value: ref.output.parse(reply.value) };
        } catch (reason) {
          return { kind: "committed-unusable", reason };
        }
      },
    );
    const execution = Object.freeze({ operationId: token.operationId, result });
    this.executions.add(execution);
    if (retry) {
      this.recovery.set(token, execution);
    }
    return execution;
  }
}
