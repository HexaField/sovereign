// The cloud dialects of the Gemini and xAI APIs (adapter.ts `endpointVendor`), checked on the wire: the real
// OpenCode and Pi CLIs run one task against a fake server that answers as the vendor would, and the test reads
// what they sent. Each test is skipped when its CLI is not installed. Nothing leaves the machine: the generated
// config is pointed at the fake server after the adapter wrote it for the vendor's real URL.
//
// Gemini: the first answer is a tool call carrying a thought signature; the next request must send it back on
// that call (the real API refuses the request otherwise). xAI: every request carries one `x-grok-conv-id`, and
// none sends `stop`, `presence_penalty` or `frequency_penalty` (the real API refuses them).

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import { ENDPOINT_KEY_ENV, type HarnessAdapter, type HarnessRun } from './adapter.js'
import { opencodeAdapter } from './adapters/opencode.js'
import { piAdapter } from './adapters/pi.js'
import { findBinary } from './spawn.js'

const RUN_MS = 120_000
const SIGNATURE = 'U2lnbmF0dXJlLTE=' // base64, as the real API sends it (Pi drops one that is not)

interface Seen {
  url: string
  headers: http.IncomingHttpHeaders
  body: any
}

let server: http.Server
let base: string
const seen: Seen[] = []
let toolCall: { name: string; args: Record<string, unknown> } = { name: 'read', args: {} }

function sse(res: http.ServerResponse, events: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''))
}

function geminiText(text: string) {
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: {} }
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let body: any = raw
      try {
        body = JSON.parse(raw)
      } catch {
        /* not JSON */
      }
      seen.push({ url: req.url ?? '', headers: req.headers, body })
      if (req.url?.includes(':streamGenerateContent') || req.url?.includes(':generateContent')) {
        // A request with no tools is OpenCode's title request.
        if (!body?.tools || raw.includes(SIGNATURE)) return sse(res, [geminiText('done')])
        return sse(res, [
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ functionCall: { name: toolCall.name, args: toolCall.args }, thoughtSignature: SIGNATURE }]
                },
                finishReason: 'STOP'
              }
            ],
            usageMetadata: {}
          }
        ])
      }
      const chunk = (delta: unknown, finish: string | null = null) => ({
        id: 'c1',
        object: 'chat.completion.chunk',
        created: 1,
        model: body?.model ?? 'm',
        choices: [{ index: 0, delta, finish_reason: finish }]
      })
      sse(res, [chunk({ role: 'assistant', content: 'done' }), chunk({}, 'stop'), '[DONE]'])
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const bins = {
  opencode: findBinary('opencode', process.env.PATH, os.homedir()),
  pi: findBinary('pi', process.env.PATH, os.homedir())
}

const GEMINI: ModelEndpoint = {
  api: 'openai',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  apiKeySecret: 'gemini-api-key',
  local: false
}
const XAI: ModelEndpoint = {
  api: 'openai',
  baseUrl: 'https://api.grok.com/v1',
  apiKeySecret: 'xai-api-key',
  local: false
}

/** Prepares a one-shot run for the vendor's real URL, points the written config at `to`, runs the CLI. */
async function runAgainst(
  adapter: HarnessAdapter,
  bin: string,
  endpoint: ModelEndpoint,
  model: string,
  to: string,
  redirect: (dir: string, to: string) => void
): Promise<void> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `dialect-${adapter.id}-`)))
  try {
    const dir = path.join(tmp, 'run')
    const keepDir = path.join(tmp, 'keep')
    const cwd = path.join(tmp, 'work')
    for (const d of [dir, keepDir, cwd]) fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'heliotrope\n')
    const briefFile = path.join(dir, 'brief.md')
    fs.writeFileSync(briefFile, 'Read note.txt and reply with the word it holds.')
    toolCall =
      adapter.id === 'pi'
        ? { name: 'read', args: { path: 'note.txt' } }
        : { name: 'read', args: { filePath: path.join(cwd, 'note.txt') } }
    const run: HarnessRun = {
      dir,
      keepDir,
      cwd,
      briefFile,
      exportFile: path.join(keepDir, 'export'),
      home: os.homedir(),
      bin,
      profile: { adapter: adapter.id, model, endpoint: 'e' } as HarnessProfile,
      model,
      endpoint: { ...endpoint, apiKey: 'test-key' },
      mcp: {},
      env: { PATH: process.env.PATH, HOME: os.homedir(), [ENDPOINT_KEY_ENV]: 'test-key' }
    }
    const cmd = adapter.prepare(run)
    redirect(dir, to)
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd.command, cmd.args, { cwd, env: cmd.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let err = ''
      child.stderr.on('data', (c) => (err += c))
      child.stdout.resume()
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`${adapter.id} did not finish: ${err.slice(-2000)}`))
      }, RUN_MS)
      child.on('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function rewriteJson(file: string, edit: (j: any) => void) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  edit(j)
  fs.writeFileSync(file, JSON.stringify(j))
}
const opencodeTo = (dir: string, to: string) =>
  rewriteJson(path.join(dir, 'opencode.json'), (j) => (j.provider.sovereign.options.baseURL = to))
