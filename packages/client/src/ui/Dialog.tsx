// The modal dialog and its buttons.

import type { Component, JSX } from 'solid-js'

export const card = { background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }
export const outline = { 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'transparent' }
const filled = { 'border-color': 'var(--c-accent)', color: '#fff', background: 'var(--c-accent)' }
const danger = { 'border-color': 'var(--c-danger, #ef4444)', color: '#fff', background: 'var(--c-danger, #ef4444)' }

export const Button: Component<{
  children: JSX.Element
  onClick: () => void
  primary?: boolean
  /** The button deletes or destroys something. */
  danger?: boolean
  disabled?: boolean
  label?: string
}> = (props) => (
  <button
    type="button"
    class="shrink-0 cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium disabled:cursor-default disabled:opacity-40"
    style={props.danger ? danger : props.primary ? filled : outline}
    disabled={props.disabled}
    aria-label={props.label}
    onClick={() => props.onClick()}
  >
    {props.children}
  </button>
)

export const Dialog: Component<{ title: string; onClose: () => void; children: JSX.Element }> = (props) => (
  <div
    class="fixed inset-0 z-50 flex items-center justify-center p-3"
    style={{ background: 'rgba(0,0,0,0.5)' }}
    onClick={(e) => {
      if (e.target === e.currentTarget) props.onClose()
    }}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label={props.title}
      tabindex="-1"
      ref={(el) => queueMicrotask(() => el.focus())}
      on:keydown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation()
        props.onClose()
      }}
      class="flex max-h-[80vh] w-full max-w-md flex-col gap-3 rounded-xl border p-4 shadow-2xl outline-none"
      style={card}
    >
      <h2 class="text-sm font-semibold">{props.title}</h2>
      {props.children}
    </div>
  </div>
)
