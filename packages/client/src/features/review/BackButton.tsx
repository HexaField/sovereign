// The phone's Back: one screen up in the Review view.

import type { Component } from 'solid-js'

export const BackButton: Component<{ onBack: () => void; class?: string }> = (props) => (
  <button
    type="button"
    class={`cursor-pointer rounded border border-[var(--c-border)] bg-transparent px-2 py-1 text-xs text-[var(--c-text)] ${props.class ?? ''}`}
    onClick={() => props.onBack()}
  >
    Back
  </button>
)
