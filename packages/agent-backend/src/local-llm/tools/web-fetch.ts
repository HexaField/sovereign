// WebFetch: a native local-llm tool (deferred behind ToolSearch). It needs
// no Sovereign service, so it runs in-process rather than over MCP.

import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'
import { htmlToText, isHtml } from './html-text.js'

// Per-call body cap: keeps any single WebFetch from dominating the context window.
// At 20 KB × typical tool-loop depth, total WebFetch budget stays well under 100 KB.
const MAX_WEBFETCH_BODY_CHARS = 20_000
const WEBFETCH_TIMEOUT_MS = 30_000

export const webFetchSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'WebFetch',
    description:
      'Fetches a URL. Supports GET, POST, PUT, PATCH and DELETE. Returns the HTTP status and the body. ' +
      'An HTML page comes back as plain text without scripts, styles and tags. ' +
      'The body is cut at 20,000 characters, so fetch specific pages, not whole sites.',
    parameters: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'The URL to fetch.' },
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          description: 'HTTP method. Defaults to GET.'
        },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Request headers as key-value pairs.'
        },
        body: { type: 'string', description: 'Request body (for POST/PUT/PATCH).' }
      },
      additionalProperties: false
    }
  }
}

export async function webFetch(input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
  const url = String(input.url ?? '')
  if (!url) return { content: '', error: 'url is required' }
  const method = (input.method as string) || 'GET'
  const headers = (input.headers as Record<string, string>) || {}
  const body = input.body as string | undefined
  try {
    const timeout = AbortSignal.timeout(WEBFETCH_TIMEOUT_MS)
    const res = await fetch(url, {
      method,
      headers,
      body: body && method !== 'GET' ? body : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    const raw = await res.text()
    const text = isHtml(res.headers.get('content-type'), raw) ? htmlToText(raw) : raw
    const truncated =
      text.length > MAX_WEBFETCH_BODY_CHARS
        ? text.slice(0, MAX_WEBFETCH_BODY_CHARS) +
          `\n\n[truncated — ${text.length - MAX_WEBFETCH_BODY_CHARS} more chars]`
        : text
    return { content: `HTTP ${res.status} ${res.statusText}\n\n${truncated}` }
  } catch (err) {
    return { content: '', error: `WebFetch failed: ${(err as Error).message}` }
  }
}
