// All wind-tunnel scenarios, in execution order.

import type { Scenario } from '../scenario.js'
import { s1ColdStart } from './s1-cold-start.js'
import { s2ThreadLifecycle } from './s2-thread-lifecycle.js'
import { s3ChatRoundtrip } from './s3-chat-roundtrip.js'
import { s4Presence } from './s4-presence.js'
import { s5ThreadMessaging } from './s5-thread-messaging.js'
import { s6Scheduler } from './s6-scheduler.js'
import { s7WsEvents } from './s7-ws-events.js'
import { s8ConfigMembranes } from './s8-config-membranes.js'
import { s9SessionResume } from './s9-session-resume.js'
import { s10Ad4mWaker } from './s10-ad4m-waker.js'
import { s10bAd4mWakerRouting } from './s10b-ad4m-waker-routing.js'
import { s11ContextFilter } from './s11-context-filter.js'
import { s14LocalLlmBackend } from './s14-local-llm-backend.js'
import { s15SummaryService } from './s15-summary-service.js'
import { s17BackendMixing } from './s17-backend-mixing.js'
import { s18LlmBenchmark } from './s18-llm-benchmark.js'
import { s19PresenceTools } from './s19-presence-tools.js'
import { s21SttRoundtrip } from './s21-stt-roundtrip.js'
import { s22VoiceResponse } from './s22-voice-response.js'
import { s23LocalLlmCompaction } from './s23-local-llm-compaction.js'
import { s24LocalLlmTools } from './s24-local-llm-tools.js'
import { s25LocalLlmRoundtrip } from './s25-local-llm-roundtrip.js'
import { s26SubagentRouting } from './s26-subagent-routing.js'
import { s27EventIsolation } from './s27-event-isolation.js'
import { s28LocalLlmHistory } from './s28-local-llm-history.js'
import { s29ContextStrategies } from './s29-context-strategies.js'
import { s30HistoryArchive } from './s30-history-archive.js'
import { s31SubagentLifecycle } from './s31-subagent-lifecycle.js'
import { s32LiteLlmRoundtrip } from './s32-litellm-roundtrip.js'
import { s33SlashCommands } from './s33-slash-commands.js'
import { s34FileAttachments } from './s34-file-attachments.js'
import { s35PrWatch } from './s35-pr-watch.js'
import { s36EditToolsOverScripts } from './s36-edit-tools-over-scripts.js'
import { s37OneSpeaker } from './s37-one-speaker.js'
import { s38StreamingStt } from './s38-streaming-stt.js'
import { s39OverlappingReplies } from './s39-overlapping-replies.js'
import { s40PttStream } from './s40-ptt-stream.js'
import { s42DeviceFiles } from './s42-device-files.js'
import { s43ForgeGithub } from './s43-forge-github.js'
import { s44TaskPersistence } from './s44-task-persistence.js'
import { s45ForgeWorkGraph } from './s45-forge-work-graph.js'
import { s46ForgeWired } from './s46-forge-wired.js'
import { s47ForgeRethink } from './s47-forge-rethink.js'
import { s48Graphcoder } from './s48-graphcoder.js'
import { s49GraphcoderStructure } from './s49-graphcoder-structure.js'
import { s50SpeechQueue } from './s50-speech-queue.js'
import { s51DeviceVoice } from './s51-device-voice.js'
import { s52SpokenNotifications } from './s52-spoken-notifications.js'
import { s53ThreadOverview } from './s53-thread-overview.js'
import { s54HistoryLargeTranscripts } from './s54-history-large-transcripts.js'
import { s55SessionMetaLargeTranscripts } from './s55-session-meta-large-transcripts.js'
import { s56ForgeOverlay } from './s56-forge-overlay.js'
import { s57TurnSyncLargeTranscripts } from './s57-turn-sync-large-transcripts.js'
import { s58QueueOrder } from './s58-queue-order.js'
import { s59AckAtArrival } from './s59-ack-at-arrival.js'
import { s60ImageGenerate } from './s60-image-generate.js'

