import { describe, it, expect } from 'vitest'
import { repairToolCall } from './tool-repair.js'
import { CORE_TOOL_SCHEMAS } from './tools/schemas.js'
import type { ToolSchema } from './inference.js'

const webFetch: ToolSchema = {
  type: 'function',
  function: {
    name: 'WebFetch',
    description: 'fetch',
    parameters: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        method: { type: 'string', enum: ['GET', 'POST'] },
        headers: { type: 'object', additionalProperties: { type: 'string' } }
      },
      additionalProperties: false
    }
  }
}
const schemas = [...CORE_TOOL_SCHEMAS, webFetch]

describe('repairToolCall', () => {
  it('leaves a valid call untouched, with no note', () => {
    const r = repairToolCall('Read', { file_path: '/x', limit: 20 }, schemas)
    expect(r).toEqual({ name: 'Read', input: { file_path: '/x', limit: 20 }, notes: [], errors: [] })
  })

  it('coerces numeric and boolean strings for number and boolean fields', () => {
    const r = repairToolCall('Read', { file_path: '/x', offset: '10', limit: '20' }, schemas)
    expect(r.input).toEqual({ file_path: '/x', offset: 10, limit: 20 })
    const e = repairToolCall(
      'Edit',
      { file_path: '/x', old_string: 'a', new_string: 'b', replace_all: 'true' },
      schemas
    )
    expect(e.input.replace_all).toBe(true)
    expect(r.notes.length).toBeGreaterThan(0)
    expect(r.errors).toEqual([])
  })

  it('does not coerce a string that has more than one reading', () => {
    const r = repairToolCall('Read', { file_path: '/x', limit: 'twenty' }, schemas)
    expect(r.errors.join(' ')).toMatch(/limit/)
    const f = repairToolCall('Read', { file_path: '/x', limit: '2.5' }, schemas)
    expect(f.errors.join(' ')).toMatch(/integer/)
  })

  it('parses stringified arrays and objects', () => {
    const r = repairToolCall('LS', { path: '/x', ignore: '["*.log","dist"]' }, schemas)
    expect(r.input.ignore).toEqual(['*.log', 'dist'])
    const w = repairToolCall('WebFetch', { url: 'https://a.test', headers: '{"Accept":"text/html"}' }, schemas)
    expect(w.input.headers).toEqual({ Accept: 'text/html' })
    const edits = repairToolCall('Edit', { file_path: '/x', edits: '[{"old_string":"a","new_string":"b"}]' }, schemas)
    expect(edits.input.edits).toEqual([{ old_string: 'a', new_string: 'b' }])
  })

  it('drops null placeholders for optional fields and unknown keys on closed schemas', () => {
    const r = repairToolCall('Bash', { command: 'ls', cwd: null, timeout: null, verbose: true }, schemas)
    expect(r.input).toEqual({ command: 'ls' })
    expect(r.notes.join(' ')).toMatch(/verbose/)
    expect(r.errors).toEqual([])
  })

  it('renames a key that differs from a schema key only in case or separators', () => {
    const r = repairToolCall('Edit', { filePath: '/x', oldString: 'a', newString: 'b', replaceAll: false }, schemas)
    expect(r.input).toEqual({ file_path: '/x', old_string: 'a', new_string: 'b', replace_all: false })
    expect(r.errors).toEqual([])
  })

  it('maps case and alias variants of tool names to the real tool', () => {
    expect(repairToolCall('bash', { command: 'ls' }, schemas).name).toBe('Bash')
    expect(repairToolCall('read_file', { file_path: '/x' }, schemas).name).toBe('Read')
    expect(repairToolCall('web_fetch', { url: 'https://a.test' }, schemas).name).toBe('WebFetch')
    const r = repairToolCall('str_replace', { file_path: '/x', old_string: 'a', new_string: 'b' }, schemas)
    expect(r.name).toBe('Edit')
    expect(r.notes[0]).toMatch(/There is no "str_replace" tool/)
  })

  it('leaves an unknown tool name alone when nothing maps to it', () => {
    const r = repairToolCall('mcp__sovereign__cron_list', {}, schemas)
    expect(r).toEqual({ name: 'mcp__sovereign__cron_list', input: {}, notes: [], errors: [] })
  })

  it('reports missing required fields and bad enums as errors', () => {
    const r = repairToolCall('WebFetch', { method: 'FETCH' }, schemas)
    expect(r.errors.join(' ')).toMatch(/"url" is required/)
    expect(r.errors.join(' ')).toMatch(/method/)
    const lower = repairToolCall('WebFetch', { url: 'https://a.test', method: 'post' }, schemas)
    expect(lower.input.method).toBe('POST')
    expect(lower.errors).toEqual([])
  })
})
