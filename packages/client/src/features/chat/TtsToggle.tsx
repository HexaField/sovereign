// Header speaker button — this device's speech mute. Every tab under the
// device name and its voice node show the same state (device-mute-store.ts).
// A device without a name has no mute, so the button hides.

import { Show } from 'solid-js'
import { deviceName } from '../settings/device-name.js'
import { deviceMuted, toggleDeviceMute } from '../voice/device-mute-store.js'

export function TtsToggle() {
  const label = () => (deviceMuted() ? 'Unmute speech' : 'Mute speech')

  return (
    <Show when={deviceName()}>
      <button
        type="button"
        class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-none transition-colors"
        style={{
          color: deviceMuted() ? 'var(--c-danger)' : 'var(--c-text)',
          background: deviceMuted() ? 'rgba(255,74,106,0.1)' : 'transparent'
        }}
        onClick={() => toggleDeviceMute()}
        title={label()}
        aria-label={label()}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <Show
            when={deviceMuted()}
            fallback={
              <>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
              </>
            }
          >
            <line x1="23" y1="9" x2="17" y2="15" />
            <line x1="17" y1="9" x2="23" y2="15" />
          </Show>
        </svg>
      </button>
    </Show>
  )
}