export const ALL_SCENARIOS: Scenario[] = [
  s1ColdStart,
  s2ThreadLifecycle,
  s3ChatRoundtrip,
  s4Presence,
  s5ThreadMessaging,
  s6Scheduler,
  s7WsEvents,
  s8ConfigMembranes,
  s9SessionResume,
  // Self-skips unless the ad4m lane is active (docker-compose.ad4m.yml).
  s10Ad4mWaker,
  s10bAd4mWakerRouting,
  // Context management (plans/archive/context-management.md) — self-skip when
  // feature endpoints return 404 (pre-implementation baseline).
  s11ContextFilter,
  // local-llm-backend.md (plans/) — s14 tests the mock's OpenAI-compatible
  // surface directly (no real backend to route through yet); s15 self-skips
  // when the summary service's endpoints return 404 (pre-implementation).
  s14LocalLlmBackend,
  s15SummaryService,
  // Backend mixing (per-thread backend selection). Self-skips when its
  // endpoints return 404.
  s17BackendMixing,
  // LLM benchmark — configurable prompt via SWT_BENCHMARK_PROMPT env var.
  // Self-skips when the variable has no value or local-llm backend absent.
  s18LlmBenchmark,
  // Presence MCP tools — verifies the /api/mcp endpoint advertises all 9
  // presence tools via the MCP protocol and handles a tools/call.
  s19PresenceTools,
  // STT roundtrip — mock transcription → chat message with voice origin → LLM response.
  s21SttRoundtrip,
  // Voice response — TTS ack + summary pipeline + streaming endpoint.
  s22VoiceResponse,
  // Local LLM compaction loop — structured summary, iterative updates,
  // history survival across multiple compactions. Self-skips when
  // local-llm backend not enabled.
  s23LocalLlmCompaction,
  // Local LLM tool routing — Sovereign MCP tools over /api/mcp?session=,
  // deferred MCP schemas found by ToolSearch, core tool execution.
  // Self-skips when local-llm backend not enabled.
  s24LocalLlmTools,
  // Local LLM chat roundtrip — S3 equivalent for local-llm. Verifies
  // fire-and-forget sendMessage (user turn appears promptly), assistant
  // response content, system prompt injection, and idle lifecycle.
  s25LocalLlmRoundtrip,
  // Subagent routing enforcement — system prompt declares routing policy,
  // and a local-llm ToolSearch finds mcp__sovereign__agents_spawn; a
  // claude-code thread's prompt names it. Self-skips when local-llm backend not enabled.
  s26SubagentRouting,
  // Event isolation — local-llm and claude-code threads' SSE/WS events
  // stay isolated. No cross-thread marker leakage. Covers the cross-thread
  // message routing bug. Self-skips when both backends not available.
  s27EventIsolation,
  // History persistence — basic send, multi-turn accumulation, compaction
  // survival, compaction summary visibility, post-compaction growth.
  // Regression for toGenericMessages silently dropping system messages.
  s28LocalLlmHistory,
  // Context strategies — Cozempic-inspired progressive pruning pipeline.
  // Fills context with large messages, verifies pipeline runs (>20 msgs),
  // conversation survives pruning. Self-skips when local-llm not enabled.
  s29ContextStrategies,
  // History archive preservation — full user+assistant history survives
  // context strategies and session recycle. Verifies both local-llm and
  // claude-code backends via the history API. Tests archive defence-in-depth.
  s30HistoryArchive,
  // Subagent lifecycle — spawned/completed events fire for local-llm
  // subagents, cross-backend result notification works. Self-skips when
  // local-llm backend not enabled.
  s31SubagentLifecycle,
  // LiteLLM proxy roundtrip — env injection (ANTHROPIC_BASE_URL → litellm.url)
  // routes claude-code SDK via the proxy. Verifies non-Claude model selection,
  // Anthropic-format requests reach the proxy, full WS event lifecycle.
  // Self-skips unless run with --litellm (SWT_LITELLM_URL env var must be set).
  s32LiteLlmRoundtrip,
  // Slash commands — server endpoints. Verifies the LLM slots proxy shape,
  // /api/ad4m/command input validation, and SSE lastError replay. Proves all
  // server-side components of the slash command picker feature work end-to-end.
  s33SlashCommands,
  // File attachments — regression for handleSend silently dropping the
  // `_attachments` parameter. Verifies that base64-encoded file data sent
  // via POST /api/chat/send travels through the queue sidecar and arrives
  // at the mock LLM as image content blocks.
  s34FileAttachments,
  s35PrWatch,
  s36EditToolsOverScripts,
  s37OneSpeaker,
  s38StreamingStt,
  s39OverlappingReplies,
  s40PttStream,
  s42DeviceFiles,
  // Forge: the GitHub adapter (packages/forges) driven from the runner
  // against the mock GitHub container.
  s43ForgeGithub,
  // Task graph persistence (Forge P0a): tasks, streams, links, views and edges
  // survive a container restart; in the ad4m lane, also an AD4M outage.
  s44TaskPersistence,
  // Forge: the work graph service (/api/forge) against the mock GitHub.
  s45ForgeWorkGraph,
  s46ForgeWired,
  // Forge Loop 2: rethink thread, digest prompt, run reports, forge_* tools.
  s47ForgeRethink,
  // Graphcoder P0: status and stats of an indexed checkout the code index found.
  s48Graphcoder,
  // Graphcoder P1: the structure of a change (symbols, module, reach, tests), then cached.
  s49GraphcoderStructure,
  // The server speech queue at measured voice speeds: latency, no gaps, stop, mute, silent device.
  s50SpeechQueue,
  // One device name, a voice node and tabs: who speaks, and the shared mute.
  s51DeviceVoice,
  // Only user-caused runs are spoken; agent notifications reach a voice node and are spoken.
  s52SpokenNotifications,
  // The thread list: real activity only (also across a restart), live working and subagent state.
  // Restarts the Sovereign container.
  s53ThreadOverview,
  // Large transcripts: history, session-info and sessions/tree never hold /health.
  s54HistoryLargeTranscripts,
  s55SessionMetaLargeTranscripts,
  // Idle Forge cost with overlapping membranes, subagents and PR watches. Restarts the Sovereign container.
  s56ForgeOverlay,
  // Turns on large transcripts: the history log sync after each result never holds /health.
  s57TurnSyncLargeTranscripts,
  // Three queued messages run one at a time: message and reply alternate, on both backends.
  s58QueueOrder,
  s59AckAtArrival,
  // image_generate: a job returns at once, done and failed messages reach the thread, jobs queue. Fake sd-cli, no GPU.
  s60ImageGenerate
]
