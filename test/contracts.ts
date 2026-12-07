import {
  resource,
  command,
  bind,
  createScope,
  forwardWindow,
  type Parser,
} from "../src/index.js";
import { useView } from "../src/react.js";

const number: Parser<number> = {
  parse(value) {
    if (typeof value !== "number") {
      throw new TypeError();
    }
    return value;
  },
};
const leaf = resource({ id: "number", input: number, output: number });
const write = command({
  id: "set",
  input: number,
  output: number,
  affects: (n) => [leaf(n)],
});
const bindings = [
  bind(leaf, async (n) => n + 1),
  bind(write, {
    async execute(n) {
      return { kind: "committed", value: n };
    },
  }),
];
const scope = createScope({ authority: "viewer", bindings });
const pages = forwardWindow({
  id: "pages",
  input: number,
  page: (query, cursor: number | null) => leaf(cursor ?? query),
  items: (n) => [n],
  next: (n) => n + 1,
});

export function useNumericViews() {
  const view = useView(scope, leaf(1));
  const window = useView(scope, pages(1));
  if (window.next) {
    void window.update({ type: "extend", continuation: window.next });
    // @ts-expect-error scalar resources have no pagination
    void view.update({ type: "extend", continuation: window.next });
  }
  // @ts-expect-error raw cursors cannot authorize a view extension
  void window.update({ type: "extend", continuation: 3 });
  // @ts-expect-error reads cannot be executed as commands
  scope.execute(leaf(2));
  // @ts-expect-error resources take the parser's input type
  leaf("1");
  // @ts-expect-error the binding result must match the declaration
  bind(leaf, async () => "different");
  return view.selected.promise satisfies Promise<number>;
}

export async function selectedWindowType(
  view: ReturnType<typeof useNumericWindow>,
) {
  const selected = await view.selected.promise;
  // @ts-expect-error the owner selected an immutable resource snapshot
  selected.items[0] = 1;
  return selected.items;
}
function useNumericWindow() {
  return useView(scope, pages(0));
}
