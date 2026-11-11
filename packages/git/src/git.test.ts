import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createGitCli, type GitCli } from './git.js'

const execFileAsync = promisify(execFile)

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'git-test-'))
  await gitCmd(dir, ['init', '-b', 'main'])
  await gitCmd(dir, ['config', 'user.email', 'test@test.com'])
  await gitCmd(dir, ['config', 'user.name', 'Test User'])
  // Initial commit so HEAD exists
  await writeFile(join(dir, 'README.md'), '# Test')
  await gitCmd(dir, ['add', '.'])
  await gitCmd(dir, ['commit', '-m', 'initial commit'])
  return dir
}

describe('Git CLI Wrapper', () => {
  let repoDir: string
  let cli: GitCli

  beforeEach(async () => {
    repoDir = await initRepo()
    cli = createGitCli()
  })

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true })
  })

  it('gets status with branch, staged, modified, untracked', async () => {
    // Create an untracked file
    await writeFile(join(repoDir, 'untracked.txt'), 'hello')
    // Modify existing file
    await writeFile(join(repoDir, 'README.md'), '# Modified')
    // Stage a new file
    await writeFile(join(repoDir, 'staged.txt'), 'staged')
    await gitCmd(repoDir, ['add', 'staged.txt'])

    const status = await cli.status(repoDir)
    expect(status.branch).toBe('main')
    expect(status.staged).toHaveLength(1)
    expect(status.staged[0].path).toBe('staged.txt')
    expect(status.modified).toHaveLength(1)
    expect(status.modified[0].path).toBe('README.md')
    expect(status.untracked).toContain('untracked.txt')
  })

  it('parses ahead/behind from status', async () => {
    // Without a remote, ahead/behind should be 0
    const status = await cli.status(repoDir)
    expect(status.ahead).toBe(0)
    expect(status.behind).toBe(0)
  })

  it('stages files', async () => {
    await writeFile(join(repoDir, 'new.txt'), 'new')
    await cli.stage(repoDir, ['new.txt'])
    const status = await cli.status(repoDir)
    expect(status.staged.some((f) => f.path === 'new.txt')).toBe(true)
    expect(status.untracked).not.toContain('new.txt')
  })

  it('unstages files', async () => {
    await writeFile(join(repoDir, 'new.txt'), 'new')
    await gitCmd(repoDir, ['add', 'new.txt'])
    await cli.unstage(repoDir, ['new.txt'])
    const status = await cli.status(repoDir)
    expect(status.staged.some((f) => f.path === 'new.txt')).toBe(false)
    expect(status.untracked).toContain('new.txt')
  })

  it('creates a commit with message', async () => {
    await writeFile(join(repoDir, 'file.txt'), 'content')
    await gitCmd(repoDir, ['add', 'file.txt'])
    const commit = await cli.commit(repoDir, 'test commit')
    expect(commit.hash).toHaveLength(40)
    expect(commit.shortHash).toBeTruthy()
    expect(commit.message).toBe('test commit')
    expect(commit.author).toBe('Test User')
    expect(commit.date).toBeTruthy()
  })

  it('pushes to remote', async () => {
    // Create a bare remote with default branch matching the local repo
    const remoteDir = await mkdtemp(join(tmpdir(), 'git-remote-'))
    await gitCmd(remoteDir, ['init', '--bare', '-b', 'main'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', remoteDir])
    await gitCmd(repoDir, ['push', '-u', 'origin', 'main'])

    // Make a new commit and push via CLI
    await writeFile(join(repoDir, 'push.txt'), 'push')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'push test'])
    await cli.push(repoDir)

    // Verify remote has the commit
    const remoteLog = await gitCmd(remoteDir, ['log', '--oneline'])
    expect(remoteLog).toContain('push test')

    await rm(remoteDir, { recursive: true, force: true })
  })

  it('pulls from remote', async () => {
    // Set up two clones with matching default branch
    const remoteDir = await mkdtemp(join(tmpdir(), 'git-remote-'))
    await gitCmd(remoteDir, ['init', '--bare', '-b', 'main'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', remoteDir])
    await gitCmd(repoDir, ['push', '-u', 'origin', 'main'])

    // Clone to a second repo and push
    const clone2 = await mkdtemp(join(tmpdir(), 'git-clone2-'))
    await gitCmd(clone2, ['clone', remoteDir, '.'])
    await gitCmd(clone2, ['config', 'user.email', 'test@test.com'])
    await gitCmd(clone2, ['config', 'user.name', 'Test User'])
    await writeFile(join(clone2, 'pulled.txt'), 'pulled')
    await gitCmd(clone2, ['add', '.'])
    await gitCmd(clone2, ['commit', '-m', 'from clone2'])
    await gitCmd(clone2, ['push'])

    // Pull in original
    await cli.pull(repoDir)
    const log = await gitCmd(repoDir, ['log', '--oneline'])
    expect(log).toContain('from clone2')

    await rm(remoteDir, { recursive: true, force: true })
    await rm(clone2, { recursive: true, force: true })
  })

  it('lists branches', async () => {
    await gitCmd(repoDir, ['checkout', '-b', 'feature'])
    await gitCmd(repoDir, ['checkout', 'main'])
    const branches = await cli.branches(repoDir)
    expect(branches).toContain('main')
    expect(branches).toContain('feature')
  })

  it('creates a new branch', async () => {
    await cli.checkout(repoDir, 'new-branch', true)
    const branches = await cli.branches(repoDir)
    expect(branches).toContain('new-branch')
    const status = await cli.status(repoDir)
    expect(status.branch).toBe('new-branch')
  })

  it('switches branch', async () => {
    await gitCmd(repoDir, ['checkout', '-b', 'other'])
    await gitCmd(repoDir, ['checkout', 'main'])
    await cli.checkout(repoDir, 'other')
    const status = await cli.status(repoDir)
    expect(status.branch).toBe('other')
  })

  it('gets commit log with hash, message, author, date', async () => {
    await writeFile(join(repoDir, 'a.txt'), 'a')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'second commit'])

    const log = await cli.log(repoDir, 5)
    expect(log.length).toBeGreaterThanOrEqual(2)
    expect(log[0].message).toBe('second commit')
    expect(log[0].hash).toHaveLength(40)
    expect(log[0].author).toBe('Test User')
    expect(log[0].date).toBeTruthy()
    expect(log[1].message).toBe('initial commit')
  })

  it('limits the log to commits after a ref and to commits touching given paths', async () => {
    const base = (await gitCmd(repoDir, ['rev-parse', 'HEAD'])).trim()
    await writeFile(join(repoDir, 'a.txt'), 'a')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'touch a'])
    await writeFile(join(repoDir, 'b.txt'), 'b')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'touch b'])

    expect((await cli.log(repoDir, 10, { since: base })).map((c) => c.message)).toEqual(['touch b', 'touch a'])
    expect((await cli.log(repoDir, 10, { paths: ['a.txt'] })).map((c) => c.message)).toEqual(['touch a'])
    expect(await cli.log(repoDir, 10, { since: 'HEAD' })).toEqual([])
  })

  it('diff-stats any head against its merge base with a base branch, not only HEAD', async () => {
    await gitCmd(repoDir, ['checkout', '-b', 'feature'])
    await writeFile(join(repoDir, 'feature.txt'), 'one\ntwo\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'feature'])
    await gitCmd(repoDir, ['checkout', 'main'])
    // main moves on too; the merge-base form leaves its change out
    await writeFile(join(repoDir, 'main-only.txt'), 'x')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'main moves'])

    expect(await cli.branchDiffStat(repoDir, 'main', 'feature')).toEqual([
      { path: 'feature.txt', status: 'added', additions: 2, deletions: 0 }
    ])
    // HEAD (main) has nothing main lacks
    expect(await cli.branchDiffStat(repoDir, 'main')).toEqual([])
  })

  it('reads renames in every numstat notation: shared prefix, empty side, no shared part', async () => {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    await writeFile(join(repoDir, 'src', 'one.ts'), 'export const one = 1\n')
    await writeFile(join(repoDir, 'src', 'two.ts'), 'export const two = 2\n')
    await writeFile(join(repoDir, 'three.ts'), 'export const three = 3\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'files'])
    await gitCmd(repoDir, ['checkout', '-b', 'moves'])
    await mkdir(join(repoDir, 'src', 'lib'), { recursive: true })
    await gitCmd(repoDir, ['mv', 'src/one.ts', 'src/uno.ts']) // src/{one.ts => uno.ts}
    await gitCmd(repoDir, ['mv', 'src/two.ts', 'src/lib/two.ts']) // src/{ => lib}/two.ts
    await gitCmd(repoDir, ['mv', 'three.ts', 'tres.ts']) // three.ts => tres.ts
    await gitCmd(repoDir, ['commit', '-m', 'moves'])

    const files = await cli.branchDiffStat(repoDir, 'main', 'moves')
    expect(files.map((f) => [f.path, f.status, f.oldPath]).sort()).toEqual([
      ['src/lib/two.ts', 'renamed', 'src/two.ts'],
      ['src/uno.ts', 'renamed', 'src/one.ts'],
      ['tres.ts', 'renamed', 'three.ts']
    ])
  })

  it('gets diff for a file', async () => {
    await writeFile(join(repoDir, 'README.md'), '# Changed content')
    const diffOutput = await cli.diff(repoDir, 'README.md')
    expect(diffOutput).toContain('Changed content')
    expect(diffOutput).toContain('diff --git')
  })

  it('shows the diff of a staged file with staged, and of an untracked file as a new file', async () => {
    await writeFile(join(repoDir, 'README.md'), '# Staged change')
    await gitCmd(repoDir, ['add', 'README.md'])
    expect(await cli.diff(repoDir, 'README.md')).toBe('')
    const staged = await cli.diff(repoDir, 'README.md', { staged: true })
    expect(staged).toContain('+# Staged change')

    await writeFile(join(repoDir, 'fresh.txt'), 'brand new\n')
    const fresh = await cli.diff(repoDir, 'fresh.txt', { untracked: true })
    expect(fresh).toContain('new file mode')
    expect(fresh).toContain('+brand new')
  })

  it('refuses an untracked diff of a path outside the repo', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'git-outside-'))
    await writeFile(join(outside, 'secret.txt'), 'secret\n')
    try {
      await expect(cli.diff(repoDir, join(outside, 'secret.txt'), { untracked: true })).rejects.toThrow(/outside/)
      await expect(
        cli.diff(repoDir, '../' + outside.split('/').pop() + '/secret.txt', { untracked: true })
      ).rejects.toThrow(/outside/)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('lists conflicted files of a merge', async () => {
    await gitCmd(repoDir, ['checkout', '-b', 'side'])
    await writeFile(join(repoDir, 'README.md'), '# side')
    await gitCmd(repoDir, ['commit', '-am', 'side'])
    await gitCmd(repoDir, ['checkout', 'main'])
    await writeFile(join(repoDir, 'README.md'), '# main')
    await gitCmd(repoDir, ['commit', '-am', 'main'])
    await expect(gitCmd(repoDir, ['merge', 'side'])).rejects.toThrow()
    const status = await cli.status(repoDir)
    expect(status.conflicted).toEqual(['README.md'])
    expect(status.modified).toEqual([])
  })

  it('branchCommits lists every commit of the branch, the oldest included', async () => {
    const base = (await gitCmd(repoDir, ['rev-parse', 'HEAD'])).trim()
    await gitCmd(repoDir, ['checkout', '-b', 'feat'])
    for (const n of [1, 2, 3]) {
      await writeFile(join(repoDir, `f${n}.txt`), `${n}`)
      await gitCmd(repoDir, ['add', '.'])
      await gitCmd(repoDir, ['commit', '-m', `commit ${n}`])
    }
    const commits = await cli.branchCommits(repoDir, base, 50)
    expect(commits.map((c) => c.message)).toEqual(['commit 3', 'commit 2', 'commit 1'])
    expect(commits[0].refs).toContain('HEAD -> feat')
    expect(commits[2].refs).toBeUndefined()
    expect(await cli.branchCommits(repoDir, base, 2)).toHaveLength(2)
  })

  it('mergeBase over several refs returns the newest fork point any of them shares with HEAD', async () => {
    const old = (await gitCmd(repoDir, ['rev-parse', 'HEAD'])).trim()
    await gitCmd(repoDir, ['update-ref', 'refs/remotes/origin/main', old])
    await writeFile(join(repoDir, 'main-only.txt'), 'x')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'local main moves on'])
    const tip = (await gitCmd(repoDir, ['rev-parse', 'HEAD'])).trim()
    await gitCmd(repoDir, ['checkout', '-b', 'feat'])
    await writeFile(join(repoDir, 'feat.txt'), 'y')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'feature'])
    expect(await cli.mergeBase(repoDir, 'origin/main')).toBe(old)
    expect(await cli.mergeBase(repoDir, ['origin/main', 'main'])).toBe(tip)
    expect(await cli.mergeBase(repoDir, ['origin/gone', 'main'])).toBeNull()
  })

  it('handles renamed files in status', async () => {
    await writeFile(join(repoDir, 'original.txt'), 'content')
    await gitCmd(repoDir, ['add', 'original.txt'])
    await gitCmd(repoDir, ['commit', '-m', 'add original'])
    await gitCmd(repoDir, ['mv', 'original.txt', 'renamed.txt'])

    const status = await cli.status(repoDir)
    expect(status.staged.some((f) => f.status === 'renamed')).toBe(true)
    const renamed = status.staged.find((f) => f.status === 'renamed')
    expect(renamed?.path).toBe('renamed.txt')
    expect(renamed?.oldPath).toBe('original.txt')
  })
})

