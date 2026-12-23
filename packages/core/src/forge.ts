// Forge — shared contract between the forge adapters (server), the work graph
// (server) and the Forge tab (client). Types plus two pure helpers, so the
// client can import it without pulling server modules.

/** Where an item lives. 'local' = plans and tasks that live in Sovereign only. */
export type ForgeKind = 'github' | 'radicle' | 'gitlab' | 'gitea' | 'local'

/** One item on one forge. */
export interface ForgeRef {
  forge: ForgeKind
  /** "github.com", or a self-hosted host. */
  host: string
  /** "owner/name" (GitHub, GitLab, Gitea) or a Radicle RID. */
  repo: string
  kind: 'change' | 'issue' | 'branch'
  /** Number as a string on GitHub/GitLab/Gitea; hash on Radicle; branch name for branches. */
  id: string
}

export type ChangeState = 'open' | 'draft' | 'merged' | 'closed'
export type ChecksState = 'passing' | 'failing' | 'pending' | 'none'
export type ReviewState = 'requested' | 'approved' | 'changes_requested' | 'commented' | 'dismissed'

export interface Review {
  login: string
  state: ReviewState
}

export interface CheckSummary {
  state: ChecksState
  /** Names of failed checks, when the forge reports them. */
  failed?: string[]
}

/** A pull request, merge request or patch. */
export interface Change {
  ref: ForgeRef
  title: string
  body: string
  state: ChangeState
  author: string
  assignees: string[]
  reviewers: Review[]
  labels: string[]
  head: { branch?: string; sha: string }
  base: { branch: string }
  /** false = conflicts with the base; undefined = unknown. */
  mergeable?: boolean
  closes: ForgeRef[]
  references: ForgeRef[]
  checks?: CheckSummary
  createdAt: string
  updatedAt: string
  closedAt?: string
  url: string
  /** Forge-specific fields, shown on the card as they are. */
  extra?: Record<string, unknown>
}

export interface ForgeIssue {
  ref: ForgeRef
  title: string
  body: string
  state: 'open' | 'closed'
  closedReason?: 'completed' | 'not_planned'
  author: string
  assignees: string[]
  labels: string[]
  references: ForgeRef[]
  createdAt: string
  updatedAt: string
  closedAt?: string
  url: string
}

export interface ForgeBranch {
  name: string
  sha: string
}

export interface ForgeComment {
  author: string
  body: string
  createdAt: string
  url?: string
}

export interface ForgeCapabilities {
  reviews: boolean
  checks: boolean
  labels: boolean
  assignees: boolean
  crossRefs: boolean
}

export interface ListOpts {
  /** Only items updated at or after this ISO time. */
  since?: string
  /** Only items updated before this ISO time. */
  until?: string
  state?: 'open' | 'all'
}

/** One page of a newest-updated-first list, resumable from `cursor`. */
export interface ForgePage<T> {
  items: T[]
  /** Pass as `after` to read the next page; absent when there is none. */
  cursor?: string
  hasNext: boolean
}

export interface PageOpts {
  /** Cursor of the previous page. */
  after?: string
  /** Skip items updated at or after this ISO time. */
  until?: string
}

/** One forge adapter. Today only GitHub implements it. */
export interface Forge {
  kind: ForgeKind
  host: string
  capabilities: ForgeCapabilities
  listChanges(repo: string, opts?: ListOpts): Promise<Change[]>
  listIssues(repo: string, opts?: ListOpts): Promise<ForgeIssue[]>
  listBranches(repo: string): Promise<ForgeBranch[]>
  /** One page of changes (all states), for a resumable backfill. Optional: without it a backfill is one listChanges call. */
  pageChanges?(repo: string, opts?: PageOpts): Promise<ForgePage<Change>>
  /** One page of issues (all states), for a resumable backfill. */
  pageIssues?(repo: string, opts?: PageOpts): Promise<ForgePage<ForgeIssue>>
  /** Ahead/behind of a branch against the repo's default branch. */
  compare(repo: string, base: string, head: string): Promise<{ ahead: number; behind: number }>
  /** One change, read alone (tracked items outside every synced repo); undefined when it does not exist. */
  getChange?(ref: ForgeRef): Promise<Change | undefined>
  /** One issue, read alone; undefined when it does not exist. */
  getIssue?(ref: ForgeRef): Promise<ForgeIssue | undefined>
  checks(ref: ForgeRef): Promise<CheckSummary | undefined>
  comments(ref: ForgeRef): Promise<ForgeComment[]>
  /** The one write the Forge tab makes (assign ↔ forge assignee). */
  setAssignees(ref: ForgeRef, add: string[], remove: string[]): Promise<void>
  /** The login this adapter acts as. */
  identity(): Promise<string>
}

