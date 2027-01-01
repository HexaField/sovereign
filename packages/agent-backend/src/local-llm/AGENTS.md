# Local-LLM harness (`packages/agent-backend/src/local-llm/`)

The local-LLM harness runs its own tool loop (`tool-loop.ts`), AI SDK client (`ai-sdk-inference.ts`) and core tools (`tools/index.ts`, schemas in `tools/schemas.ts`) against an OpenAI-compatible local server (llama.cpp, oMLX). Small local models get tool calls wrong often, so the tools forgive what has one reading and never lose output. Keep the tool descriptions in `tools/schemas.ts` short, exact and in step with this file.

## Loop and inference

- **Measures.** Every completion logs `[metrics] completion` (`subagent-completion`): `ttft`, `dur`, `prompt`, `cached`, `completion`, `reasoning`, `finish`, `tools`. Every turn logs `[metrics] turn` (`subagent-turn`): completions, tool rounds, tool calls, `dur` and `end=reply|cap|timeout|abort|error`. Both are kept in `metrics.ts` rings (`recentCompletions`, `recentTurns`). The provider reports a missing cached or reasoning count as 0, so both come from `usage.raw`; absent stays absent.
- **No silent failures.** `streamText` puts an HTTP error in the stream, not in a throw: `complete()` throws it, and an abort throws `AbortError`. 5xx and 429 are retried 3 times with backoff; a 4xx is not. An overflow is `ContextOverflowError`, matched on llama.cpp's text or oMLX's `context_length_exceeded` 400.
- **Budget.** A turn runs up to 200 completions (`DEFAULT_MAX_ITERATIONS`); a reply-tool profile gets 3. The cap is a backstop; the soft limits are in-band notes in tool results: the third identical failing call (same name and arguments) gets "This exact call failed 3 times. Change the arguments or the approach.", and, in a subagent turn, the last tool result of a round gets a time note at 50% and at 80% of the turn's time limit. Neither stops the turn.
- **Time limits.** Each model call: `timeoutMs` (the endpoint's `overrides.timeoutMs`, else the global one; default 10 min), applied by `complete()` in the inference client, which throws an Error named `TimeoutError` (`end=timeout`). A thread turn has no time limit of its own: it runs while it makes progress, up to `DEFAULT_MAX_ITERATIONS`, and chat stops a turn that is silent for 30 min. A subagent turn: `subagentTimeoutMs` (default 30 min, `DEFAULT_SUBAGENT_TIMEOUT_MS`).
- **Endpoint.** `resolveEndpoint(model, cfg, endpointId)`: the endpoint the thread's route names (provider `local:<id>`, through `threadEndpoint`) wins, else the first endpoint that lists the model, else its aliases. So two endpoints can serve the same model id. Each turn makes the session's client again for that endpoint, so a route change takes effect on the next turn. Subagent sessions have no route and match by model.
- **No reasoning as the answer.** A reply with reasoning and no text, or one cut at `length` with no tool call, gets one user-role follow-up asking for a short final answer (not on a reply-tool profile). Reasoning is never shown as the reply.
- **Sampling.** `endpoints[].overrides` takes `topP`, `topK`, `minP`, `presencePenalty`, sent as `top_p`, `top_k`, `min_p`, `presence_penalty` only when set. `reasoning.maxTokens` is sent as `max_reasoning_tokens`.
- **Session state.** Sovereign tools get the session key of their own turn (turns of two sessions run at once). `filesRead` is persisted with the session, so Edit works after a restart.

## The request prefix stays byte-stable

The server caches the prompt's prefix (system text, then tools, then messages, in the Qwen template) and reuses it when the next request starts with the same bytes. So a session only ever appends, except at a compaction. `prefix-stability.test.ts` runs the real AI SDK client over a scripted session and checks every request carries the one before it at its start.

- **Frozen system prompt.** A thread's prompt (personality file, thread context from `resolveSystemPromptAppend`, repo `CONTEXT.md`/`AGENTS.md`, the default prompt) is written at its first turn and kept in the session state (`systemPrompt`, with the parts in `promptSections`). A part that differs at a later turn start reaches the model once, as a `<system-reminder>` block at the head of that turn's user message (`ChatMessage.reminder`, persisted, not shown as the user's text), naming each changed part in full. A session saved before `promptSections` existed writes its prompt once more at its next turn. A tool profile's prompt comes from `profilePrompts` unchanged.
- **Compaction is the one rewrite.** A compaction writes the current parts back into the system prompt (the kept messages lose their reminders), then the summary as a user-role message after it (`isCompactionSummary`; a saved `system` summary loads as a user message). The context strategies (`context-strategies/`: age-decay stubs, dedup, stale reads) run only then, over the kept messages.
- **Notes are user messages.** The harness's notes (`ANNOUNCEMENT_NUDGE`, `FINAL_ANSWER_REQUEST`, `CAP_SYNTHESIS_REQUEST`, the summary) are user-role, and `isHarnessNote` keeps them out of the history log and out of `latestUserIndex`. Templates reject a second system message.
- **Tools only append.** Loaded tools go after the core tools and `ToolSearch`, in load order; nothing reorders or leaves within a session, and the names are persisted (`loadedTools`), so a restart sends the same array. A load still changes the prefix at the end of the tools array: the messages after it are prefilled again.

## Context management

The local-llm backend compacts its own transcript: before a turn (`maybeCompact`), between tool rounds (`onIterationEnd`) and when the server reports an overflow (`onContextOverflow`, planned even under the threshold). All three use `compaction.ts` (`planCompaction`) and one summary call (`summarizeCompaction`).

- **Budget.** `sessionBudget(state)` is the one source: the window is the session's own (`setSessionContextWindow`), else its endpoint's `overrides.contextWindow`, else the global `contextWindow`; the threshold is the endpoint's `overrides.compactThreshold`, else the global `compactThreshold`, else window × 0.75 (a threshold at or over the window is ignored). `resolveEndpoint` carries `compactThreshold`. `getSessionMeta().contextTokens` and the context snapshot metric show the same window.
- **Hysteresis.** A compaction drops the oldest messages until the estimate is at or under the target, half the window (or two thirds of a low threshold), so the context must regrow by about a quarter of the window before the next one. A plan that frees under 5 % of the window does not run. After a compaction the last server count is cleared; the char estimate stands in until the next completion reports one. On a window so small that the system prompt and tool schemas fill the target, a compaction can still run every turn: each one frees a message.
- **The active request stays.** The latest user message (the harness's own note does not count) is never dropped: when the cut passes it, it moves to the front of the kept part, verbatim, right after the summary. Cuts fall on round boundaries (never before a tool result), and before the request only where a user turn starts; the last round always stays. The summary model is told the request, and the header calls the summary background for the latest user message, the one to act on.
- **Summary input.** Over `COMPACT_SUMMARY_INPUT_CHARS` (40k) the transcript keeps the oldest quarter and the newest messages, and marks the middle omitted; tool calls show with their name and arguments. A mid-loop compaction updates the one current summary (prior summary → UPDATE prompt) and puts it in place of the old one, the user message right after the system message; it never keeps a second one.
- **Announced but not done.** After a tool round, a reply with no tool call whose last sentence announces a step (`announcement.ts`: ends on `:`, opens with I'll / Let me / Next up / Now I…, or a bare gerund clause with no finite verb, like "Recording the note.") gets one user-role note, `ANNOUNCEMENT_NUDGE`, and the loop goes on. At most once per turn, never on a reply-tool profile (`nudgeAnnouncedSteps` in `tool-loop.ts`). The note stays in the model's transcript but not in the history log or the rendered history.

## oMLX probe findings (Qwen 35B-A3B, 131,072-token context)

- Prefix cache works: a repeated 6.4k-token prefix went from 0 cached and 716 ms to first token, to 6,369 cached and 139 ms. Prefill is about 9,700 tok/s. `usage` also carries `time_to_first_token`, `prompt_tokens_per_second` and `generation_tokens_per_second`.
- A prompt over the window is a 400 in about 0.3 s: `{"error":{"message":"Prompt is too long: N tokens > 131072 maximum context length","code":"context_length_exceeded"}}`. A huge `max_tokens` is not refused.
- Earlier `<think>` text re-sent in assistant content is in the prompt (it costs tokens) and is cached like the rest.
- `max_reasoning_tokens: 64` gave 59 reasoning tokens and a right answer: consistent with a budget honoured, not proof. `top_p`, `top_k`, `min_p` and `presence_penalty` are accepted.

## MCP tools (`tools/mcp-client.ts`)

- **One set.** A session gets the same MCP set as every harness (`sessionMcpSpecs`, `../mcp/AGENTS.md`): a thread the thread set (Sovereign's tools at `/api/mcp?session=<key>`, so `agents_spawn`, `thread_create`, `skill` and the rest), a subagent the subagent set, a call session (`deps.callSession`) the call set. The role is read at the session's first MCP use and kept. A tool profile gets exactly the tools it names: the call profile keeps its native tools (`say`, `ask_presence`, …), and a profile may name `mcp__` tools too.
- **Names.** `mcp__<server>__<tool>`, as Claude Code names them. Only the core tools, `ToolSearch` and the loaded tools go on the wire. A call to an owned `mcp__` name runs even before its schema is loaded.
- **Turn-start loading.** At the start of each user turn (not on a tool profile, not for a harness note or a tool result) the harness lists the session's MCP tools (a down server is left out, with no error to the model; a listing over 5 s leaves the MCP tools out of that turn, and the next turn has them) and scores the deferred tools against the user's text with BM25 (`tools/bm25.ts`: words of 3+ letters, stop words out, a light stem; a tool's own name words count three times, its server's once). A tool loads when its score is at least `TURN_LOAD_MIN_SCORE` (4, set for a catalogue of dozens of tools: a small one scores lower) and its rank (score × share of the message's terms it holds) at least 0.7 of the best; at most `TURN_LOAD_MAX` (5). A message that opens as a question of what there is ("what tasks are open") also counts as asking for a list. Known slip: a rare word in another tool's name loads it too ("open" brings `browser_open` next to `task_list`).
- **ToolSearch** stays as the fallback (`tools/tool-search.ts`: categories by server prefix and tool name; a server name as the query finds all its tools). Query terms under 3 letters are dropped: "a" and "to" are inside every tool's text.
- **Connections.** Lazy: nothing connects until a session's first user turn lists the tools, or a tool is called. A stdio server runs once per backend process, shared by every session with the same command, args and env (the `code` server's args hold its edit roots, so one per root). An HTTP server connects per session; a subagent's close when its run ends (it takes no more messages). A failed connect is retried after 60 s, not before. A call times out after 10 min.
- **Retry.** Only a call that never ran is retried, once, after a reconnect: a 404 (the server forgot the MCP session) or a client with no connection. A failed fetch is not retried (the socket may have died after the server took the call); a connection cut mid-call fails that call too (the tool may have run). The next call reconnects. `getMcpStatus` / `reconnectMcp` serve the MCP status panel.
- **WebFetch** is native (`tools/web-fetch.ts`).

## Edit (`tools/edit-match.ts`)

- **Match order.** Exact first. Then Unicode folding (curly quotes, the dash family and odd spaces such as NBSP become ASCII; the fold keeps offsets). Then whole-line matching that ignores trailing whitespace (CRLF safe). The first tier with a match wins. Indentation is never relaxed, and similarity matches are never applied.
- **One match.** Without `replace_all`, the tier must find exactly one match. Several give an error with the count and the line numbers that asks for more context or `replace_all`.
- **Real text.** A tier match replaces the file's real span, not the model's `old_string`. A non-exact match into CRLF text writes CRLF. The unicode tier writes `new_string` as given (its straight quotes stay straight).
- **Miss.** The error holds "may already be applied" when `new_string` (20+ chars) is in the file, else the 12 closest numbered lines (line voting with whitespace removed, at least half the non-blank lines must vote), else a note to Read again.
- **Success.** The result names the tier when it was not exact and shows numbered lines around each change (3 lines of context, 3 changes at most).
- **`edits[]`.** Several `{old_string, new_string}` pairs, each matched against the original file. All apply or none do; a miss, several matches or an overlap names `edits[i]`. `replace_all` works with one edit only.

## Large outputs (`tools/spill.ts`)

- Bash output over 10,000 chars (`BASH_SPILL_CHARS`), and any tool result over the loop's 48,000-char model cap (`spillResult` in `ToolLoopDeps`), is saved to `<dataDir>/agent-backend/local-llm-spill/<session key>/`. The model gets 40% head, 60% tail (snapped to line breaks), the elided count and `Full output saved to <path>. Use Grep or Read with offset to see more.`
- Read, Grep, Glob and LS may read the spill dir even when it is outside `sandbox.allowedCwds`; Write, Edit and Bash may not.
- Local-llm sessions have no end event, so the dir is a ring: each save keeps the newest 20 files of that session.
- WebFetch turns an HTML body into text (`tools/html-text.ts`, a small strip; no HTML parser is a runtime dependency) before its 20,000-char cap.

## Tool-call repair (`tool-repair.ts`)

Before a tool runs, the loop repairs the call against the active schema, only where one reading exists:

- The name: exact, a unique case or separator variant (`bash`, `web_fetch`), or an alias from other harnesses (`read_file`, `str_replace`, `shell`) when its target is active.
- The arguments: arguments JSON-encoded twice; `"20"`→20 and `"true"`→true for number and boolean fields; stringified arrays and objects; a number for a string field; case-only enum variants; a key that differs only in case or separators (`filePath`); dropped `null` on optional fields and dropped unknown keys on closed schemas.
- A repaired call's result starts with one line, `[repaired] …`. What no repair fixes (a missing required field, `"soon"` for an integer) does not run: the result is `Error: Invalid arguments for <tool>: … Fix the arguments and call <tool> again.`
- A tool with no schema in the active set is left as it is.

## Plumbing (`tools/index.ts`)

- **Bash** spawns its command detached, as its own process group. A timeout or the turn's abort signal kills the whole group, so grandchildren die too. Bash is not a sandbox: only its cwd is checked.
- **Glob** lists files with `rg --files --hidden --no-require-git` (skips `.gitignore`d files, `.git/`, `node_modules/`), then applies the glob. Without `rg` it walks the tree.
- **Read** refuses a file with a NUL byte in its first 8 KB, and a file over 256 KB unless `offset` or `limit` is given.
