// A text field with a microphone button: type, or tap the mic and talk. The text
// follows the speech as it is recognised; tap again to pause. Test ids: `<testid>` is
// the field, `<testid>-mic` the button.

import { Show, type Component } from 'solid-js'
import { createDictation } from './dictation.js'

export const MicIcon: Component<{ size?: number }> = (p) => (
  <svg
    width={p.size ?? 14}
    height={p.size ?? 14}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
    <line x1="12" y1="19" x2="12" y2="22" />
  </svg>
)

/** The mic button alone, for a field that is laid out elsewhere. */
export const MicButton: Component<{
  value: () => string
  onText: (text: string) => void
  testid: string
  label?: string
}> = (p) => {
  const d = createDictation(p.value, p.onText)
  return (
    <button
      type="button"
      class={`inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border ${d.listening() ? 'animate-mic-pulse' : ''}`}
      style={{
        'border-color': d.listening() ? 'var(--c-accent)' : 'var(--c-border)',
        color: d.listening() ? 'var(--c-accent)' : d.failed() ? 'var(--c-danger, #c0392b)' : 'var(--c-text)',
        background: 'var(--c-bg)'
      }}
      onClick={() => void d.toggle()}
      aria-label={p.label ?? 'Dictate'}
      aria-pressed={d.listening()}
      title={d.failed() ? 'Microphone unavailable' : d.listening() ? 'Pause dictation' : 'Dictate'}
      data-testid={`${p.testid}-mic`}
    >
      <MicIcon />
    </button>
  )
}

const DictateField: Component<{
  value: string
  onInput: (text: string) => void
  placeholder?: string
  testid: string
  /** A taller, wrapping field for markdown. Default: one line. */
  multiline?: boolean
  onEnter?: () => void
  label?: string
}> = (p) => {
  const style = {
    'border-color': 'var(--c-border)',
    color: 'var(--c-text)',
    background: 'var(--c-bg)'
  }
  return (
    <div class="flex items-start gap-1.5">
      <Show
        when={p.multiline}
        fallback={
          <input
            class="min-h-8 min-w-0 flex-1 rounded border px-2 py-1 text-sm"
            style={style}
            value={p.value}
            placeholder={p.placeholder}
            aria-label={p.label ?? p.placeholder}
            onInput={(e) => p.onInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && p.onEnter) {
                e.preventDefault()
                p.onEnter()
              }
            }}
            data-testid={p.testid}
          />
        }
      >
        <textarea
          class="min-h-16 min-w-0 flex-1 resize-y rounded border px-2 py-1 text-sm"
          style={style}
          rows={3}
          value={p.value}
          placeholder={p.placeholder}
          aria-label={p.label ?? p.placeholder}
          onInput={(e) => p.onInput(e.currentTarget.value)}
          data-testid={p.testid}
        />
      </Show>
      <MicButton
        value={() => p.value}
        onText={p.onInput}
        testid={p.testid}
        label={`Dictate ${p.label ?? p.placeholder ?? ''}`.trim()}
      />
    </div>
  )
}

export default DictateField
