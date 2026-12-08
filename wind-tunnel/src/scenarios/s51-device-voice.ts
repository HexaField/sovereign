// S51: one device name, several connections (a voice node and two browser
// tabs). The voice node speaks while it is connected, and the device has one
// mute that every connection hears about.
//   1. A voice message sent from a tab, with the other tab touched later:
//      the node speaks the reply; the tabs get it without audio.
//   2. Without the node, such a reply plays on the tab that sent the message.
//   3. A mute from one tab reaches the node and both tabs; "Play aloud" gets
//      409 and a voice reply stays silent.
//   4. A tab that connects then learns the mute state.
//   5. An unmute reaches all of them, and the node speaks again.

import WebSocket from 'ws'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'

const NAME = 'WT-Desk'
const BROWSER_UA = 'Mozilla/5.0 (Macintosh) WindTunnel'
const NODE_UA = 'Python/3.14 websockets/15.0'
const REPLY = 'The device voice check passed. One connection spoke this reply.'

interface Conn {
  label: string
  ws: WebSocket
  /** The id the server gave this connection. */
  deviceId: string
  /** Every `voice.tts.mute` state received, in order. */
  mutes: boolean[]
  /** The replies' audio messages: those this connection must play, and those it only shows. */
  audio: { threadId: string; kind: string; played: boolean; done: boolean }[]
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(probe: () => unknown, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (probe()) return true
    await settle(100)
  }
  return false
}

/** Connect, announce the device name, and wait for the server's mute state. */
async function connect(baseUrl: string, label: string, userAgent: string, client?: string): Promise<Conn> {
  const ws = new WebSocket(baseUrl.replace(/^http/, 'ws') + '/ws', { headers: { 'User-Agent': userAgent } })
  const conn: Conn = { label, ws, deviceId: '', mutes: [], audio: [] }
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString())
    if (msg.type === 'ws.device-id') conn.deviceId = msg.deviceId
    if (msg.type === 'voice.tts.mute') conn.mutes.push(msg.muted)
    if (msg.type !== 'voice.tts.audio') return
    const { threadId, kind, utterance, chunk } = msg
    conn.audio.push({ threadId, kind, played: !!msg.audio, done: chunk.done })
    // The connection that plays a clip reports it, so the speech queue moves on.
    if (msg.audio)
      ws.send(JSON.stringify({ type: 'voice.tts.played', utterance, index: chunk.index, outcome: 'ended' }))
  })
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', channels: ['chat'] }))
      ws.send(JSON.stringify({ type: 'ws.device-name', deviceName: NAME, client }))
      resolve()
    })
    ws.on('error', reject)
  })
  await until(() => conn.deviceId && conn.mutes.length, 5_000)
  return conn
}

