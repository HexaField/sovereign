// Which project's goals to show: the Goals tab and the Timeline's Goals setting share one choice, kept in this browser.

import { createSignal, For, onMount, Show, type Accessor, type Component } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import { pickMembrane, type MembraneMeta } from '../forge/membrane.js'

const LS_KEY = 'sovereign:goals:membrane'

const readChoice = (): string | null => {
  try {
    return localStorage.getItem(LS_KEY)
  } catch {
    return null
  }
}

export interface GoalMembrane {
  membranes: Accessor<MembraneMeta[]>
  /** The shown project's id; null while the list loads or when there is none. */
  current: Accessor<string | null>
  loaded: Accessor<boolean>
  choose: (id: string) => void
}

export function createGoalMembrane(): GoalMembrane {
  const [membranes, setMembranes] = createSignal<MembraneMeta[]>([])
  const [chosen, setChosen] = createSignal<string | null>(readChoice())
  const [loaded, setLoaded] = createSignal(false)
  onMount(async () => {
    try {
      const res = await apiFetch('/api/membranes')
      if (res.ok) setMembranes(((await res.json()) as { membranes?: MembraneMeta[] }).membranes ?? [])
    } catch {
      /* the list stays empty */
    }
    setLoaded(true)
  })
  return {
    membranes,
    loaded,
    current: () => pickMembrane(membranes(), { chosen: chosen() }),
    choose: (id) => {
      setChosen(id)
      try {
        localStorage.setItem(LS_KEY, id)
      } catch {
        /* storage full or disabled */
      }
    }
  }
}

/** The project switcher. It shows only when there is more than one project. */
export const GoalMembraneSelect: Component<{ state: GoalMembrane }> = (props) => (
  <Show when={props.state.membranes().length > 1}>
    <select
      class="min-h-8 max-w-[10rem] min-w-0 truncate rounded border px-1 text-xs"
      style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }}
      aria-label="Project"
      data-testid="goals-project"
      onChange={(e) => props.state.choose(e.currentTarget.value)}
    >
      <For each={props.state.membranes()}>
        {(m) => (
          <option value={m.id} selected={m.id === props.state.current()}>
            {m.name}
          </option>
        )}
      </For>
    </select>
  </Show>
)
