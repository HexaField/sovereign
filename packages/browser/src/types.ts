// Browser module — public types. Manager keeps a Map<sessionId, BrowserSession>
// of long-lived Playwright pages; the MCP `sovereign.browser_*` tools call
// open/act/close against it.

export interface BrowserOpenOptions {
  /** URL to navigate to immediately after opening. */
  url: string
  /** Headed (visible) window. Defaults to false (headless). */
  headed?: boolean
  /** Viewport size hints. */
  viewport?: { width: number; height: number }
  /** Render with the GPU. Default false: software rendering. */
  gpu?: boolean
  /** Device pixel ratio. Default 1. */
  deviceScaleFactor?: number
  /** Optional explicit session id to reuse — if already open, returns it. */
  sessionId?: string
  /** Abort when the caller gives up: the open stops and its context closes. */
  signal?: AbortSignal
}

export interface BrowserOpenResult {
  sessionId: string
  url: string
  title: string
  /** Compact ARIA snapshot of interactive elements, with refs the agent can pass back. */
  summary: string
  /** What renders this session. */
  environment: BrowserEnvironment
  /** Set when the result differs from the request, for example software rendering with `gpu`. */
  message?: string
}

export interface BrowserEnvironment {
  /** Chromium version. */
  version: string
  /** WebGL renderer string. */
  renderer: string
  /** `gpu_compositing` and `rasterization` from CDP `SystemInfo.getInfo`. */
  gpuCompositing: string
  rasterization: string
  /** False for software rendering (SwiftShader, llvmpipe). */
  hardware: boolean
  /** Flags that Sovereign adds to Playwright's own. */
  args: string[]
}

/** `causes` also records which change invalidated style and the cost of each selector. */
export type TraceLevel = 'summary' | 'causes'

/** Discriminated union of supported actions covering the page-level
 *  operations you'd run in a typical browse-and-extract workflow. */
/** A point in CSS px of the viewport, or the centre of an element. */
export type InputTarget = { x: number; y: number } | { ref: string } | { selector: string }

export type InputModifier = 'alt' | 'ctrl' | 'meta' | 'shift'

export type InputStep =
  /** Move along the path. */
  | { type: 'move'; path: InputTarget[]; durationMs: number; hz?: number }
  /** Press at the first point, move along the path, release at the last point. */
  | { type: 'drag'; path: InputTarget[]; durationMs: number; hz?: number; button?: 'left' | 'middle' | 'right' }
  /** `deltaX` and `deltaY` are totals, split over the stream. `ctrl` gives the shape of a trackpad zoom. */
  | {
      type: 'wheel'
      at: InputTarget
      deltaX?: number
      deltaY?: number
      durationMs?: number
      hz?: number
      modifiers?: InputModifier[]
    }
  /** `speed` is in px per second (default 800). */
  | { type: 'pinch'; at: InputTarget; scale: number; source?: 'trackpad' | 'touch'; speed?: number }
  | { type: 'pause'; ms: number }
  /** Start a named interaction in the running trace. */
  | { type: 'mark'; name: string }

export interface InputResult {
  /** Mouse events dispatched, plus one for each pinch. */
  sent: number
  /** Time the stream took to send. Waits at marks and for the last replies are not part of it. */
  durationMs: number
  /** Worst delay of an event behind its schedule. A large value means the run is not reliable. */
  lateMs: number
}

export type NetworkConditions = 'off' | 'offline' | { latencyMs: number; downKbps: number; upKbps: number }

export interface EmulateOptions {
  viewport?: { width: number; height: number }
  deviceScaleFactor?: number
  userAgent?: string
  touch?: boolean
  reducedMotion?: boolean
  colorScheme?: 'light' | 'dark'
  /** First go back to the values of `open`. */
  reset?: boolean
}

/** Count limits for one interaction. A limit applies to one recalculation, input event or frame, not to a total. */
export interface PerfBudget {
  /** The `mark` name. */
  interaction: string
  maxElementsPerRecalc?: number
  /** Restyled elements divided by input events. */
  maxElementsPerInputEvent?: number
  maxRecalcsPerFrame?: number
  maxLayoutsPerFrame?: number
  maxForcedLayouts?: number
  /** DOM nodes at the end of the interaction, after a forced garbage collection. */
  maxDomNodes?: number
  maxDomNodeGrowth?: number
}

export interface BudgetViolation {
  interaction: string
  budget: string
  limit?: number
  actual?: number
  /** Set when the budget could not be measured. */
  reason?: string
}

