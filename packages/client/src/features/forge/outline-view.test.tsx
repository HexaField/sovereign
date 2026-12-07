// @vitest-environment jsdom
// The Outline mode and the Concepts outline in a DOM.

import { afterEach, describe, expect, it } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { ConceptTree, ForgeFilters, WorkNode } from '@sovereign/core'
import ConceptOutline from './ConceptOutline.js'
import OutlineView from './OutlineView.js'
import { conceptPages } from './concept-model.js'
import { change, merged, stream, task } from './test-fixtures.js'

let dispose: (() => void) | undefined
let root: HTMLElement
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const id = (testid: string) => root.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
const all = (testid: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`)]
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
const tick = () => new Promise((r) => setTimeout(r, 0))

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
const at = (page: string) => ({ repo: 'org/app', page })

const goal = stream('g', 'Beta')
const sync = stream('s', 'Sync', { parentId: 'g' })
const work: WorkNode[] = [
  change('org/app', 1705, { workstreams: ['s'], label: 'Send local links', concept: at('sync.md') }),
  task('t1', { workstreams: ['s'], concept: at('README.md') }),
  merged('org/app', 1600, 4, { workstreams: ['s'], concept: at('sync.md') })
]

function mountOutline() {
  const picked: string[] = []
  root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <OutlineView
        scope="Demo"
        selectedId={() => null}
        onSelect={(i) => picked.push(i)}
        input={() => ({
          nodes: work,
          shown: new Set(work.map((n) => n.id)),
          edges: [],
          streams: [goal, sync],
          pages: conceptPages(trees)
        })}
      />
    ),
    root
  )
  return picked
}

describe('OutlineView', () => {
  it('draws the state of affairs with dotted leaders and the item count', () => {
    mountOutline()
    expect(id('forge-outline')!.textContent).toContain('State of affairs')
    expect(all('forge-outline-item').map((l) => l.textContent)).toEqual([
      expect.stringContaining('Send local links'),
      expect.stringContaining('Task t1')
    ])
    expect(id('forge-outline-count')!.textContent).toBe('2 items')
    expect(all('forge-outline-item')[0].textContent).toContain('In review (#1705)')
  })

  it('names an item’s milestone once, and none for an untagged item', () => {
    const n = change('org/app', 1705, { workstreams: ['s'], milestone: { id: 'beta', source: 'own' } })
    const loose = task('t9', { workstreams: ['s'] })
    root = document.body.appendChild(document.createElement('div'))
    dispose = render(
      () => (
        <OutlineView
          scope="Demo"
          selectedId={() => null}
          onSelect={() => {}}
          input={() => ({
            nodes: [n, loose],
            shown: new Set([n.id, loose.id]),
            edges: [],
            streams: [goal, sync],
            pages: [],
            milestones: [{ id: 'beta', name: 'Open beta' }]
          })}
        />
      ),
      root
    )
    const text = all('forge-outline-item')[0].textContent ?? ''
    expect(text).toContain('In review (#1705) · Open beta')
    expect(text.split('Open beta')).toHaveLength(2)
    const untagged = all('forge-outline-item')[1].textContent ?? ''
    expect(untagged).toContain('Task t9')
    expect(untagged).not.toContain('·')
  })

  it('folds done work until the fold is clicked', () => {
    mountOutline()
    expect(all('forge-outline-fold').map((l) => l.textContent)).toEqual([expect.stringContaining('Done (1)')])
    expect(id('forge-outline')!.textContent).not.toContain('Change 1600')
    click(id('forge-outline-fold'))
    expect(id('forge-outline')!.textContent).toContain('Change 1600')
    expect(id('forge-outline-count')!.textContent).toBe('3 items')
  })

  it('opens the node when its line is clicked', () => {
    const picked = mountOutline()
    click(all('forge-outline-item')[0])
    expect(picked).toEqual([work[0].id])
  })

  it('groups by goal, and by page once the Concepts toggle is clicked', () => {
    mountOutline()
    expect(id('forge-outline-by-goals')!.getAttribute('aria-selected')).toBe('true')
    click(id('forge-outline-by-concepts'))
    expect(id('forge-outline-by-concepts')!.getAttribute('aria-selected')).toBe('true')
    expect(id('forge-outline')!.textContent).toContain('Work by concept')
    expect(all('forge-outline-group').map((l) => l.textContent)).toEqual([
      expect.stringContaining('Overview'),
      expect.stringContaining('Sync')
    ])
  })

  it('copies the tree as text', async () => {
    mountOutline()
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (t: string) => void written.push(t) },
      configurable: true
    })
    click(id('forge-outline-copy'))
    await tick()
    expect(written).toHaveLength(1)
    expect(written[0]).toContain('State of affairs — Demo')
    expect(written[0]).toContain('├── Send local links ')
    expect(written[0]).toMatch(/Send local links \.+ In review \(#1705\)/)
    expect(id('forge-outline-copied')!.textContent).toBe('Copied')
  })
})

describe('ConceptOutline', () => {
  it('lists pages with counts, picks and clears them', () => {
    const [filters, setFilters] = createSignal<ForgeFilters>({})
    root = document.body.appendChild(document.createElement('div'))
    dispose = render(
      () => <ConceptOutline trees={trees} nodes={work} filters={filters()} onChange={setFilters} />,
      root
    )
    const rows = all('forge-concepts-row')
    expect(rows.map((r) => r.textContent)).toEqual(['Overview2/3', 'Sync1/2'])
    click(rows[1])
    expect(filters().concepts).toEqual(['org/app:sync.md'])
    click(all('forge-concepts-row')[0])
    expect(filters().concepts).toEqual(['org/app:sync.md', 'org/app:README.md'])
    click(id('forge-concepts-clear'))
    expect(filters().concepts).toBeUndefined()
  })

  it('says so when the membrane has no pages', () => {
    root = document.body.appendChild(document.createElement('div'))
    dispose = render(() => <ConceptOutline trees={[]} nodes={[]} filters={{}} onChange={() => {}} />, root)
    expect(id('forge-concepts-list')!.textContent).toContain('No mental-model pages')
  })
})
