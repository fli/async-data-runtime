import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import {
  act,
  createElement as h,
  StrictMode,
  Suspense,
  use,
  useLayoutEffect,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  resource,
  command,
  forwardWindow,
  bind,
  createScope,
  type Scope,
  type Transfer,
} from "async-data-runtime";
import {
  useView,
  ViewBoundary,
  type WindowView,
  type View,
  type Publication,
} from "async-data-runtime/react";
import { readForClient } from "async-data-runtime/next";
import {
  compare,
  number,
  string,
  tick,
  wire,
  required,
  record,
  missingSource,
  Slot,
  type Send,
} from "./fixtures.ts";

function Content({ view }: { readonly view: View<string> }) {
  return use(view.selected.promise);
}

const dom = new JSDOM("<main></main>", { url: "https://example.test" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const container = required(document.querySelector("main"));
let root: Root | undefined;
async function render(element: ReactNode): Promise<void> {
  root ??= createRoot(container);
  await act(async () => {
    required(root).render(
      h(StrictMode, null, h(Suspense, { fallback: "initial" }, element)),
    );
    await tick();
  });
}
afterEach(async () => {
  const mounted = root;
  if (mounted) {
    await act(async () => {
      mounted.unmount();
    });
  }
  root = undefined;
});

void test("requested and selected diverge, failed and superseded replacements preserve the last selection", async () => {
  const lookup = resource({ id: "lookup", input: string, output: string });
  const calls: PromiseWithResolvers<string>[] = [];
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(lookup, async () => {
        const gate = Promise.withResolvers<string>();
        calls.push(gate);
        return gate.promise;
      }),
    ],
  });
  const latest = new Slot<View<string>>();
  function Screen({ id }: { readonly id: string }) {
    const selectedView = useView(scope, lookup(id));
    useLayoutEffect(() => {
      latest.current = selectedView;
    });
    return h("p", null, use(selectedView.selected.promise));
  }
  await render(h(Screen, { id: "A" }));
  assert.equal(container.textContent, "initial");
  assert.equal(calls.length, 1);
  await act(async () => {
    required(calls[0]).resolve("A1");
  });
  assert.equal(container.textContent, "A1");
  await render(h(Screen, { id: "B" }));
  assert.equal(container.textContent, "A1");
  assert.equal(latest.current.requested.input, "B");
  await render(h(Screen, { id: "C" }));
  await act(async () => {
    required(calls[1]).resolve("B1");
  });
  assert.equal(container.textContent, "A1");
  await act(async () => {
    required(calls[2]).reject(new Error("C offline"));
  });
  assert.equal(latest.current.activity.kind, "failed");
  assert.equal(container.textContent, "A1");
  let retry: Promise<Publication> | undefined;
  await act(async () => {
    retry = latest.current.update({ type: "refresh" });
    await tick();
  });
  await act(async () => {
    required(calls[3]).resolve("C2");
    assert.equal((await required(retry)).kind, "scheduled");
  });
  assert.equal(container.textContent, "C2");
});

const outline = resource({
  id: "course.outline",
  input: string,
  output: number,
});
const workspace = resource({
  id: "course.workspace",
  input: string,
  output: {
    parse(value: unknown) {
      return { outline: number.parse(record(value)["outline"]) };
    },
  },
});
const move = command({
  id: "course.move",
  input: string,
  output: number,
  affects: (id) => [outline(id)],
});
const composite = bind(workspace, async (id, { load }) => ({
  outline: await load(outline(id)),
}));

void test("SSR observations transfer through JSON, follow later revisions, and reconcile without another RPC", async () => {
  let version = 1;
  const server = createScope({
    authority: "viewer",
    bindings: [
      composite,
      bind(outline, {
        compare,
        async read() {
          return { revision: String(version), value: version };
        },
      }),
    ],
  });
  let reads = 0;
  const browser = createScope({
    authority: "viewer",
    bindings: [
      composite,
      bind(outline, {
        compare,
        async read() {
          reads++;
          return { revision: "9", value: 9 };
        },
      }),
      bind(move, {
        async execute(id) {
          return {
            kind: "committed",
            value: 3,
            observations: [wire(outline(id), 3, 3)],
          };
        },
      }),
    ],
  });
  const view = new Slot<View<{ outline: number }>>();
  function Screen({ observation }: { readonly observation: Transfer }) {
    const selectedView = useView(browser, workspace("x"), { observation });
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return h("p", null, use(selectedView.selected.promise).outline);
  }
  const first = await readForClient(server, workspace("x"));
  const decoded: unknown = JSON.parse(JSON.stringify(first));
  assert.deepStrictEqual(decoded, first);
  await render(h(Screen, { observation: decoded }));
  assert.equal(container.textContent, "1");
  await act(async () => {
    const execution = browser.execute(move("x"));
    const outcome = await view.current.update({
      type: "reconcile",
      after: execution,
    });
    assert.ok(["scheduled", "current"].includes(outcome.kind));
    assert.equal((await execution.result).kind, "committed");
  });
  assert.equal(container.textContent, "3");
  server.dispose();
  version = 4;
  const later = {
    ...first,
    observations: [wire(outline("x"), version, version)],
  };
  await render(h(Screen, { observation: later }));
  assert.equal(container.textContent, "4");
  await render(h(Screen, { observation: first }));
  assert.equal(container.textContent, "4");
  assert.equal(reads, 0);
});

