import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  buildSubagentSystemPrompt,
  findRepoContext,
  selectSubagentMcpServers,
  subagentMcpServers
} from './subagent-runner.js'

describe('claude-code/subagent-runner', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sov-runner-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  describe('findRepoContext', () => {
    it('finds the nearest AGENTS.md above cwd, preferring it over CLAUDE.md', () => {
      const repo = join(root, 'repo')
      mkdirSync(join(repo, 'packages', 'a'), { recursive: true })
      writeFileSync(join(repo, 'AGENTS.md'), ' agents ')
      writeFileSync(join(repo, 'CLAUDE.md'), 'claude')
      expect(findRepoContext(join(repo, 'packages', 'a'), root)).toEqual({
        file: join(repo, 'AGENTS.md'),
        text: 'agents'
      })
    })

    it('falls back to CLAUDE.md and stops at stopAt', () => {
      mkdirSync(join(root, 'repo', 'sub'), { recursive: true })
      writeFileSync(join(root, 'repo', 'CLAUDE.md'), 'claude')
      writeFileSync(join(root, 'AGENTS.md'), 'above')
      expect(findRepoContext(join(root, 'repo', 'sub'), join(root, 'repo'))?.text).toBe('claude')
      mkdirSync(join(root, 'other'))
      expect(findRepoContext(join(root, 'other'), join(root, 'other'))).toBeNull()
    })
  })

  describe('buildSubagentSystemPrompt', () => {
    it('joins SUBAGENT.md, repo context and environment', () => {
      const cfg = join(root, 'cfg')
      const repo = join(root, 'repo')
      mkdirSync(cfg)
      mkdirSync(repo)
      writeFileSync(join(cfg, 'SUBAGENT.md'), 'Rules.\n')
      writeFileSync(join(repo, 'AGENTS.md'), 'Repo.')
      const prompt = buildSubagentSystemPrompt({ configDir: cfg, cwd: repo, home: root, now: new Date('2026-10-12') })
      expect(prompt).toBe(
        `Rules.\n\n# Repo context (${join(repo, 'AGENTS.md')})\n\nRepo.\n\n# Environment\n\n- Working directory: ${repo}\n- Platform: ${process.platform}\n- Date: 2026-10-12`
      )
    })

    it('leaves repo context out on request', () => {
      const repo = join(root, 'repo')
      mkdirSync(repo)
      writeFileSync(join(repo, 'AGENTS.md'), 'Repo.')
      const prompt = buildSubagentSystemPrompt({ cwd: repo, home: root, repoContext: false })
      expect(prompt).not.toContain('Repo.')
      expect(prompt.startsWith('# Environment')).toBe(true)
    })

    it('skips repo context when cwd is the config dir', () => {
      const cfg = join(root, 'cfg')
      mkdirSync(cfg)
      writeFileSync(join(cfg, 'SUBAGENT.md'), 'Rules.')
      writeFileSync(join(cfg, 'AGENTS.md'), 'Personality source.')
      const prompt = buildSubagentSystemPrompt({ configDir: cfg, cwd: cfg, home: root })
      expect(prompt).not.toContain('Personality source.')
      expect(prompt.startsWith('Rules.\n\n# Environment')).toBe(true)
    })

    it('cuts a repo context over 40k characters to its head plus an index of the sections left out', () => {
      const repo = join(root, 'repo')
      mkdirSync(repo)
      const section = (n: number) => `## Section ${n}\n\n` + `${'y'.repeat(79)}\n`.repeat(100)
      const text = ['# Big reference', ...Array.from({ length: 10 }, (_, i) => section(i + 1))].join('\n')
      writeFileSync(join(repo, 'AGENTS.md'), text)
      const prompt = buildSubagentSystemPrompt({ cwd: repo, home: root })

      expect(text.length).toBeGreaterThan(80_000)
      expect(prompt.length).toBeLessThan(42_000)
      expect(prompt).toMatch(/^## Section 1$/m)
      expect(prompt).not.toMatch(/^## Section 10$/m)
      // The index points at what was left out, by line, so the agent can Read it.
      expect(prompt).toMatch(
        new RegExp(`only its first [\\d,]+ of [\\d,]+ characters.*${join(repo, 'AGENTS.md')}`, 's')
      )
      expect(prompt).toMatch(/^- line \d+: ## Section 10$/m)
    })
  })

  describe('selectSubagentMcpServers', () => {
    it('keeps only the subagent servers, merging user-scope ones', () => {
      const claudeJson = join(root, '.claude.json')
      writeFileSync(claudeJson, JSON.stringify({ mcpServers: { semble: { command: 's' }, other: { command: 'o' } } }))
      const out = selectSubagentMcpServers(
        { sovereign: { url: 'u' }, ad4m: { url: 'a' }, code: { command: 'c' } },
        claudeJson
      )
      expect(out).toEqual({ semble: { command: 's' }, code: { command: 'c' }, sovereign: { url: 'u' } })
    })

    it('works without ~/.claude.json', () => {
      expect(selectSubagentMcpServers({ sovereign: { url: 'u' } }, join(root, 'missing.json'))).toEqual({
        sovereign: { url: 'u' }
      })
    })
  })

  describe('subagentMcpServers', () => {
    it('adds the narrow sovereign endpoint and the cwd as an edit root, then selects the subagent set', () => {
      const code = { type: 'stdio', command: 'node', args: ['mcp.js', '--edit-roots', '/w'] }
      const out = subagentMcpServers(
        { code, ad4m: { type: 'http', url: 'a' }, codegraph: { type: 'stdio', command: 'codegraph', args: [] } },
        { cwd: '/tmp/repo', claudeJsonPath: join(root, 'missing.json'), origin: 'http://localhost:4100' }
      )
      expect(Object.keys(out)).toEqual(['codegraph', 'code', 'sovereign'])
      expect(out.code.args).toEqual(['mcp.js', '--edit-roots', ['/w', '/tmp/repo'].join(delimiter)])
      expect(out.sovereign).toEqual({ type: 'http', url: 'http://localhost:4100/api/mcp/subagent', alwaysLoad: true })
    })

    it('has no sovereign server without an origin, not even a configured one', () => {
      const out = subagentMcpServers(
        { sovereign: { type: 'http', url: 'elsewhere' } },
        { claudeJsonPath: join(root, 'missing.json') }
      )
      expect(out).toEqual({})
    })
  })
})
