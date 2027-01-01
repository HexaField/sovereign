import { describe, it, expect, vi } from 'vitest'
import { CAP_SYNTHESIS_REQUEST, runToolLoop, type ChatMessage, type ToolLoopDeps } from './tool-loop.js'
import { ContextOverflowError, type CompletionResponse } from './inference.js'
import { ANNOUNCEMENT_NUDGE } from './announcement.js'
import { CORE_TOOL_SCHEMAS } from './tools/schemas.js'

function response(
  message: { content: string | null; tool_calls?: CompletionResponse['choices'][number]['message']['tool_calls'] },
  finishReason: 'stop' | 'tool_calls' | 'length' = message.tool_calls?.length ? 'tool_calls' : 'stop',
  reasoning?: string
): CompletionResponse {
  return {
    id: 'resp',
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }],
    reasoning
  }
}

function baseDeps(overrides: Partial<ToolLoopDeps> = {}): ToolLoopDeps {
  return {
    complete: vi.fn(),
    executeTool: vi.fn(),
    emit: vi.fn(),
    toolSchemas: [],
    ...overrides
  }
}

function userMsg(text: string): ChatMessage {
  return { role: 'user', content: text, timestamp: Date.now() }
}

describe('runToolLoop', () => {
  it('terminates in one round when the model returns no tool calls', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: 'Hello there.' }))
    const deps = baseDeps({ complete })
    const messages = [userMsg('hi')]

    const result = await runToolLoop('sess', messages, deps)

    expect(complete).toHaveBeenCalledTimes(1)
    expect(result.finalContent).toBe('Hello there.')
    expect(result.toolCallCount).toBe(0)
    expect(messages).toHaveLength(2) // user + assistant
    expect(messages[1]).toMatchObject({ role: 'assistant', content: 'Hello there.' })
  })

  it('executes a tool call, feeds the result back, and completes on the second round', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/tmp/x"}' } }
          ]
        })
      )
      .mockResolvedValueOnce(response({ content: 'The file says hi.' }))
    const executeTool = vi.fn().mockResolvedValue({ content: 'file contents' })
    const emit = vi.fn()
    const deps = baseDeps({ complete, executeTool, emit })
    const messages = [userMsg('read /tmp/x')]

    const result = await runToolLoop('sess', messages, deps)

    expect(complete).toHaveBeenCalledTimes(2)
    expect(executeTool).toHaveBeenCalledWith('Read', { file_path: '/tmp/x' })
    expect(result.toolCallCount).toBe(1)
    expect(result.finalContent).toBe('The file says hi.')

    // messages: user, assistant(tool_calls), tool(result), assistant(final)
    expect(messages).toHaveLength(4)
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', content: 'file contents' })

    const emittedTypes = emit.mock.calls.map((c) => [c[0], (c[1] as { work?: { type?: string } }).work?.type])
    expect(emittedTypes).toContainEqual(['chat.work', 'tool_call'])
    expect(emittedTypes).toContainEqual(['chat.work', 'tool_result'])
    expect(emittedTypes).toContainEqual(['chat.stream', undefined])
  })

  it('executes a tool call even when finish_reason says "stop" (lenient cross-server handling)', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(
        response(
          {
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'LS', arguments: '{}' } }]
          },
          'stop' // several llama.cpp/ollama builds mis-set this even when tool_calls is present
        )
      )
      .mockResolvedValueOnce(response({ content: 'done' }))
    const executeTool = vi.fn().mockResolvedValue({ content: 'listing' })
    const deps = baseDeps({ complete, executeTool })

    const result = await runToolLoop('sess', [userMsg('ls')], deps)

    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(result.toolCallCount).toBe(1)
  })

  it('surfaces malformed tool-call JSON as a tool error instead of throwing', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{not valid json' } }]
        })
      )
      .mockResolvedValueOnce(response({ content: 'recovered' }))
    const executeTool = vi.fn()
    const deps = baseDeps({ complete, executeTool })
    const messages = [userMsg('hi')]

    const result = await runToolLoop('sess', messages, deps)

    expect(executeTool).not.toHaveBeenCalled()
    expect(result.toolCallCount).toBe(1)
    const toolMsg = messages.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toMatch(/Failed to parse tool arguments/)
  })

  it('assigns a fallback id when the server omits tool_call.id', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          content: null,
          tool_calls: [{ id: '', type: 'function', function: { name: 'LS', arguments: '{}' } }]
        })
      )
      .mockResolvedValueOnce(response({ content: 'done' }))
    const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
    const messages = [userMsg('hi')]

    await runToolLoop('sess', messages, baseDeps({ complete, executeTool }))

    const assistantWithCall = messages.find((m) => m.role === 'assistant' && m.tool_calls?.length)
    const toolResult = messages.find((m) => m.role === 'tool')
    expect(assistantWithCall?.tool_calls?.[0].id).toBeTruthy()
    expect(toolResult?.tool_call_id).toBe(assistantWithCall?.tool_calls?.[0].id)
  })

  it('stops after maxIterations, emits chat.error, and forces a synthesis call', async () => {
    // Loop calls + synthesis call
    const toolCallResp = response({
      content: null,
      tool_calls: [{ id: 'loop', type: 'function', function: { name: 'LS', arguments: '{}' } }]
    })
    const synthResp = response({ content: 'Here is what I did.' })
    const complete = vi
      .fn()
      .mockResolvedValueOnce(toolCallResp)
      .mockResolvedValueOnce(toolCallResp)
      .mockResolvedValueOnce(toolCallResp)
      .mockResolvedValueOnce(synthResp) // forced synthesis
    const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
    const emit = vi.fn()
    const deps = baseDeps({ complete, executeTool, emit, maxIterations: 3 })

    const result = await runToolLoop('sess', [userMsg('loop forever')], deps)

    // 3 loop iterations + 1 synthesis
    expect(complete).toHaveBeenCalledTimes(4)
    // The synthesis becomes finalContent
    expect(result.finalContent).toBe('Here is what I did.')
    // The request for it is a user-role harness note: a system message there would be a second
    // system message, which the chat templates reject.
    const synthesisRequest = (complete.mock.calls[3][0] as Array<{ role: string; content: string }>).filter(
      (m) => m.content === CAP_SYNTHESIS_REQUEST
    )
    expect(synthesisRequest).toEqual([expect.objectContaining({ role: 'user' })])
    // Error still emitted so the caller knows the loop hit its cap
    const errorCalls = emit.mock.calls.filter((c) => c[0] === 'chat.error')
    expect(errorCalls).toHaveLength(1)
    expect((errorCalls[0][1] as { error: string }).error).toMatch(/maximum of 3 iterations/)
  })

  it('throws AbortError immediately when the signal is already aborted', async () => {
    const complete = vi.fn()
    const controller = new AbortController()
    controller.abort()

    await expect(runToolLoop('sess', [userMsg('hi')], baseDeps({ complete }), controller.signal)).rejects.toMatchObject(
      {
        name: 'AbortError'
      }
    )
    expect(complete).not.toHaveBeenCalled()
  })

  it('does not emit chat.stream for an empty/null content round', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: null }))
    const emit = vi.fn()
    await runToolLoop('sess', [userMsg('hi')], baseDeps({ complete, emit }))
    expect(emit.mock.calls.some((c) => c[0] === 'chat.stream')).toBe(false)
  })

  it('catches ContextOverflowError, calls onContextOverflow, and retries', async () => {
    // First call: overflow. After compaction: success.
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new ContextOverflowError(400, 'exceeds the available context size'))
      .mockResolvedValueOnce(response({ content: 'Done after compaction.' }))
    const onContextOverflow = vi.fn().mockResolvedValue(true)
    const emit = vi.fn()
    const deps = baseDeps({ complete, emit, onContextOverflow })
    const messages = [userMsg('do something big')]

    const result = await runToolLoop('sess', messages, deps)

    expect(onContextOverflow).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(2) // overflow + retry
    expect(result.finalContent).toBe('Done after compaction.')
  })

  it('re-throws ContextOverflowError when onContextOverflow returns false', async () => {
    const complete = vi.fn().mockRejectedValue(new ContextOverflowError(400, 'exceeds the available context size'))
    const onContextOverflow = vi.fn().mockResolvedValue(false)
    const deps = baseDeps({ complete, onContextOverflow })

    await expect(runToolLoop('sess', [userMsg('overflow')], deps)).rejects.toThrow(ContextOverflowError)
    expect(onContextOverflow).toHaveBeenCalledTimes(1)
  })

  it('re-throws ContextOverflowError when no onContextOverflow handler exists', async () => {
    const complete = vi.fn().mockRejectedValue(new ContextOverflowError(400, 'exceeds the available context size'))
    const deps = baseDeps({ complete })

    await expect(runToolLoop('sess', [userMsg('overflow')], deps)).rejects.toThrow(ContextOverflowError)
  })

  // ── Thinking / reasoning ────────────────────────────────────────────

  it('emits chat.work thinking event when response has reasoning content', async () => {
    const complete = vi
      .fn()
      .mockResolvedValue(response({ content: 'My answer.' }, 'stop', 'I thought about it carefully.'))
    const emit = vi.fn()
    const deps = baseDeps({ complete, emit })

    await runToolLoop('sess', [userMsg('think about something')], deps)

    const thinkingEvents = emit.mock.calls.filter(
      (c) => c[0] === 'chat.work' && (c[1] as any).work?.type === 'thinking'
    )
    expect(thinkingEvents).toHaveLength(1)
    expect((thinkingEvents[0][1] as any).work.output).toBe('I thought about it carefully.')
  })

  it('stores reasoning in the assistant ChatMessage for history reconstruction', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: 'Done.' }, 'stop', 'My reasoning block.'))
    const deps = baseDeps({ complete })
    const messages = [userMsg('hi')]

    await runToolLoop('sess', messages, deps)

    const assistantMsg = messages.find((m) => m.role === 'assistant')
    expect(assistantMsg?.reasoning).toBe('My reasoning block.')
  })

  it('calls onThinking callback with the reasoning content', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: 'Answer.' }, 'stop', 'Reasoning here.'))
    const onThinking = vi.fn()
    const deps = baseDeps({ complete, onThinking })

    await runToolLoop('sess', [userMsg('think')], deps)

    expect(onThinking).toHaveBeenCalledTimes(1)
    expect(onThinking).toHaveBeenCalledWith('Reasoning here.')
  })

  it('does not emit thinking event when reasoning is absent', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: 'No thinking.' }))
    const emit = vi.fn()
    await runToolLoop('sess', [userMsg('plain')], baseDeps({ complete, emit }))

    const thinkingEvents = emit.mock.calls.filter(
      (c) => c[0] === 'chat.work' && (c[1] as any).work?.type === 'thinking'
    )
    expect(thinkingEvents).toHaveLength(0)
  })

  it('extracts embedded <think> blocks from content text', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: '<think>embedded thinking</think>Clean answer.' }))
    const emit = vi.fn()
    const onThinking = vi.fn()
    const deps = baseDeps({ complete, emit, onThinking })
    const messages = [userMsg('hi')]

    const result = await runToolLoop('sess', messages, deps)

    // The clean text (without <think> block) becomes finalContent
    expect(result.finalContent).toBe('Clean answer.')

    // Thinking event emitted for the extracted block
    const thinkingEvents = emit.mock.calls.filter(
      (c) => c[0] === 'chat.work' && (c[1] as any).work?.type === 'thinking'
    )
    expect(thinkingEvents).toHaveLength(1)
    expect((thinkingEvents[0][1] as any).work.output).toBe('embedded thinking')

    // onThinking called
    expect(onThinking).toHaveBeenCalledWith('embedded thinking')
  })

  it('combines API reasoning and embedded <think> blocks', async () => {
    const complete = vi
      .fn()
      .mockResolvedValue(response({ content: '<think>embedded</think>Answer.' }, 'stop', 'api reasoning'))
    const onThinking = vi.fn()
    const deps = baseDeps({ complete, onThinking })

    await runToolLoop('sess', [userMsg('hi')], deps)

    // Both sources combined into one onThinking call
    expect(onThinking).toHaveBeenCalledTimes(1)
    const [calledWith] = onThinking.mock.calls[0]
    expect(calledWith).toContain('api reasoning')
    expect(calledWith).toContain('embedded')
  })

  it('does not emit chat.stream for thinking content embedded in <think> tags', async () => {
    const complete = vi.fn().mockResolvedValue(
      response({ content: '<think>thinking...</think>' }) // only thinking, no answer
    )
    const emit = vi.fn()
    await runToolLoop('sess', [userMsg('hi')], baseDeps({ complete, emit }))

    // No chat.stream since after stripping <think> tags there's no content
    expect(emit.mock.calls.some((c) => c[0] === 'chat.stream')).toBe(false)
  })

  // ── Progressive tool disclosure ────────────────────────────────────

  it('uses getActiveSchemas when provided instead of static toolSchemas', async () => {
    const staticSchema = { type: 'function' as const, function: { name: 'Static', description: '', parameters: {} } }
    const dynamicSchema = { type: 'function' as const, function: { name: 'Dynamic', description: '', parameters: {} } }
    const complete = vi.fn().mockResolvedValue(response({ content: 'ok' }))
    const getActiveSchemas = vi.fn().mockReturnValue([dynamicSchema])
    const deps = baseDeps({ complete, toolSchemas: [staticSchema], getActiveSchemas })

    await runToolLoop('sess', [userMsg('hi')], deps)

    expect(getActiveSchemas).toHaveBeenCalled()
    const callArgs = complete.mock.calls[0][1]
    expect(callArgs.tools).toEqual([dynamicSchema])
    expect(callArgs.tools).not.toContainEqual(staticSchema)
  })
})

