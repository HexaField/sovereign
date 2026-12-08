// The phone's planning-graph tab: the graph of the active workspace, nothing while none is active.
import { Show, lazy, type Component } from 'solid-js'
import { activeWorkspace } from '../store.js'

const PlanningDAGView = lazy(() => import('./PlanningDAGView.js'))

const PlanningDAGTab: Component = () => (
  <Show when={activeWorkspace()}>{(ws) => <PlanningDAGView orgId={ws().orgId} />}</Show>
)

export default PlanningDAGTab
