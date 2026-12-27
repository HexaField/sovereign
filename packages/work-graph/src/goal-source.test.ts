import { describe, expect, it } from 'vitest'
import { createIntentionReader, type IntentionPorts } from './goal-source.js'

// Every port has read methods only. A write method on a port would be a type error in `IntentionPorts`, and the
// spy below fails the test when the reader calls anything the port does not declare.
function setup() {
  const tasks = new Map<string, { description?: string; updatedAt?: string; key?: string }>()
  const plans = new Map<string, { text: string; at?: string }>()
  const threads = new Map<string, { text: string; at?: string }>()
  const contexts = new Map<string, string>()
  const calls: string[] = []
  const ports: IntentionPorts = {
    tasks: {
      get: async (id) => {
        calls.push(`tasks.get:${id}`)
        return tasks.get(id)
      }
    },
    plans: {
      read: (key) => {
        calls.push(`plans.read:${key}`)
        return plans.get(key)
      }
    },
    threads: {
      firstUserMessage: async (id) => {
        calls.push(`threads.firstUserMessage:${id}`)
        return threads.get(id)
      }
    },
    membranes: {
      renderContext: (id) => {
        calls.push(`membranes.renderContext:${id}`)
        return contexts.get(id) ?? null
      }
    }
  }
  return { reader: createIntentionReader(ports), tasks, plans, threads, contexts, calls }
}

