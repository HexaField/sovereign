// The Claude model catalog: which Anthropic ids map to which family, and the
// native context window each family gets. Kept free of imports so consumers
// that only need the model → window mapping (the context-metrics report
// worker) can use it without loading the backend and its SDK.

export const PROVIDER = 'anthropic'
export const DEFAULT_CONTEXT_WINDOW = 200000

/** Native window of a Claude model id or alias: 1M from Opus/Sonnet 4.6 on
 *  (and any `[1m]` variant), 200K for Haiku and older models. */
export function nativeContextWindow(bare: string): number {
  if (/\[1m\]$/i.test(bare)) return 1_000_000
  const id = bare.replace(/\[.*\]$/, '')
  if (/haiku/.test(id)) return DEFAULT_CONTEXT_WINDOW
  const v = /^claude-(?:opus|sonnet|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (!v) return 1_000_000 // aliases (opus, sonnet, fable, opusplan) track the latest
  const [major, minor] = [Number(v[1]), Number(v[2] ?? 0)]
  return major > 4 || (major === 4 && minor >= 6) ? 1_000_000 : DEFAULT_CONTEXT_WINDOW
}

/**
 * Curated Anthropic model catalog, grouped by family. Each family exposes a
 * bare "latest" alias (`opus` — resolved to the provider's current pin) plus
 * version-pinned ids (`claude-opus-4-6`) so a thread can be held on a specific
 * release. The bundled `@anthropic-ai/claude-agent-sdk` accepts both forms and
 * passes them through to the model endpoint unchanged.
 *
 * Naming caveat: the 4-series always pins a minor (`claude-opus-4-6`); the
 * 5-series mixes bare ids (`claude-opus-5`) with minor ones (`claude-opus-5-5`).
 * Each id below passed a live `claude --model <id> -p …` call before listing.
 */
interface CatalogFamily {
  family: string
  familyLabel: string
  versions: Array<{ id: string; version: string | null; versionLabel: string }>
}

export const MODEL_CATALOG: CatalogFamily[] = [
  {
    family: 'fable',
    familyLabel: 'Fable',
    versions: [
      { id: 'claude-fable-5-2', version: '5.2', versionLabel: '5.2' },
      { id: 'claude-fable-5-1', version: '5.1', versionLabel: '5.1' },
      { id: 'claude-fable-5', version: '5', versionLabel: '5' }
    ]
  },
  {
    family: 'opus',
    familyLabel: 'Opus',
    versions: [
      { id: 'opus', version: null, versionLabel: 'Latest' },
      { id: 'claude-opus-5-5', version: '5.5', versionLabel: '5.5' },
      { id: 'claude-opus-5', version: '5', versionLabel: '5' },
      { id: 'claude-opus-4-8', version: '4.8', versionLabel: '4.8' },
      { id: 'claude-opus-4-7', version: '4.7', versionLabel: '4.7' },
      { id: 'claude-opus-4-6', version: '4.6', versionLabel: '4.6' },
      { id: 'claude-opus-4-5', version: '4.5', versionLabel: '4.5' }
    ]
  },
  {
    family: 'sonnet',
    familyLabel: 'Sonnet',
    versions: [
      { id: 'sonnet', version: null, versionLabel: 'Latest' },
      { id: 'claude-sonnet-5-5', version: '5.5', versionLabel: '5.5' },
      { id: 'claude-sonnet-5', version: '5', versionLabel: '5' },
      { id: 'claude-sonnet-4-6', version: '4.6', versionLabel: '4.6' },
      { id: 'claude-sonnet-4-5', version: '4.5', versionLabel: '4.5' }
    ]
  },
  {
    family: 'haiku',
    familyLabel: 'Haiku',
    versions: [
      { id: 'haiku', version: null, versionLabel: 'Latest' },
      { id: 'claude-haiku-5-5', version: '5.5', versionLabel: '5.5' },
      { id: 'claude-haiku-4-5', version: '4.5', versionLabel: '4.5' }
    ]
  },
  {
    family: 'opusplan',
    familyLabel: 'Opus Plan',
    versions: [{ id: 'opusplan', version: null, versionLabel: 'Default' }]
  }
]

/** Strip a leading "anthropic/" if present so callers can pass either form. */
export function bareModelName(model: string): string {
  return model.startsWith(`${PROVIDER}/`) ? model.slice(PROVIDER.length + 1) : model
}

/**
 * Resolve a model id/alias to its catalog family (`opus`, `sonnet`, …) so
 * family-keyed config (e.g. `modelContextWindows.opus`) keeps applying to
 * version-pinned ids like `claude-opus-4-6`. Falls back to a prefix match for
 * ids not in the catalog.
 */
export function familyForModel(model: string | null | undefined): string | null {
  if (!model) return null
  const bare = bareModelName(model)
  const inCatalog = MODEL_CATALOG.find((c) => c.versions.some((v) => v.id === bare))
  if (inCatalog) return inCatalog.family
  // Also bare aliases the catalog lacks (`fable`, `opus[1m]`).
  const m = /^claude-(fable|opus|sonnet|haiku)|^(fable|opus|sonnet|haiku)\b/.exec(bare)
  return m ? (m[1] ?? m[2]) : null
}

/** The context window the claude-code backend gives `model` when nothing
 *  overrides it (no per-thread window, no `modelContextWindows` config); null
 *  when the id names no catalog family. */
export function defaultContextWindowForModel(model: string | null | undefined): number | null {
  if (!model) return null
  const bare = bareModelName(model)
  return familyForModel(bare) ? nativeContextWindow(bare) : null
}
