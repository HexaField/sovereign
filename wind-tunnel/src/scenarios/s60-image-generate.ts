// S60: the image_generate tool. The tunnel's config (docker/config.json, imageGen)
// points the endpoint at the mock service's image stub (mock-llm/server.ts,
// /v1/images/generations and /edits), so no GPU runs. The scenario checks that:
//   - a claude-code thread is offered mcp__sovereign__image_generate;
//   - a call returns at once with a job id, the output path and the queue position,
//     before the job ends;
//   - "[Image done: <id>] <path> (<w>x<h>, <s> s, seed <n>)" reaches the thread, and the
//     path serves a PNG (the file chip's route, /api/files/view);
//   - a second job submitted while the first runs waits (queue position 1) and finishes after it;
//   - the request reached the stub as an OpenAI images call with the config's key, model and extraArgs;
//   - a failing stub (HTTP 500) gives "[Image failed: <id>] HTTP 500 …: <its error text>";
//   - PATCH /api/config imageGen.enabled=false makes the next call answer the disabled error with no
//     restart, and switching it back on makes the call work again.

import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { waitForThreadIdle } from '../wait.js'

const TOOL = 'mcp__sovereign__image_generate'
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function mockLog(mockLlmUrl: string): Promise<any[]> {
  return (await (await fetch(`${mockLlmUrl}/mock/log`)).json()) as any[]
}

/** The text of the tool_result for `toolUseId`, once the SDK echoes it back. */
async function toolResult(mockLlmUrl: string, toolUseId: string, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const entry of await mockLog(mockLlmUrl)) {
      for (const msg of entry?.messages ?? []) {
        if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue
        for (const block of msg.content) {
          if (block?.type !== 'tool_result' || block.tool_use_id !== toolUseId) continue
          const c = block.content
          return typeof c === 'string' ? c : (c ?? []).map((b: any) => b?.text ?? '').join('\n')
        }
      }
    }
    await settle(300)
  }
  return null
}

async function script(mockLlmUrl: string, pattern: string, id: string, input: Record<string, unknown>) {
  await fetch(`${mockLlmUrl}/mock/script`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pattern, once: true, needsTools: true, toolUse: { id, name: TOOL, input } })
  })
}