describe('intention reader', () => {
  it('reads a stream task description, trimmed, with its update time', async () => {
    const s = setup()
    s.tasks.set('t1', { description: '\n  Ship the sprocket.\n\n', updatedAt: '2026-12-01T00:00:00.000Z' })
    expect(await s.reader.read({ kind: 'stream', ref: 't1' })).toEqual({
      text: 'Ship the sprocket.',
      source: { kind: 'stream', ref: 't1' },
      at: '2026-12-01T00:00:00.000Z'
    })
  })

  it('has no intention for a stream with no task, no description or a blank one', async () => {
    const s = setup()
    expect(await s.reader.read({ kind: 'stream', ref: 'none' })).toBeUndefined()
    s.tasks.set('t1', {})
    expect(await s.reader.read({ kind: 'stream', ref: 't1' })).toBeUndefined()
    s.tasks.set('t1', { description: '  \n ' })
    expect(await s.reader.read({ kind: 'stream', ref: 't1' })).toBeUndefined()
  })

  it('reads the plan behind a stream that has no description of its own', async () => {
    const s = setup()
    s.tasks.set('t1', { key: 'plan:org/proj/a.md', updatedAt: '2026-12-01T00:00:00.000Z' })
    s.plans.set('plan:org/proj/a.md', {
      text: '# Plan\n\nStatus: plan.\n\n## What\n\nOne thing.\n\n## Why\n\nBecause.',
      at: '2026-12-02T00:00:00.000Z'
    })
    expect(await s.reader.read({ kind: 'stream', ref: 't1' })).toEqual({
      text: 'One thing.',
      source: { kind: 'plan', ref: 'plan:org/proj/a.md' },
      at: '2026-12-02T00:00:00.000Z'
    })
    // The stream's own description wins over its plan.
    s.tasks.set('t1', { key: 'plan:org/proj/a.md', description: 'Mine.' })
    expect((await s.reader.read({ kind: 'stream', ref: 't1' }))?.text).toBe('Mine.')
    // A key that is not a plan's names nothing to read.
    s.tasks.set('t2', { key: 'github:github.com/o/r#1' })
    expect(await s.reader.read({ kind: 'stream', ref: 't2' })).toBeUndefined()
  })

  it('reads the ## What section of a plan that has no Goal section, and the Goal section first', async () => {
    const s = setup()
    s.plans.set('plan:p/w.md', { text: '# P\n\n## What\n\nBuild it.\n\n## Why\n\nx' })
    expect((await s.reader.read({ kind: 'plan', ref: 'plan:p/w.md' }))?.text).toBe('Build it.')
    s.plans.set('plan:p/g.md', { text: '# P\n\n## What\n\nBuild it.\n\n## Goal\n\nShip it.' })
    expect((await s.reader.read({ kind: 'plan', ref: 'plan:p/g.md' }))?.text).toBe('Ship it.')
  })

  it('reads the ## Goal section of a plan', async () => {
    const s = setup()
    s.plans.set('plan:org/proj/a.md', {
      text: '# Plan\n\n## Goal\n\nOne thing.\n\n## Scope\n\nx',
      at: '2026-12-02T00:00:00.000Z'
    })
    expect(await s.reader.read({ kind: 'plan', ref: 'plan:org/proj/a.md' })).toEqual({
      text: 'One thing.',
      source: { kind: 'plan', ref: 'plan:org/proj/a.md' },
      at: '2026-12-02T00:00:00.000Z'
    })
  })

  it('has no intention for a plan without a Goal section or a missing plan', async () => {
    const s = setup()
    s.plans.set('plan:org/proj/a.md', { text: '# Plan\n\n## Scope\n\nx' })
    expect(await s.reader.read({ kind: 'plan', ref: 'plan:org/proj/a.md' })).toBeUndefined()
    expect(await s.reader.read({ kind: 'plan', ref: 'plan:org/proj/missing.md' })).toBeUndefined()
  })

  it('reads the first user message of a thread', async () => {
    const s = setup()
    s.threads.set('th1', { text: ' Build the feed.\n', at: '2026-12-03T00:00:00.000Z' })
    expect(await s.reader.read({ kind: 'thread', ref: 'th1' })).toEqual({
      text: 'Build the feed.',
      source: { kind: 'thread', ref: 'th1' },
      at: '2026-12-03T00:00:00.000Z'
    })
    expect(await s.reader.read({ kind: 'thread', ref: 'empty' })).toBeUndefined()
  })

  it('reads the ## Goal section of a membrane CONTEXT.md, else its first paragraph', async () => {
    const s = setup()
    s.contexts.set('m1', '# Name\n\nIntro.\n\n## Goal\n\nKeep the home running.\n\n## Rules\n\nx')
    expect((await s.reader.read({ kind: 'membrane', ref: 'm1' }))?.text).toBe('Keep the home running.')
    s.contexts.set('m2', '# Name\n\nFirst paragraph\nstill first.\n\nSecond paragraph.')
    expect(await s.reader.read({ kind: 'membrane', ref: 'm2' })).toEqual({
      text: 'First paragraph\nstill first.',
      source: { kind: 'membrane', ref: 'm2' }
    })
  })

  it('has no intention for a membrane with no context or a context of headings only', async () => {
    const s = setup()
    expect(await s.reader.read({ kind: 'membrane', ref: 'none' })).toBeUndefined()
    s.contexts.set('m3', '# Name\n\n## Rules\n')
    expect(await s.reader.read({ kind: 'membrane', ref: 'm3' })).toBeUndefined()
  })

  it('returns the source text as it is: no rewriting inside the text', async () => {
    const s = setup()
    const text = 'Line one.\n\n- item\n- item\n\n**Bold** `code`'
    s.tasks.set('t1', { description: text })
    expect((await s.reader.read({ kind: 'stream', ref: 't1' }))?.text).toBe(text)
  })

  it('reads the source again each time: an edit changes the next read', async () => {
    const s = setup()
    s.tasks.set('t1', { description: 'Old.' })
    s.plans.set('plan:p/a.md', { text: '## Goal\n\nOld.' })
    s.threads.set('th', { text: 'Old.' })
    s.contexts.set('m', '## Goal\n\nOld.')
    const sources = [
      { kind: 'stream', ref: 't1' },
      { kind: 'plan', ref: 'plan:p/a.md' },
      { kind: 'thread', ref: 'th' },
      { kind: 'membrane', ref: 'm' }
    ] as const
    for (const src of sources) expect((await s.reader.read(src))?.text).toBe('Old.')
    s.tasks.set('t1', { description: 'New.' })
    s.plans.set('plan:p/a.md', { text: '## Goal\n\nNew.' })
    s.threads.set('th', { text: 'New.' })
    s.contexts.set('m', '## Goal\n\nNew.')
    for (const src of sources) expect((await s.reader.read(src))?.text).toBe('New.')
  })

  it('calls only the read method of the port for the source kind', async () => {
    const s = setup()
    await s.reader.read({ kind: 'stream', ref: 't1' })
    await s.reader.read({ kind: 'plan', ref: 'p' })
    await s.reader.read({ kind: 'thread', ref: 'th' })
    await s.reader.read({ kind: 'membrane', ref: 'm' })
    expect(s.calls).toEqual([
      'tasks.get:t1',
      'plans.read:p',
      'threads.firstUserMessage:th',
      'membranes.renderContext:m'
    ])
  })
})
