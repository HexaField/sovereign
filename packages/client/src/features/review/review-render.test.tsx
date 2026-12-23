// @vitest-environment jsdom
// The Review view's two lists: the PRs of a thread and the commit graph of their branches.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import type { ScmGraph, ScmWorktree } from '../scm/types.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { GitGraph } from './GitGraph.js'
import { PhoneHeaderContent, prTab, setPhoneHeader, setPrTab } from './PhoneHeader.js'
import { HorizonSelect } from './HorizonSelect.js'
import { HORIZON_KEY, reviewPrefs } from './prefs.js'
import { PrList } from './PrList.js'
import { graphLanes, graphRows, groupItems, listItems, owned } from './review-model.js'

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  setPhoneHeader(null)
  setPrTab('review')
})
const mount = (view: () => unknown) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(view as never, root)
  return root
}

const wtA: ScmWorktree = {
  id: 'A',
  path: '/home/alex/work/app-a',
  isMain: false,
  branch: 'feat-a',
  head: 'a2',
  uncommitted: 3
}
const pr = (number: number, tip: string, worktree: ScmWorktree | null, checks: ReviewPr['checks']): ReviewPr => ({
  taskId: `t${number}`,
  number,
  title: `PR ${number}`,
  url: '',
  state: 'open',
  checks,
  head: `feat-${number === 1 ? 'a' : 'b'}`,
  base: 'main',
  updatedAt: null,
  mergeable: null,
  reviewState: null,
  nodeId: null,
  membrane: null,
  branch: {
    head: 'x',
    base: 'main',
    tip,
    remoteOnly: false,
    mergeBase: 'base',
    ahead: 2,
    behind: 1,
    worktree: worktree?.id ?? null
  },
  worktree
})
const prs = [pr(1, 'a2', wtA, 'passing'), pr(2, 'b1', null, 'failing')]
const repo: ReviewRepo = { repo: 'acme/app', checkout: { id: 'M', path: '/home/alex/work/app' }, worktrees: [wtA], prs }
const c = (sha: string, parents: string[], refs: ScmGraph['commits'][number]['refs'] = []) => ({
  sha,
  parents,
  author: 'Alex',
  date: new Date().toISOString(),
  subject: `commit ${sha}`,
  refs
})
const graph: ScmGraph = {
  checkout: 'M',
  truncated: false,
  commits: [
    c('a2', ['a1'], [{ name: 'feat-a', kind: 'branch', worktree: 'A' }]),
    c('b1', ['base'], [{ name: 'feat-b', kind: 'branch' }]),
    c('a1', ['base']),
    c('base', [], [{ name: 'main', kind: 'branch' }])
  ]
}

const NOW = Date.parse('2026-12-23T15:00:00')
const noop = () => {}
const listProps = (over: Partial<Parameters<typeof PrList>[0]> = {}): Parameters<typeof PrList>[0] => ({
  groups: groupItems(listItems([repo], NOW)),
  withRepo: false,
  chosen: new Set(),
  horizon: 'all',
  onHorizon: noop,
  hidden: 0,
  parkedOpen: false,
  onParkedOpen: noop,
  onChoose: noop,
  onReview: noop,
  onOpenStack: noop,
  ...over
})

