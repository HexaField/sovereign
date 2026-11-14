// Renders a workspace tab's panel for one layout, from the tab registry.
import { lazy, type Component } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import * as Icons from '../../ui/icons.js'
import {
  panelLoader,
  type IconName,
  type PanelLoader,
  type WorkspaceLayout,
  type WorkspaceTabId
} from './tab-registry.js'

// One lazy component per loader, so a panel two layouts share (or a re-render) is not a new component each time.
const lazyPanels = new Map<PanelLoader, Component>()
function lazyPanel(loader: PanelLoader): Component {
  let panel = lazyPanels.get(loader)
  if (!panel) lazyPanels.set(loader, (panel = lazy(loader)))
  return panel
}

/** The panel `layout` shows for tab `id`; nothing when the layout has none. */
export const TabPanel: Component<{ id: WorkspaceTabId; layout: WorkspaceLayout }> = (props) => {
  const panel = () => {
    const loader = panelLoader(props.id, props.layout)
    return loader ? lazyPanel(loader) : undefined
  }
  return <Dynamic component={panel()} />
}

export const TabIcon: Component<{ icon: IconName; class?: string }> = (props) => (
  <Dynamic component={Icons[props.icon]} class={props.class} />
)