// ── Work graph ─────────────────────────────────────────────────────────

export type WorkNodeKind = 'change' | 'issue' | 'branch' | 'plan' | 'task'
export type Zone = 'past' | 'present' | 'future'
export type WorkNodeState = ChangeState | 'planned' | 'done' | 'in_progress' | 'paused' | 'cancelled'

export interface WorkNode {
  /** refKey(ref) for forge items; "plan:<project>/<path>"; "task:<taskId>". */
  id: string
  forge: ForgeKind
  kind: WorkNodeKind
  repo?: string
  number?: number
  title: string
  url?: string
  state: WorkNodeState
  zone: Zone
  author?: string
  assignees: string[]
  reviewers: Review[]
  labels: string[]
  /** Task ids of the work streams that own the node: at most one for a change or issue. */
  workstreams: string[]
  /** Streams the node is related to but not owned by: the epics of plans that name it. */
  relatedStreams?: string[]
  taskId?: string
  /** A task node's Markdown description. */
  description?: string
  /** Its task is paused: the user set it aside. Hidden unless `filters.showPaused`. */
  paused?: boolean
  branch?: { head: string; base: string; ahead?: number; behind?: number; conflict?: boolean }
  ci?: ChecksState
  /** The live one-line status (task transientState). */
  status?: string
  /** What Loop 2 (rethink) did or said about this node, oldest first. */
  rethink?: RethinkNote[]
  /** An open change's code structure (Graphcoder), when the host wires it in and the repo has a local checkout. */
  structure?: WorkNodeStructure
  createdAt: string
  updatedAt: string
  closedAt?: string
  /** A closed issue: completed, or closed as not planned (cancelled). */
  closedReason?: 'completed' | 'not_planned'
  /** Its category: the user's, else the rules', else rethink's. Absent: uncategorised. */
  category?: WorkCategory
  categorySource?: WorkCategorySource
  /** Its mental-model page (user's choice, else rethink's). Absent: not placed yet. */
  concept?: ConceptRef
  /** A short phrase (2–6 words) for the outline and the canvas card; the title stays the fallback. */
  label?: string
  /** Who set `concept` and `label`. */
  placeSource?: 'rethink' | 'user'
  /** Its milestone, resolved by `resolveMilestones` (own tag, else its stream's). Absent: untagged, "Not scheduled". */
  milestone?: ResolvedMilestone
  /** Its sprint: the Monday (YYYY-MM-DD, `isSprint`) of the week it is planned for. Absent: none. */
  sprint?: string
}

/**
 * feature = new or improved user-facing capability; bug = a fix for a defect; design = plans, specs,
 * architecture, docs, RFCs, proposals; future = tech debt and enabling work (refactors, infrastructure,
 * internal libraries, migrations, dependency upgrades, CI and test infrastructure), not "later".
 */
export type WorkCategory = 'feature' | 'future' | 'design' | 'bug'
export const WORK_CATEGORIES: readonly WorkCategory[] = ['feature', 'bug', 'design', 'future']
/** Who decided a node's category. Precedence: user > rule > rethink. */
export type WorkCategorySource = 'rule' | 'rethink' | 'user'

/** A stored category choice (rule categories are derived, never stored). */
export interface NodeCategoryRecord {
  nodeId: string
  category: WorkCategory
  source: 'rethink' | 'user'
  reason?: string
  at: string
}

// ── Planning fields: concept, label, milestone, sprint, canvas position ───────────────────

// A sprint is a week of work, named by its Monday as an ISO date ("2026-12-14").

/** The filter value for the sprint of today: a saved view that holds it follows the calendar. */
export const CURRENT_SPRINT = 'current'

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** True when `s` is an ISO date (YYYY-MM-DD) that falls on a Monday. */
export function isSprint(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && d.getUTCDay() === 1
}

