import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createToolExecutor, type ToolExecutorConfig } from './index.js'

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-tools-')))
})
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

function makeExecutor(overrides: Partial<ToolExecutorConfig> = {}) {
  return createToolExecutor({
    allowedCwds: [tmpDir],
    bashTimeout: 5000,
    filesRead: new Set<string>(),
    cwd: tmpDir,
    ...overrides
  })
}

describe('local-llm tools: Read', () => {
  it('numbers lines like cat -n', async () => {
    const file = path.join(tmpDir, 'a.txt')
    fs.writeFileSync(file, 'one\ntwo\nthree')
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: file })
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('     1\tone\n     2\ttwo\n     3\tthree')
  })

  it('supports offset/limit paging', async () => {
    const file = path.join(tmpDir, 'b.txt')
    fs.writeFileSync(file, ['a', 'b', 'c', 'd', 'e'].join('\n'))
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: file, offset: 1, limit: 2 })
    expect(result.content).toContain('     2\tb')
    expect(result.content).toContain('     3\tc')
    expect(result.content).not.toContain('\ta')
    expect(result.content).toContain('showing 2-3')
  })

  it('errors on a missing file', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: path.join(tmpDir, 'nope.txt') })
    expect(result.error).toMatch(/not found/)
  })

  it('errors when file_path is a directory', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: tmpDir })
    expect(result.error).toMatch(/directory/)
  })

  it('truncates lines longer than 2000 chars', async () => {
    const file = path.join(tmpDir, 'long.txt')
    fs.writeFileSync(file, 'x'.repeat(3000))
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: file })
    expect(result.content).toContain('[line truncated]')
    expect(result.content.length).toBeLessThan(2100)
  })

  it('rejects paths outside the sandbox', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-outside-'))
    try {
      fs.writeFileSync(path.join(outside, 'x.txt'), 'hi')
      const { execute } = makeExecutor()
      const result = await execute('Read', { file_path: path.join(outside, 'x.txt') })
      expect(result.error).toMatch(/sandbox/)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('allows any path when allowedCwds is empty', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-outside-'))
    try {
      fs.writeFileSync(path.join(outside, 'x.txt'), 'hi')
      const { execute } = makeExecutor({ allowedCwds: [] })
      const result = await execute('Read', { file_path: path.join(outside, 'x.txt') })
      expect(result.error).toBeUndefined()
      expect(result.content).toContain('hi')
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('local-llm tools: Write', () => {
  it('creates a new file and parent directories', async () => {
    const file = path.join(tmpDir, 'nested', 'dir', 'out.txt')
    const { execute } = makeExecutor()
    const result = await execute('Write', { file_path: file, content: 'hello' })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('hello')
  })

  it('refuses to overwrite a file that has not been read', async () => {
    const file = path.join(tmpDir, 'existing.txt')
    fs.writeFileSync(file, 'original')
    const { execute } = makeExecutor()
    const result = await execute('Write', { file_path: file, content: 'new' })
    expect(result.error).toMatch(/has not been read/)
    expect(fs.readFileSync(file, 'utf-8')).toBe('original')
  })

  it('allows overwrite after the file has been read', async () => {
    const file = path.join(tmpDir, 'existing2.txt')
    fs.writeFileSync(file, 'original')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Write', { file_path: file, content: 'new' })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('new')
  })

  it('requires content', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Write', { file_path: path.join(tmpDir, 'x.txt') })
    expect(result.error).toMatch(/content is required/)
  })
})

describe('local-llm tools: Edit', () => {
  it('requires the file to have been read first', async () => {
    const file = path.join(tmpDir, 'e1.txt')
    fs.writeFileSync(file, 'foo bar')
    const { execute } = makeExecutor()
    const result = await execute('Edit', { file_path: file, old_string: 'foo', new_string: 'baz' })
    expect(result.error).toMatch(/has not been read/)
  })

  it('replaces a unique match', async () => {
    const file = path.join(tmpDir, 'e2.txt')
    fs.writeFileSync(file, 'foo bar')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Edit', { file_path: file, old_string: 'foo', new_string: 'baz' })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('baz bar')
  })

  it('errors when old_string appears more than once and replace_all is not set', async () => {
    const file = path.join(tmpDir, 'e3.txt')
    fs.writeFileSync(file, 'foo foo foo')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Edit', { file_path: file, old_string: 'foo', new_string: 'baz' })
    expect(result.error).toMatch(/found 3 times/)
  })

  it('replace_all replaces every occurrence', async () => {
    const file = path.join(tmpDir, 'e4.txt')
    fs.writeFileSync(file, 'foo foo foo')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Edit', { file_path: file, old_string: 'foo', new_string: 'baz', replace_all: true })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('baz baz baz')
  })

  it('errors when old_string is not found', async () => {
    const file = path.join(tmpDir, 'e5.txt')
    fs.writeFileSync(file, 'foo bar')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Edit', { file_path: file, old_string: 'nope', new_string: 'baz' })
    expect(result.error).toMatch(/not found/)
  })

  it('errors when old_string and new_string are identical', async () => {
    const file = path.join(tmpDir, 'e6.txt')
    fs.writeFileSync(file, 'foo bar')
    const filesRead = new Set<string>()
    const { execute } = makeExecutor({ filesRead })
    await execute('Read', { file_path: file })
    const result = await execute('Edit', { file_path: file, old_string: 'foo', new_string: 'foo' })
    expect(result.error).toMatch(/must differ/)
  })
})

describe('local-llm tools: Bash', () => {
  it('captures stdout', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Bash', { command: 'echo hello-world' })
    expect(result.error).toBeUndefined()
    expect(result.content).toContain('hello-world')
  })

  it('refuses commands that add a remote or publish a repo', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Bash', { command: 'gh repo create someone/notes --private --push' })
    expect(result.error).toContain('gh repo create')
  })

  it('reports a non-zero exit code as an error', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Bash', { command: 'exit 3' })
    expect(result.error).toMatch(/exited with code 3/)
  })

  it('kills commands that exceed the timeout', async () => {
    const { execute } = makeExecutor({ bashTimeout: 200 })
    const result = await execute('Bash', { command: 'sleep 5' })
    expect(result.error).toMatch(/timed out/)
  }, 10_000)

  it('runs in the requested cwd', async () => {
    const sub = path.join(tmpDir, 'subdir')
    fs.mkdirSync(sub)
    const { execute } = makeExecutor()
    const result = await execute('Bash', { command: 'pwd', cwd: sub })
    expect(result.content.trim()).toBe(fs.realpathSync(sub))
  })

  it('rejects a cwd outside the sandbox', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-outside-'))
    try {
      const { execute } = makeExecutor()
      const result = await execute('Bash', { command: 'pwd', cwd: outside })
      expect(result.error).toMatch(/sandbox/)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('requires a command', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Bash', {})
    expect(result.error).toMatch(/command is required/)
  })
})

describe('local-llm tools: Grep', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(tmpDir, 'one.ts'), 'export function foo() {}\nexport const bar = 1\n')
    fs.writeFileSync(path.join(tmpDir, 'two.ts'), 'export function baz() {}\n')
    fs.mkdirSync(path.join(tmpDir, 'sub'))
    fs.writeFileSync(path.join(tmpDir, 'sub', 'three.ts'), 'export function foo() { return 2 }\n')
  })

  it('files_with_matches mode returns matching file paths', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Grep', { pattern: 'function foo', path: tmpDir })
    expect(result.error).toBeUndefined()
    expect(result.content).toContain('one.ts')
    expect(result.content).toContain(path.join('sub', 'three.ts'))
    expect(result.content).not.toContain('two.ts')
  })

  it('content mode includes line numbers', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Grep', { pattern: 'export const bar', path: tmpDir, output_mode: 'content' })
    expect(result.content).toMatch(/one\.ts:2:export const bar/)
  })

  it('is not an error when there are no matches', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Grep', { pattern: 'zzz_nonexistent_zzz', path: tmpDir })
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('No matches found')
  })

  it('-i makes the search case-insensitive', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Grep', { pattern: 'FUNCTION FOO', path: tmpDir, '-i': true })
    expect(result.content).toContain('one.ts')
  })
})

