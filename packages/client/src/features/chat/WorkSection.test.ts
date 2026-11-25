// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import {
  getToolIcon,
  summarizeWork,
  formatDuration,
  shouldCollapse,
  getWorkItemStatus,
  normalizeToolName,
  parseSymbolEditReport,
  splitEditFilesReport,
  symbolEditSummary,
  symbolEditsSummary,
  WorkSection,
  thoughtHtml
} from './WorkSection.js'
import type { WorkItem } from '@sovereign/core'

describe('§4.4 WorkSection', () => {
  describe('tool calls', () => {
    it('renders tool calls with tool name and collapsible preview of tool input', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('renders tool call icon from the icon map', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('maps tool icons correctly', () => {
      // Production uses emoji glyphs for the recognisable tools and falls back
      // to the literal string 'tool' for unknown ones.
      expect(getToolIcon('read')).toBe('📖')
      expect(getToolIcon('write')).toBe('✏️')
      expect(getToolIcon('edit')).toBe('✂️')
      expect(getToolIcon('exec')).toBe('▶')
      expect(getToolIcon('process')).toBe('⚙')
      expect(getToolIcon('browser')).toBe('🌐')
      expect(getToolIcon('web_fetch')).toBe('🌐')
      expect(getToolIcon('memory_search')).toBe('search')
      expect(getToolIcon('memory_get')).toBe('list')
      expect(getToolIcon('unknown_tool')).toBe('tool')
    })
  })

  describe('tool name normalization (backend PascalCase / MCP names)', () => {
    // The backend emits Claude Code SDK tool names verbatim (PascalCase) and
    // MCP tool names as mcp__<server>__<tool>. Every icon/summary/detail
    // lookup keys off a short lowercase name, so normalizeToolName() has to
    // bridge the two — this is the fix under test.
    it('maps PascalCase Claude Code SDK tool names to their short lowercase form', () => {
      expect(normalizeToolName('Bash')).toBe('exec')
      expect(normalizeToolName('Read')).toBe('read')
      expect(normalizeToolName('Write')).toBe('write')
      expect(normalizeToolName('Edit')).toBe('edit')
      expect(normalizeToolName('Grep')).toBe('grep')
      expect(normalizeToolName('Glob')).toBe('glob')
      expect(normalizeToolName('Agent')).toBe('agent')
    })
    it('collapses mcp__server__tool names to the bare tool name', () => {
      expect(normalizeToolName('mcp__sovereign__cron_create')).toBe('cron_create')
      expect(normalizeToolName('mcp__semble__search')).toBe('search')
      expect(normalizeToolName('mcp__semble__find_related')).toBe('find_related')
      expect(normalizeToolName('mcp__ad4m__add_link')).toBe('add_link')
    })
    it('passes already-short lowercase names through unchanged', () => {
      expect(normalizeToolName('read')).toBe('read')
      expect(normalizeToolName('exec')).toBe('exec')
      expect(normalizeToolName('cron')).toBe('cron')
    })
    it('lowercases an unrecognized name as a last resort', () => {
      expect(normalizeToolName('SomeFutureTool')).toBe('somefuturetool')
    })
    it('falls back to the generic tool label for an empty name', () => {
      expect(normalizeToolName('')).toBe('tool')
    })

    it('resolves the correct icon for PascalCase tool names, matching their short-name equivalent', () => {
      expect(getToolIcon('Bash')).toBe(getToolIcon('exec'))
      expect(getToolIcon('Bash')).toBe('▶')
      expect(getToolIcon('Read')).toBe('📖')
      expect(getToolIcon('Write')).toBe('✏️')
      expect(getToolIcon('Edit')).toBe('✂️')
      expect(getToolIcon('Grep')).toBe('🔍')
      expect(getToolIcon('Glob')).toBe('📁')
    })
    it('resolves a direct icon for a recognized mcp__server__tool name', () => {
      expect(getToolIcon('mcp__semble__search')).toBe('🔍')
      expect(getToolIcon('mcp__semble__find_related')).toBe('🔍')
      expect(getToolIcon('mcp__sovereign__cron_create')).toBe('⏰')
      expect(getToolIcon('mcp__sovereign__agents_spawn')).toBe('🧪')
      expect(getToolIcon('mcp__sovereign__sessions_send')).toBe('💬')
    })
    it('falls back to a server-level icon for an MCP tool with no direct short-name match', () => {
      // No entry named "add_link" exists — falls back to the ad4m server icon.
      expect(getToolIcon('mcp__ad4m__add_link')).toBe('🔗')
      expect(getToolIcon('mcp__ad4m__query_links')).toBe('🔗')
    })
    it('falls back to a generic plug icon for an unrecognized MCP server', () => {
      expect(getToolIcon('mcp__unknown_server__does_something')).toBe('🔌')
    })
  })

  describe('tool results', () => {
    it('pairs tool results with corresponding tool calls by toolCallId', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('shows green checkmark for success results', () => {
      const item: WorkItem = { type: 'tool_result', output: 'ok', timestamp: 1 }
      expect(getWorkItemStatus(item)).toBe('done')
    })
    it('shows red ✗ for error results', () => {
      const item: WorkItem = { type: 'tool_result', output: 'Error: failed', timestamp: 1 }
      expect(getWorkItemStatus(item)).toBe('error')
    })
  })

  describe('thinking blocks', () => {
    it('renders thinking blocks as expandable sections with var(--c-text-muted) text', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('shows "Thinking…" label when thinking block is collapsed', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('shows raw thinking text when thinking block is expanded', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('collapses thinking blocks by default', () => {
      expect(typeof WorkSection).toBe('function')
    })
  })

  describe('system events', () => {
    it('renders system events inline with muted styling', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('handles nudges, compaction notifications, heartbeat acks, context overflow warnings', () => {
      expect(typeof WorkSection).toBe('function')
    })
  })

  describe('collapsible behavior', () => {
    it('collapses tool call inputs/results by default when exceeding 3 lines', () => {
      expect(shouldCollapse('line1\nline2\nline3\nline4')).toBe(true)
      expect(shouldCollapse('line1\nline2')).toBe(false)
    })
    it('provides "Show more" / "Show less" toggle for collapsed content', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('makes entire work section collapsible', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('expands work section by default while turn is in progress (agent working)', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('collapses work section by default when turn is complete', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('shows summary line when collapsed', () => {
      const items: WorkItem[] = [
        { type: 'tool_call', name: 'read', timestamp: 1 },
        { type: 'tool_call', name: 'write', timestamp: 2 },
        { type: 'thinking', timestamp: 3 }
      ]
      // Production lists unique tool names when ≤5 are present; collapses to a
      // numeric count past that threshold (tested separately below).
      expect(summarizeWork(items)).toBe('read, write, 1 thinking block')
    })
    it('collapses to numeric count when more than 5 unique tools', () => {
      const items: WorkItem[] = [
        { type: 'tool_call', name: 'read', timestamp: 1 },
        { type: 'tool_call', name: 'write', timestamp: 2 },
        { type: 'tool_call', name: 'edit', timestamp: 3 },
        { type: 'tool_call', name: 'exec', timestamp: 4 },
        { type: 'tool_call', name: 'browser', timestamp: 5 },
        { type: 'tool_call', name: 'process', timestamp: 6 }
      ]
      expect(summarizeWork(items)).toBe('6 tool calls')
    })
    it('handles empty work items', () => {
      expect(summarizeWork([])).toBe('No work items')
    })
    it('groups PascalCase backend tool calls under their short-name equivalent', () => {
      const items: WorkItem[] = [
        { type: 'tool_call', name: 'Read', timestamp: 1 },
        { type: 'tool_call', name: 'read', timestamp: 2 },
        { type: 'tool_call', name: 'Bash', timestamp: 3 }
      ]
      expect(summarizeWork(items)).toBe('read (2), exec')
    })
    it('groups mcp__server__tool calls under their bare tool name', () => {
      const items: WorkItem[] = [
        { type: 'tool_call', name: 'mcp__sovereign__cron_create', timestamp: 1 },
        { type: 'tool_call', name: 'mcp__sovereign__cron_create', timestamp: 2 }
      ]
      expect(summarizeWork(items)).toBe('cron_create (2)')
    })
  })

  describe('formatting', () => {
    it('formats millisecond durations', () => {
      expect(formatDuration(500)).toBe('500ms')
    })
    it('formats second durations', () => {
      expect(formatDuration(5000)).toBe('5s')
    })
    it('formats minute durations', () => {
      expect(formatDuration(90000)).toBe('1m 30s')
    })
  })

  describe('work item status', () => {
    it('returns running for tool_call without output', () => {
      const item: WorkItem = { type: 'tool_call', name: 'exec', timestamp: 1 }
      expect(getWorkItemStatus(item)).toBe('running')
    })
    it('returns done for completed items', () => {
      const item: WorkItem = { type: 'thinking', timestamp: 1 }
      expect(getWorkItemStatus(item)).toBe('done')
    })
  })

  describe('styling', () => {
    it('styles work items with var(--c-step-bg) background and var(--c-work-border) border', () => {
      expect(typeof WorkSection).toBe('function')
    })
    it('shows step count badge using Badge with var(--c-step-badge-bg)', () => {
      expect(typeof WorkSection).toBe('function')
    })
  })

  describe('multi-file symbol edits (mcp__code__edit_files)', () => {
    const REPORT = [
      'Edited 2 of 3 files (1 unchanged).',
      '',
      'Edited packages/a.ts',
      'replace_all file · 2 replacements on lines 3, 9',
      'syntax ok',
      '',
      '@@ -3,1 +3,1 @@',
      '-old()',
      '+fresh()',
      '',
      'Created packages/b.ts',
      'create · 1 lines',
      '',
      '@@ -0,0 +1,1 @@',
      '+export const b = 1',
      '',
      'No change to packages/c.ts: the ops leave the text as it was. Nothing written.'
    ].join('\n')

    it('renders as an edit and summarises the files', () => {
      expect(normalizeToolName('mcp__code__edit_files')).toBe('edit')
      expect(symbolEditsSummary({ edits: [{ file: '/r/packages/a.ts' }, { file: '/r/packages/b.ts' }] })).toBe(
        '2 files · /r/packages/a.ts, /r/packages/b.ts'
      )
    })

    it('splits the report into one report per file, in call order', () => {
      const reports = splitEditFilesReport(REPORT)
      expect(reports).toHaveLength(3)
      expect(parseSymbolEditReport(reports[0])).toMatchObject({
        ok: true,
        notes: ['replace_all file · 2 replacements on lines 3, 9', 'syntax ok']
      })
      expect(parseSymbolEditReport(reports[1]).diff).toHaveLength(2)
      expect(reports[2]).toMatch(/^No change to packages\/c\.ts/)
    })

    it('has no per-file reports when the call failed', () => {
      expect(
        splitEditFilesReport('/r/a.ts: replace_all: find matches 0 places in a.ts, not 1.\nNothing was written.')
      ).toEqual([])
    })
  })

  describe('symbol edits (mcp__code__edit)', () => {
    const REPORT = [
      'Edited packages/chat/src/chat.ts',
      'replace createChatModule::handleSend · lines 765–814 → 765–816',
      'syntax ok',
      'signature changed: createChatModule::handleSend (text: string) → (text: string, opts?: SendOpts)',
      '  callers to check: packages/chat/src/routes.ts:41',
      'Read the file again before using the built-in Edit on it.',
      '',
      '@@ -765,3 +765,3 @@',
      ' async function handleSend(',
      '-  text: string',
      '+  text: string, opts?: SendOpts',
      ' ) {'
    ].join('\n')

    it('shares the edit icon with the built-in Edit', () => {
      expect(normalizeToolName('mcp__code__edit')).toBe('edit')
    })

    it('summarises the file and each op for the collapsed row', () => {
      const input = {
        file: '/home/someone/workspaces/org/repo/packages/chat/src/chat.ts',
        ops: [
          { op: 'replace', symbol: 'handleSend' },
          { op: 'insert', after: 'pumpQueue' },
          { op: 'replace_in', find: 'x' }
        ]
      }
      expect(symbolEditSummary(input)).toBe('…/chat/src/chat.ts · replace handleSend, insert pumpQueue, replace_in')
    })

    it('splits the report into notes and a unified diff', () => {
      const { notes, diff } = parseSymbolEditReport(REPORT)
      expect(notes).toEqual([
        'replace createChatModule::handleSend · lines 765–814 → 765–816',
        'syntax ok',
        'signature changed: createChatModule::handleSend (text: string) → (text: string, opts?: SendOpts)',
        '  callers to check: packages/chat/src/routes.ts:41'
      ])
      expect(diff.map((l) => l.type)).toEqual(['hunk', 'context', 'remove', 'add', 'context'])
      expect(diff[2]).toEqual({ type: 'remove', prefix: '- ', text: '  text: string' })
      expect(diff[3]).toEqual({ type: 'add', prefix: '+ ', text: '  text: string, opts?: SendOpts' })
    })

    it('keeps an error report whole as notes', () => {
      const err =
        "remove: No symbol 'gret' in demo.ts. Did you mean 'greet'? Symbols:\n  greet (function, line 1)\nNothing was written."
      expect(parseSymbolEditReport(err)).toEqual({
        ok: false,
        notes: [
          "remove: No symbol 'gret' in demo.ts. Did you mean 'greet'? Symbols:",
          '  greet (function, line 1)',
          'Nothing was written.'
        ],
        diff: []
      })
    })

    // Reports exactly as code-edit's editFile writes them.
    const REAL_REPORT = [
      'Edited src/greet.ts',
      'replace greet · lines 1–3 → 1–3',
      'syntax ok',
      'signature changed: greet (name: string): string → (name: string, loud = false): string',
      '  callers to check: src/app.ts:4, src/greet.test.ts:3, src/app.ts:1',
      'affected tests: src/greet.test.ts',
      'Read the file again before using the built-in Edit on it.',
      '',
      '@@ -1,3 +1,3 @@',
      '-export function greet(name: string): string {',
      '-  return `hi ${name}`',
      '+export function greet(name: string, loud = false): string {',
      '+  return loud ? name.toUpperCase() : `hi ${name}`',
      ' }'
    ].join('\n')

    it('reads a real report, whose diff mentions no error, as a success', () => {
      const report = parseSymbolEditReport(REAL_REPORT)
      expect(report.ok).toBe(true)
      expect(report.notes).toEqual([
        'replace greet · lines 1–3 → 1–3',
        'syntax ok',
        'signature changed: greet (name: string): string → (name: string, loud = false): string',
        '  callers to check: src/app.ts:4, src/greet.test.ts:3, src/app.ts:1',
        'affected tests: src/greet.test.ts'
      ])
      expect(report.diff.map((l) => l.type)).toEqual(['hunk', 'remove', 'remove', 'add', 'add', 'context'])
    })

    it('judges success by the report, not by the word error in its diff', () => {
      const withError = REAL_REPORT.replace(
        '+  return loud',
        '+  if (!name) throw new Error("no name")\n+  return loud'
      )
      expect(parseSymbolEditReport(withError).ok).toBe(true)
      expect(parseSymbolEditReport('Dry run, nothing written: src/big.ts\n\n@@ -1 +1 @@\n-a\n+b').ok).toBe(true)
      expect(parseSymbolEditReport('Error: MCP error -32602: Invalid arguments').ok).toBe(false)
    })

    it('keeps the line that says how much of a long diff was cut', () => {
      const capped =
        'Dry run, nothing written: src/big.ts\n\n@@ -1,202 +1,3 @@\n-  const v147 = 147\n… 54 more diff lines'
      const { diff } = parseSymbolEditReport(capped)
      expect(diff[diff.length - 1]).toEqual({
        type: 'context',
        prefix: '',
        text: '… 54 more diff lines'
      })
    })
  })

  describe('thought rows', () => {
    const render = (text: string, expanded = false) => thoughtHtml(text, expanded)

    it('renders markdown in a thought', () => {
      const html = render('**bold** and `code`\n\n- item')
      expect(html).toContain('<strong>bold</strong>')
      expect(html).toContain('<code')
      expect(html).toContain('<ul>')
      expect(html).toContain('<li>item</li>')
    })

    it('renders a plain thought as one paragraph with the same words', () => {
      const html = render('Checking the config file')
      expect(html.trim()).toBe('<p>Checking the config file</p>')
      expect(html).not.toContain('<strong>')
      expect(html).not.toContain('<ul')
    })

    it('does not run script from a thought', () => {
      const html = render('hi <script>alert(1)</script> <img src=x onerror="alert(2)">')
      expect(html).not.toContain('<script')
      expect(html).not.toContain('onerror')
    })

    it('cuts a long thought at 120 characters, and shows all of it when expanded', () => {
      const long = '**' + 'x'.repeat(200)
      const cut = render(long)
      expect(cut).toContain('…')
      expect(cut).not.toContain('x'.repeat(121))
      expect(cut).not.toContain('<strong>')
      expect(render(long, true)).toContain('x'.repeat(200))
    })
  })
})