describe('runToolLoop: announced but not done', () => {
  const bashCall = (id: string) =>
    response({
      content: null,
      tool_calls: [{ id, type: 'function', function: { name: 'Bash', arguments: '{"command":"true"}' } }]
    })

  it('after a tool round, a reply that announces a step gets one note and the loop goes on', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(bashCall('c1'))
      .mockResolvedValueOnce(response({ content: 'The review found nothing. Committing:' }))
      .mockResolvedValueOnce(bashCall('c2'))
      .mockResolvedValueOnce(response({ content: 'Committed as abc123.' }))
    const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
    const messages = [userMsg('fix it')]
    const result = await runToolLoop('s', messages, baseDeps({ complete, executeTool, nudgeAnnouncedSteps: true }))

    expect(complete).toHaveBeenCalledTimes(4)
    expect(result.finalContent).toBe('Committed as abc123.')
    const notes = messages.filter((m) => m.role === 'user' && m.content === ANNOUNCEMENT_NUDGE)
    expect(notes).toHaveLength(1)
    // The note follows the announcing reply, so the model sees its own line and then the note.
    const at = messages.findIndex((m) => m.content === ANNOUNCEMENT_NUDGE)
    expect(messages[at - 1]).toMatchObject({ role: 'assistant', content: 'The review found nothing. Committing:' })
  })

  it('sends the note at most once per turn', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(bashCall('c1'))
      .mockResolvedValueOnce(response({ content: 'Next up is the daily note — appending today’s work.' }))
      .mockResolvedValueOnce(response({ content: 'Let me append it now.' }))
    const messages = [userMsg('go')]
    const result = await runToolLoop(
      's',
      messages,
      baseDeps({ complete, executeTool: vi.fn().mockResolvedValue({ content: 'ok' }), nudgeAnnouncedSteps: true })
    )
    expect(complete).toHaveBeenCalledTimes(3)
    expect(result.finalContent).toBe('Let me append it now.')
    expect(messages.filter((m) => m.content === ANNOUNCEMENT_NUDGE)).toHaveLength(1)
  })

  it('no note before any tool round, for a report, when off, or on a reply-tool profile', async () => {
    const run = async (deps: Partial<ToolLoopDeps>, replies: CompletionResponse[]) => {
      const complete = vi.fn()
      for (const r of replies) complete.mockResolvedValueOnce(r)
      const messages = [userMsg('go')]
      await runToolLoop(
        's',
        messages,
        baseDeps({ complete, executeTool: vi.fn().mockResolvedValue({ content: 'ok' }), ...deps })
      )
      return {
        calls: complete.mock.calls.length,
        notes: messages.filter((m) => m.content === ANNOUNCEMENT_NUDGE).length
      }
    }
    // No tool round yet: a plain answer that happens to end on a colon is left alone.
    expect(await run({ nudgeAnnouncedSteps: true }, [response({ content: 'Two options:' })])).toEqual({
      calls: 1,
      notes: 0
    })
    // A report after a tool round.
    expect(
      await run({ nudgeAnnouncedSteps: true }, [bashCall('c1'), response({ content: 'Done: all 12 tests pass.' })])
    ).toEqual({ calls: 2, notes: 0 })
    // Off by default.
    expect(await run({}, [bashCall('c1'), response({ content: 'Committing:' })])).toEqual({ calls: 2, notes: 0 })
    // A reply-tool profile never gets it, even when asked.
    expect(
      await run({ nudgeAnnouncedSteps: true, replyTool: 'say' }, [bashCall('c1'), response({ content: 'Committing:' })])
    ).toEqual({ calls: 2, notes: 0 })
  })
})

