import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { MAX_TRACE_FILES, readTraceFile, saveTrace } from './trace.js'

describe('trace files', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sov-trace-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps the newest 20 traces and leaves other files', async () => {
    const dir = join(root, 'traces')
    mkdirSync(dir)
    writeFileSync(join(dir, 'notes.txt'), 'keep')
    const saved: string[] = []
    for (let i = 0; i < MAX_TRACE_FILES + 3; i++) {
      saved.push(await saveTrace(dir, {}, []))
      // File names carry the time to the millisecond.
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    const left = readdirSync(dir)
    expect(left).toHaveLength(MAX_TRACE_FILES + 1)
    expect(left).toContain('notes.txt')
    expect(saved.slice(3).every((file) => left.includes(file.slice(dir.length + 1)))).toBe(true)
  })

  it('analyze reads plain and gzipped traces under the allowed directories only', async () => {
    const uploads = join(root, 'uploads')
    mkdirSync(uploads)
    const trace = JSON.stringify({ traceEvents: [{ name: 'x' }] })
    writeFileSync(join(uploads, 'a.json'), trace)
    writeFileSync(join(uploads, 'b.json.gz'), gzipSync(trace))
    writeFileSync(join(uploads, 'c.json'), '{"nothing":1}')
    writeFileSync(join(root, 'secret.json'), trace)
    symlinkSync(join(root, 'secret.json'), join(uploads, 'link.json'))
    const roots = [uploads, join(root, 'no-such-traces')]

    expect((await readTraceFile(join(uploads, 'a.json'), roots)).events).toEqual([{ name: 'x' }])
    expect((await readTraceFile(join(uploads, 'b.json.gz'), roots)).events).toEqual([{ name: 'x' }])
    await expect(readTraceFile(join(uploads, 'c.json'), roots)).rejects.toThrow(/not a Chrome trace/)
    for (const outside of [join(root, 'secret.json'), join(uploads, '..', 'secret.json'), join(uploads, 'link.json')]) {
      await expect(readTraceFile(outside, roots)).rejects.toThrow(/only existing files under/)
    }
  })
})
