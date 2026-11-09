// System REST endpoints: GET /api/system/architecture, GET /api/system/health, GET /api/system/logs

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { Router, type Request, type Response } from 'express'
import type { SystemModule } from './system.js'
import type { LogsChannel } from './ws.js'
import { readPersistedLogs } from './ws.js'
import type { HealthHistory } from './health-history.js'
import type { RoutingBackend, ActiveSessions } from '@sovereign/agent-backend'
import { parseCozempicOutput } from '@sovereign/agent-backend'
import { createContextMetricsWorker, type ContextMetricsWorker } from '@sovereign/context-metrics'
import type { ContextBudget, EventBus } from '@sovereign/core'
import type { EventStream } from './event-stream.js'
import type { DeviceMonitor, DiscoveredDevice } from './device-monitor.js'
import { attachmentHeader, createDeviceFiles, FsError, type DeviceFiles } from './device-files.js'
import type { NetworkMonitor } from './network-map.js'
import type { WsHandler } from '@sovereign/primitives'

export interface PersonalityInfo {
  compiledAt: number | null
  size: number
  watcherActive: boolean
  outputPath: string
}

export interface SystemRoutesOptions {
  system: SystemModule
  logsChannel: LogsChannel
  dataDir: string
  healthHistory?: HealthHistory
  /** Routing backend — used for device info, context budget, and gateway restart. */
  routingBackend?: RoutingBackend
  /** Canonical liveness index — when present, `/api/system/agents/active` reads from here (R9). */
  activeSessions?: ActiveSessions
  /** Event-stream module — when present the `/api/system/events*` routes are mounted. */
  eventStream?: EventStream
  /** Used by event-stream retry to re-emit events on the bus. */
  bus?: EventBus
  /** Identity accessor — overrides the static default for /api/system/identity. */
  getIdentity?: () => { agentName: string; agentIcon: string }
  /** Personality compiler info — drives /api/system/personality. */
  getPersonalityInfo?: () => PersonalityInfo | null
  /** Thread meta accessor for enriching agents/active response. */
  getThreadMeta?: (key: string) => { label?: string; membraneId?: string } | null
  /** Push manager for subscription status endpoint. */
  pushManager?: { allSubscriptions(): { size: number }; getVapidPublicKey?(): string | null }
  /** Agent config dir (e.g. `~/.claude`). Used for hooks + personality fallback paths. */
  agentDir?: string
  /** Metrics accumulator — when present, `/api/system/metrics` endpoint serves live telemetry. */
  metrics?: import('@sovereign/agent-backend').MetricsAccumulator
  /** Device monitor — when present, `/api/system/devices/metrics` endpoint serves tailnet device telemetry. */
  deviceMonitor?: DeviceMonitor
  /** File viewer backend (tests inject one; defaults to SSH for remote devices). */
  deviceFiles?: DeviceFiles
  /** Network map — when present, `/api/system/network` serves the live topology. */
  networkMonitor?: NetworkMonitor
  /** Context metrics — when present, `/api/system/context*` serves the
   *  Context-tab report. The report runs on a worker thread (the collect
   *  must never block the event loop); the worker holds the transcript
   *  cache so refreshes re-read only files that grew. */
  contextMetrics?: {
    /** Transcript root; defaults to `<agentDir>/projects`. */
    projectsDir?: string
    /** cozempic binary for the reclaimable dry run. Default 'cozempic'. */
    cozempicBin?: string
    /** Inject a worker (tests); default builds one over dataDir + projectsDir. */
    worker?: ContextMetricsWorker
  }
}

function mockContextBudget(): ContextBudget {
  return {
    source: 'mock',
    generatedAt: Date.now(),
    provider: 'unknown',
    model: 'unknown',
    workspaceDir: process.cwd(),
    bootstrapMaxChars: 50000,
    systemPrompt: { chars: 15000, projectContextChars: 8000, nonProjectContextChars: 7000 },
    injectedWorkspaceFiles: [],
    skills: { promptChars: 3000, entries: [] },
    tools: { listChars: 4000, schemaChars: 12000, entries: [] },
    fileContents: {},
    session: { contextTokens: null },
    disabledTools: [],
    disabledSkills: []
  }
}

