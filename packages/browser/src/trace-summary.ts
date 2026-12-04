// Pure summary of Chrome trace events: a live CDP trace or a trace saved by
// DevTools. No browser here. All times in the input are microseconds.

import { clipName } from './budget.js'
import type { TraceInteraction, TraceStyleSource, TraceSummary, TraceSelector } from './types.js'

export interface TraceEvent {
  name: string
  ph: string
  pid: number
  tid: number
  ts: number
  dur?: number
  cat?: string
  // Chrome's argument shapes differ per event name.
  args?: any
}

/** `performance.mark('sov:<name>')` starts a named interaction. */
export const MARK_PREFIX = 'sov:'

/** Marks around a forced garbage collection: its tasks are the tool's, not the page's. */
export const GC_START = 'sov-gc-start'
export const GC_END = 'sov-gc-end'

/** Longest JSON a summary may have, under the 4,000 character `browser_act` cut. */
export const SUMMARY_LIMIT = 3800

const LONG_TASK_US = 50_000
const TOP = 5
const TOP_VIOLATIONS = 8
/** `EventLatency` types that are an input, not a gesture that Chromium made from one. */
const INPUT_LATENCY_TYPES = /^(MOUSE_|TOUCH_|KEY_PRESSED)/

const TASK_NAMES = new Set(['RunTask', 'ThreadControllerImpl::RunTask'])
/** A style or layout pass inside one of these was forced by a script. */
const SCRIPT_NAMES = new Set(['FunctionCall', 'EvaluateScript', 'v8.evaluateModule', 'RunMicrotasks'])
const INPUT_TYPES =
  /^(pointer(down|up|move|cancel)|mouse(down|up|move)|click|dblclick|contextmenu|wheel|key(down|up|press)|touch(start|move|end|cancel)|input|dragstart|dragover|dragend|drop)$/

const ms = (us: number) => Math.round(us / 100) / 10

function frameOf(event: TraceEvent): string | undefined {
  return event.args?.data?.frame ?? event.args?.beginData?.frame ?? event.args?.frame
}

function rendererMainThreads(events: TraceEvent[]): Map<number, number> {
  const threads = new Map<number, number>()
  for (const e of events) {
    if (e.name === 'thread_name' && e.args?.name === 'CrRendererMain') threads.set(e.pid, e.tid)
  }
  return threads
}

/**
 * The renderer processes of the inspected page. With `frameId`, those that
 * report work for that frame (or hold the `sovPidMark` mark). Without it, those
 * that DevTools names for the main frame, else the busiest renderer.
 */
export function pageProcessIds(events: TraceEvent[], frameId?: string, sovPidMark?: string): Set<number> {
  const renderers = rendererMainThreads(events)
  const pids = new Set<number>()
  const add = (pid: unknown) => {
    if (typeof pid === 'number' && renderers.has(pid)) pids.add(pid)
  }
  if (frameId) {
    for (const e of events) {
      if (frameOf(e) === frameId || (sovPidMark && e.name === sovPidMark)) add(e.pid)
    }
    return pids
  }
  for (const e of events) {
    if (e.name === 'TracingStartedInBrowser') {
      for (const f of e.args?.data?.frames ?? []) if (!f.parent) add(f.processId)
    } else if (e.name === 'FrameCommittedInBrowser' && !e.args?.data?.parent) {
      add(e.args?.data?.processId)
    }
  }
  if (pids.size > 0) return pids

  const busy = new Map<number, number>()
  for (const e of events) {
    if (renderers.get(e.pid) !== e.tid || !TASK_NAMES.has(e.name)) continue
    busy.set(e.pid, (busy.get(e.pid) ?? 0) + (e.dur ?? 0))
  }
  const busiest = [...renderers.keys()].sort((a, b) => (busy.get(b) ?? 0) - (busy.get(a) ?? 0))[0]
  if (busiest !== undefined) pids.add(busiest)
  return pids
}

/** Events of one thread in time order, with begin/end pairs joined into complete events. */
function threadEvents(events: TraceEvent[]): TraceEvent[] {
  const sorted = events.filter((e) => e.ph !== 'M' && e.ts > 0).sort((a, b) => a.ts - b.ts)
  const open = new Map<string, TraceEvent[]>()
  const out: TraceEvent[] = []
  for (const e of sorted) {
    if (e.ph === 'B') {
      const copy = { ...e, ph: 'X', dur: 0 }
      const stack = open.get(e.name) ?? []
      stack.push(copy)
      open.set(e.name, stack)
      out.push(copy)
    } else if (e.ph === 'E') {
      const begin = open.get(e.name)?.pop()
      if (!begin) continue
      begin.dur = e.ts - begin.ts
      // Older traces put `elementCount` on the end event.
      begin.args = { ...begin.args, ...e.args }
    } else {
      out.push(e)
    }
  }
  return out
}

