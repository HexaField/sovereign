// @vitest-environment jsdom
// The Goals tab and the Timeline's Goals setting in a DOM, fed through a fake server.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'

const server = vi.hoisted(() => {
  const sockets: ServerSocket[] = []
  class ServerSocket {
    readyState = 1
    onopen: ((ev: unknown) => void) | null = null
    onclose: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    constructor() {
      sockets.push(this)
    }
    send() {}
    close() {}
  }
  vi.stubGlobal('WebSocket', ServerSocket)
  return {
    emit(type: string, payload: Record<string, unknown>) {
      for (const s of sockets) s.onmessage?.({ data: JSON.stringify({ type, payload }) })
    }
  }
})

import TimelinePanel from '../timeline/TimelinePanel.js'
import GoalsView from './GoalsView.js'
import { assessment, goal } from './goal-fixtures.js'
import { probeGoals, resetGoalsProbe } from './goals-api.js'
import type { Goal } from './goal-model.js'

let cards: Goal[] = []
let history: ReturnType<typeof assessment>[] = []
let routes = true
let calls: string[] = []
let dispose: (() => void) | undefined

beforeEach(() => {
  cards = []
  history = []
  routes = true
  calls = []
  // Node's own experimental `localStorage` shadows jsdom's and is unusable without a file: use a plain map.
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear()
  })
  resetGoalsProbe()
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input, 'http://localhost')
    calls.push(url.pathname + url.search)
    const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body })
    if (url.pathname === '/api/membranes')
      return json({ membranes: [{ id: 'acme', name: 'Acme', workspaceIds: ['w'] }] })
    if (url.pathname.startsWith('/api/goals')) {
      if (!routes) return json({ error: 'not found' }, 404)
      if (!url.searchParams.get('membrane')) return json({ error: 'membrane is required' }, 400)
      if (url.pathname === '/api/goals/history') {
        const before = url.searchParams.get('before')
        const limit = Number(url.searchParams.get('limit') ?? 50)
        return json(history.filter((r) => !before || r.assessedAt < before).slice(0, limit))
      }
      return json(cards)
    }
    if (url.pathname === '/api/timeline') return json({ entries: [], more: false })
    return json({})
  })
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const settle = async () => {
  // A few turns of the event loop; the Timeline's lazy Goals chunk needs real time to load.
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10))
}
const mount = async (ui: () => unknown) => {
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(ui as () => never, root)
  await settle()
  return root
}
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
const all = (root: ParentNode, id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)]
const one = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`)

const blocked = (over: Partial<Goal> = {}): Goal =>
  goal({
    id: 'goal://stream/b',
    title: 'Ship sync',
    status: 'blocked',
    progressDone: 5,
    progressTotal: 9,
    progressBlocked: 2,
    blockers: [{ text: 'Waiting on a review', evidence: [] }],
    assessment: assessment({
      id: 'goal-assessment://new',
      goal: 'goal://stream/b',
      status: 'blocked',
      progressDone: 5,
      progressTotal: 9,
      progressBlocked: 2,
      stateLine: 'Sync works on two devices; the third waits on review.',
      stateText: 'Two devices sync. The third needs a review before it can start.',
      assessedAt: '2026-12-05T10:00:00Z'
    }),
    ...over
  })

describe('Goals tab', () => {
  it('shows the state line, the progress words and a Blocked chip, and no list of events', async () => {
    cards = [blocked()]
    const root = await mount(() => <GoalsView />)
    const card = one(root, 'goal-card')!
    expect(one(card, 'goal-title')!.textContent).toBe('Ship sync')
    expect(one(card, 'goal-chip')!.textContent).toBe('Blocked')
    expect(one(card, 'goal-line')!.textContent).toContain('the third waits on review')
    expect(one(card, 'goal-progress')!.textContent).toBe('5 of 9 done')
    expect(one(card, 'goal-blocked')!.textContent).toBe('2 blocked')
    expect(one(card, 'goal-attention')!.textContent).toContain('Waiting on a review')
    expect(card.querySelector('li, ul, ol')).toBeNull()
  })

  it('shows "2 more done" against the record at the seen time', async () => {
    cards = [blocked({ status: 'on_track' })]
    history = [
      cards[0].assessment!,
      assessment({
        id: 'goal-assessment://old',
        goal: 'goal://stream/b',
        progressDone: 3,
        progressTotal: 9,
        assessedAt: '2026-12-01T10:00:00Z'
      })
    ]
    localStorage.setItem('sovereign:goals:seen:goal://stream/b', '2026-12-03T00:00:00Z')
    const root = await mount(() => <GoalsView />)
    expect(one(root, 'goal-since')!.textContent).toContain('2 more done')
  })

  it('shows nothing since the first look, and marks Updating and Not sure yet', async () => {
    cards = [blocked({ behind: true, assessment: { ...blocked().assessment!, confidence: 0.4 } })]
    const root = await mount(() => <GoalsView />)
    expect(one(root, 'goal-since')).toBeNull()
    expect(all(root, 'goal-marker').map((m) => m.textContent)).toEqual(['Updating', 'Not sure yet'])
  })

  it('sorts blocked goals first, then drifted ones, then the rest by title', async () => {
    cards = [
      goal({ id: 'a', title: 'Alpha' }),
      goal({ id: 'd', title: 'Drift', status: 'drifted' }),
      goal({ id: 'b', title: 'Zulu', status: 'blocked' })
    ]
    const root = await mount(() => <GoalsView />)
    expect(all(root, 'goal-title').map((t) => t.textContent)).toEqual(['Zulu', 'Drift', 'Alpha'])
  })

  it('files a goal under each of its target pages in the concept view', async () => {
    cards = [
      goal({ id: 'x', title: 'Both', targetConcepts: ['sync.md', 'README.md'] }),
      goal({ id: 'y', title: 'One', targetConcepts: ['sync.md'] })
    ]
    const root = await mount(() => <GoalsView />)
    click(one(root, 'goals-view-concept'))
    await settle()
    const groups = all(root, 'goal-concept').map((g) => [
      one(g, 'goal-concept-title')!.textContent,
      all(g, 'goal-title').map((t) => t.textContent)
    ])
    expect(groups).toEqual([
      ['README', ['Both']],
      ['Sync', ['Both', 'One']]
    ])
  })

  it('opens the drill-down with its sections in order and no activity section', async () => {
    cards = [
      blocked({
        intention: { text: 'Make sync work.', source: { kind: 'stream', ref: 'b' } },
        remaining: ['Review the third device'],
        openQuestions: [{ text: 'Which store?' }],
        evidence: [{ kind: 'task', ref: 't1', label: 'Task: pair devices' }],
        assessment: {
          ...blocked().assessment!,
          drift: { level: 'possible', text: 'The work now covers billing.', evidence: [] }
        }
      })
    ]
    const root = await mount(() => <GoalsView />)
    click(one(root, 'goal-card'))
    await settle()
    const panel = one(root, 'goal-panel')!
    const titles = [...panel.querySelectorAll('h4')].map((h) => h.textContent)
    expect(titles).toEqual(['Intention', 'Where it stands', 'Remaining', 'Blocked by', 'Open questions', 'Drift'])
    expect(panel.textContent).toContain('Make sync work.')
    expect(panel.textContent).not.toMatch(/activity|history of changes/i)
    expect(panel.querySelector('button:not([data-testid="goal-source-link"])')).toBeNull()
  })

  it('refetches when a goal is assessed', async () => {
    cards = [blocked()]
    await mount(() => <GoalsView />)
    const before = calls.filter((c) => c.startsWith('/api/goals?')).length
    cards = [blocked({ title: 'Ship sync now' })]
    server.emit('goal.assessed', { membrane: 'acme', goalId: 'goal://stream/b' })
    await settle()
    expect(calls.filter((c) => c.startsWith('/api/goals?')).length).toBeGreaterThan(before)
  })
})

describe('Timeline toggle', () => {
  const rec = (n: number, over: Partial<ReturnType<typeof assessment>> = {}) =>
    assessment({
      id: `goal-assessment://r${n}`,
      title: `Goal ${n}`,
      assessedAt: new Date(Date.UTC(2026, 10, 1) + n * 3600_000).toISOString(),
      ...over
    })

  it('switches between Events and Goals, and Goals pages with before', async () => {
    history = Array.from({ length: 60 }, (_, i) => rec(60 - i))
    history[0] = rec(60, {
      title: 'Ship sync',
      status: 'blocked',
      progressDone: 5,
      progressTotal: 9,
      stateLine: 'The third device waits on review.',
      stateText: 'Two devices sync.',
      blockers: [{ text: 'Waiting on a review', evidence: [] }],
      drift: { level: 'likely', text: 'The work now covers billing.', evidence: [] }
    })
    const root = await mount(() => <TimelinePanel />)
    expect(one(root, 'timeline-mode')).not.toBeNull()
    expect(one(root, 'goals-timeline')).toBeNull()

    click(one(root, 'timeline-mode-goals'))
    await settle()
    const list = one(root, 'goals-timeline')!
    expect(all(list, 'goal-record')).toHaveLength(50)
    const first = all(list, 'goal-record')[0]
    expect(first.textContent).toContain('Ship sync')
    expect(one(first, 'goal-record-state')!.textContent).toBe('Blocked, 5 of 9 done')
    expect(first.textContent).toContain('The third device waits on review.')

    click(first)
    await settle()
    const detail = one(first, 'goal-record-detail')!
    expect(detail.textContent).toContain('Two devices sync.')
    expect(detail.textContent).toContain('The work now covers billing.')
    expect(detail.textContent).toContain('Waiting on a review')

    click(one(list, 'goals-older'))
    await settle()
    expect(all(list, 'goal-record')).toHaveLength(60)
    expect(calls.some((c) => c.startsWith('/api/goals/history') && c.includes('before='))).toBe(true)

    click(one(root, 'timeline-mode-events'))
    await settle()
    expect(one(root, 'goals-timeline')).toBeNull()
  })

  it('has no toggle and no goal request for history when the routes are absent', async () => {
    routes = false
    const root = await mount(() => <TimelinePanel />)
    expect(one(root, 'timeline-mode')).toBeNull()
    expect(one(root, 'goals-timeline')).toBeNull()
    expect(calls.some((c) => c.startsWith('/api/goals/history'))).toBe(false)
  })

  it('stays on Events when Goals was chosen before and the routes are gone', async () => {
    routes = false
    localStorage.setItem('sovereign:timeline:mode', 'goals')
    const root = await mount(() => <TimelinePanel />)
    expect(one(root, 'goals-timeline')).toBeNull()
  })
})

describe('probeGoals', () => {
  it('reports absent routes as false and present routes as true', async () => {
    const { goalsAvailable } = await import('./goals-api.js')
    routes = false
    await probeGoals()
    expect(goalsAvailable()).toBe(false)
    resetGoalsProbe()
    routes = true
    await probeGoals()
    expect(goalsAvailable()).toBe(true)
  })
})
