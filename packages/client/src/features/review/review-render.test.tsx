// @vitest-environment jsdom
// The Review view's two lists: the PRs of a thread and the commit graph of their branches.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import type { ScmGraph, ScmWorktree } from '../scm/types.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { GitGraph } from './GitGraph.js'
import { PhoneHeaderContent, prTab, setPhoneHeader, setPrTab } from './PhoneHeader.js'
import { PrList } from './PrList.js'
import { graphLanes, graphRows, owned } from './review-model.js'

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

describe('PrList', () => {
  it('shows each PR with its branch, worktree, uncommitted count, CI and ahead/behind', () => {
    const root = mount(() => <PrList repos={[repo]} chosen={new Set(['t1'])} onChoose={() => {}} onReview={() => {}} />)
    const rows = root.querySelectorAll('[data-pr]')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('#1')
    expect(rows[0].textContent).toContain('feat-a')
    expect(rows[0].textContent).toContain('…/work/app-a')
    expect(rows[0].textContent).toContain('3 uncommitted')
    expect(rows[0].textContent).toContain('↑2 ↓1')
    expect(rows[0].querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('passing')
    expect(rows[1].textContent).toContain('No worktree')
    expect(rows[1].querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('failing')
  })

  it('chooses a PR on a click and opens its review from the Review button', () => {
    const onChoose = vi.fn()
    const onReview = vi.fn()
    const root = mount(() => <PrList repos={[repo]} chosen={new Set()} onChoose={onChoose} onReview={onReview} />)
    ;(root.querySelector('[data-pr="2"] button[aria-pressed]') as HTMLButtonElement).click()
    expect(onChoose).toHaveBeenCalledWith(prs[1])
    const review = [...root.querySelectorAll('[data-pr="1"] button')].find(
      (b) => b.textContent === 'Review'
    ) as HTMLButtonElement
    review.click()
    expect(onReview).toHaveBeenCalledWith(repo, prs[0])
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
