import { describe, expect, it } from 'vitest'
import { MAX_FILE_PATCH, splitPatch } from './patch.js'

const edit = (path: string, added: string) =>
  `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n one\n+${added}\n`

describe('splitPatch', () => {
  it('keys each patch by the new path, and a deleted file by its old one', () => {
    const renamed = 'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n'
    const deleted =
      'diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\nindex 111..000\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'
    expect(splitPatch(edit('a.ts', 'two') + renamed + deleted)).toEqual({
      'a.ts': edit('a.ts', 'two'),
      'new.ts': renamed,
      'gone.ts': deleted
    })
  })

  it('does not split inside a line', () => {
    const patch = edit('a.ts', 'diff --git a/x b/x diff --git a/y b/y')
    expect(splitPatch(patch)).toEqual({ 'a.ts': patch })
  })

  it('gives null for a patch too long to show, and keeps the others', () => {
    expect(splitPatch(edit('big.json', 'x'.repeat(MAX_FILE_PATCH)) + edit('a.ts', 'two'))).toEqual({
      'big.json': null,
      'a.ts': edit('a.ts', 'two')
    })
  })

  it('keeps both halves of a file that changes type', () => {
    const gone = 'diff --git a/link b/link\ndeleted file mode 100644\n--- a/link\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'
    const made = 'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n'
    expect(splitPatch(gone + made)).toEqual({ link: gone + made })
  })

  it('has no files for an empty diff', () => {
    expect(splitPatch('')).toEqual({})
  })
})
