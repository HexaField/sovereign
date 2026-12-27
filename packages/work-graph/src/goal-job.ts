// The goal-state job: one pass over a membrane's goal cards (plan goal-state-feed.md §4.2, §4.5).
//
// Mechanism order: a script decides, a model writes, a script checks.
//   1. Script. List the cards. Per goal, read the concept facts (`collectGoalConcepts`) and compare the goal's
//      `basisHash` with the newest assessment's (`goalMarkers`). A goal that is not Behind gets no model call.
//   2. Script. Build the fact sheet and render it.
//   3. Model. One turn with the prompt template and the sheet. Where it runs is `routeGoalModel`: a private
//      membrane runs on a local model or not at all.
//   4. Script. Parse the JSON, run `checkAssessmentOutput`, then `writeAssessment`. Any failure writes no record,
//      so the previous assessment stays the newest.
// The model never sees a goal that the script found current, and it cannot write anything but `writeAssessment`'s
// six text fields. One token budget caps a pass: a call that would pass it does not start.

import fs from 'node:fs'
import path from 'node:path'
import type { ConceptImpactPort } from './goal-concepts.js'
import type { EmbeddingPort } from './goal-drift.js'
import { buildFactSheet, renderFactSheet } from './goal-fact-sheet.js'
import {
  parseGoalOutput,
  routeGoalModel,
  type GoalEndpoints,
  type GoalModelConfig,
  type GoalModelPort,
  type GoalRoute,
  type GoalSkipReason,
  type GoalVisibility
} from './goal-model.js'
import { checkAssessmentOutput } from './goal-output-check.js'
import type { IntentionReader } from './goal-source.js'
import type { GoalService } from './goal-service.js'
import { readGoalCards } from './goal-read.js'
import type { GoalReadFacts } from './goal-state.js'

/** The scheduler-style job kind. The runner is driven by `startGoalTrigger` (goal-trigger.ts), not by cron. */
export const GOAL_JOB_KIND = 'goal-state'

/** The part of `config.goals` the job reads. */
export interface GoalJobConfig extends GoalModelConfig {
  enabled: boolean
  /** Tokens one pass may use: each call's prompt and reply. */
  tokenBudget: number
  /** The most tokens one reply may use. */
  maxOutputTokens: number
  /** Markdown file that replaces the shipped prompt. */
  promptFile?: string
}

export type GoalEntryOutcome =
  /** A record was appended. */
  | 'written'
  /** Not Behind: no model call. */
  | 'current'
  /** The model answered and the output failed a check, or the model failed. No record. */
  | 'failed'
  /** Behind, and the last output for these same facts failed: not asked again until the facts move. */
  | 'unchanged'
  /** Behind, and the token budget stopped the call. */
  | 'budget'
  /** The intention source could not be read. The goal waits for the next pass, so its hash does not flip. */
  | 'unread'

export interface GoalRunEntry {
  goalId: string
  title: string
  outcome: GoalEntryOutcome
  /** Why a run failed, in one line. */
  reason?: string
  /** Tokens the model call used. */
  tokens?: number
}

export interface GoalRunReport {
  membrane: string
  status: 'done' | 'skipped'
  skipped?: { reason: GoalSkipReason | 'disabled'; text: string }
  route?: 'local' | 'shared'
  /** Tokens this pass used. */
  tokens: number
  goals: GoalRunEntry[]
}

export interface GoalRunnerDeps {
  goals: Pick<GoalService, 'list' | 'writeAssessment'>
  /** The membrane's goal tree and open decisions. It must hold every leaf of every goal. */
  facts(membrane: string): Promise<GoalReadFacts>
  intention: IntentionReader
  /** Without it a goal has no concept data, and only its target set, intention and verdict move its basis. */
  concepts?: ConceptImpactPort
  embeddings?: EmbeddingPort
  /** The membrane's visibility; undefined for an unknown membrane, which counts as private. */
  visibility(membrane: string): GoalVisibility | undefined
  /** `agentBackend.endpoints`, read per run. */
  endpoints(): GoalEndpoints
  /** `config.goals`, read per run. */
  config(): GoalJobConfig
  model: GoalModelPort
  /** Called after each record the run appends: the server turns it into the `goal.assessed` event. */
  written?(membrane: string, goalId: string): void
  log?: (msg: string) => void
}

export interface GoalRunner {
  /** One pass over the membrane. Passes of one membrane run one after another. Never rejects for a model failure. */
  run(membrane: string): Promise<GoalRunReport>
}

/** The prompt template shipped with the package (`prompts/` sits beside `src/` and `dist/`). */
const DEFAULT_PROMPT_FILE = new URL('../prompts/goal-state.md', import.meta.url)
const readDefaultPrompt = () => fs.readFileSync(DEFAULT_PROMPT_FILE, 'utf8')

/** The prompt of a run: `goals.promptFile`, read now; the shipped one when none is set or the file is unusable. */
export function loadGoalPrompt(file: string | undefined, log: (msg: string) => void, warned: Set<string>): string {
  if (!file) return readDefaultPrompt()
  try {
    const text = fs.readFileSync(path.resolve(file), 'utf8')
    if (text.trim()) return text
    throw new Error('empty')
  } catch (err) {
    const why = `${file}: ${(err as Error).message}`
    if (!warned.has(why)) {
      warned.add(why)
      log(`prompt file unusable (${why}); using the shipped prompt`)
    }
    return readDefaultPrompt()
  }
}

/** A rough count of the tokens in a text (4 characters each), to decide before a call whether it fits the budget. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4)

/** The most distinct failure reasons a pass's log line names. */
const SUMMARY_REASONS = 3

