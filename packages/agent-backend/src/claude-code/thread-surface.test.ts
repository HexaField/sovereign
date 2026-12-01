// What a Claude Code session is offered: the tools a thread may not call and
// the skills it lists. Both come from the config store and the
// Sovereign skills folder, read when the session starts. Subagents keep their
// own fixed tool list.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEventBus } from '@sovereign/core'
import { createConfigStore } from '@sovereign/config'
import { createClaudeCodeBackend } from './claude-code.js'
import { claudeCodeConfigGetter } from './config.js'

const DEFAULT_BLOCKED = [
  'Agent',
  'Task',
  'CronCreate',
  'CronDelete',
  'CronList',
  'PushNotification',
  'RemoteTrigger',
  'Workflow',
  'EnterWorktree',
  'ExitWorktree',
  'NotebookEdit',
  'DesignSync',
  'ScheduleWakeup',
  'ReportFindings',
  'ListAgents'
]

/** An `sdkQuery` that records each session's options and never answers. */
function recordingSdkQuery(calls: any[]): any {
  return (args: any) => {
    calls.push(args.options)
    return {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
      interrupt: async () => {},
      setModel: async () => {},
      setMcpServers: async () => {},
      mcpServerStatus: async () => [],
      initializationResult: async () => ({}),
      supportedCommands: async () => [],
      supportedModels: async () => [],
      close: () => {}
    }
  }
}

describe('claude-code/thread tools and skills', () => {
  let configDir: string
  let dataDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'sov-cc-surface-'))
    dataDir = join(configDir, 'data')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(configDir, { recursive: true, force: true })
  })

  function addSkill(folder: string, root = 'skills') {
    mkdirSync(join(configDir, root, folder), { recursive: true })
    writeFileSync(join(configDir, root, folder, 'SKILL.md'), '---\ndescription: d\n---\n')
  }

  /** A backend wired to a real config store, as the server wires it. */
  function setup(claudeCode: Record<string, unknown> = {}) {
    const store = createConfigStore(createEventBus(dataDir), configDir, dataDir)
    store.patch({ agentBackend: { claudeCode: { cwd: dataDir, agentDir: join(dataDir, 'agent'), ...claudeCode } } })
    const calls: any[] = []
    const backend = createClaudeCodeBackend(claudeCodeConfigGetter(store, dataDir, configDir), {
      sdkQuery: recordingSdkQuery(calls)
    })
    /** The SDK options a new thread's session starts with. */
    async function startThread(key: string) {
      await backend.createSession(key, { threadKey: key })
      await backend.sendMessage(key, 'hi')
      return calls[calls.length - 1]
    }
    return { store, backend, calls, startThread }
  }

  it('blocks the default tool list in a thread', async () => {
    const options = await setup().startThread('a')
    expect(options.disallowedTools).toEqual(DEFAULT_BLOCKED)
  })

  it('takes the blocked tools from the config as it stands when the session starts', async () => {
    const { store, startThread } = setup({ threadDisallowedTools: ['Agent'] })
    expect((await startThread('a')).disallowedTools).toEqual(['Agent'])

    store.patch({ agentBackend: { claudeCode: { threadDisallowedTools: [] } } })
    expect((await startThread('b')).disallowedTools).toEqual([])
  })

  it('lists the skill folders of the Sovereign skills folder plus the default extra', async () => {
    addSkill('ui-copy')
    // The CLI lists a skill by its folder name, whatever SKILL.md calls it.
    addSkill('folder-name')
    writeFileSync(join(configDir, 'skills', 'folder-name', 'SKILL.md'), '---\nname: declared-name\n---\n')
    addSkill('elsewhere', 'linked')
    symlinkSync(join(configDir, 'linked', 'elsewhere'), join(configDir, 'skills', 'elsewhere'))
    mkdirSync(join(configDir, 'skills', 'no-skill-file'))
    writeFileSync(join(configDir, 'skills', '.DS_Store'), 'x')

    const options = await setup().startThread('a')
    expect([...options.skills].sort()).toEqual(['cozempic', 'elsewhere', 'folder-name', 'ui-copy'])
  })

  it('adds the configured extra names, each once', async () => {
    addSkill('ui-copy')
    const options = await setup({ threadExtraSkills: ['pdf', 'ui-copy'] }).startThread('a')
    expect([...options.skills].sort()).toEqual(['pdf', 'ui-copy'])
  })

  it('reads the folder and the config again at each session start', async () => {
    addSkill('first')
    const { store, startThread } = setup({ threadExtraSkills: [] })
    expect((await startThread('a')).skills).toEqual(['first'])

    addSkill('second')
    expect([...(await startThread('b')).skills].sort()).toEqual(['first', 'second'])

    store.patch({ agentBackend: { claudeCode: { threadExtraSkills: 'all' } } })
    expect(await startThread('c')).not.toHaveProperty('skills')
  })

  it('does not filter skills when the config says all', async () => {
    addSkill('ui-copy')
    const options = await setup({ threadExtraSkills: 'all' }).startThread('a')
    expect(options).not.toHaveProperty('skills')
  })

  it.each([
    ['missing', () => {}],
    ['empty', () => mkdirSync(join(configDir, 'skills', 'no-skill-file'), { recursive: true })]
  ])('does not filter skills when the skills folder is %s, and says so once', async (_state, prepare) => {
    prepare()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { startThread } = setup()

    expect(await startThread('a')).not.toHaveProperty('skills')
    expect(await startThread('b')).not.toHaveProperty('skills')
    expect(warn.mock.calls.filter((c) => String(c[0]).includes(join(configDir, 'skills')))).toHaveLength(1)
  })

  it('leaves out names the SDK refuses, which would stop every thread from starting', async () => {
    addSkill('ui-copy')
    addSkill('notes (old)')
    addSkill('padded ')
    addSkill('bell\u0007')
    const options = await setup({ threadExtraSkills: ['pdf ', '*', '/docx', 'xlsx'] }).startThread('a')
    expect(options.skills).toEqual(['ui-copy', 'xlsx'])
  })

  it('gives a subagent its fixed tool list and no skill filter', async () => {
    addSkill('ui-copy')
    const { backend, calls, startThread } = setup()
    await startThread('parent')
    const childKey = await backend.spawnSubagent!('parent', { task: 't', cwd: dataDir })

    await vi.waitFor(() => expect(calls.some((o) => o.sessionId === childKey)).toBe(true))
    const child = calls.find((o) => o.sessionId === childKey)
    expect(child.tools).toContain('Bash')
    expect(child).not.toHaveProperty('disallowedTools')
    expect(child).not.toHaveProperty('skills')
  })
})
