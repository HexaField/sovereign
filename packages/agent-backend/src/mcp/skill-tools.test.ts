import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'
import { listSkills, loadSkill, parseFrontMatter, type SkillMcpDeps } from './skill-tools.js'

let tmp: string
let first: string
let second: string

const write = (root: string, name: string, text: string) => {
  fs.mkdirSync(path.join(root, name), { recursive: true })
  fs.writeFileSync(path.join(root, name, 'SKILL.md'), text)
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'))
  first = path.join(tmp, 'sovereign')
  second = path.join(tmp, 'claude')
  write(
    first,
    'review',
    '---\nname: review\ndescription: Review a pull request.\n---\n\n# Review\nRead checklist.md.\n'
  )
  write(second, 'review', '---\ndescription: The other review.\n---\nnot this one\n')
  write(second, 'deploy', '---\nname: deploy\ndescription: >\n  Ship a build\n  to the hub.\n---\nRun ./ship.sh\n')
  // A folder without a SKILL.md is not a skill.
  fs.mkdirSync(path.join(first, 'notes'), { recursive: true })
})

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

function deps(session: string | undefined, kinds: Record<string, string>): SovereignToolDeps {
  const none = vi.fn()
  const skills: SkillMcpDeps = { roots: () => [first, second], backendKindOf: (k) => kinds[k] }
  return {
    cron: { createUserMessageCron: none, list: none, remove: none },
    sessions: { list: none, send: none, history: none },
    agents: { list: none, spawn: none, stop: none },
    notifications: { send: none },
    planning: { createIssue: none, updateIssue: none },
    orgs: { list: () => [] },
    meetings: { list: none, read: none },
    browser: { open: none, act: none, close: none },
    currentSessionKey: () => session,
    skills
  } as unknown as SovereignToolDeps
}

const tools = (d: SovereignToolDeps): Record<string, any> =>
  (createSovereignMcpServer(d) as any).instance?._registeredTools ?? {}
const call = (t: Record<string, any>, args: Record<string, unknown>) =>
  (t.skill.handler ?? t.skill.callback)(t.skill.inputSchema.parse(args), {})

const LOCAL = 'agent:main:thread:t1'
const CLAUDE = 'agent:main:thread:t2'
const KINDS = { [LOCAL]: 'local-llm', [CLAUDE]: 'claude-code' }

describe('skill MCP tool', () => {
  it('is registered for a non-Claude caller only', () => {
    expect('skill' in tools(deps(LOCAL, KINDS))).toBe(true)
    expect('skill' in tools(deps('agent:main:thread:acp', { 'agent:main:thread:acp': 'acp' }))).toBe(true)
    // A caller not in the registry yet is not a Claude Code session.
    expect('skill' in tools(deps('agent:main:thread:new', KINDS))).toBe(true)
    expect('skill' in tools(deps(CLAUDE, KINDS))).toBe(false)
    // The shared in-process server (no caller) is Claude Code's.
    expect('skill' in tools(deps(undefined, KINDS))).toBe(false)
  })

  it('lists every skill with its description; the first root wins a name', async () => {
    const res = await call(tools(deps(LOCAL, KINDS)), {})
    expect(res.content[0].text).toBe('- review: Review a pull request.\n- deploy: Ship a build to the hub.')
  })

  it('loads a skill: its body and its base directory', async () => {
    const res = await call(tools(deps(LOCAL, KINDS)), { name: 'review' })
    expect(res.isError).toBeUndefined()
    expect(res.content[0].text).toBe(
      `# Skill: review\nBase directory: ${path.join(first, 'review')}\n\n# Review\nRead checklist.md.`
    )
    const other = await call(tools(deps(LOCAL, KINDS)), { name: 'deploy' })
    expect(other.content[0].text).toContain(`Base directory: ${path.join(second, 'deploy')}`)
    expect(other.content[0].text).toContain('Run ./ship.sh')
  })

  it('an unknown name, or one that leaves the roots, is an error naming the skills', async () => {
    for (const name of ['nope', '../claude/deploy', '..', 'notes']) {
      const res = await call(tools(deps(LOCAL, KINDS)), { name })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toBe(`No skill named ${name}. Skills: review, deploy.`)
    }
  })

  it('a missing root lists nothing and is no error', () => {
    expect(listSkills([path.join(tmp, 'absent'), second]).map((s) => s.name)).toEqual(['deploy', 'review'])
    expect(loadSkill([path.join(tmp, 'absent')], 'review')).toBeUndefined()
  })
})

describe('parseFrontMatter', () => {
  it('reads plain, quoted and block values and returns the body after it', () => {
    const { fields, body } = parseFrontMatter(
      '---\nname: "a b"\ndescription: |\n  line one\n  line two\nother: \'x\'\n---\nbody\n'
    )
    expect(fields).toEqual({ name: 'a b', description: 'line one\nline two', other: 'x' })
    expect(body).toBe('body\n')
  })

  it('a file without front matter is all body', () => {
    expect(parseFrontMatter('# Title\n')).toEqual({ fields: {}, body: '# Title\n' })
  })
})
