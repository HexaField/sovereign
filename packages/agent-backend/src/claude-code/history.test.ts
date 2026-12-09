import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeClaudeCodeEntry,
  parseClaudeCodeTurns,
  readRecentClaudeCodeMessages,
  latestUsageFromFile,
  usageSinceFromFile
} from './history.js'

describe('claude-code/history', () => {
  describe('normalizeClaudeCodeEntry', () => {
    it('returns null for unknown entries', () => {
      expect(normalizeClaudeCodeEntry({})).toBeNull()
      expect(normalizeClaudeCodeEntry({ type: 'summary' })).toBeNull()
    })

    it('normalizes user entries', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'user',
        message: { role: 'user', content: 'hello' },
        timestamp: '2026-05-24T01:02:03.000Z'
      })
      expect(out).toMatchObject({ role: 'user', content: 'hello' })
      expect(out!.timestamp).toBeGreaterThan(0)
    })

    it('normalizes assistant entries', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' }
      })
      expect(out).toMatchObject({ role: 'assistant', stopReason: 'end_turn' })
    })

    it('emits ⚙️ Compacted system turn for compact_boundary (snake_case legacy)', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 100000, post_tokens: 12000 }
      })
      expect(out?.role).toBe('system')
      expect(out?.content).toMatch(/⚙️ Compacted/)
      expect(out?.content).toMatch(/100,000/)
      expect(out?.content).toMatch(/auto/)
    })

    it('emits a 🪝 hook-output system turn for a hook_success attachment', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'attachment',
        attachment: {
          type: 'hook_success',
          hookName: 'SessionStart:startup',
          hookEvent: 'SessionStart',
          stdout: 'Cozempic: guard active\n',
          stderr: '',
          exitCode: 0
        }
      })
      expect(out?.role).toBe('system')
      expect(out?.content).toContain('🪝 SessionStart · startup')
      expect(out?.content).toContain('Cozempic: guard active')
    })

    it('returns null for a hook_success attachment with empty stdout/stderr', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'attachment',
        attachment: { type: 'hook_success', hookEvent: 'PostToolUse', stdout: '', stderr: '' }
      })
      expect(out).toBeNull()
    })

    it('surfaces stderr when a hook_success has stderr but no stdout', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'attachment',
        attachment: { type: 'hook_success', hookEvent: 'Stop', stdout: '', stderr: 'warn: x' }
      })
      expect(out?.content).toContain('[stderr] warn: x')
    })

    it('emits ⚙️ Compacted with correct trigger from camelCase compactMetadata (SDK shape)', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'system',
        subtype: 'compact_boundary',
        compactMetadata: { trigger: 'manual', preTokens: 24092, postTokens: 2090, durationMs: 44583 }
      })
      expect(out?.role).toBe('system')
      expect(out?.content).toMatch(/24,092 → 2,090 tokens/)
      expect(out?.content).toMatch(/manual/)
    })

    it('drops the SDK rehydration / compact-summary user entry', () => {
      expect(
        normalizeClaudeCodeEntry({
          type: 'user',
          isCompactSummary: true,
          message: { role: 'user', content: 'This session is being continued…' }
        })
      ).toBeNull()
    })

    it('drops transcript-only-visible user entries', () => {
      expect(
        normalizeClaudeCodeEntry({
          type: 'user',
          isVisibleInTranscriptOnly: true,
          message: { role: 'user', content: 'internal marker' }
        })
      ).toBeNull()
    })

    it('drops slash-command synthetics (`<command-name>/compact</command-name>` etc.)', () => {
      for (const c of [
        '<local-command-caveat>Caveat: …</local-command-caveat>',
        '<command-name>/compact</command-name>\n<command-args></command-args>',
        '<local-command-stdout>some hook output</local-command-stdout>'
      ]) {
        expect(normalizeClaudeCodeEntry({ type: 'user', message: { role: 'user', content: c } })).toBeNull()
      }
    })

    it('drops isMeta user entries the CLI injects (an image size note)', () => {
      expect(
        normalizeClaudeCodeEntry({
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content: [{ type: 'text', text: '[Image: original 1080x2400, displayed at 900x2000]' }]
          },
          timestamp: '2026-12-09T00:00:00.000Z'
        })
      ).toBeNull()
    })

    it('drops isMeta user entries tied to a tool call (skill loads)', () => {
      expect(
        normalizeClaudeCodeEntry({
          type: 'user',
          isMeta: true,
          sourceToolUseID: 'toolu_01SkillLoad',
          turnCompanion: true,
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Base directory for this skill: /srv/skills/ops\n\n# Ops\nDo the thing.'
              }
            ]
          },
          timestamp: '2026-12-09T00:00:00.000Z'
        })
      ).toBeNull()
    })

    it('does NOT drop a legitimate user message that happens to mention slash commands', () => {
      const out = normalizeClaudeCodeEntry({
        type: 'user',
        message: { role: 'user', content: 'How do I use the /compact command?' }
      })
      expect(out).toMatchObject({ role: 'user' })
    })
  })

  describe('parseClaudeCodeTurns', () => {
    it('classifies a [Cron: …] user turn as a cron-fired system card', () => {
      const turns = parseClaudeCodeTurns([
        { role: 'user', content: '[Cron: hello @ 2026-06-01T09:00:00Z] do the thing', timestamp: 1 }
      ])
      expect(turns).toHaveLength(1)
      const t = turns[0]
      expect(t.role).toBe('system')
      expect(t.content).toBe('do the thing')
      expect(t.kind?.variant).toBe('cron-fired')
      expect(t.kind?.label).toBe('Cron: hello')
      expect(t.kind?.firedAt).toBe(Date.UTC(2026, 5, 1, 9, 0, 0))
    })

    it('keeps assistant turns intact', () => {
      const turns = parseClaudeCodeTurns([
        { role: 'user', content: 'go', timestamp: 1 },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 2 }
      ])
      expect(turns.map((t) => t.role)).toEqual(['user', 'assistant'])
      expect(turns[1].content).toBe('done')
    })
  })

  describe('readRecentClaudeCodeMessages + latestUsageFromFile', () => {
    let dir: string
    let file: string

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sov-cc-hist-'))
      file = join(dir, 'session.jsonl')
    })

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('reads valid lines and skips malformed ones', async () => {
      writeFileSync(
        file,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'a' } }),
          'not-json',
          JSON.stringify({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] }
          })
        ].join('\n') + '\n'
      )
      const { messages: msgs } = await readRecentClaudeCodeMessages(file, Infinity)
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    })

    it('latestUsageFromFile returns only the last turn (not cumulative)', async () => {
      writeFileSync(
        file,
        [
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'x' }],
              usage: {
                input_tokens: 1000,
                output_tokens: 50,
                cache_read_input_tokens: 500,
                cache_creation_input_tokens: 200
              }
            },
            total_cost_usd: 0.01
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'y' }],
              usage: {
                input_tokens: 2000,
                output_tokens: 80,
                cache_read_input_tokens: 800,
                cache_creation_input_tokens: 100
              }
            },
            total_cost_usd: 0.05
          })
        ].join('\n') + '\n'
      )
      const latest = await latestUsageFromFile(file)
      // Must equal the LAST entry, not the sum.
      expect(latest.inputTokens).toBe(2000)
      expect(latest.outputTokens).toBe(80)
      expect(latest.cacheRead).toBe(800)
      expect(latest.cacheWrite).toBe(100)
    })

    it('latestUsageFromFile returns zeros for a missing file', async () => {
      const latest = await latestUsageFromFile('/nonexistent/session.jsonl')
      expect(latest.inputTokens).toBe(0)
      expect(latest.outputTokens).toBe(0)
      expect(latest.cacheRead).toBe(0)
      expect(latest.cacheWrite).toBe(0)
    })

    it('a skill load between tool_result and the reply stays out of the turns', async () => {
      const t = (s: string) => `2026-12-09T00:00:0${s}.000Z`
      writeFileSync(
        file,
        [
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: 'run the ops skill' },
            timestamp: t('1')
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'ops' } }]
            },
            timestamp: t('2')
          }),
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Skill loaded' }]
            },
            timestamp: t('3')
          }),
          JSON.stringify({
            type: 'user',
            isMeta: true,
            sourceToolUseID: 'toolu_1',
            turnCompanion: true,
            message: {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Base directory for this skill: /srv/skills/ops\n\n# Ops\nDo the thing.'
                }
              ]
            },
            timestamp: t('4')
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Done — followed the skill.' }]
            },
            timestamp: t('5')
          })
        ].join('\n') + '\n'
      )
      const { messages } = await readRecentClaudeCodeMessages(file, Infinity)
      const turns = parseClaudeCodeTurns(messages)
      expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant'])
      expect(turns[0].content).toBe('run the ops skill')
      expect(turns[1].content).toBe('Done — followed the skill.')
      expect(turns[1].workItems.map((w) => w.type)).toEqual(['tool_call', 'tool_result'])
    })

    it('latestUsageFromFile skips entries without usage (user messages)', async () => {
      writeFileSync(
        file,
        [
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'a' }],
              usage: { input_tokens: 5000, output_tokens: 100 }
            }
          }),
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: 'follow-up' }
          })
        ].join('\n') + '\n'
      )
      const latest = await latestUsageFromFile(file)
      // User entries have no usage — latest stays at the assistant entry.
      expect(latest.inputTokens).toBe(5000)
      expect(latest.outputTokens).toBe(100)
    })
  })
})

