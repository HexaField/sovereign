// Tool-call repair before a tool runs (OpenCode's tool-input-repair and its
// `invalid` tool). Small local models often send a wrong-case or borrowed tool
// name ("bash", "read_file"), a number as a string, a stringified array, or a
// null for an optional field. Each repair here has exactly one reading under
// the tool's JSON schema; anything else is left for validation, whose errors
// go back to the model as the tool result.

import type { ToolSchema } from './inference.js'

export interface RepairOutcome {
  /** The tool to run: the real name when the model's name maps to exactly one tool. */
  name: string
  input: Record<string, unknown>
  /** One entry per repair, for the note at the head of the result. */
  notes: string[]
  /** Validation errors that no repair fixes. Non-empty: do not run the tool. */
  errors: string[]
}

type JsonSchema = Record<string, unknown>

/** Names models carry over from other harnesses, after `normalize`. */
const NAME_ALIASES: Record<string, string> = {
  shell: 'Bash',
  runshellcommand: 'Bash',
  executecommand: 'Bash',
  runcommand: 'Bash',
  terminal: 'Bash',
  readfile: 'Read',
  viewfile: 'Read',
  view: 'Read',
  cat: 'Read',
  writefile: 'Write',
  createfile: 'Write',
  editfile: 'Edit',
  strreplace: 'Edit',
  strreplaceeditor: 'Edit',
  replace: 'Edit',
  searchfilecontent: 'Grep',
  search: 'Grep',
  rg: 'Grep',
  findfiles: 'Glob',
  listdir: 'LS',
  listdirectory: 'LS',
  listfiles: 'LS'
}

const MAX_DEPTH = 6

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The tool a name means: itself, a unique case/separator variant, or a known alias. */
function resolveName(name: string, schemas: ToolSchema[]): string | undefined {
  const names = schemas.map((s) => s.function.name)
  if (names.includes(name)) return name
  const byCase = names.filter((n) => n.toLowerCase() === name.toLowerCase())
  if (byCase.length === 1) return byCase[0]
  const key = normalize(name)
  const byShape = names.filter((n) => normalize(n) === key)
  if (byShape.length === 1) return byShape[0]
  const alias = NAME_ALIASES[key]
  return alias && names.includes(alias) ? alias : undefined
}

function typesOf(schema: JsonSchema): string[] {
  const t = schema.type
  if (typeof t === 'string') return [t]
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === 'string')
  return []
}

function fits(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null':
      return value === null
    default:
      return true
  }
}

function show(value: unknown): string {
  const s = JSON.stringify(value) ?? String(value)
  return s.length > 60 ? `${s.slice(0, 57)}...` : s
}

class Repairer {
  notes: string[] = []
  errors: string[] = []

  /** `value` coerced to `schema` where one reading exists; records notes and errors. */
  value(value: unknown, schema: JsonSchema, where: string, depth: number): unknown {
    const types = typesOf(schema)
    if (types.length === 0 || depth > MAX_DEPTH) return value
    let v = value
    if (!types.some((t) => fits(v, t))) {
      const coerced = this.coerce(v, types)
      if (coerced.ok) {
        this.notes.push(`${where} ${show(v)} → ${show(coerced.value)}`)
        v = coerced.value
      } else {
        this.errors.push(`${where} must be ${types.join(' or ')}, got ${show(v)}`)
        return v
      }
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(v)) {
      const lower = typeof v === 'string' ? v.toLowerCase() : undefined
      const hits =
        lower === undefined ? [] : schema.enum.filter((e) => typeof e === 'string' && e.toLowerCase() === lower)
      if (hits.length === 1) {
        this.notes.push(`${where} ${show(v)} → ${show(hits[0])}`)
        v = hits[0]
      } else {
        this.errors.push(`${where} must be one of ${schema.enum.map(show).join(', ')}, got ${show(v)}`)
      }
    }
    if (Array.isArray(v) && schema.items && typeof schema.items === 'object') {
      return v.map((item, i) => this.value(item, schema.items as JsonSchema, `${where}[${i}]`, depth + 1))
    }
    if (fits(v, 'object') && (schema.properties || typeof schema.additionalProperties === 'object')) {
      return this.object(v as Record<string, unknown>, schema, where, depth + 1)
    }
    return v
  }

  private coerce(v: unknown, types: string[]): { ok: true; value: unknown } | { ok: false } {
    if (typeof v === 'string') {
      const s = v.trim()
      if ((types.includes('integer') || types.includes('number')) && /^-?\d+(\.\d+)?$/.test(s)) {
        const n = Number(s)
        if (types.includes('number') || Number.isInteger(n)) return { ok: true, value: n }
      }
      if (types.includes('boolean') && (s === 'true' || s === 'false')) return { ok: true, value: s === 'true' }
      if ((types.includes('array') || types.includes('object')) && /^[[{]/.test(s)) {
        try {
          const parsed: unknown = JSON.parse(s)
          if (types.some((t) => (t === 'array' || t === 'object') && fits(parsed, t)))
            return { ok: true, value: parsed }
        } catch {
          /* not JSON: no reading */
        }
      }
    }
    if (typeof v === 'number' && types.includes('string')) return { ok: true, value: String(v) }
    return { ok: false }
  }

  object(input: Record<string, unknown>, schema: JsonSchema, where: string, depth: number): Record<string, unknown> {
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
    const closed = schema.additionalProperties === false
    const extra = typeof schema.additionalProperties === 'object' ? (schema.additionalProperties as JsonSchema) : null
    const at = (key: string) => (where ? `${where}.${key}` : `"${key}"`)
    const out: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(input)) {
      let target = key
      if (!(key in props) && !extra) {
        // A key that differs from one schema key only in case or separators (filePath → file_path).
        const shape = normalize(key)
        const hits = Object.keys(props).filter((p) => normalize(p) === shape && !(p in input))
        if (hits.length === 1) {
          target = hits[0]
          this.notes.push(`key ${at(key)} → ${at(target)}`)
        } else if (closed) {
          this.notes.push(`dropped unknown key ${at(key)}`)
          continue
        }
      }
      if (value === null && target in props && !required.includes(target) && !typesOf(props[target]).includes('null')) {
        this.notes.push(`dropped null ${at(target)}`)
        continue
      }
      const sub = props[target] ?? extra
      out[target] = sub ? this.value(value, sub, at(target), depth) : value
    }
    for (const key of required) {
      if (!(key in out) || out[key] === null) this.errors.push(`${at(key)} is required`)
    }
    return out
  }
}

/** Repair a call against the active schemas. A tool with no schema there is left as it is. */
export function repairToolCall(name: string, input: Record<string, unknown>, schemas: ToolSchema[]): RepairOutcome {
  const real = resolveName(name, schemas)
  const schema = real ? schemas.find((s) => s.function.name === real) : undefined
  if (!real || !schema) return { name, input, notes: [], errors: [] }
  const r = new Repairer()
  if (real !== name) r.notes.push(`There is no "${name}" tool, so this ran as "${real}". Call "${real}" next time.`)
  const params = (schema.function.parameters ?? {}) as JsonSchema
  const repaired = params.properties || params.required ? r.object(input, params, '', 0) : input
  return { name: real, input: repaired, notes: r.notes, errors: r.errors }
}

/** The one-line note that goes first in a repaired call's result. */
export function repairNote(notes: string[]): string {
  return `[repaired] ${notes.join('; ')}`
}