export type BrowserAct =
  | { kind: 'navigate'; url: string; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }
  | {
      kind: 'click'
      ref?: string
      selector?: string
      x?: number
      y?: number
      doubleClick?: boolean
      button?: 'left' | 'middle' | 'right'
    }
  | { kind: 'type'; text: string; ref?: string; selector?: string; submit?: boolean }
  | { kind: 'fill'; text: string; ref?: string; selector?: string }
  | { kind: 'press'; key: string; ref?: string; selector?: string }
  | { kind: 'hover'; ref?: string; selector?: string }
  | { kind: 'scroll'; deltaX?: number; deltaY?: number; ref?: string; selector?: string }
  | { kind: 'wait'; timeMs?: number; selector?: string; loadState?: 'load' | 'domcontentloaded' | 'networkidle' }
  | { kind: 'snapshot'; mode?: 'aria' | 'text' }
  | { kind: 'screenshot'; fullPage?: boolean; selector?: string }
  | { kind: 'evaluate'; fn: string }
  | { kind: 'extract'; selector?: string }
  | { kind: 'metrics'; op: 'start' | 'read' }
  | { kind: 'trace'; op: 'start'; level?: TraceLevel }
  /** Start a named interaction in the running trace: `performance.mark('sov:<name>')`. */
  | { kind: 'trace'; op: 'mark'; name: string }
  | { kind: 'trace'; op: 'stop'; budgets?: PerfBudget[] }
  /** Summarise a trace file under the uploads or traces directory. */
  | { kind: 'trace'; op: 'analyze'; path: string; budgets?: PerfBudget[] }
  | { kind: 'input'; steps: InputStep[] }
  | ({ kind: 'emulate' } & EmulateOptions)
  /** `cpuRate` 1 is no throttle. */
  | { kind: 'throttle'; cpuRate?: number; network?: NetworkConditions }
  | { kind: 'close' }

export interface BrowserActResult {
  /** Human-readable summary line for the agent (e.g. "clicked", "typed 'foo'"). */
  message: string
  /** Updated URL after the action. */
  url?: string
  /** Updated title. */
  title?: string
  /** Optional extracted text content (snapshot/extract/evaluate results). */
  text?: string
  /** Optional base64 image (screenshot). */
  imageBase64?: string
  /** MIME type when imageBase64 is set. */
  imageMime?: string
  /** Updated ARIA snapshot when the action moved the page. */
  summary?: string
}

/** Changes since `metrics` `start`; `nodes` is the current DOM node count. */
export interface MetricsResult {
  recalcStyleCount: number
  recalcStyleMs: number
  layoutCount: number
  layoutMs: number
  taskMs: number
  scriptMs: number
  nodes: number
  nodesDelta: number
}

export interface TraceInteraction {
  /** From a mark, or `all` when the trace has no mark. */
  name: string
  /** Mouse, wheel, key and touch events that the page received. */
  inputEvents: number
  /** Frames drawn. */
  frames: number
  styleRecalcs: number
  maxElementsPerRecalc: number
  totalElements: number
  /** Most style recalculations, and layouts, before one main thread commit. */
  maxRecalcsPerFrame: number
  maxLayoutsPerFrame: number
  layouts: number
  /** Layouts and style recalculations that ran inside a script. */
  forcedLayouts: number
  styleMs: number
  /** DOM nodes at the end, after a garbage collection. Live traces only. */
  domNodes?: number
  domNodeGrowth?: number
}

export interface TraceStyleSource {
  /** `url:line:column` of the script that made style dirty (1-based, no query or hash). */
  at: string
  fn?: string
  /** The class, id, attribute or pseudo state that changed. Needs level `causes`. */
  changed?: string
  recalcs: number
  elements: number
  maxElements: number
}

export interface TraceSelector {
  selector: string
  matchAttempts: number
  matches: number
  us: number
}

export interface TraceConditions {
  viewport: string
  deviceScaleFactor: number
  /** CPU slowdown. 1 is none. */
  cpuRate: number
  /** Absent when the network is not throttled. */
  network?: string
}

export interface TraceSummary {
  /** `environment` and `conditions` describe a live trace; `analyze` omits them. */
  environment?: BrowserEnvironment
  conditions?: TraceConditions
  durationMs: number
  mainThread: { busyMs: number; longTasks: number; longestTaskMs: number }
  frames: { presented: number; partial: number; dropped: number }
  interactions: TraceInteraction[]
  interactionsOmitted?: number
  topStyleSources: TraceStyleSource[]
  /** Needs level `causes`. */
  topSelectors?: TraceSelector[]
  /** Set when the call gave budgets. Empty means that every budget passed. */
  violations?: BudgetViolation[]
  violationsOmitted?: number
  /** The trace buffer filled, so counts are too low. */
  dataLoss?: boolean
  /** The full trace on disk; DevTools can load it. */
  tracePath: string
}

export interface BrowserSessionSummary {
  sessionId: string
  url: string
  title: string
  openedAt: number
  lastActivity: number
}

export interface BrowserService {
  open(opts: BrowserOpenOptions): Promise<BrowserOpenResult>
  /** When `signal` aborts, a running trace of the session stops and is discarded. */
  act(sessionId: string, action: BrowserAct, opts?: { signal?: AbortSignal }): Promise<BrowserActResult>
  close(sessionId: string): Promise<void>
  list(): BrowserSessionSummary[]
  /** Print an HTML document to PDF in a throwaway headless browser. Scripts
   *  stay off and every request except `data:` URLs is blocked. */
  printPdf(html: string): Promise<Buffer>
  /** Tear everything down (used on shutdown). */
  dispose(): Promise<void>
}

export interface BrowserManagerConfig {
  /** Hard cap on concurrent sessions to keep system memory bounded. Default 4. */
  maxSessions?: number
  /** Close a session that has had no open or act for this long. Default 15 min. */
  idleTimeoutMs?: number
  /** Longest time one open may take before it fails. Default 60 s. */
  openTimeoutMs?: number
  /** User-data directory root for managed browsers; default `<dataDir>/browser/profiles/`. */
  userDataRoot?: string
}
