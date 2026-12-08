// One agent route in the thread settings: Harness → Provider → Model → Version.
// Every level lists the full catalogue; an option the route cannot use is
// disabled, with the reason as its tooltip (a harness shows it in the option
// too). A change at one level moves each lower choice that no longer fits to the
// first one that does (repairRoute). A harness that works in a chosen folder
// gets a Folder row.
import { createSignal, For, Show } from 'solid-js'
import {
  formatRoutePrice,
  repairRoute,
  routeAvailability,
  routeOptions,
  ROUTE_LEVELS,
  type AgentRoute,
  type RouteContext,
  type RouteLevel,
  type RouteOption
} from '@sovereign/core/agent-route'

export interface RoutePickerProps {
  /** Section heading: "Main agent" or "Subagents". */
  title: string
  route: AgentRoute
  context: RouteContext
  /** The route comes from the configured default, not the thread. */
  inherited?: boolean
  saving?: boolean
  /** The server's refusal of the last save, if any. */
  error?: string
  /** Save a route every level allows. */
  onChange: (route: AgentRoute) => void
  /** Return to the configured default (subagents only). */
  onReset?: () => void
  /** The saved harness's working folder and the ones to choose from; unset when it takes none. */
  folder?: { cwd: string; choices: string[] }
  onFolder?: (folder: string) => void
}

const LEVEL_LABELS: Record<RouteLevel, string> = {
  harness: 'Harness',
  provider: 'Provider',
  model: 'Model',
  version: 'Version'
}

const selectStyle = (busy: boolean) => ({
  background: 'var(--c-bg)',
  color: 'var(--c-text)',
  border: '1px solid var(--c-border)',
  'border-radius': '6px',
  padding: '2px 6px',
  'max-width': '170px',
  cursor: busy ? 'wait' : 'pointer',
  opacity: busy ? '0.6' : '1'
})

export function RoutePicker(props: RoutePickerProps) {
  // The last choice: shown while it saves, and kept (unsaved, with its reason) when it cannot run.
  // Once the saved route is the same, the props are the truth again.
  const [draft, setDraft] = createSignal<AgentRoute | null>(null)
  const shown = () => {
    const d = draft()
    return d && ROUTE_LEVELS.some((l) => d[l] !== props.route[l]) ? d : props.route
  }
  const availability = () => routeAvailability(shown(), props.context)

  const choose = (level: RouteLevel, id: string) => {
    const next = repairRoute({ ...shown(), [level]: id }, props.context, level)
    setDraft(next)
    if (routeAvailability(next, props.context).ok) props.onChange(next)
  }

  const options = (level: RouteLevel) => {
    const list = routeOptions(shown(), props.context, level)
    const current = shown()[level]
    // A stored id the catalogue does not list still shows, so the select never lies.
    if (current && !list.some((o) => o.id === current)) {
      const a = routeAvailability(shown(), props.context, level)
      list.push({ id: current, label: `${current} (current)`, ok: a.ok, reason: a.ok ? undefined : a.reason })
    }
    return list
  }

  const optionText = (level: RouteLevel, o: RouteOption) => {
    // A greyed harness says why where it is read: a phone shows no tooltip.
    if (level === 'harness' && !o.ok) {
      return o.reason!.includes(o.label) ? o.reason! : `${o.label}: ${o.reason}`
    }
    const price = level === 'version' || level === 'provider' ? formatRoutePrice(o.price) : ''
    return `${price ? `${o.label} · ${price}` : o.label}${o.ok ? '' : ' ✕'}`
  }

  // The folder belongs to the saved harness, so an unsaved choice of another hides it.
  const folder = () => (shown().harness === props.route.harness ? props.folder : undefined)
  const folderOptions = () => {
    const f = folder()!
    return f.choices.includes(f.cwd) ? f.choices : [f.cwd, ...f.choices]
  }

  return (
    <div data-route-picker={props.title} style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
      <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between' }}>
        <span class="text-xs font-medium" style={{ color: 'var(--c-text-heading)' }}>
          {props.title}
        </span>
        <Show when={props.onReset}>
          <Show
            when={!props.inherited}
            fallback={
              <span class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
                default
              </span>
            }
          >
            <button
              type="button"
              class="text-xs"
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--c-accent, var(--c-text-muted))',
                cursor: 'pointer',
                padding: '0'
              }}
              title="Use the configured subagent default"
              disabled={props.saving}
              onClick={() => {
                setDraft(null)
                props.onReset?.()
              }}
            >
              Use default
            </button>
          </Show>
        </Show>
      </div>
      <For each={ROUTE_LEVELS}>
        {(level) => (
          <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between' }}>
            <span class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
              {LEVEL_LABELS[level]}
            </span>
            <select
              class="text-xs"
              aria-label={`${props.title} ${LEVEL_LABELS[level]}`}
              data-level={level}
              style={selectStyle(!!props.saving)}
              disabled={props.saving}
              value={shown()[level]}
              onChange={(e) => choose(level, e.currentTarget.value)}
            >
              <For each={options(level)}>
                {(o) => (
                  <option
                    value={o.id}
                    disabled={!o.ok && o.id !== shown()[level]}
                    title={o.ok ? undefined : o.reason}
                    selected={o.id === shown()[level]}
                  >
                    {optionText(level, o)}
                  </option>
                )}
              </For>
            </select>
          </div>
        )}
      </For>
      <Show when={folder()}>
        {(f) => (
          <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between' }}>
            <span class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
              Folder
            </span>
            <select
              class="text-xs"
              aria-label={`${props.title} Folder`}
              data-level="folder"
              style={selectStyle(!!props.saving)}
              title={f().cwd}
              disabled={props.saving}
              value={f().cwd}
              onChange={(e) => props.onFolder?.(e.currentTarget.value)}
            >
              <For each={folderOptions()}>
                {(path) => (
                  <option value={path} disabled={!path} selected={path === f().cwd}>
                    {path || 'Choose a folder'}
                  </option>
                )}
              </For>
            </select>
          </div>
        )}
      </Show>
      <Show when={props.error ?? (!availability().ok ? (availability() as { reason: string }).reason : undefined)}>
        {(reason) => (
          <div class="text-xs" role="alert" style={{ color: 'var(--c-danger, #d9534f)' }}>
            {reason()}
          </div>
        )}
      </Show>
    </div>
  )
}
