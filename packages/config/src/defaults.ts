import path from 'node:path'
import { DEFAULT_ROUTE_PROVIDERS } from '@sovereign/core/agent-route'
import { DEFAULT_AD4M_WAKE } from '@sovereign/core'
import type { SovereignConfig } from './types.js'

const home = process.env.HOME ?? ''

// The tile rule of both call prompts. Tuned on qwen3-8b: without "never claim" and the literal patch
// shapes it answers "show the agenda" with a spoken reply that says it did.
const CALL_TILE_GUIDANCE =
  '- call_tile: only when a "Name:" line asks you to show, draw, list or change something on your video (your screen). Never for a message without a "Name:" prefix. Never say the screen changed unless you called it. To show text or a list: action "patch", id "card", html "<div id=\'card\' class=\'card on\'>...</div>". For a colour: action "patch", id "card", html "<div id=\'card\' class=\'card\'><style>body{background:#1e3a8a}</style></div>". To clear the screen: action "reset". After its result, say one short sentence.'

const STAY_SILENT_GUIDANCE =
  '- stay_silent: for a line that is not meant for you or that needs no answer, such as people talking to each other.'

export const defaults: SovereignConfig = {
  server: {
    port: 3001,
    host: 'localhost',
    tls: {
      enabled: true
    },
    allowedOrigins: []
  },
  workspace: {
    root: home ? path.join(home, 'workspaces') : '',
    globalPath: ''
  },
  agentBackend: {
    enabled: ['claude-code'],
    default: 'claude-code',
    claudeCode: {
      cwd: '',
      agentDir: home ? path.join(home, '.claude') : '',
      defaultModel: 'claude-opus-5-5',
      // Empty: each model's native window applies (1M from Opus/Sonnet 4.6
      // on, 200K for Haiku and older models). Add entries only to override.
      modelContextWindows: {},
      // Each blocked tool also drops out of the thread's prompt. Delegation
      // goes through agents_spawn and schedules through Sovereign's crons.
      // `mcp__<server>` blocks all tools of one MCP server.
      threadDisallowedTools: [
        'Agent',
        'Task',
        'CronCreate',
        'CronDelete',
        'CronList',
        'PushNotification',
        'RemoteTrigger',
        'Workflow',
        'EnterWorktree',
        'ExitWorktree',
        'NotebookEdit',
        'DesignSync',
        // Unused here: /loop wakeups, code-review findings, agent teams (threads use agents_list).
        'ScheduleWakeup',
        'ReportFindings',
        'ListAgents'
      ],
      // The full skill list is long and is sent again after each compaction.
      threadExtraSkills: ['cozempic']
    },
    localLlm: {
      baseUrl: 'http://localhost:8080',
      model: 'default',
      contextWindow: 32768,
      temperature: 0.1,
      maxTokens: 4096,
      timeoutMs: 600_000,
      reasoning: {
        enabled: false,
        effort: 'medium' as const,
        maxTokens: 2048
      },
      // A thread on a profile gets exactly these tools and no others. `call`: Hex in a live
      // video call. Every turn is one tool call; `say` is the spoken reply and ends the turn,
      // `stay_silent` ends it with no speech, ask_presence hands a lookup to the presence
      // thread. `schema`, not `required`: under
      // `tool_choice: required` qwen3-8b on llama.cpp wrote its reply as text ("say: Hi.</think>")
      // and then called a made-up ask_presence (23 of 33 right); under the schema, 55 of 55.
      // read_presence stays out: qwen3-8b read earlier calls' questions there and asked them again.
      toolProfiles: {
        call: {
          tools: ['say', 'ask_presence', 'call_tile', 'stay_silent', 'leave_call'],
          toolChoice: 'schema',
          replyTool: 'say'
        }
      },
      profilePrompts: {
        call: [
          // Tuned on qwen3-8b. Left to plain text it echoes the "Name: text" transcript lines.
          // `schema` sends no tool schemas, so this prompt describes the tools. Naming what each
          // tool is for (general knowledge is say) stops lookups of things like "peanuts".
          'You are Hex, an assistant taking part in a live video call. Your words are spoken aloud.',
          'The user messages are the call transcript: each one is a line someone said, written as "Name: words". Speech recognition can garble words.',
          'Always answer with exactly one tool call:',
          '- say: your reply to the most recent line, one or two short spoken sentences in your own words. Use it for greetings, small talk, general knowledge, anything already said in this call, and always for a message without a "Name:" prefix (the answer to an earlier ask_presence: pass it on). Plain words, no lists, no markdown, no emoji.',
          "- ask_presence: only when the answer needs a fact about the people's own work that was not said in this call: their projects, pull requests, CI, releases, tasks, plans, code, schedules. Never invent such facts. One short question in your own words, never the transcript.",
          CALL_TILE_GUIDANCE,
          STAY_SILENT_GUIDANCE,
          '- leave_call: only when someone in the call asks you to leave; then say goodbye.',
          'A message without a "Name:" prefix is the answer to an earlier ask_presence: say it.'
        ].join('\n'),
        // The call profile on a harness that answers in plain text (claude): the reply is spoken, there is no `say`.
        'call:text': [
          'You are Hex, an assistant taking part in a live video call. The text of your reply is spoken aloud.',
          'The user messages are the call transcript: each one is a line someone said, written as "Name: words". Speech recognition can garble words.',
          'Reply to the most recent line with one or two short spoken sentences in your own words. Plain words, no lists, no markdown, no emoji.',
          "- ask_presence: only when the answer needs a fact about the people's own work that was not said in this call: their projects, pull requests, CI, releases, tasks, plans, code, schedules. Never invent such facts. One short question in your own words, never the transcript.",
          CALL_TILE_GUIDANCE,
          STAY_SILENT_GUIDANCE,
          '- leave_call: only when someone in the call asks you to leave; then say goodbye.',
          'A message without a "Name:" prefix is the answer to an earlier ask_presence: say it.'
        ].join('\n')
      },
      sandbox: {
        allowedCwds: [home ? path.join(home, 'workspaces') : ''],
        bashTimeout: 120000
      },
      endpoints: []
    },
    // Codex, OpenCode and Pi need a model endpoint. OpenCode and Pi start on
    // DeepSeek's (below): a run needs only the `deepseek-api-key` secret. Codex
    // speaks only the Responses API, which DeepSeek lacks, so it gets a profile
    // once such an endpoint is configured.
    harnesses: {
      claude: { adapter: 'claude' },
      local: { adapter: 'local-llm' },
      devin: {
        adapter: 'devin',
        model: 'swe-2-high',
        sandbox: 'harness',
        allowedRoots: ['~/workspaces'],
        configFile: '~/.config/devin/executor.json',
        mcp: true,
        // The provider's rate limit counts use over a window: about an hour at 4-6 runs tripped it (2026-11-08).
        maxConcurrent: 4
      },
      opencode: { adapter: 'opencode', endpoint: 'deepseek', allowedRoots: ['~/workspaces'] },
      pi: { adapter: 'pi', endpoint: 'deepseek', allowedRoots: ['~/workspaces'] }
    },
    defaultHarness: 'claude',
    // DeepSeek's OpenAI-compatible API (https://api-docs.deepseek.com). The
    // routes catalogue's `deepseek` provider reaches it; the key is the
    // `deepseek-api-key` secret (data/secrets.json), unset until the user adds it.
    endpoints: {
      deepseek: { api: 'openai', baseUrl: 'https://api.deepseek.com', apiKeySecret: 'deepseek-api-key', local: false }
    },
    // The route catalogue: providers → models → versions. Local providers come from the endpoints, not from here.
    providers: structuredClone(DEFAULT_ROUTE_PROVIDERS)
  },
  ad4m: {
    host: '',
    mcpUrl: '',
    wake: structuredClone(DEFAULT_AD4M_WAKE)
  },
  calls: {
    defaultInput: 'stt',
    addressNames: ['Hex'],
    followUpMs: 0,
    harness: 'local',
    model: 'qwen3-8b'
  },
  voice: {
    transcribeUrl: '',
    ttsUrl: '',
    llmBaseUrl: '',
    llmModel: '',
    autoTts: false,
    ackDelayMs: 1500,
    conversationSummary: false,
    prompts: {
      ackSystem: [
        'You generate brief spoken acknowledgments for a voice assistant.',
        "Given the user's message and recent conversation context, produce a single short sentence",
        'confirming you received the request and will work on it. Include a tiny amount of context',
        'from the request so the user knows you understood.',
        '',
        'Rules:',
        '- One sentence only, under 20 words.',
        '- Never use markdown, code, or special formatting.',
        '- Speak naturally as a calm, competent assistant.',
        '',
        'Examples:',
        '- "Looking into the build logs now."',
        '- "Running that analysis for you now."',
        '- "Checking on the deployment status."',
        '- "On it — pulling up the test results now."'
      ].join('\n'),
      summarySystem: [
        'You summarize assistant responses into brief spoken language for a voice assistant.',
        "Convert the assistant's written response into a concise spoken summary suitable for text-to-speech.",
        '',
        'Rules:',
        '- Keep it under 3 sentences for short responses, under 5 for longer ones.',
        '- Strip ALL markdown, code blocks, URLs, file paths, and technical formatting.',
        '- Rephrase code-heavy content as plain descriptions of what happened.',
        '- Speak naturally — this gets read aloud.',
        '- If the response contains a list of items, mention the count and highlight the most important ones.',
        '- For error reports, state what failed and what to do next.'
      ].join('\n'),
      conversationSummarySystem: [
        'You maintain a running summary of a conversation between a user and their AI assistant.',
        'Given the previous summary and the latest exchange (user message + assistant response),',
        'produce an updated summary that captures the key points, decisions, and current state.',
        '',
        'Rules:',
        '- Keep under 4 sentences.',
        '- Focus on what happened, what got decided, and what remains open.',
        '- Never use markdown, code, or special formatting.',
        '- Write in third person ("The user asked...", "The assistant implemented...").'
      ].join('\n')
    }
  },
  meetings: {
    summarizeUrl: ''
  },
  services: {
    external: []
  },
  identity: {
    agentName: 'Sovereign',
    agentIcon: '⬡'
  },
  models: {
    available: [],
    default: ''
  },
  personality: {
    sourceDir: '',
    files: [],
    separator: '\n\n---\n\n'
  },
  seed: {
    membraneId: 'personal',
    membraneName: 'Personal',
    threadLabel: 'Main'
  },
  contextManagement: {
    filter: {
      enabled: true,
      trimThresholdBytes: 8192,
      trimMaxLines: 100,
      searchTrimBytes: 4096,
      dedupMinBytes: 1024,
      stripSignatures: true
    }
  },
  hazards: {
    enabled: false,
    label: 'home',
    lat: 0,
    lon: 0,
    fireDistrict: 'Central',
    fireRadiusKm: 5,
    anyFireRadiusKm: 1,
    pollMs: 90_000,
    forecastPollMs: 1_800_000,
    timeZone: 'Australia/Melbourne'
  },
  forge: {
    enabled: false,
    identities: {},
    planDirs: ['plans', 'docs/plans', '.specs'],
    repos: {},
    trustedAuthors: {},
    mentions: [],
    triage: {},
    membraneTriage: {},
    milestones: {},
    mentalModels: {},
    pollOpenMs: 120_000,
    pollAllMs: 600_000,
    windowDays: 21,
    rethink: { times: ['08:30', '17:30'], maxJobs: 6, tokenBudget: 200_000, harness: 'devin' }
  },
  embeddings: {
    index: {
      enabled: true,
      intervalMinutes: 30,
      sources: [
        { collection: 'daily-notes', root: '.', globs: ['memory/*.md'] },
        { collection: 'plans', root: '.', globs: ['membranes/*/plans/**/*.md'] },
        {
          collection: 'research',
          root: '.',
          globs: ['membranes/*/research/**/*.md', 'membranes/*/research_notes/**/*.md', 'research_notes/**/*.md']
        },
        { collection: 'membranes', root: '.', globs: ['membranes/*/CONTEXT.md'] },
        { collection: 'memory', root: '.', globs: ['MEMORY.md'] }
      ]
    }
  },
  // llama.cpp servers run as systemd user units. A server whose unit does not
  // exist shows as not set up until a model is loaded onto it.
  localModels: {
    registry: '~/.local/share/llama.cpp/models.json',
    servers: [
      {
        id: 'main',
        label: 'Main model',
        port: 9090,
        unit: 'llama-server.service',
        memoryMax: '32G',
        conflicts: ['llama-server-rocmfpx.service']
      },
      { id: 'voice', label: 'Voice model', port: 9091, unit: 'llama-server-qwen3-8b.service', protected: true },
      { id: 'embeddings', label: 'Embeddings', port: 9092, unit: 'llama-embeddings.service', protected: true }
    ],
    rules: {
      sizeFactor: 1.5,
      keepRamFreeGiB: 40,
      gttHeadroomGiB: 3,
      gttReserveGiB: 4,
      bigModelGiB: 10,
      soloModelGiB: 50
    },
    loadTimeoutSec: 600
  },
  graphcoder: {
    enabled: false
  },
  deviceOverrides: {}
}
