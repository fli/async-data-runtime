import type { AuthorityBinding, ReadContext } from "./model.js";

type Row<T> = { readonly revision: string; readonly value: T };
export interface BatchBinding<I, T> {
  readMany(
    inputs: readonly I[],
    context: Pick<ReadContext, "authority" | "signal">,
  ): Promise<readonly (Row<T> & { input: unknown })[]>;
  compare(incoming: string, current: string): number;
  readonly maxBatchSize?: number;
}

interface Pending<I, T> {
  readonly input: I;
  resolve(value: Row<T>): void;
  reject(error: unknown): void;
}

export function batchReads<I, T>(
  key: (input: unknown) => string,
  binding: BatchBinding<I, T>,
): AuthorityBinding<I, T> {
  const limit = binding.maxBatchSize ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Invalid batch size");
  }
  const queues = new WeakMap<AbortSignal, Pending<I, T>[]>();

  async function dispatch(
    batch: readonly Pending<I, T>[],
    context: ReadContext,
  ) {
    try {
      context.signal.throwIfAborted();
      const requested = new Map(batch.map((item) => [key(item.input), item]));
      const rows = await binding.readMany(
        [...requested.values()].map((item) => item.input),
        { signal: context.signal, authority: context.authority },
      );
      const results = new Map<string, Row<T>>();
      for (const row of rows) {
        const id = key(row.input);
        if (!requested.has(id) || results.has(id)) {
          throw new Error("Unexpected batch response identity");
        }
        results.set(id, row);
      }
      if (requested.size !== results.size) {
        throw new Error("Incomplete batch response");
      }
      for (const item of batch) {
        const row = results.get(key(item.input));
        if (row) {
          item.resolve(row);
        }
      }
    } catch (error) {
      for (const item of batch) {
        item.reject(error);
      }
    }
  }

  return {
    compare: (a, b) => binding.compare(a, b),
    read(input, context) {
      return new Promise((resolve, reject) => {
        const pending = { input, resolve, reject };
        const existing = queues.get(context.signal);
        if (existing) {
          existing.push(pending);
          return;
        }
        const queue = [pending];
        queues.set(context.signal, queue);
        queueMicrotask(() => {
          queues.delete(context.signal);
          for (let start = 0; start < queue.length; start += limit) {
            void dispatch(queue.slice(start, start + limit), context);
          }
        });
      });
    },
  };
}
