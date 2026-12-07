import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bind,
  command,
  createScope,
  type CommandHandler,
  type Execution,
  type Reply,
} from "async-data-runtime";
import { number, record, required, string, tick } from "./fixtures.ts";

interface Move {
  readonly lessonId: string;
  readonly moduleId: string;
  readonly expectedRevision: number;
}

const moveLesson = command({
  id: "outline.moveLesson",
  input: {
    parse(value: unknown): Move {
      const move = record(value);
      return {
        lessonId: string.parse(move["lessonId"]),
        moduleId: string.parse(move["moduleId"]),
        expectedRevision: number.parse(move["expectedRevision"]),
      };
    },
  },
  output: number,
  affects: () => [],
});

function lessonRow(handler: CommandHandler<Move, number>) {
  const scope = createScope({
    authority: "course-editor",
    bindings: [bind(moveLesson, handler)],
  });
  const pending: string[] = [];
  let confirmedModule = "A";
  let previousSave = Promise.resolve(1);
  let retry: (() => void) | undefined;

  async function confirm(execution: Execution<number>): Promise<number> {
    const outcome = await execution.result;
    if (outcome.kind === "committed") {
      return outcome.value;
    }
    if (outcome.kind === "unknown" && outcome.recovery) {
      const retryClick = Promise.withResolvers<void>();
      retry = retryClick.resolve;
      await retryClick.promise;
      retry = undefined;
      return confirm(scope.recover(outcome.recovery));
    }
    throw new Error("Outline needs attention", { cause: outcome });
  }

  return {
    get visibleModule() {
      return pending.at(-1) ?? confirmedModule;
    },
    get retryEarlierMove() {
      return retry;
    },
    drop(moduleId: string) {
      pending.push(moduleId);
      previousSave = previousSave.then(async (expectedRevision) => {
        const move = moveLesson({
          lessonId: "intro",
          moduleId,
          expectedRevision,
        });
        const revision = await confirm(scope.execute(move));
        confirmedModule = moduleId;
        pending.shift();
        return revision;
      });
      return previousSave;
    },
    dispose: () => {
      scope.dispose();
    },
  };
}

void test("a second drop stays visible and queued while the first move is recovered", async (t) => {
  const requests: { operationId: string; move: Move }[] = [];
  const receipts = new Map<string, number>();
  let savedLesson = { moduleId: "A", revision: 1 };
  function apply(move: Move, operationId: string): Reply<number> {
    requests.push({ operationId, move });
    const saved = receipts.get(operationId);
    if (saved !== undefined) {
      return { kind: "committed", value: saved };
    }
    if (move.expectedRevision !== savedLesson.revision) {
      return { kind: "rejected", reason: "Stale outline revision" };
    }
    savedLesson = {
      moduleId: move.moduleId,
      revision: savedLesson.revision + 1,
    };
    receipts.set(operationId, savedLesson.revision);
    return { kind: "committed", value: savedLesson.revision };
  }

  const firstReply = Promise.withResolvers<never>();
  const recoveryReply = Promise.withResolvers<void>();
  const secondReply = Promise.withResolvers<void>();
  const row = lessonRow({
    async execute(move, { operationId }) {
      const reply = apply(move, operationId);
      if (move.moduleId === "B") {
        return firstReply.promise;
      }
      await secondReply.promise;
      return reply;
    },
    async recover(move, { operationId }) {
      const reply = apply(move, operationId);
      await recoveryReply.promise;
      return reply;
    },
  });
  t.after(row.dispose);

  const firstSave = row.drop("B");
  assert.equal(row.visibleModule, "B");
  await tick();
  const first = required(requests[0]);
  assert.deepEqual(first.move, {
    lessonId: "intro",
    moduleId: "B",
    expectedRevision: 1,
  });
  assert.deepEqual(savedLesson, { moduleId: "B", revision: 2 });

  const secondSave = row.drop("C");
  assert.equal(row.visibleModule, "C");
  firstReply.reject(new Error("Reply lost after commit"));
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(row.visibleModule, "C");

  required(row.retryEarlierMove)();
  await tick();
  assert.deepEqual(requests, [first, first]);
  assert.deepEqual(savedLesson, { moduleId: "B", revision: 2 });
  assert.equal(row.visibleModule, "C");

  recoveryReply.resolve();
  assert.equal(await firstSave, 2);
  assert.equal(row.visibleModule, "C");
  await tick();
  const second = required(requests[2]);
  assert.equal(requests.length, 3);
  assert.notEqual(second.operationId, first.operationId);
  assert.deepEqual(second.move, {
    lessonId: "intro",
    moduleId: "C",
    expectedRevision: 2,
  });

  secondReply.resolve();
  assert.equal(await secondSave, 3);
  assert.equal(row.visibleModule, "C");
  assert.deepEqual(savedLesson, { moduleId: "C", revision: 3 });
});