/** The sprint of the week that holds `at`, by the local calendar. */
export function sprintOf(at: number | Date): string {
  const d = new Date(at)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** A mental-model page of a repo, or "no page fits" (the record's reason says why). */
export type ConceptRef = { repo: string; page: string } | { none: true }

/** The key of a concept page in filters and maps: "<repo>:<page path>". */
export const conceptKey = (c: { repo: string; page: string }): string => `${c.repo}:${c.page}`

/** One page of a mental-model folder. `id` is its path inside the folder ("perspectives/sync.md"). */
export interface ConceptPage {
  id: string
  title: string
  /** The parent page's id; null for the root (the folder's README). */
  parent: string | null
}

/** A repo's mental-model tree at a ref, parsed from the folder's README index. */
export interface ConceptTree {
  repo: string
  /** The commit the pages were read at. */
  ref: string
  pages: ConceptPage[]
}

/** A milestone of a membrane. The config lists them in time order (`forge.milestones[membrane]`). */
export interface ForgeMilestone {
  id: string
  name: string
  /** One line shown under the region title (who it is for, when). */
  note?: string
}

/**
 * Where a node's milestone comes from, first that applies: its own tag (`own`); the tag of its stream, a
 * parent stream or its goal (`stream`). Neither: the node is untagged ("Not scheduled", no milestone).
 */
export type MilestoneSource = 'own' | 'stream'

export interface ResolvedMilestone {
  id: string
  source: MilestoneSource
  /** `stream`: the stream or goal id that carries the tag. */
  from?: string
}

/**
 * A stored planning record of a node or a stream (a stream's id is its task id). One record per id and
 * source; precedence user > rethink per field. A field absent leaves it as it is; null clears it.
 */
export interface NodePlaceRecord {
  nodeId: string
  source: 'rethink' | 'user'
  concept?: ConceptRef | null
  label?: string | null
  /** A milestone id of the membrane. */
  milestone?: string | null
  /** A sprint: a Monday as YYYY-MM-DD (`isSprint`). Nodes only; a stream takes none. */
  sprint?: string | null
  reason?: string
  at: string
}

/**
 * A card's place on the canvas, set by the user's drag (auto-placed cards store nothing).
 * `id` is a node id, or "tree:<region id>:<goal id>" for a goal card in a region.
 * `region` is a milestone id, `UNSCHEDULED_REGION`, or `OPEN_REGION` when the membrane has no milestones;
 * x and y are inside that region, in canvas units.
 */
export interface CanvasPosition {
  id: string
  region: string
  x: number
  y: number
}

/** The one canvas region of a membrane without milestones: "Open work". */
export const OPEN_REGION = 'open'
/** The canvas region after the last milestone, for untagged work: "Not scheduled". */
export const UNSCHEDULED_REGION = 'unscheduled'

/** The canvas region ids of a membrane: its milestones then "Not scheduled", or the one "Open work". */
export const canvasRegionIds = (milestones: Array<{ id: string }>): string[] =>
  milestones.length ? [...milestones.map((m) => m.id), UNSCHEDULED_REGION] : [OPEN_REGION]

/**
 * The structure of a change as its node carries it: state and the numbers a card shows. The full structure
 * (symbols, modules, tests) comes from Graphcoder's `GET /api/graphcoder/structure/cached?path=&base=&head=`.
 */
export interface WorkNodeStructure {
  state: 'computing' | 'ready' | 'failed'
  /** Local checkout the structure is computed in */
  path: string
  /** Computing: the base ref asked for (`origin/dev`); ready: the merge-base sha */
  base: string
  /** Head sha */
  head: string
  /** Ready: how far the change spreads (diameter of its changed symbols) and in how many separate parts */
  reach?: number
  parts?: number
  /** Ready: modules touched, symbols added + removed + modified, tests that reach the change */
  modules?: number
  symbols?: number
  tests?: number
  /** Ready, when the repo has a concept tree and the change touches it: one line of shifted and touched concepts */
  concepts?: string
  /** Failed: why */
  error?: string
}

/** A rethink action shown on a node's card. */
export interface RethinkNote {
  at: string
  /** note = forge_note; dispatch = a job sent to a thread; draft = a bug-report draft; attention = told the user. */
  kind: 'note' | 'dispatch' | 'draft' | 'attention'
  text: string
  /** The run report it belongs to. */
  runId?: string
}

/** `depends-on`: `from` cannot finish before `to` (any node or work-stream id at either end). */
export type WorkEdgeKind =
  | 'base'
  | 'merged-into'
  | 'closes'
  | 'references'
  | 'paired'
  | 'plans'
  | 'subtask'
  | 'related'
  | 'depends-on'

/** Who made an edge: Loop 1 sync, Loop 2 rethink, or the user (by hand, or accepting a rethink edge). */
export type WorkEdgeSource = 'sync' | 'rethink' | 'user'

export interface WorkEdge {
  from: string
  to: string
  kind: WorkEdgeKind
  /** Future-facing: references, plans, related, closes on an open issue. */
  dashed: boolean
  source: WorkEdgeSource
  reason?: string
  confidence?: number
}

/**
 * What a `pr_watch` follows. The fine kinds: `ci_failed`, `ci_passed`,
 * `changes_requested`, `approved`, `comments` (human authors), `bot_comments`,
 * `state` (merged, closed, reopened, draft, ready). `ci` and `reviews` are
 * accepted aliases (`PR_WATCH_ALIASES`).
 */
export const PR_WATCH_EVENTS = [
  'ci_failed',
  'ci_passed',
  'changes_requested',
  'approved',
  'comments',
  'bot_comments',
  'state',
  'ci',
  'reviews'
] as const
export type PrWatchEvent = (typeof PR_WATCH_EVENTS)[number]

/**
 * `ci` = ci_failed + ci_passed. `reviews` = changes_requested + approved +
 * every other submitted review (COMMENTED, DISMISSED), whoever wrote it, as
 * before the fine kinds existed.
 */
export const PR_WATCH_ALIASES: Readonly<Partial<Record<PrWatchEvent, readonly PrWatchEvent[]>>> = {
  ci: ['ci_failed', 'ci_passed'],
  reviews: ['changes_requested', 'approved']
}

/** A watch follows `kind` itself or through an alias. */
export function prWatchWants(events: readonly PrWatchEvent[], kind: PrWatchEvent): boolean {
  return events.some((e) => e === kind || Boolean(PR_WATCH_ALIASES[e]?.includes(kind)))
}

/** The watch follows any CI result. */
export const prWatchWantsCi = (events: readonly PrWatchEvent[]) =>
  prWatchWants(events, 'ci_failed') || prWatchWants(events, 'ci_passed')

/** Every event is a CI kind: the watch ends with its CI result. */
export const prWatchCiOnly = (events: readonly PrWatchEvent[]) =>
  events.every((e) => e === 'ci' || e === 'ci_failed' || e === 'ci_passed')

/**
 * A bot account: GitHub App bots end in `[bot]`; machine users carry `bot` as
 * a name segment (`lal-bot`, `data-bot-coasys`). The Forge's triage and PR
 * watch's `comments` / `bot_comments` split share this rule.
 */
export function isBotLogin(login: unknown): boolean {
  return typeof login === 'string' && /\[bot\]$|(^|[-_])bot([-_]|$)/i.test(login)
}

/** The fine-kind events version. A stored watch without it predates the fine kinds. */
export const PR_WATCH_EVENTS_VERSION = 2

/** One thing a PR watch may hear: a comment (issue or inline), a submitted review, or a CI result. */
export type PrWatchItem =
  | { kind: 'comment'; author?: string }
  | {
      kind: 'review'
      author?: string
      /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED (any case). */ state?: string
    }
  | { kind: 'ci_failed' | 'ci_passed' }

/**
 * Whether a watch delivers `item`. The one rule PR watch filters with and the
 * Forge reads to leave out its own copy of an event a thread already hears.
 *
 * A watch stored before the fine kinds (`eventsVersion` unset) keeps its old
 * meaning: `comments` is every comment, human or bot, and reviews come only
 * with `reviews`. A newer watch: a comment by a bot needs `bot_comments`, by
 * anyone else `comments`; a COMMENTED review counts as a comment the same way.
 */
export function prWatchHears(
  w: { events: readonly PrWatchEvent[]; eventsVersion?: number },
  item: PrWatchItem
): boolean {
  const ev = w.events
  const legacy = w.eventsVersion === undefined
  if (item.kind !== 'comment' && item.kind !== 'review') return prWatchWants(ev, item.kind)
  const commentKind = isBotLogin(item.author) ? 'bot_comments' : 'comments'
  if (item.kind === 'comment') return legacy ? ev.includes('comments') : prWatchWants(ev, commentKind)
  if (ev.includes('reviews')) return true
  if (legacy) return false
  switch ((item.state ?? '').toUpperCase()) {
    case 'APPROVED':
      return prWatchWants(ev, 'approved')
    case 'CHANGES_REQUESTED':
      return prWatchWants(ev, 'changes_requested')
    case 'COMMENTED':
      return prWatchWants(ev, commentKind)
    default:
      return false
  }
}

export interface AgentOverlay {
  nodeId: string
  thread?: { id: string; label: string; status: 'working' | 'thinking' | 'idle' }
  subagents: { key: string; label: string; startedAt: number }[]
  /** PR watches (`pr_watch`) threads hold on this node, merged: since the oldest,
   *  every event they follow, and whether one still waits on CI. */
  prWatch?: { since: number; events: PrWatchEvent[]; ciWaiting: boolean }
  /** user = the owner thread is idle on a question to the user. */
  waitingOn?: 'ci' | 'review' | 'user' | null
}

export interface WorkStream {
  /** The stream's task id. */
  id: string
  name: string
  membrane: string
  parentId?: string
  memberCount: number
  /** Graph nodes related to the stream (a plan of it names them) without being members; set by the work graph. */
  relatedCount?: number
  /** From its task's state (`epicStatusOf`); an archived stream is left out of the graph unless asked for. */
  status: EpicStatus
  /** The plan key ("plan:<project>/<path>") of a stream a plan file made; absent for a hand-made stream. */
  plan?: string
  /** Its leaves over its whole subtree (sub-streams included); set by the work graph's `graph()`. */
  progress?: StreamProgress
  /** The milestone tag stored on the stream itself (a goal or stream); its items inherit it. */
  milestone?: string
}

/**
 * A stream's leaves (member PRs, issues and task-only tasks) over its subtree.
 * `total` leaves cancelled ones out; `blocked` counts open leaves waiting on another open PR or on an unfinished `depends-on` target.
 */
export interface StreamProgress {
  done: number
  total: number
  blocked: number
}

/** A goal-tree leaf's state (plan §7.3): merged / closed completed → done, closed unmerged / not planned → cancelled. Plans and branches are no leaves (undefined). */
export function leafState(
  n: Pick<WorkNode, 'kind' | 'state' | 'closedReason'>
): 'done' | 'cancelled' | 'open' | undefined {
  switch (n.kind) {
    case 'change':
      return n.state === 'merged' ? 'done' : n.state === 'closed' ? 'cancelled' : 'open'
    case 'issue':
      return n.state === 'open' ? 'open' : n.closedReason === 'not_planned' ? 'cancelled' : 'done'
    case 'task':
      return n.state === 'done' ? 'done' : n.state === 'cancelled' ? 'cancelled' : 'open'
    default:
      return undefined
  }
}

export interface ForgeView {
  id: string
  membrane: string
  title: string
  /** "owner/name" repos; empty = every repo of the membrane. */
  repos: string[]
  filters: ForgeFilters
  height?: number
}

export interface ForgeFilters {
  repos?: string[]
  /** Node kinds to show: PRs (`change`), issues, plans, tasks, branches. */
  kinds?: WorkNodeKind[]
  /** Categories to show; an uncategorised node passes no category filter. */
  categories?: WorkCategory[]
  authors?: string[]
  assignees?: string[]
  reviewers?: string[]
  requestedFromMe?: boolean
  labels?: string[]
  /** Selected epics (work stream ids): the client focuses the canvas on their members. */
  workstreams?: string[]
  /**
   * Epic statuses the epics panel shows (empty = every status but archived). Statuses
   * chosen and no epic picked in `workstreams`: every epic with those statuses is selected.
   */
  epicStatus?: EpicStatus[]
  /** false = show only the selected epics' members, not their direct neighbours too (default on). */
  epicNeighbours?: boolean
  /** true = the selected epics' related items count too ("Owned + related"); default owned only. */
  epicRelated?: boolean
  /** "Not in a tree": only open PRs and issues no work stream owns (client-side, like the epic selection). */
  orphans?: boolean
  agent?: 'any' | 'waiting-ci' | 'waiting-review'
  updatedWithinDays?: number
  text?: string
  /** Show paused items and paused epics (with the streams and items below a paused epic); default hidden. */
  showPaused?: boolean
  /** Show finished items (merged, closed, done, cancelled); default hidden, except those the search text matches. */
  showClosed?: boolean
  /** Show plan epics that own no items (none in their subtree, no hand-made node below); default hidden. */
  showEmpty?: boolean
  /** Selected concept pages (`conceptKey`): the client focuses on the nodes placed under them. */
  concepts?: string[]
  /** Sprints to show: Mondays (YYYY-MM-DD), or `CURRENT_SPRINT` for this week's. Client-side; a node with no sprint passes none. */
  sprints?: string[]
}

/** Filter keys that saved views may still carry from older releases: ignored on load, dropped on save. */
export const RETIRED_FILTER_KEYS = ['states', 'zones', 'dim'] as const

/** The filters without the retired keys. */
export function withoutRetiredFilters(f: ForgeFilters): ForgeFilters {
  const out = { ...f } as Record<string, unknown>
  for (const k of RETIRED_FILTER_KEYS) delete out[k]
  return out as ForgeFilters
}

/** GET /api/forge response. */
export interface ForgeGraph {
  membrane: string
  /** The window served: [since, until). */
  since: string
  until: string
  nodes: WorkNode[]
  edges: WorkEdge[]
  workstreams: WorkStream[]
  /** True while the first backfill still runs. */
  syncing: boolean
  /** GitHub sync is off (`forge.enabled` false): only plans and tracked tasks show. */
  syncOff?: boolean
  lastSyncAt?: string
  /** The membrane's forge login (the account Forge acts as); the client's "requested from me" filter matches it. */
  identity?: string
  /** The membrane's milestones in time order (config `forge.milestones`); empty: the canvas has no regions. */
  milestones?: ForgeMilestone[]
  /** The concept trees of the membrane's mental-model folders (config `forge.mentalModels`). */
  concepts?: ConceptTree[]
  /** The user's stored canvas positions (nodes and tree cards). */
  positions?: CanvasPosition[]
}

// ── Task port ──────────────────────────────────────────────────────────
// What the work graph needs from the task graph. @sovereign/tasks binds it
// (createForgeTaskPort); the work graph's tests use an in-memory one.

export type PortTaskState = 'pending' | 'in_progress' | 'paused' | 'completed' | 'cancelled'

/** An epic's (work stream's) status: the user's call, stored as its task's state. */
export type EpicStatus = 'planned' | 'active' | 'paused' | 'archived'
export const EPIC_STATUSES: readonly EpicStatus[] = ['active', 'planned', 'paused', 'archived']

const EPIC_STATE: Record<EpicStatus, PortTaskState> = {
  planned: 'pending',
  active: 'in_progress',
  paused: 'paused',
  archived: 'cancelled'
}

/** pending → planned, in_progress → active, paused → paused, cancelled or completed → archived. */
export function epicStatusOf(state: PortTaskState): EpicStatus {
  if (state === 'completed') return 'archived'
  return (Object.keys(EPIC_STATE) as EpicStatus[]).find((s) => EPIC_STATE[s] === state) ?? 'planned'
}

/** The task state an epic status is stored as. */
export function stateOfEpicStatus(status: EpicStatus): PortTaskState {
  return EPIC_STATE[status]
}

export type PortTaskKind = 'change' | 'issue' | 'plan'

/** Last-known forge status written onto a task (the TaskProvider's status fields). */
export interface PortTaskStatus {
  kind: PortTaskKind
  /** Change state, issue state ("open" / "closed:completed" / "closed:not_planned") or plan state. */
  state: string
  checks?: ChecksState
  failedChecks?: string[]
  review?: 'approved' | 'changes_requested' | 'review_required' | 'none'
  /** Comment count at the last poll (issue + review comments); absent = not read. */
  unresolvedComments?: number
  lastPolledAt: string
}

export interface PortTask {
  id: string
  name: string
  state: PortTaskState
  threadId: string | null
  transientState: string | null
  membrane: string | null
  /** Provider key: refKey(ref) for a change or issue, "plan:<project>/<path>" for a plan; null for a task-only task. */
  key: string | null
  /** Provider kind; absent for a task-only task. */
  kind?: PortTaskKind
  parentIds: string[]
  childIds: string[]
  /** A WorkStream task. */
  isStream: boolean
  /** A task-only task's Markdown description. */
  description?: string
  status?: PortTaskStatus
  createdAt: string
  updatedAt: string
}

export interface TaskInit {
  name: string
  membrane: string
  kind: PortTaskKind
  url?: string
  ref?: ForgeRef
  plan?: { project: string; path: string }
  /** Make the task a work stream (an existing task for the key becomes one). */
  stream?: boolean
}

export interface RelatedEdgeRecord {
  from: string
  to: string
  kind: WorkEdgeKind
  reason?: string
  confidence?: number
  source: WorkEdgeSource
  /** Accepted by the user: shown as source 'user'. */
  accepted: boolean
  createdAt: string
}

export interface TaskPort {
  /** The task for a provider key, created when missing (idempotent). */
  ensureTask(key: string, init: TaskInit): Promise<PortTask>
  get(taskId: string): Promise<PortTask | undefined>
  findByKey(key: string): Promise<PortTask | undefined>
  setThread(taskId: string, threadId: string | null): Promise<void>
  setState(taskId: string, state: PortTaskState): Promise<void>
  setTransientState(taskId: string, text: string | null): Promise<void>
  setStatus(taskId: string, status: PortTaskStatus): Promise<void>
  /** Every task (streams included) of a membrane. */
  listByMembrane(membrane: string): Promise<PortTask[]>
  /** Every task with a change or issue provider, any membrane or none. */
  listForgeItems(): Promise<PortTask[]>
  streamsOf(membrane: string): Promise<WorkStream[]>
  createStream(membrane: string, name: string, parentId?: string): Promise<WorkStream>
  setName(taskId: string, name: string): Promise<void>
  /** Make a task a work stream, or a plain task again (its links stay). */
  setStream(taskId: string, isStream: boolean): Promise<void>
  /** A change or issue task has one owning stream: adding it to one removes it from any other. */
  addToStream(streamId: string, taskId: string): Promise<void>
  removeFromStream(streamId: string, taskId: string): Promise<void>
  /** A membrane's saved views, in order. */
  getViews(membrane: string): Promise<ForgeView[]>
  /** Replace a membrane's views (the order is kept). */
  putViews(membrane: string, views: ForgeView[]): Promise<ForgeView[]>
  listRelated(membrane: string): Promise<RelatedEdgeRecord[]>
  /** An edge already there (same from, to, kind) is returned as it is. */
  addRelated(membrane: string, edge: Omit<RelatedEdgeRecord, 'createdAt' | 'accepted'>): Promise<RelatedEdgeRecord>
  /** false when no such edge exists. */
  acceptRelated(membrane: string, from: string, to: string, kind: WorkEdgeKind): Promise<boolean>
  deleteRelated(membrane: string, from: string, to: string, kind: WorkEdgeKind): Promise<boolean>
  /** The membrane's stored categories, one per (node, source). */
  listCategories(membrane: string): Promise<NodeCategoryRecord[]>
  /** Set one source's category of a node; `category: null` clears it. */
  setCategory(
    membrane: string,
    nodeId: string,
    source: NodeCategoryRecord['source'],
    category: WorkCategory | null,
    reason?: string
  ): Promise<NodeCategoryRecord | null>
  /** The membrane's stored place records (concept, label, milestone), one per (node or stream, source). */
  listPlaces(membrane: string): Promise<NodePlaceRecord[]>
  /**
   * Change one source's place record of a node or stream: a field absent stays, null clears it; the record
   * goes when no field is left (null). `reason` replaces the record's reason when given.
   */
  setPlace(
    membrane: string,
    nodeId: string,
    source: NodePlaceRecord['source'],
    patch: Pick<NodePlaceRecord, 'concept' | 'label' | 'milestone' | 'sprint'>,
    reason?: string
  ): Promise<NodePlaceRecord | null>
  /** The membrane's decisions, open and resolved. */
  listDecisions(membrane: string): Promise<Decision[]>
  getDecision(id: string): Promise<Decision | undefined>
  /** Store a decision whole (create or replace by id). */
  putDecision(decision: Decision): Promise<Decision>
  /** The membrane's actions, open and closed. */
  listActions(membrane: string): Promise<Action[]>
  getAction(id: string): Promise<Action | undefined>
  /** Store an action whole (create or replace by id). */
  putAction(action: Action): Promise<Action>
}

// ── Decisions ─────────────────────────────────────────────────────────

export type DecisionStatus = 'open' | 'resolved'
export const DECISION_STATUSES: readonly DecisionStatus[] = ['open', 'resolved']
export type DecisionSourceKind = 'plan' | 'thread' | 'node' | 'other'
export const DECISION_SOURCE_KINDS: readonly DecisionSourceKind[] = ['plan', 'thread', 'node', 'other']

/**
 * The resolution of a decision marked stale: what its thread reads after the arrow. Stale is a resolution, not a
 * status: the decision resolves through the usual path, and this text tells the thread to double-check.
 */
export const STALE_RESOLUTION =
  'Stale: the user marked this no longer valid or needed. Check it: if the work it was for is done or dropped, say so; if it still matters, open it again with current facts.'

/** Where a decision came up: a plan path, a thread id, a work-graph node id, or free text. */
export interface DecisionSource {
  kind: DecisionSourceKind
  ref: string
  label?: string
}

/** A question the user has to answer; its resolution goes to `threadId`. */
export interface Decision {
  /** `forge-decision://<membrane>/<uuid>` */
  id: string
  membrane: string
  /** The decision to make, one line. */
  question: string
  /** Why it matters: short markdown. */
  context?: string
  /** Suggested answers. */
  options?: string[]
  source?: DecisionSource
  /** Free-text group name: decisions with the same group form a group. */
  group?: string
  /** The thread that receives the resolution. */
  threadId?: string
  status: DecisionStatus
  resolution?: string
  createdAt: string
  resolvedAt?: string
  /** A thread id, or 'user'. */
  createdBy?: string
}

// ── Actions ───────────────────────────────────────────────────────────

export type ActionStatus = 'open' | 'done' | 'dropped'
export const ACTION_STATUSES: readonly ActionStatus[] = ['open', 'done', 'dropped']

/** Something to do, left for the user. Like a decision without options: nothing is sent when it closes. */
export interface Action {
  /** `forge-action://<membrane>/<uuid>` */
  id: string
  membrane: string
  /** What to do, one line. */
  what: string
  /** Why it matters: markdown. May be empty until a thread fills it in. */
  why: string
  /** How to do it: markdown. May be empty until a thread fills it in. */
  how: string
  source?: DecisionSource
  group?: string
  /** The thread the action belongs to; questions about it go here. */
  threadId?: string
  status: ActionStatus
  /** A note recorded when it was closed. */
  note?: string
  createdAt: string
  /** When it was marked done or dropped. */
  doneAt?: string
  /** A thread id, or 'user'. */
  createdBy?: string
}

/** What an ask (or a request to fill in an action) sent to the action's thread. */
export interface ActionDelivery {
  threadId: string
  sent: boolean
  error?: string
}

/** What one resolve call sent to one thread. */
export interface DecisionDelivery {
  threadId: string
  /** The decision ids its message holds. */
  ids: string[]
  sent: boolean
  error?: string
}

/** What a thread assigned to a node is asked to do, unless the user writes the prompt. */
export function defaultWorkPrompt(n: WorkNode): string {
  const target = n.url ?? (n.kind === 'plan' ? `the plan "${n.title}" (${n.id.replace(/^plan:/, '')})` : `"${n.title}"`)
  switch (n.kind) {
    case 'change':
      return `Work on ${target}: fetch the PR, its comments and CI, then address the review comments and failing checks, merge the base in if it is behind, and push.`
    case 'issue':
      return `Work on ${target}: fetch the issue, its comments and any linked PRs, then fix it on a branch and open a PR that closes it.`
    case 'branch':
      return `Work on the branch ${n.branch?.head ?? n.title}${n.repo ? ` in ${n.repo}` : ''}: fetch it, compare it with its base, then finish the work and open a PR.`
    case 'plan':
      return `Work on ${target}: read the plan and the PRs and issues it names, then take the next open step.`
    default:
      return `Work on the task ${target}: read its parent streams and linked items, then do it and report back.`
  }
}

/** The Loop 2 tools, registered only in a membrane's forge-rethink thread. */
export const FORGE_TOOLS = [
  'forge_search',
  'forge_relate',
  'forge_stream_add',
  'forge_dispatch',
  'forge_bug_draft',
  'forge_attention',
  'forge_note',
  'forge_supersede',
  'forge_depend',
  'forge_categorize',
  'forge_place',
  'forge_stream_create',
  'forge_stream_rename',
  'forge_stream_status',
  'forge_stream_remove',
  'forge_stream_merge',
  'forge_stream_parent'
] as const
export type ForgeToolName = (typeof FORGE_TOOLS)[number]

/** String form of a ForgeRef: "github:github.com/coasys/ad4m#1390", branches "…@feat/x". */
export function refKey(ref: ForgeRef): string {
  const sep = ref.kind === 'branch' ? '@' : '#'
  return `${ref.forge}:${ref.host}/${ref.repo}${sep}${ref.id}`
}

/** Inverse of refKey for change/issue keys; the kind cannot be told from the key, so it is passed in. */
export function parseRefKey(key: string, kind: ForgeRef['kind']): ForgeRef | undefined {
  const m = /^(github|radicle|gitlab|gitea|local):([^/]+)\/([^#@]+)([#@])(.+)$/.exec(key)
  if (!m) return undefined
  return { forge: m[1] as ForgeKind, host: m[2], repo: m[3], kind, id: m[5] }
}

// ── Trusted authors ───────────────────────────────────────────────────

/** A membrane's allow list of forge logins (config `forge.trustedAuthors`). */
export interface TrustedAuthors {
  /** The membrane's own list, or the `"*"` list every other membrane takes. */
  source: 'membrane' | '*'
  logins: string[]
  /** Case-insensitive. */
  has(login: string): boolean
}

/**
 * The allow list a membrane follows: its own list, else `"*"`, else none
 * (undefined: every author passes). A null membrane (an item no membrane
 * holds) takes `"*"`. An empty list trusts nobody.
 */
export function trustedAuthorsOf(
  map: Record<string, string[]> | undefined,
  membrane: string | null | undefined
): TrustedAuthors | undefined {
  const listOf = (key: string) => (map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined)
  const own = membrane && membrane !== '*' ? listOf(membrane) : undefined
  const logins = own ?? listOf('*')
  if (!logins) return undefined
  const set = new Set(logins.map((l) => l.toLowerCase()))
  return {
    source: own ? 'membrane' : '*',
    logins: [...logins],
    has: (login) => Boolean(login) && set.has(login.toLowerCase())
  }
}
