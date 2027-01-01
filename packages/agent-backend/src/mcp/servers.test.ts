import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { selectSubagentMcpServers, sessionMcpServers, sessionMcpSpecs, toMcpServerSpecs } from './servers.js'

const origin = 'http://127.0.0.1:5999'

describe('sessionMcpServers', () => {
  let dir: string
  let claudeJsonPath: string
  const configured = {
    ad4m: { type: 'http', url: 'http://127.0.0.1:12000/mcp', headers: { Authorization: 'Bearer t' } },
    semble: { type: 'stdio', command: 'uvx', args: ['semble'], alwaysLoad: true },
    codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], alwaysLoad: true },
    code: { type: 'stdio', command: 'node', args: ['code.js', '--edit-roots', '/ws'], alwaysLoad: true },
    sovereign: { type: 'http', url: 'http://elsewhere/api/mcp' }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-servers-'))
    claudeJsonPath = path.join(dir, '.claude.json')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('thread: every configured server, code may edit in cwd, sovereign at /api/mcp?session=', () => {
    const set = sessionMcpServers('thread', {
      configured,
      cwd: '/elsewhere',
      sessionKey: 'a b',
      origin,
      claudeJsonPath
    })
    expect(Object.keys(set).sort()).toEqual(['ad4m', 'code', 'codegraph', 'semble', 'sovereign'])
    expect(set.code.args).toEqual(['code.js', '--edit-roots', ['/ws', '/elsewhere'].join(path.delimiter)])
    expect(set.sovereign).toEqual({ type: 'http', url: `${origin}/api/mcp?session=a%20b`, alwaysLoad: true })
  })

  it('thread without a session key: sovereign at /api/mcp', () => {
    const set = sessionMcpServers('thread', { configured, origin, claudeJsonPath })
    expect(set.sovereign.url).toBe(`${origin}/api/mcp`)
  })

  it('subagent: codegraph, semble, code and the narrow sovereign endpoint, never ad4m', () => {
    const set = sessionMcpServers('subagent', { configured, cwd: '/ws/repo', sessionKey: 'k', origin, claudeJsonPath })
    expect(Object.keys(set).sort()).toEqual(['code', 'codegraph', 'semble', 'sovereign'])
    expect(set.sovereign).toEqual({ type: 'http', url: `${origin}/api/mcp/subagent`, alwaysLoad: true })
    // /ws already holds the cwd
    expect(set.code.args).toEqual(['code.js', '--edit-roots', '/ws'])
  })

  it('subagent: user-scope servers from ~/.claude.json fill in the missing ones', () => {
    fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { semble: { command: 'semble-user' }, other: {} } }))
    const set = sessionMcpServers('subagent', { configured: {}, origin, claudeJsonPath })
    expect(Object.keys(set).sort()).toEqual(['semble', 'sovereign'])
    expect(set.semble.command).toBe('semble-user')
  })

  it('call: the sovereign endpoint alone, with ?session= (the server filters to the call tools)', () => {
    const set = sessionMcpServers('call', { configured, cwd: '/ws', sessionKey: 'call-1', origin, claudeJsonPath })
    expect(set).toEqual({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=call-1`, alwaysLoad: true } })
  })

  it('no origin: no sovereign entry, and a configured one never leaks through', () => {
    for (const role of ['thread', 'subagent', 'call'] as const) {
      expect(sessionMcpServers(role, { configured, sessionKey: 'k', claudeJsonPath }).sovereign).toBeUndefined()
    }
  })

  it('sessionMcpSpecs is the same set in the neutral form', () => {
    const opts = { configured, cwd: '/elsewhere', sessionKey: 'k', origin, claudeJsonPath }
    for (const role of ['thread', 'subagent', 'call'] as const) {
      expect(sessionMcpSpecs(role, opts)).toEqual(toMcpServerSpecs(sessionMcpServers(role, opts)))
    }
    expect(sessionMcpSpecs('thread', opts).sovereign).toEqual({ type: 'http', url: `${origin}/api/mcp?session=k` })
    expect(sessionMcpSpecs('thread', opts).code).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['code.js', '--edit-roots', ['/ws', '/elsewhere'].join(path.delimiter)],
      env: {}
    })
  })
})

describe('selectSubagentMcpServers', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-select-'))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('keeps only the subagent servers, merging user-scope ones', () => {
    const claudeJson = path.join(root, '.claude.json')
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { semble: { command: 's' }, other: { command: 'o' } } }))
    const out = selectSubagentMcpServers(
      { sovereign: { url: 'u' }, ad4m: { url: 'a' }, code: { command: 'c' } },
      claudeJson
    )
    expect(out).toEqual({ semble: { command: 's' }, code: { command: 'c' }, sovereign: { url: 'u' } })
  })

  it('works without ~/.claude.json', () => {
    expect(selectSubagentMcpServers({ sovereign: { url: 'u' } }, path.join(root, 'missing.json'))).toEqual({
      sovereign: { url: 'u' }
    })
  })
})