// A caller-supplied ref or path that starts with `-` must never reach git as
// an option: `git diff --output=<file>` writes any file the server can write.
describe('Git CLI: option injection', () => {
  let repoDir: string
  let outDir: string
  let cli: GitCli

  beforeEach(async () => {
    repoDir = await initRepo()
    outDir = await mkdtemp(join(tmpdir(), 'git-inject-'))
    cli = createGitCli()
  })

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true })
    await rm(outDir, { recursive: true, force: true })
  })

  const exists = async (p: string) =>
    (await import('node:fs/promises')).stat(p).then(
      () => true,
      () => false
    )

  it('commitDiff refuses a commit that is an option and writes no file', async () => {
    const target = join(outDir, 'x')
    await expect(cli.commitDiff(repoDir, `--output=${target}`)).rejects.toThrow()
    expect(await exists(target)).toBe(false)
    expect(await exists(`${target}~1`)).toBe(false)
  })

  it('branchDiff, branchDiffStat, mergeBase, aheadCount, branchCommits and log refuse an option as a ref', async () => {
    const target = join(outDir, 'y')
    const opt = `--output=${target}`
    await expect(cli.branchDiff(repoDir, opt)).rejects.toThrow()
    await expect(cli.branchDiffStat(repoDir, opt)).rejects.toThrow()
    await expect(cli.branchCommits(repoDir, opt)).rejects.toThrow()
    await expect(cli.log(repoDir, 5, { since: opt })).rejects.toThrow()
    expect(await cli.mergeBase(repoDir, opt)).toBeNull()
    expect(await cli.aheadCount(repoDir, opt)).toBe(0)
    expect(await exists(target)).toBe(false)
  })

  it('checkout refuses a branch that starts with a dash', async () => {
    await expect(cli.checkout(repoDir, '--orphan=evil')).rejects.toThrow()
    await expect(cli.checkout(repoDir, '-b', false)).rejects.toThrow()
    expect((await cli.status(repoDir)).branch).toBe('main')
  })

  it('stage treats a dash path as a path, not an option', async () => {
    await writeFile(join(repoDir, '--all'), 'x')
    await writeFile(join(repoDir, 'other.txt'), 'y')
    await cli.stage(repoDir, ['--all'])
    const status = await cli.status(repoDir)
    expect(status.staged.map((f) => f.path)).toEqual(['--all'])
    expect(status.untracked).toContain('other.txt')
  })

  it('commitDiff still shows a real commit', async () => {
    await writeFile(join(repoDir, 'second.txt'), 'two')
    await gitCmd(repoDir, ['add', 'second.txt'])
    await gitCmd(repoDir, ['commit', '-m', 'second'])
    const head = (await gitCmd(repoDir, ['rev-parse', 'HEAD'])).trim()
    expect(await cli.commitDiff(repoDir, head)).toContain('second.txt')
    expect(await cli.commitDiff(repoDir, head, 'second.txt')).toContain('+two')
  })
})
