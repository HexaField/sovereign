// One real thread turn per thread harness, against the real CLI and a real model.
// Each test is skipped unless asked for and present:
//
//   SOVEREIGN_TEST_MODEL_URL=http://127.0.0.1:8080/v1   an OpenAI-compatible server
//                                                       (local-llm, OpenCode, Pi)
//   SOVEREIGN_TEST_MODEL=<id>                           default: the first it lists
//   SOVEREIGN_TEST_DEVIN=1                              Devin, on its own login and
//                                                       executor config (uses quota)
//
// The turns run one after another: a local server often takes one request at a time.
// Each asks for a word that is only in a file in the thread's folder, so an answer
// shows the model, the tools and the working folder all work.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import type { AgentBackend } from '@sovereign/core'
import { createLocalLlmBackend } from '../local-llm/local-llm.js'
import { findBinary } from './spawn.js'
import { createAcpThreadBackend } from './thread.js'

const TURN_MS = 600_000
const WORD = 'heliotrope'
const PROMPT = 'Read the file note.txt in your current folder and reply with only the word it holds.'

const url = process.env.SOVEREIGN_TEST_MODEL_URL?.replace(/\/+$/, '')
const model = url ? await listedModel(url) : undefined

async function listedModel(base: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(3000) })
    const body = (await res.json()) as { data?: Array<{ id?: string }> }
    return process.env.SOVEREIGN_TEST_MODEL || body.data?.[0]?.id
  } catch {
    return undefined
  }
}

const installed = (bin: string) => !!findBinary(bin, process.env.PATH, os.homedir())

let tmp: string
const made: string[] = []
const backends: AgentBackend[] = []

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thread-harness-it-')))
  made.push(tmp)
})
afterAll(async () => {
  for (const b of backends) await b.disconnect()
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})

function folderWithNote(parent: string, name: string): string {
  const dir = path.join(parent, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'note.txt'), `${WORD}\n`)
  return dir
}

/** Send the prompt and wait for the turn to end; the answer and how long it took. */
async function oneTurn(backend: AgentBackend, key: string): Promise<{ answer: string; seconds: number }> {
  backends.push(backend)
  const said: string[] = []
  const errors: string[] = []
  const done = new Promise<void>((resolve) => {
    let worked = false
    backend.on('chat.turn', (d) => {
      if (d.turn.role === 'assistant') said.push(d.turn.content)
      else if (d.turn.role === 'system') errors.push(d.turn.content)
    })
    // A refusal before the turn starts never reports a status: an error ends the wait too.
    backend.on('chat.error', (d) => {
      errors.push(String(d.error))
      resolve()
    })
    backend.on('chat.status', (d) => {
      if (d.status !== 'idle') worked = true
      else if (worked) resolve()
    })
  })
  const started = Date.now()
  await backend.sendMessage(key, PROMPT)
  await done
  const answer = said.join('\n')
  const seconds = Math.round((Date.now() - started) / 1000)
  console.log(`[real turn] ${seconds}s answer=${JSON.stringify(answer.slice(-200))} errors=${JSON.stringify(errors)}`)
  expect(errors).toEqual([])
  return { answer, seconds }
}

async function acpTurn(
  name: 'opencode' | 'pi' | 'devin',
  profile: HarnessProfile,
  endpoints: Record<string, ModelEndpoint>,
  cwd: string
): Promise<string> {
  type Registry = NonNullable<Parameters<typeof createAcpThreadBackend>[0]['registry']>
  const registry: Array<Parameters<Registry['upsertSession']>[0]> = []
  const backend = createAcpThreadBackend({
    dataDir: path.join(tmp, `data-${name}`),
    home: os.homedir(),
    profiles: () => ({ [name]: profile }),
    endpoints: () => endpoints,
    secret: () => undefined,
    mcpServers: () => ({}),
    registry: {
      upsertSession: (r) => registry.push(r),
      lookupSession: (key) => [...registry].reverse().find((r) => r.sessionKey === key) ?? null
    }
  })
  const key = await backend.createSession('real turn', { threadKey: `it-${name}`, harness: name, cwd })
  return (await oneTurn(backend, key)).answer
}

describe.skipIf(!model)('a real turn on a local model', () => {
  const endpoints = (): Record<string, ModelEndpoint> => ({ lab: { api: 'openai', baseUrl: url!, local: true } })

  for (const name of ['opencode', 'pi'] as const) {
    it.skipIf(!installed(name))(
      `${name} answers from a file in the thread's folder`,
      async () => {
        const cwd = folderWithNote(tmp, name)
        const profile: HarnessProfile = { adapter: name, endpoint: 'lab', model: model!, allowedRoots: [tmp] }
        expect((await acpTurn(name, profile, endpoints(), cwd)).toLowerCase()).toContain(WORD)
      },
      TURN_MS
    )
  }

  it(
    'local-llm answers from a file in the thread’s folder',
    async () => {
      const cwd = folderWithNote(tmp, 'local-llm')
      const backend = createLocalLlmBackend(
        {
          baseUrl: url!.replace(/\/v1$/, ''),
          model: model!,
          contextWindow: 65_536,
          temperature: 0.1,
          maxTokens: 2048,
          timeoutMs: TURN_MS,
          reasoning: { enabled: false, effort: 'low', maxTokens: 0 },
          toolCallFormat: 'auto',
          modelsRegistry: null,
          sandbox: { allowedCwds: [cwd], bashTimeout: 30_000 },
          endpoints: []
        },
        { dataDir: path.join(tmp, 'data-local-llm') }
      )
      const key = await backend.createSession('real turn', { cwd, model: { provider: 'local-llm', model: model! } })
      expect((await oneTurn(backend, key)).answer.toLowerCase()).toContain(WORD)
    },
    TURN_MS
  )
})

const DEVIN_CONFIG = '.config/devin/executor.json'
const devinReady =
  process.env.SOVEREIGN_TEST_DEVIN === '1' && installed('devin') && fs.existsSync(path.join(os.homedir(), DEVIN_CONFIG))

describe.skipIf(!devinReady)('a real Devin turn', () => {
  it(
    'devin answers from a file in the thread’s folder',
    async () => {
      // Devin calls its own service, so its folder is a scratch one inside this checkout, never a private place.
      const cache = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/.cache')
      fs.mkdirSync(cache, { recursive: true })
      const root = fs.mkdtempSync(path.join(cache, 'devin-turn-'))
      made.push(root)
      const cwd = folderWithNote(root, 'repo')
      const profile: HarnessProfile = {
        adapter: 'devin',
        model: 'swe-2-high',
        sandbox: 'harness',
        configFile: `~/${DEVIN_CONFIG}`,
        allowedRoots: [root]
      }
      expect((await acpTurn('devin', profile, {}, cwd)).toLowerCase()).toContain(WORD)
    },
    TURN_MS
  )
})
