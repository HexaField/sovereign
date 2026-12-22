// @vitest-environment jsdom
// A user turn with uploaded files shows each one as the file chip agent replies use: from the optimistic text and from
// history alike (both carry the same `📎 name (path)` lines). The chip keeps the original name as its label.

import { describe, it, expect, afterEach } from 'vitest'
import { render } from 'solid-js/web'
import type { ParsedTurn } from '@sovereign/core'
import { MessageBubble } from './MessageBubble.js'

const turn = (content: string): ParsedTurn => ({ role: 'user', content, timestamp: 1_700_000_000_000 }) as ParsedTurn

describe('MessageBubble upload chips', () => {
  let dispose: (() => void) | undefined
  afterEach(() => {
    dispose?.()
    document.body.innerHTML = ''
  })

  function mount(content: string) {
    const root = document.body.appendChild(document.createElement('div'))
    dispose = render(() => <MessageBubble turn={turn(content)} />, root)
    return root
  }

  const body =
    'see these\n\n📎 shot.png (/data/uploads/ab12cd34-shot.png)\n📎 notes.txt (/data/uploads/ef56ab78-notes.txt)'

  it('renders each upload as a file chip with the original name and the stored path', () => {
    const root = mount(body)
    const chips = [...root.querySelectorAll<HTMLElement>('.file-chip')]
    expect(chips.map((c) => c.dataset.filePath)).toEqual([
      '/data/uploads/ab12cd34-shot.png',
      '/data/uploads/ef56ab78-notes.txt'
    ])
    expect(chips[0].textContent).toContain('shot.png')
    expect(chips[0].textContent).not.toContain('ab12cd34')
    expect(chips[0].querySelector('.file-chip-copy')?.getAttribute('data-copy-path')).toBe(
      '/data/uploads/ab12cd34-shot.png'
    )
    expect(root.textContent).toContain('see these')
    expect(root.textContent).not.toContain('📎')
  })

  it('leaves a message without uploads as it was', () => {
    const root = mount('plain words')
    expect(root.querySelector('.file-chip')).toBeNull()
    expect(root.textContent).toContain('plain words')
  })

  it('renders the history form, where the backend adds its own `[File attached]` line, as one chip per file', () => {
    const root = mount(`${body}\n[File attached: notes.txt — /data/uploads/99999999-notes.txt]`)
    expect([...root.querySelectorAll<HTMLElement>('.file-chip')].map((c) => c.dataset.filePath)).toEqual([
      '/data/uploads/ab12cd34-shot.png',
      '/data/uploads/ef56ab78-notes.txt'
    ])
    expect(root.textContent).not.toContain('File attached')
  })

  it('renders a message of only uploads', () => {
    const root = mount('📎 shot.png (/data/uploads/ab12cd34-shot.png)')
    expect(root.querySelectorAll('.file-chip')).toHaveLength(1)
  })
})

describe('MessageBubble pushed messages', () => {
  let dispose: (() => void) | undefined
  afterEach(() => {
    dispose?.()
    document.body.innerHTML = ''
  })

  function mount(t: ParsedTurn) {
    const root = document.body.appendChild(document.createElement('div'))
    dispose = render(() => <MessageBubble turn={t} />, root)
    return root
  }

  it('renders a message an AD4M wake pushed into the thread as a card, not a user bubble', () => {
    const root = mount({ ...turn('[AD4M probable reply] You wrote in this space.'), origin: { modality: 'ad4m' } })
    const card = root.querySelector('.msg-assistant')
    expect(card?.textContent).toContain('Coasys')
    expect(root.querySelector('.justify-end')).toBeNull()
  })

  it('keeps a voice message as a user bubble', () => {
    const root = mount({ ...turn('turn the lights off'), origin: { modality: 'voice' } })
    expect(root.querySelector('.justify-end')?.textContent).toContain('turn the lights off')
  })
})
