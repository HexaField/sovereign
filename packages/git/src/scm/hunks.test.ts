import { describe, expect, it } from 'vitest'
import { parseFileDiff } from './hunks.js'
import { parseNameStatusZ, parseNumstatZ, parsePorcelainV2, countsOf } from './porcelain.js'

describe('parseFileDiff', () => {
  it('keeps a removed "-- " line and an added "++ " line as content, not file headers', () => {
    const text = [
      'diff --git a/q.sql b/q.sql',
      'index 1111111..2222222 100644',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,3 +1,3 @@',
      ' select 1;',
      '--- a comment',
      '+++ plus',
      ' select 2;',
      '@@ -10,2 +10,1 @@ fn',
      ' x',
      '-y',
      ''
    ].join('\n')
    const { binary, hunks } = parseFileDiff(text)
    expect(binary).toBe(false)
    expect(hunks).toHaveLength(2)
    expect(hunks[0]).toEqual({
      header: '@@ -1,3 +1,3 @@',
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      lines: [' select 1;', '--- a comment', '+++ plus', ' select 2;']
    })
    expect(hunks[1]).toMatchObject({ oldStart: 10, oldLines: 2, newStart: 10, newLines: 1, lines: [' x', '-y'] })
  })

  it('reads a header without counts as one line and keeps "\\ No newline" lines', () => {
    const text = ['@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file', ''].join(
      '\n'
    )
    const { hunks } = parseFileDiff(text)
    expect(hunks).toHaveLength(1)
    expect(hunks[0].lines).toEqual(['-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file'])
  })

  it('marks a binary diff', () => {
    expect(parseFileDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n')).toEqual({ binary: true, hunks: [] })
  })
})

describe('porcelain parsers', () => {
  it('parses status v2 with a rename, a conflict and an untracked path holding spaces', () => {
    const out = [
      '# branch.oid abc',
      '# branch.head feature',
      '# branch.upstream origin/feature',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb dir/with space.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt',
      'old name.txt',
      'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
      '? new file.txt',
      ''
    ].join('\0')
    const st = parsePorcelainV2(out)
    expect(st).toMatchObject({ oid: 'abc', branch: 'feature', upstream: 'origin/feature', ab: { ahead: 2, behind: 1 } })
    expect(st.entries).toEqual([
      { kind: 'changed', xy: '.M', path: 'dir/with space.txt' },
      { kind: 'renamed', xy: 'R.', path: 'new name.txt', origPath: 'old name.txt' },
      { kind: 'unmerged', xy: 'UU', path: 'conflict.txt' },
      { kind: 'untracked', xy: '??', path: 'new file.txt' }
    ])
    expect(countsOf(st.entries)).toEqual({ staged: 1, unstaged: 1, untracked: 1, conflicted: 1 })
  })

  it('parses numstat and name-status with renames and binaries', () => {
    expect(parseNumstatZ('1\t2\ta.txt\0-\t-\tbin.png\0' + '0\t0\t\0old.txt\0new.txt\0')).toEqual([
      { path: 'a.txt', additions: 1, deletions: 2, binary: false },
      { path: 'bin.png', additions: 0, deletions: 0, binary: true },
      { path: 'new.txt', oldPath: 'old.txt', additions: 0, deletions: 0, binary: false }
    ])
    expect(parseNameStatusZ('M\0a.txt\0R090\0old.txt\0new.txt\0D\0gone.txt\0A\0n.txt\0')).toEqual([
      { status: 'modified', path: 'a.txt' },
      { status: 'renamed', path: 'new.txt', oldPath: 'old.txt' },
      { status: 'deleted', path: 'gone.txt' },
      { status: 'added', path: 'n.txt' }
    ])
  })
})