const page = resource({
  id: "asset.page",
  input: {
    parse(value: unknown) {
      const input = record(value);
      return {
        query: string.parse(input["query"]),
        cursor: input["cursor"] === null ? null : number.parse(input["cursor"]),
      };
    },
  },
  output: {
    parse(value: unknown) {
      const row = record(value);
      const assets = row["assets"];
      assert.ok(Array.isArray(assets));
      return {
        assets: assets.map((item: unknown) => string.parse(item)),
        next: row["next"] === null ? null : number.parse(row["next"]),
      };
    },
  },
});
const library = forwardWindow({
  id: "asset.library",
  input: string,
  page: (query, cursor: number | null) => page({ query, cursor }),
  items: (p) => p.assets,
  next: (p) => p.next,
});

void test("asset windows retain pages on append failure, reject stale continuations and rebuild invalidated membership", async () => {
  let fail = true,
    revision = 1;
  let emit: Send = missingSource;
  const calls: [string, number | null][] = [];
  const scope = createScope({
    authority: "viewer",
    sources: [
      (send) => {
        emit = send;
        return () => {};
      },
    ],
    bindings: [
      bind(page, {
        compare,
        async read({ query, cursor }) {
          calls.push([query, cursor]);
          if (cursor !== null && fail) {
            throw new Error("append failed");
          }
          return {
            revision: String(revision),
            value: {
              assets: [query + (cursor ?? 0)],
              next: cursor === null ? revision : null,
            },
          };
        },
      }),
    ],
  });
  const view = new Slot<WindowView<string>>();
  function Library({ query }: { readonly query: string }) {
    const selectedView = useView(scope, library(query));
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return h("p", null, use(selectedView.selected.promise).items.join(","));
  }
  await render(h(Library, { query: "image" }));
  assert.equal(container.textContent, "image0");
  const stale = view.current.next;
  await act(async () => {
    const outcome = await view.current.update({
      type: "extend",
      continuation: required(stale),
    });
    assert.equal(outcome.kind, "failed");
  });
  assert.equal(container.textContent, "image0");
  fail = false;
  await act(async () => {
    const outcome = await view.current.update({
      type: "extend",
      continuation: required(view.current.next),
    });
    assert.equal(outcome.kind, "scheduled");
  });
  assert.equal(container.textContent, "image0,image1");
  assert.equal(view.current.next, null);
  revision = 2;
  await act(async () => {
    emit({
      kind: "invalidate",
      refs: [library("image")],
    });
    await tick();
  });
  assert.equal(container.textContent, "image0,image2");
  await render(h(Library, { query: "video" }));
  assert.equal(container.textContent, "video0");
  const outcome = await view.current.update({
    type: "extend",
    continuation: required(stale),
  });
  assert.equal(outcome.kind, "superseded");
  assert.equal(calls.filter(([q, c]) => q === "image" && c === null).length, 2);
});

void test("initial read errors can retry through the view boundary", async () => {
  const value = resource({ id: "flaky", input: string, output: string });
  let attempts = 0;
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(value, () => {
        if (++attempts === 1) {
          throw new Error("first");
        }
        return "recovered";
      }),
    ],
  });
  const retry = new Slot<() => Promise<unknown>>();
  function Failure(props: {
    readonly retry: () => Promise<unknown>;
    readonly error: unknown;
  }) {
    useLayoutEffect(() => {
      retry.current = props.retry;
    });
    assert.ok(props.error instanceof Error);
    return props.error.message;
  }

  function Owner() {
    const view = useView(scope, value("a"));
    return h(
      ViewBoundary,
      { view, pending: "loading", failed: Failure },
      h(Content, { view }),
    );
  }
  root = createRoot(container, { onCaughtError() {} });
  await render(h(Owner));
  assert.equal(container.textContent, "first");
  await act(async () => {
    await retry.current();
  });
  assert.equal(container.textContent, "recovered");
});

