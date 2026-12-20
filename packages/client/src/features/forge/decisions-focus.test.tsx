// @vitest-environment jsdom
// The Decisions view in a DOM (Solid's browser build): a refresh of the list (each forge.updated reloads it, with new
// objects) must not re-create the decision being answered, or its answer box loses focus mid-typing.

import { describe, it, expect, afterEach } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { Decision } from '@sovereign/core'
import { STALE_RESOLUTION } from '@sovereign/core/forge'
import DecisionsView from './DecisionsView.js'
import type { ForgeApi } from './api.js'
import type { ThreadChoice } from './NodeCard.js'

const decision = (id: string, over: Partial<Decision> = {}): Decision => ({
  id: `forge-decision://acme/${id}`,
  membrane: 'acme',
  question: `Question ${id}?`,
  options: ['Yes', 'No'],
  threadId: 't1',
  group: 'release',
  status: 'open',
  createdAt: '2026-11-01T10:00:00.000Z',
  ...over
})

/** What a reload hands the view: equal data, every object new. */
const fresh = (list: Decision[]): Decision[] => structuredClone(list)

// Node's own `localStorage` global (unset without --localstorage-file) shadows jsdom's: the view reads its filters here.
const stored = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, String(v)),
    removeItem: (k: string) => void stored.delete(k),
    clear: () => stored.clear()
  },
  writable: true
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})

function mount(list: Decision[], groupBy: 'thread' | 'group' = 'thread', api: ForgeApi = {} as ForgeApi) {
  localStorage.setItem('sovereign:forge:decisions:filters', JSON.stringify({ status: 'open', groupBy }))
  const [decisions, setDecisions] = createSignal(list)
  const [threads, setThreads] = createSignal<ThreadChoice[]>([{ id: 't1', label: 'Indexer' }])
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <DecisionsView
        all={false}
        membranes={[{ id: 'acme', name: 'Acme', workspaceIds: [] }]}
        api={api}
        decisions={decisions()}
        loading={false}
        error={null}
        reload={async () => {}}
        threads={threads}
        onOpenThread={() => {}}
        onSelectNode={() => {}}
      />
    ),
    root
  )
  return { root, decisions, setDecisions, setThreads }
}

const answerBox = (root: HTMLElement, question: string): HTMLTextAreaElement => {
  const row = [...root.querySelectorAll<HTMLElement>('[data-testid="decision-row"]')].find((r) =>
    r.textContent?.includes(question)
  )
  const box = row?.querySelector<HTMLTextAreaElement>('[data-testid="decision-answer"]')
  if (!box) throw new Error(`no answer box for ${question}`)
  return box
}

const type = (box: HTMLTextAreaElement, text: string): void => {
  box.focus()
  box.value = text
  box.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

describe('DecisionsView: answering while the list refreshes', () => {
  for (const groupBy of ['thread', 'group'] as const) {
    it(`keeps the answer box, its focus and its text across a reload of equal data (grouped by ${groupBy})`, () => {
      const { root, decisions, setDecisions } = mount([decision('a'), decision('b')], groupBy)
      const box = answerBox(root, 'Question a?')
      type(box, 'Because the index is rebuilt nightly')
      expect(document.activeElement).toBe(box)

      setDecisions(fresh(decisions()))

      expect(box.isConnected).toBe(true)
      expect(answerBox(root, 'Question a?')).toBe(box)
      expect(document.activeElement).toBe(box)
      expect(box.value).toBe('Because the index is rebuilt nightly')
    })
  }

  it('keeps them when another decision changes, arrives or goes', () => {
    const { root, decisions, setDecisions } = mount([decision('a'), decision('b'), decision('c')])
    const box = answerBox(root, 'Question a?')
    type(box, 'Ship it')

    setDecisions(fresh(decisions()).map((d) => (d.id.endsWith('/b') ? { ...d, question: 'Question b, reworded?' } : d)))
    expect(document.activeElement).toBe(box)

    setDecisions([...fresh(decisions()).filter((d) => !d.id.endsWith('/c')), decision('d', { threadId: 't2' })])
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('Ship it')
    expect(root.textContent).toContain('Question b, reworded?')
    expect(root.textContent).toContain('Question d?')
    expect(root.textContent).not.toContain('Question c?')
  })

  it('keeps them when the thread list refreshes', () => {
    const { root, setThreads } = mount([decision('a')])
    const box = answerBox(root, 'Question a?')
    type(box, 'Later')

    setThreads([{ id: 't1', label: 'Indexer', lastActivity: 2 }])

    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('Later')
  })

  it('shows a refreshed decision in place: the row follows the new data', () => {
    const { root, decisions, setDecisions } = mount([decision('a')])
    const box = answerBox(root, 'Question a?')
    type(box, 'Yes, with a flag')

    setDecisions(fresh(decisions()).map((d) => ({ ...d, question: 'Question a, reworded?' })))

    expect(answerBox(root, 'Question a, reworded?')).toBe(box)
    expect(document.activeElement).toBe(box)
  })
})

describe('DecisionsView: Stale', () => {
  it('marks a decision stale and sends the stale answer with the batch', async () => {
    const bodies: Array<{ membrane: string; items: Array<{ id: string; resolution: string }> }> = []
    const api = {
      resolveDecisions: async (body: (typeof bodies)[number]) => {
        bodies.push(body)
        return { resolved: [], deliveries: [] }
      }
    } as unknown as ForgeApi
    const { root } = mount([decision('a'), decision('b')], 'thread', api)
    const rowA = [...root.querySelectorAll<HTMLElement>('[data-testid="decision-row"]')].find((r) =>
      r.textContent?.includes('Question a?')
    )!
    const stale = rowA.querySelector<HTMLButtonElement>('[data-testid="decision-stale"]')!
    expect(stale.textContent?.trim()).toBe('Stale')
    expect(stale.title).toBe('No longer valid or needed. The thread checks it.')
    const send = root.querySelector<HTMLButtonElement>('[data-testid="decisions-resolve-send"]')!
    expect(send.disabled).toBe(true)

    stale.click()
    expect(stale.getAttribute('aria-pressed')).toBe('true')
    expect(send.textContent).toContain('Resolve 1')
    send.click()
    await new Promise((r) => setTimeout(r, 0))

    expect(bodies).toEqual([{ membrane: 'acme', items: [{ id: decision('a').id, resolution: STALE_RESOLUTION }] }])
  })
})
