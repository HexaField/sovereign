// ── Literal target parser ──────────────────────────────────────────────────────

/**
 * Decode an AD4M literal: target to its plain string value.
 *   literal:string:URL_ENCODED_VALUE  → decodeURIComponent(value)
 *   literal:json:URL_ENCODED_JSON     → decodeURIComponent → JSON.parse → .data
 */
export function parseLiteralTarget(target: string): string | null {
  let rest: string | null = null
  let isJson = false
  if (target.startsWith('literal:json:')) {
    rest = target.slice('literal:json:'.length)
    isJson = true
  } else if (target.startsWith('literal:string:')) {
    rest = target.slice('literal:string:'.length)
  }
  if (rest === null) return null
  try {
    const decoded = decodeURIComponent(rest)
    if (!isJson) return decoded.trim()
    const data = JSON.parse(decoded)?.data
    if (typeof data === 'string') return data.trim()
    if (typeof data === 'object' && data !== null) return JSON.stringify(data)
    return null
  } catch {
    return null
  }
}
