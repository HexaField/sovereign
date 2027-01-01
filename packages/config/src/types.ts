// Config Management — Types

import type { RouteCatalogue } from '@sovereign/core/agent-route'
import type { Ad4mRoutingConfig, Ad4mWakeConfig, ForgeMilestone } from '@sovereign/core'

/** A model endpoint a harness profile can talk to. */
export interface ModelEndpoint {
  /** Wire protocol the endpoint speaks. */
  api: 'openai' | 'anthropic'
  /** For example http://studio.example:8080/v1. */
  baseUrl: string
  /** Name of the key in Sovereign's secret store (data/secrets.json); never the key itself. */
  apiKeySecret?: string
  /** True when a request never leaves the user's machines. Only a local
   *  endpoint may run in a private directory (~/.sovereign). */
  local: boolean
}

/** A local-llm tool profile. A plain name list is `{ tools }` with automatic tool choice. */
export interface ToolProfileConfig {
  /** The exact tool names a thread on the profile gets. */
  tools: string[]
  /** `required` sends `tool_choice: "required"`: every completion must call a tool. `schema` forces one
   *  call through a JSON `response_format` whose first field names the tool (the prompt must describe
   *  the tools). Default `auto`. */
  toolChoice?: 'auto' | 'required' | 'schema'
  /** A tool whose `text` argument is the turn's spoken reply: it becomes the assistant message and ends the turn. */
  replyTool?: string
}

/** A named, ready-to-run harness for `agents_spawn`. */
export interface HarnessProfile {
  /** 'claude' runs a Claude Code subagent; 'local-llm' the local backend's; the rest run through the harness runner. */
  adapter: 'claude' | 'local-llm' | 'devin' | 'codex' | 'opencode' | 'pi' | 'grok' | 'antigravity'
  /** The CLI; default the adapter's binary name on PATH, then in ~/.local/bin. */
  bin?: string
  /** Model id the harness passes on. Claude: optional, after the thread's and the global subagent model. */
  model?: string
  /** A `ModelEndpoint` name. Absent: the harness's own login (Devin). */
  endpoint?: string
  /** 'harness': the CLI's own sandbox; 'bwrap': Sovereign wraps the process; 'none'. Default 'bwrap'. */
  sandbox?: 'harness' | 'bwrap' | 'none'
  /** Directories (and everything below them) a run may use as cwd; `~` is the home directory. */
  allowedRoots?: string[]
  /** Give the run Sovereign's subagent MCP servers (codegraph, semble, code, sovereign). Default true. */
  mcp?: boolean
  /** A config file the harness loads instead of the user's (devin: `--config`). */
  configFile?: string
  extraArgs?: string[]
  extraEnv?: Record<string, string>
  /** Wall-clock limit; default `subagentDefaults.timeoutMinutes`, else 4 h. */
  timeoutMinutes?: number
  /**
   * Working runs at once for this profile, across every parent (FIFO queue past
   * the cap: a spawn over it is recorded `queued` and starts when a slot frees).
   * Unset: no cap. Providers whose limit counts use over a window (Devin) want one.
   */
  maxConcurrent?: number
  /** A profile agents_spawn uses instead when this one is at maxConcurrent. Unset: the spawn queues. */
  overflow?: string
}

/** One llama.cpp server run as a systemd user unit (packages/local-models). */
export interface LocalModelServer {
  id: string
  label: string
  /** The port it listens on, on this machine. */
  port: number
  /** The systemd user unit, e.g. `llama-server.service`. */
  unit: string
  /** Shown, and startable, but never stopped or given another model. Default false. */
  protected?: boolean
  /** The unit's MemoryMax, written as a drop-in (MemorySwapMax is always 0). Default `32G`. */
  memoryMax?: string
  /** Units that must not run beside this one (`Conflicts=`). */
  conflicts?: string[]
}

