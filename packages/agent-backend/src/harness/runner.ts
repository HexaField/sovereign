// The runner for `agents_spawn` harnesses other than Claude Code (Devin,
// Codex, OpenCode, Pi): one non-interactive CLI process per run, configured
// per run by its adapter (adapters/*.ts). It emits a Claude Code subagent's
// events (session.info, subagent.spawned, chat.stream/turn/status, then
// subagent.completed or subagent.failed with the parent's [Subagent done: …]
// / [Subagent failed: …] message), and keeps each run's record (run.json)
// and transcript, so the subagent view can show it (backend.ts).
//
// The rules it enforces for every harness:
// 1. The cwd's real path lies under the profile's allowedRoots, and never in a
//    private directory (~/.sovereign, Sovereign's data and config dirs) unless
//    the endpoint is local and the harness calls no service of its own.
// 2. The env is an allowlist, plus the endpoint key (from the secret store,
//    under ENDPOINT_KEY_ENV), plus the profile's extraEnv.
// 3. `sandbox: 'bwrap'` runs the CLI read-only over / with credential and
//    private paths masked; cwd, the run dirs, /tmp and ~/.cache stay
//    writable. Under `sandbox: 'harness'` the CLI's own sandbox covers its
//    commands, so the stdio MCP servers it starts are wrapped in bwrap.
// 4. The brief forbids commits, pushes, remotes and branch changes.
// 5. Own process group; TERM then KILL after 5 s; timeout = profile, else the
//    spawn's, else 4 h; runs persisted so a restart reports them failed;
//    at most 4 running per parent.
// 6. The transcript stays in <dataDir>/agent-backend/harness/<runId>/; the
//    brief and the per-run config dir are deleted.

import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import { formatSubagentResult, type AgentBackendEvents, type ParsedTurn } from '@sovereign/core'
import { createBackendEmitter } from '@sovereign/primitives'
import type { ActiveSessions } from '../active-sessions.js'
import {
  buildSubagentSystemPrompt,
  MAX_SUBAGENTS_PER_PARENT,
  SUBAGENT_TIMEOUT_MS
} from '../claude-code/subagent-runner.js'
import { createAcpTranscript, startAcpSession, type AcpEnd, type AcpSession, type AcpTranscript } from './acp.js'
import { plainText, type HarnessAdapter, type HarnessCommand } from './adapter.js'
import type { McpServerSpec } from './mcp.js'
import {
  buildHarnessRules,
  createHarnessSlots,
  describeProfiles,
  HARNESS_ADAPTERS,
  killGroup,
  KILL_GRACE_MS,
  liveGroups,
  prepareHarnessProcess,
  spawnHarnessProcess,
  type HarnessSlots
} from './spawn.js'

// The spawn machinery (cwd guard, env allowlist, bwrap, rules/brief files,
// adapter registry, slots, process groups) lives in spawn.ts, shared with
// the ACP thread backend. Re-exported here: this file is the harness layer's
// public surface for them.
export {
  buildHarnessBrief,
  buildHarnessRules,
  bwrapArgs,
  describeProfiles,
  filterEnv,
  findBinary,
  HARNESS_ADAPTERS,
  PRIVATE_ROOTS,
  resolveHarnessCwd
} from './spawn.js'

/** stdout kept per run (the answer); stderr kept for the failure message. */
const MAX_STDOUT = 2_000_000
const STDERR_TAIL = 4_000
/** An ACP run gets this long to end its prompt after `session/cancel` (or to exit after its prompt), then SIGTERM. */
const ACP_EXIT_GRACE_MS = 3_000
/** An ACP run's turns are saved (`acp-turns.json`) at most this often while it runs. */
const ACP_SAVE_MS = 1_000
const ACP_TURNS_FILE = 'acp-turns.json'

export interface HarnessSpawnOptions {
  /** A profile name in agentBackend.harnesses (not a claude one). */
  harness: string
  /** The harness the agents_spawn call asked for, when it named one (an overflow can run it on another). */
  requestedHarness?: string
  task: string
  cwd?: string
  label?: string
  /** Overrides the profile's model. */
  model?: string
  /** Overrides the profile's endpoint (an `agentBackend.endpoints` name): a route's provider. */
  endpoint?: string
  /** Used when the profile sets no timeoutMinutes. */
  timeoutMs?: number
}