describe('runToolLoop — soft budget and answers', () => {
  const call = (id: string, name: string, args: string) =>
    response({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] })
  const toolResults = (messages: ChatMessage[]) => messages.filter((m) => m.role === 'tool').map((m) => m.content)
  const REPEAT_NOTE = 'This exact call failed 3 times. Change the arguments or the approach.'

  it('tells the model, in the result, when the same call has failed 3 times, and keeps going', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(call('a1', 'Read', '{"file_path":"/nope"}'))
      .mockResolvedValueOnce(call('a2', 'Read', '{"file_path":"/nope"}'))
      .mockResolvedValueOnce(call('a3', 'Read', '{"file_path":"/nope"}'))
      .mockResolvedValueOnce(call('a4', 'Read', '{"file_path":"/nope"}'))
      .mockResolvedValueOnce(response({ content: 'It does not exist.' }))
    const executeTool = vi.fn().mockResolvedValue({ content: '', error: 'ENOENT' })
    const messages = [userMsg('read /nope')]
    const result = await runToolLoop('sess', messages, baseDeps({ complete, executeTool }))
    const results = toolResults(messages)
    expect(results).toHaveLength(4)
    expect(results[0]).not.toContain(REPEAT_NOTE)
    expect(results[1]).not.toContain(REPEAT_NOTE)
    expect(results[2]).toContain(REPEAT_NOTE)
    expect(results[3]).toContain(REPEAT_NOTE)
    expect(executeTool).toHaveBeenCalledTimes(4)
    expect(result.finalContent).toBe('It does not exist.')
  })

  it('counts a failing call apart from the same tool with other arguments, and not a call that worked', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(call('b1', 'Read', '{"file_path":"/a"}'))
      .mockResolvedValueOnce(call('b2', 'Read', '{"file_path":"/b"}'))
      .mockResolvedValueOnce(call('b3', 'Read', '{"file_path":"/a"}'))
      .mockResolvedValueOnce(call('b4', 'Read', '{"file_path":"/ok"}'))
      .mockResolvedValueOnce(call('b5', 'Read', '{"file_path":"/ok"}'))
      .mockResolvedValueOnce(call('b6', 'Read', '{"file_path":"/ok"}'))
      .mockResolvedValueOnce(response({ content: 'done' }))
    const executeTool = vi.fn(async (_n: string, input: Record<string, unknown>) =>
      input.file_path === '/ok' ? { content: 'fine' } : { content: '', error: 'ENOENT' }
    )
    const messages = [userMsg('read')]
    await runToolLoop('sess', messages, baseDeps({ complete, executeTool }))
    for (const r of toolResults(messages)) expect(r).not.toContain(REPEAT_NOTE)
  })

  it('adds a time note to the tool result once past half and once past 80% of the turn time', async () => {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const complete = vi
        .fn()
        .mockImplementationOnce(async () => ((now = 100), call('t1', 'LS', '{}')))
        .mockImplementationOnce(async () => ((now = 550), call('t2', 'LS', '{"p":1}')))
        .mockImplementationOnce(async () => ((now = 600), call('t3', 'LS', '{"p":2}')))
        .mockImplementationOnce(async () => ((now = 850), call('t4', 'LS', '{"p":3}')))
        .mockImplementationOnce(async () => ((now = 900), call('t5', 'LS', '{"p":4}')))
        .mockResolvedValueOnce(response({ content: 'done' }))
      const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
      const messages = [userMsg('list')]
      await runToolLoop(
        'sess',
        messages,
        baseDeps({ complete, executeTool, timeBudget: { startedAt: 0, totalMs: 1000 } })
      )
      const results = toolResults(messages)
      expect(results[0]).toBe('ok')
      expect(results[1]).toMatch(/^ok\n\n.*half/i)
      expect(results[2]).toBe('ok')
      expect(results[3]).toMatch(/^ok\n\n.*80%/)
      expect(results[4]).toBe('ok')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('gives only the 80% note when one round crosses both marks', async () => {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const complete = vi
        .fn()
        .mockImplementationOnce(async () => ((now = 900), call('u1', 'LS', '{}')))
        .mockResolvedValueOnce(response({ content: 'done' }))
      const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
      const messages = [userMsg('list')]
      await runToolLoop(
        'sess',
        messages,
        baseDeps({ complete, executeTool, timeBudget: { startedAt: 0, totalMs: 1000 } })
      )
      const [only] = toolResults(messages)
      expect(only).toMatch(/80%/)
      expect(only).not.toMatch(/half/i)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('asks once for a short final answer when a reply is reasoning alone, and does not show the reasoning', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(response({ content: null }, 'stop', 'Let me think. The answer is 17.'))
      .mockResolvedValueOnce(response({ content: '17' }))
    const emit = vi.fn()
    const messages = [userMsg('how many primes below 60?')]
    const result = await runToolLoop('sess', messages, baseDeps({ complete, emit }))
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.finalContent).toBe('17')
    const streamed = emit.mock.calls.filter((c) => c[0] === 'chat.stream').map((c) => (c[1] as { text: string }).text)
    expect(streamed).toEqual(['17'])
    // user, assistant (reasoning only), the request, assistant (answer)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const asked = messages[2]
    expect(asked?.content).toMatch(/short final answer/)
  })

  it('asks once for a short final answer when a reply was cut off at the token limit', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(response({ content: 'The answer depends on' }, 'length'))
      .mockResolvedValueOnce(response({ content: 'It is 17.' }))
    const result = await runToolLoop('sess', [userMsg('q')], baseDeps({ complete }))
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.finalContent).toBe('It is 17.')
  })

  it('asks for a final answer at most once per turn', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: null }, 'length', 'thinking forever'))
    const result = await runToolLoop('sess', [userMsg('q')], baseDeps({ complete }))
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.finalContent).toBe('')
  })

  it('does not ask again on a reply-tool profile: its plain text is never spoken anyway', async () => {
    const complete = vi.fn().mockResolvedValue(response({ content: null }, 'stop', 'hmm'))
    await runToolLoop('sess', [userMsg('q')], baseDeps({ complete, replyTool: 'say' }))
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('reports whether the turn stopped at the round cap', async () => {
    const loops = vi.fn().mockImplementation(async () => call(`c${Math.random()}`, 'LS', '{}'))
    const capped = await runToolLoop(
      'sess',
      [userMsg('loop')],
      baseDeps({ complete: loops, executeTool: vi.fn().mockResolvedValue({ content: 'ok' }), maxIterations: 2 })
    )
    expect(capped.stoppedAtCap).toBe(true)
    const answered = await runToolLoop(
      'sess',
      [userMsg('hi')],
      baseDeps({ complete: vi.fn().mockResolvedValue(response({ content: 'hi' })), maxIterations: 1 })
    )
    expect(answered.stoppedAtCap).toBe(false)
  })
})

