// The options a thread's session starts with must shrink what the real CLI
// sends the model: blocked tools (a whole MCP server by `mcp__<server>`) leave
// the tool list, and unlisted skills leave the skill listing. Runs the bundled
// CLI against a local stub API and reads the request, so an SDK upgrade that
// changes either rule fails here.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSdkMcpServer, query, tool, type Options } from '@anthropic-ai/claude-agent-sdk'
import { defaults } from '@sovereign/config'
import { createThreadSurface } from './thread-surface.js'

describe('CLI request of a thread session', () => {
  let server: http.Server
  let baseUrl: string
  let requests: string[] = []
  let root: string

  /** A skill whose description marks it in a request body. */
  function addSkill(skillsDir: string, folder: string, name = folder) {
    mkdirSync(join(skillsDir, folder), { recursive: true })
    writeFileSync(
      join(skillsDir, folder, 'SKILL.md'),
      `---\nname: ${name}\ndescription: marker-of-${folder}\n---\n\nBody.\n`
    )
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sov-thread-surface-'))
    // The skills the CLI discovers (its user config dir) …
    const discovered = join(root, 'claude', 'skills')
    addSkill(discovered, 'in-folder')
    addSkill(discovered, 'renamed', 'another-name')
    addSkill(discovered, 'not-listed')
    // … a custom command, which the CLI lists as a skill and the default extra names …
    mkdirSync(join(root, 'claude', 'commands'), { recursive: true })
    writeFileSync(join(root, 'claude', 'commands', 'cozempic.md'), '---\ndescription: marker-of-cozempic\n---\n')
    // … and the Sovereign skills folder, which holds two of the skills.
    addSkill(join(root, 'sovereign', 'skills'), 'in-folder')
    addSkill(join(root, 'sovereign', 'skills'), 'renamed', 'another-name')

    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        if (req.url?.includes('/v1/messages') && !req.url.includes('count_tokens')) requests.push(body)
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'stub' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(() => {
    server.close()
    rmSync(root, { recursive: true, force: true })
  })

  /** An MCP server named as a claude.ai connector is, so its tools get the same names. */
  const connector = (name: string) =>
    createSdkMcpServer({
      name,
      alwaysLoad: true,
      tools: ['batch', 'guide'].map((t) => tool(t, t, {}, async () => ({ content: [] })))
    })

  /** The first model request the CLI sends for a session with `surface` applied. */
  async function firstRequest(surface: Partial<Options>): Promise<{ tools: string[]; body: string }> {
    requests = []
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 30_000)
    try {
      const q = query({
        prompt: 'hi',
        options: {
          cwd: root,
          model: 'claude-opus-4-6',
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
          settingSources: ['user'],
          mcpServers: {
            'claude.ai Claude Docs': connector('claude.ai Claude Docs'),
            'claude.ai Other': connector('claude.ai Other')
          },
          abortController: abort,
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: join(root, 'claude'),
            ANTHROPIC_BASE_URL: baseUrl,
            ANTHROPIC_API_KEY: 'stub',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            CLAUDE_CODE_MAX_RETRIES: '0',
            // Every tool's schema in the request, none deferred.
            ENABLE_TOOL_SEARCH: 'false'
          } as Record<string, string>,
          ...surface
        }
      })
      for await (const message of q) if (message.type === 'result') break
    } catch {
      // The stub answers every call with an error; only the request matters.
    } finally {
      clearTimeout(timer)
    }
    const body = requests.find((r) => (JSON.parse(r).tools ?? []).length > 0)
    expect(body).toBeDefined()
    return { tools: JSON.parse(body!).tools.map((t: { name: string }) => t.name), body: body! }
  }

  const DOCS = ['mcp__claude_ai_Claude_Docs__batch', 'mcp__claude_ai_Claude_Docs__guide']
  const OTHER = ['mcp__claude_ai_Other__batch', 'mcp__claude_ai_Other__guide']
  const BUILTINS = ['Agent', 'CronCreate', 'CronDelete', 'CronList', 'Workflow', 'NotebookEdit', 'ScheduleWakeup']

  it('offers all of them without a thread surface', async () => {
    const { tools, body } = await firstRequest({})
    expect(tools).toEqual(expect.arrayContaining([...BUILTINS, ...DOCS, ...OTHER]))
    expect(body).toContain('marker-of-not-listed')
  }, 60_000)

  it('drops the default blocked tools, one connector whole, and the unlisted skills', async () => {
    // The default list, plus one whole MCP server by `mcp__<server>`.
    const surface = createThreadSurface()({
      dataDir: root,
      configDir: join(root, 'sovereign'),
      threadDisallowedTools: [...defaults.agentBackend.claudeCode.threadDisallowedTools, 'mcp__claude_ai_Claude_Docs']
    })
    const { tools, body } = await firstRequest(surface)

    for (const name of [...surface.disallowedTools!, ...BUILTINS, ...DOCS]) expect(tools).not.toContain(name)
    expect(tools).toEqual(expect.arrayContaining(['Bash', 'Skill', ...OTHER]))

    expect(body).toContain('marker-of-in-folder')
    expect(body).toContain('marker-of-renamed')
    expect(body).toContain('marker-of-cozempic')
    expect(body).not.toContain('marker-of-not-listed')
  }, 60_000)
})
