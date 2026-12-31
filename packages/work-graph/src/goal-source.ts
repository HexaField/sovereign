// Intention reader — turns an intention source into the intention text a goal card shows (plan goal-state-feed.md §3.1).
//
// Sovereign stores no intention text. The reader reads the source each time and keeps nothing. It has four read-only
// ports, one per source kind, so a test needs no disk, no server and no thread store. The server wires the real ones
// (G6). The reader gets no write method, so it cannot change a source. The text is the source text, trimmed. The reader
// does not shorten, summarise or rewrite it, because the state model (G5) reads it as the person wrote it.

import type { GoalSource } from '@sovereign/core'
import { goalSection } from './plans.js'

/** The intention a card shows. `source` says where it came from; `at` is when the source last changed, if known. */
export interface Intention {
  text: string
  source: GoalSource
  at?: string
}

export interface IntentionPorts {
  /** A work stream's task. `TaskPort.get` (`PortTask.description`, `updatedAt`) fits. */
  tasks: {
    get(
      taskId: string
    ): Promise<{ description?: string | null; updatedAt?: string | null; key?: string | null } | undefined>
  }
  /** The text of the plan file a plan key names. `{ read: planTextFromDirs(scope.planDirs) }` fits. */
  plans: { read(planKey: string): { text: string; at?: string } | undefined }
  /**
   * The first user message of a thread. The server wires it in G6 from the thread's history log
   * (`readHistoryLog` in `agent-backend/src/history-log.ts` reads the whole log, so the server decides how).
   */
  threads: { firstUserMessage(threadId: string): Promise<{ text: string; at?: string } | undefined> }
  /** A membrane's `CONTEXT.md`. `MembraneManager.renderContext` fits. */
  membranes: { renderContext(membraneId: string): string | null }
}

export interface IntentionReader {
  /** The source's intention now, or undefined when the source is missing or holds none. */
  read(source: GoalSource): Promise<Intention | undefined>
}

/** The first block of lines that is not a heading. */
function firstParagraph(text: string): string | undefined {
  const block: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (block.length) break
      continue
    }
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      if (block.length) break
      continue
    }
    block.push(line)
  }
  return block.join('\n').trim() || undefined
}

export function createIntentionReader(ports: IntentionPorts): IntentionReader {
  const make = (source: GoalSource, text: string | null | undefined, at?: string | null): Intention | undefined => {
    const trimmed = text?.trim()
    if (!trimmed) return undefined
    return { text: trimmed, source, ...(at ? { at } : {}) }
  }

  /** The `## Goal` section of a plan, else its `## What` section (the shape of plans in practice). */
  const readPlan = (ref: string): Intention | undefined => {
    const plan = ports.plans.read(ref)
    return plan
      ? make({ kind: 'plan', ref }, goalSection(plan.text) ?? goalSection(plan.text, 'what'), plan.at)
      : undefined
  }

  return {
    async read(source) {
      switch (source.kind) {
        case 'stream': {
          const task = await ports.tasks.get(source.ref)
          const own = make(source, task?.description, task?.updatedAt)
          if (own) return own
          // A stream a plan made has no description: its plan holds what it is for.
          const planKey = task?.key
          return planKey?.startsWith('plan:') ? readPlan(planKey) : undefined
        }
        case 'plan':
          return readPlan(source.ref)
        case 'thread': {
          const message = await ports.threads.firstUserMessage(source.ref)
          return make(source, message?.text, message?.at)
        }
        case 'membrane': {
          const context = ports.membranes.renderContext(source.ref)
          return context ? make(source, goalSection(context) ?? firstParagraph(context)) : undefined
        }
      }
    }
  }
}
