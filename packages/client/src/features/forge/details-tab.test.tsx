// @vitest-environment jsdom
// The Details tab of a node card and the stream card's milestone, in a DOM with a fake fetch (never a live server).

import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'solid-js/web'
import type { ConceptTree, ForgeMilestone, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import NodeCardBox from './NodeCardBox.js'
import StreamCard from './StreamCard.js'
import { createForgeApi } from './api.js'
import { change, edge, stream, task } from './test-fixtures.js'

// Node's own `localStorage` global shadows jsdom's: the card keeps its tab here.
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
let root: HTMLElement
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})

const milestones: ForgeMilestone[] = [
  { id: 'closed', name: 'Closed beta' },
  { id: 'open', name: 'Open beta' }
]
const trees: ConceptTree[] = [
  {
    repo: 'org/app',
    ref: 'abc',
    pages: [
      { id: 'README.md', title: 'Overview', parent: null },
      { id: 'sync.md', title: 'Sync', parent: 'README.md' }
    ]
  }
]

interface Sent {
  method: string
  url: string
  body?: unknown
}

function mount(
  node: WorkNode,
  extra: { nodes?: WorkNode[]; edges?: WorkEdge[]; answer?: { status: number; json: unknown } } = {}
) {
  const sent: Sent[] = []
  const focused: string[] = []
  let changed = 0
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? 'GET',
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    })
    const a = extra.answer ?? { status: 200, json: {} }
    return new Response(JSON.stringify(a.json), { status: a.status })
  }) as typeof globalThis.fetch
  const all = [node, ...(extra.nodes ?? [])]
  localStorage.setItem('sovereign:forge:card-tab', 'details')
  root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <NodeCardBox
        node={node}
        nodesById={new Map(all.map((n) => [n.id, n]))}
        edges={extra.edges ?? []}
        streams={[stream('s1', 'Auth')]}
        membrane="acme"
        api={createForgeApi(fetch)}
        threads={() => []}
        milestones={milestones}
        concepts={trees}
        onFocus={(id) => focused.push(id)}
        onClose={() => {}}
        onOpenThread={() => {}}
        onChanged={() => void changed++}
      />
    ),
    root
  )
  return { sent, focused, changes: () => changed }
}