describe('usageSinceFromFile', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-usage-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('sums API calls since a time, once per message id', async () => {
    const file = join(dir, 's.jsonl')
    const line = (ts: string, id: string, usage: Record<string, number>) =>
      JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, role: 'assistant', content: [], usage } })
    writeFileSync(
      file,
      [
        line('2026-10-16T08:00:00.000Z', 'm0', { input_tokens: 999, output_tokens: 9 }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-10-16T08:30:00.000Z',
          message: { role: 'user', content: 'go' }
        }),
        line('2026-10-16T08:30:01.000Z', 'm1', {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20
        }),
        // The same message's second content block repeats its usage.
        line('2026-10-16T08:30:01.000Z', 'm1', {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20
        }),
        line('2026-10-16T08:30:05.000Z', 'm2', { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 120 }),
        'not json'
      ].join('\n') + '\n'
    )
    expect(await usageSinceFromFile(file, Date.parse('2026-10-16T08:30:00.000Z'))).toEqual({
      inputTokens: 13,
      outputTokens: 45,
      cacheRead: 220,
      cacheWrite: 20,
      calls: 2,
      // m0 is before the run and never the baseline. m1, the run's first call: its output, 5; m2: 163 − 135.
      added: 33
    })
    expect((await usageSinceFromFile(join(dir, 'missing.jsonl'), 0)).calls).toBe(0)
  })

  const call = (ts: string, id: string, usage: Record<string, number>) =>
    JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, role: 'assistant', content: [], usage } })

  it('counts what the calls add to the context, not a cold cache rewriting what was there', async () => {
    const file = join(dir, 's.jsonl')
    writeFileSync(
      file,
      [
        // Before the run: a 235,802-token context, served from the cache.
        call('2026-10-26T09:00:00.000Z', 'm0', {
          input_tokens: 2,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 235_000,
          output_tokens: 300
        }),
        // Hours later the cache is cold: the first call writes the whole prompt again.
        call('2026-10-26T21:30:07.000Z', 'm1', {
          input_tokens: 2,
          cache_creation_input_tokens: 236_000,
          cache_read_input_tokens: 0,
          output_tokens: 700
        }),
        call('2026-10-26T21:30:18.000Z', 'm2', {
          input_tokens: 2,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 236_002,
          output_tokens: 400
        })
      ].join('\n') + '\n'
    )
    const u = await usageSinceFromFile(file, Date.parse('2026-10-26T21:30:00.000Z'))
    expect(u.cacheWrite).toBe(237_000)
    // m1, the run's first call: its output, 700; m2: 237,404 − 236,702 = 702.
    expect(u.added).toBe(1402)
  })

  it("counts only the first call's output when the file holds nothing before the run (a recycled or fresh session)", async () => {
    const file = join(dir, 's.jsonl')
    writeFileSync(
      file,
      [
        // After a recycle the file starts here: the run's first call carries the whole 456k context.
        call('2026-10-30T06:30:20.000Z', 'm1', {
          input_tokens: 2,
          cache_creation_input_tokens: 450_530,
          cache_read_input_tokens: 0,
          output_tokens: 5826
        }),
        call('2026-10-30T06:30:40.000Z', 'm2', {
          input_tokens: 2,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 456_356,
          output_tokens: 600
        })
      ].join('\n') + '\n'
    )
    // m1: its output, 5,826; m2: 457,958 − 456,358 = 1,600.
    expect((await usageSinceFromFile(file, Date.parse('2026-10-30T06:30:00.000Z'))).added).toBe(7426)
  })

  it('adds nothing for a compaction inside the run, then counts growth again', async () => {
    const file = join(dir, 's.jsonl')
    writeFileSync(
      file,
      [
        call('2026-10-26T21:30:01.000Z', 'm1', { input_tokens: 1000, output_tokens: 100 }),
        // A compaction shrinks the context: nothing added.
        call('2026-10-26T21:31:00.000Z', 'm2', { input_tokens: 300, output_tokens: 50 }),
        call('2026-10-26T21:31:10.000Z', 'm3', { input_tokens: 500, output_tokens: 20 })
      ].join('\n') + '\n'
    )
    // m1: its output, 100; m2: below 1100; m3: 520 − 350.
    expect((await usageSinceFromFile(file, 0)).added).toBe(270)
  })

  it('reads back only to the first call before the run, and leaves the event loop free', async () => {
    const file = join(dir, 's.jsonl')
    const pad = { type: 'user', message: { role: 'user', content: 'x'.repeat(1_000) } }
    const old = Array.from({ length: 4_000 }, (_, i) => [
      call('2026-10-26T09:00:00.000Z', `old${i}`, { input_tokens: 1, output_tokens: 1 }),
      JSON.stringify(pad)
    ]).flat()
    writeFileSync(file, [...old, call('2026-10-26T21:30:00.000Z', 'm1', { output_tokens: 7 })].join('\n') + '\n')
    let bytes = 0
    const open = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>
      handle.read = (async (...a: unknown[]) => {
        const result = await read(...a)
        bytes += result.bytesRead
        return result
      }) as unknown as typeof handle.read
      return handle
    })
    let ran = false
    setImmediate(() => (ran = true))
    const u = await usageSinceFromFile(file, Date.parse('2026-10-26T21:00:00.000Z'))
    spy.mockRestore()
    expect(u).toMatchObject({ calls: 1, outputTokens: 7, added: 7 })
    expect(ran).toBe(true)
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(fs.statSync(file).size / 4)
  })
})
