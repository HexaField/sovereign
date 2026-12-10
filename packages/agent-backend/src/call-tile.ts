// The one client of a call participant's local API (packages/call-presence `tile-server.ts`):
// the `call_tile` tool of the local-llm call profile and of the Sovereign MCP server, and the
// call profile's `leave_call`.

import type { ToolResult } from './local-llm/tools/index.js'

export const CALL_TILE = 'call_tile'
export const TILE_ACTIONS = ['get', 'set', 'patch', 'reset'] as const

const MAX_HTML_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 256 * 1024
/** What `get` hands the model: a call thread runs on a small context window. */
const MAX_GET_CHARS = 8000
const TIMEOUT_MS = 10_000

/** The response body as text, read no further than the cap. */
async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Node's fetch body is async-iterable; the DOM lib type does not say so.
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk)
    size += chunk.length
    if (size >= MAX_RESPONSE_BYTES) break
  }
  return Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8')
}

/** One action on the tile at `tileUrl`. Every failure comes back as `error`; it never throws. */
export async function callTile(
  tileUrl: string,
  input: Record<string, unknown>,
  timeoutMs: number = TIMEOUT_MS
): Promise<ToolResult> {
  const fail = (error: string): ToolResult => ({ content: '', error })
  const action = TILE_ACTIONS.find((a) => a === input.action)
  if (!action) return fail(`action must be one of: ${TILE_ACTIONS.join(', ')}`)
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  // `.` and `..` would leave the /tile/ path.
  if (action === 'patch' && (!id || id === '.' || id === '..')) return fail('patch needs the id of an element')
  const html = typeof input.html === 'string' ? input.html : ''
  if (action === 'set' || action === 'patch') {
    if (!html.trim()) return fail(`${action} needs html`)
    if (Buffer.byteLength(html) > MAX_HTML_BYTES) return fail(`html is too large (over ${MAX_HTML_BYTES} bytes)`)
  }

  const [method, path, body] = {
    get: ['GET', '/tile', undefined],
    set: ['PUT', '/tile', html],
    patch: ['PATCH', `/tile/${encodeURIComponent(id)}`, html],
    reset: ['POST', '/tile/reset', undefined]
  }[action] as [string, string, string | undefined]

  try {
    const res = await fetch(new URL(path, tileUrl), {
      method,
      ...(body !== undefined ? { body, headers: { 'content-type': 'text/html; charset=utf-8' } } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    })
    const text = await readCapped(res)
    if (action === 'patch' && res.status === 404) return fail(`no element with id "${id}" on the tile`)
    if (!res.ok) return fail(`tile API answered ${res.status}: ${text.trim().slice(0, 200)}`)
    if (action === 'get') {
      const cut = text.length > MAX_GET_CHARS
      return { content: cut ? `${text.slice(0, MAX_GET_CHARS)}\n[truncated]` : text }
    }
    return {
      content: {
        set: 'The tile shows the new HTML.',
        patch: `The element "${id}" on the tile is updated.`,
        reset: 'The tile is back to its default.'
      }[action]
    }
  } catch (err) {
    const cause = (err as { cause?: Error }).cause?.message
    return fail(`tile request failed: ${(err as Error).message}${cause ? ` (${cause})` : ''}`)
  }
}

/** Ask the participant at `tileUrl` to leave its call. It leaves once what it says next is heard. */
export async function leaveCall(tileUrl: string, timeoutMs: number = TIMEOUT_MS): Promise<ToolResult> {
  try {
    const res = await fetch(new URL('/leave', tileUrl), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status !== 202) return { content: '', error: `leave request answered ${res.status}` }
    return { content: 'You are leaving the call.' }
  } catch (err) {
    const cause = (err as { cause?: Error }).cause?.message
    return { content: '', error: `leave request failed: ${(err as Error).message}${cause ? ` (${cause})` : ''}` }
  }
}