void test("a confirmed move can fail to refresh its original editor without turning into a rejected move", async () => {
  let reads = 0;
  const editorOutline = resource({
    id: "outline",
    input: string,
    output: number,
  });
  const moveSection = command({
    id: "move",
    input: {
      parse(value: unknown) {
        const data = record(value);
        return {
          course: string.parse(data["course"]),
          expectedStructureVersion: number.parse(
            data["expectedStructureVersion"],
          ),
        };
      },
    },
    output: number,
    affects: (input) => [editorOutline(input.course)],
  });
  const gate = Promise.withResolvers<void>();
  const scope = createScope({
    authority: "viewer",
    bindings: [
      bind(editorOutline, {
        compare,
        async read() {
          if (++reads > 1) {
            throw new Error("read unavailable");
          }
          return { value: 1, revision: "1" };
        },
      }),
      bind(moveSection, {
        async execute(input) {
          assert.equal(input.expectedStructureVersion, 1);
          await gate.promise;
          return { kind: "committed", value: 2 };
        },
      }),
    ],
  });
  const view = new Slot<View<number>>();
  function Editor() {
    const selectedView = useView(scope, editorOutline("x"));
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return use(selectedView.selected.promise);
  }
  await render(h(Editor));
  await act(async () => {
    const execution = scope.execute(
      moveSection({
        course: string.parse(view.current.selected.ref.input),
        expectedStructureVersion: await view.current.selected.promise,
      }),
    );
    const join = view.current.update({ type: "reconcile", after: execution });
    gate.resolve();
    assert.equal((await join).kind, "failed");
    assert.equal((await execution.result).kind, "committed");
  });
  assert.equal(container.textContent, "1");
  assert.equal(view.current.activity.kind, "failed");
});

void test("server-rendered content hydrates from transferred observations without a browser fetch", async () => {
  const { renderToReadableStream } = await import("react-dom/server");
  const { hydrateRoot } = await import("react-dom/client");
  const item = resource({ id: "initial", input: string, output: string });
  const server = createScope({
    authority: "team",
    bindings: [
      bind(item, {
        compare,
        async read() {
          return { revision: "7", value: "from the server" };
        },
      }),
    ],
  });
  const transfer = await readForClient(server, item("x"));
  // oxlint-disable-next-line typescript/prefer-readonly-parameter-types -- The scope owns the mutable runtime exercised by this integration test.
  function Screen({
    scope,
    observation,
  }: {
    readonly scope: Scope;
    readonly observation: Transfer;
  }) {
    const view = useView(scope, item("x"), { observation });
    return h("span", null, use(view.selected.promise));
  }
  const html = await renderToReadableStream(
    h(Screen, { scope: server, observation: transfer }),
  );
  await html.allReady;
  container.innerHTML = await new Response(html).text();
  const initial = container.firstElementChild;
  let browserReads = 0;
  const client = createScope({
    authority: "team",
    bindings: [
      bind(item, {
        compare,
        async read() {
          browserReads++;
          throw new Error("unexpected fetch");
        },
      }),
    ],
  });
  const errors: unknown[] = [];
  await act(async () => {
    root = hydrateRoot(
      container,
      h(Screen, {
        scope: client,
        observation: structuredClone(transfer),
      }),
      {
        onRecoverableError: (e) => {
          errors.push(e);
        },
      },
    );
    await tick();
  });
  assert.equal(container.firstElementChild, initial);
  assert.equal(container.textContent, "from the server");
  assert.equal(browserReads, 0);
  assert.deepEqual(errors, []);
  server.dispose();
});

void test("unmount settles an owner's pending refresh while another owner can finish the shared read", async () => {
  const gate = Promise.withResolvers<string>();
  let reads = 0;
  const view = new Slot<View<string>>();
  const ref = resource({ id: "shared", input: string, output: string });
  const scope = createScope({
    authority: "viewer",
    bindings: [bind(ref, async () => (++reads === 1 ? "first" : gate.promise))],
  });
  function Screen() {
    const selectedView = useView(scope, ref("x"));
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return use(selectedView.selected.promise);
  }
  await render(h(Screen));
  const refresh = Promise.withResolvers<Publication>();
  await act(async () => {
    refresh.resolve(view.current.update({ type: "refresh" }));
    await tick();
  });
  await render(null);
  assert.deepEqual(await refresh.promise, { kind: "superseded" });
  gate.resolve("second");
  await render(h(Screen));
  assert.equal(container.textContent, "second");
  assert.equal(reads, 2);
});
