// The concept tree loader: the README "## Index" of a mental-model folder, read at a ref from a real git
// repo (no checkout switch), parsed into pages with titles from each page's first heading.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createConceptLoader, parseConceptIndex } from './concepts.js'

describe('parseConceptIndex', () => {
  it('reads the nested list under "## Index" only, with parents from the indentation', () => {
    const readme = [
      '# Mental models',
      '',
      '- [Not in the index](nope.md)',
      '',
      '## Index',
      '',
      '- [Overview](overview.md)',
      '  - [Sync](sync/sync.md)',
      '    - [Gossip](sync/gossip.md#details)',
      '  - [Storage](storage.md)',
      '- [Glossary](GLOSSARY.md)',
      '- [Conventions](./CONVENTIONS.md)',
      '- [Outside](https://example.org/x.md)',
      '- plain text, no link',
      '- [Second root](second.md)',
      '',
      '## Other',
      '- [After the index](after.md)'
    ].join('\n')
    expect(parseConceptIndex(readme)).toEqual([
      { path: 'overview.md', title: 'Overview', parent: null },
      { path: 'sync/sync.md', title: 'Sync', parent: 'overview.md' },
      { path: 'sync/gossip.md', title: 'Gossip', parent: 'sync/sync.md' },
      { path: 'storage.md', title: 'Storage', parent: 'overview.md' },
      { path: 'second.md', title: 'Second root', parent: null }
    ])
  })

  it('is empty without an Index section, and keeps the first of a page listed twice', () => {
    expect(parseConceptIndex('# Only a title\n')).toEqual([])
    expect(parseConceptIndex('## Index\n- [A](a.md)\n- [A again](a.md)\n')).toEqual([
      { path: 'a.md', title: 'A', parent: null }
    ])
  })
})

describe('createConceptLoader', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const commit = (msg: string) => {
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-q', '-m', msg)
    return git('rev-parse', 'HEAD')
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-concepts-'))
    git('init', '-q', '-b', 'main')
    write(
      'mental-models/README.md',
      '# Widget models\n\n## Index\n\n- [Gears link text](gears.md)\n  - [Teeth](gears/teeth.md)\n  - [Gone](gears/gone.md)\n    - [Child of gone](gears/child.md)\n- [Glossary](GLOSSARY.md)\n'
    )
    write('mental-models/gears.md', '# Gears\n\nBody\n')
    write('mental-models/gears/teeth.md', 'intro\n# Teeth and pitch\n')
    write('mental-models/gears/child.md', 'no heading here\n')
    write('mental-models/GLOSSARY.md', '# Glossary\n')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const src = { repo: 'acme-labs/widget', path: 'mental-models', ref: 'main' }

  it('reads the pages at the ref: root README, titles from the first heading, missing pages dropped', async () => {
    const sha = commit('models')
    const tree = await createConceptLoader().load(dir, undefined, src)
    expect(tree).toEqual({
      repo: 'acme-labs/widget',
      ref: sha,
      pages: [
        { id: 'README.md', title: 'Widget models', parent: null },
        { id: 'gears.md', title: 'Gears', parent: 'README.md' },
        { id: 'gears/teeth.md', title: 'Teeth and pitch', parent: 'gears.md' },
        // the missing page is dropped; its child hangs from the nearest page that exists, titled by its link text
        { id: 'gears/child.md', title: 'Child of gone', parent: 'gears.md' }
      ]
    })
  })

  it('reads the ref, not the working tree, and follows the ref to a new commit', async () => {
    const first = commit('one')
    write('mental-models/gears.md', '# Gears renamed\n')
    const loader = createConceptLoader()
    expect((await loader.load(dir, undefined, src))?.pages[1].title).toBe('Gears') // uncommitted edit unseen
    const second = commit('two')
    const tree = await loader.load(dir, undefined, src)
    expect(tree).toMatchObject({ ref: second })
    expect(tree?.pages[1].title).toBe('Gears renamed')
    expect(first).not.toBe(second)
    // an older ref still reads its own commit
    expect((await loader.load(dir, undefined, { ...src, ref: first }))?.pages[1].title).toBe('Gears')
  })

  it('falls back to <remote>/<ref> when the ref is only a remote branch', async () => {
    const sha = commit('models')
    git('update-ref', 'refs/remotes/origin/dev', sha)
    expect(await createConceptLoader().load(dir, 'origin', { ...src, ref: 'dev' })).toMatchObject({ ref: sha })
  })

  it('answers undefined for an unknown ref, a missing folder or a folder without a README', async () => {
    commit('models')
    const loader = createConceptLoader()
    expect(await loader.load(dir, undefined, { ...src, ref: 'nope' })).toBeUndefined()
    expect(await loader.load(dir, undefined, { ...src, path: 'absent' })).toBeUndefined()
    expect(await loader.load(path.join(dir, 'not-a-repo'), undefined, src)).toBeUndefined()
  })

  it('reads each commit once: a second load at the same sha runs no git show', async () => {
    commit('models')
    const calls: string[][] = []
    const loader = createConceptLoader((cwd, args) => {
      calls.push(args)
      return execFileSync('git', args, { cwd, encoding: 'utf8' })
    })
    await loader.load(dir, undefined, src)
    const shows = () => calls.filter((a) => a[0] === 'show').length
    const first = shows()
    expect(first).toBeGreaterThan(0)
    await loader.load(dir, undefined, src)
    expect(shows()).toBe(first)
  })
})
