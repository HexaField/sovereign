// What starts the goal-state job (plan goal-state-feed.md §4.2). Events, never a polling loop.
//
// Three bus events can change a goal's facts:
//   - `forge.updated` { membrane }: the Forge emits it after every sync, task, stream or decision change
//     (service.ts `emit('forge.updated', …)`). A merged PR reaches the work graph through it.
//   - `goal.changed` { membrane }: the goal service emits it after a person sets target concepts, a drift
//     verdict, or pins or unpins a goal (goal-service.ts `changed`).
//   - `task.updated` { taskId }: the task service emits it for an edit that is not a state, thread or provider
//     change (a description edit). Only with `taskMembrane`: a stream task's description is a goal's intention.
//   A plan file edit needs no extra wire: `file.changed` makes the Forge rescan plans and emit `forge.updated`.
// `forge.updated` also fires for a PR state change that moves no concept. That costs one script pass and no model
// call: the runner compares each goal's basis hash with its newest assessment (`goalMarkers`), and the hash holds
// concept facts only. So the event filter is the hash, and the trigger stays small.
//
// A wake is debounced per membrane: a burst of changes starts one pass, `debounceMs` after the last one. A change
// during a pass starts one more after it. The start looks at every membrane once, to catch a goal that was Behind
// when the server stopped.

import type { BusEvent, EventBus } from '@sovereign/core'
import type { GoalRunReport } from './goal-job.js'

/** Emitted by the goal service after a person's change to a goal item. Payload `{ membrane }`. */
export const GOAL_CHANGED_EVENT = 'goal.changed'
/** Emitted after each pass. Payload: the `GoalRunReport`. */
export const GOAL_RUN_EVENT = 'goal.state.run'
/** Emitted when the job appends an assessment record. Payload `{ membrane, goalId }`. It wakes no pass. */
export const GOAL_ASSESSED_EVENT = 'goal.assessed'

const WAKE_EVENTS = ['forge.updated', GOAL_CHANGED_EVENT] as const

export interface GoalTriggerDeps {
  bus: Pick<EventBus, 'on' | 'emit'>
  run(membrane: string): Promise<GoalRunReport>
  /** The membranes to look at once after the start. */
  membranes(): string[]
  /** Quiet time in ms; read per wake, so a config change takes effect at the next one. */
  debounceMs: number | (() => number)
  /**
   * The membrane of a task, for `task.updated` (its payload names a task, not a membrane). A stream's task
   * description is a goal's intention, so an edit to it wakes that membrane. Absent: the trigger ignores task events.
   */
  taskMembrane?(taskId: string): Promise<string | undefined>
  /** Look at every membrane once after the start. Default true. */
  initial?: boolean
  log?: (msg: string) => void
}

/** The stop function. `wake(membrane)` asks for a debounced pass, as a bus event does; it does nothing after the stop. */
export type GoalTriggerHandle = (() => void) & { wake(membrane: string): void }

/** Start the trigger; returns the stop, with `wake` on it. */
export function startGoalTrigger(deps: GoalTriggerDeps): GoalTriggerHandle {
  const log = deps.log ?? ((m: string) => console.log(`[goals] ${m}`))
  const delay = () => (typeof deps.debounceMs === 'function' ? deps.debounceMs() : deps.debounceMs)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const running = new Set<string>()
  const again = new Set<string>()
  let stopped = false

  function wake(membrane: string) {
    if (stopped) return
    clearTimeout(timers.get(membrane))
    const t = setTimeout(() => {
      timers.delete(membrane)
      void go(membrane)
    }, delay())
    t.unref?.()
    timers.set(membrane, t)
  }

  async function go(membrane: string) {
    if (stopped) return
    if (running.has(membrane)) {
      again.add(membrane)
      return
    }
    running.add(membrane)
    try {
      const report = await deps.run(membrane)
      if (!stopped)
        deps.bus.emit({
          type: GOAL_RUN_EVENT,
          timestamp: new Date().toISOString(),
          source: 'goals',
          payload: report
        })
    } catch (err) {
      log(`${membrane}: ${(err as Error).message}`)
    } finally {
      running.delete(membrane)
      if (again.delete(membrane)) wake(membrane)
    }
  }

  const offs = WAKE_EVENTS.map((type) =>
    deps.bus.on(type, (e: BusEvent) => {
      const membrane = (e.payload as { membrane?: unknown } | undefined)?.membrane
      if (typeof membrane === 'string' && membrane) wake(membrane)
    })
  )
  const taskMembrane = deps.taskMembrane
  if (taskMembrane)
    offs.push(
      deps.bus.on('task.updated', (e: BusEvent) => {
        const taskId = (e.payload as { taskId?: unknown } | undefined)?.taskId
        if (typeof taskId !== 'string' || !taskId) return
        taskMembrane(taskId).then(
          (membrane) => {
            if (membrane) wake(membrane)
          },
          (err: Error) => log(`task ${taskId}: ${err.message}`)
        )
      })
    )
  if (deps.initial !== false) {
    try {
      for (const m of deps.membranes()) wake(m)
    } catch (err) {
      log(`start: ${(err as Error).message}`)
    }
  }

  const stop = () => {
    stopped = true
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    for (const off of offs) off()
  }
  return Object.assign(stop, { wake })
}
