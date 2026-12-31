// UI lane: the thread settings' route picker with the CLI harnesses configured.
//
// The container has no harness CLIs, so the profiles point at /bin/true (the
// picker only asks whether the binary is there), Devin's and Grok's login files
// are empty ones, and `agy` (asked `agy login --status`) is /bin/true: nothing
// here runs a turn. A local endpoint served by the mock lists one model. The
// script opens the thread settings, shows every harness option at once, then
// picks Devin, Local LLM, OpenCode, Grok Build, Antigravity and Pi in turn, then
// moves Pi to another folder.
//
//   ./wind-tunnel/run.sh --ui --ui-script route-picker-shots [--baseline]

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const LABEL = 'Route picker'
const HARNESSES = ['devin', 'local-llm', 'opencode', 'grok', 'antigravity', 'pi']

const inContainer = (script: string) =>
  execFileSync('docker', ['compose', '-f', 'docker/docker-compose.yml', 'exec', '-T', 'sovereign', 'sh', '-c', script])

async function seed(): Promise<string> {
  inContainer(
    'mkdir -p /root/workspaces/acme/site /root/.local/share/devin /root/.grok /root/.local/bin' +
      ' && touch /root/.local/share/devin/credentials.toml /root/.grok/auth.json && ln -sf /bin/true /root/.local/bin/agy'
  )
  // The lane's config file has a `summary` block the config schema does not know,
  // and the API then refuses every change.
  inContainer(
    `node -e 'const f="/data/config/config.json",fs=require("fs"),c=JSON.parse(fs.readFileSync(f));delete c.summary;fs.writeFileSync(f,JSON.stringify(c))'`
  )
  const bin = '/bin/true'
  await api('PATCH', '/api/config', {
    agentBackend: {
      endpoints: { lab: { api: 'openai', baseUrl: 'http://mock-llm:8900/lab/v1', local: true } },
      harnesses: { devin: { bin }, opencode: { bin }, pi: { bin }, grok: { bin }, antigravity: { bin } }
    }
  })
  return (await api('POST', '/api/threads', { label: LABEL })).thread.id
}

const picker = (page: Page, level: string) => page.getByLabel(`Main agent ${level}`)

async function shoot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(400)
  const file = path.join(outDir, `${prefix}-route-picker-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

/** A closed select hides its options from a screenshot: open it out as a list while shooting. */
async function shootOptions(page: Page, name: string): Promise<void> {
  const select = picker(page, 'Harness')
  await select.evaluate((s: any) => (s.size = s.options.length))
  await shoot(page, name)
  await select.evaluate((s: any) => (s.size = 0))
}

async function openSettings(page: Page, threadId: string): Promise<void> {
  await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })
  await page.locator('button[title="Thread settings"]').first().click({ timeout: 20000 })
  await picker(page, 'Harness').waitFor({ timeout: 20000 })
}

finish(async () => {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const threadId = await seed()
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    for (const [width, height, size] of [
      [1440, 900, 'desktop'],
      [390, 844, 'mobile']
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: 'light' })
      await context.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
      const page = await context.newPage()
      await openSettings(page, threadId)
      await shootOptions(page, `${size}-harnesses`)
      const options = await picker(page, 'Harness').evaluate((s: any) =>
        [...s.options].map((o: any) => ({ id: o.value, disabled: o.disabled, text: o.textContent }))
      )
      console.log(options)
      if (!baseline) {
        for (const id of HARNESSES)
          check(
            options.some((o) => o.id === id && !o.disabled),
            `${size}: ${id} can be picked`
          )
        if (size === 'desktop') {
          for (const id of HARNESSES) {
            await picker(page, 'Harness').selectOption(id)
            const saved = await until(async () => {
              const r = await api('GET', `/api/threads/${threadId}/routes`)
              return r.main.route.harness === id
            })
            check(saved, `${id} route saved`)
            // The picker still draws from the save's answer: the next options and the folder.
            const folder = picker(page, 'Folder')
            if (id === 'local-llm') await folder.waitFor({ state: 'detached' })
            else await folder.waitFor({ timeout: 10000 })
            check((await picker(page, 'Harness').inputValue()) === id, `${id} shown after the save`)
            await shoot(page, `${size}-${id}`)
          }
          await picker(page, 'Folder').selectOption('~/workspaces/acme/site')
          const moved = await until(async () => {
            const r = await api('GET', `/api/threads/${threadId}/routes`)
            return r.main.folder?.cwd === '~/workspaces/acme/site'
          })
          check(moved, 'the chosen folder is saved')
          await shoot(page, `${size}-folder`)
        }
      }
      await context.close()
    }
  } finally {
    await browser.close()
  }
})