export const s51DeviceVoice: Scenario = {
  id: 's51',
  name: 'Device Voice',
  description: 'the voice node speaks for its device name, and every connection shares one mute',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const problems: string[] = []
    const metrics: Record<string, unknown> = {}
    const check = (ok: unknown, problem: string) => {
      if (!ok) problems.push(problem)
    }
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pattern: 's51 device', response: REPLY })
    })

    const open: Conn[] = []
    const threads: string[] = []
    const join = async (label: string, userAgent: string, kind?: string) => {
      const conn = await connect(client.baseUrl, label, userAgent, kind)
      open.push(conn)
      return conn
    }
    const leave = async (conn: Conn) => {
      open.splice(open.indexOf(conn), 1)
      conn.ws.close()
      await settle(500)
    }
    /** Send a voice message as a tab's microphone does, on a new thread. */
    const say = async (from: Conn) => {
      const thread = await client.createThread({ label: `swt-s51-${threads.length}` })
      threads.push(thread.id)
      await client.sendMessage(thread.id, 'Please run the s51 device check', {
        origin: { modality: 'voice', deviceId: from.deviceId, deviceName: NAME }
      })
      return thread.id as string
    }
    /** A tab sends a voice message: `speaker` alone must play the whole reply. */
    const turn = async (phase: string, from: Conn, speaker: Conn) => {
      const threadId = await say(from)
      const summaryDone = () =>
        open.some((c) => c.audio.some((a) => a.threadId === threadId && a.kind === 'summary' && a.done))
      check(await until(summaryDone), `${phase}: no summary arrived`)
      await settle(1_000)
      const counts = open.map((c) => {
        const mine = c.audio.filter((a) => a.threadId === threadId)
        return { label: c.label, played: mine.filter((a) => a.played).length, shown: mine.length }
      })
      metrics[phase] = counts
      check(
        counts.every((c) => c.shown > 0 && c.played === (c.label === speaker.label ? c.shown : 0)),
        `${phase}: expected only ${speaker.label} to speak, got ${JSON.stringify(counts)}`
      )
    }
    /** Every open connection's newest mute state, and how many it has had. */
    const mutes = () => Object.fromEntries(open.map((c) => [c.label, c.mutes.join()]))
    const expectMutes = async (phase: string, expected: Record<string, string>) => {
      const matches = () => JSON.stringify(mutes()) === JSON.stringify(expected)
      await until(matches, 5_000)
      check(matches(), `${phase}: mute states ${JSON.stringify(mutes())}, expected ${JSON.stringify(expected)}`)
    }

    try {
      const node = await join('node', NODE_UA, 'voice-node')
      const tabA = await join('tabA', BROWSER_UA)
      const tabB = await join('tabB', BROWSER_UA)
      await expectMutes('on joining', { node: 'false', tabA: 'false', tabB: 'false' })

      // 1. Tab B asks while tab A is the tab touched last: the node speaks.
      tabA.ws.send(JSON.stringify({ type: 'ws.active' }))
      await settle(200)
      await turn('withNode', tabB, node)

      // 2. Without the node the reply plays where it was asked from.
      await leave(node)
      await turn('withoutNode', tabB, tabB)

      // 3. Mute from one tab reaches the node, the other tab and the sender.
      const back = await join('node', NODE_UA, 'voice-node')
      tabA.ws.send(JSON.stringify({ type: 'voice.tts.mute', muted: true }))
      await expectMutes('mute', { tabA: 'false,true', tabB: 'false,true', node: 'false,true' })
      const speak = await fetch(`${client.baseUrl}/api/voice/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: REPLY, deviceId: tabB.deviceId, deviceName: NAME })
      })
      metrics.speakWhileMuted = speak.status
      check(speak.status === 409, `mute: "Play aloud" answered ${speak.status}, expected 409`)
      const silent = await say(tabB)
      await client.timed('muted-turn', async () => {
        const answered = async () => JSON.stringify(await client.threadHistory(silent)).includes(REPLY)
        const deadline = Date.now() + 30_000
        while (Date.now() < deadline && !(await answered())) await settle(500)
        check(await answered(), 'mute: the muted turn never ended')
      })
      await settle(4_000)
      check(
        open.every((c) => c.audio.every((a) => a.threadId !== silent)),
        'mute: a muted device got speech'
      )

      // 4. A new tab learns the state.
      const tabC = await join('tabC', BROWSER_UA)
      await expectMutes('join while muted', {
        tabA: 'false,true',
        tabB: 'false,true',
        node: 'false,true',
        tabC: 'true'
      })

      // 5. Unmute from the node reaches every tab, and speech returns.
      back.ws.send(JSON.stringify({ type: 'voice.tts.mute', muted: false }))
      await expectMutes('unmute', {
        tabA: 'false,true,false',
        tabB: 'false,true,false',
        node: 'false,true,false',
        tabC: 'true,false'
      })
      await turn('afterUnmute', tabC, back)
    } finally {
      for (const conn of open) conn.ws.close()
      for (const id of threads) await client.deleteThread(id).catch(() => {})
    }

    const passed = problems.length === 0
    return {
      passed,
      summary: passed
        ? 'the node spoke while connected, else the origin tab; one mute reached every connection, new ones included'
        : problems.join('; '),
      metrics,
      samples: client.samples
    }
  }
}
