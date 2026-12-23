// @vitest-environment jsdom
// A change node's card in a DOM (Solid's browser build): its tabs, the wide box,
// the review sections, and the graph diff with its steps and diff pane.

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { WorkNode } from '@sovereign/core/forge'
import type { ChangeStructure } from '@sovereign/graphcoder-core/contract'
import NodeCardBox from './NodeCardBox.js'
import { createForgeApi } from './api.js'
import { createGraphcoderApi } from '../graphcoder/api.js'
import { body, review, storePatch, structure, utilPatch } from './review/review-fixture.js'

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

const change: WorkNode = {
  id: 'change:acme/app#7',
  forge: 'github',
  kind: 'change',
  repo: 'acme/app',
  number: 7,
  title: 'Save reports success',
  url: 'https://example.com/acme/app/pull/7',
  state: 'open',
  labels: [],
  assignees: [],
  reviewers: [],
  zone: 'present',
  workstreams: [],
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  structure: { state: 'ready', path: '/work/app', base: structure.base, head: structure.head }
} as WorkNode

interface Server {
  body?: { status: number; json: unknown }
  structure?: ChangeStructure
  changeMap?: { status: number; json: unknown }
  files?: Record<string, string | null>
}

function mount(node: WorkNode = change, server: Server = {}, narrow = false) {
  const calls: string[] = []
  const answers: Record<string, { status: number; json: unknown }> = {
    '/api/forge/body': server.body ?? { status: 200, json: { body } },
    '/api/graphcoder/structure/cached': {
      status: 200,
      // Read at each request, so a test can move the server to a newer head.
      get json() {
        return { state: 'ready', structure: server.structure ?? structure }
      }
    },
    '/api/graphcoder/change-map': server.changeMap ?? { status: 200, json: review },
    '/api/graphcoder/patch': {
      status: 200,
      json: {
        base: structure.base,
        head: structure.head,
        files: server.files ?? { 'src/store.ts': storePatch, 'src/util/text.ts': utilPatch }
      }
    }
  }
  const fetch = (async (input: RequestInfo | URL) => {
    const path = String(input).split('?')[0]
    calls.push(path)
    const a = answers[path] ?? { status: 404, json: { error: 'not found' } }
    return new Response(JSON.stringify(a.json), { status: a.status })
  }) as typeof globalThis.fetch
  const [shown, setShown] = createSignal(node)
  const keys: string[] = []
  root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      // Stands in for the panel's key handler, which Solid delegates as it does the box's.
      <div onKeyDown={(e) => keys.push(e.key)}>
        <NodeCardBox
          narrow={narrow}
          node={shown()}
          nodesById={new Map([[node.id, node]])}
          edges={[]}
          streams={[]}
          membrane="acme"
          api={createForgeApi(fetch)}
          graphcoder={createGraphcoderApi(fetch)}
          threads={() => []}
          onFocus={() => {}}
          onClose={() => {}}
          onOpenThread={() => {}}
          onChanged={() => {}}
        />
      </div>
    ),
    root
  )
  return { calls, setShown, keys }
}

const q = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T & HTMLElement>(selector)
const id = (testid: string) => q(`[data-testid="${testid}"]`)
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
const tab = (name: string) => click(id(`forge-card-tab-${name}`))
const drawn = () => [...root.querySelectorAll('[data-symbol]')].map((g) => g.getAttribute('data-symbol')).sort()
const paneFiles = () =>
  [...root.querySelectorAll('[data-testid="diff-pane-file"]')].map((s) => s.getAttribute('data-path'))
const pane = () => id('diff-pane')

async function until(ready: () => unknown): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (ready()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`never happened: ${ready}\n${root.innerHTML.slice(0, 3000)}`)
}