const piTo = (dir: string, to: string) =>
  rewriteJson(path.join(dir, 'pi', 'models.json'), (j) => (j.providers.sovereign.baseUrl = to))

function since(n: number): Seen[] {
  return seen.slice(n)
}

/** The model's tool-call turn in the request after the call, with its signature. */
function signedCall(requests: Seen[]): unknown {
  for (const r of requests) {
    for (const c of r.body?.contents ?? []) {
      for (const p of c.parts ?? []) if (p.functionCall) return { name: p.functionCall.name, sig: p.thoughtSignature }
    }
  }
  return undefined
}

function expectXaiDialect(requests: Seen[]) {
  const chat = requests.filter((r) => r.url.endsWith('/chat/completions'))
  expect(chat.length).toBeGreaterThan(0)
  const ids = new Set(chat.map((r) => r.headers['x-grok-conv-id']))
  expect(ids.size).toBe(1)
  expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/)
  for (const r of chat) {
    for (const k of ['stop', 'presence_penalty', 'frequency_penalty']) expect(r.body, k).not.toHaveProperty(k)
  }
}

describe.skipIf(!bins.opencode)('OpenCode on the wire', () => {
  it(
    "sends Gemini's thought signature back with the tool call it came on",
    async () => {
      const n = seen.length
      await runAgainst(opencodeAdapter, bins.opencode!, GEMINI, 'gemini-4-neon', `${base}/v1beta`, opencodeTo)
      const sent = since(n)
      expect(sent.every((r) => r.url.startsWith('/v1beta/models/gemini-4-neon:'))).toBe(true)
      expect(sent.every((r) => r.headers['x-goog-api-key'] === 'test-key')).toBe(true)
      expect(signedCall(sent)).toEqual({ name: 'read', sig: SIGNATURE })
    },
    RUN_MS + 10_000
  )

  it(
    'speaks to xAI with one conversation id and none of the parameters it refuses',
    async () => {
      const n = seen.length
      await runAgainst(opencodeAdapter, bins.opencode!, XAI, 'grok-4.7', `${base}/v1`, opencodeTo)
      expectXaiDialect(since(n))
    },
    RUN_MS + 10_000
  )
})

describe.skipIf(!bins.pi)('Pi on the wire', () => {
  it(
    "sends Gemini's thought signature back with the tool call it came on",
    async () => {
      const n = seen.length
      await runAgainst(piAdapter, bins.pi!, GEMINI, 'gemini-4-neon', `${base}/v1beta`, piTo)
      const sent = since(n)
      expect(sent.every((r) => r.headers['x-goog-api-key'] === 'test-key')).toBe(true)
      expect(signedCall(sent)).toEqual({ name: 'read', sig: SIGNATURE })
    },
    RUN_MS + 10_000
  )

  it(
    'speaks to xAI with one conversation id and none of the parameters it refuses',
    async () => {
      const n = seen.length
      await runAgainst(piAdapter, bins.pi!, XAI, 'grok-4.7', `${base}/v1`, piTo)
      expectXaiDialect(since(n))
    },
    RUN_MS + 10_000
  )
})
