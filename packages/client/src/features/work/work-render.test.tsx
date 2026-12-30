// @vitest-environment jsdom
// The Work view's two lists: the PRs and issues of a thread and the commit graph of their branches.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { ScmGraph, ScmWorktree } from '../scm/types.js'
import type { ItemsApi, WorkItem, WorkRepo } from './api.js'
import { AddItem } from './AddItem.js'
import { GitGraph } from './GitGraph.js'
import { PhoneHeaderContent, setPhoneHeader } from './PhoneHeader.js'
import { HorizonSelect, SortSelect } from './HorizonSelect.js'
import { HORIZON_KEY, workPrefs, SORT_KEY } from './prefs.js'
import { PrList } from './PrList.js'
import { graphLanes, graphRows, groupItems, listItems, owned } from './work-model.js'

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  setPhoneHeader(null)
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
const pr = (number: number, tip: string, worktree: ScmWorktree | null, checks: WorkItem['checks']): WorkItem => ({
  taskId: `t${number}`,
  kind: 'pr',
  number,
  title: `PR ${number}`,
  url: '',
  state: 'open',
  checks,
  transientState: null,
  comments: null,
  head: `feat-${number === 1 ? 'a' : 'b'}`,
  base: 'main',
  updatedAt: null,
  ownActivityAt: null,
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
const repo: WorkRepo = { repo: 'acme/app', checkout: { id: 'M', path: '/home/alex/work/app' }, worktrees: [wtA], prs }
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
  selected: null,
  now: NOW,
  horizon: 'all',
  onHorizon: noop,
  hidden: 0,
  groupOpen: (g) => g !== 'parked' && g !== 'done',
  onGroupOpen: noop,
  onSelect: noop,
  onOpenStack: noop,
  ...over
})

