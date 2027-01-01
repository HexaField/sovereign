# Local-LLM harness (`local-llm/`)

The tool loop (`tool-loop.ts`) and the AI SDK client (`ai-sdk-inference.ts`) that drive an OpenAI-compatible local server (llama.cpp, oMLX).

## Loop and inference

- **Measures.** Every completion logs `[metrics] completion` (`subagent-completion`): `ttft`, `dur`, `prompt`, `cached`, `completion`, `reasoning`, `finish`, `tools`. Every turn logs `[metrics] turn` (`subagent-turn`): completions, tool rounds, tool calls, `dur` and `end=reply|cap|timeout|abort|error`. Both are kept in `metrics.ts` rings (`recentCompletions`, `recentTurns`). The provider reports a missing cached or reasoning count as 0, so both come from `usage.raw`; absent stays absent.
- **No silent failures.** `streamText` puts an HTTP error in the stream, not in a throw: `complete()` throws it, and an abort throws `AbortError`. 5xx and 429 are retried 3 times with backoff; a 4xx is not. An overflow is `ContextOverflowError`, matched on llama.cpp's text or oMLX's `context_length_exceeded` 400.
- **Budget.** A turn runs up to 200 completions (`DEFAULT_MAX_ITERATIONS`); a reply-tool profile gets 3. The cap is a backstop; the soft limits are in-band notes in tool results: the third identical failing call (same name and arguments) gets "This exact call failed 3 times. Change the arguments or the approach.", and the last tool result of a round gets a time note at 50% and at 80% of the turn's time limit. Neither stops the turn.
- **Time limit.** A thread turn: `timeoutMs`. A subagent turn: `subagentTimeoutMs` (default 30 min, `DEFAULT_SUBAGENT_TIMEOUT_MS`).
- **No reasoning as the answer.** A reply with reasoning and no text, or one cut at `length` with no tool call, gets one user-role follow-up asking for a short final answer (not on a reply-tool profile). Reasoning is never shown as the reply.
- **Sampling.** `endpoints[].overrides` takes `topP`, `topK`, `minP`, `presencePenalty`, sent as `top_p`, `top_k`, `min_p`, `presence_penalty` only when set. `reasoning.maxTokens` is sent as `max_reasoning_tokens`.
- **Session state.** Sovereign tools get the session key of their own turn (turns of two sessions run at once). `filesRead` is persisted with the session, so Edit works after a restart.

## oMLX probe findings (Qwen 35B-A3B, 131,072-token context)

- Prefix cache works: a repeated 6.4k-token prefix went from 0 cached and 716 ms to first token, to 6,369 cached and 139 ms. Prefill is about 9,700 tok/s. `usage` also carries `time_to_first_token`, `prompt_tokens_per_second` and `generation_tokens_per_second`.
- A prompt over the window is a 400 in about 0.3 s: `{"error":{"message":"Prompt is too long: N tokens > 131072 maximum context length","code":"context_length_exceeded"}}`. A huge `max_tokens` is not refused.
- Earlier `<think>` text re-sent in assistant content is in the prompt (it costs tokens) and is cached like the rest.
- `max_reasoning_tokens: 64` gave 59 reasoning tokens and a right answer: consistent with a budget honoured, not proof. `top_p`, `top_k`, `min_p` and `presence_penalty` are accepted.