/** The memory checks before a model server starts (packages/local-models/src/rules.ts). */
export interface LocalModelRules {
  /** A model's expected size is its file times this, plus its KV cache. */
  sizeFactor: number
  /** RAM that must stay available after the model's expected size. */
  keepRamFreeGiB: number
  /** The file plus this much GPU memory (GTT)... */
  gttHeadroomGiB: number
  /** ...must fit into the free GTT less this much. */
  gttReserveGiB: number
  /** A model file over this is big: only one server with a big model runs at a time. */
  bigModelGiB: number
  /** A model file over this runs with no other model server beside it. */
  soloModelGiB: number
}

export interface LocalModelsConfig {
  /** llama.cpp model registry (`models.json`). `~/` is the home folder. */
  registry: string
  servers: LocalModelServer[]
  rules: LocalModelRules
  /** How long a server may take to answer after a start or a load. */
  loadTimeoutSec: number
}

export interface SovereignConfig {
  server: {
    port: number
    host: string
    tls: {
      enabled: boolean
    }
    /**
     * Browser origins (`https://name:port`) allowed to call the API and open
     * the WebSocket besides the server's own. Default []: same host only. The
     * request guard (server/src/request-guard.ts) reads it on every request.
     */
    allowedOrigins: string[]
  }
  workspace: {
    /** Default cwd for new Claude Code sessions and file-chip workspace listings. */
    root: string
    /** Filesystem path for the _global org/workspace. Defaults to {dataDir}/orgs/_global at runtime. */
    globalPath: string
  }
  agentBackend: {
    /** Backends to enable on boot. */
    enabled: ('claude-code' | 'local-llm')[]
    /** Backend chosen when a session has no recorded kind. */
    default: 'claude-code' | 'local-llm'
    claudeCode: {
      cwd: string
      agentDir: string
      defaultModel: string
      /**
       * Overrides of model alias → max context window tokens. Drives the
       * usage display. Unlisted models use their
       * native window (1M from Opus/Sonnet 4.6 on, 200K for Haiku and older).
       * Keys match what the SDK accepts (opus, sonnet, haiku, opusplan, or
       * fully-qualified ids).
       */
      modelContextWindows: Record<string, number>
      /** Tools a thread's session may not use: a tool name, or `mcp__<server>`
       *  for all tools of one MCP server (subagents have their own fixed tool
       *  list). Read when a session starts. */
      threadDisallowedTools: string[]
      /** A thread's session lists the skill folders of `<config dir>/skills`
       *  plus these skill names. 'all' turns the filter off: it lists every
       *  skill the CLI finds. Read when a session starts. */
      threadExtraSkills: string[] | 'all'
      /** LiteLLM proxy routing claude-code sessions to non-Anthropic backends. */
      litellm?: {
        url: string
        apiKey?: string
      }
    }
    /** Local LLM backend — connects to any OpenAI-compatible API. */
    localLlm: {
      /** Base URL for the OpenAI-compatible inference server. */
      baseUrl: string
      /** Model identifier sent in chat completion requests. */
      model: string
      /** Maximum context window in tokens. */
      contextWindow: number
      /** Compact when the context grows past this many tokens. Unset: derived from contextWindow. */
      compactThreshold?: number
      /** @deprecated Read by nothing; accepted so a config that still sets it stays valid. */
      toolCallFormat?: string
      /** Sampling temperature. */
      temperature: number
      /** Maximum output tokens per completion. */
      maxTokens: number
      /** Per-completion timeout in ms. Default 600000 (10 min). */
      timeoutMs: number
      /** Time limit of one subagent turn in ms. Default 1800000 (30 min). */
      subagentTimeoutMs?: number
      /**
       * @deprecated Use `reasoning` instead. When set and `reasoning` is absent,
       * the config layer synthesises `reasoning: { enabled: thinking, effort: 'medium', maxTokens: 2048 }`.
       */
      thinking?: boolean
      /** Reasoning/thinking mode configuration. Takes precedence over `thinking`. */
      reasoning?: {
        /** When true, sends enable_thinking: true to the server. */
        enabled: boolean
        /** Effort level (Qwen3: 'low' | 'medium' | 'high'). Only sent when enabled. */
        effort: 'low' | 'medium' | 'high'
        /** Hard cap on reasoning tokens per completion. 0 = no cap. */
        maxTokens: number
      }
      /** Path to a llama.cpp models.json registry supplementing endpoint model lists. */
      modelsRegistry?: string
      /**
       * Tool profiles: profile name → the exact tool names a thread on that profile gets.
       * A thread whose `toolProfile` names one is limited to those tools, enforced in the
       * schemas sent to the model and in the executor. A name with no entry gets no tools.
       */
      toolProfiles: Record<string, string[] | ToolProfileConfig>
      /** System prompt of a thread on a tool profile, by profile name. Replaces the general prompt. */
      profilePrompts: Record<string, string>
      /** Sandbox restrictions for the Bash tool. */
      sandbox: {
        /** Directories where Bash commands may execute. */
        allowedCwds: string[]
        /** Maximum Bash execution time in ms. */
        bashTimeout: number
      }
      /**
       * Named inference endpoints. When empty (the default), a single endpoint
       * is synthesised from the flat `baseUrl`/`model` fields for backward compat.
       * When populated, the backend routes each model request to the endpoint whose
       * `models` array contains it — enabling ROCmFPX, CPU fallback, remote vLLM,
       * etc. without editing the flat fields or restarting the server.
       */
      endpoints: Array<{
        /** Unique identifier used for routing and logging (e.g. "rocmfpx", "cpu"). */
        id: string
        /** Human-readable label shown in the UI model picker. */
        label?: string
        /** Base URL for this endpoint's OpenAI-compatible API. */
        baseUrl: string
        /** Model ids served by this endpoint. Matched against the session model. */
        models: string[]
        /** Default model for new sessions routed to this endpoint. */
        defaultModel?: string
        /** Per-endpoint overrides applied on top of the flat localLlm defaults. */
        overrides?: {
          temperature?: number
          maxTokens?: number
          contextWindow?: number
          compactThreshold?: number
          timeoutMs?: number
          reasoning?: { enabled?: boolean; effort?: string; maxTokens?: number }
          /** Sampling fields, sent as top_p, top_k, min_p and presence_penalty when set. */
          topP?: number
          topK?: number
          minP?: number
          presencePenalty?: number
        }
      }>
    }
    /** Harness profiles `agents_spawn` can run a task in, by name (its `harness`). */
    harnesses: Record<string, HarnessProfile>
    /** Profile a new thread binds to when the request names none. Default 'claude'. */
    defaultHarness?: string
    /** Model endpoints harness profiles point at, by name. */
    endpoints: Record<string, ModelEndpoint>
    /**
     * The agent-route catalogue: provider id → protocol, credential, price and
     * models → versions. A new provider needs only an entry here. The server adds
     * one provider per `localLlm.endpoints` entry and per unlisted endpoint.
     */
    providers: RouteCatalogue
    /** Global defaults for spawned subagents; per-call and per-profile values win. */
    subagentDefaults?: {
      harness?: string
      backend?: string
      model?: string
      timeoutMinutes?: number
    }
  }
  ad4m: {
    /** Empty string means AD4M integration is disabled. */
    host: string
    mcpUrl: string
    /** The text of a mention wake and its preceding messages; read at every wake. */
    wake: Ad4mWakeConfig
    /** Where a mention goes: the thread that wrote in the space, or presence-internal; read at every wake. */
    routing: Ad4mRoutingConfig
  }
  /**
   * Image generation (`image_generate`): one HTTP request per job, one job at a time, to an OpenAI-compatible
   * images endpoint (stable-diffusion.cpp's `sd-server` is the reference). Off by default. The tool is always
   * registered; every call and every job reads this block when it uses it. Nothing here names a machine.
   */
  imageGen: {
    /** A call answers "disabled" when false. Read at each call. */
    enabled: boolean
    /** Base URL of the images server, e.g. `http://127.0.0.1:8790` (a trailing `/v1` is fine). Empty: calls answer that it is unset. */
    endpoint: string
    /** Sent as `Authorization: Bearer <apiKey>` when not empty. */
    apiKey: string
    /** Sent as the request's `model` when not empty. */
    model: string
    /** Where results go: `<outputDir>/<yyyy-mm-dd>/<job id>.png`. Empty: `<data dir>/images`. */
    outputDir: string
    /** Used when a call gives no value: sent as `sample_steps`, `txt_cfg` and `sample_method`. */
    defaults: { steps: number; cfgScale: number; sampler: string }
    /**
     * Free-form stable-diffusion.cpp request fields (`sd_cpp_extra_args`), embedded in the prompt of every job
     * and merged under the job's own seed, steps, cfg scale and sampler. E.g. a Turbo model's fixed schedule:
     * `{"sample_params": {"custom_sigmas": [1, 0.978453, ..., 0]}}`.
     */
    extraArgs: Record<string, unknown>
    /** Largest width x height a call may ask for. */
    maxPixels: number
    /** A job's request is aborted after this long, in milliseconds. */
    timeoutMs: number
  }
  /** Web search (`web_search` on Sovereign's MCP server) for every harness but Claude Code, which has its own WebSearch. */
  webSearch: {
    /** Base URL of a SearXNG instance with the `json` format on, e.g. `http://127.0.0.1:8888`. Empty: the tool is off. Read when a session's tools are listed and at each call. */
    searxngUrl: string
  }
  /** Files attached in the chat input (`POST /api/uploads`, streamed to `<dataDir>/uploads`). */
  uploads: {
    /** Largest file one upload takes, in MiB; a larger one gets a 413 naming it. Read per request. Default 2048 (2 GiB). */
    maxFileMb: number
  }
  /** Call threads (`toolProfile: 'call'`): how lines reach them and when Hex answers. */
  calls: {
    /** Input mode of a call thread created without `listen.mode`: `stt` (a participant posts every line) or `waker` (Sovereign reads the call record in AD4M). Default `stt`. */
    defaultInput: 'stt' | 'waker'
    /** Names that address the agent: a line holding one as a whole word (any case) starts a turn. Default `['Hex']`. */
    addressNames: string[]
    /** Milliseconds after an addressed line in which every line starts a turn. 0 = off. Hex's own replies do not renew it. */
    followUpMs: number
    /** Harness profile (`agentBackend.harnesses`) of a call thread created without `harness`. Default `local`. */
    harness: string
    /** Model of a call thread on `calls.harness` created without `model`. Default `qwen4-35b-a3b`. */
    model: string
  }
  voice: {
    transcribeUrl: string
    ttsUrl: string
    /** Base URL for the lightweight LLM used by ack/summary generation.
     *  Falls back to `agentBackend.localLlm.baseUrl` when empty. */
    llmBaseUrl: string
    /** Model name for the voice LLM. Falls back to `agentBackend.localLlm.model`. */
    llmModel: string
    /** When true, voice-originated messages receive an immediate TTS
     *  acknowledgment and a spoken summary of the assistant response. */
    autoTts: boolean
    /** Milliseconds to delay ack playback — if the real response arrives
     *  before this window, the ack gets cancelled. Default 1500. */
    ackDelayMs: number
    /** When true, the presence gateway thread grows a rolling conversation
     *  summary (via local-llm) after each assistant turn, surfaced as the
     *  header bubble on the client. Every other thread stays untouched. */
    conversationSummary: boolean
    /** System prompts for voice pipelines. Each defaults to a generic
     *  personality-free version — override in config.json to inject
     *  identity-specific language (name, address style, constraints). */
    prompts: {
      /** System prompt for voice acknowledgment generation. */
      ackSystem: string
      /** System prompt for spoken response summary generation. */
      summarySystem: string
      /** System prompt for rolling conversation summary generation. */
      conversationSummarySystem: string
    }
  }
  /**
   * Adjacent LAN/tailnet services (e.g. AD4M dapp launcher, WE web launcher)
   * that Sovereign should surface in the Service Health dropdown. Each entry
   * is polled server-side via `healthUrl`; the browser constructs the outward
   * URL as `http://{window.location.hostname}:{port}{path}` for the "open in
   * new tab" button. Plain HTTP — these live behind Tailscale, not TLS.
   */
  services: {
    external: Array<{
      name: string
      label?: string
      healthUrl: string
      port: number
      path?: string
    }>
  }
  identity: {
    agentName: string
    agentIcon: string
  }
  models: {
    /** Optional curated list shown in the system view. Empty array = no curation. */
    available: string[]
    /** Optional default model identifier; empty string means "use backend default". */
    default: string
  }
  /**
   * Personality compiler — assembles `~/.claude/CLAUDE.md` (the user-global
   * Claude Code system prompt) by concatenating per-concern Markdown source
   * files in the order declared here. Output is an exact concatenation:
   * `files.map(read).join(separator)`.
   *
   * Compiler is a no-op when `files` is empty.
   */
  personality: {
    /** Directory holding the source `.md` files. Empty string falls back to {workspace.root}. */
    sourceDir: string
    /** Source files in assembly order. CLAUDE.md is refused (it's the output target). */
    files: string[]
    /** String inserted between concatenated source bodies. */
    separator: string
  }
  /**
   * First-boot seed. The runtime makes NO standing assumptions about which
   * threads or membranes exist — these values describe the single default
   * membrane + thread created on a fresh install so the UI is usable out of
   * the box. Set any field to an empty string to opt out of that piece.
   *
   * - `membraneId`/`membraneName`: a default membrane is auto-created on boot
   *   if `membraneId` is non-empty and no membrane with that id exists yet.
   *   Empty `membraneId` ⇒ no membrane is created and the seed thread is left
   *   unassigned.
   * - `threadLabel`: a single thread with this label is created only when the
   *   thread registry is completely empty. Empty ⇒ no thread is seeded.
   */
  seed: {
    membraneId: string
    membraneName: string
    threadLabel: string
  }
  /**
   * Context management — the Layer 1 tool-output filter. The session
   * recycle (Layer 2) and the scheduled cleanup sweep (Layer 3) are retired.
   * See plans/archive/context-management.md for the original design.
   */
  contextManagement: {
    /** Layer 1: real-time PostToolUse hook trims/deduplicates tool results. */
    filter: {
      enabled: boolean
      /** Tool results above this byte count get trimmed. File reads and dumps keep their head up to it; other output keeps head + tail. */
      trimThresholdBytes: number
      /** Maximum lines kept when head + tail trimming. */
      trimMaxLines: number
      /** Search results (Grep, grep, rg) keep their head up to this byte count. */
      searchTrimBytes: number
      /** Content blocks at or above this size participate in dedup. */
      dedupMinBytes: number
      /** Strip model signature blocks from tool outputs. */
      stripSignatures: boolean
    }
    /** @deprecated The session recycle is retired; read by nothing. Accepted so a config that still sets it stays valid. */
    recycle?: {
      enabled?: boolean
      thresholdPercent?: number
      minIntervalMs?: number
      prescription?: string
      skipDuringSubagents?: boolean
      regrowPercent?: number
      minReclaimPercent?: number
      coldThresholdPercent?: number
    }
    /** @deprecated The scheduled cleanup sweep is retired; read by nothing. Accepted so a config that still sets it stays valid. */
    cleanup?: {
      enabled?: boolean
      maxSessionSizeMB?: number
      schedule?: string
    }
  }
  /**
   * Hazard monitor (Victoria): VicEmergency warnings/incidents and CFA fire
   * bans and danger ratings for one property. Messages the presence thread
   * only when something needs attention (server/src/hazards/rules.ts).
   */
  hazards: {
    enabled: boolean
    /** Name used in alerts, e.g. "home". */
    label: string
    lat: number
    lon: number
    /** CFA fire district as the CFA feed names it, e.g. "Central". */
    fireDistrict: string
    /** Uncontrolled vegetation fires within this distance alert. */
    fireRadiusKm: number
    /** Any uncontrolled fire within this distance alerts. */
    anyFireRadiusKm: number
    /** VicEmergency poll interval. */
    pollMs: number
    /** CFA forecast poll interval. */
    forecastPollMs: number
    /** Time zone for "today" and "tomorrow". */
    timeZone: string
  }
  /**
   * Forge (packages/work-graph): the work graph per membrane. Repos come from
   * each membrane's projects (plus `repos`), never from code.
   */
  forge: {
    enabled: boolean
    /** The login Forge acts as per forge (assignee writes). Unset: the adapter's own account. */
    identities: { github?: string }
    /** Plan dirs: absolute = every membrane; relative = under each membrane content dir, org and project. */
    planDirs: string[]
    /** Extra repos per membrane id ("owner/name" or "host/owner/name"). */
    repos: Record<string, string[]>
    /**
     * Forge logins whose PRs and issues enter the Forge, per membrane id; `"*"`
     * serves every membrane without its own list. Case-insensitive. No list
     * for a membrane: every author passes.
     */
    trustedAuthors: Record<string, string[]>
    /** Words besides "@<identity>" that make a comment needs-agent. */
    mentions: string[]
    /**
     * Loop 1 triage verdict per event type, over the built-in table: `info`,
     * `needs-agent`, `owned` (needs-agent only when the item has an owner
     * thread, else info) or `model` (leave it to the classifier). Read per event.
     */
    triage: Record<string, 'info' | 'needs-agent' | 'owned' | 'model'>
    /** The same per membrane id; beats `triage` for that membrane. */
    membraneTriage: Record<string, Record<string, 'info' | 'needs-agent' | 'owned' | 'model'>>
    /**
     * The membrane's milestones in time order: the canvas draws one region per milestone, left to right.
     * None for a membrane: one region "Open work". Read per request.
     */
    milestones: Record<string, ForgeMilestone[]>
    /**
     * The mental-model folders per membrane id: `path` inside the repo's local checkout, read at `ref`
     * (`git show`, no checkout switch). Read per request.
     */
    mentalModels: Record<string, Array<{ repo: string; path: string; ref: string }>>
    /** Open-items refresh interval. */
    pollOpenMs: number
    /** Everything-updated refresh interval (also re-reads branches). */
    pollAllMs: number
    /** Default past window in days. */
    windowDays: number
    /** GitHub REST base for github.com repos (a mock in the wind tunnel). */
    githubApiUrl?: string
    /** GitHub token; unset: GITHUB_TOKEN, GH_TOKEN, then `gh auth token`. */
    githubToken?: string
    /**
     * Loop 1's decision-model tier: llama.cpp's `POST <url>/v1/systemone`.
     * Unset: events the rules cannot place go to Loop 2 (needs-agent).
     */
    classifier?: {
      /** Server base URL, e.g. http://127.0.0.1:8080 (no /v1/systemone). */
      url: string
      /** `model` for a llama-server in router mode. */
      model?: string
      /** Per-request timeout; default 5000. */
      timeoutMs?: number
    }
    /** Loop 2 (agent rethink) limits and times. */
    rethink: {
      /** Local "HH:MM" times. */
      times: string[]
      maxJobs: number
      tokenBudget: number
      /**
       * The harness profile (agentBackend.harnesses, one that runs threads) a membrane's
       * forge-rethink thread runs on. Default `devin`.
       */
      harness?: string
      /**
       * @deprecated Read by nothing; accepted so a config that still sets it stays valid. Rethink runs only
       * in the membrane's own `forge-rethink` thread, never in a chat thread.
       */
      threads?: Record<string, string>
      /**
       * Markdown file replacing the rethink prompt's Jobs section, per membrane
       * id; `"*"` serves every membrane without its own. Read on every run;
       * `{issueSearch}` stands for the issue search command. Unset or
       * unreadable: the default shipped in packages/work-graph/prompts.
       */
      jobsFile?: Record<string, string>
    }
  }
  /** The goal-state feed (packages/work-graph, goal-service.ts). */
  goals: {
    /** Run the goal feed. Off: no goal service is built, and the stored items stay inert. */
    enabled: boolean
    /**
     * Tokens one goal-state run (one membrane pass) may use: each model call's prompt and reply. A call that would
     * pass it does not start. The one cap on model use; there is no cap on the number of runs.
     */
    tokenBudget: number
    /** The most tokens one model reply may use. */
    maxOutputTokens: number
    /** Quiet time in ms after a change before a membrane's goals are looked at. Changes inside it count once. */
    debounceMs: number
    /**
     * The model that assesses goals of a private membrane. `endpoint` names an `agentBackend.endpoints` entry, which
     * must be `local: true`. Unset: private membranes get no assessment. There is no cloud route for them.
     */
    localModel?: { endpoint: string; model: string }
    /** The model for shared and public membranes. Any `agentBackend.endpoints` entry. Unset: `localModel`. */
    sharedModel?: { endpoint: string; model: string }
    /** Markdown file that replaces the shipped goal-state prompt. Read on every run. */
    promptFile?: string
  }
  /** Local model servers the UI turns on and off and loads (packages/local-models). */
  localModels: LocalModelsConfig
  /** Local semantic index over the user's notes (packages/embeddings). */
  embeddings: {
    index: {
      /** Run the background indexer inside the server. */
      enabled: boolean
      /** Minutes between runs; the first run follows boot by a minute. */
      intervalMinutes: number
      /** Files to index. A file is indexed once; the first source that matches it owns it. */
      sources: Array<{
        /** Collection the matched files go into. */
        collection: string
        /** Directory the globs are relative to; a relative path is relative to the config dir. */
        root: string
        /** Glob patterns relative to `root`. */
        globs: string[]
      }>
    }
  }
  /**
   * Graphcoder (packages/graphcoder-*): code structure of every indexed
   * checkout. Read at boot: the router mounts only when enabled.
   */
  graphcoder: {
    enabled: boolean
  }
  /** Per-device overrides keyed by device id — labels, SSH aliases, watched services. */
  deviceOverrides: Record<
    string,
    {
      label?: string
      sshHost?: string
      osHint?: string
      watchServices?: string[]
    }
  >
}

export interface ConfigChange {
  timestamp: string
  path: string
  oldValue: unknown
  newValue: unknown
  source: 'api' | 'file' | 'env' | 'startup'
}

export interface ConfigStore {
  get<T = unknown>(path?: string): T
  set(path: string, value: unknown): void
  patch(partial: Record<string, unknown>): void
  /** Public-only subset of config — safe to return to unauthenticated clients. */
  getPublic(): { identity: SovereignConfig['identity']; models: SovereignConfig['models'] }
  getSchema(): object
  getHistory(opts?: { limit?: number; offset?: number }): ConfigChange[]
  exportConfig(): SovereignConfig
  importConfig(config: unknown): void
  onChange(path: string, handler: (change: ConfigChange) => void): () => void
  /** Read a secret by dot-path. Returns empty string if unset. */
  getSecret(path: string): string
  /** Write a secret. Empty string clears it. */
  setSecret(path: string, value: string): void
  status(): import('@sovereign/core').ModuleStatus
}