describe('change card tabs', () => {
  it('appear for a change; other nodes show the Overview with no tab bar', () => {
    mount()
    expect([...root.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual([
      'Overview',
      'Review',
      'Graph diff'
    ])
    dispose!()
    document.body.innerHTML = ''
    localStorage.setItem('sovereign:forge:card-tab', 'graph')
    const { calls } = mount({ ...change, kind: 'issue', structure: undefined } as WorkNode)
    expect(root.querySelectorAll('[role="tab"]')).toHaveLength(0)
    expect(id('forge-card-box')!.className).not.toContain('inset-0')
    expect(id('forge-card-overview')!.classList.contains('hidden')).toBe(false)
    expect(calls).toEqual([])
  })

  it("show the agent's status line under the title, above the tabs, on every tab", () => {
    mount({ ...change, status: 'Rebasing on main; review fixes pushed next' } as WorkNode)
    const status = id('forge-card-status')!
    expect(status.textContent).toBe('Rebasing on main; review fixes pushed next')
    expect(id('forge-card-title')!.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(status.compareDocumentPosition(q('[role="tablist"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    tab('graph')
    expect(id('forge-card-status')!.textContent).toBe('Rebasing on main; review fixes pushed next')
    dispose!()
    document.body.innerHTML = ''
    mount()
    expect(id('forge-card-status')).toBeNull()
  })

  it('appear for a change with no structure: Review reads the description, Graph diff says why there is no graph', async () => {
    const { calls } = mount({ ...change, structure: undefined } as WorkNode)
    tab('review')
    await until(() => id('forge-review')?.textContent?.includes('Saving reports success.'))
    tab('graph')
    expect(id('graph-diff')).toBeNull()
    expect(root.textContent).toContain('only for an open pull request')
    expect(calls.filter((c) => c.startsWith('/api/graphcoder'))).toEqual([])
    dispose!()
    document.body.innerHTML = ''
    mount({ ...change, structure: { ...change.structure!, state: 'computing' } } as WorkNode)
    tab('graph')
    expect(root.textContent).toContain('Computing the graph')
  })

  it('keep the size when the tab changes; the expand button alone changes it, and it is remembered', async () => {
    const { keys } = mount()
    expect(id('forge-card-box')!.className).toContain('right-2')
    const press = () =>
      id('forge-card-title')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    // Collapsed: every tab keeps the side box.
    for (const t of ['review', 'graph', 'overview']) {
      tab(t)
      expect(id('forge-card-box')!.className).toContain('right-2')
      expect(id('forge-card-box')!.className).not.toContain('inset-0')
    }
    expect(localStorage.getItem('sovereign:forge:card-tab')).toBe('overview')
    press()
    expect(keys).toEqual(['ArrowRight'])
    // Expanded: every tab covers the panel.
    click(id('forge-card-expand'))
    expect(localStorage.getItem('sovereign:forge:card-expanded')).toBe('1')
    for (const t of ['overview', 'review', 'graph']) {
      tab(t)
      expect(id('forge-card-box')!.className).toContain('inset-0')
    }
    // Over the covered canvas, arrows stay in the card.
    press()
    expect(keys).toEqual(['ArrowRight'])
    dispose!()
    document.body.innerHTML = ''
    mount()
    expect(id('forge-card-tab-graph')!.getAttribute('aria-selected')).toBe('true')
    expect(id('forge-card-box')!.className).toContain('inset-0')
    click(id('forge-card-expand'))
    expect(id('forge-card-box')!.className).toContain('right-2')
    expect(localStorage.getItem('sovereign:forge:card-expanded')).toBe('0')
  })

  it('draw the graph in the collapsed card too', async () => {
    mount()
    tab('graph')
    await until(() => drawn().length)
    expect(id('forge-card-box')!.className).toContain('right-2')
  })

  it('keep one bottom sheet size on a phone per state: collapsed on every tab, the full screen when expanded', () => {
    mount(change, {}, true)
    tab('graph')
    expect(id('forge-card-box')!.className).toContain('top-[18%]')
    expect(id('forge-card-box')!.className).not.toContain('inset-0')
    click(id('forge-card-expand'))
    for (const t of ['overview', 'review', 'graph']) {
      tab(t)
      expect(id('forge-card-box')!.className).toContain('inset-0')
    }
  })

  it('has no expand button on a node without tabs', () => {
    mount({ ...change, kind: 'issue', structure: undefined } as WorkNode)
    expect(id('forge-card-expand')).toBeNull()
  })

  it('show What, Why and How as markdown, loading the description once', async () => {
    const { calls, setShown } = mount()
    expect(calls).not.toContain('/api/forge/body')
    tab('review')
    await until(() => id('forge-review')!.querySelector('code'))
    expect([...root.querySelectorAll('[data-testid="forge-review"] h3')].map((h) => h.textContent!.trim())).toEqual([
      'What',
      'Why',
      'How'
    ])
    expect(id('forge-review')!.textContent).not.toContain('Nothing else.')
    tab('overview')
    tab('review')
    setShown({ ...change })
    await new Promise((r) => setTimeout(r, 20))
    expect(calls.filter((c) => c === '/api/forge/body')).toHaveLength(1)
  })

  it('show the server’s reason when the description may not be read', async () => {
    mount(change, { body: { status: 403, json: { error: 'The author is not trusted' } } })
    tab('review')
    await until(() => id('forge-review')!.textContent!.includes('The author is not trusted'))
    // The graph still draws.
    tab('graph')
    await until(() => drawn().length)
    expect(id('graph-diff-steps')!.textContent).toContain('The author is not trusted')
  })

  it('say so when there is no description', async () => {
    const { calls } = mount(change, { body: { status: 200, json: { body: '' } } })
    tab('review')
    await until(() => id('forge-review')!.textContent!.includes('No description.'))
    tab('graph')
    await until(() => drawn().length)
    expect(calls).not.toContain('/api/graphcoder/change-map')
  })
})

describe('a push while the graph diff is open', () => {
  const newer = 'f'.repeat(40)
  const withHead = (state: 'computing' | 'ready' | 'failed', error?: string): WorkNode =>
    ({
      ...change,
      structure: { state, path: '/work/app', base: structure.base, head: newer, ...(error ? { error } : {}) }
    }) as WorkNode

  it('keeps the last graph and its step, notes the newer head, then swaps the new graph in place', async () => {
    const server: Server = {}
    const { setShown } = mount(change, server)
    tab('graph')
    await until(() => q('[data-step="g0"]') && drawn().length)
    click(q('[data-step="g0"]'))
    expect(q('[data-step="g0"]')!.getAttribute('aria-selected')).toBe('true')
    const before = drawn()
    expect(id('graph-diff-newer')).toBeNull()

    // The push: the node's structure is computing for the new head.
    setShown(withHead('computing'))
    await until(() => id('graph-diff-newer'))
    expect(id('graph-diff-newer')!.textContent).toContain(newer.slice(0, 8))
    expect(id('graph-diff-newer')!.textContent).toContain(structure.head.slice(0, 8))
    expect(root.textContent).not.toContain('Computing the graph')
    expect(drawn()).toEqual(before)
    expect(q('[data-step="g0"]')!.getAttribute('aria-selected')).toBe('true')

    // It failed: the old graph stays, the note holds the error.
    setShown(withHead('failed', 'no checkout'))
    await until(() => id('graph-diff-newer')?.textContent?.includes('no checkout'))
    expect(drawn()).toEqual(before)

    // The new head is ready: the cache read answers with it and the note goes.
    server.structure = { ...structure, head: newer }
    setShown(withHead('ready'))
    await until(() => !id('graph-diff-newer'))
    expect(drawn()).toEqual(before)
    expect(q('[data-step="g0"]')!.getAttribute('aria-selected')).toBe('true')
  })

  it('keeps the diff pane on the last loaded patch while a newer head computes or fails', async () => {
    localStorage.setItem('sovereign:forge:card-expanded', '1')
    const { setShown, calls } = mount(change)
    tab('graph')
    await until(() => q('[data-step="g0.1"]') && drawn().length)
    click(q('[data-step="g0.1"]'))
    await until(() => pane()?.textContent?.includes('export function trim'))

    for (const next of [withHead('computing'), withHead('failed', 'no checkout')]) {
      setShown(next)
      await until(() => id('graph-diff-newer'))
      // Let any wrongly started patch read settle before looking at the pane.
      await new Promise((r) => setTimeout(r, 50))
      expect(pane()!.textContent).not.toContain('Could not load the diff')
      expect(pane()!.textContent).toContain('export function trim')
    }
    expect(calls.filter((c) => c === '/api/graphcoder/patch')).toHaveLength(1)
  })

  it("does not show one PR's graph on another PR's card while that one computes", async () => {
    const { setShown } = mount(change)
    tab('graph')
    await until(() => drawn().length)
    setShown({
      ...withHead('computing'),
      id: `${change.id}-other`,
      url: 'https://github.com/o/r/pull/999'
    } as WorkNode)
    await until(() => root.textContent?.includes('Computing the graph'))
    expect(id('graph-diff-newer')).toBeNull()
  })
})

describe('graph diff', () => {
  // The panels and dividers belong to the expanded card; the collapsed one uses the narrow layout.
  beforeEach(() => localStorage.setItem('sovereign:forge:card-expanded', '1'))
  const step = (name: string) => q(`[data-step="${name}"]`)
  const open = async (server: Server = {}) => {
    const m = mount(change, server)
    tab('graph')
    await until(() => step('g0') && drawn().length)
    return m
  }

  it('lists the steps with their unit counts and the status, and draws without tests', async () => {
    const { calls } = await open()
    expect(id('graph-diff-steps')!.textContent).toContain('Bound to the code')
    expect(
      [...root.querySelectorAll('[role="option"]')].map((o) => o.querySelector('.gx-step-count')!.textContent)
    ).toEqual(['5', '1', '3', '2', '1', '0', '1'])
    expect(step('s0')!.querySelector('strong')!.textContent).toBe('reports')
    expect(drawn()).toEqual(['Store', 'clean', 'load', 'save', 'trim'])
    // The text diff is asked for only once the pane needs it.
    expect(calls).not.toContain('/api/graphcoder/patch')
    click(id('graph-diff-tests'))
    await until(() => drawn().includes('saves'))
  })

  it('filters the graph to a step and shows its hunks; the step stays across tabs', async () => {
    const { calls } = await open()
    click(step('g0.1'))
    await until(() => drawn().join() === 'trim')
    await until(() => pane()!.textContent!.includes('export function trim'))
    expect(paneFiles()).toEqual(['src/util/text.ts'])
    click(step('s0'))
    await until(() => drawn().join() === 'Store,save')
    expect(pane()!.textContent).toContain('this.put(key)')
    expect(pane()!.textContent).not.toContain('this.get(key)')
    tab('review')
    tab('graph')
    await until(() => drawn().join() === 'Store,save')
    expect(step('s0')!.getAttribute('aria-selected')).toBe('true')
    expect(calls.filter((c) => c === '/api/graphcoder/patch')).toHaveLength(1)
    expect(calls.filter((c) => c === '/api/graphcoder/change-map')).toHaveLength(1)
    click(step('g0.2'))
    await until(() => pane()!.textContent!.includes('This step names no changed code.'))
    expect(id('graph-diff')!.textContent).toContain('No symbols in this step.')
  })

  it('moves through the steps with the arrow keys', async () => {
    await open()
    const down = (el: Element) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    down(step('')!)
    expect(step('s0')!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(step('s0'))
  })

  it('shows only a clicked symbol’s own lines, and a clicked file whole', async () => {
    await open()
    // A symbol with its own diff gets the hover hint, not the browser's tooltip; the others keep the tooltip.
    expect(q('[data-symbol="save"] title')).toBeNull()
    expect(q('[data-symbol="clean"] title')!.textContent).toContain('unchanged function clean')
    click(q('[data-symbol="save"]'))
    await until(() => pane()?.querySelector('[data-hunk]'))
    expect(paneFiles()).toEqual(['src/store.ts'])
    const hunks = [...pane()!.querySelectorAll('[data-hunk]')]
    expect(hunks).toHaveLength(1)
    expect(hunks[0].textContent).toContain('return this.put(key)')
    // The file's other changes (an import, the added `load`) are not `save`'s.
    expect(pane()!.textContent).not.toContain('this.get(key)')
    expect(pane()!.textContent).not.toContain("import b from 'b'")
    click(q('[data-file="src/store.ts"]'))
    await until(() => pane()!.querySelectorAll('[data-hunk]').length === 3)
    expect(pane()!.textContent).toContain('this.get(key)')
    click(q('[aria-label="Close diff"]'))
    expect(pane()).toBeNull()
  })

  describe('hover hint', () => {
    const enter = (el: Element | null, pointerType = 'mouse') =>
      el!.dispatchEvent(Object.assign(new MouseEvent('pointerenter', { clientX: 120, clientY: 80 }), { pointerType }))
    const leave = (el: Element | null) => el!.dispatchEvent(new MouseEvent('pointerleave'))
    const hint = () => id('graph-hint')
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

    it('shows a symbol’s own lines after a pause, and hides when the pointer leaves', async () => {
      const { calls } = await open()
      enter(q('[data-symbol="save"]'))
      // Not at once: a pointer crossing the graph shows none.
      expect(hint()).toBeNull()
      await until(() => hint()?.textContent?.includes('return this.put(key)'))
      expect(calls.filter((c) => c === '/api/graphcoder/patch')).toHaveLength(1)
      expect(hint()!.textContent).toContain('save')
      expect(hint()!.textContent).toContain('method · changed')
      expect(hint()!.textContent).not.toContain("import b from 'b'")
      expect(hint()!.textContent).not.toContain('this.get(key)')
      leave(q('[data-symbol="save"]'))
      expect(hint()).toBeNull()
    })

    it('shows none when the pointer leaves first, on Escape, on touch, or for an unchanged symbol or a container', async () => {
      await open()
      enter(q('[data-symbol="save"]'))
      leave(q('[data-symbol="save"]'))
      await wait(450)
      expect(hint()).toBeNull()
      enter(q('[data-symbol="save"]'))
      await until(() => hint())
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(hint()).toBeNull()
      enter(q('[data-symbol="load"]'), 'touch')
      for (const name of ['clean', 'Store']) enter(q(`[data-symbol="${name}"]`))
      await wait(450)
      expect(hint()).toBeNull()
    })

    it('shows none for the symbol open in the diff pane, and one for another symbol', async () => {
      await open()
      click(q('[data-symbol="save"]'))
      await until(() => pane()?.querySelector('[data-hunk]'))
      enter(q('[data-symbol="save"]'))
      await wait(450)
      expect(hint()).toBeNull()
      enter(q('[data-symbol="load"]'))
      await until(() => hint()?.textContent?.includes('return this.get(key)'))
      expect(hint()!.textContent).not.toContain('this.put(key)')
    })

    it('is split or unified as the diff pane’s switch is set', async () => {
      await open()
      click(q('[data-symbol="load"]'))
      await until(() => pane()?.querySelector('[data-hunk]'))
      const mode = (name: string) =>
        [...pane()!.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!
      click(mode('Split'))
      enter(q('[data-symbol="save"]'))
      await until(() => hint()?.querySelector('[data-side="old"]'))
      click(mode('Unified'))
      expect(hint()!.querySelector('[data-side]')).toBeNull()
      expect(hint()!.textContent).toContain('return this.put(key)')
    })
  })

  it('shows the diff side by side when Split is picked: old lines left, new lines right, paired', async () => {
    await open()
    click(q('[data-file="src/store.ts"]'))
    await until(() => pane()?.querySelector('[data-hunk]'))
    const mode = (name: string) => [...pane()!.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!
    click(mode('Unified'))
    expect(pane()!.querySelector('[data-side]')).toBeNull()
    click(mode('Split'))
    const hit = () => [...pane()!.querySelectorAll('[data-hunk]')].find((h) => h.textContent!.includes('save(key)'))!
    const rows = (side: string) => [...hit().querySelectorAll(`[data-side="${side}"] > div`)].map((r) => r.textContent)
    // The deletion sits beside the addition that replaced it, each with its own line number.
    expect(rows('old')).toEqual(['10  save(key) {', '11    this.put(key)', '12  }'])
    expect(rows('new')).toEqual(['11  save(key) {', '12    return this.put(key)', '13  }'])
    // A line only one side has leaves the other side blank.
    const lefts = pane()!.querySelectorAll('[data-side="old"]')
    const load = lefts[lefts.length - 1]!
    expect([...load.children].map((r) => r.textContent)).toEqual(['18', '', '', '', '19}'])
    // The Diff tab's setting is the same one, and it is remembered.
    expect(localStorage.getItem('sovereign:diff-view-mode')).toBe('split')
    click(mode('Unified'))
    expect(pane()!.querySelector('[data-side]')).toBeNull()
  })

  it('reopens a diff pane that was snapped shut when something is picked', async () => {
    localStorage.setItem('sovereign:forge:review-panels', JSON.stringify({ diff: 'ide', stepsClosed: true }))
    await open()
    expect(id('graph-diff-tab-steps')).not.toBeNull()
    expect(id('graph-diff-tab-diff')).toBeNull()
    click(q('[data-file="src/store.ts"]'))
    await until(() => pane())
    expect(id('graph-diff-tab-diff')).toBeNull()
    expect(id('graph-diff-divider-diff')).not.toBeNull()
    click(id('graph-diff-tab-steps'))
    expect(id('graph-diff-tab-steps')).toBeNull()
    expect(id('graph-diff-divider-steps')).not.toBeNull()
  })

  it('has no dividers on a phone', async () => {
    mount(change, {}, true)
    tab('graph')
    await until(() => step('g0') && drawn().length)
    click(q('[data-file="src/store.ts"]'))
    await until(() => pane())
    expect(root.querySelector('[role="separator"]')).toBeNull()
  })

  /** The fixture's change plus a README, which no step of `review` holds. */
  const withReadme: Server = {
    structure: {
      ...structure,
      units: [{ id: 'README.md', kind: 'file', path: 'README.md', status: 'file', test: false }, ...structure.units]
    },
    files: {
      'README.md': 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Old\n+Saving\n',
      'src/store.ts': storePatch,
      'src/util/text.ts': utilPatch
    }
  }
  const rows = () => [...root.querySelectorAll('[role="option"]')].map((o) => o.getAttribute('data-step'))

  it('ends the list with the changes no step names, and opens their diff', async () => {
    await open(withReadme)
    expect(rows().slice(-1)).toEqual(['other'])
    expect(id('graph-diff-steps')!.textContent).toContain('Other changes')
    expect(step('other')!.textContent).toContain('Not in any step')
    expect(step('other')!.querySelector('.gx-step-count')!.textContent).toBe('2')
    click(step('other'))
    await until(() => pane()?.textContent?.includes('Saving'))
    expect(paneFiles()).toEqual(['README.md', 'src/store.test.ts'])
    await until(() => drawn().join() === 'saves')
  })

  it('reaches the other changes with the arrow keys', async () => {
    await open(withReadme)
    const down = (el: Element) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    click(step('g0.2'))
    down(step('g0.2')!)
    expect(step('other')!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(step('other'))
  })

  it.each([
    ['no description', { body: { status: 200, json: { body: '' } } }, 'No description.'],
    [
      'a description that may not be read',
      { body: { status: 403, json: { error: 'The author is not trusted' } } },
      'The author is not trusted'
    ],
    ['no change map', { changeMap: { status: 500, json: { error: 'No change map here' } } }, 'No change map here']
  ])('holds every unit in the other changes with %s', async (_, server: Server, notice) => {
    mount(change, { ...withReadme, ...server })
    tab('graph')
    await until(() => step('other') && id('graph-diff-steps')!.textContent!.includes(notice))
    expect(rows()).toEqual(['', 'other'])
    expect(step('other')!.querySelector('.gx-step-count')!.textContent).toBe('6')
    click(step('other'))
    await until(() => pane()?.textContent?.includes('Saving'))
    expect(paneFiles()).toEqual(['README.md', 'src/store.ts', 'src/store.test.ts', 'src/util/text.ts'])
  })

  it('reopens a snapped-shut diff pane for the other changes', async () => {
    localStorage.setItem('sovereign:forge:review-panels', JSON.stringify({ diff: 'ide' }))
    await open(withReadme)
    click(step('other'))
    await until(() => pane()?.textContent?.includes('Saving'))
    expect(id('graph-diff-tab-diff')).toBeNull()
    expect(id('graph-diff-divider-diff')).not.toBeNull()
    expect(pane()!.parentElement!.style.display).not.toBe('none')
  })

  it('links to the PR’s files when a diff is too large', async () => {
    await open({ files: { 'src/store.ts': null } })
    click(q('[data-file="src/store.ts"]'))
    await until(() => pane()?.textContent?.includes('Too large to show here'))
    expect(pane()!.querySelector('a')!.getAttribute('href')).toBe('https://example.com/acme/app/pull/7/files')
  })
})
