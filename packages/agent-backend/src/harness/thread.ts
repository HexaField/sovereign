// A thread backend that runs every turn on a harness CLI that speaks ACP
// (`devin acp`, `opencode acp`) or has an ACP face (`pi --mode rpc`, pi-rpc.ts):
// one long-lived process per thread, one session per process, `session/prompt`
// per message. The process starts lazily on the
// first message (or after a restart / idle exit) and goes through the same
// spawn path as a subagent run (spawn.ts): profile guard, cwd guard, env
// allowlist, sandbox, MCP set, rules file.
//
// Lifecycle (see acp.ts):
//   initialize once → session/load with the stored ACP session id when the
//   agent advertises loadSession, else session/new — a failed or missing load
//   falls back to session/new with a compact transcript of recent history
//   prepended to the first prompt. session/cancel aborts. A prompt's
//   retryable rate-limit error waits out the stated reset and continues the
//   session, as a one-shot run's does. An idle process exits after 30 min;
//   the next message starts a new one. resetSession queues a marker: once
//   the prompts before it are done the process ends, and the next one opens
//   a new session (no load, no preamble; the history log stays).
//
// threadShape gives a thread a fixed shape in place of a chat thread's: its
// rules, its whole MCP set, a tool deny list the CLI enforces, and a process
// that ends after each turn (the Forge rethink thread, wiring.ts).
//
// State:
//   <dataDir>/agent-backend/acp-state/<sessionKey>.json — harness, cwd, model,
//     label, acpSessionId (atomic tmp+rename)
//   <dataDir>/agent-backend/history/<sessionKey>.jsonl — the permanent turn
//     log (user + finished assistant turns); what getHistory serves
//   sessions registry — backendKind 'acp', backendSessionId the ACP session id
//
// A thread process counts toward the profile's maxConcurrent through the
// slots counter it shares with the runner. Over the cap a message waits —
// `Queued: …` on chat.stream — it does not fail.
//
// Events are the same ones a Claude Code thread emits (chat.stream /
// chat.work / chat.turn / chat.status / chat.error / session.info), so the
// chat layer and UI need nothing new.

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { HarnessProfile } from '@sovereign/config'
import { toolProfileKindError } from '@sovereign/core'
import type {
  AgentBackend,
  ContextBudget,
  CreateSessionOptions,
  ParsedTurn,
  SessionMeta,
  SessionSummary,
  SubagentSummary
} from '@sovereign/core'
import { createBackendEmitter, parseTurns } from '@sovereign/primitives'
import type { ActiveSessions } from '../active-sessions.js'
import { appendToHistoryLog, mergeIntoHistoryLog, readHistoryLog } from '../history-log.js'
import {
  acpErrorText,
  acpInitialize,
  acpLoadSession,
  acpNewSession,
  acpPrompt,
  acpSetConfig,
  createAcpConnection,
  createAcpTranscript,
  type AcpConnection,
  type AcpPrompt
} from './acp.js'
import type { HarnessAdapter } from './adapter.js'
import type { McpServerSpec } from '../mcp/servers.js'
import {
  createHarnessSlots,
  HARNESS_ADAPTERS,
  killGroup,
  prepareHarnessProcess,
  resolveHarnessCwd,
  spawnHarnessProcess,
  type HarnessSlots,
  type HarnessSpawnContext
} from './spawn.js'

/** A thread's ACP process exits after this much time without a prompt. */
const IDLE_MS = 30 * 60 * 1000
/** The session/new fallback preamble keeps about this many chars of recent turns. */
const PREAMBLE_CHARS = 20_000

/** What the session's state file keeps. */
interface AcpSessionRecord {
  /** The harness profile (agentBackend.harnesses) the thread runs on. */
  harness: string
  cwd?: string
  model?: string
  label?: string
  /** The ACP session id (also the registry's backendSessionId). */
  acpSessionId?: string
  /** resetSession ran: the next process opens a new ACP session, loads none and carries no preamble. */
  fresh?: boolean
  lastActivity?: number
}

/** A queue entry: a prompt, or resetSession's marker (it takes effect in order, after the prompts before it). */
type Queued = { text: string } | { fresh: true }