describe('local-llm tools: Glob', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(tmpDir, 'a.ts'), '')
    fs.writeFileSync(path.join(tmpDir, 'b.js'), '')
    fs.mkdirSync(path.join(tmpDir, 'src'))
    fs.writeFileSync(path.join(tmpDir, 'src', 'c.ts'), '')
    fs.mkdirSync(path.join(tmpDir, 'src', 'nested'))
    fs.writeFileSync(path.join(tmpDir, 'src', 'nested', 'd.ts'), '')
  })

  it('matches a simple extension glob non-recursively when no ** is used', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Glob', { pattern: '*.ts', path: tmpDir })
    expect(result.content).toContain('a.ts')
    expect(result.content).not.toContain('c.ts')
  })

  it('** matches across directories', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Glob', { pattern: '**/*.ts', path: tmpDir })
    expect(result.content).toContain('a.ts')
    expect(result.content).toContain(path.join('src', 'c.ts'))
    expect(result.content).toContain(path.join('src', 'nested', 'd.ts'))
    expect(result.content).not.toContain('b.js')
  })

  it('scoped glob matches only within the given subdirectory', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Glob', { pattern: 'src/**/*.ts', path: tmpDir })
    expect(result.content).toContain(path.join('src', 'c.ts'))
    expect(result.content).not.toMatch(/(^|\/)a\.ts/)
  })

  it('sorts results by modification time, most recent first', async () => {
    const { execute } = makeExecutor()
    const older = path.join(tmpDir, 'older.ts')
    const newer = path.join(tmpDir, 'newer.ts')
    fs.writeFileSync(older, '')
    fs.utimesSync(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    fs.writeFileSync(newer, '')
    const result = await execute('Glob', { pattern: '*.ts', path: tmpDir })
    const lines = result.content.split('\n')
    expect(lines.indexOf(newer)).toBeLessThan(lines.indexOf(older))
  })

  it('returns a friendly message when nothing matches', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Glob', { pattern: '*.nonexistent', path: tmpDir })
    expect(result.content).toBe('No files matched')
  })
})

