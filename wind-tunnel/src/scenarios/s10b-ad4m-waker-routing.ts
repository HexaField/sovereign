// S10b: the AD4M waker routes a reply, or a mention soon after a thread wrote, to that thread.
//
// Only runs in the ad4m lane (`run.sh --ad4m`); otherwise it self-skips as a pass.
//
// A Sovereign thread writes into channel C1 through the executor's MCP (`mcp__ad4m__instance_create`,
// scripted on the mock LLM), so the authored store records thread, perspective, parent and instance.
// Alex, the second agent, then mentions Hex (the waker's agent):
//   (a) with a we://response link from the thread's message to his reply → the thread, "[AD4M reply]"
//   (b) in C1 with no link, soon after                                    → the thread, "[AD4M probable reply]"
//   (c) in C2, where no thread wrote                                       → presence-internal, as before
// Each case also checks the other side stayed empty: the wake reached exactly one thread, once.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { waitForThreadIdle } from '../wait.js'
// @ts-expect-error — plain .mjs helper shared with the docker provision step
import { McpClient } from '../../ad4m/mcp-client.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PROVISION = path.resolve(HERE, '../../ad4m/.provision/provision.json')
const WAKE_TIMEOUT_MS = 90_000
const POST_MARKER = 'SWT_S10B_THREAD_POST'

const skip = (summary: string): ScenarioResult => ({ passed: true, summary, metrics: { skipped: true }, samples: [] })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function loadProvision(): any | null {
  try {
    const p = JSON.parse(fs.readFileSync(process.env.AD4M_PROVISION_FILE || DEFAULT_PROVISION, 'utf-8'))
    if (p?.jwt && p?.uuid && p?.channel) return p
  } catch {
    /* lane not active */
  }
  return null
}

const TEXT_BLOCK = {
  target_class: 'we://TextBlock',
  constructor_actions: [{ action: 'addLink', source: 'this', predicate: 'we://flag', target: 'we://text_block' }],
  properties: [
    {
      path: 'we://flag',
      name: 'flag',
      datatype: 'xsd://string',
      min_count: 1,
      max_count: 1,
      has_value: 'we://text_block',
      writable: false
    },
    {
      path: 'we://text',
      name: 'text',
      datatype: 'xsd://string',
      max_count: 1,
      writable: true,
      setter: [{ action: 'setSingleTarget', source: 'this', predicate: 'we://text', target: 'value' }]
    },
    ...['mention', 'response'].map((p) => ({
      path: `we://${p}`,
      name: p === 'mention' ? 'mentions' : 'responses',
      node_kind: 'IRI',
      relation_kind: 'hasMany',
      collection: true,
      adder: [{ action: 'addLink', source: 'this', predicate: `we://${p}`, target: 'value' }],
      remover: [{ action: 'removeLink', source: 'this', predicate: `we://${p}`, target: 'value' }]
    }))
  ]
}

let seq = 0
async function create(mcp: any, uuid: string, props: Record<string, unknown>, parent?: string): Promise<string> {
  const address = `we://swt-s10b/${Date.now().toString(36)}-${++seq}`
  const r = await mcp.callToolJson('instance_create', {
    perspective_id: uuid,
    class_name: 'TextBlock',
    base_uri: address,
    ...(parent ? { parent } : {}),
    properties: props
  })
  if (r?.created !== true) throw new Error(`instance_create failed: ${JSON.stringify(r).slice(0, 300)}`)
  return address
}

async function addTo(mcp: any, uuid: string, owner: string, collection: string, item: string): Promise<void> {
  const r = await mcp.callToolJson('instance_add_to_collection', {
    perspective_id: uuid,
    class_name: 'TextBlock',
    base_uri: owner,
    collection,
    item_uri: item
  })
  if (r?.success !== true)
    throw new Error(`add ${item} to ${owner}.${collection} failed: ${JSON.stringify(r).slice(0, 300)}`)
}

/** The turns of a thread's history that mention `needle`. */
async function historyHits(client: any, threadId: string, needle: string): Promise<string[]> {
  const h = await client.threadHistory(threadId).catch(() => null)
  const turns: any[] = h?.turns ?? (Array.isArray(h) ? h : [])
  return turns
    .filter((t) => t?.role === 'user')
    .map((t) => JSON.stringify(t))
    .filter((s) => s.includes(needle))
}

async function waitForHits(
  client: any,
  threadId: string,
  needle: string,
  timeoutMs = WAKE_TIMEOUT_MS
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let hits: string[] = []
  while (Date.now() < deadline) {
    hits = await historyHits(client, threadId, needle)
    if (hits.length) return hits
    await sleep(1500)
  }
  return hits
}

async function waitForReady(client: any): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      const s = await client.get('/api/ad4m/status')
      if (s?.connected && s?.did) return true
    } catch {
      /* retry */
    }
    await sleep(2000)
  }
  return false
}

