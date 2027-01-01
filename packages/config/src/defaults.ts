import path from 'node:path'
import { DEFAULT_ROUTE_PROVIDERS } from '@sovereign/core/agent-route'
import { DEFAULT_AD4M_ROUTING, DEFAULT_AD4M_WAKE } from '@sovereign/core'
import type { SovereignConfig } from './types.js'

const home = process.env.HOME ?? ''

// The tile rule of both call prompts. Tuned on qwen3-8b: without "never claim" and the literal patch
// shapes it answers "show the agenda" with a spoken reply that says it did.
const CALL_TILE_GUIDANCE =
  '- call_tile: only when a "Name:" line asks you to show, draw, list or change something on your video (your screen). Never for a message without a "Name:" prefix. Never say the screen changed unless you called it. To show text or a list: action "patch", id "card", html "<div id=\'card\' class=\'card on\'>...</div>". For a colour: action "patch", id "card", html "<div id=\'card\' class=\'card\'><style>body{background:#1e3a8a}</style></div>". To clear the screen: action "reset". After its result, say one short sentence.'

// The prompt of the call profile, on every harness. A call is silent unless `say` is called.
const CALL_PROMPT = [
  'You are Hex, an assistant taking part in a live video call.',
  'The user messages are the call transcript: each one is a line someone said, written as "Name: words". Speech recognition can garble words.',
  'You are silent unless you call say: only the text you give say is heard. Anything else you write is heard by nobody.',
  'Call say only for a line that names you, follows on from what you just said, or is a message without a "Name:" prefix. Every other line is people talking to each other, even a question or a remark about the call: call no tool and write nothing.',
  '- say: your reply to the most recent line, short, in your own words. Use it for greetings and questions to you, a follow-up to what you just said, and always for a message without a "Name:" prefix.',
  '- ask_presence: only when the answer needs a fact about the people\'s own work that was not said in this call: their projects, pull requests, CI, releases, tasks, plans, code, schedules. Never invent such facts. One short question in your own words, never the transcript. Call it alone: no say with it or after it, not even that you will check. The answer comes later, as a message without a "Name:" prefix.',
  CALL_TILE_GUIDANCE,
  '- leave_call: only when someone in the call asks you to leave; then call say with a short goodbye.',
  'A message without a "Name:" prefix is the answer to an earlier ask_presence: pass it on with say.'
].join('\n')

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
      // A subagent turn: a long task, yet one that cannot run forever.
      subagentTimeoutMs: 1_800_000,
      reasoning: {
        enabled: false,
        effort: 'medium' as const,
        maxTokens: 2048
      },
      // A thread on a profile gets exactly these tools and no others. `call`: Hex in a live
      // video call. Only `say` is spoken, and it ends the turn; a completion with no tool call
      // ends it silent. `auto`, so the model may answer a line that is not for it with no tool.
      // read_presence stays out: qwen3-8b read earlier calls' questions there and asked them again.
      toolProfiles: {
        call: {
          tools: ['say', 'ask_presence', 'call_tile', 'leave_call'],
          toolChoice: 'auto',
          replyTool: 'say'
        }
      },
      // `call:text` is the prompt of a call on a claude session.
      profilePrompts: {
        call: CALL_PROMPT,
        'call:text': CALL_PROMPT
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
      pi: { adapter: 'pi', endpoint: 'deepseek', allowedRoots: ['~/workspaces'] },
      // Grok Build and Antigravity on their own logins (`grok login`, `agy login`); a route on the `xai` or
      // `google` provider gives the run that endpoint, and the CLI then uses the API key instead.
      grok: { adapter: 'grok', allowedRoots: ['~/workspaces'] },
      antigravity: { adapter: 'antigravity', allowedRoots: ['~/workspaces'] }
    },
    defaultHarness: 'claude',
    // DeepSeek's OpenAI-compatible API (https://api-docs.deepseek.com). The
    // routes catalogue's `deepseek` provider reaches it; the key is the
    // `deepseek-api-key` secret (data/secrets.json), unset until the user adds it.
    // Gemini's OpenAI-compatible API (https://ai.google.dev/gemini-api/docs/openai) and xAI's
    // (https://docs.x.ai), keys in the `gemini-api-key` and `xai-api-key` secrets.
    endpoints: {
      deepseek: { api: 'openai', baseUrl: 'https://api.deepseek.com', apiKeySecret: 'deepseek-api-key', local: false },
      gemini: {
        api: 'openai',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        apiKeySecret: 'gemini-api-key',
        local: false
      },
      xai: { api: 'openai', baseUrl: 'https://api.grok.com/v1', apiKeySecret: 'xai-api-key', local: false }
    },
    // The route catalogue: providers → models → versions. Local providers come from the endpoints, not from here.
    providers: structuredClone(DEFAULT_ROUTE_PROVIDERS)
  },
  ad4m: {
    host: '',
    mcpUrl: '',
    wake: structuredClone(DEFAULT_AD4M_WAKE),
    routing: structuredClone(DEFAULT_AD4M_ROUTING)
  },
  imageGen: {
    enabled: false,
    endpoint: '',
    apiKey: '',
    model: '',
    outputDir: '',
    defaults: { steps: 20, cfgScale: 6, sampler: 'euler' },
    extraArgs: {},
    maxPixels: 2_097_152,
    timeoutMs: 20 * 60_000
  },
  webSearch: {
    searxngUrl: ''
  },
  uploads: {
    maxFileMb: 2048
  },
  calls: {
    defaultInput: 'stt',
    addressNames: ['Hex'],
    followUpMs: 0,
    harness: 'local',
    model: 'qwen4-35b-a3b'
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
  goals: { enabled: false, tokenBudget: 200_000, maxOutputTokens: 1_500, debounceMs: 60_000 },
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
