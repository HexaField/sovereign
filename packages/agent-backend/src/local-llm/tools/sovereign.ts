// Sovereign-native tools for the local-llm backend — gives local models the
// same Sovereign capabilities Claude Code gets via MCP: cron, sessions,
// browser, agents, notifications, planning, orgs, meetings.
//
// Plus WebFetch — HTTP request tool for internet access.
//
// Each tool reuses the same handler interfaces as the Claude Code MCP server
// (SovereignToolDeps from mcp-server.ts) so wiring feeds them both.

import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'
import { htmlToText, isHtml } from './html-text.js'

// ── Deps interface ──────────────────────────────────────────────────────

/** Subset of SovereignToolDeps that the local-llm tools need. */
export interface SovereignToolsDeps {
  cron: {
    createUserMessageCron(opts: {
      threadKey: string
      schedule: { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string }
      prompt: string
      label?: string
    }): Promise<{ id: string; schedule: string }>
    list(includeDisabled?: boolean): Promise<any[]>
    remove(id: string): Promise<void>
  }
  sessions: {
    list(filter?: { backendKind?: string }): Promise<Array<{ key: string; label?: string; kind?: string }>>
    send(sessionKey: string, text: string): Promise<void>
    history(sessionKey: string, limit?: number): Promise<Array<{ role: string; content: string }>>
  }
  /** Bound when the server has a thread manager; without it `sovereign_thread_create` answers an error. */
  threads?: {
    create(opts: {
      label: string
      membrane?: string
      prompt?: string
      calledBy?: string
    }): Promise<{ id: string; label: string; membraneId?: string }>
  }
  agents: {
    list(parentKey?: string): Promise<Array<{ sessionKey: string; label: string; status: string; task?: string }>>
    spawn(
      parentKey: string,
      opts: { task: string; label?: string; backend?: string; model?: string }
    ): Promise<{ sessionKey: string }>
  }
  notifications: {
    send(opts: { title: string; body?: string; severity?: string; entityId?: string; sessionKey?: string }): {
      id: string
    }
  }
  planning: {
    createIssue(opts: {
      orgId: string
      projectId: string
      remote: string
      title: string
      body?: string
      labels?: string[]
      assignees?: string[]
    }): Promise<any>
    updateIssue(opts: {
      orgId: string
      projectId: string
      issueId: string
      title?: string
      body?: string
      state?: string
      labels?: string[]
    }): Promise<any>
  }
  orgs: {
    list(): Array<{ id: string; name: string; path: string }>
  }
  meetings: {
    list(orgId: string, limit?: number): Promise<any[]>
    read(orgId: string, meetingId: string): Promise<any | null>
  }
  browser: {
    open(opts: {
      url: string
      headed?: boolean
      viewport?: { width: number; height: number }
      sessionId?: string
      gpu?: boolean
      deviceScaleFactor?: number
    }): Promise<{ sessionId: string; url: string; title: string; summary: string }>
    act(
      sessionId: string,
      action: any
    ): Promise<{
      message: string
      url?: string
      title?: string
      text?: string
      summary?: string
      imageBase64?: string
      imageMime?: string
    }>
    close(sessionId: string): Promise<void>
  }
  currentSessionKey?(): string | undefined
  /** Embeddings service — when provided, registers sovereign_embeddings_* tools. */
  embeddings?: {
    search(
      query: string,
      opts?: { collection?: string; source?: string; limit?: number }
    ): Promise<Array<{ content: string; source: string; score: number; metadata: Record<string, unknown> }>>
    index(content: string, opts: { source: string; collection?: string }): Promise<{ chunksIndexed: number }>
    listCollections(): Promise<Array<{ collection: string; count: number }>>
    healthy(): Promise<boolean>
  }
  /** Presence-thread integration. When provided, registers presence_reply_voice
   *  and presence_reply_ad4m tools (gated to the internal thread). */
  presence?: {
    internalThreadId(): string | null
    tools: {
      reply_voice(text: string, opts?: { deviceId?: string }): Promise<unknown>
      reply_ad4m(text: string, opts?: { perspectiveUuid?: string; channelAddress?: string }): Promise<unknown>
    }
  }
}

// ── Schemas ─────────────────────────────────────────────────────────────

const cronCreateSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_cron_create',
    description:
      'Schedule a future user-message into the calling thread. Supports one-shot, interval, and cron schedules.',
    parameters: {
      type: 'object',
      required: ['when', 'prompt'],
      properties: {
        when: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['cron', 'interval', 'oneshot'] },
            expr: { type: 'string', description: 'Cron expression (kind=cron).' },
            tz: { type: 'string', description: 'Timezone (kind=cron).' },
            everyMs: { type: 'number', description: 'Interval in ms (kind=interval).' },
            at: { type: 'string', description: 'ISO8601 timestamp (kind=oneshot).' }
          },
          required: ['kind']
        },
        prompt: { type: 'string', description: 'The user-message text to deliver at fire time.' },
        label: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

const cronListSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_cron_list',
    description: 'List Sovereign-managed cron jobs, optionally filtered to a thread.',
    parameters: {
      type: 'object',
      properties: {
        threadKey: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

const cronDeleteSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_cron_delete',
    description: 'Cancel a Sovereign cron job by id.',
    parameters: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false
    }
  }
}

const sessionsListSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_sessions_list',
    description: 'List Sovereign sessions/threads visible across enabled backends.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  }
}

const sessionsSendSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_sessions_send',
    description: 'Deliver a user message into another Sovereign thread. Use to coordinate across threads.',
    parameters: {
      type: 'object',
      required: ['sessionKey', 'text'],
      properties: {
        sessionKey: { type: 'string', description: 'Target session key or bare thread name.' },
        text: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

const threadCreateSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_thread_create',
    description:
      "Create a new Sovereign thread, under a membrane (default: this thread's) with an optional first message. Returns its id, label and membrane.",
    parameters: {
      type: 'object',
      required: ['label'],
      properties: {
        label: { type: 'string', description: 'Display name of the new thread.' },
        membrane: { type: 'string', description: "Membrane id; default this thread's membrane." },
        prompt: { type: 'string', description: 'First message to deliver to the new thread.' }
      },
      additionalProperties: false
    }
  }
}

const sessionsHistorySchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_sessions_history',
    description: 'Read recent turns from another Sovereign thread for context.',
    parameters: {
      type: 'object',
      required: ['sessionKey'],
      properties: {
        sessionKey: { type: 'string' },
        limit: { type: 'integer', minimum: 1, description: 'Number of turns to return (default 20).' }
      },
      additionalProperties: false
    }
  }
}

// Disabled — local-LLM subagents produce unreliable results. Exported so
// re-enabling only requires adding it back to SOVEREIGN_TOOL_SCHEMAS.
export const agentsSpawnSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_agents_spawn',
    description: 'Spawn a tracked subagent under the current session. Returns the child session key.',
    parameters: {
      type: 'object',
      required: ['task'],
      properties: {
        task: { type: 'string' },
        label: { type: 'string' },
        backend: {
          type: 'string',
          description: 'Backend kind (e.g. "claude-code", "local-llm"). Defaults to current backend.'
        },
        model: { type: 'string', description: 'Model to use for the subagent.' }
      },
      additionalProperties: false
    }
  }
}

const agentsListSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_agents_list',
    description: 'List live subagents, optionally filtered to a specific parent.',
    parameters: {
      type: 'object',
      properties: {
        parentSessionKey: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

const notificationsSendSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_notifications_send',
    description:
      'Notify the user: it appears on their phone and desktop, and is read aloud (title, then body) on the device ' +
      'they last used unless that device is muted. This is the only way a background run (cron, restart) reaches ' +
      'them. Write title and body as short plain sentences. entityId is ignored when you run in a thread.',
    parameters: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        severity: { type: 'string', enum: ['info', 'warning', 'error'] },
        entityId: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

const createIssueSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_create_issue',
    description: 'Create an issue / planning node in a Sovereign org/project.',
    parameters: {
      type: 'object',
      required: ['orgId', 'projectId', 'remote', 'title'],
      properties: {
        orgId: { type: 'string' },
        projectId: { type: 'string' },
        remote: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } }
      },
      additionalProperties: false
    }
  }
}

const updatePlanningNodeSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_update_planning_node',
    description: 'Update an existing planning node / issue.',
    parameters: {
      type: 'object',
      required: ['orgId', 'projectId', 'issueId'],
      properties: {
        orgId: { type: 'string' },
        projectId: { type: 'string' },
        issueId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed'] },
        labels: { type: 'array', items: { type: 'string' } }
      },
      additionalProperties: false
    }
  }
}

const listOrgsSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_list_orgs',
    description: 'List Sovereign orgs/workspaces.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  }
}

const readMeetingSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_read_meeting',
    description: 'Read a meeting transcript or summary by id, or list recent meetings when no meetingId is provided.',
    parameters: {
      type: 'object',
      required: ['orgId'],
      properties: {
        orgId: { type: 'string' },
        meetingId: { type: 'string' },
        limit: { type: 'integer', minimum: 1 }
      },
      additionalProperties: false
    }
  }
}

const browserOpenSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_browser_open',
    description:
      'Open a managed browser session at a URL. Returns a sessionId for browser_act / browser_close. Close the session when you are done. A session closes by itself after 15 min with no use. A maximum of 4 sessions can be open; the error at the limit lists them. The browser is the Playwright Chromium. `environment` in the result shows the renderer. `hardware: false` means software rendering.',
    parameters: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        headed: { type: 'boolean' },
        viewport: {
          type: 'object',
          properties: { width: { type: 'integer' }, height: { type: 'integer' } },
          required: ['width', 'height']
        },
        sessionId: { type: 'string', description: 'Reuse an existing browser session.' },
        gpu: { type: 'boolean', description: 'Render with the GPU (default: software).' },
        deviceScaleFactor: { type: 'number', description: 'Device pixel ratio (default: 1).' }
      },
      additionalProperties: false
    }
  }
}

const browserActSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_browser_act',
    description:
      "Act on an open browser session. action.kind selects the action: 'navigate', 'click', 'type', 'fill', 'press', 'hover', 'scroll', 'wait', 'snapshot', 'screenshot', 'evaluate', 'extract', 'close', 'metrics' (op: 'start'|'read'), 'trace' (op: 'start' with level 'summary'|'causes', 'mark' with name, 'stop', 'analyze' with path), 'input' (steps), 'emulate' (viewport, deviceScaleFactor, userAgent, touch, reducedMotion, colorScheme, reset), 'throttle' (cpuRate, network: 'off'|'offline'|{latencyMs, downKbps, upKbps}). 'trace' stop and analyze return a performance summary. They accept budgets: [{interaction, maxElementsPerRecalc, maxElementsPerInputEvent, maxRecalcsPerFrame, maxLayoutsPerFrame, maxForcedLayouts, maxDomNodes, maxDomNodeGrowth}] and return violations. 'input' sends events on a clock. A step is {type:'move'|'drag', path, durationMs, hz}, {type:'wheel', at, deltaX, deltaY, durationMs, modifiers}, {type:'pinch', at, scale, source}, {type:'pause', ms} or {type:'mark', name}. A target is {x,y}, {ref} or {selector}. A mark step needs a running trace.",
    parameters: {
      type: 'object',
      required: ['sessionId', 'action'],
      properties: {
        sessionId: { type: 'string' },
        action: {
          type: 'object',
          properties: { kind: { type: 'string' } },
          required: ['kind'],
          additionalProperties: true
        }
      },
      additionalProperties: false
    }
  }
}

const browserCloseSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_browser_close',
    description: 'Close a managed browser session and release its tab.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: { sessionId: { type: 'string' } },
      additionalProperties: false
    }
  }
}

const webFetchSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'WebFetch',
    description:
      'Fetches a URL. Supports GET, POST, PUT, PATCH and DELETE. Returns the HTTP status and the body. ' +
      'An HTML page comes back as plain text without scripts, styles and tags. ' +
      'The body is cut at 20,000 characters, so fetch specific pages, not whole sites.',
    parameters: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'The URL to fetch.' },
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          description: 'HTTP method. Defaults to GET.'
        },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Request headers as key-value pairs.'
        },
        body: { type: 'string', description: 'Request body (for POST/PUT/PATCH).' }
      },
      additionalProperties: false
    }
  }
}

const embeddingsSearchSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_embeddings_search',
    description:
      'Search local embedded content by natural language query. Returns the most semantically similar chunks with relevance scores. All data stays on-machine.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Natural language search query.' },
        collection: { type: 'string', description: 'Filter to a specific collection. Omit to search all.' },
        source: { type: 'string', description: 'Filter to a specific source (e.g. file path). Omit to search all.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max results. Default: 10.' }
      },
      additionalProperties: false
    }
  }
}

const embeddingsIndexSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_embeddings_index',
    description:
      'Index text content into the local vector store for later semantic search. Chunks, embeds locally, and stores.',
    parameters: {
      type: 'object',
      required: ['content', 'source'],
      properties: {
        content: { type: 'string', description: 'The text content to index.' },
        source: { type: 'string', description: 'Source identifier — file path, URL, or label.' },
        collection: { type: 'string', description: 'Collection to index into. Default: "default".' }
      },
      additionalProperties: false
    }
  }
}

const embeddingsCollectionsSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_embeddings_collections',
    description: 'List all embedding collections with document counts.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  }
}

const embeddingsHealthSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_embeddings_health',
    description: 'Check whether the local embedding server (nomic-embed-text) responds.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  }
}

const presenceReplyVoiceSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_presence_reply_voice',
    description:
      'Synthesize a voice (TTS) reply to the last voice-origin device, or an explicit deviceId. Only callable from the presence-internal thread.',
    parameters: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'The spoken reply text — keep it short and conversational.' },
        deviceId: { type: 'string', description: 'Override the target deviceId (defaults to the last voice origin).' }
      },
      additionalProperties: false
    }
  }
}

const presenceReplyAd4mSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'sovereign_presence_reply_ad4m',
    description:
      'Post a reply into the AD4M channel of the last ad4m-origin message (or explicit perspective/channel). Only callable from the presence-internal thread. The reply is plain text and mentions no one: to address a person or a bot, instance_create the post instead with their DID in its mentions relation, plus a mention mark over @Name where the class keeps marks (the executor does not derive mention links from marks). The By: line of the wake gives the DID of the sender.',
    parameters: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        perspectiveUuid: { type: 'string' },
        channelAddress: { type: 'string' }
      },
      additionalProperties: false
    }
  }
}

// ── Exported schemas ────────────────────────────────────────────────────

export const EMBEDDINGS_TOOL_SCHEMAS: ToolSchema[] = [
  embeddingsSearchSchema,
  embeddingsIndexSchema,
  embeddingsCollectionsSchema,
  embeddingsHealthSchema
]

export const SOVEREIGN_TOOL_SCHEMAS: ToolSchema[] = [
  cronCreateSchema,
  cronListSchema,
  cronDeleteSchema,
  sessionsListSchema,
  sessionsSendSchema,
  threadCreateSchema,
  sessionsHistorySchema,
  // agentsSpawnSchema — disabled; local-LLM subagents unreliable
  agentsListSchema,
  notificationsSendSchema,
  createIssueSchema,
  updatePlanningNodeSchema,
  listOrgsSchema,
  readMeetingSchema,
  browserOpenSchema,
  browserActSchema,
  browserCloseSchema,
  webFetchSchema
]

export const PRESENCE_TOOL_SCHEMAS: ToolSchema[] = [presenceReplyVoiceSchema, presenceReplyAd4mSchema]

// ── Executor ────────────────────────────────────────────────────────────

// Per-call body cap: keeps any single WebFetch from dominating the context window.
// At 20 KB × typical tool-loop depth, total WebFetch budget stays well under 100 KB.
const MAX_WEBFETCH_BODY_CHARS = 20_000
const WEBFETCH_TIMEOUT_MS = 30_000

function bareThreadKey(key: string): string {
  if (key === 'agent:main:main') return 'main'
  if (key.startsWith('agent:main:thread:')) return key.slice('agent:main:thread:'.length)
  return key
}

function getCallingThreadKey(deps: SovereignToolsDeps): string {
  const current = deps.currentSessionKey?.()
  if (!current) {
    throw new Error('cron_create: no calling session — cannot determine target thread.')
  }
  return bareThreadKey(current)
}

