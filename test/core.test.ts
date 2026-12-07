import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bind,
  command,
  createScope,
  observe,
  resource,
  ScopeUnavailableError,
  type Scope,
  type ObservationState,
} from "async-data-runtime";
import { readForClient } from "async-data-runtime/next";
import {
  compare,
  json,
  number,
  string,
  tick,
  wire,
  required,
  missingSource,
  type ScoreRow,
  type Send,
} from "./fixtures.ts";

const score = resource({ id: "score", input: string, output: number });
const pair = resource({ id: "pair", input: string, output: json });
const change = command({
  id: "change",
  input: string,
  output: number,
  affects: (id) => [score(id)],
});

void test("canonical input is immutable and ambiguous identities are rejected", () => {
  const query = resource({ id: "assets", input: json, output: json });
  const raw = { folder: 5, types: ["video"] };
  const a = query(raw);
  raw.types.push("image");
  assert.deepEqual(a.input, { folder: 5, types: ["video"] });
  assert.equal(a.key, query({ types: ["video"], folder: 5 }).key);
  const sparse: unknown[] = [];
  sparse.length = 2;
  for (const bad of [NaN, new Date(), { value: undefined }, sparse]) {
    assert.throws(() => query(bad));
  }
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  assert.throws(() => query(cyclic));
});

void test("overlapping subscribers share work, release independently, and follow the final invalidation", async () => {
  const requests: PromiseWithResolvers<ScoreRow>[] = [];
  let emit: Send = missingSource;
  let closed = 0;
  const scope = createScope({
    authority: "viewer",
    sources: [
      (send) => {
        emit = send;
        return () => {
          closed++;
        };
      },
    ],
    bindings: [
      bind(score, {
        compare,
        read: () => {
          const d = Promise.withResolvers<ScoreRow>();
          requests.push(d);
          return d.promise;
        },
      }),
    ],
  });
  const a: ObservationState<number>[] = [];
  const b: ObservationState<number>[] = [];
  const stopA = observe(scope, score("x"), (s) => {
    a.push(s);
  });
  const stopB = observe(scope, score("x"), (s) => {
    b.push(s);
  });
  await tick();
  assert.equal(requests.length, 1);
  stopA();
  emit({ kind: "resync" });
  emit({ kind: "invalidate", refs: [score("x")] });
  required(requests[0]).resolve({ revision: "1", value: 1 });
  await tick();
  assert.equal(requests.length, 2);
  assert.deepEqual(b, [{ kind: "pending" }]);
  required(requests[1]).resolve({ revision: "2", value: 2 });
  await tick();
  assert.deepEqual(a, [{ kind: "pending" }]);
  assert.deepEqual(b.at(-1), { kind: "ready", value: 2 });
  emit({ kind: "unavailable" });
  await tick();
  assert.equal(b.at(-1)?.kind, "unavailable");
  stopB();
  scope.dispose();
  assert.equal(closed, 1);
});

void test("a conflict observation beats an older in-flight read and refreshes a composed owner", async () => {
  const deferred = Promise.withResolvers<ScoreRow>();
  let emit: Send = missingSource;
  const scope = createScope({
    authority: "viewer",
    sources: [
      (fn) => {
        emit = fn;
        return () => {};
      },
    ],
    bindings: [
      bind(score, { compare, read: () => deferred.promise }),
      bind(pair, async (id, { load }) => ({ score: await load(score(id)) })),
      bind(change, {
        async execute(id) {
          return {
            kind: "rejected",
            reason: "conflict",
            observations: [wire(score(id), 4, 91)],
          };
        },
      }),
    ],
  });
  const states: unknown[] = [];
  const stop = observe(scope, pair("course"), (state) => {
    states.push(state);
  });
  await tick();
  const response = await scope.execute(change("course")).result;
  assert.deepEqual(response, { kind: "rejected", reason: "conflict" });
  await tick();
  assert.deepEqual(states.at(-1), { kind: "ready", value: { score: 91 } });
  deferred.resolve({ revision: "2", value: 45 });
  await tick();
  assert.deepEqual(states.at(-1), { kind: "ready", value: { score: 91 } });
  emit({ kind: "observation", observation: wire(score("course"), 1, 7) });
  assert.throws(() => {
    emit({ kind: "observation", observation: wire(score("course"), 4, 12) });
  }, /equal revision/u);
  assert.throws(() => {
    emit({
      kind: "observation",
      observation: wire(score("course"), 50, 32, "other"),
    });
  }, /authority/u);
  const transfer = await readForClient(scope, pair("course"));
  assert.deepEqual(transfer.observations, [wire(score("course"), 4, 91)]);
  stop();
  scope.dispose();
});

