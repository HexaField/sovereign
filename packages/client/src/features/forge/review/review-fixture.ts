// A small change for the review tests: a class with two methods in one file (one
// changed, one added), a removed function and an unchanged callee in another,
// and a test.

import type { ChangeMapReview, ChangeStructure, ChangeUnit, DiffSymbol } from '@sovereign/graphcoder-core/contract'

const symbol = (
  id: string,
  filePath: string,
  line: number,
  endLine: number,
  status: DiffSymbol['status'],
  over: Partial<DiffSymbol> = {}
): DiffSymbol => ({
  id,
  name: id,
  kind: 'function',
  filePath,
  line,
  endLine,
  status,
  test: false,
  ...over
})

const unit = (path: string, name: string, line: number, endLine: number, status: ChangeUnit['status']): ChangeUnit => ({
  id: `${path}#${name}`,
  kind: 'symbol',
  path,
  name,
  line,
  endLine,
  status,
  test: path.includes('.test.')
})

const STORE = 'src/store.ts'
const UTIL = 'src/util/text.ts'
const TEST = 'src/store.test.ts'

export const units: ChangeUnit[] = [
  { id: STORE, kind: 'file', path: STORE, status: 'file', test: false },
  unit(STORE, 'Store.save', 10, 14, 'changed'),
  unit(STORE, 'Store.load', 20, 24, 'added'),
  unit(TEST, 'saves', 3, 8, 'added'),
  unit(UTIL, 'trim', 5, 9, 'removed')
]

export const symbols: DiffSymbol[] = [
  symbol('Store', STORE, 8, 30, 'container', { kind: 'class' }),
  symbol('save', STORE, 10, 14, 'changed', {
    kind: 'method',
    parent: 'Store',
    unit: `${STORE}#Store.save`,
    signature: 'save(key: string): boolean',
    previousSignature: 'save(key: string): void'
  }),
  symbol('load', STORE, 20, 24, 'added', { kind: 'method', parent: 'Store', unit: `${STORE}#Store.load` }),
  symbol('saves', TEST, 3, 8, 'added', { test: true, unit: `${TEST}#saves` }),
  symbol('trim', UTIL, 5, 9, 'removed', { unit: `${UTIL}#trim` }),
  symbol('clean', UTIL, 12, 15, 'unchanged')
]

export const structure: ChangeStructure = {
  base: 'b'.repeat(40),
  head: 'h'.repeat(40),
  modules: [],
  symbols: { added: [], removed: [], modified: [] },
  reach: 1,
  parts: 1,
  tests: [],
  violations: [],
  units,
  graph: {
    symbols,
    edges: [
      { source: 'save', target: 'clean', kind: 'calls', status: 'added' },
      { source: 'save', target: 'trim', kind: 'calls', status: 'removed' },
      { source: 'saves', target: 'save', kind: 'calls', status: 'added' },
      { source: 'load', target: 'Store', kind: 'type_of', status: 'added' }
    ]
  }
}

export const review: ChangeMapReview = {
  shifts: [{ key: 's1', text: 'Saving **reports** success.', units: [`${STORE}#Store.save`] }],
  groups: [
    {
      title: 'Store',
      steps: [
        { key: '1.1', text: 'Load by key', units: [`${STORE}#Store.load`, STORE] },
        { key: '1.2', text: 'Drop `trim`', units: [`${UTIL}#trim`] },
        { key: '1.3', text: 'Nothing named', units: [] }
      ]
    }
  ],
  bound: true,
  problems: []
}

/** `git diff` text of the store file: an import, a change inside `save`, and the added `load`. */
export const storePatch = `diff --git a/src/store.ts b/src/store.ts
index 1111111..2222222 100644
--- a/src/store.ts
+++ b/src/store.ts
@@ -1,2 +1,3 @@
 import a from 'a'
+import b from 'b'
 const x = 1
@@ -10,3 +11,3 @@ class Store {
   save(key) {
-    this.put(key)
+    return this.put(key)
   }
@@ -18,2 +19,5 @@

+  load(key) {
+    return this.get(key)
+  }
 }
`

export const utilPatch = `diff --git a/src/util/text.ts b/src/util/text.ts
index 3333333..4444444 100644
--- a/src/util/text.ts
+++ b/src/util/text.ts
@@ -4,7 +4,2 @@

-export function trim(s) {
-  return s.trim()
-}
-
-

`

export const body = `## What

Saving reports success.

## Why

Callers could not tell.

## How

- \`save\` returns the result

## Notes

Nothing else.
`
