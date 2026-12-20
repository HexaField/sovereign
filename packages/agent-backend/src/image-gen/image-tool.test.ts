import { describe, expect, it, vi } from 'vitest'
import {
  createSovereignMcpServer,
  SUBAGENT_SOVEREIGN_TOOLS,
  type SovereignToolDeps
} from '../claude-code/mcp-server.js'
import type { ImageGenToolDeps } from './image-gen.js'

function deps(session: string | undefined, imageGen?: ImageGenToolDeps): SovereignToolDeps {
  const none = vi.fn()
  return {
    cron: { createUserMessageCron: none, list: none, remove: none },
    sessions: { list: none, send: none, history: none },
    agents: { list: none, spawn: none, stop: none },
    notifications: { send: none },
    planning: { createIssue: none, updateIssue: none },
    orgs: { list: () => [] },
    meetings: { list: none, read: none },
    browser: { open: none, act: none, close: none },
    currentSessionKey: () => session,
    ...(imageGen ? { imageGen } : {})
  } as unknown as SovereignToolDeps
}

const tools = (d: SovereignToolDeps): Record<string, any> =>
  (createSovereignMcpServer(d) as any).instance?._registeredTools ?? {}

const bound = (disabledError?: string): ImageGenToolDeps => ({
  submit: vi.fn((req) => {
    if (disabledError) throw new Error(disabledError)
    return {
      jobId: 'img-1',
      outputPath: '/data/images/2026-12-20/img-1.png',
      queuePosition: 0,
      width: req.width ?? 1024,
      height: req.height ?? 1024,
      seed: req.seed ?? 5,
      steps: req.steps ?? 20
    }
  })
})

describe('image_generate tool', () => {
  it('is always offered once imageGen is bound (policy is read per call), and never to subagents', () => {
    expect(Object.keys(tools(deps('thread-a', bound())))).toContain('image_generate')
    expect(Object.keys(tools(deps('thread-a', bound('image generation is disabled'))))).toContain('image_generate')
    expect(Object.keys(tools(deps('thread-a')))).not.toContain('image_generate')
    expect(SUBAGENT_SOVEREIGN_TOOLS).not.toContain('image_generate')
  })

  it('returns at once with the job id, the output path and the queue position, for the calling thread', async () => {
    const ig = bound()
    const t = tools(deps('agent:main:thread:thread-a', ig))
    const tool = t.image_generate
    const res = await (tool.handler ?? tool.callback)(
      tool.inputSchema.parse({ prompt: 'a fox', reference: '/tmp/in.png', width: 640, seed: 3 }),
      {}
    )
    expect(ig.submit).toHaveBeenCalledWith({
      threadKey: 'thread-a',
      prompt: 'a fox',
      reference: '/tmp/in.png',
      width: 640,
      seed: 3
    })
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      jobId: 'img-1',
      outputPath: '/data/images/2026-12-20/img-1.png',
      queuePosition: 0
    })
  })

  it('describes the async delivery, the queue, the restart loss and the sidecar', () => {
    const description: string = tools(deps('thread-a', bound())).image_generate.description
    expect(description).toContain('[Image done: <job id>]')
    expect(description).toContain('[Image failed: <job id>]')
    expect(description).toMatch(/one at a time/)
    expect(description).toMatch(/restart loses queued/)
    expect(description).toMatch(/switched off in the config/)
    expect(description).toContain('<job id>.json')
  })

  it('answers a disabled or unconfigured server as an error result, not a thrown call', async () => {
    const msg = 'image_generate: image generation is disabled (config imageGen.enabled)'
    const tool = tools(deps('thread-a', bound(msg))).image_generate
    const res = await (tool.handler ?? tool.callback)(tool.inputSchema.parse({ prompt: 'a fox' }), {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toBe(msg)
  })

  it('needs a prompt', () => {
    const tool = tools(deps('thread-a', bound())).image_generate
    expect(() => tool.inputSchema.parse({})).toThrow()
  })
})
