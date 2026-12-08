// What a thread is doing now, shown the same way in every thread list: whether
// its agent is working, and how many of its subagents are running. Both are live
// state, apart from the age of the thread's last activity.

import { Show } from 'solid-js'

/** True while the thread's agent is in a turn. */
export const isWorking = (agentStatus: string | undefined): boolean =>
  agentStatus === 'working' || agentStatus === 'thinking'

/** A spinner and "Working". */
export function WorkingBadge() {
  return (
    <span
      data-thread-working
      class="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium"
      style={{ color: 'var(--c-success)' }}
    >
      <span class="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
      Working
    </span>
  )
}

/** A pulsing dot and the number of running subagents. Shows nothing for none. */
export function SubagentsBadge(props: { count: number | undefined }) {
  return (
    <Show when={props.count}>
      {(count) => (
        <span
          data-thread-subagents
          class="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium"
          style={{ color: 'var(--c-warning)' }}
        >
          <span
            class="h-1.5 w-1.5 rounded-full bg-current"
            style={{ animation: 'pulse-dot 2s ease-in-out infinite' }}
          />
          {count() === 1 ? '1 agent' : `${count()} agents`}
        </span>
      )}
    </Show>
  )
}