const id = (testid: string) => root.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
const all = (testid: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`)]
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
const choose = (el: HTMLElement | null, value: string) => {
  const s = el as HTMLSelectElement
  s.value = value
  s.dispatchEvent(new Event('change', { bubbles: true }))
}
const type = (el: HTMLElement | null, value: string) => {
  const i = el as HTMLInputElement
  i.value = value
  i.dispatchEvent(new Event('input', { bubbles: true }))
}
async function until(ready: () => unknown): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ready()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`never happened: ${ready}\n${root.innerHTML.slice(0, 2000)}`)
}

describe('the Details tab', () => {
  it('is the fourth tab of a change and the second of other nodes', () => {
    mount(change('org/app', 1))
    expect([...root.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual([
      'Overview',
      'Review',
      'Graph diff',
      'Details'
    ])
    dispose!()
    document.body.innerHTML = ''
    mount(task('a'))
    expect([...root.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual(['Overview', 'Details'])
    expect(id('forge-card-details-panel')!.classList.contains('hidden')).toBe(false)
    expect(id('forge-card-overview')!.classList.contains('hidden')).toBe(true)
    // It is not a wide tab: the card stays a side box.
    expect(id('forge-card-box')!.className).not.toContain('inset-0')
  })

  it('lets its values shrink to the card: a long option or warning never widens it past its edge', () => {
    mount(task('a', { milestone: { id: 'open', source: 'own', neededSooner: 'closed' } }))
    // A plain 1fr track grows to its widest select's options; minmax(0,1fr) keeps the card's width.
    expect(id('forge-card-details-grid')!.className).toContain('grid-cols-[auto_minmax(0,1fr)]')
    const values = [...id('forge-card-details-grid')!.querySelectorAll('dd')]
    expect(values.length).toBeGreaterThan(0)
    for (const dd of values) expect(dd.classList.contains('min-w-0')).toBe(true)
  })

  it('shows where the milestone comes from, warns, and sets or clears it with a PUT to place', async () => {
    const t = task('a', { milestone: { id: 'open', source: 'own', neededSooner: 'closed' } })
    const { sent, changes } = mount(t)
    expect(id('forge-card-milestone-source')!.textContent).toBe('own tag')
    expect(id('forge-card-milestone-warning')!.textContent).toContain('Closed beta')
    choose(id('forge-card-milestone'), 'closed')
    await until(() => sent.length)
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      url: `/api/forge/nodes/${encodeURIComponent(t.id)}/place?membrane=acme`,
      body: { milestone: 'closed' }
    })
    await until(() => changes() === 1)
    click(id('forge-card-milestone-clear'))
    await until(() => sent.length === 2)
    expect(sent[1].body).toEqual({ milestone: null })
  })

  it('names an inherited milestone by its source and offers no Clear', () => {
    mount(task('a', { milestone: { id: 'open', source: 'stream', from: 's1' } }))
    expect(id('forge-card-milestone-source')!.textContent).toBe('from stream Auth')
    expect(id('forge-card-milestone-clear')).toBeNull()
  })

  it('places the concept and edits the label', async () => {
    const t = task('a', { concept: { repo: 'org/app', page: 'sync.md' } })
    const { sent } = mount(t)
    expect((id('forge-card-concept') as HTMLSelectElement).value).toBe('org/app:sync.md')
    choose(id('forge-card-concept'), 'org/app:README.md')
    await until(() => sent.length)
    expect(sent[0].body).toEqual({ concept: { repo: 'org/app', page: 'README.md' } })
    choose(id('forge-card-concept'), '#none')
    await until(() => sent.length === 2)
    expect(sent[1].body).toEqual({ concept: { none: true } })

    const label = id('forge-card-label') as HTMLInputElement
    label.value = 'Peer sync'
    label.dispatchEvent(new FocusEvent('blur'))
    await until(() => sent.length === 3)
    expect(sent[2].body).toEqual({ label: 'Peer sync' })
  })

  it('lists prerequisites with ✕ on the user-added ones only, and what needs the node', async () => {
    const a = task('a')
    const b = task('b')
    const c = task('c')
    const edges = [edge(a, b, 'depends-on', { source: 'user' }), edge(a, c, 'depends-on'), edge(c, a, 'related')]
    const d = task('d')
    const { sent, focused } = mount(a, { nodes: [b, c, d], edges: [...edges, edge(d, a, 'depends-on')] })
    expect(all('forge-card-depends-open').map((e) => e.textContent)).toEqual([
      expect.stringContaining('Task b'),
      expect.stringContaining('Task c')
    ])
    expect(all('forge-card-depends-remove')).toHaveLength(1)
    expect(all('forge-card-needed-open').map((e) => e.textContent)).toEqual([expect.stringContaining('Task d')])
    click(all('forge-card-needed-open')[0])
    expect(focused).toEqual([d.id])
    click(all('forge-card-depends-remove')[0])
    await until(() => sent.length)
    expect(sent[0].method).toBe('DELETE')
    expect(sent[0].url).toBe(`/api/forge/edges/${encodeURIComponent(a.id)}/${encodeURIComponent(b.id)}/depends-on`)
  })

  it('offers only nodes that close no loop, adds one, and shows the server’s 409 message', async () => {
    const a = task('a', { title: 'Alpha work' })
    const b = task('b', { title: 'Beta work' })
    const c = task('c', { title: 'Gamma work' })
    // b depends on a: so a may not depend on b.
    const { sent } = mount(a, {
      nodes: [b, c],
      edges: [edge(b, a, 'depends-on')],
      answer: { status: 409, json: { error: 'That would make a loop.' } }
    })
    type(id('forge-card-depends-add'), 'work')
    await until(() => all('forge-card-depends-option').length)
    expect(all('forge-card-depends-option').map((o) => o.textContent)).toEqual(['Gamma work'])
    click(all('forge-card-depends-option')[0])
    await until(() => id('forge-card-details-error'))
    expect(sent[0]).toMatchObject({
      method: 'POST',
      url: '/api/forge/edges',
      body: { membrane: 'acme', kind: 'depends-on', from: a.id, to: c.id }
    })
    expect(id('forge-card-details-error')!.textContent).toBe('That would make a loop.')
  })
})

describe('a task card', () => {
  it('shows its description as Markdown', () => {
    mount(task('a', { description: 'Make **sync** work.\n\n- peers\n- relays' }))
    const d = id('forge-card-description')!
    expect(d.querySelector('strong')?.textContent).toBe('sync')
    expect(d.querySelectorAll('li')).toHaveLength(2)
  })

  it('shows no description block for other nodes', () => {
    mount(change('org/app', 2))
    expect(id('forge-card-description')).toBeNull()
  })
})

describe('the stream card milestone', () => {
  it('sets and clears the stream’s milestone with a PUT to place on the stream id', async () => {
    const sent: Sent[] = []
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : undefined
      })
      return new Response('{}', { status: 200 })
    }) as typeof globalThis.fetch
    const streams: WorkStream[] = [stream('s1', 'Auth', { milestone: 'open' })]
    root = document.body.appendChild(document.createElement('div'))
    dispose = render(
      () => (
        <StreamCard
          streamId="s1"
          streams={streams}
          nodes={[]}
          membrane="acme"
          api={createForgeApi(fetch)}
          milestones={milestones}
          onOpen={() => {}}
          onFocusGraph={() => {}}
          focused={false}
          onClose={() => {}}
          onChanged={() => {}}
        />
      ),
      root
    )
    expect((id('forge-stream-card-milestone') as HTMLSelectElement).value).toBe('open')
    choose(id('forge-stream-card-milestone'), 'closed')
    await until(() => sent.length)
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      url: '/api/forge/nodes/s1/place?membrane=acme',
      body: { milestone: 'closed' }
    })
    await until(() => !(id('forge-stream-card-milestone-clear') as HTMLButtonElement).disabled)
    click(id('forge-stream-card-milestone-clear'))
    await until(() => sent.length === 2)
    expect(sent[1].body).toEqual({ milestone: null })
  })
})