/**
 * A thread run to a fixed shape in place of a chat thread's (the Forge rethink thread): its rules, its whole
 * MCP set, the tools the CLI must refuse, and whether its process ends after each turn.
 */
export interface AcpThreadShape {
  rules: string
  mcpServers: Record<string, McpServerSpec>
  deny?: string[]
  /** End the process (and free its harness slot) once the queue is empty, not after the idle window. */
  releaseWhenIdle?: boolean
}

interface LiveProcess {
  child: import('node:child_process').ChildProcess
  conn: AcpConnection
  sessionId: string
  runDir: string
  /** The folder the process runs in. */
  cwd: string
  prompt?: AcpPrompt
  /** Prepended to the first prompt when the stored session could not be loaded. */
  preamble?: string
}

interface Session {
  key: string
  record: AcpSessionRecord
  queue: Queued[]
  busy: boolean
  pumping?: boolean
  starting?: Promise<void>
  live?: LiveProcess
  idleTimer?: ReturnType<typeof setTimeout>
  /** createSession replaced this session: it starts nothing and saves nothing any more. */
  retired?: boolean
}

export interface AcpThreadBackendOptions extends Omit<HarnessSpawnContext, 'env' | 'pathEnv'> {
  env?: NodeJS.ProcessEnv
  pathEnv?: string
  /** The cwd a session falls back to when its record holds none. */
  defaultCwd?: () => string | undefined
  /** The harness profile a session's thread names (PATCH stores it). */
  threadHarness?: (sessionKey: string) => string | undefined
  /** The endpoint of the thread's route, when it names one: it stands in for the profile's. */
  threadEndpoint?: (sessionKey: string) => string | undefined
  /** The thread's working folder (ThreadInfo.cwd): it wins over the session's. A change moves the
   *  session: a new process there, with a new ACP session and the recent turns. */
  threadCwd?: (sessionKey: string) => string | undefined
  /** Sessions registry: the ACP session id lands in backendSessionId. */
  registry?: {
    upsertSession(record: {
      sessionKey: string
      threadKey: string
      backendKind: string
      backendSessionId?: string
      label?: string
      cwd?: string
      model?: string
    }): void
    lookupSession(sessionKey: string): {
      backendSessionId?: string
      cwd?: string
      model?: string
      label?: string
    } | null
  }
  /** The profile concurrency counter shared with the harness runner. */
  slots?: HarnessSlots
  /** Tracks a working session for the resume orchestrator and agents/active. */
  activeSessions?: Pick<ActiveSessions, 'upsert' | 'remove'>
  /** Guards that a key names a thread (the backends refuse other keys). */
  isThread?: (key: string) => boolean
  /** Idle process lifetime; default 30 min. */
  idleMs?: number
  /** Schedule a rate-limit continuation (tests); default a real timer. */
  scheduleWait?: (seconds: number, resume: () => void) => () => void
  /** The thread's tool profile. A thread with one (a call) never runs here: no ACP CLI can be
   *  limited to the call tools (`toolProfileKindError`). */
  toolProfileOf?: (sessionKey: string) => string | undefined
  /** A thread with a fixed shape (rules, MCP set, deny list), read at each process start; undefined: a chat thread. */
  threadShape?: (sessionKey: string) => AcpThreadShape | undefined
}

const turn = (role: ParsedTurn['role'], content: string, timestamp: number): ParsedTurn => ({
  role,
  content,
  timestamp,
  workItems: [],
  thinkingBlocks: []
})

/** The rules file a thread process gets: a thread, not a subagent. */
function buildThreadRules(opts: { adapter: string; mcp: string[] }): string {
  return [
    `# Running a Sovereign chat thread through ${opts.adapter}`,
    '',
    'The rules below come from Sovereign. Where they name a tool you do not have, use your own tools.',
    '- You are a chat thread, not a subagent: the user reads each message as it lands. Answer in the ' +
      'message itself; there is no report to file.',
    opts.mcp.length
      ? `- MCP servers: ${opts.mcp.join(', ')} (tools named mcp__<server>__<tool> or <server>_<tool>, ` +
        'depending on your harness). Where codegraph is listed, call its codegraph_explore first to ' +
        'understand code (one call returns the source of the relevant symbols and their call paths), ' +
        'before cat, grep or read.'
      : '- No MCP servers are available to you: use your own tools.'
  ].join('\n')
}