/**
 * One log line for a pass that had a failure: the count of each outcome and the first distinct reasons. The bus event
 * carries every entry, but nothing reads it by hand, so a failing feed was silent. Undefined when no goal failed.
 * `unchanged` (the memo of an earlier failure) counts as an outcome and is no new failure.
 */
export function passSummary(membrane: string, goals: GoalRunEntry[]): string | undefined {
  if (!goals.some((g) => g.outcome === 'failed')) return undefined
  const counts = new Map<GoalEntryOutcome, number>()
  for (const g of goals) if (g.outcome !== 'current') counts.set(g.outcome, (counts.get(g.outcome) ?? 0) + 1)
  const reasons = [...new Set(goals.flatMap((g) => (g.outcome === 'failed' && g.reason ? [g.reason] : [])))]
  const more = reasons.length - SUMMARY_REASONS
  return (
    `${membrane}: ${[...counts].map(([o, n]) => `${o} ${n}`).join(', ')}. ` +
    `Reasons: ${reasons.slice(0, SUMMARY_REASONS).join('; ')}${more > 0 ? ` (and ${more} more)` : ''}`
  )
}

export function createGoalRunner(deps: GoalRunnerDeps): GoalRunner {
  const log = deps.log ?? ((m: string) => console.log(`[goals] ${m}`))
  const warnedPrompts = new Set<string>()
  const loggedSkips = new Set<string>()
  /** goal id → the basis hash of the last output that failed a check. Retried only when the hash moves. */
  const badOutput = new Map<string, string>()
  const tails = new Map<string, Promise<unknown>>()

  async function pass(membrane: string): Promise<GoalRunReport> {
    const cfg = deps.config()
    const skip = (reason: GoalSkipReason | 'disabled', text: string): GoalRunReport => {
      const key = `${membrane}:${reason}`
      if (!loggedSkips.has(key)) {
        loggedSkips.add(key)
        log(`${membrane}: skipped: ${text}`)
      }
      return { membrane, status: 'skipped', skipped: { reason, text }, tokens: 0, goals: [] }
    }
    if (!cfg.enabled) return skip('disabled', 'Goals are off (goals.enabled).')

    // The route comes first and has no fallback: a private membrane with no local model ends here.
    const route: GoalRoute = routeGoalModel(deps.visibility(membrane), cfg, deps.endpoints())
    if (!route.ok) return skip(route.reason, route.text)

    // The same read the routes use, so the job and the card agree on Behind.
    const { views, cards } = await readGoalCards(
      { goals: deps.goals, facts: deps.facts, intention: deps.intention, concepts: deps.concepts, log },
      membrane
    )
    const system = loadGoalPrompt(cfg.promptFile, log, warnedPrompts)
    const report: GoalRunReport = { membrane, status: 'done', route: route.route, tokens: 0, goals: [] }
    let outOfBudget = false

    for (const card of cards) {
      const base = card.base
      const entry = (outcome: GoalEntryOutcome, extra: Partial<GoalRunEntry> = {}) => {
        report.goals.push({ goalId: base.id, title: base.title, outcome, ...extra })
      }
      if (card.unread) {
        entry('unread')
        continue
      }
      const { view, concepts, facts: goalFacts } = card

      if (!card.behind) {
        entry('current')
        continue
      }
      if (badOutput.get(view.id) === view.basisHash) {
        entry('unchanged')
        continue
      }

      const sheet = await buildFactSheet({
        goal: view,
        children: views.filter((v) => v.parent === view.id),
        concepts,
        intention: deps.intention,
        embeddings: deps.embeddings
      })
      const prompt = renderFactSheet(sheet)

      // A call that would pass the budget does not start. The goal stays Behind for the next pass.
      if (
        outOfBudget ||
        report.tokens + estimateTokens(system) + estimateTokens(prompt) + cfg.maxOutputTokens > cfg.tokenBudget
      ) {
        outOfBudget = true
        entry('budget')
        continue
      }

      let text: string
      try {
        const reply = await deps.model.complete({
          target: route.target,
          system,
          prompt,
          maxOutputTokens: cfg.maxOutputTokens
        })
        report.tokens += reply.tokens
        text = reply.text
      } catch (err) {
        // A model that failed to answer says nothing about the facts: no memo, the next pass asks again.
        entry('failed', { reason: `model error: ${(err as Error).message}` })
        continue
      }

      const output = parseGoalOutput(text)
      if (!output) {
        badOutput.set(view.id, view.basisHash)
        entry('failed', { reason: 'the reply was not JSON' })
        continue
      }
      const check = checkAssessmentOutput(output, sheet)
      if (!check.ok) {
        badOutput.set(view.id, view.basisHash)
        entry('failed', { reason: check.reasons.map((r) => `${r.code}: ${r.message}`).join('; ') })
        continue
      }
      try {
        await deps.goals.writeAssessment(view.id, membrane, goalFacts, output)
        badOutput.delete(view.id)
        entry('written')
        deps.written?.(membrane, view.id)
      } catch (err) {
        badOutput.set(view.id, view.basisHash)
        entry('failed', { reason: `refused: ${(err as Error).message}` })
      }
    }
    const summary = passSummary(membrane, report.goals)
    if (summary) log(summary)
    return report
  }

  return {
    run(membrane) {
      const run = (tails.get(membrane) ?? Promise.resolve()).then(() => pass(membrane))
      tails.set(
        membrane,
        run.catch(() => undefined)
      )
      return run
    }
  }
}