describe('PrList', () => {
  it('shows each PR with its branch, uncommitted count, CI and ahead/behind, and no worktree line', () => {
    const root = mount(() => <PrList {...listProps({ chosen: new Set(['t1']) })} />)
    const one = root.querySelector('[data-pr="1"]')!
    const two = root.querySelector('[data-pr="2"]')!
    expect(one.textContent).toContain('#1')
    expect(one.textContent).toContain('feat-a')
    expect(one.textContent).not.toContain('…/work/app-a')
    expect(one.textContent).toContain('3 uncommitted')
    // the branch line holds the branch, the uncommitted count and the Review button
    const line = one.querySelector('code')!.parentElement!
    expect(line.textContent).toContain('3 uncommitted')
    expect(line.querySelector('button')?.textContent).toBe('Review')
    expect(one.textContent).toContain('↑2 ↓1')
    expect(one.querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('passing')
    expect(root.textContent).not.toContain('No worktree')
    expect(root.querySelector('[data-worktree]')).toBeNull()
    expect(two.querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('failing')
  })

  it('groups by next action: failing CI needs you, a worktree is in progress', () => {
    const root = mount(() => <PrList {...listProps()} />)
    const groups = [...root.querySelectorAll('[data-group]')]
    expect(groups.map((g) => g.getAttribute('data-group'))).toEqual(['needs-you', 'in-progress'])
    expect(groups[0].querySelector('[data-pr="2"]')).not.toBeNull()
    expect(groups[1].querySelector('[data-pr="1"]')).not.toBeNull()
  })

  it('chooses a PR on a click and opens its review from the Review button', () => {
    const onChoose = vi.fn()
    const onReview = vi.fn()
    const root = mount(() => <PrList {...listProps({ onChoose, onReview })} />)
    ;(root.querySelector('[data-pr="2"] button[aria-pressed]') as HTMLButtonElement).click()
    expect(onChoose).toHaveBeenCalledWith(prs[1])
    const review = [...root.querySelectorAll('[data-pr="1"] button')].find(
      (b) => b.textContent === 'Review'
    ) as HTMLButtonElement
    review.click()
    expect(onReview).toHaveBeenCalledWith(repo, prs[0])
  })

  it('has no horizon bar of its own and says what the horizon hides', () => {
    const onHorizon = vi.fn()
    const root = mount(() => <PrList {...listProps({ horizon: 'today', hidden: 12, onHorizon })} />)
    expect(root.querySelector('[data-testid="review-horizon"]')).toBeNull()
    expect(root.querySelector('[data-horizon]')).toBeNull()
    const hidden = root.querySelector('[data-testid="review-hidden"]') as HTMLButtonElement
    expect(hidden.textContent).toBe('12 PRs are outside today. Show all')
    hidden.click()
    expect(onHorizon).toHaveBeenLastCalledWith('all')
  })

  it('has no hidden line when the horizon hides nothing', () => {
    const root = mount(() => <PrList {...listProps()} />)
    expect(root.querySelector('[data-testid="review-hidden"]')).toBeNull()
  })

  it('keeps Parked behind its count until it is opened', () => {
    const old = { ...prs[1], taskId: 't9', number: 9, checks: null, updatedAt: '2026-11-01T00:00:00Z' }
    const parked = (open: boolean) =>
      mount(() => (
        <PrList
          {...listProps({
            groups: groupItems(listItems([{ ...repo, prs: [old] }], NOW)),
            parkedOpen: open
          })}
        />
      ))
    const closed = parked(false)
    expect(closed.querySelector('[data-testid="review-parked"]')?.textContent).toContain('Parked · 1')
    expect(closed.querySelector('[data-pr]')).toBeNull()
    dispose?.()
    const open = parked(true)
    expect(open.querySelector('[data-pr="9"]')).not.toBeNull()
  })

  it('shows a stack as one row with its root title and opens it on a click', () => {
    const child: ReviewPr = { ...prs[1], taskId: 't3', number: 3, head: 'feat-c', base: 'feat-b' }
    const stackRepo = { ...repo, prs: [prs[1], child] }
    const onOpenStack = vi.fn()
    const items = listItems([stackRepo], NOW)
    const root = mount(() => <PrList {...listProps({ groups: groupItems(items), onOpenStack })} />)
    expect(root.querySelectorAll('[data-pr]')).toHaveLength(0)
    const row = root.querySelector('[data-stack]') as HTMLButtonElement
    expect(row.textContent).toContain('PR 2')
    expect(row.textContent).toContain('Stack of 2')
    row.click()
    expect(onOpenStack).toHaveBeenCalledWith(items[0])
  })

  it('shows a back control and no horizon inside a stack', () => {
    const onBack = vi.fn()
    const root = mount(() => <PrList {...listProps({ stack: { title: 'PR 2', onBack, backInHeader: false } })} />)
    expect(root.querySelector('[data-horizon]')).toBeNull()
    ;(root.querySelector('[data-testid="review-stack-back"]') as HTMLButtonElement).click()
    expect(onBack).toHaveBeenCalled()
  })

  it('leaves the back control to the phone header', () => {
    const root = mount(() => <PrList {...listProps({ stack: { title: 'PR 2', onBack: noop, backInHeader: true } })} />)
    expect(root.querySelector('[data-testid="review-stack-back"]')).toBeNull()
  })
})

describe('HorizonSelect', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v)
    })
    reviewPrefs.setHorizon('today')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('offers the four horizons, starts on Today and is labelled', () => {
    const root = mount(() => <HorizonSelect />)
    const select = root.querySelector('select') as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe('Time horizon')
    expect([...select.options].map((o) => o.textContent)).toEqual(['Today', 'This week', 'This month', 'All'])
    expect(select.value).toBe('today')
  })

  it('changes the horizon and keeps it in storage', () => {
    const root = mount(() => <HorizonSelect />)
    const select = root.querySelector('select') as HTMLSelectElement
    select.value = 'month'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(reviewPrefs.horizon()).toBe('month')
    expect(store.get(HORIZON_KEY)).toBe('month')
    expect(select.value).toBe('month')
  })

  it('shows in the phone header on the PR list screen only', () => {
    setPhoneHeader({ title: 'Pull requests', horizon: true })
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="review-horizon"]')).not.toBeNull()
    setPhoneHeader({ title: '#1 PR 1', onBack: noop, tabs: true })
    expect(root.querySelector('[data-testid="review-horizon"]')).toBeNull()
  })
})

