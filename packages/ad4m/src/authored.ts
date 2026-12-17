import fs from 'node:fs'
import path from 'node:path'

// Who wrote what in AD4M. Every Sovereign thread posts into a space through the executor's
// MCP tools as the same agent DID, so Sovereign cannot tell from a message which thread wrote
// it. This store keeps, for each message a thread created through an `mcp__ad4m__*` create
// tool, the thread, the perspective, the parent and the new instance's address. The waker
// reads it to route a reply or a nearby mention to the thread that wrote (`routing.ts`).

export interface AuthoredRecord {
  /** The Sovereign thread whose tool call created the message. */
  threadId: string
  perspective: string
  /** The address of the new instance. */
  instance: string
  /** The node it was put under (channel, call record), when the call named one. */
  parent?: string
  /** When the create returned, ms since the epoch. */
  at: number
}

export interface AuthoredStore {
  record(r: AuthoredRecord): void
  byInstance(perspective: string, instance: string): AuthoredRecord | undefined
  /** Records under `parent`, newest first. */
  inParent(perspective: string, parent: string): AuthoredRecord[]
}

export interface AuthoredStoreOptions {
  /** JSON file under the data dir. */
  file: string
  /** How long a record is kept, in ms. A function is read at each use (config changes apply). */
  retainMs: number | (() => number)
  /** Most records kept; the oldest go first. */
  maxRecords?: number
  now?: () => number
}

const DEFAULT_MAX_RECORDS = 2000

export function createAuthoredStore(opts: AuthoredStoreOptions): AuthoredStore {
  const now = opts.now ?? Date.now
  const retain = () => (typeof opts.retainMs === 'function' ? opts.retainMs() : opts.retainMs)
  const max = opts.maxRecords ?? DEFAULT_MAX_RECORDS
  let records: AuthoredRecord[] = load(opts.file)

  function prune(): boolean {
    const cutoff = now() - retain()
    let next = records.filter((r) => r.at >= cutoff)
    if (next.length > max) next = next.sort((a, b) => a.at - b.at).slice(next.length - max)
    const changed = next.length !== records.length
    records = next
    return changed
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(opts.file), { recursive: true })
      fs.writeFileSync(opts.file, JSON.stringify({ records }, null, 2))
    } catch (e) {
      console.warn('[ad4m] authored: failed to persist:', (e as Error).message)
    }
  }

  prune()
  return {
    record(r) {
      records.push(r)
      prune()
      save()
    },
    byInstance(perspective, instance) {
      prune()
      return records.find((r) => r.perspective === perspective && r.instance === instance)
    },
    inParent(perspective, parent) {
      prune()
      return records.filter((r) => r.perspective === perspective && r.parent === parent).sort((a, b) => b.at - a.at)
    }
  }
}

function load(file: string): AuthoredRecord[] {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as { records?: unknown }
    if (!Array.isArray(data.records)) return []
    return data.records.filter(
      (r): r is AuthoredRecord =>
        !!r &&
        typeof r.threadId === 'string' &&
        typeof r.perspective === 'string' &&
        typeof r.instance === 'string' &&
        typeof r.at === 'number' &&
        (r.parent === undefined || typeof r.parent === 'string')
    )
  } catch {
    return []
  }
}

// ── Reading a create tool's call ───────────────────────────────────────────────

/** `mcp__ad4m__instance_create`, or a class tool such as `mcp__ad4m__message_create`. */
const CREATE_TOOL = /^(?:mcp__)?ad4m__.+_create$/

export interface Ad4mCreate {
  perspective: string
  instance: string
  parent?: string
}

/** The text of a tool result: a string, or content blocks (`[{type:'text',text}]`) as JSON or as an array. */
function resultText(output: unknown): string {
  let value: unknown = output
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return value as string
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((b) =>
        b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? (b as { text: string }).text : ''
      )
      .filter(Boolean)
      .join('\n')
  }
  return typeof value === 'string' ? value : JSON.stringify(value ?? '')
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

/**
 * What a successful `mcp__ad4m__*_create` call made, or null for any other tool, a failed
 * create, or output that is not the executor's JSON. The executor's `instance_create` answers
 * `{ created, perspective_id, base_uri, parent? }`; a class tool answers `expression_address`
 * for the new instance. The parent is the result's, else the call's own `parent` argument.
 */
export function parseAd4mCreate(toolName: string, input: unknown, output: unknown): Ad4mCreate | null {
  if (!CREATE_TOOL.test(toolName)) return null
  const result = parseJsonObject(resultText(output))
  if (!result || result.created !== true) return null
  const args = typeof input === 'string' ? parseJsonObject(input) : (input as Record<string, unknown> | null)
  const perspective = str(result.perspective_id) ?? str(args?.perspective_id)
  const instance = str(result.base_uri) ?? str(result.expression_address)
  if (!perspective || !instance) return null
  const parent = str(result.parent) ?? str(args?.parent)
  return { perspective, instance, ...(parent ? { parent } : {}) }
}