/** The system router, plus teardown for what it spawns (currently the
 *  context-metrics report worker). */
export type SystemRouter = Router & { dispose(): Promise<void> }

export function createSystemRoutes(opts: SystemRoutesOptions | SystemModule): SystemRouter {
  const router = Router() as SystemRouter
  router.dispose = () => Promise.resolve()

  const system = 'system' in opts ? (opts as SystemRoutesOptions).system : (opts as SystemModule)
  const logsChannel = 'logsChannel' in opts ? (opts as SystemRoutesOptions).logsChannel : null
  const dataDir = 'dataDir' in opts ? (opts as SystemRoutesOptions).dataDir : null
  const healthHistory = 'healthHistory' in opts ? (opts as SystemRoutesOptions).healthHistory : null
  const routingBackend = 'routingBackend' in opts ? (opts as SystemRoutesOptions).routingBackend : null
  const activeSessions = 'activeSessions' in opts ? (opts as SystemRoutesOptions).activeSessions : null
  const agentDir = 'agentDir' in opts ? ((opts as SystemRoutesOptions).agentDir ?? '') : ''

  const getIdentity = 'getIdentity' in opts ? (opts as SystemRoutesOptions).getIdentity : null
  router.get('/api/system/identity', (_req, res) => {
    if (getIdentity) {
      res.json(getIdentity())
      return
    }
    res.json({ agentName: 'Sovereign', agentIcon: '⬡' })
  })

  router.get('/api/system/architecture', (_req, res) => {
    res.json(system.getArchitecture())
  })

  router.get('/api/system/health', (_req, res) => {
    res.json(system.getHealth())
  })

  router.get('/api/system/logs', (req, res) => {
    const { level, module, since, limit, offset } = req.query as Record<string, string | undefined>
    if (dataDir) {
      const entries = readPersistedLogs(dataDir, {
        level,
        module,
        since,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined
      })
      res.json({ entries, total: entries.length })
    } else if (logsChannel) {
      let entries = logsChannel.getBuffer()
      if (level) entries = entries.filter((e) => e.level === level)
      if (module) entries = entries.filter((e) => e.module === module)
      if (since) {
        const sinceTs = new Date(since).getTime()
        entries = entries.filter((e) => e.timestamp >= sinceTs)
      }
      const off = offset ? Number(offset) : 0
      const lim = limit ? Number(limit) : entries.length
      entries = entries.slice(off, off + lim)
      res.json({ entries, total: entries.length })
    } else {
      res.json({ entries: [], total: 0 })
    }
  })

  router.get('/api/system/context-budget', async (req, res) => {
    if (!routingBackend) {
      res.json(mockContextBudget())
      return
    }
    const sessionKey = (req.query.sessionKey as string) || ''
    try {
      const backend = sessionKey ? routingBackend.forSession(sessionKey) : routingBackend.default()
      const budget = await backend.getContextBudget(sessionKey)
      res.json(budget ?? mockContextBudget())
    } catch {
      res.json(mockContextBudget())
    }
  })

  router.get('/api/system/health/history', (req, res) => {
    if (!healthHistory) {
      res.json({ snapshots: [] })
      return
    }
    const windowMs = req.query.window ? Number(req.query.window) : 3600_000
    res.json({ snapshots: healthHistory.getSnapshots(windowMs) })
  })

  // Active-agent census — enriched with label + membraneId from thread registry.
  // `pendingToolAwait` surfaces the (currently AskUserQuestion-only) hook-await
  // state so the CLI's build/stop notice can accurately describe what will
  // happen on restart, rather than promising a "resume" that doesn't apply
  // when the SDK is mid-tool.
  router.get('/api/system/agents/active', (_req, res) => {
    if (!activeSessions) {
      res.json({ count: 0, pendingToolAwait: 0, sessions: [] })
      return
    }
    const getThreadMeta = 'getThreadMeta' in opts ? (opts as SystemRoutesOptions).getThreadMeta : null
    const sessions = activeSessions.list().map((e) => {
      const meta = getThreadMeta?.(e.threadKey) ?? null
      return {
        key: e.sessionKey,
        threadKey: e.threadKey,
        kind: e.sessionKey.includes(':subagent:') ? 'subagent' : 'thread',
        agentStatus: e.agentStatus,
        backendKind: e.backendKind,
        lastActivity: e.lastTransitionAt,
        label: meta?.label ?? e.threadKey,
        membraneId: meta?.membraneId ?? null,
        pendingToolAwait: e.pendingToolAwait ?? null
      }
    })
    const pendingToolAwait = sessions.filter((s) => s.pendingToolAwait).length
    res.json({ count: sessions.length, pendingToolAwait, sessions })
  })

  // Personality compiler info — CLAUDE.md stat + watcher state.
  router.get('/api/system/personality', (_req, res) => {
    const getPersonalityInfo = 'getPersonalityInfo' in opts ? (opts as SystemRoutesOptions).getPersonalityInfo : null
    if (getPersonalityInfo) {
      res.json(getPersonalityInfo() ?? { compiledAt: null, size: 0, watcherActive: false, outputPath: '' })
      return
    }
    // Fallback: stat the output path using the configured agentDir
    const outputPath = agentDir ? path.join(agentDir, 'CLAUDE.md') : ''
    if (!outputPath) {
      res.json({ compiledAt: null, size: 0, watcherActive: false, outputPath: '' })
      return
    }
    try {
      const stat = fs.statSync(outputPath)
      res.json({ compiledAt: stat.mtimeMs, size: stat.size, watcherActive: false, outputPath })
    } catch {
      res.json({ compiledAt: null, size: 0, watcherActive: false, outputPath })
    }
  })

  // Hooks summary — reads settings.json from the configured agentDir.
  router.get('/api/system/hooks', (_req, res) => {
    if (!agentDir) {
      res.json({ events: [] })
      return
    }
    const settingsPath = path.join(agentDir, 'settings.json')
    try {
      const raw = fs.readFileSync(settingsPath, 'utf-8')
      const settings = JSON.parse(raw) as Record<string, unknown>
      const hooks = settings.hooks as Record<string, { hooks?: unknown[] }> | undefined
      if (!hooks || typeof hooks !== 'object') {
        res.json({ events: [] })
        return
      }
      const events = Object.entries(hooks).map(([event, val]) => ({
        event,
        count: Array.isArray(val?.hooks) ? val.hooks.length : 0
      }))
      res.json({ events, total: events.reduce((s, e) => s + e.count, 0) })
    } catch {
      res.json({ events: [], total: 0 })
    }
  })

  // Push notification subscription status.
  router.get('/api/system/push-status', (_req, res) => {
    const pm = 'pushManager' in opts ? (opts as SystemRoutesOptions).pushManager : null
    if (!pm) {
      res.json({ subscriptionCount: 0, vapidConfigured: false })
      return
    }
    res.json({
      subscriptionCount: pm.allSubscriptions().size,
      vapidConfigured: typeof pm.getVapidPublicKey === 'function' ? pm.getVapidPublicKey() !== null : false
    })
  })

  // Device identity endpoint — aggregates across all enabled backends.
  router.get('/api/system/devices', (_req, res) => {
    if (!routingBackend) {
      res.json({ devices: [], error: 'Routing backend not available' })
      return
    }
    const devices: Array<Record<string, unknown>> = []
    for (const inst of routingBackend.all()) {
      const info = inst.backend.getDeviceInfo?.()
      if (!info) continue
      devices.push({
        deviceId: info.deviceId,
        name: 'This Device',
        connectionStatus: info.connectionStatus,
        backendKind: info.backendKind,
        isCurrent: true
      })
    }
    res.json({ devices })
  })

  router.get('/api/system/watchdog', async (_req, res) => {
    const checks: Array<{ name: string; status: 'ok' | 'warning' | 'error'; message: string }> = []

    const health = system.getHealth()
    const backendStatus = health.connection.agentBackend
    checks.push({
      name: 'gateway_reachable',
      status: backendStatus === 'connected' ? 'ok' : backendStatus === 'connecting' ? 'warning' : 'error',
      message: `Agent backend: ${backendStatus}`
    })

    const arch = system.getArchitecture()
    const errorModules = arch.modules.filter((m) => m.status === 'error')
    checks.push({
      name: 'modules_initialized',
      status: errorModules.length > 0 ? 'error' : 'ok',
      message:
        errorModules.length > 0
          ? `${errorModules.length} module(s) in error: ${errorModules.map((m) => m.name).join(', ')}`
          : `All ${arch.modules.length} modules healthy`
    })

    const memPct =
      health.resources.memoryUsage.total > 0
        ? (health.resources.memoryUsage.used / health.resources.memoryUsage.total) * 100
        : 0
    checks.push({
      name: 'memory_adequate',
      status: memPct > 95 ? 'error' : memPct > 85 ? 'warning' : 'ok',
      message: `Memory usage: ${memPct.toFixed(1)}%`
    })

    checks.push({
      name: 'system_uptime',
      status: health.connection.uptime < 5 ? 'warning' : 'ok',
      message: `Uptime: ${health.connection.uptime}s`
    })

    const overallStatus = checks.some((c) => c.status === 'error')
      ? 'error'
      : checks.some((c) => c.status === 'warning')
        ? 'warning'
        : 'ok'

    res.json({ status: overallStatus, checks, timestamp: new Date().toISOString() })
  })

  // ── Environment sensors ────────────────────────────────────────────────

  let cachedTemp: { zones: Array<{ name: string; type: string; tempC: number }>; timestamp: string } | null = null
  let tempCacheTime = 0

  router.get('/api/system/temperature', async (_req, res) => {
    const now = Date.now()
    if (cachedTemp && now - tempCacheTime < 30_000) {
      res.json(cachedTemp)
      return
    }
    try {
      const thermalBase = '/sys/class/thermal/'
      if (!fs.existsSync(thermalBase)) {
        const result = { zones: [], timestamp: new Date().toISOString() }
        cachedTemp = result
        tempCacheTime = now
        res.json(result)
        return
      }
      const entries = fs.readdirSync(thermalBase).filter((d) => d.startsWith('thermal_zone'))
      const zones: Array<{ name: string; type: string; tempC: number }> = []
      for (const entry of entries) {
        try {
          const tempRaw = fs.readFileSync(path.join(thermalBase, entry, 'temp'), 'utf-8').trim()
          const typeRaw = fs.readFileSync(path.join(thermalBase, entry, 'type'), 'utf-8').trim()
          zones.push({ name: entry, type: typeRaw, tempC: Number(tempRaw) / 1000 })
        } catch {
          // Skip unreadable zones
        }
      }
      const result = { zones, timestamp: new Date().toISOString() }
      cachedTemp = result
      tempCacheTime = now
      res.json(result)
    } catch {
      res.json({ zones: [], timestamp: new Date().toISOString() })
    }
  })

  let cachedTailscale: Record<string, unknown> | null = null
  let tailscaleCacheTime = 0

  router.get('/api/system/tailscale', async (_req, res) => {
    const now = Date.now()
    if (cachedTailscale && now - tailscaleCacheTime < 30_000) {
      res.json(cachedTailscale)
      return
    }
    try {
      const raw: string = await new Promise((resolve, reject) => {
        const proc = execFile('tailscale', ['status', '--json'], { timeout: 5000 }, (err, stdout) => {
          if (err) reject(err)
          else resolve(stdout)
        })
        proc.stdin?.end()
      })
      const data = JSON.parse(raw)
      const selfNode = data.Self ?? {}
      const self = {
        hostname: selfNode.HostName ?? '',
        os: selfNode.OS ?? '',
        online: true,
        tailscaleIPs: selfNode.TailscaleIPs ?? [],
        relay: selfNode.Relay ?? ''
      }
      const peerMap = data.Peer ?? {}
      const peers = Object.values(peerMap).map((p: any) => ({
        hostname: p.HostName ?? '',
        os: p.OS ?? '',
        online: p.Online ?? false,
        tailscaleIPs: p.TailscaleIPs ?? [],
        lastSeen: p.LastSeen ?? null,
        relay: p.Relay ?? ''
      }))
      const result = { self, peers, timestamp: new Date().toISOString() }
      cachedTailscale = result
      tailscaleCacheTime = now
      res.json(result)
    } catch {
      const result = { self: null, peers: [], error: 'tailscale not available', timestamp: new Date().toISOString() }
      cachedTailscale = result
      tailscaleCacheTime = now
      res.json(result)
    }
  })

  let cachedWeather: Record<string, unknown> | null = null
  let weatherCacheTime = 0

  router.get('/api/system/weather', async (_req, res) => {
    const now = Date.now()
    if (cachedWeather && now - weatherCacheTime < 900_000) {
      res.json(cachedWeather)
      return
    }
    try {
      const resp = await fetch('https://wttr.in/Melbourne?format=j1', { signal: AbortSignal.timeout(5000) })
      const data = (await resp.json()) as any
      const current = data.current_condition?.[0] ?? {}
      const weather = data.weather ?? []
      const result = {
        location: 'Melbourne',
        tempC: Number(current.temp_C ?? 0),
        feelsLikeC: Number(current.FeelsLikeC ?? 0),
        humidity: Number(current.humidity ?? 0),
        windKph: Number(current.windspeedKmph ?? 0),
        windDir: current.winddir16Point ?? '',
        condition: current.weatherDesc?.[0]?.value ?? '',
        icon: current.weatherCode ?? '',
        forecast: weather.slice(0, 3).map((day: any) => ({
          date: day.date ?? '',
          maxC: Number(day.maxtempC ?? 0),
          minC: Number(day.mintempC ?? 0),
          condition: day.hourly?.[0]?.weatherDesc?.[0]?.value ?? ''
        })),
        timestamp: new Date().toISOString()
      }
      cachedWeather = result
      weatherCacheTime = now
      res.json(result)
    } catch {
      const result = { error: 'weather unavailable', timestamp: new Date().toISOString() }
      cachedWeather = result
      weatherCacheTime = now
      res.json(result)
    }
  })

  // ── Metrics ──────────────────────────────────────────────────────────
  const metrics = 'metrics' in opts ? (opts as SystemRoutesOptions).metrics : null
  if (metrics) {
    router.get('/api/system/metrics', (req, res) => {
      const section = req.query.section as string | undefined
      if (section === 'tools') {
        res.json({ toolCalls: metrics.recentToolCalls() })
      } else if (section === 'compactions') {
        res.json({ compactions: metrics.recentCompactions() })
      } else if (section === 'snapshots') {
        res.json({ snapshots: metrics.recentSnapshots() })
      } else if (section === 'sessions') {
        res.json({ sessions: metrics.sessionAggregates() })
      } else if (section === 'contextStrategies') {
        res.json({ contextStrategies: metrics.recentContextStrategies() })
      } else {
        // Full summary
        res.json({
          global: metrics.globalTotals(),
          sessions: metrics.sessionAggregates(),
          recent: {
            toolCalls: metrics.recentToolCalls().slice(-50),
            compactions: metrics.recentCompactions().slice(-20),
            snapshots: metrics.recentSnapshots().slice(-20),
            contextStrategies: metrics.recentContextStrategies().slice(-20)
          }
        })
      }
    })
  }

  // ── Network map ───────────────────────────────────────────────────────
  const networkMonitor = 'networkMonitor' in opts ? (opts as SystemRoutesOptions).networkMonitor : null
  if (networkMonitor) {
    router.get('/api/system/network', async (_req, res) => {
      try {
        res.json(await networkMonitor.getMap())
      } catch (err: any) {
        res.status(500).json({ error: err?.message ?? 'scan failed' })
      }
    })
  }

  // ── Device monitoring ─────────────────────────────────────────────────
  const deviceMonitor = 'deviceMonitor' in opts ? (opts as SystemRoutesOptions).deviceMonitor : null
  const deviceFiles = 'deviceFiles' in opts ? (opts as SystemRoutesOptions).deviceFiles : undefined
  if (deviceMonitor) {
    router.get('/api/system/devices/metrics', async (_req, res) => {
      try {
        const devices = await deviceMonitor.getMetrics()
        res.json({ devices, timestamp: new Date().toISOString() })
      } catch (err: any) {
        res.status(500).json({ error: err?.message ?? 'collection failed', devices: [] })
      }
    })

    router.post('/api/system/devices/refresh', async (_req, res) => {
      try {
        const devices = await deviceMonitor.refresh()
        res.json({ devices, timestamp: new Date().toISOString() })
      } catch (err: any) {
        res.status(500).json({ error: err?.message ?? 'refresh failed', devices: [] })
      }
    })

    // ── File system viewer: list, folder sizes, download ──
    const files = deviceFiles ?? createDeviceFiles()
    const target = async (req: Request): Promise<DiscoveredDevice> => {
      const device = await deviceMonitor.findDevice(String(req.params.device))
      if (!device) throw new FsError(404, `unknown device: ${req.params.device}`)
      if (!device.online) throw new FsError(503, `${device.label} is offline`)
      return device
    }
    const fail = (res: Response, err: any) => {
      if (res.headersSent) return void res.end()
      res.status(err instanceof FsError ? err.status : 500).json({ error: err?.message ?? 'failed' })
    }

    router.get('/api/system/devices/:device/fs', async (req, res) => {
      try {
        res.json(await files.list(await target(req), req.query.path))
      } catch (err) {
        fail(res, err)
      }
    })

    router.get('/api/system/devices/:device/fs/sizes', async (req, res) => {
      try {
        const device = await target(req)
        res.json(files.sizes(device.label, device, req.query.path))
      } catch (err) {
        fail(res, err)
      }
    })

    router.get('/api/system/devices/:device/fs/download', async (req, res) => {
      try {
        await files.download(await target(req), req.query.path, res, (name, isDir) => {
          res.setHeader('Content-Type', isDir ? 'application/gzip' : 'application/octet-stream')
          res.setHeader('Content-Disposition', attachmentHeader(name))
        })
      } catch (err) {
        fail(res, err)
      }
    })
  }

  // ── Event stream ──────────────────────────────────────────────────────
  const eventStream = 'eventStream' in opts ? (opts as SystemRoutesOptions).eventStream : null
  const bus = 'bus' in opts ? (opts as SystemRoutesOptions).bus : null
  if (eventStream) {
    router.get('/api/system/events', (req, res) => {
      const { type, source, since, until, entityId, limit, offset } = req.query as Record<string, string | undefined>
      const filter: Record<string, unknown> = {}
      if (type) filter.type = type
      if (source) filter.source = source
      if (since) filter.since = Number(since)
      if (until) filter.until = Number(until)
      if (entityId) filter.entityId = entityId
      if (limit) filter.limit = Number(limit)
      if (offset) filter.offset = Number(offset)
      const entries = eventStream.query(filter as any)
      res.json({ events: entries, total: entries.length })
    })

    router.get('/api/system/events/stats', (_req, res) => {
      res.json(eventStream.stats())
    })

    router.post('/api/events/:id/retry', (req, res) => {
      const id = Number(req.params.id)
      const entries = eventStream.query({ limit: 5000 })
      const entry = entries.find((e) => e.id === id)
      if (!entry) {
        res.status(404).json({ error: 'Event not found' })
        return
      }
      if (bus) bus.emit(entry.event)
      res.json({ success: true, retriedId: id })
    })
  }

  // ── Context metrics ──────────────────────────────────────────────────
  // `GET /api/system/context?days=1|7` — the Context tab's report: where the
  // model's context goes, whether the optimisations work, and which thread
  // needs attention. Tokens only — no price figure. The collect + report run
  // on a worker thread: a synchronous pass takes seconds and must never
  // block the event loop.
  const ctxCfg = 'contextMetrics' in opts ? (opts as SystemRoutesOptions).contextMetrics : null
  const ctxWorker =
    ctxCfg?.worker ??
    (dataDir
      ? createContextMetricsWorker({
          dataDir,
          projectsDir: ctxCfg?.projectsDir ?? path.join(agentDir || '', 'projects')
        })
      : null)
  const cozempicBin = ctxCfg?.cozempicBin ?? 'cozempic'
  if (ctxWorker) {
    router.dispose = () => ctxWorker.close()
    router.get('/api/system/context', async (req, res) => {
      const days = req.query.days === '1' ? 1 : 7
      try {
        res.json(await ctxWorker.report(days))
      } catch (err: any) {
        res.status(500).json({ error: err?.message ?? 'context report failed' })
      }
    })

    // `POST /api/system/context/reclaimable` — a cozempic dry run over one
    // session's transcript: how much a recycle would free, per strategy.
    // Computed on demand (the tab's button), never on the refresh path.
    router.post('/api/system/context/reclaimable', (req, res) => {
      const session = typeof req.body?.session === 'string' ? req.body.session.trim() : ''
      if (!session || !/^[0-9a-zA-Z._-]+$/.test(session)) {
        res.status(400).json({ error: 'session required' })
        return
      }
      const rx =
        typeof req.body?.prescription === 'string' && /^[a-z]+$/.test(req.body.prescription)
          ? req.body.prescription
          : 'standard'
      execFile(
        cozempicBin,
        ['treat', session, '-rx', rx],
        { timeout: 30_000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            res.status(503).json({ error: `cozempic dry run failed: ${stderr || err.message}` })
            return
          }
          const parsed = parseCozempicOutput(stdout)
          if (!parsed) {
            res.status(502).json({ error: 'unparseable cozempic output' })
            return
          }
          res.json({
            session,
            prescription: rx,
            savedChars: parsed.prunedChars,
            savedPct: parsed.originalChars > 0 ? (parsed.prunedChars / parsed.originalChars) * 100 : 0,
            originalChars: parsed.originalChars,
            strategies: parsed.strategies.map((s) => ({
              name: s.name,
              charsSaved: s.charsSaved,
              messagesAffected: s.messagesAffected
            }))
          })
        }
      )
    })
  }

  return router
}

/**
 * Register the events WS channel and bridge new event-stream entries onto it.
 */
export function registerEventsChannel(wsHandler: WsHandler, eventStream: EventStream): void {
  wsHandler.registerChannel('events', {
    serverMessages: ['event.new', 'event.history'],
    clientMessages: [],
    onSubscribe: (deviceId) => {
      const recent = eventStream.query({ limit: 100 })
      wsHandler.sendTo(deviceId, {
        type: 'event.history',
        events: recent,
        timestamp: new Date().toISOString()
      })
    }
  })
  eventStream.subscribe((entry) => {
    wsHandler.broadcastToChannel('events', {
      type: 'event.new',
      ...entry,
      timestamp: new Date().toISOString()
    })
  })
}