void test("commands recover the original operation and preserve a known commit with unusable output", async () => {
  const issued: string[][] = [];
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(change, {
        async execute(input, ctx) {
          issued.push([input, ctx.operationId]);
          throw new Error("Connection lost");
        },
        async recover(
          input,
          ctx,
        ): Promise<{ kind: "committed"; value: number }> {
          issued.push([input, ctx.operationId]);
          // @ts-expect-error A malformed transport can violate its declared result type.
          return { kind: "committed", value: "corrupt" };
        },
      }),
    ],
  });
  const first = scope.execute(change("duplicate-lesson"));
  const unknown = await first.result;
  assert.equal(unknown.kind, "unknown");
  const recovery = required(unknown.recovery);
  const retry = scope.recover(recovery);
  assert.equal(retry, scope.recover(recovery));
  assert.equal((await retry.result).kind, "committed-unusable");
  assert.deepEqual(issued, [
    ["duplicate-lesson", first.operationId],
    ["duplicate-lesson", first.operationId],
  ]);
  assert.equal((await first.result).kind, "unknown");
  assert.equal(scope.recover(recovery), retry);
  const other = createScope({ authority: "viewer", bindings: [] });
  assert.throws(() => other.recover(recovery), /foreign/u);
  other.dispose();
  scope.dispose();
});

void test("authority-bound source setup unwinds on failure and operation effects survive unmount", async () => {
  let stopped = 0;
  assert.throws(() =>
    createScope({
      authority: "tenant",
      bindings: [],
      sources: [
        (_, authority) => {
          assert.equal(authority, "tenant");
          return () => {
            stopped++;
          };
        },
        () => {
          throw new Error("failed source");
        },
      ],
    }),
  );
  assert.equal(stopped, 1);
  let version = 1;
  const gate = Promise.withResolvers<void>();
  const scope = createScope({
    authority: "tenant",
    bindings: [
      bind(score, {
        compare,
        async read() {
          return { revision: String(version), value: version };
        },
      }),
      bind(change, {
        async execute(): Promise<{ kind: "committed"; value: number }> {
          await gate.promise;
          version++;
          return { kind: "committed", value: version };
        },
      }),
    ],
  });
  const stop = observe(scope, score("a"), () => {});
  await tick();
  const run = scope.execute(change("a"));
  stop();
  gate.resolve();
  assert.equal((await run.result).kind, "committed");
  const delivery = await readForClient(scope, score("a"));
  assert.equal(delivery.observations[0]?.value, 2);
  scope.dispose();
});

void test("a composed read drops retired dependencies and surfaces cycles", async () => {
  let emit: Send = missingSource;
  let name = "old";
  let evaluations = 0;
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(score, {
        compare,
        async read() {
          return { revision: "1", value: 1 };
        },
      }),
      bind(pair, async (_, { load }) => {
        evaluations++;
        return load(score(name));
      }),
    ],
    sources: [
      (fn) => {
        emit = fn;
        return () => {};
      },
    ],
  });
  const stop = observe(scope, pair("root"), () => {});
  await tick();
  name = "new";
  emit({ kind: "invalidate", refs: [pair("root")] });
  await tick();
  emit({ kind: "invalidate", refs: [score("old")] });
  await tick();
  assert.equal(evaluations, 2);
  stop();
  scope.dispose();
  const cycle = createScope({
    authority: "viewer",
    bindings: [bind(pair, (_, { load }) => load(pair("cycle")))],
  });
  await assert.rejects(readForClient(cycle, pair("cycle")), /Cyclic/u);
  cycle.dispose();
});

void test("imperative asset readers share batches, accept reordered replies, and preserve per-scope authority", async () => {
  const calls: string[][] = [];
  const version = resource({
    id: "asset.version",
    input: string,
    output: string,
  });
  const binding = bind(version, {
    compare,
    maxBatchSize: 2,
    async readMany(inputs, { authority }) {
      calls.push([authority, ...inputs]);
      return inputs.toReversed().map((input) => ({
        input,
        revision: "1",
        value: authority + "/" + input,
      }));
    },
  });
  const a = createScope({ authority: "a", bindings: [binding] });
  const b = createScope({ authority: "b", bindings: [binding] });
  const values: string[] = [];
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types -- The scope owns the mutable runtime exercised by this integration test.
  const watch = (scope: Scope, key: string) =>
    observe(scope, version(key), (state) => {
      if (state.kind === "ready") {
        values.push(state.value);
      }
    });
  const stops = [
    watch(a, "cat"),
    watch(a, "dog"),
    watch(a, "cat"),
    watch(a, "bird"),
    watch(b, "cat"),
  ];
  await tick();
  assert.deepEqual(calls, [
    ["a", "cat", "dog"],
    ["a", "bird"],
    ["b", "cat"],
  ]);
  assert.deepEqual(
    values.toSorted((left, right) => left.localeCompare(right)),
    ["a/bird", "a/cat", "a/cat", "a/dog", "b/cat"],
  );
  stops.forEach((stop) => {
    stop();
  });
  a.dispose();
  b.dispose();
});

