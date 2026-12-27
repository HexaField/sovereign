// The engine must not know any one site. This test reads the engine's sources (not the tests) and fails on words that
// belong to a real place or a fixed kind of site.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = import.meta.dirname

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'testing' ? [] : sources(p)
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : []
  })
}

const FORBIDDEN = [
  /farm/i,
  /sketchup/i,
  /veranda/i,
  /terrace/i,
  /retaining/i,
  /samsung/i,
  /walkway/i,
  /downpipe/i,
  /\b2026\d{4}_\d{6}\b/,
  /\bposts?\b/i,
  /\bbeds?\b/i,
  /\bmillimet(re|er)s?\b.*\bfixed\b/i
]

describe('engine guard', () => {
  it('finds the engine sources', () => {
    expect(sources(SRC).length).toBeGreaterThan(8)
  })

  it('names no farm, tool, device or site-specific thing in the engine sources', () => {
    const hits: string[] = []
    for (const file of sources(SRC)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const re of FORBIDDEN)
            if (re.test(line)) hits.push(`${file.slice(SRC.length + 1)}:${i + 1} ${re} ${line.trim()}`)
        })
    }
    expect(hits).toEqual([])
  })
})