describe('PrList', () => {
  it('shows each PR with its branch, uncommitted count, CI and ahead/behind, and no worktree line', () => {
    const root = mount(() => <PrList {...listProps({ selected: 't1' })} />)
    const one = root.querySelector('[data-pr="1"]')!
    const two = root.querySelector('[data-pr="2"]')!
    expect(one.textContent).toContain('#1')
    expect(one.textContent).toContain('feat-a')
    expect(one.textContent).not.toContain('…/work/app-a')
    expect(one.textContent).toContain('3 uncommitted')
    // the branch line holds the branch and the uncommitted count; the row itself is the button that opens the card
    const line = one.querySelector('code')!.parentElement!
    expect(line.textContent).toContain('3 uncommitted')
    expect(one.tagName).toBe('BUTTON')
    expect(one.getAttribute('aria-pressed')).toBe('true')
    expect(two.getAttribute('aria-pressed')).toBe('false')
    expect(root.textContent).not.toContain('Review')
    expect(one.textContent).toContain('↑2 ↓1')
    expect(one.querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('passing')
    expect(root.textContent).not.toContain('No worktree')
    expect(root.querySelector('[data-worktree]')).toBeNull()
    expect(two.querySelector('[data-ci]')?.getAttribute('data-ci')).toBe('failing')
  })

  it('groups by next action: failing CI needs you, passing CI with nothing pending is ready', () => {
    const root = mount(() => <PrList {...listProps()} />)
    const groups = [...root.querySelectorAll('section[data-group]')]
    expect(groups.map((g) => g.getAttribute('data-group'))).toEqual(['needs-you', 'ready'])
    expect(groups[0].querySelector('[data-pr="2"]')).not.toBeNull()
    expect(groups[1].querySelector('[data-pr="1"]')).not.toBeNull()
  })

  it('selects an item on a click', () => {
    const onSelect = vi.fn()
    const root = mount(() => <PrList {...listProps({ onSelect })} />)
    ;(root.querySelector('[data-pr="2"]') as HTMLButtonElement).click()
    expect(onSelect).toHaveBeenCalledWith(repo, prs[1])
  })

  it('shows what a Work row showed: state word, review, comments, the status line and both times', () => {
    const busy: WorkItem = {
      ...prs[1],
      checks: 'pending',
      reviewState: 'approved',
      comments: 2,
      transientState: 'Rebasing on main',
      updatedAt: '2026-12-23T14:55:00',
      ownActivityAt: '2026-12-23T12:00:00'
    }
    const issue: WorkItem = {
      ...prs[1],
      taskId: 't7',
      number: 7,
      kind: 'issue',
      title: 'Spell the name',
      checks: null,
      head: null,
      base: null,
      branch: null,
      updatedAt: '2026-12-23T10:00:00'
    }
    const root = mount(() => (
      <PrList {...listProps({ groups: groupItems(listItems([{ ...repo, prs: [busy, issue] }], NOW)) })} />
    ))
    const row = root.querySelector('[data-pr="2"]')!
    expect(row.querySelector('[data-testid="work-item-state"]')?.textContent).toBe('Approved')
    expect(row.querySelector('[data-testid="work-item-ci"]')?.textContent).toBe('CI running')
    expect(row.querySelector('[data-testid="work-item-review"]')?.textContent).toContain('Approved')
    expect(row.textContent).toContain('2 comments')
    expect(row.querySelector('[data-testid="work-item-status"]')?.textContent).toBe('Rebasing on main')
    expect(row.querySelector('[data-testid="work-item-times"]')?.textContent).toBe('Updated 5m ago · You 3h ago')
    // An issue: no branch, the Forge's word for it, listed like a PR
    const iss = root.querySelector('[data-pr="7"]')!
    expect(iss.getAttribute('data-kind')).toBe('issue')
    expect(iss.querySelector('code')).toBeNull()
    expect(iss.textContent).toContain('Issue')
    expect(iss.querySelector('[data-testid="work-item-state"]')?.textContent).toBe('In progress')
  })

  it('by latest activity lists one section in time order, stacks taken apart, Done folded at the end', () => {
    const child: WorkItem = {
      ...prs[1],
      taskId: 't3',
      number: 3,
      head: 'feat-c',
      base: 'feat-b',
      updatedAt: '2026-12-23T14:00:00'
    }
    const merged: WorkItem = {
      ...prs[0],
      taskId: 't5',
      number: 5,
      state: 'merged',
      worktree: null,
      updatedAt: '2026-12-23T14:59:00'
    }
    const r = { ...repo, prs: [{ ...prs[1], updatedAt: '2026-12-23T13:00:00' }, child, merged] }
    const onGroupOpen = vi.fn()
    const root = mount(() => (
      <PrList {...listProps({ groups: groupItems(listItems([r], NOW), 'activity', NOW), onGroupOpen })} />
    ))
    expect([...root.querySelectorAll('section')].map((s) => s.getAttribute('data-group'))).toEqual(['all', 'done'])
    expect(root.querySelector('[data-stack]')).toBeNull()
    expect([...root.querySelectorAll('[data-pr]')].map((e) => e.getAttribute('data-pr'))).toEqual(['3', '2'])
    const done = root.querySelector('[data-testid="work-fold-done"]') as HTMLButtonElement
    expect(done.textContent).toContain('Done · 1')
    expect(done.getAttribute('aria-expanded')).toBe('false')
    done.click()
    expect(onGroupOpen).toHaveBeenCalledWith('done', true)
  })

  it('scrolls an opened folded group into view once its rows render, and not on folding it', async () => {
    const merged: WorkItem = { ...prs[0], taskId: 't5', number: 5, state: 'merged', worktree: null }
    const [open, setOpen] = createSignal(false)
    const scrolled: Array<{ group: string | null; rows: number; arg: unknown }> = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element, arg?: unknown) {
      scrolled.push({ group: this.getAttribute('data-group'), rows: this.querySelectorAll('[data-pr]').length, arg })
    }
    try {
      const root = mount(() => (
        <PrList
          {...listProps({
            groups: groupItems(listItems([{ ...repo, prs: [...prs, merged] }], NOW)),
            groupOpen: (g) => g !== 'done' || open(),
            onGroupOpen: (g, o) => g === 'done' && setOpen(o)
          })}
        />
      ))
      const done = root.querySelector('[data-testid="work-fold-done"]') as HTMLButtonElement
      done.click()
      await Promise.resolve()
      expect(scrolled).toEqual([{ group: 'done', rows: 1, arg: { block: 'nearest' } }])
      expect(root.querySelector('section[data-group="done"] [data-pr="5"]')).not.toBeNull()
      done.click()
      await Promise.resolve()
      expect(scrolled).toHaveLength(1)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('has no horizon bar of its own and says what the horizon hides', () => {
    const onHorizon = vi.fn()
    const root = mount(() => <PrList {...listProps({ horizon: 'today', hidden: 12, onHorizon })} />)
    expect(root.querySelector('[data-testid="work-horizon"]')).toBeNull()
    expect(root.querySelector('[data-horizon]')).toBeNull()
    const hidden = root.querySelector('[data-testid="work-hidden"]') as HTMLButtonElement
    expect(hidden.textContent).toBe('12 items are outside today. Show all')
    hidden.click()
    expect(onHorizon).toHaveBeenLastCalledWith('all')
  })

  it('has no hidden line when the horizon hides nothing', () => {
    const root = mount(() => <PrList {...listProps()} />)
    expect(root.querySelector('[data-testid="work-hidden"]')).toBeNull()
  })

  it('keeps Parked behind its count until it is opened', () => {
    const old = { ...prs[1], taskId: 't9', number: 9, checks: null, updatedAt: '2026-11-01T00:00:00Z' }
    const parked = (open: boolean) =>
      mount(() => (
        <PrList
          {...listProps({
            groups: groupItems(listItems([{ ...repo, prs: [old] }], NOW)),
            groupOpen: (g) => open || g !== 'parked'
          })}
        />
      ))
    const closed = parked(false)
    expect(closed.querySelector('[data-testid="work-fold-parked"]')?.textContent).toContain('Parked · 1')
    expect(closed.querySelector('[data-pr]')).toBeNull()
    dispose?.()
    const open = parked(true)
    expect(open.querySelector('[data-pr="9"]')).not.toBeNull()
  })

  it('shows a stack as one row with its root title and opens it on a click', () => {
    const child: WorkItem = { ...prs[1], taskId: 't3', number: 3, head: 'feat-c', base: 'feat-b' }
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
    ;(root.querySelector('[data-testid="work-stack-back"]') as HTMLButtonElement).click()
    expect(onBack).toHaveBeenCalled()
  })

  it('leaves the back control to the phone header', () => {
    const root = mount(() => <PrList {...listProps({ stack: { title: 'PR 2', onBack: noop, backInHeader: true } })} />)
    expect(root.querySelector('[data-testid="work-stack-back"]')).toBeNull()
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
    workPrefs.setHorizon('today')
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
    expect(workPrefs.horizon()).toBe('month')
    expect(store.get(HORIZON_KEY)).toBe('month')
    expect(select.value).toBe('month')
  })

  it('shows in the phone header, with the sort, on the list screen only', () => {
    setPhoneHeader({ title: '', list: true })
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="work-horizon"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="work-sort"]')).not.toBeNull()
    setPhoneHeader({ title: '#1 PR 1', onBack: noop })
    expect(root.querySelector('[data-testid="work-horizon"]')).toBeNull()
    expect(root.querySelector('[data-testid="work-sort"]')).toBeNull()
  })

  it("an opened stack's list keeps the horizon and has no sort: a stack keeps Priority order", () => {
    setPhoneHeader({ title: 'Split the price list', onBack: noop, list: true, stack: true })
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="work-horizon"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="work-sort"]')).toBeNull()
  })

  it('the sort offers the three orders and keeps the choice in storage', () => {
    const root = mount(() => <SortSelect />)
    const select = root.querySelector('select') as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe('Sort work')
    select.value = 'own'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(workPrefs.sort()).toBe('own')
    expect(store.get(SORT_KEY)).toBe('own')
    workPrefs.setSort('priority')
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

  it('shows nothing until WorkView publishes a header', () => {
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="work-header"]')).toBeNull()
  })

  it('with only a title shows no Back and no controls', () => {
    setPhoneHeader({ title: 'acme/app' })
    const root = mount(() => <PhoneHeaderContent />)
    expect(root.querySelector('[data-testid="work-title"]')?.textContent).toBe('acme/app')
    expect(buttons(root)).toEqual([])
  })

  it('below the list has a Back icon button before the title, and Back goes up', () => {
    const onBack = vi.fn()
    setPhoneHeader({ title: 'acme/app', onBack })
    const root = mount(() => <PhoneHeaderContent />)
    const back = root.querySelector('button[aria-label="Back"]') as HTMLButtonElement
    expect(back.textContent).toBe('‹')
    expect(back.compareDocumentPosition(root.querySelector('[data-testid="work-title"]')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    back.click()
    expect(onBack).toHaveBeenCalledOnce()
    expect(root.textContent).toContain('acme/app')
  })

  it("on the card screen draws the view's end controls after the title", () => {
    const onRelease = vi.fn()
    setPhoneHeader({
      title: '#11 Hold stock',
      onBack: () => {},
      end: () => (
        <button type="button" onClick={onRelease}>
          Release
        </button>
      )
    })
    const root = mount(() => <PhoneHeaderContent />)
    expect(buttons(root)).toEqual(['Back', 'Release'])
    const title = root.querySelector('[data-testid="work-title"]')!
    const release = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Release')!
    expect(title.compareDocumentPosition(release)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(title.className).toContain('truncate')
    release.click()
    expect(onRelease).toHaveBeenCalledOnce()
  })

  it("swaps the end controls when the screen changes: the list's Graph gives way to the card's Release", () => {
    const button = (text: string) => () => <button type="button">{text}</button>
    setPhoneHeader({ title: '', list: true, end: button('Graph') })
    const root = mount(() => <PhoneHeaderContent />)
    expect(buttons(root)).toContain('Graph')
    setPhoneHeader({ title: '#11 Hold stock', onBack: () => {}, end: button('Release') })
    expect(buttons(root)).toEqual(['Back', 'Release'])
    setPhoneHeader({ title: 'acme/app', onBack: () => {} })
    expect(buttons(root)).toEqual(['Back'])
  })
})

describe('the Add form', () => {
  it('takes the typed item for the thread, and shows a refusal under the form keeping the input', async () => {
    const add = vi.fn(async (_t: string, item: string) => {
      if (item === 'evil/repo#1') throw new Error('evil/repo#1 by mallory: author not in forge.trustedAuthors')
      return 'task://p99'
    })
    const items = { add, move: vi.fn(), release: vi.fn() } as unknown as ItemsApi
    const onAdded = vi.fn()
    const root = mount(() => <AddItem threadId="thread-a" onAdded={onAdded} items={items} />)
    const input = root.querySelector('input[aria-label="Add a GitHub item"]') as HTMLInputElement
    expect(input.placeholder).toBe('Link or owner/repo#123')
    const form = root.querySelector('form')!
    const submit = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    }

    await submit('evil/repo#1')
    expect(add).toHaveBeenCalledWith('thread-a', 'evil/repo#1')
    expect(root.querySelector('[role="alert"]')?.textContent).toMatch(/author not in forge\.trustedAuthors/)
    expect(input.value).toBe('evil/repo#1')
    expect(onAdded).not.toHaveBeenCalled()

    await submit(' acme/app#99 ')
    expect(add).toHaveBeenLastCalledWith('thread-a', 'acme/app#99')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(input.value).toBe('')
    expect(onAdded).toHaveBeenCalledExactlyOnceWith('task://p99')
  })
})
