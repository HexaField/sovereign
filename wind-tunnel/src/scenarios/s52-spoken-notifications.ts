// S52: speech only for runs the user caused, and spoken notifications.
// A fake voice node watches one thread with "Speak every reply" on.
//   1. A message typed in a client connection: the node speaks its reply.
//   2. A cron fires on the thread: the reply stays silent.
//   3. Another thread sends it a message (sessions_send): silent too.
//   4. A background run calls notifications_send: the node gets
//      notification.new, linked to the thread, and speaks one `notify` clip with
//      the title and body; the run's reply stays silent. Reading it drops the
//      unread count and sends notification.read with its id.
//   5. While the node is muted, a notification arrives and nothing is spoken.

import WebSocket from 'ws'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'

const NAME = 'WT-Notify'
const NODE_UA = 'Python/3.14 websockets/15.0'
const TYPED_REPLY = 'The s52 typed check passed.'
const CRON_REPLY = 'The s52 scheduled check ran.'
const RELAY_REPLY = 'The s52 relayed check ran.'

interface Message {
  type: string
  [key: string]: any
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(probe: () => unknown, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return true
    await settle(200)
  }
  return false
}

export const s52SpokenNotifications: Scenario = {
  id: 's52',
  name: 'Spoken Notifications',
  description: 'only user-caused runs are spoken; an agent notification reaches a voice node and is spoken',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const problems: string[] = []
    const metrics: Record<string, unknown> = {}
    const check = (ok: unknown, problem: string) => {
      if (!ok) problems.push(problem)
    }

    const script = async (body: Record<string, unknown>) => {
      await fetch(`${mockLlmUrl}/mock/script`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
    }
    /** The next turn whose message holds `pattern` calls a Sovereign tool, once. */
    const scriptTool = (pattern: string, tool: string, input: Record<string, unknown>) =>
      script({ pattern, once: true, toolUse: { id: `toolu_${pattern}`, name: `mcp__sovereign__${tool}`, input } })

    await script({ pattern: 's52-typed', response: TYPED_REPLY })
    await script({ pattern: 's52-cron', response: CRON_REPLY })
    await script({ pattern: 's52-relayed', response: RELAY_REPLY })

    // ── The voice node ──────────────────────────────────────────────
    const received: Message[] = []
    let deviceId = ''
    const ws = new WebSocket(client.baseUrl.replace(/^http/, 'ws') + '/ws', { headers: { 'User-Agent': NODE_UA } })
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Message
      if (msg.type === 'ws.device-id') deviceId = msg.deviceId
      received.push(msg)
      // The node reports each clip it played, so the speech queue moves on.
      if (msg.type === 'voice.tts.audio' && msg.audio)
        ws.send(
          JSON.stringify({
            type: 'voice.tts.played',
            utterance: msg.utterance,
            index: msg.chunk.index,
            outcome: 'ended'
          })
        )
    })
    const send = (msg: Message) => ws.send(JSON.stringify(msg))
    const of = (type: string, from = 0) => received.slice(from).filter((m) => m.type === type)

    const threads: string[] = []
    const crons: string[] = []
    const createThread = async (label: string) => {
      const thread = await client.createThread({ label })
      threads.push(thread.id)
      return thread.id as string
    }
    /** Fire a new cron on the thread now, through the same path as a scheduled fire. */
    const fireCron = async (threadId: string, prompt: string) => {
      const { cron } = await client.post('/api/crons', {
        threadKey: threadId,
        schedule: { kind: 'oneshot', at: '2999-01-01T00:00:00Z' },
        prompt
      })
      crons.push(cron.id)
      await client.post(`/api/crons/${cron.id}/run`)
    }
    const answered = (threadId: string, reply: string) =>
      until(async () => JSON.stringify(await client.threadHistory(threadId)).includes(reply))
    /** What was spoken for the thread since `from`, once any late clip had time to arrive. */
    const spokenSince = async (from: number, threadId: string) => {
      await settle(4_000)
      return of('voice.tts.audio', from).filter((m) => m.threadId === threadId)
    }
    const unread = async () => (await client.get<{ count: number }>('/api/notifications/unread-count')).count

    try {
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve())
        ws.on('error', reject)
      })
      send({ type: 'subscribe', channels: ['chat', 'notifications'] })
      send({ type: 'ws.device-name', deviceName: NAME, client: 'voice-node' })
      // The user's activity on this machine: notifications are spoken where it was last.
      send({ type: 'ws.active' })
      check(await until(() => deviceId && of('voice.tts.mute').length, 5_000), 'the node never joined')

      const threadId = await createThread('swt-s52-spoken')
      const otherId = await createThread('swt-s52-sender')
      send({ type: 'voice.tts-override', threadId, enabled: true })
      check(
        await until(
          () => of('voice.tts-override.state').some((m) => m.threadId === threadId && m.deviceName === NAME),
          5_000
        ),
        '"Speak every reply" never turned on'
      )

      // 1. A typed message.
      let mark = received.length
      await client.sendMessage(threadId, 'Please run the s52-typed check', {
        origin: { modality: 'text', deviceId, deviceName: NAME }
      })
      const summaryDone = () =>
        of('voice.tts.audio', mark).some((m) => m.threadId === threadId && m.kind === 'summary' && m.chunk.done)
      check(await until(summaryDone), 'typed: its reply was not spoken')

      // 2. A cron.
      await settle(1_000)
      mark = received.length
      await fireCron(threadId, 'Please run the s52-cron check')
      check(await answered(threadId, CRON_REPLY), 'cron: the run never answered')
      const afterCron = await spokenSince(mark, threadId)
      check(afterCron.length === 0, `cron: ${afterCron.length} clip(s) spoken`)

      // 3. Another thread's sessions_send.
      await scriptTool('s52-ask-sender', 'sessions_send', {
        sessionKey: threadId,
        text: 'Please run the s52-relayed check'
      })
      mark = received.length
      await client.sendMessage(otherId, 'Please do the s52-ask-sender step', {
        origin: { modality: 'text', deviceId, deviceName: NAME }
      })
      check(await answered(threadId, RELAY_REPLY), 'sessions_send: the run never answered')
      const afterSend = await spokenSince(mark, threadId)
      check(afterSend.length === 0, `sessions_send: ${afterSend.length} clip(s) spoken`)

      // 4. A background run sends a notification.
      const title = 'S52 build finished'
      const body = 'All checks passed.'
      await scriptTool('s52-notify-heard', 'notifications_send', { title, body })
      const unreadBefore = await unread()
      mark = received.length
      await fireCron(threadId, 'Please do the s52-notify-heard step')
      const arrived = (from: number, wanted: string) => of('notification.new', from).find((m) => m.title === wanted)
      check(await until(() => arrived(mark, title)), 'notify: no notification.new arrived')
      const notification = arrived(mark, title)
      check(
        notification?.body === body && notification?.entityType === 'thread' && notification?.entityId === threadId,
        `notify: not linked to its thread: ${JSON.stringify(notification)}`
      )
      check(
        await until(() => of('voice.tts.audio', mark).some((m) => m.kind === 'notify' && m.chunk.done)),
        'notify: nothing was spoken'
      )
      const clips = await spokenSince(mark, threadId)
      const words = clips.map((m) => m.text).join(' ')
      metrics.notifyClips = clips.map((m) => ({ kind: m.kind, text: m.text }))
      check(
        clips.every((m) => m.kind === 'notify' && m.audio) && new Set(clips.map((m) => m.utterance)).size === 1,
        `notify: expected one notify utterance and no summary, got ${JSON.stringify(metrics.notifyClips)}`
      )
      check(words.includes(title) && words.includes(body), `notify: spoke "${words}"`)

      const unreadAfter = await unread()
      check(unreadAfter === unreadBefore + 1, `notify: unread count went ${unreadBefore} → ${unreadAfter}`)
      mark = received.length
      await client.patch('/api/notifications/read', { ids: [notification?.id] })
      check(
        await until(() => of('notification.read', mark).some((m) => m.ids?.join() === notification?.id), 5_000),
        'read: no notification.read with the id'
      )
      check((await unread()) === unreadBefore, 'read: the unread count did not drop')

      // 5. Muted.
      send({ type: 'voice.tts.mute', muted: true })
      check(await until(() => of('voice.tts.mute', mark).some((m) => m.muted), 5_000), 'mute: not confirmed')
      await scriptTool('s52-notify-muted', 'notifications_send', { title: 'S52 muted notice' })
      mark = received.length
      await fireCron(threadId, 'Please do the s52-notify-muted step')
      check(await until(() => arrived(mark, 'S52 muted notice')), 'muted: no notification.new arrived')
      const muted = await spokenSince(mark, threadId)
      check(muted.length === 0, `muted: ${muted.length} clip(s) spoken`)
      await client.patch('/api/notifications/read', { ids: [arrived(mark, 'S52 muted notice')?.id] })
    } finally {
      // The mute and the override outlive the scenario: clear both.
      if (ws.readyState === WebSocket.OPEN) {
        send({ type: 'voice.tts.mute', muted: false })
        if (threads[0]) send({ type: 'voice.tts-override', threadId: threads[0], enabled: false })
        await settle(500)
      }
      ws.close()
      for (const id of crons) await client.del(`/api/crons/${id}`).catch(() => {})
      for (const id of threads) await client.deleteThread(id).catch(() => {})
    }

    const passed = problems.length === 0
    return {
      passed,
      summary: passed
        ? 'only the typed reply was spoken; the agent notification reached the node, spoken unmuted and silent muted'
        : problems.join('; '),
      metrics,
      samples: client.samples
    }
  }
}