export function createSovereignToolExecutor(
  deps: SovereignToolsDeps
): (toolName: string, input: Record<string, unknown>) => Promise<ToolResult> {
  const ok = (obj: unknown): ToolResult => ({ content: JSON.stringify(obj, null, 2) })
  const okText = (text: string): ToolResult => ({ content: text })
  const fail = (msg: string): ToolResult => ({ content: '', error: msg })

  return async (toolName: string, input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      switch (toolName) {
        // ── cron ──────────────────────────────────────────────────────
        case 'sovereign_cron_create': {
          const when = input.when as { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string }
          if (!when?.kind) return fail('when.kind is required')
          const threadKey = getCallingThreadKey(deps)
          const result = await deps.cron.createUserMessageCron({
            threadKey,
            schedule: when,
            prompt: String(input.prompt ?? ''),
            label: input.label as string | undefined
          })
          return ok({ id: result.id, schedule: result.schedule, threadKey })
        }
        case 'sovereign_cron_list': {
          const all = await deps.cron.list(true)
          const threadKey = input.threadKey as string | undefined
          const filtered = threadKey ? all.filter((j: any) => j.threadKey === threadKey) : all
          return ok({ crons: filtered })
        }
        case 'sovereign_cron_delete': {
          await deps.cron.remove(String(input.id))
          return okText(`Removed cron ${input.id}.`)
        }

        // ── sessions ─────────────────────────────────────────────────
        case 'sovereign_sessions_list': {
          const list = await deps.sessions.list()
          return ok({ sessions: list })
        }
        case 'sovereign_sessions_send': {
          await deps.sessions.send(String(input.sessionKey), String(input.text))
          return okText(`Sent to ${input.sessionKey}.`)
        }
        case 'sovereign_thread_create': {
          const label = typeof input.label === 'string' ? input.label.trim() : ''
          if (!label) return { content: '', error: 'sovereign_thread_create: label is required' }
          if (!deps.threads) return { content: '', error: 'sovereign_thread_create: no thread manager is bound' }
          const current = deps.currentSessionKey?.()
          const thread = await deps.threads.create({
            label,
            membrane: typeof input.membrane === 'string' ? input.membrane : undefined,
            prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
            calledBy: current ? bareThreadKey(current) : undefined
          })
          return ok({ id: thread.id, label: thread.label, membrane: thread.membraneId ?? null })
        }
        case 'sovereign_sessions_history': {
          const limit = typeof input.limit === 'number' ? input.limit : 20
          const turns = await deps.sessions.history(String(input.sessionKey), limit)
          return ok({ turns })
        }

        // ── agents ───────────────────────────────────────────────────
        // sovereign_agents_spawn — disabled; local-LLM subagents unreliable
        case 'sovereign_agents_list': {
          const list = await deps.agents.list(input.parentSessionKey as string | undefined)
          return ok({ agents: list })
        }

        // ── notifications ────────────────────────────────────────────
        case 'sovereign_notifications_send': {
          const result = deps.notifications.send({
            title: String(input.title),
            body: input.body as string | undefined,
            severity: input.severity as string | undefined,
            entityId: input.entityId as string | undefined,
            sessionKey: deps.currentSessionKey?.()
          })
          return ok({ id: result.id })
        }

        // ── planning ─────────────────────────────────────────────────
        case 'sovereign_create_issue': {
          const issue = await deps.planning.createIssue(input as any)
          return ok(issue)
        }
        case 'sovereign_update_planning_node': {
          const issue = await deps.planning.updateIssue(input as any)
          return ok(issue)
        }

        // ── orgs ─────────────────────────────────────────────────────
        case 'sovereign_list_orgs':
          return ok({ orgs: deps.orgs.list() })

        // ── meetings ─────────────────────────────────────────────────
        case 'sovereign_read_meeting': {
          const orgId = String(input.orgId)
          if (input.meetingId) {
            const meeting = await deps.meetings.read(orgId, String(input.meetingId))
            if (!meeting) return okText(`Meeting ${input.meetingId} not found in org ${orgId}.`)
            return ok(meeting)
          }
          const limit = typeof input.limit === 'number' ? input.limit : 20
          const list = await deps.meetings.list(orgId, limit)
          return ok({ meetings: list })
        }

        // ── browser ──────────────────────────────────────────────────
        case 'sovereign_browser_open': {
          const result = await deps.browser.open({
            url: String(input.url),
            headed: input.headed as boolean | undefined,
            viewport: input.viewport as { width: number; height: number } | undefined,
            sessionId: input.sessionId as string | undefined,
            gpu: input.gpu as boolean | undefined,
            deviceScaleFactor: input.deviceScaleFactor as number | undefined
          })
          return ok(result)
        }
        case 'sovereign_browser_act': {
          const result = await deps.browser.act(String(input.sessionId), input.action)
          // Strip base64 images (huge); summarize instead
          const summary: Record<string, unknown> = {
            message: result.message,
            url: result.url,
            title: result.title
          }
          if (result.text) {
            summary.text = result.text.length > 4000 ? result.text.slice(0, 4000) + '\n…(truncated)' : result.text
          }
          if (result.summary) summary.summary = result.summary
          return ok(summary)
        }
        case 'sovereign_browser_close': {
          await deps.browser.close(String(input.sessionId))
          return okText(`Closed browser session ${input.sessionId}.`)
        }

        // ── web fetch ────────────────────────────────────────────────
        case 'WebFetch': {
          const url = String(input.url ?? '')
          if (!url) return fail('url is required')
          const method = (input.method as string) || 'GET'
          const headers = (input.headers as Record<string, string>) || {}
          const body = input.body as string | undefined
          try {
            const res = await fetch(url, {
              method,
              headers,
              body: body && method !== 'GET' ? body : undefined,
              signal: AbortSignal.timeout(WEBFETCH_TIMEOUT_MS)
            })
            const raw = await res.text()
            const text = isHtml(res.headers.get('content-type'), raw) ? htmlToText(raw) : raw
            const truncated =
              text.length > MAX_WEBFETCH_BODY_CHARS
                ? text.slice(0, MAX_WEBFETCH_BODY_CHARS) +
                  `\n\n[truncated — ${text.length - MAX_WEBFETCH_BODY_CHARS} more chars]`
                : text
            return okText(`HTTP ${res.status} ${res.statusText}\n\n${truncated}`)
          } catch (err) {
            return fail(`WebFetch failed: ${(err as Error).message}`)
          }
        }

        // ── embeddings ────────────────────────────────────────────
        case 'sovereign_embeddings_search': {
          if (!deps.embeddings) return fail('Embeddings service not configured.')
          const limit = typeof input.limit === 'number' ? input.limit : 10
          const results = await deps.embeddings.search(String(input.query), {
            collection: input.collection as string | undefined,
            source: input.source as string | undefined,
            limit
          })
          if (results.length === 0) return okText('No matching content found.')
          return ok({ results, totalResults: results.length })
        }
        case 'sovereign_embeddings_index': {
          if (!deps.embeddings) return fail('Embeddings service not configured.')
          const result = await deps.embeddings.index(String(input.content), {
            source: String(input.source),
            collection: (input.collection as string) ?? 'default'
          })
          return ok({ indexed: true, chunksIndexed: result.chunksIndexed, source: input.source })
        }
        case 'sovereign_embeddings_collections': {
          if (!deps.embeddings) return fail('Embeddings service not configured.')
          return ok({ collections: await deps.embeddings.listCollections() })
        }
        case 'sovereign_embeddings_health': {
          if (!deps.embeddings) return fail('Embeddings service not configured.')
          const healthy = await deps.embeddings.healthy()
          return ok({ healthy })
        }

        // ── presence ──────────────────────────────────────────────
        case 'sovereign_presence_reply_voice': {
          if (!deps.presence) return fail('presence tools not available')
          const currentKey = deps.currentSessionKey?.()
          const internalId = deps.presence.internalThreadId()
          if (!currentKey || !internalId || currentKey !== internalId) {
            return fail('this tool can only be used from the presence-internal session')
          }
          const result = await deps.presence.tools.reply_voice(
            String(input.text),
            input.deviceId ? { deviceId: String(input.deviceId) } : undefined
          )
          return ok(result)
        }
        case 'sovereign_presence_reply_ad4m': {
          if (!deps.presence) return fail('presence tools not available')
          const currentKey = deps.currentSessionKey?.()
          const internalId = deps.presence.internalThreadId()
          if (!currentKey || !internalId || currentKey !== internalId) {
            return fail('this tool can only be used from the presence-internal session')
          }
          const opts: { perspectiveUuid?: string; channelAddress?: string } = {}
          if (input.perspectiveUuid) opts.perspectiveUuid = String(input.perspectiveUuid)
          if (input.channelAddress) opts.channelAddress = String(input.channelAddress)
          const result = await deps.presence.tools.reply_ad4m(
            String(input.text),
            Object.keys(opts).length ? opts : undefined
          )
          return ok(result)
        }
        default:
          return fail(`Unknown sovereign tool: ${toolName}`)
      }
    } catch (err) {
      return fail(`${toolName} failed: ${(err as Error).message ?? String(err)}`)
    }
  }
}
