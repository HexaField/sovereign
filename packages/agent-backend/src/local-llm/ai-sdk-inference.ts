// AI SDK-backed inference client for the local-llm backend.
//
// Drop-in replacement for the old createInferenceClient — same external API
// (complete, healthCheck, updateConfig) but uses the Vercel AI SDK
// v7 internally. The tool loop, progressive disclosure, and all downstream
// code remain unchanged. `stream` adds the reply as text deltas, which the
// voice pipeline speaks sentence by sentence.
//
// Uses streamText (not generateText) to keep the TCP connection alive
// during long generations — same keep-alive strategy as the original
// SSE-based client.
//
// Custom fetch layer handles:
//   - chat_template_kwargs injection (reasoning mode control)
//   - ContextOverflowError detection (before AI SDK retries)
//   - Tool parse failure detection (retry without tools)
//   - Transient connection retry with health check

import { randomUUID } from 'node:crypto'
import { streamText, jsonSchema, tool as aiTool } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { ModelMessage, ToolSet } from 'ai'
import { ContextOverflowError } from './inference.js'
import type {
  ChatMessage,
  CompletionResponse,
  InferenceClientConfig,
  ToolCall,
  ToolChoice,
  ToolSchema
} from './inference.js'

const MAX_RETRIES = 3
const BASE_DELAY_MS = 2000

/** Internal error for tool parse failures — caught at complete() to retry
 *  without tools (same as the raw-fetch client's fallback). */
class ToolParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolParseError'
  }
}

// ── Message format conversion ────────────────────────────────────────

/** Extract system messages and convert the rest to AI SDK ModelMessage[].
 *  System messages merge into a single `system` parameter for streamText —
 *  avoids the multi-system-message issue with model templates. */
function toModelMessages(messages: ChatMessage[]): { system: string; core: ModelMessage[] } {
  const systemParts: string[] = []
  const core: ModelMessage[] = []

  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content)
      continue
    }

    if (m.role === 'user') {
      core.push({ role: 'user', content: m.content ?? '' } as ModelMessage)
      continue
    }

    if (m.role === 'assistant') {
      const parts: Array<
        { type: 'text'; text: string } | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
      > = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const tc of m.tool_calls ?? []) {
        let input: unknown = {}
        try {
          input = JSON.parse(tc.function.arguments)
        } catch {
          input = {}
        }
        parts.push({
          type: 'tool-call',
          toolCallId: tc.id,
          toolName: tc.function.name,
          input
        })
      }
      // AI SDK requires non-empty content
      if (parts.length === 0) parts.push({ type: 'text', text: '' })
      core.push({ role: 'assistant', content: parts } as ModelMessage)
      continue
    }

    if (m.role === 'tool') {
      core.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: m.tool_call_id ?? '',
            toolName: m.name ?? '',
            output: { type: 'text' as const, value: m.content ?? '' }
          }
        ]
      } as ModelMessage)
    }
  }

  return { system: systemParts.join('\n\n'), core }
}

// ── Tool schema conversion ───────────────────────────────────────────

/** Convert our OpenAI-shaped ToolSchema[] to AI SDK ToolSet.
 *  Tools have no execute function — the AI SDK returns tool call data
 *  without executing, and our tool loop handles execution. This preserves
 *  progressive disclosure. */
function toAiSdkTools(schemas: ToolSchema[]): ToolSet {
  const tools: ToolSet = {}
  for (const schema of schemas) {
    const fn = schema.function
    tools[fn.name] = aiTool({
      description: fn.description,
      inputSchema: jsonSchema(fn.parameters as any)
      // No execute — client-side tool
    })
  }
  return tools
}

/** The `response_format` schema of `toolChoice: 'schema'`: one branch per tool, `tool` first
 *  (it names the tool), then that tool's own parameters. */
export function toolCallSchema(schemas: ToolSchema[]): Record<string, unknown> {
  return {
    oneOf: schemas.map(({ function: fn }) => {
      const params = fn.parameters as { properties?: Record<string, unknown>; required?: string[] }
      return {
        type: 'object',
        additionalProperties: false,
        required: ['tool', ...(params.required ?? [])],
        properties: { tool: { const: fn.name }, ...params.properties }
      }
    })
  }
}

