// Environment variable override resolution.
//
// `SOVEREIGN_<A>__<B>__<C>=value` overrides config path `a.b.c`. We require
// at least one `__` in the suffix — single-segment vars like `SOVEREIGN_TLS`
// or `SOVEREIGN_DATA_DIR` are bootstrap/legacy and intentionally ignored here
// (they would otherwise create unknown top-level keys and fail strict schema
// validation).
//
// Segments are matched against the schema's property names case-insensitively,
// so `SOVEREIGN_AGENTBACKEND__LOCALLLM__MODEL` lands on
// `agentBackend.localLlm.model` — lowercasing the raw segments produced an
// unknown key, which failed validation and reset the whole config to
// defaults. At free-form map levels (`deviceOverrides.<id>`,
// `agentBackend.harnesses.<name>`, …) the key is the user's own and passes
// through verbatim. A var whose path resolves to no known key is dropped
// with a warning rather than emitted as an invalid node.

import { schema } from './schema.js'

type SchemaLevel = { properties?: Record<string, unknown>; additionalProperties?: unknown }

/** Map raw env segments to canonical key case. Returns null when a segment
 *  resolves to no known key at a level that forbids extra properties. */
function resolveSegments(segments: string[]): string[] | null {
  let level = schema as unknown as SchemaLevel
  const out: string[] = []
  for (const seg of segments) {
    const props = level.properties ?? {}
    const canonical = Object.keys(props).find((k) => k.toLowerCase() === seg.toLowerCase())
    if (canonical) {
      out.push(canonical)
      level = props[canonical] as SchemaLevel
      continue
    }
    const additional = level.additionalProperties
    if (additional && typeof additional === 'object') {
      // Free-form map: the key is user data — keep it as written and descend
      // into the value schema so its own fields still get canonicalised.
      out.push(seg)
      level = additional as SchemaLevel
      continue
    }
    return null
  }
  return out
}

export function resolveEnvOverrides(): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const prefix = 'SOVEREIGN_'

  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith(prefix) || value === undefined) continue
    const rest = key.slice(prefix.length)
    if (!rest.includes('__')) continue // bootstrap/legacy single-segment vars are ignored
    const path = resolveSegments(rest.split('__'))
    if (!path) {
      console.warn(`[config] ignoring env override with no matching config path: ${key}`)
      continue
    }

    let coerced: unknown = value
    if (/^\d+$/.test(value)) coerced = Number(value)
    else if (value === 'true') coerced = true
    else if (value === 'false') coerced = false

    let obj = result
    for (let i = 0; i < path.length - 1; i++) {
      if (!(path[i] in obj)) obj[path[i]] = {}
      obj = obj[path[i]] as Record<string, unknown>
    }
    obj[path[path.length - 1]] = coerced
  }

  return result
}
