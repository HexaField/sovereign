// The Work view's header row on a desktop: the sort and the horizon of the list, and at the right end the view picker
// that leads back to Files. The row is as tall as the file view's header (h-10); the picker's menu hangs under it.
import type { Component } from 'solid-js'
import { setWorkspaceView } from '../workspace/store.js'
import { ViewPicker } from '../workspace/ViewPicker.js'
import { HorizonSelect, SortSelect } from './HorizonSelect.js'

export const ReviewHeader: Component = () => (
  <div
    class="flex h-10 shrink-0 items-center gap-2 border-b pl-3"
    style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
    data-testid="review-top-row"
  >
    <div class="ml-auto flex items-center gap-2">
      <SortSelect />
      <HorizonSelect />
    </div>
    <div class="flex h-full shrink-0 border-l" style={{ 'border-color': 'var(--c-border)' }}>
      <ViewPicker align="right" onSelect={setWorkspaceView} />
    </div>
  </div>
)
