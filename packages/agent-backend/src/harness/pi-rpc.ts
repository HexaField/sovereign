// `pi --mode rpc` (pi 0.73, docs/rpc.md) with the face of an ACP connection
// (acp.ts), so the thread backend drives it as it drives an ACP server. Pi has no
// ACP and no MCP; its own protocol is JSON lines: commands in, responses (matched
// by `id`) and agent events out.
//
// A session is named by its session file. A prompt ends after `agent_end`, but pi
// may still retry the model call or compact and retry (events it emits after
// `agent_end`), so the end waits for a `get_state` round trip: whatever pi was
// going to start has started by the time it answers.

import fs from 'node:fs'
import type { AcpConnection } from './acp.js'

type Done = (error: any, result?: any) => void

interface Turn {
  done: Done
  /** The last assistant message of the latest `agent_end`; unset before the first. */
  last?: { stopReason?: string; errorMessage?: string }
  /** Pi started a retry or a compaction that has not ended. */
  busy: boolean
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : ''

export function createPiConnection(opts: { model: string; write: (line: string) => void }): AcpConnection {
  let nextId = 0
  const waiting = new Map<string, Done>()
  let turn: Turn | undefined

  const send = (m: object) => opts.write(JSON.stringify(m))
  /** One command; `done` fires as pi's response line is read. */
  const command = (m: { type: string; [key: string]: unknown }, done: Done) => {
    const id = `sovereign-${++nextId}`
    waiting.set(id, done)
    send({ id, ...m })
  }

  const settle = (error?: string) => {
    const t = turn
    if (!t) return
    turn = undefined
    const stop = t.last?.stopReason
    const failure = error ?? (stop === 'error' ? t.last?.errorMessage || 'the model call failed' : undefined)
    if (stop === 'aborted') t.done(undefined, { stopReason: 'cancelled' })
    else if (failure) t.done({ message: failure })
    else t.done(undefined, { stopReason: stop === 'length' ? 'max_tokens' : 'end_turn' })
  }

  const update = (u: object) => conn.onUpdate?.(u)

  const event = (e: any) => {
    switch (e.type) {
      case 'message_update': {
        const part = e.assistantMessageEvent
        const kind =
          part?.type === 'text_delta'
            ? 'agent_message_chunk'
            : part?.type === 'thinking_delta'
              ? 'agent_thought_chunk'
              : undefined
        if (kind) update({ sessionUpdate: kind, content: { type: 'text', text: String(part.delta ?? '') } })
        return
      }
      case 'tool_execution_start':
        update({ sessionUpdate: 'tool_call', toolCallId: e.toolCallId, title: e.toolName, rawInput: e.args })
        return
      case 'tool_execution_end':
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: e.toolCallId,
          status: e.isError ? 'failed' : 'completed',
          content: [{ type: 'content', content: { type: 'text', text: textOf(e.result?.content) } }]
        })
        return
      case 'agent_end': {
        const t = turn
        if (!t) return
        t.last = [...(e.messages ?? [])].reverse().find((m: any) => m?.role === 'assistant') ?? {}
        t.busy = false
        command({ type: 'get_state' }, () => {
          if (turn === t && !t.busy) settle()
        })
        return
      }
      case 'auto_retry_start':
      case 'compaction_start':
        if (turn) turn.busy = true
        return
      case 'auto_retry_end':
        if (!e.success) settle(String(e.finalError ?? 'the model call failed'))
        else if (turn) turn.busy = false
        return
      case 'compaction_end':
        // A compaction before the turn's first agent_end is part of the turn; one that
        // asks for a retry is followed by another agent_end.
        if (turn?.last && !e.willRetry) settle()
        return
    }
  }

  const conn: AcpConnection = {
    onUpdate: null,

    request(method, params) {
      return new Promise((resolve, reject) => {
        conn.requestNow(method, params, (error, result) => (error ? reject(error) : resolve(result)))
      })
    },

    requestNow(method, params: any, done) {
      const answer = (map: (data: any) => unknown): Done => {
        return (error, data) => (error ? done(error) : done(undefined, map(data)))
      }
      switch (method) {
        case 'initialize':
          done(undefined, { agentCapabilities: { loadSession: true } })
          return
        case 'session/new':
          command(
            { type: 'get_state' },
            answer((data) => ({ sessionId: String(data?.sessionFile ?? '') }))
          )
          return
        case 'session/load': {
          const file = String(params.sessionId)
          // Pi takes a missing file as a new, empty session.
          if (!fs.existsSync(file)) {
            done({ message: `no such session: ${file}` })
            return
          }
          command({ type: 'switch_session', sessionPath: file }, (error) => {
            if (error) done(error)
            // A session brings back the model it was saved with.
            else
              command(
                { type: 'set_model', provider: 'sovereign', modelId: opts.model },
                answer(() => ({}))
              )
          })
          return
        }
        case 'session/prompt': {
          const t: Turn = { done, busy: false }
          turn = t
          const message = (params.prompt as Array<{ text?: string }>).map((p) => p.text ?? '').join('\n')
          command({ type: 'prompt', message }, (error) => {
            if (error && turn === t) settle(String(error.message))
          })
          return
        }
        default:
          done({ message: `${method} is not supported` })
      }
    },

    notify(method) {
      if (method === 'session/cancel') send({ type: 'abort' })
    },

    failAll(err) {
      const pending = [...waiting.values()]
      waiting.clear()
      const t = turn
      turn = undefined
      t?.done(err)
      for (const done of pending) done(err)
    },

    line(line) {
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (m?.type !== 'response') {
        if (typeof m?.type === 'string') event(m)
        return
      }
      const done = waiting.get(m.id)
      if (!done) return
      waiting.delete(m.id)
      if (m.success) done(undefined, m.data)
      else done({ message: String(m.error ?? `pi refused ${m.command}`) })
    }
  }
  return conn
}
