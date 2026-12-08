// S53: Thread Overview — the thread list says what each thread is doing.
//
//   A. A settings change (rename) does not move a thread's `lastActivity`.
//   B. A restart does not move an idle thread's `lastActivity`, nor do the
//      history and preview reads a client makes afterwards. A thread cut off
//      mid-turn resumes and ends up idle.
//   C. A message moves only its own thread.
//   D. A running subagent shows in the list (`runningSubagents`) and over WS,
//      and the count returns to 0 when it ends.

import { execSync } from 'node:child_process'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { waitForThreadIdle } from '../wait.js'

interface Row {
  id: string
  lastActivity: number
  agentStatus: string
  runningSubagents: number
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Poll `read` until `done` accepts its value; returns the last value read. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (done(value) || Date.now() >= deadline) return value
    await sleep(250)
  }
}

export const s53ThreadOverview: Scenario = {
  id: 's53',
  name: 'Thread Overview',
  description: 'lastActivity moves for real activity only (also across a restart); live working and subagent state',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl, sovereignUrl, composeFile } = ctx
    const metrics: Record<string, unknown> = {}
    const failures: string[] = []
    const check = (ok: boolean, what: string) => {
      if (!ok) failures.push(what)
    }
    const script = (body: Record<string, unknown>) =>
      fetch(`${mockLlmUrl}/mock/script`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })

    const ids: Record<string, string> = {}
    for (const name of ['messaged', 'spawner', 'renamed', 'busy']) {
      ids[name] = (await client.createThread({ label: `swt-s53-${name}` })).id
    }
    const idle = ['messaged', 'spawner', 'renamed']
    const rows = async (): Promise<Record<string, Row>> => {
      const list = await client.listThreads({ includeArchived: true })
      return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, list.find((t) => t.id === id)]))
    }
    const times = (of: Record<string, Row>) => Object.fromEntries(idle.map((n) => [n, of[n].lastActivity]))
    const send = async (name: string, text: string) => {
      await client.timed(`send-${name}`, () => client.sendMessage(ids[name], text))
      check(await waitForThreadIdle(client, ids[name], 30_000), `${name}: no idle after a message`)
    }

    try {
      await client.connectWs(['chat', 'threads'])
      for (const name of idle) await send(name, `s53 hello from ${name}`)
      await sleep(1000)

      // A. A settings change is not activity.
      const beforeRename = (await rows()).renamed.lastActivity
      await client.updateThread(ids.renamed, { label: 'swt-s53-renamed-twice' })
      check((await rows()).renamed.lastActivity === beforeRename, 'a rename moved lastActivity')

      // One thread is mid-turn when the server restarts.
      await script({ pattern: 's53-busy', response: 's53 busy reply', delayMs: 10_000, once: true })
      await client.sendMessage(ids.busy, 's53-busy: hold this turn open')
      const working = await until(rows, (r) => r.busy.agentStatus === 'working', 10_000)
      check(working.busy.agentStatus === 'working', 'the busy thread did not show as working')
      await sleep(1000)
      const before = await rows()
      metrics.before = before

      // B. Restart.
      client.disconnectWs()
      execSync(`docker compose -f "${composeFile}" restart sovereign`, { encoding: 'utf-8', timeout: 60_000 })
      const health = await until(
        () =>
          fetch(`${sovereignUrl}/health`).then(
            (r) => r.ok,
            () => false
          ),
        Boolean,
        60_000
      )
      if (!health) throw new Error('Sovereign did not come back after the restart')
      await sleep(5000) // the resume orchestrator runs after boot
      const resumed = await until(rows, (r) => r.busy.agentStatus === 'idle', 30_000)
      check(resumed.busy.agentStatus === 'idle', 'the resumed thread did not end up idle')
      check(resumed.busy.runningSubagents === 0, 'the resumed thread shows subagents')

      for (const name of idle) {
        await client.threadHistory(ids[name])
        await client.get(`/api/threads/${ids[name]}/preview`)
      }
      await sleep(1000)
      const after = await rows()
      metrics.after = after
      for (const name of idle) {
        check(
          after[name].lastActivity === before[name].lastActivity,
          `${name}: lastActivity moved across the restart (${before[name].lastActivity} → ${after[name].lastActivity})`
        )
        check(after[name].agentStatus === 'idle', `${name}: not idle after the restart`)
        check(after[name].runningSubagents === 0, `${name}: shows subagents after the restart`)
      }

      // C. A message moves only its own thread.
      await client.connectWs(['chat', 'threads'])
      await send('messaged', 's53 a new message')
      await sleep(1000)
      const messaged = await rows()
      check(messaged.messaged.lastActivity > after.messaged.lastActivity, 'a message did not move its thread')
      for (const name of ['spawner', 'renamed']) {
        check(messaged[name].lastActivity === after[name].lastActivity, `${name}: moved by another thread's message`)
      }

      // D. A running subagent shows in the list and over WS, then clears.
      await script({
        pattern: 's53-spawn',
        once: true,
        toolUse: {
          id: 'toolu_s53_spawn',
          name: 'mcp__sovereign__agents_spawn',
          input: { task: 'Run the s53-child-task check.', label: 's53 helper', cwd: '/app' }
        }
      })
      await script({ pattern: 's53-child-task', response: 's53 child finished', delayMs: 8000, needsTools: true })
      client.drainWs()
      const countUpdate = (count: number) =>
        client
          .waitForWs(
            'thread.updated',
            45_000,
            (d) => d.payload?.threadId === ids.spawner && d.payload.patch?.runningSubagents === count
          )
          .then(
            () => true,
            () => false
          )
      const sawOne = countUpdate(1)
      await client.sendMessage(ids.spawner, 'please s53-spawn a helper')
      const during = await until(rows, (r) => r.spawner.runningSubagents === 1, 20_000)
      check(during.spawner.runningSubagents === 1, 'the running subagent is not counted in the list')
      check(await sawOne, 'no WS update with runningSubagents 1')
      check(during.renamed.runningSubagents === 0, 'another thread counts the subagent')
      const sawZero = countUpdate(0)
      const done = await until(rows, (r) => r.spawner.runningSubagents === 0, 40_000)
      check(done.spawner.runningSubagents === 0, 'the count did not clear when the subagent ended')
      check(await sawZero, 'no WS update with runningSubagents 0')
      check(done.spawner.lastActivity > messaged.spawner.lastActivity, 'the spawning turn did not move its thread')
      check(done.renamed.lastActivity === messaged.renamed.lastActivity, 'the subagent moved another thread')
      metrics.times = { before: times(before), after: times(after), end: times(done) }
    } finally {
      client.disconnectWs()
      for (const id of Object.values(ids)) await client.deleteThread(id).catch(() => {})
    }

    metrics.failures = failures
    return {
      passed: failures.length === 0,
      summary: failures.length
        ? failures.join('; ')
        : 'idle times held across a restart; a message moved only its thread; subagent count 1 → 0 in list and WS',
      metrics,
      samples: client.samples
    }
  }
}