describe('local-llm tools: LS', () => {
  it('lists files and directories with type markers', async () => {
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'hi')
    fs.mkdirSync(path.join(tmpDir, 'folder'))
    const { execute } = makeExecutor()
    const result = await execute('LS', { path: tmpDir })
    expect(result.content).toMatch(/file\s+.*file\.txt/)
    expect(result.content).toMatch(/dir\s+.*folder\//)
  })

  it('respects ignore glob patterns', async () => {
    fs.writeFileSync(path.join(tmpDir, 'keep.txt'), '')
    fs.writeFileSync(path.join(tmpDir, 'skip.log'), '')
    const { execute } = makeExecutor()
    const result = await execute('LS', { path: tmpDir, ignore: ['*.log'] })
    expect(result.content).toContain('keep.txt')
    expect(result.content).not.toContain('skip.log')
  })

  it('defaults to the session cwd when no path is given', async () => {
    fs.writeFileSync(path.join(tmpDir, 'only.txt'), '')
    const { execute } = makeExecutor()
    const result = await execute('LS', {})
    expect(result.content).toContain('only.txt')
  })

  it('errors on a non-directory path', async () => {
    const file = path.join(tmpDir, 'f.txt')
    fs.writeFileSync(file, '')
    const { execute } = makeExecutor()
    const result = await execute('LS', { path: file })
    expect(result.error).toMatch(/Not a directory/)
  })
})

describe('local-llm tools: unknown tool', () => {
  it('returns an error instead of throwing', async () => {
    const { execute } = makeExecutor()
    const result = await execute('DoesNotExist', {})
    expect(result.error).toMatch(/Unknown tool/)
  })
})

/** A file written and Read, so Edit accepts it. */
async function readyFile(name: string, text: string, overrides: Partial<ToolExecutorConfig> = {}) {
  const file = path.join(tmpDir, name)
  fs.writeFileSync(file, text)
  const exec = makeExecutor(overrides)
  await exec.execute('Read', { file_path: file })
  return { file, execute: exec.execute }
}

