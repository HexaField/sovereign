// The installed Grok Build and Antigravity CLIs, signed out: each starts its ACP server and refuses the session,
// and Sovereign reports that as "not logged in" with the command that fixes it. Each test is skipped when its CLI
// is not installed. The CLI runs with an empty HOME and no session bus, so it sees neither the user's login nor
// their keyring, and with no API key: no request reaches a model.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HarnessProfile } from '@sovereign/config'
import { startAcpSession, type AcpEnd } from './acp.js'
import type { HarnessAdapter, HarnessRun } from './adapter.js'
import { antigravityAdapter } from './adapters/antigravity.js'
import { grokAdapter } from './adapters/grok.js'
import { findBinary } from './spawn.js'

const RUN_MS = 60_000

async function signedOutRun(adapter: HarnessAdapter, bin: string, model: string): Promise<AcpEnd> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `signed-out-${adapter.id}-`)))
  const home = path.join(tmp, 'home')
  const dir = path.join(tmp, 'run')
  const cwd = path.join(tmp, 'work')
  for (const d of [home, dir, cwd]) fs.mkdirSync(d, { recursive: true })
  const briefFile = path.join(dir, 'brief.md')
  fs.writeFileSync(briefFile, 'Say hello.')
  const run: HarnessRun = {
    dir,
    keepDir: dir,
    cwd,
    briefFile,
    exportFile: path.join(dir, 'export'),
    home,
    bin,
    profile: { adapter: adapter.id, model } as HarnessProfile,
    model,
    mcp: {},
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') }
  }
  const cmd = adapter.prepare(run)
  try {
    return await new Promise<AcpEnd>((resolve, reject) => {
      const child = spawn(cmd.command, cmd.args, { cwd, env: cmd.env, stdio: ['pipe', 'pipe', 'pipe'] })
      let err = ''
      let result: AcpEnd | undefined
      child.stderr.on('data', (c) => (err += c))
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`${adapter.id} gave no answer: ${err.slice(-2000)}`))
      }, RUN_MS)
      const session = startAcpSession({
        write: (line) => child.stdin.write(line + '\n'),
        cwd,
        prompt: cmd.acp!.prompt,
        mcpServers: cmd.acp!.mcpServers,
        authMethod: cmd.acp!.authMethod,
        config: cmd.acp!.config,
        loginHint: cmd.acp!.loginHint,
        onUpdate: () => {},
        // Settles on exit, so the temp HOME goes only once the CLI stopped writing to it.
        onEnd: (end) => {
          result = end
          child.kill('SIGTERM')
        }
      })
      let buf = ''
      child.stdout.on('data', (c) => {
        buf += c
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim()
          buf = buf.slice(i + 1)
          if (line) session.line(line)
        }
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (result) resolve(result)
        else reject(new Error(`${adapter.id} exited ${code} before answering: ${err.slice(-2000)}`))
      })
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const grok = findBinary('grok', process.env.PATH, os.homedir())
const agy = findBinary('agy', process.env.PATH, os.homedir())

describe('a signed-out CLI', () => {
  it.skipIf(!grok)(
    'Grok Build is refused as not logged in, with `grok login` named',
    async () => {
      const end = await signedOutRun(grokAdapter, grok!, 'grok-4.7')
      expect(end.stopReason).toBeUndefined()
      expect(end.error).toMatch(/not logged in: run `grok login`/)
    },
    RUN_MS + 10_000
  )

  it.skipIf(!agy)(
    'Antigravity is refused as not logged in, with `agy login` named',
    async () => {
      const end = await signedOutRun(antigravityAdapter, agy!, 'gemini-4-neon')
      expect(end.stopReason).toBeUndefined()
      expect(end.error).toMatch(/not logged in: run `agy login`/)
    },
    RUN_MS + 10_000
  )
})
