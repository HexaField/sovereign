import { describe, it, expect } from 'vitest'
import { ago, openWorkCount, workGroup, workSections, workStateWord, type WorkItem } from './work-model.js'

let n = 0
const item = (over: Partial<WorkItem> = {}): WorkItem => ({
  taskId: `task://${++n}`,
  kind: 'pr',
  repo: 'acme/app',
  number: n,
  title: `PR ${n}`,
  url: `https://github.com/acme/app/pull/${n}`,
  state: 'open',
  transientState: null,
  events: [],
  ...over
})

describe('workGroup', () => {
  it('puts failing CI, changes requested and conflicts under Needs you', () => {
    expect(workGroup(item({ checks: 'failing' }))).toBe('needs-you')
    expect(workGroup(item({ checks: 'passing', review: 'changes_requested' }))).toBe('needs-you')
    expect(workGroup(item({ checks: 'passing', review: 'approved', mergeable: false }))).toBe('needs-you')
    // A draft still needs you when its CI fails.
    expect(workGroup(item({ state: 'draft', checks: 'failing' }))).toBe('needs-you')
  })

  it('calls an open PR with passing CI and no review pending Ready', () => {
    expect(workGroup(item({ checks: 'passing', review: 'approved' }))).toBe('ready')
    expect(workGroup(item({ checks: 'passing', review: 'unknown' }))).toBe('ready')
    expect(workGroup(item({ checks: 'passing' }))).toBe('ready')
  })

  it('leaves drafts, pending CI, a review asked for, unreported CI and issues In progress', () => {
    expect(workGroup(item({ state: 'draft', checks: 'passing', review: 'approved' }))).toBe('in-progress')
    expect(workGroup(item({ checks: 'pending' }))).toBe('in-progress')
    expect(workGroup(item({ checks: 'passing', review: 'review_required' }))).toBe('in-progress')
    expect(workGroup(item({ checks: 'unknown' }))).toBe('in-progress')
    expect(workGroup(item({ kind: 'issue' }))).toBe('in-progress')
  })

  it('calls merged and closed Done whatever their CI said', () => {
    expect(workGroup(item({ state: 'merged', checks: 'failing' }))).toBe('done')
    expect(workGroup(item({ state: 'closed' }))).toBe('done')
  })
})

describe('workStateWord', () => {
  it("uses the Forge's words", () => {
    expect(workStateWord(item({ state: 'draft' }))).toBe('Draft')
    expect(workStateWord(item({ review: 'approved' }))).toBe('Approved')
    expect(workStateWord(item({ review: 'review_required' }))).toBe('In review')
    expect(workStateWord(item({ state: 'merged' }))).toBe('Done')
    expect(workStateWord(item({ state: 'closed' }))).toBe('Closed')
    expect(workStateWord(item({ kind: 'issue' }))).toBe('In progress')
  })
})

describe('workSections', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString()
  const a = item({ number: 1, checks: 'failing', activityAt: t(1), ownActivityAt: t(9) })
  const b = item({ number: 2, checks: 'failing', activityAt: t(5) })
  const c = item({ number: 3, checks: 'passing', review: 'approved', activityAt: t(3), ownActivityAt: t(4) })
  const d = item({ number: 4, state: 'draft', activityAt: t(8), ownActivityAt: t(2) })
  const e = item({ number: 5, state: 'merged', activityAt: t(9) })
  const f = item({ number: 6, checks: 'pending' })
  const all = [d, e, c, a, f, b]
  const ids = (s: ReturnType<typeof workSections>) => s.map((x) => [x.id, x.items.map((i) => i.number)])

  it('Priority: Needs you, Ready, In progress, then Done; the latest activity first inside a group, none last', () => {
    expect(ids(workSections(all, 'priority'))).toEqual([
      ['needs-you', [2, 1]],
      ['ready', [3]],
      ['in-progress', [4, 6]],
      ['done', [5]]
    ])
  })

  it('Latest activity: one list, anyone, newest first, unknown last; Done stays at the bottom', () => {
    expect(ids(workSections(all, 'activity'))).toEqual([
      ['all', [4, 2, 3, 1, 6]],
      ['done', [5]]
    ])
  })

  it('Latest by us: one list by our own last action, unknown last', () => {
    expect(ids(workSections(all, 'own'))).toEqual([
      ['all', [1, 3, 4, 6, 2]],
      ['done', [5]]
    ])
  })

  it('leaves out empty sections and labels only the groups', () => {
    expect(workSections([], 'priority')).toEqual([])
    expect(workSections([e], 'own').map((s) => s.label)).toEqual(['Done'])
    expect(workSections([c], 'own')[0].label).toBe('')
    expect(workSections([c], 'priority')[0].label).toBe('Ready')
  })

  it('counts the open items', () => {
    expect(openWorkCount(all)).toBe(5)
  })
})

describe('ago', () => {
  const now = Date.parse('2026-01-02T12:00:00Z')
  it('reads minutes, hours and days; empty when unknown', () => {
    expect(ago('2026-01-02T11:59:50Z', now)).toBe('just now')
    expect(ago('2026-01-02T11:30:00Z', now)).toBe('30m ago')
    expect(ago('2026-01-02T07:00:00Z', now)).toBe('5h ago')
    expect(ago('2025-12-30T12:00:00Z', now)).toBe('3d ago')
    expect(ago(undefined, now)).toBe('')
    expect(ago('nonsense', now)).toBe('')
  })
})