export interface HarnessRunSummary {
  sessionKey: string
  parentKey: string
  label: string
  /** `queued`: over the profile's `maxConcurrent`; starts (FIFO) when a slot frees. */
  status: 'working' | 'queued'
  harness: string
  requestedHarness?: string
  task: string
  cwd: string
  model?: string
  startedAt: number
}

/** A run's record, kept in `<runId>/run.json` after it ends. */
export interface HarnessRunRecord extends Omit<HarnessRunSummary, 'status'> {
  status: 'working' | 'queued' | 'completed' | 'failed'
  adapter: HarnessAdapter['id']
  endedAt?: number
  /** The report (the adapter's final answer). */
  answer?: string
  error?: string
  ended?: 'stopped' | 'timed-out'
  stderrTail?: string
}

export interface HarnessRunner {
  /** Start a run; returns its key at once. Its subagent.completed / subagent.failed carries the parent's message. */
  spawn(parentKey: string, opts: HarnessSpawnOptions): Promise<string>
  /** Running runs (finished ones drop out). */
  list(parentKey?: string): HarnessRunSummary[]
  has(key: string): boolean
  /** End a run: kills its process group; the parent gets a failure message. */
  stop(key: string): Promise<void>
  /** One line per configured profile (agents_spawn's description). */
  describe(): string[]
  /** Tell parents about runs a restart cut off (left in runs.json). Call once the parent delivery is wired. */
  recoverInterrupted(): void
  /** Kill every run without telling parents: shutdown. The next boot's recoverInterrupted tells them. */
  dispose(): void
  /** Every run with a record, running or ended, newest first. */
  records(parentKey?: string): HarnessRunRecord[]
  record(key: string): HarnessRunRecord | null
  /** The run as turns: the task, the transcript (else stdout), the report, the failure. Null for an unknown key. */
  history(key: string): ParsedTurn[] | null
  on<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void): void
  off<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void): void
}

export interface HarnessRunnerOptions {
  dataDir: string
  home: string
  /** Sovereign config dir: SUBAGENT.md, and private. */
  configDir?: string
  /** Read at every spawn, so a config change applies to the next run. */
  profiles: () => Record<string, HarnessProfile>
  endpoints: () => Record<string, ModelEndpoint>
  /** A secret store value by name. */
  secret: (name: string) => string | undefined
  /** The subagent MCP set for a run in `cwd`. */
  mcpServers: (cwd: string) => Record<string, McpServerSpec>
  /** Tracks each run under its parent, as for a Claude Code subagent. */
  activeSessions?: Pick<ActiveSessions, 'addSubagent' | 'removeSubagent'>
  /** Where to look for the CLIs and bwrap; default the process PATH. */
  pathEnv?: string
  /** The child's environment before filtering; default the process env. */
  env?: NodeJS.ProcessEnv
  /** Default HARNESS_ADAPTERS. */
  adapters?: Record<string, HarnessAdapter>
  /** Shared maxConcurrent counter with the ACP thread backend (wiring passes one). */
  slots?: HarnessSlots
}

interface Run extends HarnessRunSummary {
  adapter: HarnessAdapter
  /** Unset while the run is queued: the CLI starts when a profile slot frees. */
  child?: ChildProcess
  /** Starts the CLI; the spawn calls it at once, or the queue when a slot frees. */
  start: () => void
  runDir: string
  keepDir: string
  exportFile: string
  stdout: string
  stderr: string
  /** Set when the CLI speaks ACP (acp.ts). */
  acp?: {
    transcript: AcpTranscript
    session: AcpSession
    /** The prompt's end, once it came. */
    end?: AcpEnd
    saveTimer?: ReturnType<typeof setTimeout>
  }
  /** Set when the run was cut off rather than ending on its own. */
  ended?: string
  endedKind?: 'stopped' | 'timed-out'
  /** The profile slot the started process holds (released in finish). */
  slotTaken?: boolean
  disposed?: boolean
  terminating?: boolean
  timer?: ReturnType<typeof setTimeout>
  termTimer?: ReturnType<typeof setTimeout>
  killTimer?: ReturnType<typeof setTimeout>
}

