set -euo pipefail
archive="$(realpath "$1")"
compiler="$(pwd)/node_modules/.bin/tsrs"
react_version=$(node -p "require('./package.json').devDependencies.react")
react_types=$(node -p "require('./package.json').devDependencies['@types/react']")
consumer="$(mktemp -d)"
cd "$consumer"
cat > package.json <<'JSON'
{"name":"release-consumer","private":true,"type":"module"}
JSON
pnpm add "$archive"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { bind, resource, createScope } from "async-data-runtime";
import { readForClient } from "async-data-runtime/next";
assert.throws(() => import.meta.resolve("react"), {code: "ERR_MODULE_NOT_FOUND"});
const text = {parse: value => String(value)};
const item = resource({id: "status", input: text, output: text});
const scope = createScope({authority:"release", bindings: [bind(item, {
  compare: (left, right) => left.localeCompare(right),
  async read(value) { return {value, revision:"1"}; },
})]});
assert.equal((await readForClient(scope, item("ready"))).observations[0].value, "ready");
scope.dispose();
JS
pnpm add --prefer-offline "react@$react_version" "@types/react@$react_types"
node --input-type=module -e 'import {useView} from "async-data-runtime/react"; import assert from "node:assert/strict"; assert.equal(typeof useView, "function")'
cat > consumer.ts <<'TS'
import { bind, createScope, resource } from "async-data-runtime";
import { useView } from "async-data-runtime/react";
import { readForClient } from "async-data-runtime/next";
const input = {parse(value: unknown) { if (typeof value !== "string") throw new TypeError(); return value; }};
const read = resource({id:"value", input, output:input});
const scope = createScope({authority:"consumer", bindings:[bind(read, value => value)]});
export const transfer = () => readForClient(scope, read("one"));
export function useValue():Promise<string> { return useView(scope, read("one")).selected.promise; }
TS
"$compiler" --module nodenext --target es2023 --strict --noEmit consumer.ts
