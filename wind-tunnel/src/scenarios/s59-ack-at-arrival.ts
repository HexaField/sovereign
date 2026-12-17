// S59: a voice message sent while its thread works is acknowledged when it
// arrives, not when the turn ahead has finished. A text message starts a turn
// the mock holds for 8 s; a voice message sent behind it must be answered with
// an ack long before that turn ends. Exactly one ack is spoken (the dispatch
// does not ack again), the busy turn's reply is not spoken (it answers a text
// message), and the voice message's own reply is spoken after it.

import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))
const BUSY_MS = 8000

async function script(mockLlmUrl: string, pattern: string, response: string, delayMs?: number): Promise<void> {
  await fetch(`${mockLlmUrl}/mock/script`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pattern, response, once: true, ...(delayMs ? { delayMs } : {}) })
  })
}

export const s59AckAtArrival: Scenario = {
  id: 's59',
  name: 'Voice Ack at Arrival',
  description: 'a voice message queued behind a running turn is acknowledged once, at arrival',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const problems: string[] = []
    const metrics: Record<string, unknown> = {}

    await script(mockLlmUrl, 's59-busy', 'The busy turn is done.', BUSY_MS)
    await script(mockLlmUrl, 's59-voice', 'The spoken question is answered. It took a moment.')

    const thread = await client.createThread({ label: 'swt-s59-ack-at-arrival' })
    await client.connectWs(['chat', 'threads'])
    client.wsSend({ type: 'ws.device-name', deviceName: 'WindTunnelAck' })
    await settle(200)

    const t0 = Date.now()
    await client.sendMessage(thread.id, 's59-busy')
    await settle(1500)
    await client.sendMessage(thread.id, 's59-voice', {
      origin: { modality: 'voice', deviceName: 'WindTunnelAck' }
    })
    const sentAt = Date.now() - t0

    const audio: Array<{ kind: string; utterance: string; at: number }> = []
    let busyReplyAt: number | undefined
    let voiceReplyAt: number | undefined
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      await settle(100)
      for (const m of client.drainWs('voice.tts.audio')) {
        if (m.audio) {
          client.wsSend({ type: 'voice.tts.played', utterance: m.utterance, index: m.chunk?.index, outcome: 'ended' })
          if (!audio.some((a) => a.utterance === m.utterance)) {
            audio.push({ kind: m.kind, utterance: m.utterance, at: Date.now() - t0 })
          }
        }
      }
      for (const m of client.drainWs('chat.turn', (d) => d.threadId === thread.id && d.turn.role === 'assistant')) {
        if (/busy turn/.test(m.turn.content)) busyReplyAt = Date.now() - t0
        else voiceReplyAt = Date.now() - t0
      }
      if (voiceReplyAt && audio.some((a) => a.kind === 'summary')) break
    }
    await settle(1500)
    for (const m of client.drainWs('voice.tts.audio')) {
      if (m.audio && !audio.some((a) => a.utterance === m.utterance)) {
        audio.push({ kind: m.kind, utterance: m.utterance, at: Date.now() - t0 })
      }
    }
    client.disconnectWs()

    const acks = audio.filter((a) => a.kind === 'ack')
    const summaries = audio.filter((a) => a.kind === 'summary')
    Object.assign(metrics, { sentAt, busyReplyAt, voiceReplyAt, audio })
    if (acks.length !== 1) problems.push(`${acks.length} acks, expected 1`)
    else if (busyReplyAt === undefined || acks[0]!.at >= busyReplyAt) {
      problems.push(`ack at ${acks[0]!.at} ms, not before the busy turn ended at ${busyReplyAt} ms`)
    }
    if (summaries.length !== 1) problems.push(`${summaries.length} summaries, expected 1 (the voice message's)`)
    else if (voiceReplyAt === undefined || summaries[0]!.at < (busyReplyAt ?? 0)) {
      problems.push('the summary was spoken before the voice message had its reply')
    }

    await client.deleteThread(thread.id).catch(() => {})
    return {
      passed: problems.length === 0,
      summary: problems.length
        ? problems.join('; ')
        : `ack at ${acks[0]!.at} ms while the turn ahead ran until ${busyReplyAt} ms; one ack, one summary`,
      metrics,
      samples: client.samples
    }
  }
}