/** The tool call in a `toolChoice: 'schema'` reply, or undefined when the text is not one. */
export function toolCallFromJson(text: string): ToolCall | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const { tool, ...args } = parsed as Record<string, unknown>
  if (typeof tool !== 'string' || !tool) return undefined
  return { id: randomUUID(), type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }
}

// ── Client factory ───────────────────────────────────────────────────

export function createAiSdkInferenceClient(initialConfig: InferenceClientConfig) {
  const state = { ...initialConfig }

  async function healthCheck(): Promise<boolean> {
    try {
      const url = `${state.baseUrl.replace(/\/+$/, '')}/v1/models`
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
      return res.ok
    } catch {
      return false
    }
  }

  /** Custom fetch that handles reasoning-mode injection, server-specific
   *  errors, and transient connection retries. */
  function createCustomFetch(extraBody?: Record<string, unknown>): typeof globalThis.fetch {
    return async function customFetch(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      // Inject reasoning control fields into the request body.
      // llama.cpp uses chat_template_kwargs as a non-standard field that
      // passes variables directly into the Jinja chat template, controlling
      // whether the model uses chain-of-thought and with what constraints.
      if (init?.body && typeof init.body === 'string') {
        try {
          const body = JSON.parse(init.body)
          // Request usage stats in the final streaming chunk — without this,
          // llama.cpp omits prompt_tokens/completion_tokens and compaction
          // threshold checks fall back to an inaccurate char estimate.
          if (body.stream) {
            body.stream_options = { include_usage: true }
          }
          const { enabled, effort, maxTokens: maxReasoningTokens } = state.reasoning
          body.chat_template_kwargs = {
            enable_thinking: enabled,
            ...(enabled && effort ? { reasoning_effort: effort } : {}),
            ...(enabled && maxReasoningTokens > 0 ? { max_reasoning_tokens: maxReasoningTokens } : {})
          }
          const { topP, topK, minP, presencePenalty } = state.sampling ?? {}
          if (topP !== undefined) body.top_p = topP
          if (topK !== undefined) body.top_k = topK
          if (minP !== undefined) body.min_p = minP
          if (presencePenalty !== undefined) body.presence_penalty = presencePenalty
          Object.assign(body, extraBody)
          init = { ...init, body: JSON.stringify(body) }
        } catch {
          /* non-JSON body — pass through */
        }
      }

      let lastError: unknown
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        if (attempt > 0) {
          const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1)
          console.warn(`[ai-sdk] fetch retry ${attempt}/${MAX_RETRIES} in ${delay}ms...`)
          await new Promise((r) => setTimeout(r, delay))
          // A server that answered (5xx, 429) is up: only a failed connection needs the check.
          const healthy = lastError === undefined || (await healthCheck())
          if (!healthy) {
            console.warn('[ai-sdk] inference server unreachable, aborting retry')
            throw lastError
          }
        }

        try {
          const res = await globalThis.fetch(url, init)

          if (!res.ok) {
            // Read body to check for server-specific errors.
            // Reconstruct the Response for the AI SDK if generic.
            const text = await res.text()

            // llama.cpp, then oMLX (`context_length_exceeded`, "… > 131072 maximum context length").
            if (
              text.includes('exceed_context_size_error') ||
              text.includes('exceeds the available context size') ||
              text.includes('context_length_exceeded') ||
              text.includes('maximum context length')
            ) {
              throw new ContextOverflowError(res.status, text)
            }

            if (text.includes('Failed to parse tool call arguments')) {
              throw new ToolParseError(text)
            }

            // A busy or failing server (5xx, 429): back off and try again.
            if ((res.status >= 500 || res.status === 429) && attempt < MAX_RETRIES) {
              console.warn(`[ai-sdk] HTTP ${res.status} from the inference server: ${text.slice(0, 200)}`)
              lastError = undefined
              continue
            }

            // Reconstruct response so the AI SDK can handle the error
            return new Response(text, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers
            })
          }

          return res
        } catch (err) {
          lastError = err
          // Don't retry our domain-specific errors
          if (err instanceof ContextOverflowError || err instanceof ToolParseError) throw err
          // Only retry transient TCP/connection failures
          const isTransient =
            err instanceof TypeError && /fetch failed|ECONNRESET|ECONNREFUSED|socket hang up/i.test(err.message)
          if (!isTransient || attempt === MAX_RETRIES) throw err
        }
      }
      // Unreachable — loop always throws on final attempt
      throw lastError
    }
  }

  function getProvider(extraBody?: Record<string, unknown>) {
    return createOpenAICompatible({
      name: 'local-llm',
      baseURL: state.baseUrl.replace(/\/+$/, '') + '/v1',
      fetch: createCustomFetch(extraBody)
    })
  }

  /** Send messages and collect the streamed response into a CompletionResponse.
   *  On ToolParseError, retries without tools (the model returns raw text
   *  and our parseToolCallsFromText in tool-loop.ts extracts valid calls).
   *  `timeoutMs` limits the whole call, the retry included: past it, the call
   *  throws an Error named TimeoutError. */
  async function complete(
    messages: ChatMessage[],
    opts?: { tools?: ToolSchema[]; toolChoice?: ToolChoice; signal?: AbortSignal }
  ): Promise<CompletionResponse> {
    const timeoutMs = state.timeoutMs
    const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
    const signal = deadline && opts?.signal ? AbortSignal.any([opts.signal, deadline]) : (deadline ?? opts?.signal)
    const call = { ...opts, signal }
    try {
      return await doStreamAndCollect(messages, call).catch((err) => {
        // Retry without tools — same fallback as the raw-fetch client
        if (err instanceof ToolParseError && call.tools?.length) {
          return doStreamAndCollect(messages, { ...call, tools: undefined })
        }
        throw err
      })
    } catch (err) {
      if (deadline?.aborted && !opts?.signal?.aborted) {
        throw Object.assign(new Error(`Model call timed out after ${timeoutMs! / 1000}s`), { name: 'TimeoutError' })
      }
      throw err
    }
  }

  async function doStreamAndCollect(
    messages: ChatMessage[],
    opts?: { tools?: ToolSchema[]; toolChoice?: ToolChoice; signal?: AbortSignal }
  ): Promise<CompletionResponse> {
    const startedAt = Date.now()
    let firstTokenMs: number | undefined
    const stream = startStream(messages, opts)

    // Collect stream parts — keeps the TCP connection alive during long
    // generations (same keep-alive strategy as the raw SSE client).
    let text = ''
    let reasoning = ''
    const toolCalls: ToolCall[] = []
    let usage:
      | {
          inputTokens?: number
          outputTokens?: number
          totalTokens?: number
          // The server's own usage object. The provider reads a missing cached or reasoning count
          // as 0, so these come from here: absent stays absent.
          raw?: {
            prompt_tokens_details?: { cached_tokens?: number }
            completion_tokens_details?: { reasoning_tokens?: number }
          }
        }
      | undefined
    let finishReason = 'stop'

    for await (const part of stream.fullStream) {
      if (
        firstTokenMs === undefined &&
        (part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-input-start')
      ) {
        firstTokenMs = Date.now() - startedAt
      }
      switch (part.type) {
        // The AI SDK puts a failed request in the stream instead of throwing it.
        case 'error':
          throw part.error instanceof Error ? part.error : new Error(String(part.error))
        case 'abort':
          throw new DOMException('Completion aborted', 'AbortError')
        case 'text-delta':
          text += (part as any).text ?? ''
          break
        case 'reasoning-delta':
          reasoning += (part as any).text ?? ''
          break
        case 'tool-call':
          toolCalls.push({
            id: (part as any).toolCallId ?? '',
            type: 'function',
            function: {
              name: (part as any).toolName ?? '',
              arguments:
                typeof (part as any).input === 'string'
                  ? (part as any).input
                  : JSON.stringify((part as any).input ?? {})
            }
          })
          break
        case 'finish-step':
          usage = (part as any).usage
          finishReason = (part as any).finishReason ?? 'stop'
          break
        case 'finish':
          // Final event — capture usage if finish-step didn't provide it
          if (!usage && (part as any).totalUsage) usage = (part as any).totalUsage
          if ((part as any).finishReason) finishReason = (part as any).finishReason
          break
      }
    }

    // Warn when the server returns thinking/reasoning content even though
    // reasoning.enabled is false. This indicates the server ignores the
    // chat_template_kwargs field (e.g. an older llama.cpp build, ollama,
    // or a non-llama inference server). The model will silently think on
    // every request, consuming context budget and slowing responses.
    if (reasoning && !state.reasoning.enabled) {
      console.warn(
        '[ai-sdk] received reasoning/thinking content but reasoning.enabled is false — ' +
          'the inference server may not support chat_template_kwargs (enable_thinking control). ' +
          'Upgrade llama.cpp to b5000+ or switch to a model without built-in thinking mode.'
      )
    }

    // Reasoning is never the answer: a reply of reasoning alone comes back with no text,
    // and the tool loop asks for a final answer.

    // `schema`: the JSON reply is the tool call. Text that does not parse stays text.
    // A thinking model may put the JSON in its reasoning.
    if (opts?.toolChoice === 'schema' && opts.tools?.length) {
      const call = toolCallFromJson(text || reasoning)
      if (call) {
        toolCalls.push(call)
        text = ''
      }
    }

    const mappedFinishReason: 'stop' | 'tool_calls' | 'length' | null =
      toolCalls.length > 0
        ? 'tool_calls'
        : finishReason === 'stop'
          ? 'stop'
          : finishReason === 'length'
            ? 'length'
            : null

    return {
      id: '',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text || null,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined
          },
          finish_reason: mappedFinishReason
        }
      ],
      model: state.model,
      usage: usage
        ? {
            prompt_tokens: usage.inputTokens ?? 0,
            completion_tokens: usage.outputTokens ?? 0,
            total_tokens: usage.totalTokens ?? 0,
            ...(typeof usage.raw?.prompt_tokens_details?.cached_tokens === 'number'
              ? { cached_prompt_tokens: usage.raw.prompt_tokens_details.cached_tokens }
              : {}),
            ...(typeof usage.raw?.completion_tokens_details?.reasoning_tokens === 'number'
              ? { reasoning_tokens: usage.raw.completion_tokens_details.reasoning_tokens }
              : {})
          }
        : undefined,
      timing: { firstTokenMs, totalMs: Date.now() - startedAt },
      // Reasoning content collected from reasoning-delta events. The tool loop
      // uses this to emit chat.work thinking events and store thinking blocks
      // in the persisted transcript. Empty string coerced to undefined so
      // callers can use a simple truthiness check.
      reasoning: reasoning || undefined
    }
  }

  function startStream(
    messages: ChatMessage[],
    opts?: { tools?: ToolSchema[]; toolChoice?: ToolChoice; signal?: AbortSignal }
  ) {
    const { system, core } = toModelMessages(messages)
    const schemaTools = opts?.toolChoice === 'schema' && opts.tools?.length ? opts.tools : undefined
    const tools = opts?.tools?.length && !schemaTools ? toAiSdkTools(opts.tools) : undefined
    const extraBody = schemaTools
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'tool_call', schema: toolCallSchema(schemaTools) }
          }
        }
      : undefined

    return streamText({
      model: getProvider(extraBody).chatModel(state.model),
      system: system || undefined,
      messages: core,
      tools,
      toolChoice: tools ? (opts?.toolChoice === 'required' ? 'required' : 'auto') : undefined,
      // v7 default stopWhen is isStepCount(1) — single inference call.
      // Our tool loop handles iteration, so the default works perfectly.
      maxRetries: 0, // retries handled in custom fetch
      temperature: state.temperature,
      maxOutputTokens: state.maxTokens,
      abortSignal: opts?.signal
    })
  }

  /** The reply as text deltas, each as it arrives, in the OpenAI chunk shape.
   *  Throws when the request fails or `signal` aborts it. A model that answers
   *  in reasoning content alone yields that once, at the end. */
  async function* stream(
    messages: ChatMessage[],
    opts?: { signal?: AbortSignal }
  ): AsyncGenerator<{ choices: Array<{ delta: { content: string } }> }> {
    let spoke = false
    let reasoning = ''
    for await (const part of startStream(messages, opts).fullStream) {
      if (part.type === 'error') {
        throw part.error instanceof Error ? part.error : new Error(String(part.error))
      }
      if (part.type === 'abort') throw new Error('Completion aborted')
      if (part.type === 'reasoning-delta') reasoning += part.text
      if (part.type === 'text-delta' && part.text) {
        spoke = true
        yield { choices: [{ delta: { content: part.text } }] }
      }
    }
    if (!spoke && reasoning) yield { choices: [{ delta: { content: reasoning } }] }
  }

  function updateConfig(patch: Partial<InferenceClientConfig>): void {
    Object.assign(state, patch)
  }

  return { complete, stream, healthCheck, updateConfig }
}
