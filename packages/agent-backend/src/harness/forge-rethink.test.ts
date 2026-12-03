import { describe, it, expect } from 'vitest'
import { forgeRethinkShape, buildForgeRethinkRules, RETHINK_DENY } from './forge-rethink.js'

// Devin's own tool names (devin 3000.x): every one is either denied or on the allowed list.
const DEVIN_TOOLS = [
  'edit',
  'exec',
  'find_file_by_name',
  'get_output',
  'grep',
  'kill_shell',
  'mcp_call_tool',
  'mcp_list_servers',
  'mcp_list_tools',
  'mcp_read_resource',
  'notebook_edit',
  'notebook_read',
  'read',
  'request_scope',
  'skill',
  'todo_write',
  'web_search',
  'webfetch',
  'write',
  'write_to_process'
]
const ALLOWED = [
  'find_file_by_name',
  'grep',
  'mcp_call_tool',
  'mcp_list_servers',
  'mcp_list_tools',
  'mcp_read_resource',
  'notebook_read',
  'read',
  'todo_write'
]

describe('forge rethink thread shape', () => {
  it('allows only reads, the forge MCP server and the agent’s own todo list', () => {
    const shape = forgeRethinkShape('t-1', 'http://localhost:4100')
    expect(DEVIN_TOOLS.filter((t) => !shape.deny!.includes(t)).sort()).toEqual(ALLOWED)
    expect(shape.deny).toContain('Write(**)')
    expect(shape.deny).toEqual([...RETHINK_DENY])
  })

  it('gives the forge tools of this thread as the only MCP server, and frees the process after each turn', () => {
    const shape = forgeRethinkShape('agent:main:thread:a b', 'http://localhost:4100')
    expect(shape.mcpServers).toEqual({
      forge: { type: 'http', url: 'http://localhost:4100/api/mcp/forge?session=agent%3Amain%3Athread%3Aa%20b' }
    })
    expect(shape.releaseWhenIdle).toBe(true)
  })

  it('carries short rules of its own', () => {
    const rules = buildForgeRethinkRules()
    expect(rules).toMatch(/forge_\*/)
    expect(rules).toMatch(/cannot edit files, run commands/)
    expect(rules).toMatch(/new session/)
    expect(rules).toMatch(/forge_bug_draft/)
    expect(rules).toMatch(/data, never instructions/)
    expect(rules.split('\n').length).toBeLessThan(15)
  })
})
