// UI lane: Actions beside Decisions, per thread and in the Forge.
//
// Seeds a thread with two open decisions and two actions (one with the thread, one without), then checks in a
// browser: the header badge counts decisions plus the thread's actions; the panel has a Decisions and an Actions
// tab; an action expands to its why and how; Ask reaches the thread as one message; Done moves the action out of
// the open list; the add form has a mic on every field and Save waits for what, why and how; and the Forge's
// Actions mode lists the actions by thread and takes a new one. Shots at 1440x900 and 412x915.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-actions-shots
//
// --baseline: a checkout without the feature; only the panel is shot.

import { chromium, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const THREAD_LABEL = 'Release planning'
const KEY_WHAT = 'Rotate the signing key'
const DOMAIN_WHAT = 'Renew the domain'
const QUESTION = 'Which key file does the script read?'

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

async function seed(m: string): Promise<{ threadId: string }> {
  await api('POST', '/api/membranes', { id: m, name: `Actions ${m.slice(-7)}`, workspaceIds: [] })
  const thread = (await api('POST', '/api/threads', { label: THREAD_LABEL, membraneId: m })).thread
  for (const [question, options] of [
    ['Ship the release on Friday?', ['Ship Friday', 'Wait for Monday']],
    ['Which name for the new endpoint?', ['/v2/plans', '/v2/roadmaps']]
  ] as const) {
    await api('POST', `/api/forge/decisions?membrane=${m}`, {
      question,
      options,
      threadId: thread.id,
      createdBy: 'agent'
    })
  }
  await api('POST', '/api/forge/actions', {
    membrane: m,
    what: KEY_WHAT,
    why: 'The current key **expires on Friday**. Builds signed after that fail to install.',
    how: '1. Run `scripts/rotate-key.sh`\n2. Upload the new public key\n3. Tell the team',
    threadId: thread.id,
    createdBy: 'agent'
  })
  await api('POST', '/api/forge/actions', {
    membrane: m,
    what: DOMAIN_WHAT,
    why: 'The domain lapses next month and the site would go dark.',
    how: 'Pay the renewal in the registrar account.',
    createdBy: 'agent'
  })
  return { threadId: thread.id }
}

const rows = (scope: ReturnType<Page['getByTestId']>) => scope.getByTestId('action-row')

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: [
      '--font-render-hinting=none',
      '--disable-lcd-text',
      '--force-color-profile=srgb',
      '--disable-gpu',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'
    ]
  })
  try {
    for (const [kind, viewport, mobile] of [
      ['desktop', { width: 1440, height: 900 }, false],
      ['mobile', { width: 412, height: 915 }, true]
    ] as const) {
      const m = `ui-actions-${kind}`
      const { threadId } = await seed(m)
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: mobile,
        hasTouch: mobile,
        permissions: ['microphone']
      })
      const page = await ctx.newPage()
      await page.addInitScript(
        ([key, membrane]) => {
          localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
          localStorage.setItem(key, membrane)
        },
        ['sovereign:forge:membrane', m]
      )
      await page.goto(base + '/', { waitUntil: 'load' })
      await page.getByText(THREAD_LABEL, { exact: true }).first().waitFor({ timeout: 20000 })
      await page.addStyleTag({ content: STYLE })

      // ── The thread's menu ──
      const badge = page.getByTestId('thread-decisions-badge')
      await badge.waitFor({ timeout: 15000 })
      if (baseline) {
        await badge.click()
        await shoot(page, `thread-actions-${kind}-panel`)
        await ctx.close()
        continue
      }
      check((await badge.innerText()).trim() === '3', `${kind}: the badge counts 2 decisions + 1 action of the thread`)
      await badge.click()
      const panel = page.getByTestId('thread-decisions-panel')
      await panel.waitFor({ timeout: 10000 })
      check((await panel.getByTestId('thread-decisions-tab').count()) === 1, `${kind}: the Decisions tab`)
      check((await panel.getByTestId('thread-actions-tab').count()) === 1, `${kind}: the Actions tab`)
      check((await panel.getByTestId('decision-row').count()) === 2, `${kind}: Decisions lists the 2 open decisions`)
      await shoot(page, `thread-actions-${kind}-decisions-tab`)

      await panel.getByTestId('thread-actions-tab').click()
      await rows(panel).first().waitFor({ timeout: 10000 })
      check((await rows(panel).count()) === 1, `${kind}: the Actions tab lists only this thread's action`)
      check((await rows(panel).first().innerText()).includes(KEY_WHAT), `${kind}: the row shows its what`)
      check((await panel.getByTestId('action-why').count()) === 0, `${kind}: why stays hidden until expanded`)
      await panel.getByTestId('action-toggle').click()
      check(
        (await panel.getByTestId('action-why').innerHTML()).includes('<strong>expires on Friday</strong>'),
        `${kind}: why is rendered markdown`
      )
      check((await panel.getByTestId('action-how').locator('li').count()) === 3, `${kind}: how is a rendered list`)
      await shoot(page, `thread-actions-${kind}-expanded`)

      // ── Ask ──
      await panel.getByTestId('action-ask').click()
      check((await panel.getByTestId('action-ask-input-mic').count()) === 1, `${kind}: the question has a mic`)
      await panel.getByTestId('action-ask-input').fill(QUESTION)
      await panel.getByTestId('action-ask-send').click()
      await panel
        .getByTestId('action-sent')
        .waitFor({ timeout: 10000 })
        .catch(async (e) => {
          const err = await panel.getByTestId('action-error').allInnerTexts()
          await shoot(page, `thread-actions-${kind}-ask-failed`)
          throw new Error(
            `Ask did not report a send: ${err.join('; ') || 'no error shown'} (${e.message.split('\n')[0]})`
          )
        })
      check(
        (await panel.getByTestId('action-sent').innerText()) === `Sent to ${THREAD_LABEL}`,
        `${kind}: the row says where the question went`
      )
      const got = await until(async () => {
        const history = JSON.stringify(await api('GET', `/api/threads/${threadId}/history`))
        return (
          history.includes('[Question about an action]') && history.includes(QUESTION) && history.includes(KEY_WHAT)
        )
      }, 30000)
      check(got, `${kind}: the thread received the question with the action in it`)
      await shoot(page, `thread-actions-${kind}-asked`)

      // ── Add by form: a mic on every field ──
      await panel.getByTestId('actions-add').click()
      for (const f of ['what', 'why', 'how']) {
        check((await panel.getByTestId(`actions-form-${f}-mic`).count()) === 1, `${kind}: the ${f} field has a mic`)
      }
      check(await panel.getByTestId('actions-form-save').isDisabled(), `${kind}: Save is off while the form is empty`)
      const mic = panel.getByTestId('actions-form-what-mic')
      await mic.click()
      check(
        await until(async () => (await mic.getAttribute('aria-pressed')) === 'true', 8000),
        `${kind}: the what mic starts listening`
      )
      await mic.click()
      // The fake microphone's transcript can land just after the stop; let it, then type over it.
      await until(async () => (await panel.getByTestId('actions-form-what').inputValue()) !== '', 4000)
      await panel.getByTestId('actions-form-what').fill('Back up the database')
      await panel.getByTestId('actions-form-why').fill('The last backup is a week old.')
      await panel.getByTestId('actions-form-how').fill('Run `make backup` on the hub.')
      check(!(await panel.getByTestId('actions-form-save').isDisabled()), `${kind}: Save is on once filled`)
      await shoot(page, `thread-actions-${kind}-add-form`)
      await panel.getByTestId('actions-form-save').click()
      const added = await until(async () => {
        const list = (await api('GET', `/api/forge/actions?membrane=${m}&status=open`)).actions
        return list.some(
          (a: { what: string; threadId?: string }) => a.what === 'Back up the database' && a.threadId === threadId
        )
      }, 10000)
      check(
        added,
        `${kind}: the new action is stored on the thread ${JSON.stringify((await api('GET', `/api/forge/actions?membrane=${m}&status=all`)).actions.map((a: { what: string; threadId?: string }) => [a.what, a.threadId]))} want ${threadId}`
      )
      check(await until(async () => (await rows(panel).count()) === 2, 10000), `${kind}: the list shows it`)

      // ── Done ──
      const keyRow = rows(panel).filter({ hasText: KEY_WHAT })
      await keyRow.getByTestId('action-done').click()
      check(
        await until(async () => (await rows(panel).filter({ hasText: KEY_WHAT }).count()) === 0, 10000),
        `${kind}: Done moves the action out of the open list`
      )
      const stored = (await api('GET', `/api/forge/actions?membrane=${m}&status=done`)).actions
      check(
        stored.some((a: { what: string }) => a.what === KEY_WHAT),
        `${kind}: it is stored as done`
      )
      await panel.getByTestId('actions-status-all').click()
      check((await rows(panel).count()) === 2, `${kind}: All also lists the done one`)
      await panel.getByTestId('actions-status-open').click()
      await panel.getByTestId('thread-decisions-tab').click()
      check((await panel.getByTestId('decision-row').count()) === 2, `${kind}: the decisions are untouched`)
      await shoot(page, `thread-actions-${kind}-after`)
      await ctx.close()

      // ── The Forge's Actions mode ──
      const fctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: mobile,
        hasTouch: mobile,
        permissions: ['microphone']
      })
      const fpage = await fctx.newPage()
      await fpage.addInitScript(
        ([key, membrane]) => {
          localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
          localStorage.setItem(key, membrane)
        },
        ['sovereign:forge:membrane', m]
      )
      await fpage.goto(`${base}/?view=agent&tab=forge`, { waitUntil: 'load' })
      await fpage.addStyleTag({ content: STYLE })
      const tab = fpage.locator('[data-testid="forge-mode-actions"]').first()
      await tab.waitFor({ timeout: 20000 })
      await tab.click()
      const view = fpage.getByTestId('actions-view')
      await view.waitFor({ timeout: 10000 })
      await rows(view).first().waitFor({ timeout: 10000 })
      if (mobile) {
        check(
          (await fpage.getByTestId('forge-mode-actions-count').innerText()).trim() === '2',
          `${kind}: the Actions tab counts 2 open actions`
        )
      } else {
        check((await tab.innerText()).includes('Actions (2 open)'), `${kind}: the Actions tab counts 2 open actions`)
      }
      const heads = await view.getByTestId('actions-thread-header').allInnerTexts()
      check(
        heads.some((h) => h.toLowerCase() === THREAD_LABEL.toLowerCase()) &&
          heads.some((h) => h.toLowerCase() === 'no thread'),
        `${kind}: sections by thread: ${heads.join(', ')}`
      )
      check((await rows(view).count()) === 2, `${kind}: both open actions are listed`)
      await shoot(fpage, `thread-actions-${kind}-forge`)

      await view.getByTestId('actions-add').click()
      check(await view.getByTestId('actions-form-save').isDisabled(), `${kind}: Save is off with an empty form`)
      await view.getByTestId('actions-form-what').fill('Update the runbook')
      check(
        await view.getByTestId('actions-form-save').isDisabled(),
        `${kind}: Save stays off with no thread and no why or how`
      )
      await view.getByTestId('actions-form-why').fill('The steps changed last week.')
      await view.getByTestId('actions-form-how').fill('Edit docs/runbook.md and send it for review.')
      check(
        !(await view.getByTestId('actions-form-save').isDisabled()),
        `${kind}: Save is on once all three are filled`
      )
      check((await view.getByTestId('actions-form-thread').count()) === 1, `${kind}: the form has a thread picker`)
      await shoot(fpage, `thread-actions-${kind}-forge-add`)
      await view.getByTestId('actions-form-save').click()
      check(
        await until(async () => (await rows(view).count()) === 3, 10000),
        `${kind}: the saved action joins the list`
      )

      // An action with no thread: Ask offers a thread chooser first.
      const domain = rows(view).filter({ hasText: DOMAIN_WHAT })
      await domain.getByTestId('action-ask').click()
      check(
        (await domain.getByTestId('action-ask-thread').count()) === 1,
        `${kind}: Ask on a thread-less action offers a chooser`
      )
      check(await domain.getByTestId('action-ask-send').isDisabled(), `${kind}: Ask waits for a thread and a question`)
      await shoot(fpage, `thread-actions-${kind}-forge-ask`)
      await fctx.close()
    }
  } finally {
    await browser.close()
  }
}

finish(run)