/** Overlapping `[start, end]` spans joined. Input must be sorted by start. */
function merge(events: TraceEvent[]): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const e of events) {
    const end = e.ts + (e.dur ?? 0)
    const last = out[out.length - 1]
    if (last && e.ts < last[1]) last[1] = Math.max(last[1], end)
    else out.push([e.ts, end])
  }
  return out
}

function inside(spans: Array<[number, number]>, ts: number): boolean {
  let low = 0
  let high = spans.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (ts < spans[mid][0]) high = mid - 1
    else if (ts > spans[mid][1]) low = mid + 1
    else return true
  }
  return false
}

export function shortUrl(url: string): string {
  if (!url) return '(evaluated script)'
  if (url.startsWith('data:')) return 'data:…'
  const bare = url.split(/[?#]/)[0]
  return bare.length > 90 ? `…${bare.slice(-90)}` : bare
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

function sourceOf(stack: any): { at: string; fn?: string } | undefined {
  if (!Array.isArray(stack) || stack.length === 0) return undefined
  const top = stack.find((f) => f.url) ?? stack[0]
  return {
    at: `${shortUrl(top.url ?? '')}:${top.lineNumber}:${top.columnNumber}`,
    ...(top.functionName ? { fn: clip(String(top.functionName), 40) } : {})
  }
}

function changeOf(data: any): string | undefined {
  const what = data?.changedClass
    ? `class "${data.changedClass}"`
    : data?.changedId
      ? `id "${data.changedId}"`
      : data?.changedAttribute
        ? `attribute "${data.changedAttribute}"`
        : data?.changedPseudo
          ? `pseudo "${data.changedPseudo}"`
          : undefined
  if (!what) return undefined
  return clip(data.nodeName ? `${what} on ${data.nodeName}` : what, 80)
}

function emptyInteraction(name: string): TraceInteraction {
  return {
    name,
    inputEvents: 0,
    frames: 0,
    styleRecalcs: 0,
    maxElementsPerRecalc: 0,
    totalElements: 0,
    maxRecalcsPerFrame: 0,
    maxLayoutsPerFrame: 0,
    layouts: 0,
    forcedLayouts: 0,
    styleMs: 0
  }
}

/** When each input reached the browser. Chromium reports some twice, with the same time. */
function inputTimes(events: TraceEvent[], pids: Set<number>): number[] {
  const seen = new Map<string, number>()
  for (const e of events) {
    if (e.name !== 'EventLatency' || !pids.has(e.pid)) continue
    const type: unknown = e.args?.event_latency?.event_type ?? e.args?.EventLatency?.event_type
    if (typeof type === 'string' && INPUT_LATENCY_TYPES.test(type)) seen.set(`${type} ${e.ts}`, e.ts)
  }
  return [...seen.values()]
}

/** True for a task that started inside a forced garbage collection. */
function collecting(thread: TraceEvent[]): (ts: number) => boolean {
  const spans: Array<[number, number]> = []
  let start: number | undefined
  for (const e of thread) {
    if (e.name === GC_START) start = e.ts
    else if (e.name === GC_END && start !== undefined) {
      spans.push([start, e.ts])
      start = undefined
    }
  }
  return (ts) => spans.some(([from, to]) => ts > from && ts < to)
}

/** DOM nodes at the start and end of an interaction, counted after a garbage collection. */
export interface NodeCounts {
  start?: number
  end?: number
}

export interface SummarizeOptions {
  tracePath: string
  /** By interaction name. A live trace has them; a saved file does not. */
  nodes?: Map<string, NodeCounts>
}

export type TraceCounts = Omit<TraceSummary, 'environment' | 'conditions' | 'dataLoss'>

/** Every interaction of the trace; `summaryJson` limits the lists for output. */
export function summarizeTrace(events: TraceEvent[], options: SummarizeOptions): TraceCounts {
  const pids = pageProcessIds(events)
  const mains = rendererMainThreads(events)

  const interactions = new Map<string, TraceInteraction>()
  const sources = new Map<string, TraceStyleSource>()
  const selectors = new Map<string, TraceSelector>()
  let first = Infinity
  let last = -Infinity
  let busyUs = 0
  let longTasks = 0
  let longestUs = 0

  const byThread = new Map<number, TraceEvent[]>()
  for (const e of events) {
    if (!pids.has(e.pid) || mains.get(e.pid) !== e.tid) continue
    const list = byThread.get(e.pid)
    if (list) list.push(e)
    else byThread.set(e.pid, [e])
  }
  const threads = [...byThread.values()].map(threadEvents)

  const marks = threads
    .flat()
    .filter((e) => e.name.startsWith(MARK_PREFIX) && e.cat?.includes('blink.user_timing'))
    .sort((a, b) => a.ts - b.ts)
  const interaction = (name: string) => {
    let found = interactions.get(name)
    if (!found) interactions.set(name, (found = emptyInteraction(name)))
    return found
  }
  if (marks.length === 0) interaction('all')
  else for (const mark of marks) interaction(mark.name.slice(MARK_PREFIX.length))
  /** The interaction an event belongs to; none before the first mark. */
  const at = (ts: number): TraceInteraction | undefined => {
    if (marks.length === 0) return interaction('all')
    for (let i = marks.length - 1; i >= 0; i--) {
      if (marks[i].ts <= ts) return interaction(marks[i].name.slice(MARK_PREFIX.length))
    }
    return undefined
  }

  for (const thread of threads) {
    const scripts = merge(thread.filter((e) => SCRIPT_NAMES.has(e.name)))
    const forced = collecting(thread)
    for (const [start, end] of merge(thread.filter((e) => TASK_NAMES.has(e.name) && !forced(e.ts)))) {
      const duration = end - start
      busyUs += duration
      longestUs = Math.max(longestUs, duration)
      if (duration > LONG_TASK_US) longTasks++
    }
    /** What made each frame's style dirty since its last recalculation. */
    const pending = new Map<string, { source?: { at: string; fn?: string }; changed?: string }>()
    const dirty = (e: TraceEvent) => {
      const key = frameOf(e) ?? ''
      let found = pending.get(key)
      if (!found) pending.set(key, (found = {}))
      return found
    }

    /** Recalculations and layouts of each interaction since the last commit. */
    const inFrame = new Map<TraceInteraction, { recalcs: number; layouts: number }>()
    const count = (target: TraceInteraction, what: 'recalcs' | 'layouts') => {
      let frame = inFrame.get(target)
      if (!frame) inFrame.set(target, (frame = { recalcs: 0, layouts: 0 }))
      frame[what]++
      target.maxRecalcsPerFrame = Math.max(target.maxRecalcsPerFrame, frame.recalcs)
      target.maxLayoutsPerFrame = Math.max(target.maxLayoutsPerFrame, frame.layouts)
    }

    for (const e of thread) {
      first = Math.min(first, e.ts)
      last = Math.max(last, e.ts + (e.dur ?? 0))
      switch (e.name) {
        case 'Commit':
          inFrame.clear()
          break
        case 'ScheduleStyleRecalculation':
        case 'StyleRecalcInvalidationTracking': {
          const entry = dirty(e)
          entry.source ??= sourceOf(e.args?.data?.stackTrace)
          break
        }
        case 'ScheduleStyleInvalidationTracking': {
          const entry = dirty(e)
          entry.source ??= sourceOf(e.args?.data?.stackTrace)
          entry.changed ??= changeOf(e.args?.data)
          break
        }
        case 'UpdateLayoutTree':
        case 'RecalculateStyles': {
          const elements: number = e.args?.elementCount ?? 0
          const key = frameOf(e) ?? ''
          const cause = pending.get(key)
          pending.delete(key)
          const target = at(e.ts)
          if (target) {
            target.styleRecalcs++
            count(target, 'recalcs')
            target.totalElements += elements
            target.maxElementsPerRecalc = Math.max(target.maxElementsPerRecalc, elements)
            target.styleMs += e.dur ?? 0
            if (inside(scripts, e.ts)) target.forcedLayouts++
          }
          const source = cause?.source ?? sourceOf(e.args?.beginData?.stackTrace)
          if (!source) break
          const id = `${source.at} ${cause?.changed ?? ''}`
          let entry = sources.get(id)
          if (!entry) {
            entry = { ...source, recalcs: 0, elements: 0, maxElements: 0 }
            if (cause?.changed) entry.changed = cause.changed
            sources.set(id, entry)
          }
          entry.recalcs++
          entry.elements += elements
          entry.maxElements = Math.max(entry.maxElements, elements)
          break
        }
        case 'Layout': {
          const target = at(e.ts)
          if (!target) break
          target.layouts++
          count(target, 'layouts')
          if (inside(scripts, e.ts)) target.forcedLayouts++
          break
        }
        case 'EventDispatch': {
          const target = at(e.ts)
          if (target && INPUT_TYPES.test(e.args?.data?.type ?? '')) target.inputEvents++
          break
        }
        case 'SelectorStats': {
          for (const s of e.args?.selector_stats?.selector_timings ?? []) {
            let entry = selectors.get(s.selector)
            if (!entry) {
              entry = { selector: String(s.selector), matchAttempts: 0, matches: 0, us: 0 }
              selectors.set(s.selector, entry)
            }
            entry.matchAttempts += s.match_attempts ?? 0
            entry.matches += s.match_count ?? 0
            entry.us += s['elapsed (us)'] ?? 0
          }
          break
        }
      }
    }
  }

  const frames = { presented: 0, partial: 0, dropped: 0 }
  for (const e of events) {
    if (!pids.has(e.pid)) continue
    if (e.name === 'DrawFrame') {
      frames.presented++
      const target = at(e.ts)
      if (target) target.frames++
    } else if (e.name === 'DroppedFrame') frames[e.args?.hasPartialUpdate ? 'partial' : 'dropped']++
  }

  // A trace without `EventLatency` (recorded without that category) keeps the DOM event count.
  const inputs = inputTimes(events, pids)
  if (inputs.length > 0) {
    for (const i of interactions.values()) i.inputEvents = 0
    for (const ts of inputs) {
      const target = at(ts)
      if (target) target.inputEvents++
    }
  }

  for (const [name, counted] of options.nodes ?? []) {
    const target = interactions.get(name)
    if (!target || counted.end === undefined) continue
    target.domNodes = counted.end
    if (counted.start !== undefined) target.domNodeGrowth = counted.end - counted.start
  }

  const allInteractions = [...interactions.values()].map((i) => ({
    ...i,
    name: clipName(i.name),
    styleMs: ms(i.styleMs)
  }))
  const topSelectors = [...selectors.values()]
    .sort((a, b) => b.us - a.us || b.matchAttempts - a.matchAttempts)
    .slice(0, TOP)
    .map((s) => ({ ...s, selector: clip(s.selector, 100) }))

  return {
    durationMs: last > first ? ms(last - first) : 0,
    mainThread: { busyMs: ms(busyUs), longTasks, longestTaskMs: ms(longestUs) },
    frames,
    interactions: allInteractions,
    topStyleSources: [...sources.values()]
      .sort((a, b) => b.elements - a.elements || b.recalcs - a.recalcs)
      .slice(0, TOP),
    ...(topSelectors.length > 0 ? { topSelectors } : {}),
    tracePath: options.tracePath
  }
}

/** The summary as JSON that fits the output cut: the longest lists lose their last entries first. */
export function summaryJson(summary: TraceSummary, limit = SUMMARY_LIMIT): string {
  const copy: TraceSummary = {
    ...summary,
    interactions: summary.interactions.slice(0, TOP),
    topStyleSources: [...summary.topStyleSources],
    ...(summary.topSelectors ? { topSelectors: [...summary.topSelectors] } : {}),
    ...(summary.violations ? { violations: summary.violations.slice(0, TOP_VIOLATIONS) } : {})
  }
  const omit = (key: 'interactionsOmitted' | 'violationsOmitted', count: number) => {
    if (count > 0) copy[key] = (copy[key] ?? 0) + count
  }
  omit('interactionsOmitted', summary.interactions.length - copy.interactions.length)
  omit('violationsOmitted', (summary.violations?.length ?? 0) - (copy.violations?.length ?? 0))
  let text = JSON.stringify(copy)
  while (text.length > limit) {
    const list: unknown[] | undefined = [copy.topSelectors, copy.topStyleSources, copy.interactions, copy.violations]
      .filter((l): l is NonNullable<typeof l> => !!l && l.length > 1)
      .sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0]
    if (!list) break
    if (list === copy.interactions) omit('interactionsOmitted', 1)
    if (list === copy.violations) omit('violationsOmitted', 1)
    list.pop()
    text = JSON.stringify(copy)
  }
  return text
}