export const s60ImageGenerate: Scenario = {
  id: 's60',
  name: 'Image Generate Tool',
  description:
    'image_generate returns a job at once; done and failed messages reach the thread; jobs queue one at a time',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl, sovereignUrl } = ctx
    const problems: string[] = []
    const metrics: Record<string, unknown> = {}
    const thread = (await client.post('/api/threads', { label: 'swt-s60-image' }))?.thread
    const finish = async (): Promise<ScenarioResult> => {
      client.disconnectWs()
      await client.deleteThread(thread.id).catch(() => {})
      return {
        passed: problems.length === 0,
        summary: problems.length
          ? problems.join('; ')
          : 'tool offered, job queued at once, done/failed messages delivered, disable via PATCH /api/config applied at once',
        metrics,
        samples: client.samples
      }
    }
    await client.connectWs(['chat'])

    // 1. The tool is offered (the SDK's first request for a new session may carry no tools).
    await client.sendMessage(thread.id, 'warmup — initialise session')
    await waitForThreadIdle(client, thread.id, 20000)
    const offered: string[] = (await mockLog(mockLlmUrl))
      .filter((e) => e.format === 'anthropic')
      .flatMap((e) => (e.tools ?? []).map((t: any) => t.name))
    metrics.offered = offered.includes(TOOL)
    if (!offered.includes(TOOL)) problems.push(`${TOOL} not offered`)

    // Every chat.turn of the thread, in arrival order.
    const turns: Array<{ at: number; role: string; content: string }> = []
    const collect = () => {
      for (const m of client.drainWs('chat.turn', (d) => d.threadId === thread.id))
        turns.push({ at: Date.now(), role: m.turn.role, content: String(m.turn.content ?? '') })
    }
    const waitTurn = async (re: RegExp, timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        collect()
        const hit = turns.find((t) => re.test(t.content))
        if (hit) return hit
        await settle(250)
      }
      return undefined
    }

    // 2. Job A (3 s) and job B (queued behind it): both calls return before A ends.
    await script(mockLlmUrl, 's60-first', 'toolu_s60_a', {
      prompt: 'a lighthouse [wait=3000]',
      seed: 11,
      width: 512,
      height: 256
    })
    await script(mockLlmUrl, 's60-second', 'toolu_s60_b', { prompt: 'a harbour [wait=500]', seed: 12 })
    await fetch(`${mockLlmUrl}/mock/log`, { method: 'DELETE' })
    const sentA = Date.now()
    await client.sendMessage(thread.id, 'please run s60-first')
    const resA = await toolResult(mockLlmUrl, 'toolu_s60_a', 30000)
    const returnedA = Date.now() - sentA
    await client.sendMessage(thread.id, 'please run s60-second')
    const resB = await toolResult(mockLlmUrl, 'toolu_s60_b', 30000)
    metrics.resultA = resA?.slice(0, 300) ?? null
    metrics.resultB = resB?.slice(0, 300) ?? null
    const a = resA ? safeJson(resA) : null
    const b = resB ? safeJson(resB) : null
    if (!a?.jobId || !a.outputPath || a.queuePosition !== 0) problems.push(`job A result: ${resA ?? 'none'}`)
    if (!b?.jobId || b.queuePosition !== 1) problems.push(`job B should be queue position 1: ${resB ?? 'none'}`)
    if (!a || !b) return finish()
    collect()
    if (turns.some((t) => t.content.includes(`[Image done: ${a.jobId}]`)) && returnedA < 3000) {
      problems.push('job A finished before its call returned')
    }

    // 3. Done messages: A, then B, in order.
    const doneA = await waitTurn(
      new RegExp(`^\\[Image done: ${a.jobId}\\] (\\S+\\.png) \\(512x256, \\d+ s, seed 11\\)$`),
      60000
    )
    const doneB = await waitTurn(
      new RegExp(`^\\[Image done: ${b.jobId}\\] (\\S+\\.png) \\(1024x1024, \\d+ s, seed 12\\)$`),
      60000
    )
    metrics.doneA = doneA?.content ?? null
    metrics.doneB = doneB?.content ?? null
    if (!doneA) problems.push('no [Image done] message for job A')
    if (!doneB) problems.push('no [Image done] message for job B')
    if (doneA && doneB && doneA.at > doneB.at) problems.push('job B finished before job A')
    if (doneA?.role !== 'system' && doneA) problems.push(`done message role is ${doneA.role}, not system`)
    // The path serves a PNG: what the file chip previews.
    if (doneA) {
      const file = /\] (\S+\.png) \(/.exec(doneA.content)![1]
      const res = await fetch(`${sovereignUrl}/api/files/view${file}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      metrics.fileStatus = res.status
      metrics.fileType = res.headers.get('content-type')
      if (res.status !== 200 || !bytes.subarray(1, 4).equals(Buffer.from('PNG'))) {
        problems.push(`output ${file} did not serve a PNG (status ${res.status})`)
      }
      if (file !== a.outputPath) problems.push(`done path ${file} differs from the call's ${a.outputPath}`)
    }
    await waitForThreadIdle(client, thread.id, 30000).catch(() => false)

    // 4. A failing fake reports its stderr.
    await script(mockLlmUrl, 's60-third', 'toolu_s60_c', { prompt: 'x [fail]' })
    await client.sendMessage(thread.id, 'please run s60-third')
    const resC = safeJson((await toolResult(mockLlmUrl, 'toolu_s60_c', 30000)) ?? '')
    const failed = resC?.jobId
      ? await waitTurn(
          new RegExp(`^\\[Image failed: ${resC.jobId}\\] HTTP 500 .*: stub image server: out of memory$`),
          30000
        )
      : undefined
    metrics.failed = failed?.content ?? null
    if (!failed) problems.push('no [Image failed] message with the stub HTTP 500 and its error text')
    await waitForThreadIdle(client, thread.id, 30000).catch(() => false)

    // 5. What the stub received: OpenAI images route, the config's key and model, extraArgs in the prompt.
    const got: any[] = (await (await fetch(`${mockLlmUrl}/mock/images`)).json()) as any[]
    const first = got.find((g) => g.body.includes('a lighthouse'))
    metrics.imageRequests = got.length
    if (!first) problems.push('the stub never received job A')
    else {
      if (first.route !== '/v1/images/generations') problems.push(`job A went to ${first.route}`)
      if (first.authorization !== 'Bearer swt-image-key')
        problems.push(`job A sent authorization ${first.authorization}`)
      if (!first.body.includes('swt-image-model')) problems.push('job A did not send the configured model')
      if (!first.body.includes('custom_sigmas')) problems.push('job A did not carry config extraArgs')
    }

    // 6. Policy is read per call: switch the tool off over the API; the next call answers the disabled
    // error with no restart, and nothing reaches the stub. Then switch it back on.
    await fetch(`${mockLlmUrl}/mock/images`, { method: 'DELETE' })
    await client.patch('/api/config', { imageGen: { enabled: false } })
    try {
      await script(mockLlmUrl, 's60-off', 'toolu_s60_d', { prompt: 'a bridge' })
      await client.sendMessage(thread.id, 'please run s60-off')
      const resD = await toolResult(mockLlmUrl, 'toolu_s60_d', 30000)
      metrics.disabledResult = resD?.slice(0, 200) ?? null
      if (!resD || !/image generation is disabled \(config imageGen\.enabled\)/.test(resD)) {
        problems.push(`disabled call should answer the disabled error: ${resD ?? 'none'}`)
      }
      await waitForThreadIdle(client, thread.id, 30000).catch(() => false)
      const afterOff: any[] = (await (await fetch(`${mockLlmUrl}/mock/images`)).json()) as any[]
      if (afterOff.length) problems.push('a disabled call still reached the image server')
    } finally {
      await client.patch('/api/config', { imageGen: { enabled: true } })
    }
    await script(mockLlmUrl, 's60-on', 'toolu_s60_e', { prompt: 'a bridge [wait=100]' })
    await client.sendMessage(thread.id, 'please run s60-on')
    const resE = safeJson((await toolResult(mockLlmUrl, 'toolu_s60_e', 30000)) ?? '')
    metrics.reenabledResult = resE?.jobId ?? null
    if (!resE?.jobId) problems.push('after re-enabling, the call did not return a job')
    else if (!(await waitTurn(new RegExp(`^\\[Image done: ${resE.jobId}\\]`), 30000))) {
      problems.push('after re-enabling, no [Image done] message')
    }

    await waitForThreadIdle(client, thread.id, 30000).catch(() => false)
    return finish()
  }
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