describe('local-llm tools: Edit match tiers', () => {
  it('matches straight quotes and hyphens against curly quotes and dashes, and keeps the rest of the file', async () => {
    const text = 'intro\nconst msg = “hello — world” // note\noutro\n'
    const { file, execute } = await readyFile('q.ts', text)
    const result = await execute('Edit', {
      file_path: file,
      old_string: 'const msg = "hello - world" // note',
      new_string: 'const msg = "bye"'
    })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('intro\nconst msg = "bye"\noutro\n')
    expect(result.content).toMatch(/Unicode/)
  })

  it('matches lines whose trailing whitespace differs, and replaces the real lines', async () => {
    const text = 'a\n  if (x) {   \n    run()\t\n  }\nz\n'
    const { file, execute } = await readyFile('t.ts', text)
    const result = await execute('Edit', {
      file_path: file,
      old_string: '  if (x) {\n    run()\n  }',
      new_string: '  if (y) {\n    stop()\n  }'
    })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('a\n  if (y) {\n    stop()\n  }\nz\n')
    expect(result.content).toMatch(/trailing whitespace/)
  })

  it('keeps CRLF line endings when a relaxed tier matches', async () => {
    const text = 'one\r\ntwo \r\nthree\r\n'
    const { file, execute } = await readyFile('crlf.txt', text)
    const result = await execute('Edit', { file_path: file, old_string: 'one\ntwo', new_string: 'uno\ndos' })
    expect(result.error).toBeUndefined()
    expect(fs.readFileSync(file, 'utf-8')).toBe('uno\r\ndos\r\nthree\r\n')
  })

  it('never ignores indentation', async () => {
    const { file, execute } = await readyFile('i.py', 'def f():\n    return 1\n')
    const result = await execute('Edit', { file_path: file, old_string: 'return 1\n', new_string: 'return 2\n' })
    // "return 1\n" is an exact substring, so this one must apply; a dedented whole-line block must not.
    expect(result.error).toBeUndefined()
    const miss = await execute('Edit', { file_path: file, old_string: 'def f():\nreturn 2', new_string: 'x' })
    expect(miss.error).toMatch(/not found/)
    expect(fs.readFileSync(file, 'utf-8')).toBe('def f():\n    return 2\n')
  })

  it('refuses a relaxed match that hits more than one place, and names the count and lines', async () => {
    const { file, execute } = await readyFile('m.txt', 'x = “a”\ny\nx = “a”\n')
    const result = await execute('Edit', { file_path: file, old_string: 'x = "a"', new_string: 'x = "b"' })
    expect(result.error).toMatch(/found 2 times/)
    expect(result.error).toMatch(/lines 1, 3/)
    expect(result.error).toMatch(/replace_all/)
    expect(fs.readFileSync(file, 'utf-8')).toBe('x = “a”\ny\nx = “a”\n')
  })

  it('returns a numbered snippet of the changed region', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const { file, execute } = await readyFile('s.txt', lines.join('\n'))
    const result = await execute('Edit', { file_path: file, old_string: 'line 15', new_string: 'LINE FIFTEEN' })
    expect(result.content).toContain('    15\tLINE FIFTEEN')
    expect(result.content).toContain('    12\tline 12')
    expect(result.content).toContain('    18\tline 18')
    expect(result.content).not.toContain('line 5\n')
  })
})