/** One transcript turn as history-log messages (the shape parseTurns reads back). */
function turnToLogMessages(turn: ParsedTurn): object[] {
  const messages: object[] = []
  const callNames = new Map(turn.workItems.filter((w) => w.type === 'tool_call').map((w) => [w.toolCallId, w.name]))
  const blocks: object[] = []
  for (const th of turn.thinkingBlocks) blocks.push({ type: 'thinking', thinking: th })
  if (turn.content) blocks.push({ type: 'text', text: turn.content })
  if (blocks.length) messages.push({ role: 'assistant', content: blocks, timestamp: turn.timestamp })
  for (const w of turn.workItems) {
    if (w.type === 'tool_call')
      messages.push({
        role: 'assistant',
        content: [{ type: 'toolCall', id: w.toolCallId, name: w.name, arguments: w.input }],
        timestamp: w.timestamp
      })
    else if (w.type === 'tool_result')
      messages.push({
        role: 'toolResult',
        toolCallId: w.toolCallId,
        toolName: callNames.get(w.toolCallId) ?? w.name,
        content: w.output,
        timestamp: w.timestamp
      })
    else if (w.type === 'thinking')
      messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: w.output }], timestamp: w.timestamp })
  }
  return messages
}

export function createAcpThreadBackend(opts: AcpThreadBackendOptions): AgentBackend {
  const adapters = opts.adapters ?? HARNESS_ADAPTERS
  const slots = opts.slots ?? createHarnessSlots()
  const idleMs = opts.idleMs ?? IDLE_MS
  const stateDir = path.join(opts.dataDir, 'agent-backend', 'acp-state')
  const sessions = new Map<string, Session>()
  const emitter = createBackendEmitter('acp')
  const spawnContext: HarnessSpawnContext = {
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

  const stateFile = (key: string) => path.join(stateDir, `${encodeURIComponent(key)}.json`)

  function readState(key: string): AcpSessionRecord | undefined {
    try {
      return JSON.parse(fs.readFileSync(stateFile(key), 'utf8'))
    } catch {
      return undefined
    }
  }

  function persist(sess: Session): void {
    if (sess.retired) return
    fs.mkdirSync(stateDir, { recursive: true })
    const tmp = `${stateFile(sess.key)}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(sess.record, null, 2))
    fs.renameSync(tmp, stateFile(sess.key))
  }

  function registryUpsert(sess: Session): void {
    if (sess.retired) return
    opts.registry?.upsertSession({
      sessionKey: sess.key,
      threadKey: sess.key,
      backendKind: 'acp',
      backendSessionId: sess.record.acpSessionId,
      label: sess.record.label,
      cwd: sess.record.cwd,
      model: sess.record.model
    })
  }

  function getSession(key: string): Session {
    let sess = sessions.get(key)
    if (sess) return sess
    let record = readState(key)
    if (!record) {
      const rec = opts.registry?.lookupSession(key)
      const harness = opts.threadHarness?.(key)
      if (!rec && !harness) throw new Error(`acp: no session for ${key}`)
      record = {
        harness: harness ?? '',
        cwd: rec?.cwd,
        model: rec?.model,
        label: rec?.label,
        acpSessionId: rec?.backendSessionId
      }
    }
    sess = { key, record, queue: [], busy: false }
    sessions.set(key, sess)
    return sess
  }

  function profileOf(sess: Session): { profile: HarnessProfile; adapter: HarnessAdapter } {
    if (opts.toolProfileOf?.(sess.key)) throw new Error(`acp thread ${sess.key}: ${toolProfileKindError('acp')}`)
    const named = opts.profiles()[sess.record.harness]
    const endpoint = opts.threadEndpoint?.(sess.key)
    const profile = named && endpoint ? { ...named, endpoint } : named
    if (!profile)
      throw new Error(`acp thread ${sess.key}: unknown harness ${sess.record.harness} (no profile with that name)`)
    const adapter = adapters[profile.adapter]
    if (!adapter?.threadCapable)
      throw new Error(
        `acp thread ${sess.key}: harness ${sess.record.harness} (adapter ${profile.adapter}) cannot run a thread`
      )
    return { profile, adapter }
  }

  /** The session's real cwd, guarded — the same check a run gets. */
  function sessionCwd(sess: Session, profile: HarnessProfile, adapter: HarnessAdapter): string {
    const endpoint = profile.endpoint ? opts.endpoints()[profile.endpoint] : undefined
    const cwd =
      opts.threadCwd?.(sess.key) ??
      sess.record.cwd ??
      opts.registry?.lookupSession(sess.key)?.cwd ??
      opts.defaultCwd?.()
    if (!cwd) throw new Error(`acp thread ${sess.key}: no working directory`)
    return resolveHarnessCwd(cwd, {
      home: opts.home,
      name: sess.record.harness,
      allowedRoots: profile.allowedRoots ?? [],
      deniedRoots: [opts.dataDir, ...(opts.configDir ? [opts.configDir] : [])],
      privateOk: !!endpoint?.local && !adapter.remote
    })
  }

  /** Recent history as a preamble when a new ACP session replaces one that could not be loaded. */
  function transcriptPreamble(key: string): string | undefined {
    const turns = parseTurns(readHistoryLog(opts.dataDir, key))
    const parts: string[] = []
    let chars = 0
    for (let i = turns.length - 1; i >= 0; i--) {
      const content = turns[i].content.trim()
      if (!content) continue
      const line = `${turns[i].role === 'user' ? 'User' : 'Assistant'}: ${content}`
      if (parts.length && chars + line.length > PREAMBLE_CHARS) break
      parts.unshift(line)
      chars += line.length
    }
    if (!parts.length) return undefined
    return ['The earlier conversation in this thread (for context):', '', ...parts].join('\n')
  }

  function dropProcess(sess: Session, live: LiveProcess): void {
    if (sess.live !== live) return
    sess.live = undefined
    slots.release(sess.record.harness)
    live.conn.failAll(new Error('the harness process exited'))
    if (live.child.pid) killGroup(live.child.pid, 'SIGKILL')
    fs.rmSync(live.runDir, { recursive: true, force: true })
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer)
      sess.idleTimer = undefined
    }
  }

  function armIdle(sess: Session): void {
    if (sess.idleTimer) clearTimeout(sess.idleTimer)
    if (!sess.live) return
    const live = sess.live
    sess.idleTimer = setTimeout(() => dropProcess(sess, live), idleMs)
    sess.idleTimer.unref?.()
  }

  async function startProcess(sess: Session): Promise<void> {
    const { profile, adapter } = profileOf(sess)
    const cap = profile.maxConcurrent
    if (cap !== undefined && slots.running(sess.record.harness) >= cap) {
      emitter.emit('chat.stream', {
        sessionKey: sess.key,
        text: `Queued: ${slots.running(sess.record.harness)} ${sess.record.harness} processes already working (cap ${cap})\n`
      })
    }
    await slots.acquireWhenFree(sess.record.harness, cap)
    if (sess.retired) {
      slots.release(sess.record.harness)
      throw new Error(`acp thread ${sess.key}: the session was replaced`)
    }
    let cwd: string
    let proc: ReturnType<typeof prepareHarnessProcess>
    let child: ReturnType<typeof spawnHarnessProcess>
    try {
      cwd = sessionCwd(sess, profile, adapter)
      const shape = opts.threadShape?.(sess.key)
      proc = prepareHarnessProcess(spawnContext, {
        harness: sess.record.harness,
        cwd,
        model: sess.record.model,
        endpoint: profile.endpoint,
        thread: true,
        sessionKey: sess.key,
        keepDir: stateDir,
        tmpPrefix: 'sovereign-acp-',
        rules: ({ adapter, mcp }) => shape?.rules ?? buildThreadRules({ adapter: adapter.id, mcp }),
        ...(shape ? { mcpServers: shape.mcpServers, deny: shape.deny } : {})
      })
      if (!proc.cmd.acp) {
        fs.rmSync(proc.runDir, { recursive: true, force: true })
        throw new Error(
          `acp thread ${sess.key}: harness ${sess.record.harness} cannot run a thread (the CLI gave no acp command)`
        )
      }
      child = spawnHarnessProcess(proc, 'pipe')
    } catch (err) {
      // No process holds the slot taken above.
      slots.release(sess.record.harness)
      throw err
    }
    child.stdin?.on('error', () => {})
    const conn = (proc.cmd.acp.connect ?? createAcpConnection)({
      write: (line) => {
        if (child.stdin?.writable) child.stdin.write(line + '\n')
      }
    })
    const live: LiveProcess = { child, conn, sessionId: '', runDir: proc.runDir, cwd: proc.cwd }
    sess.live = live
    let partial = ''
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      const lines = (partial + d).split('\n')
      partial = lines.pop()!
      for (const line of lines) conn.line(line)
    })
    child.stderr!.setEncoding('utf8').on('data', () => {})
    child.on('error', () => dropProcess(sess, live))
    child.on('close', () => dropProcess(sess, live))

    const acp = proc.cmd.acp
    try {
      const capabilities = await acpInitialize(conn)
      if (acp.authMethod) await conn.request('authenticate', { methodId: acp.authMethod })
      const stored = sess.record.fresh
        ? undefined
        : (sess.record.acpSessionId ?? opts.registry?.lookupSession(sess.key)?.backendSessionId)
      let loaded = false
      // A stored session belongs to its folder: in a new one it starts afresh, with the recent turns.
      const moved = !!sess.record.cwd && sess.record.cwd !== proc.cwd
      if (stored && !moved && capabilities.loadSession) {
        try {
          await acpLoadSession(conn, stored, proc.cwd, acp.mcpServers)
          loaded = true
        } catch {
          loaded = false
        }
      }
      if (!loaded) {
        live.sessionId = await acpNewSession(conn, proc.cwd, acp.mcpServers)
        const preamble = [acp.preamble, stored ? transcriptPreamble(sess.key) : undefined].filter(Boolean)
        if (preamble.length) live.preamble = preamble.join('\n\n')
      } else {
        live.sessionId = stored!
      }
      await acpSetConfig(conn, live.sessionId, acp.config)
    } catch (err) {
      dropProcess(sess, live)
      throw err instanceof Error ? err : new Error(acpErrorText(err, acp.loginHint))
    }
    sess.record.acpSessionId = live.sessionId
    sess.record.fresh = undefined
    sess.record.cwd = cwd
    persist(sess)
    registryUpsert(sess)
  }

  async function ensureProcess(sess: Session): Promise<void> {
    if (sess.live) {
      const { profile, adapter } = profileOf(sess)
      if (sessionCwd(sess, profile, adapter) === sess.live.cwd) return
      dropProcess(sess, sess.live)
    }
    sess.starting ??= startProcess(sess).finally(() => {
      sess.starting = undefined
    })
    await sess.starting
  }

  async function runPrompt(sess: Session, text: string): Promise<void> {
    const live = sess.live!
    const transcript = createAcpTranscript()
    live.conn.onUpdate = (u: any) => {
      for (const l of transcript.apply(u, Date.now())) {
        if ('text' in l) emitter.emit('chat.stream', { sessionKey: sess.key, text: l.text })
        else emitter.emit('chat.work', { sessionKey: sess.key, work: l.work })
      }
    }
    let promptText = text
    if (live.preamble) {
      promptText = `${live.preamble}\n\n${text}`
      live.preamble = undefined
    }
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer)
      sess.idleTimer = undefined
    }
    sess.busy = true
    appendToHistoryLog(opts.dataDir, sess.key, { role: 'user', content: text, timestamp: Date.now() })
    opts.activeSessions?.upsert({
      threadKey: sess.key,
      sessionKey: sess.key,
      backendKind: 'acp',
      backendSessionId: live.sessionId,
      agentStatus: 'working',
      lastTransitionAt: Date.now()
    })
    emitter.emit('chat.status', { sessionKey: sess.key, status: 'working' })
    const prompt = acpPrompt(live.conn, live.sessionId, promptText, {
      onWait: (info) =>
        emitter.emit('chat.stream', {
          sessionKey: sess.key,
          text: `\nRate limited by the provider; continuing in ${info.seconds} s (attempt ${info.attempt})\n`
        }),
      scheduleWait: opts.scheduleWait
    })
    live.prompt = prompt
    const end = await prompt.done
    live.prompt = undefined
    sess.busy = false
    for (const t of transcript.turns)
      for (const m of turnToLogMessages(t)) appendToHistoryLog(opts.dataDir, sess.key, m)
    const closing = transcript.tail() || transcript.report()
    if (closing)
      emitter.emit('chat.turn', {
        sessionKey: sess.key,
        turn: turn('assistant', closing, Date.now())
      })
    opts.activeSessions?.remove(sess.key)
    emitter.emit('chat.status', { sessionKey: sess.key, status: 'idle' })
    if (end.error) {
      emitter.emit('chat.error', { sessionKey: sess.key, error: end.error })
      emitter.emit('chat.turn', {
        sessionKey: sess.key,
        turn: {
          ...turn('system', `Run finished with an error: ${end.error}`, Date.now()),
          kind: { variant: 'agent-error', label: 'Turn failed' }
        }
      })
    }
    sess.record.lastActivity = Date.now()
    persist(sess)
    armIdle(sess)
  }

  async function pump(sess: Session): Promise<void> {
    if (sess.pumping) return
    sess.pumping = true
    try {
      while (sess.queue.length && !sess.retired) {
        const next = sess.queue[0]
        if ('fresh' in next) {
          // The prompts before it are done: end their session; the next process opens a new one.
          sess.queue.shift()
          if (sess.live) dropProcess(sess, sess.live)
          sess.record.fresh = true
          persist(sess)
          continue
        }
        const text = next.text
        try {
          await ensureProcess(sess)
        } catch (err) {
          // createSession moved the queue to the session that replaced this one.
          if (sess.retired) break
          sess.queue.shift()
          const error = err instanceof Error ? err.message : String(err)
          emitter.emit('chat.error', { sessionKey: sess.key, error })
          emitter.emit('chat.turn', {
            sessionKey: sess.key,
            turn: {
              ...turn('system', `Run finished with an error: ${error}`, Date.now()),
              kind: { variant: 'agent-error', label: 'Turn failed' }
            }
          })
          emitter.emit('chat.status', { sessionKey: sess.key, status: 'idle' })
          continue
        }
        if (sess.retired) break
        await runPrompt(sess, text)
        sess.queue.shift()
        if (!sess.queue.length && sess.live && opts.threadShape?.(sess.key)?.releaseWhenIdle)
          dropProcess(sess, sess.live)
      }
    } finally {
      sess.pumping = false
    }
  }

  const backend: AgentBackend = {
    kind: 'acp',

    async connect() {},

    async disconnect() {
      for (const sess of sessions.values()) if (sess.live) dropProcess(sess, sess.live)
    },

    status: () => 'connected',

    async sendMessage(sessionKey, text) {
      if (opts.isThread && !opts.isThread(sessionKey)) throw new Error(`acp: not a thread key ${sessionKey}`)
      const sess = getSession(sessionKey)
      // The cwd guard answers at send time, like a run's spawn would.
      const { profile, adapter } = profileOf(sess)
      sessionCwd(sess, profile, adapter)
      sess.queue.push({ text })
      void pump(sess)
    },

    async resetSession(sessionKey) {
      if (opts.isThread && !opts.isThread(sessionKey)) throw new Error(`acp: not a thread key ${sessionKey}`)
      const sess = getSession(sessionKey)
      sess.queue.push({ fresh: true })
      void pump(sess)
    },

    async abort(sessionKey) {
      const sess = sessions.get(sessionKey)
      if (!sess) return
      sess.queue.length = 0
      sess.live?.prompt?.cancel()
    },

    async createSession(label, options?: CreateSessionOptions) {
      const sessionKey = options?.threadKey?.trim() || randomUUID()
      if (opts.isThread && !opts.isThread(sessionKey)) throw new Error(`acp: not a thread key ${sessionKey}`)
      const harness = options?.harness ?? opts.threadHarness?.(sessionKey)
      if (!harness)
        throw new Error(`acp thread ${sessionKey} names no harness profile (thread.harness or createSession harness)`)
      const sess: Session = {
        key: sessionKey,
        record: {
          harness,
          cwd: options?.cwd,
          model: options?.model?.model,
          label
        },
        queue: [],
        busy: false
      }
      // Refuse up front what the guard would refuse on the first message.
      const { profile, adapter } = profileOf(sess)
      sessionCwd(sess, profile, adapter)
      const old = sessions.get(sessionKey)
      if (old) {
        // Its process ends (and frees its slot); messages it had not started move over.
        sess.queue = old.queue.slice(old.busy ? 1 : 0)
        old.retired = true
        if (old.live) dropProcess(old, old.live)
      }
      sessions.set(sessionKey, sess)
      persist(sess)
      registryUpsert(sess)
      if (options?.seedHistory?.length) {
        mergeIntoHistoryLog(
          opts.dataDir,
          sessionKey,
          options.seedHistory.map((t) => ({ role: t.role, content: t.content, timestamp: t.timestamp }))
        )
      }
      emitter.emit('session.info', {
        sessionKey,
        label,
        history: parseTurns(readHistoryLog(opts.dataDir, sessionKey))
      })
      if (sess.queue.length) void pump(sess)
      return sessionKey
    },

    async getHistory(sessionKey, options?: { before?: number; limit?: number }) {
      const allTurns = parseTurns(readHistoryLog(opts.dataDir, sessionKey))
      const filtered = options?.before ? allTurns.filter((t) => t.timestamp < options.before!) : allTurns
      const limit = options?.limit ?? 50
      const hasMore = filtered.length > limit
      const page = hasMore ? filtered.slice(-limit) : filtered
      return { turns: page, hasMore, oldestTimestamp: page[0]?.timestamp }
    },

    async getFullHistory(sessionKey) {
      return parseTurns(readHistoryLog(opts.dataDir, sessionKey))
    },

    on: emitter.on,
    off: emitter.off,

    async listSessions(): Promise<SessionSummary[]> {
      const out: SessionSummary[] = []
      let files: string[] = []
      try {
        files = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'))
      } catch {
        /* no state yet */
      }
      for (const f of files) {
        const key = decodeURIComponent(f.slice(0, -'.json'.length))
        const record = sessions.get(key)?.record ?? readState(key)
        if (!record) continue
        out.push({
          key,
          backendSessionId: record.acpSessionId,
          kind: 'thread',
          label: record.label,
          lastActivity: record.lastActivity,
          agentStatus: sessions.get(key)?.busy ? 'working' : 'idle',
          cwd: record.cwd
        })
      }
      return out
    },

    async listSubagents(): Promise<SubagentSummary[]> {
      return []
    },

    async getSessionMeta(sessionKey): Promise<SessionMeta | null> {
      const record = sessions.get(sessionKey)?.record ?? readState(sessionKey)
      if (!record) return null
      return {
        sessionKey,
        model: record.model ?? null,
        backendSessionId: record.acpSessionId ?? null,
        label: record.label ?? null,
        backendKind: 'acp'
      }
    },

    async setSessionModel(sessionKey, _provider: string, model: string) {
      const sess = getSession(sessionKey)
      sess.record.model = model
      persist(sess)
      registryUpsert(sess)
      // The model is a CLI flag: the next prompt starts a new process on it.
      if (sess.live) dropProcess(sess, sess.live)
    },

    async listAvailableModels() {
      const models = new Set<string>()
      for (const profile of Object.values(opts.profiles())) {
        const adapter = adapters[profile.adapter]
        if (!adapter?.threadCapable) continue
        if (profile.model) models.add(profile.model)
        for (const m of adapter.models ?? []) models.add(m)
      }
      const list = [...models]
      return { models: list, defaultModel: list[0] ?? null }
    },

    async getContextBudget(sessionKey): Promise<ContextBudget> {
      const record = sessions.get(sessionKey)?.record ?? readState(sessionKey)
      return {
        source: 'sovereign',
        generatedAt: Date.now(),
        model: record?.model,
        workspaceDir: record?.cwd
      }
    },

    getSessionFilePath: () => null,

    getActivityMap: async () => {
      const out = new Map<string, number>()
      for (const s of await backend.listSessions()) if (s.lastActivity) out.set(s.key, s.lastActivity)
      return out
    }
  }
  return backend
}