export function createHarnessRunner(opts: HarnessRunnerOptions): HarnessRunner {
  const adapters = opts.adapters ?? HARNESS_ADAPTERS
  const baseDir = path.join(opts.dataDir, 'agent-backend', 'harness')
  const runsFile = path.join(baseDir, 'runs.json')
  const runs = new Map<string, Run>()
  const slots = opts.slots ?? createHarnessSlots()
  // A slot an ACP thread frees starts a queued run too. Deferred: a run's own finish sends its events first.
  const stopListening = slots.onRelease(() => queueMicrotask(startQueued))
  const spawnContext = {
    home: opts.home,
    dataDir: opts.dataDir,
    configDir: opts.configDir,
    profiles: opts.profiles,
    endpoints: opts.endpoints,
    secret: opts.secret,
    mcpServers: opts.mcpServers,
    pathEnv: opts.pathEnv,
    env: opts.env,
    adapters
  }

  type Persisted = Pick<HarnessRunSummary, 'sessionKey' | 'parentKey' | 'label' | 'startedAt'>
  function readPersisted(): Persisted[] {
    try {
      return JSON.parse(fs.readFileSync(runsFile, 'utf8'))
    } catch {
      return []
    }
  }
  function persist(): void {
    fs.mkdirSync(baseDir, { recursive: true })
    const list: Persisted[] = [...runs.values()].map(({ sessionKey, parentKey, label, startedAt }) => ({
      sessionKey,
      parentKey,
      label,
      startedAt
    }))
    const tmp = `${runsFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2))
    fs.renameSync(tmp, runsFile)
  }

  const emitter = createBackendEmitter('harness')
  const turn = (role: ParsedTurn['role'], content: string, timestamp: number): ParsedTurn => ({
    role,
    content,
    timestamp,
    workItems: [],
    thinkingBlocks: []
  })

  const recordFile = (key: string) => path.join(baseDir, key, 'run.json')
  function readRecord(key: string): HarnessRunRecord | null {
    // Keys come from routes: only a run id names a run dir.
    if (!/^harness-[0-9a-f-]+$/.test(key)) return null
    try {
      return JSON.parse(fs.readFileSync(recordFile(key), 'utf8'))
    } catch {
      return null
    }
  }
  function writeRecord(record: HarnessRunRecord): void {
    const file = recordFile(record.sessionKey)
    if (!fs.existsSync(path.dirname(file))) return
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2))
    fs.renameSync(tmp, file)
  }
  function liveRecord(run: Run): HarnessRunRecord {
    const { sessionKey, parentKey, label, harness, requestedHarness, task, cwd, model, startedAt } = run
    return {
      sessionKey,
      parentKey,
      label,
      harness,
      ...(requestedHarness ? { requestedHarness } : {}),
      task,
      cwd,
      model,
      startedAt,
      adapter: run.adapter.id,
      status: run.status
    }
  }

  function recordOf(key: string): HarnessRunRecord | null {
    const run = runs.get(key)
    return run ? liveRecord(run) : readRecord(key)
  }

  function failureTurn(record: HarnessRunRecord): ParsedTurn {
    const tail = record.stderrTail && !record.ended ? `\n\nstderr (tail):\n\n\`\`\`\n${record.stderrTail}\n\`\`\`` : ''
    return {
      ...turn('system', `Run finished with an error: ${record.error}${tail}`, record.endedAt ?? Date.now()),
      kind: { variant: 'agent-error', label: 'Subagent failed' }
    }
  }

  function finish(run: Run, code: number | null, signal: NodeJS.Signals | null): void {
    if (!runs.has(run.sessionKey)) return
    runs.delete(run.sessionKey)
    if (run.slotTaken) {
      slots.release(run.harness)
      run.slotTaken = false
    }
    for (const t of [run.timer, run.termTimer, run.killTimer, run.acp?.saveTimer]) if (t) clearTimeout(t)
    if (run.acp) saveAcpTurns(run)
    if (run.child?.pid) liveGroups.delete(run.child.pid)
    // The per-run dir holds the brief and the CLI's config: it goes.
    fs.rmSync(run.runDir, { recursive: true, force: true })
    if (run.disposed) return
    persist()
    fs.writeFileSync(path.join(run.keepDir, 'output.log'), run.stdout)
    if (run.stderr.trim()) fs.writeFileSync(path.join(run.keepDir, 'stderr.log'), run.stderr)
    let answer = ''
    try {
      answer = run.acp ? run.acp.transcript.report() : run.child ? run.adapter.report(run.stdout, run.exportFile) : ''
    } catch (err) {
      run.stderr += `\nreport: ${String(err)}`
    }
    const stderrTail = run.stderr.trim().slice(-STDERR_TAIL)
    const id = run.adapter.id
    const exited = signal ? `${id} ended on ${signal}` : `${id} exited with code ${code}`
    const acpEnd = run.acp?.end
    let error: string | undefined
    let body = answer
    if (run.ended) error = run.ended
    else if (run.acp && acpEnd?.error) error = `${id}: ${acpEnd.error}`
    else if (run.acp && !acpEnd) error = code !== 0 ? exited : `${id} exited before its prompt ended`
    else if (acpEnd && acpEnd.stopReason !== 'end_turn') error = `${id} stopped: ${acpEnd.stopReason}`
    // After its prompt ended an ACP CLI may be signalled to exit: its exit code says nothing.
    else if (!run.acp && code !== 0) error = exited
    else if (!answer) error = 'ended without a result'
    // A failure the CLI explains only on stderr (an HTTP error, a full context window).
    // An ACP prompt error explains itself: its stderr is the CLI's own logging.
    if (error && !run.ended && !acpEnd?.error && stderrTail) {
      body = [answer, `stderr (tail):\n\n\`\`\`\n${stderrTail}\n\`\`\``].filter(Boolean).join('\n\n')
    }
    body = [body, `Transcript: ${run.keepDir}`].filter(Boolean).join('\n\n')
    const endedAt = Date.now()
    const durationMs = endedAt - run.startedAt
    const record: HarnessRunRecord = {
      ...liveRecord(run),
      status: error ? 'failed' : 'completed',
      endedAt,
      ...(answer ? { answer } : {}),
      ...(error ? { error } : {}),
      ...(run.endedKind ? { ended: run.endedKind } : {}),
      ...(error && stderrTail ? { stderrTail } : {})
    }
    writeRecord(record)

    const sessionKey = run.sessionKey
    // An ACP run's closing turn holds what it said since its last tool call, as a Claude subagent's does.
    const closing = (run.acp?.transcript.tail() ?? '') || answer
    if (closing) emitter.emit('chat.turn', { sessionKey, turn: turn('assistant', closing, endedAt) })
    if (error) emitter.emit('chat.turn', { sessionKey, turn: failureTurn(record) })
    emitter.emit('chat.status', { sessionKey, status: 'idle' })
    const parentMessage = formatSubagentResult({ label: run.label, sessionKey, durationMs, result: body, error })
    const about = { parentKey: run.parentKey, childKey: sessionKey, label: run.label, durationMs }
    if (error) {
      emitter.emit('subagent.failed', {
        ...about,
        error,
        parentMessage,
        ...(run.endedKind ? { ended: run.endedKind } : {})
      })
    } else {
      emitter.emit('subagent.completed', { ...about, result: answer, parentMessage })
    }
    opts.activeSessions?.removeSubagent(run.parentKey, sessionKey)
    startQueued()
  }

  /** The profile's `maxConcurrent` counts working runs across every parent — and ACP thread processes. */
  function workingRuns(harness: string): number {
    return slots.running(harness)
  }

  /** A freed slot starts the oldest queued run of its profile (runs' order is spawn order). */
  function startQueued(): void {
    for (const run of runs.values()) {
      if (run.status !== 'queued') continue
      const cap = opts.profiles()[run.harness]?.maxConcurrent
      if (cap === undefined || workingRuns(run.harness) < cap) run.start()
    }
  }

  /** Cut a run off: SIGTERM to its process group (an ACP run gets `session/cancel` first), SIGKILL after a grace period. */
  function cutOff(run: Run, reason: string, kind: 'stopped' | 'timed-out'): void {
    if (run.ended) return
    run.ended = reason
    run.endedKind = kind
    // A queued run has no process to stop: it ends where it sits.
    if (!run.child) return finish(run, null, null)
    if (run.acp && !run.acp.end) {
      run.acp.session.cancel()
      terminate(run, ACP_EXIT_GRACE_MS)
    } else terminate(run, 0)
  }

  /** SIGTERM to the run's process group after `afterMs`, then SIGKILL after a grace period. */
  function terminate(run: Run, afterMs: number): void {
    const pid = run.child?.pid
    if (!pid || run.terminating) return
    run.terminating = true
    const kill = () => {
      killGroup(pid, 'SIGTERM')
      run.killTimer = setTimeout(() => killGroup(pid, 'SIGKILL'), KILL_GRACE_MS)
      run.killTimer.unref?.()
    }
    if (!afterMs) return kill()
    run.termTimer = setTimeout(kill, afterMs)
    run.termTimer.unref?.()
  }

  function saveAcpTurns(run: Run): void {
    if (!run.acp || !fs.existsSync(run.keepDir)) return
    const file = path.join(run.keepDir, ACP_TURNS_FILE)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(run.acp.transcript.turns))
    fs.renameSync(tmp, file)
  }

  /** Drive an ACP CLI: the brief as one prompt, its updates as live events and turns. */
  function startAcp(run: Run, child: ChildProcess, prompt: NonNullable<HarnessCommand['acp']>): void {
    const stdin = child.stdin!
    stdin.on('error', () => {
      /* the CLI is gone: its close event finishes the run */
    })
    const transcript = createAcpTranscript()
    const sessionKey = run.sessionKey
    const session = startAcpSession({
      write: (line) => {
        if (stdin.writable) stdin.write(line + '\n')
      },
      cwd: run.cwd,
      prompt: prompt.prompt,
      mcpServers: prompt.mcpServers,
      authMethod: prompt.authMethod,
      config: prompt.config,
      loginHint: prompt.loginHint,
      onWait(info) {
        // The provider's rate limit is being waited out; the run continues in the same session.
        emitter.emit('chat.stream', {
          sessionKey,
          text: `\nRate limited by the provider; continuing in ${info.seconds} s (attempt ${info.attempt})\n`
        })
      },
      onUpdate(update) {
        for (const live of transcript.apply(update, Date.now())) {
          if ('text' in live) emitter.emit('chat.stream', { sessionKey, text: live.text })
          else emitter.emit('chat.work', { sessionKey, work: live.work })
        }
        const acp = run.acp!
        acp.saveTimer ??= setTimeout(() => {
          acp.saveTimer = undefined
          saveAcpTurns(run)
        }, ACP_SAVE_MS)
        acp.saveTimer.unref?.()
      },
      onEnd(end) {
        run.acp!.end = end
        // One prompt per run: the CLI exits when its stdin closes.
        stdin.end()
        terminate(run, ACP_EXIT_GRACE_MS)
      }
    })
    run.acp = { transcript, session }
  }

  return {
    async spawn(parentKey, o) {
      const running = [...runs.values()].filter((r) => r.parentKey === parentKey).length
      if (running >= MAX_SUBAGENTS_PER_PARENT) {
        throw new Error(
          `agents_spawn: ${running} harness runs already run for this thread (max ${MAX_SUBAGENTS_PER_PARENT}); wait for one to finish`
        )
      }

      const key = `harness-${randomUUID()}`
      const label = o.label ?? o.task.slice(0, 60)
      const keepDir = path.join(baseDir, key)
      fs.mkdirSync(keepDir, { recursive: true })
      let proc: ReturnType<typeof prepareHarnessProcess>
      try {
        proc = prepareHarnessProcess(spawnContext, {
          harness: o.harness,
          cwd: o.cwd ?? '',
          model: o.model,
          ...(o.endpoint ? { endpoint: o.endpoint } : {}),
          task: o.task,
          keepDir,
          // A CLI with a rules file loads the repo AGENTS.md itself and keeps both as always-on rules.
          rules: ({ adapter, cwd, mcp }) =>
            buildHarnessRules({
              adapter: adapter.id,
              systemPrompt: buildSubagentSystemPrompt({
                configDir: opts.configDir,
                cwd,
                home: opts.home,
                repoContext: !adapter.rulesFile
              }),
              mcp
            })
        })
      } catch (err) {
        fs.rmSync(keepDir, { recursive: true, force: true })
        throw err
      }

      const cap = proc.profile.maxConcurrent
      const overCap = cap !== undefined && workingRuns(o.harness) >= cap
      const run: Run = {
        sessionKey: key,
        parentKey,
        label,
        status: overCap ? 'queued' : 'working',
        harness: o.harness,
        ...(o.requestedHarness ? { requestedHarness: o.requestedHarness } : {}),
        task: o.task,
        cwd: proc.cwd,
        model: proc.model,
        startedAt: Date.now(),
        adapter: proc.adapter,
        runDir: proc.runDir,
        keepDir,
        exportFile: proc.exportFile,
        stdout: '',
        stderr: proc.cmd.notice ? `${proc.cmd.notice}\n` : '',
        start() {
          // Its own process group, so a stop kills the CLI and every command it started.
          const stdin = proc.cmd.acp ? 'pipe' : proc.cmd.stdinFile ? fs.openSync(proc.cmd.stdinFile, 'r') : 'ignore'
          let child: ChildProcess
          try {
            child = spawnHarnessProcess(proc, stdin)
          } catch (err) {
            // A queued run's start cannot throw back to its spawn: it fails like a run that could not run.
            run.ended = String(err)
            finish(run, null, null)
            return
          } finally {
            // The child holds its own copy.
            if (typeof stdin === 'number') fs.closeSync(stdin)
          }
          run.child = child
          run.status = 'working'
          run.slotTaken = true
          slots.acquire(run.harness)
          persist()
          writeRecord(liveRecord(run))
          emitter.emit('chat.status', { sessionKey: key, status: 'working' })
          if (proc.cmd.acp) startAcp(run, child, proc.cmd.acp)
          let partial = ''
          child.stdout!.setEncoding('utf8').on('data', (d: string) => {
            if (run.acp) {
              const lines = (partial + d).split('\n')
              partial = lines.pop()!
              for (const line of lines) run.acp.session.line(line)
            }
            if (run.stdout.length >= MAX_STDOUT) return
            run.stdout += d
            const text = proc.adapter.textStdout && !run.acp ? plainText(d) : ''
            if (text) emitter.emit('chat.stream', { sessionKey: key, text })
          })
          child.stderr!.setEncoding('utf8').on('data', (d: string) => {
            run.stderr = (run.stderr + d).slice(-STDERR_TAIL * 2)
          })
          child.on('error', (err) => {
            run.stderr += `\n${String(err)}`
            finish(run, null, null)
          })
          child.on('close', (code, signal) => finish(run, code, signal))
          // The timeout clock starts with the CLI, not with the queue.
          const timeoutMs = proc.profile.timeoutMinutes
            ? proc.profile.timeoutMinutes * 60_000
            : (o.timeoutMs ?? SUBAGENT_TIMEOUT_MS)
          run.timer = setTimeout(
            () => cutOff(run, `timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, 'timed-out'),
            timeoutMs
          )
        }
      }
      runs.set(key, run)
      persist()
      writeRecord(liveRecord(run))
      // A Claude Code subagent's start: the chat module maps the key on subagent.spawned.
      emitter.emit('session.info', { sessionKey: key, label, history: [] })
      emitter.emit('subagent.spawned', { parentKey, childKey: key, task: o.task, label })
      opts.activeSessions?.addSubagent(parentKey, { agentId: key, label, startedAt: run.startedAt })
      if (overCap) {
        emitter.emit('chat.stream', {
          sessionKey: key,
          text: `Queued: ${workingRuns(o.harness)} ${o.harness} runs already working (cap ${cap})\n`
        })
      } else {
        run.start()
      }
      return key
    },

    list(parentKey) {
      return [...runs.values()]
        .filter((r) => !parentKey || r.parentKey === parentKey)
        .map(({ sessionKey, parentKey: p, label, status, harness, task, cwd, model, startedAt }) => ({
          sessionKey,
          parentKey: p,
          label,
          status,
          harness,
          task,
          cwd,
          model,
          startedAt
        }))
    },

    has(key) {
      return runs.has(key)
    },

    async stop(key) {
      const run = runs.get(key)
      if (!run) throw new Error(`agents_stop: ${key} is not a running harness run`)
      cutOff(run, 'stopped by the parent', 'stopped')
    },

    describe() {
      return describeProfiles(opts.profiles(), opts.endpoints(), adapters)
    },

    recoverInterrupted() {
      const left = readPersisted().filter((p) => !runs.has(p.sessionKey))
      if (!left.length) return
      persist()
      const error = 'cut off by a Sovereign restart'
      for (const p of left) {
        const endedAt = Date.now()
        const durationMs = endedAt - p.startedAt
        const record = readRecord(p.sessionKey)
        if (record) writeRecord({ ...record, status: 'failed', endedAt, error })
        emitter.emit('subagent.failed', {
          parentKey: p.parentKey,
          childKey: p.sessionKey,
          label: p.label,
          durationMs,
          error,
          parentMessage: formatSubagentResult({ label: p.label, sessionKey: p.sessionKey, durationMs, error })
        })
        opts.activeSessions?.removeSubagent(p.parentKey, p.sessionKey)
      }
    },

    dispose() {
      stopListening()
      for (const run of runs.values()) {
        run.disposed = true
        if (run.timer) clearTimeout(run.timer)
        if (run.acp) saveAcpTurns(run)
        if (run.child?.pid) killGroup(run.child.pid, 'SIGKILL')
      }
    },

    records(parentKey) {
      let keys: string[] = []
      try {
        keys = fs.readdirSync(baseDir).filter((f) => f.startsWith('harness-'))
      } catch {
        /* no runs yet */
      }
      const out: HarnessRunRecord[] = []
      for (const key of new Set([...runs.keys(), ...keys])) {
        const record = recordOf(key)
        if (record && (!parentKey || record.parentKey === parentKey)) out.push(record)
      }
      return out.sort((a, b) => b.startedAt - a.startedAt)
    },

    record: recordOf,

    history(key) {
      const run = runs.get(key)
      const record = recordOf(key)
      if (!record) return null
      const keepDir = path.join(baseDir, key)
      let stdout = run?.stdout ?? ''
      if (!run) {
        try {
          stdout = fs.readFileSync(path.join(keepDir, 'output.log'), 'utf8')
        } catch {
          /* cut off by a restart: no output kept */
        }
      }
      const adapter = run?.adapter ?? adapters[record.adapter]
      const endedAt = record.endedAt ?? Date.now()
      let transcript: ParsedTurn[] = []
      try {
        if (run?.acp) transcript = structuredClone(run.acp.transcript.turns)
        else transcript = adapter?.transcript?.(stdout, path.join(keepDir, 'export'), endedAt) ?? []
        // An ACP run (no export): the turns it saved as it went.
        if (!transcript.length && fs.existsSync(path.join(keepDir, ACP_TURNS_FILE)))
          transcript = JSON.parse(fs.readFileSync(path.join(keepDir, ACP_TURNS_FILE), 'utf8'))
      } catch {
        /* an unreadable transcript: stdout stands in */
      }
      const acp = !!run?.acp || fs.existsSync(path.join(keepDir, ACP_TURNS_FILE))
      const turns = [turn('user', record.task, record.startedAt), ...transcript]
      if (record.status === 'working' || record.status === 'queued') {
        const last = transcript[transcript.length - 1]
        if (last) last.streaming = true
        else
          turns.push({
            ...turn('assistant', adapter?.textStdout && !acp ? plainText(stdout).trim() : '', endedAt),
            streaming: true
          })
        return turns
      }
      // The report closes the view, unless the transcript already ends on it.
      const last = transcript[transcript.length - 1]
      const endsOnText = !!last?.content.trim() && !last.workItems.length
      if (record.answer && !endsOnText) turns.push(turn('assistant', record.answer, endedAt))
      if (record.error) turns.push(failureTurn(record))
      return turns
    },

    on: emitter.on,
    off: emitter.off
  }
}