describe('local-llm tools: Edit miss hints', () => {
  it('shows the closest numbered lines when old_string differs inside a line', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`)
    lines[19] = 'function total(items) {'
    lines[20] = '  return items.reduce((a, b) => a + b, 0)'
    lines[21] = '}'
    const { file, execute } = await readyFile('h.js', lines.join('\n'))
    const result = await execute('Edit', {
      file_path: file,
      old_string: 'function total(items) {\n  return items.reduce((a, b) => a + b)\n}',
      new_string: 'function total(xs) {}'
    })
    expect(result.error).toMatch(/not found/)
    expect(result.error).toMatch(/closest lines/)
    expect(result.error).toContain('    21\t  return items.reduce((a, b) => a + b, 0)')
    expect(result.error).not.toContain('row 1\n')
    const shown = (result.error ?? '').split('\n').filter((l) => /^\s+\d+\t/.test(l))
    expect(shown.length).toBeLessThanOrEqual(12)
  })

  it('says the edit may already be applied when new_string is already in the file', async () => {
    const { file, execute } = await readyFile('done.ts', 'export const answer = computeAnswer(42)\n')
    const result = await execute('Edit', {
      file_path: file,
      old_string: 'export const answer = 42',
      new_string: 'export const answer = computeAnswer(42)'
    })
    expect(result.error).toMatch(/already be applied/)
  })
})

describe('local-llm tools: Edit edits[]', () => {
  it('applies several replacements matched against the original file', async () => {
    const { file, execute } = await readyFile('multi.txt', 'alpha\nbeta\ngamma\n')
    const result = await execute('Edit', {
      file_path: file,
      edits: [
        { old_string: 'alpha', new_string: 'beta' },
        { old_string: 'beta', new_string: 'BETA' }
      ]
    })
    expect(result.error).toBeUndefined()
    // The second edit matches the original "beta", not the text the first edit wrote.
    expect(fs.readFileSync(file, 'utf-8')).toBe('beta\nBETA\ngamma\n')
    expect(result.content).toMatch(/2 replacements/)
  })

  it('applies nothing when one edit misses, and names it', async () => {
    const { file, execute } = await readyFile('multi2.txt', 'alpha\nbeta\n')
    const result = await execute('Edit', {
      file_path: file,
      edits: [
        { old_string: 'alpha', new_string: 'A' },
        { old_string: 'nope', new_string: 'B' }
      ]
    })
    expect(result.error).toMatch(/edits\[1\]/)
    expect(result.error).toMatch(/No edits were applied/)
    expect(fs.readFileSync(file, 'utf-8')).toBe('alpha\nbeta\n')
  })

  it('refuses overlapping edits', async () => {
    const { file, execute } = await readyFile('multi3.txt', 'alpha beta\n')
    const result = await execute('Edit', {
      file_path: file,
      edits: [
        { old_string: 'alpha beta', new_string: 'x' },
        { old_string: 'beta', new_string: 'y' }
      ]
    })
    expect(result.error).toMatch(/overlap/)
    expect(fs.readFileSync(file, 'utf-8')).toBe('alpha beta\n')
  })
})

describe('local-llm tools: large Bash output', () => {
  it('saves the full output to the spill dir and returns the head, the tail and the path', async () => {
    const spillDir = path.join(tmpDir, 'spill')
    const { execute } = makeExecutor({ spillDir })
    const result = await execute('Bash', { command: 'seq 1 20000' })
    expect(result.error).toBeUndefined()
    expect(result.content.length).toBeLessThan(12_000)
    expect(result.content.startsWith('1\n2\n3\n')).toBe(true)
    expect(result.content).toContain('\n19999\n20000')
    expect(result.content).toMatch(/characters elided/)
    const m = result.content.match(/Full output saved to (\S+)\. Use Grep or Read with offset to see more\./)
    expect(m).not.toBeNull()
    const saved = m![1]
    expect(saved.startsWith(spillDir + path.sep)).toBe(true)
    expect(fs.readFileSync(saved, 'utf-8').trim().split('\n')).toHaveLength(20000)
  })

  it('lets Read and Grep open the spill file even outside the allowed directories', async () => {
    const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-spill-'))
    try {
      const { execute } = makeExecutor({ spillDir })
      const result = await execute('Bash', { command: 'seq 1 20000' })
      const saved = result.content.match(/Full output saved to (\S+)\./)![1]
      const read = await execute('Read', { file_path: saved, offset: 9999, limit: 2 })
      expect(read.error).toBeUndefined()
      expect(read.content).toContain('10000\t10000')
      const grep = await execute('Grep', { pattern: '^15000$', path: saved, output_mode: 'content' })
      expect(grep.content).toContain('15000')
      // Writing there stays refused.
      const write = await execute('Write', { file_path: path.join(spillDir, 'x.txt'), content: 'x' })
      expect(write.error).toMatch(/sandbox/)
    } finally {
      fs.rmSync(spillDir, { recursive: true, force: true })
    }
  })

  it('keeps only the newest spill files of a session', async () => {
    const spillDir = path.join(tmpDir, 'spill')
    const { execute } = makeExecutor({ spillDir, maxSpillFiles: 2 })
    for (let i = 0; i < 4; i++) await execute('Bash', { command: 'seq 1 5000' })
    expect(fs.readdirSync(spillDir)).toHaveLength(2)
  })

  it('keeps the head and the tail without a path when no spill dir is set', async () => {
    const { execute } = makeExecutor()
    const result = await execute('Bash', { command: 'seq 1 20000' })
    expect(result.content).toContain('\n20000')
    expect(result.content).not.toMatch(/Full output saved/)
  })
})

describe('local-llm tools: Bash process group', () => {
  it('kills grandchildren on timeout', async () => {
    const marker = path.join(tmpDir, 'grandchild-alive')
    const { execute } = makeExecutor({ bashTimeout: 300 })
    const result = await execute('Bash', { command: `(sleep 1; touch ${marker}) & wait` })
    expect(result.error).toMatch(/timed out/)
    await new Promise((r) => setTimeout(r, 1500))
    expect(fs.existsSync(marker)).toBe(false)
  }, 10_000)

  it('kills the command and its children when the signal aborts', async () => {
    const marker = path.join(tmpDir, 'aborted-alive')
    const { execute } = makeExecutor({ bashTimeout: 10_000 })
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 200)
    const result = await execute('Bash', { command: `(sleep 1; touch ${marker}) & wait` }, controller.signal)
    expect(result.error).toMatch(/aborted/)
    expect(Date.now() - started).toBeLessThan(1000)
    await new Promise((r) => setTimeout(r, 1500))
    expect(fs.existsSync(marker)).toBe(false)
  }, 10_000)
})

describe('local-llm tools: Read refusals', () => {
  it('refuses a binary file', async () => {
    const file = path.join(tmpDir, 'bin.dat')
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
    const { execute } = makeExecutor()
    const result = await execute('Read', { file_path: file })
    expect(result.error).toMatch(/binary/)
  })

  it('refuses a very large file without offset or limit, and reads a part with them', async () => {
    const file = path.join(tmpDir, 'big.txt')
    fs.writeFileSync(file, `${'x'.repeat(99)}\n`.repeat(3000)) // 300 KB
    const { execute } = makeExecutor()
    const whole = await execute('Read', { file_path: file })
    expect(whole.error).toMatch(/offset/)
    const part = await execute('Read', { file_path: file, offset: 10, limit: 5 })
    expect(part.error).toBeUndefined()
    expect(part.content).toContain('    11\t')
  })
})

describe('local-llm tools: Glob and .gitignore', () => {
  it('leaves out files that .gitignore ignores', async () => {
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'dist/\n*.log\n')
    fs.mkdirSync(path.join(tmpDir, 'dist'))
    fs.writeFileSync(path.join(tmpDir, 'dist', 'out.ts'), '')
    fs.writeFileSync(path.join(tmpDir, 'keep.ts'), '')
    fs.writeFileSync(path.join(tmpDir, 'debug.log'), '')
    const { execute } = makeExecutor()
    const ts = await execute('Glob', { pattern: '**/*.ts', path: tmpDir })
    expect(ts.content).toContain('keep.ts')
    expect(ts.content).not.toContain('out.ts')
    const logs = await execute('Glob', { pattern: '*.log', path: tmpDir })
    expect(logs.content).toBe('No files matched')
  })

  it('still lists dotfiles that are not ignored', async () => {
    fs.writeFileSync(path.join(tmpDir, '.env.example'), '')
    const { execute } = makeExecutor()
    const result = await execute('Glob', { pattern: '.env*', path: tmpDir })
    expect(result.content).toContain('.env.example')
  })
})