describe('runToolLoop: tool-call repair', () => {
  const bashSchema = CORE_TOOL_SCHEMAS.find((s) => s.function.name === 'Bash')!
  const readSchema = CORE_TOOL_SCHEMAS.find((s) => s.function.name === 'Read')!

  function oneCall(name: string, args: string) {
    return vi
      .fn()
      .mockResolvedValueOnce(
        response({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: args } }] })
      )
      .mockResolvedValueOnce(response({ content: 'done' }))
  }

  it('runs an aliased tool name and coerced arguments, with a repair note first in the result', async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: 'file text' })
    const messages = [userMsg('read it')]
    await runToolLoop(
      'sess',
      messages,
      baseDeps({
        complete: oneCall('read_file', '{"file_path":"/x","limit":"20","offset":null}'),
        executeTool,
        toolSchemas: [readSchema, bashSchema]
      })
    )
    expect(executeTool).toHaveBeenCalledWith('Read', { file_path: '/x', limit: 20 })
    const tool = messages.find((m) => m.role === 'tool')!
    const [first, ...rest] = String(tool.content).split('\n')
    expect(first).toMatch(/^\[repaired\]/)
    expect(first).toMatch(/read_file/)
    expect(rest.join('\n')).toBe('file text')
  })

  it('parses arguments that arrive as a JSON string inside a string', async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: 'ok' })
    await runToolLoop(
      'sess',
      [userMsg('x')],
      baseDeps({
        complete: oneCall('Bash', JSON.stringify(JSON.stringify({ command: 'ls' }))),
        executeTool,
        toolSchemas: [bashSchema]
      })
    )
    expect(executeTool).toHaveBeenCalledWith('Bash', { command: 'ls' })
  })

  it('returns validation errors as the tool result and does not run the tool', async () => {
    const executeTool = vi.fn()
    const messages = [userMsg('x')]
    await runToolLoop(
      'sess',
      messages,
      baseDeps({ complete: oneCall('Bash', '{"timeout":"soon"}'), executeTool, toolSchemas: [bashSchema] })
    )
    expect(executeTool).not.toHaveBeenCalled()
    const tool = messages.find((m) => m.role === 'tool')!
    expect(tool.content).toMatch(/^Error: Invalid arguments for Bash/)
    expect(tool.content).toMatch(/"command" is required/)
    expect(tool.content).toMatch(/timeout/)
  })
})