export const s10bAd4mWakerRouting: Scenario = {
  id: 's10b',
  name: 'AD4M Waker Routing',
  description:
    'A thread writes into a channel; Alex answers with a response link (the wake goes to the thread as an explicit reply), mentions Hex there with no link (the thread, as a probable reply), and mentions Hex in a channel no thread wrote in (presence-internal)',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const prov = loadProvision()
    if (!prov) return skip('skipped — ad4m lane not active (no provision manifest)')
    const mcpUrl = process.env.AD4M_MCP_URL || 'http://localhost:14561'
    const metrics: Record<string, unknown> = { uuid: prov.uuid, mcpUrl }
    const alex = new McpClient(mcpUrl, prov.user?.jwt)
    try {
      await alex.initialize('swt-s10b-alex')
    } catch {
      return skip(`skipped — ad4m node unreachable at ${mcpUrl}`)
    }
    const fail = (summary: string): ScenarioResult => ({ passed: false, summary, metrics, samples: client.samples })
    if (!prov.user?.jwt) return fail('provision manifest has no second (WE user) agent — rebuild the lane')
    if (!(await waitForReady(client))) return fail('ad4m client never connected')
    const internalId: string | undefined = (await client.presenceThreads().catch(() => null))?.internal?.id
    if (!internalId) return fail('no presence-internal thread')

    const model: any = await alex.callToolJson('add_model', {
      perspective_id: prov.user.uuid,
      class_name: 'TextBlock',
      shacl_json: JSON.stringify(TEXT_BLOCK)
    })
    if (model?.success !== true)
      return fail(`Alex could not register TextBlock: ${JSON.stringify(model).slice(0, 200)}`)
    await client.post('/api/ad4m/watch/perspectives', { uuid: prov.uuid, label: 's10b' })
    await sleep(5000)

    // Two channels under the lane's channel; only C1 gets a thread's post.
    const c1 = await create(alex, prov.user.uuid, { text: 'channel one' }, prov.channel)
    const c2 = await create(alex, prov.user.uuid, { text: 'channel two' }, prov.channel)
    metrics.channels = { c1, c2 }

    // 1. A thread writes into C1 through the executor's MCP, as Hex.
    const post = `we://swt-s10b/thread-post-${Date.now().toString(36)}`
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: POST_MARKER,
        once: true,
        toolUse: {
          id: 'toolu_s10b_post',
          name: 'mcp__ad4m__instance_create',
          input: {
            perspective_id: prov.uuid,
            class_name: 'TextBlock',
            base_uri: post,
            parent: c1,
            properties: { text: 'Posting from a thread: what should the build check first?' }
          }
        }
      })
    })
    const thread = await client.createThread({ label: 's10b writer' })
    const sent = await client.sendMessage(thread.id, `${POST_MARKER}: write to the channel`)
    if (sent?.error) return fail(`could not message the thread: ${JSON.stringify(sent).slice(0, 200)}`)
    metrics.thread = thread.id
    await waitForThreadIdle(client, thread.id, 90_000)
    // The write reached the channel as Hex's message.
    let landed = false
    for (let i = 0; i < 20 && !landed; i++) {
      const links = await alex.callToolJson('query_links', { perspective_id: prov.user.uuid, source: c1 })
      landed = JSON.stringify(links).includes(post)
      if (!landed) await sleep(1500)
    }
    if (!landed) return fail('the thread’s ad4m write never landed in channel one')

    const cases: Array<{ id: string; name: string; passed: boolean; note?: string }> = []
    async function check(
      id: string,
      name: string,
      write: () => Promise<string>,
      expect: { thread?: string; marker?: string }
    ) {
      let address = ''
      try {
        address = await write()
      } catch (e: any) {
        cases.push({ id, name, passed: false, note: `write failed: ${e?.message}` })
        return
      }
      const problems: string[] = []
      const needle = `Item: ${address}`
      const target = expect.thread ?? internalId!
      const other = expect.thread ? internalId! : thread.id
      const hits = await waitForHits(client, target, needle)
      if (hits.length !== 1) problems.push(`${hits.length} deliveries to the expected thread`)
      else if (expect.marker && !hits[0].includes(expect.marker)) problems.push(`wake lacks ${expect.marker}`)
      else if (!expect.marker && /\[AD4M (probable )?reply\]/.test(hits[0]))
        problems.push('presence wake carries a routed prefix')
      const stray = await historyHits(client, other, needle)
      if (stray.length) problems.push(`${stray.length} stray deliveries to the other thread`)
      cases.push({ id, name, passed: problems.length === 0, note: problems.join('; ') || undefined })
    }

    // (a) Alex answers the thread's message: his reply hangs off it through we://response.
    await check(
      'a-explicit',
      'reply link to the thread’s message',
      async () => {
        const reply = await create(alex, prov.user.uuid, { text: 'Hex, start with the lint step' })
        await addTo(alex, prov.user.uuid, post, 'responses', reply)
        await addTo(alex, prov.user.uuid, reply, 'mentions', prov.did)
        return reply
      },
      { thread: thread.id, marker: '[AD4M reply]' }
    )
    await waitForThreadIdle(client, thread.id, 60_000)

    // (b) A mention in the same channel, no link, soon after.
    await check(
      'b-probable',
      'same channel, no link',
      () => create(alex, prov.user.uuid, { text: 'Hex, and the unit tests too?', mentions: [prov.did] }, c1),
      { thread: thread.id, marker: '[AD4M probable reply]' }
    )
    await waitForThreadIdle(client, thread.id, 60_000)

    // (c) A mention in a channel no thread wrote in.
    await check(
      'c-presence',
      'channel where no thread wrote',
      () => create(alex, prov.user.uuid, { text: 'Hex, anything new?', mentions: [prov.did] }, c2),
      {}
    )

    metrics.cases = cases
    const failed = cases.filter((c) => !c.passed)
    return {
      passed: failed.length === 0 && cases.length === 3,
      summary: failed.length
        ? `failed: ${failed.map((c) => `${c.id} (${c.note})`).join('; ')}`
        : 'explicit reply and probable reply reached the writing thread; the mention in an untouched channel reached presence-internal',
      metrics,
      samples: client.samples
    }
  }
}