void test("foreign, duplicate, and missing batch rows fail every affected read", async () => {
  await Promise.all(
    [["x", "foreign"], ["x", "x"], ["x"]].map(async (rows) => {
      const scope = createScope({
        authority: "test",
        bindings: [
          bind(score, {
            compare,
            async readMany() {
              return rows.map((input) => ({ input, revision: "1", value: 1 }));
            },
          }),
        ],
      });
      const results = await Promise.allSettled(
        ["x", "y"].map((id) => readForClient(scope, score(id))),
      );
      assert.deepEqual(
        results.map((result) => result.status),
        ["rejected", "rejected"],
      );
      scope.dispose();
    }),
  );
});

void test("revision requirements survive stale server responses and cache eviction", async () => {
  let revision = 1;
  let emit: Send = missingSource;
  const scope = createScope({
    authority: "viewer",
    maxIdleReads: 1,
    sources: [
      (send) => {
        emit = send;
        return () => {};
      },
    ],
    bindings: [
      bind(score, {
        compare,
        async read() {
          return { revision: String(revision), value: revision };
        },
      }),
      bind(pair, async (id, { load }) => [
        await load(score(id)),
        await load(score(id + "!")),
      ]),
    ],
  });
  await readForClient(scope, pair("x"));
  emit({ kind: "require", ref: score("x"), revision: "3" });
  emit({ kind: "observation", observation: wire(score("x"), 2, 2) });
  await assert.rejects(readForClient(scope, score("x")), /required revision/u);
  emit({ kind: "observation", observation: wire(score("x"), 3, 3) });
  const transfer = await readForClient(scope, pair("x"));
  assert.deepEqual(
    transfer.observations.map((row) => row.value),
    [3, 1],
  );
  for (const key of ["unused1", "unused2", "unused3"]) {
    // oxlint-disable-next-line no-await-in-loop -- Populate and evict one idle entry at a time to exercise the revision floor.
    await readForClient(scope, score(key));
  }
  revision = 1;
  await assert.rejects(
    readForClient(scope, score("x")),
    /older than the accepted revision/u,
  );
  scope.dispose();
});

void test("authority loss releases a hung read and clears protected presentation", async () => {
  const pending = Promise.withResolvers<ScoreRow>();
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(score, {
        compare,
        async read(id) {
          if (id === "pending") {
            return pending.promise;
          }
          throw new ScopeUnavailableError("Session expired");
        },
      }),
    ],
  });
  const states: unknown[] = [];
  const stop = observe(scope, score("pending"), (state) => {
    states.push(state.kind);
  });
  const read = readForClient(scope, score("pending"));
  await tick();
  await Promise.all([
    assert.rejects(read, ScopeUnavailableError),
    assert.rejects(
      readForClient(scope, score("private")),
      ScopeUnavailableError,
    ),
  ]);
  assert.equal(states.at(-1), "unavailable");
  stop();
});

void test("resource snapshots detach and freeze computed and decoded values", async () => {
  const raw = { nested: [1] };
  const scope = createScope({
    authority: "viewer",
    bindings: [bind(pair, () => raw)],
  });
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const stop = observe(scope, pair("x"), (state) => {
    if (state.kind === "ready") {
      resolve(state.value);
    }
  });
  const selected = await promise;
  raw.nested.push(2);
  assert.deepEqual(selected, { nested: [1] });
  function rawSnapshotArray(): readonly unknown[] {
    const data = Object.getOwnPropertyDescriptor(selected, "nested")
      ?.value as unknown;
    assert.ok(Array.isArray(data));
    return data;
  }
  assert.throws(
    () => Reflect.apply(Array.prototype.push, rawSnapshotArray(), [3]),
    TypeError,
  );
  stop();
  scope.dispose();
});