describe('runToolLoop: large results', () => {
  function oneRead() {
    return vi
      .fn()
      .mockResolvedValueOnce(
        response({
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/x"}' } }]
        })
      )
      .mockResolvedValueOnce(response({ content: 'done' }))
  }
  const big = Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`).join('\n')

  it('saves an over-cap result through spillResult and keeps the head and the tail', async () => {
    const spillResult = vi.fn().mockReturnValue('/spill/read-1.txt')
    const messages = [userMsg('x')]
    await runToolLoop(
      'sess',
      messages,
      baseDeps({ complete: oneRead(), executeTool: vi.fn().mockResolvedValue({ content: big }), spillResult })
    )
    expect(spillResult).toHaveBeenCalledWith(big, 'Read')
    const content = String(messages.find((m) => m.role === 'tool')!.content)
    expect(content.length).toBeLessThan(50_000)
    expect(content.startsWith('line 1\n')).toBe(true)
    expect(content).toContain('line 20000')
    expect(content).toMatch(/characters elided/)
    expect(content).toContain('Full output saved to /spill/read-1.txt. Use Grep or Read with offset to see more.')
  })

  it('keeps the head and the tail when no spill is wired', async () => {
    const messages = [userMsg('x')]
    await runToolLoop(
      'sess',
      messages,
      baseDeps({ complete: oneRead(), executeTool: vi.fn().mockResolvedValue({ content: big }) })
    )
    const content = String(messages.find((m) => m.role === 'tool')!.content)
    expect(content).toContain('line 20000')
    expect(content).not.toMatch(/Full output saved/)
  })
})