describe('GitGraph', () => {
  const rows = graphRows(repo, graph)
  const lanes = graphLanes(rows)

  it('draws an uncommitted row on top, then a row per commit with ref pills and the short sha', () => {
    const root = mount(() => (
      <GitGraph
        rows={rows}
        lanes={lanes}
        worktrees={repo.worktrees}
        highlight={null}
        selected={null}
        onSelect={() => {}}
      />
    ))
    const items = [...root.querySelectorAll('[data-row]')]
    expect(items.map((i) => i.getAttribute('data-row'))).toEqual(['wt:A', 'a2', 'b1', 'a1', 'base'])
    expect(items[0].textContent).toContain('Uncommitted changes (3)')
    expect(items[1].textContent).toContain('feat-a')
    expect(items[1].textContent).toContain('commit a2')
    expect(items[1].textContent).toContain('a2')
    expect(items.every((i) => i.querySelector('svg circle'))).toBe(true)
  })

  it('draws a folded run of base merges as one row with its count', () => {
    const folded = rows.map((r) =>
      r.kind === 'commit' && r.id === 'a2' ? { ...r, fold: { count: 3, base: 'main' } } : r
    )
    const root = mount(() => (
      <GitGraph
        rows={folded}
        lanes={lanes}
        worktrees={repo.worktrees}
        highlight={null}
        selected={null}
        onSelect={() => {}}
      />
    ))
    const text = root.querySelector('[data-row="a2"]')!.textContent
    expect(text).toContain('main merged 3×')
    expect(text).not.toContain('commit a2')
  })

  it('dims the rows no chosen PR owns, and reports a click', () => {
    const onSelect = vi.fn()
    const root = mount(() => (
      <GitGraph
        rows={rows}
        lanes={lanes}
        worktrees={repo.worktrees}
        highlight={owned(rows, [prs[1]])}
        selected="b1"
        onSelect={onSelect}
      />
    ))
    const svgOpacity = (id: string) => (root.querySelector(`[data-row="${id}"] svg`) as SVGElement).style.opacity
    expect(svgOpacity('b1')).toBe('1')
    expect(svgOpacity('a1')).toBe('0.3')
    ;(root.querySelector('[data-row="a1"]') as HTMLButtonElement).click()
    expect(onSelect).toHaveBeenCalledWith('a1')
  })
})

describe('PhoneHeaderContent', () => {
  const buttons = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent)

  it('shows nothing until ReviewView publishes a header', () => {
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="review-header"]')).toBeNull()
  })

  it('on the PR list shows the title only: no Back, no tabs', () => {
    setPhoneHeader({ title: 'Pull requests' })
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="review-title"]')?.textContent).toBe('Pull requests')
    expect(buttons(root)).toEqual([])
  })

  it('below the list has a Back icon button before the title, and Back goes up', () => {
    const onBack = vi.fn()
    setPhoneHeader({ title: 'acme/app', onBack })
    const root = mount(() => <PhoneHeaderContent />)
    const back = root.querySelector('button[aria-label="Back"]') as HTMLButtonElement
    expect(back.textContent).toBe('‹')
    expect(back.compareDocumentPosition(root.querySelector('[data-testid="review-title"]')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    back.click()
    expect(onBack).toHaveBeenCalledOnce()
    expect(root.textContent).toContain('acme/app')
  })

  it('on the PR screen puts the Review / Graph diff tabs after the title, and the tabs switch the tab', () => {
    setPhoneHeader({ title: '#11 Hold stock', onBack: () => {}, tabs: true })
    const root = mount(() => <PhoneHeaderContent />)
    expect(buttons(root)).toEqual(['Back', 'Review', 'Graph diff'])
    const title = root.querySelector('[data-testid="review-title"]')!
    const graphTab = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Graph diff')!
    expect(title.compareDocumentPosition(graphTab)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(title.className).toContain('truncate')
    graphTab.click()
    expect(prTab()).toBe('graph')
  })
})
