// @vitest-environment jsdom
// The dictation draft bubble mounted in a live DOM (jsdom, Solid's browser build), wired as ChatView wires it, with an
// owner that republishes the draft on every change the way InputArea does. Covers editing a paused transcript: the
// caret stays where the user types.

import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { Show } from 'solid-js'
import { render } from 'solid-js/web'
import { VoiceDraftBubble } from './VoiceDraftBubble.js'
import {
  clearVoiceDraft,
  publishVoiceDraft,
  voiceDraftFor,
  type VoiceDraft,
  type VoiceDraftActions
} from './voice-draft-store.js'

const THREAD = 't1'

/** InputArea's side of the draft: it holds the text and publishes a new draft object on each change. */
function createOwner(initial: Omit<VoiceDraft, 'threadKey'>) {
  let current: VoiceDraft = { threadKey: THREAD, ...initial }
  const sent: string[] = []
  const publish = (patch: Partial<VoiceDraft>) => {
    current = { ...current, ...patch }
    publishVoiceDraft(current, actions)
  }
  const actions: VoiceDraftActions = {
    edit: () => publish({ state: 'paused', editing: true }),
    change: (text) => publish({ text }),
    done: () => publish({ state: 'streaming', editing: false }),
    send: () => sent.push(current.text)
  }
  publish({})
  return { actions, publish, sent, text: () => current.text }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** What the browser does for one key press in a textarea: insert at the caret, then fire `input`. */
function typeAt(el: HTMLTextAreaElement, ch: string) {
  const at = el.selectionStart
  el.value = el.value.slice(0, at) + ch + el.value.slice(el.selectionEnd)
  el.setSelectionRange(at + ch.length, at + ch.length)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('VoiceDraftBubble: editing a paused transcript', () => {
  let dispose: (() => void) | undefined
  let owner: ReturnType<typeof createOwner> | undefined

  beforeAll(() => {
    // jsdom does no layout, so offsetParent is always null; the bubble focuses only a visible editor.
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement
      }
    })
  })

  afterEach(() => {
    dispose?.()
    if (owner) clearVoiceDraft(owner.actions)
    document.body.innerHTML = ''
  })

  async function mountEditing(text: string) {
    owner = createOwner({ text, state: 'paused', editing: true })
    const root = document.createElement('div')
    document.body.appendChild(root)
    dispose = render(
      () => <Show when={voiceDraftFor(THREAD)}>{(draft) => <VoiceDraftBubble draft={draft()} />}</Show>,
      root
    )
    await flush()
    const editor = root.querySelector('textarea')
    if (!editor) throw new Error('no editor in the bubble')
    return editor
  }

  it('opens the editor focused with the caret at the end', async () => {
    const editor = await mountEditing('hello world')
    expect(document.activeElement).toBe(editor)
    expect(editor.selectionStart).toBe('hello world'.length)
  })

  it('keeps the caret after the typed character when editing mid-text', async () => {
    const editor = await mountEditing('hello world')
    editor.setSelectionRange(5, 5)

    typeAt(editor, ',')
    await flush()
    expect(editor.value).toBe('hello, world')
    expect(owner!.text()).toBe('hello, world')
    expect(editor.selectionStart).toBe(6)
    expect(editor.selectionEnd).toBe(6)

    typeAt(editor, '!')
    await flush()
    expect(editor.value).toBe('hello,! world')
    expect(editor.selectionStart).toBe(7)
  })

  it('sends the edited text on Enter', async () => {
    const editor = await mountEditing('hello world')
    editor.setSelectionRange(5, 5)
    typeAt(editor, ',')
    await flush()

    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(owner!.sent).toEqual(['hello, world'])
  })

  it('keeps the edits when the mic resumes, and shows speech appended after them', async () => {
    const editor = await mountEditing('hello world')
    editor.setSelectionRange(5, 5)
    typeAt(editor, ',')
    await flush()

    // Blur ends the edit and resumes the mic; the stream continues from the edited text.
    editor.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    await flush()
    expect(document.querySelector('textarea')).toBeNull()
    owner!.publish({ text: `${owner!.text()} again` })
    await flush()
    expect(document.querySelector('[data-testid="voice-draft"]')?.textContent).toContain('hello, world again')

    // Editing again opens with the caret at the end of the whole text.
    owner!.actions.edit()
    await flush()
    const again = document.querySelector('textarea')!
    expect(again.value).toBe('hello, world again')
    expect(again.selectionStart).toBe('hello, world again'.length)
  })
})
