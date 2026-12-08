// The Forge's membrane switcher (desktop header and phone bar): every
// membrane, plus "All membranes" when there are several. Each option carries
// its own `selected` (membraneOptions), so the select shows the membrane whose
// data is shown even when the options arrive after the value.

import { For, type Component } from 'solid-js'
import { membraneOptions, type MembraneMeta, type MembraneScope } from './membrane.js'

const MembraneSelect: Component<{
  membranes: MembraneMeta[]
  scope: MembraneScope
  onChoose: (value: string) => void
  class: string
  style: Record<string, string>
}> = (props) => (
  <select
    class={props.class}
    style={props.style}
    onChange={(e) => props.onChoose(e.currentTarget.value)}
    aria-label="Membrane"
    data-testid="forge-membrane"
  >
    <For each={membraneOptions(props.membranes, props.scope)}>
      {(o) => (
        <option value={o.value} selected={o.selected}>
          {o.label}
        </option>
      )}
    </For>
  </select>
)

export default MembraneSelect
