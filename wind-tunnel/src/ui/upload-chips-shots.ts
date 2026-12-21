// UI lane: files uploaded with a message show as file chips in the user's bubble.
//
// Attaches an image and a text file through the composer's file picker, sends them, and checks that the bubble holds one
// file chip per file (the chip an agent reply uses, labelled with the original name), that tapping the image chip opens
// the preview with the image loaded, and that a reload from history still shows the chips. Shots at 1440x900 and 412x915.
//
//   ./wind-tunnel/run.sh --ui --ui-script upload-chips-shots [--baseline]
//
// --baseline: a checkout without the change; only the screenshots, no checks.

import { chromium, type Browser, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'

/** A solid-colour PNG, big enough to see in a shot. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc(body))
    return Buffer.concat([head, body, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [200, 80, 40]).flat())])
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

async function shoot(page: Page, name: string, size: string): Promise<void> {
  await page.waitForTimeout(400)
  const file = path.join(outDir, `${prefix}-upload-chips-${name}-${size}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

const userBubble = (page: Page, text: string) => page.locator('div.rounded-br-sm').filter({ hasText: text })

async function lane(browser: Browser, threadId: string, width: number, height: number): Promise<void> {
  const size = `${width}x${height}`
  console.log(`\n— ${size}`)
  const ctx = await browser.newContext({
    viewport: { width, height },
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
    serviceWorkers: 'block'
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(15_000)
  await page.addInitScript((id) => {
    localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
    // The chat covers the workspace: a wide bubble, where an opened preview has room beside its chip.
    localStorage.setItem(`sovereign:ws:thread:${id}:split`, 'chat')
  }, threadId)
  await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })

  // Long enough to widen the bubble: in a wide bubble an opened preview has room beside its chip.
  const text = `chips ${size}: here is another angle of the garden, with the herb bed at the far end and the slab in front`
  await page.getByPlaceholder('Message...').waitFor()
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles([
      { name: 'swatch.png', mimeType: 'image/png', buffer: png(640, 360) },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('first line\nsecond line\n') }
    ])
  // The composer shows both files once they are uploaded.
  await page.getByText('swatch.png').first().waitFor()
  await page.getByPlaceholder('Message...').fill(text)
  await page.getByPlaceholder('Message...').press('Enter')
  await userBubble(page, text).waitFor()
  await shoot(page, 'sent', size)
  if (baseline) {
    await page.reload({ waitUntil: 'load' })
    await userBubble(page, text).waitFor()
    await shoot(page, 'reloaded', size)
    await ctx.close()
    return
  }

  // The reply settles the bubble (the optimistic turn gives way to the stored one): a preview opened earlier would go.
  await page
    .locator('div.msg-assistant')
    .filter({ hasText: `Got the files (${size})` })
    .waitFor()
  await page.waitForTimeout(1000)
  const bubble = userBubble(page, text)
  const chips = bubble.locator('.file-chip')
  check(await until(async () => (await chips.count()) === 2), `${size}: the bubble holds two file chips`)
  const labels = await chips.evaluateAll((els) => els.map((e) => e.textContent ?? ''))
  check(
    labels[0]?.includes('swatch.png') === true && labels[1]?.includes('notes.txt') === true,
    `${size}: chips are labelled with the original names (${JSON.stringify(labels)})`
  )
  check(!labels.some((l) => /[0-9a-f]{8}-/.test(l)), `${size}: no chip shows the stored uuid prefix`)

  // The image chip opens the same preview an agent reply's chip opens.
  const image = chips.first()
  // The composer still has focus from the send; on a phone the pane changes shape when it lets go, which would eat the tap.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await page.waitForTimeout(800)
  await image.click()
  const preview = bubble.locator('.file-chip-expanded img.file-chip-image')
  await until(async () => (await preview.count()) > 0)
  const chipBox = await image.boundingBox()
  const panelBox = await bubble.locator('.file-chip-expanded').boundingBox()
  check(
    chipBox !== null && panelBox !== null && chipBox.height < 40 && panelBox.y >= chipBox.y + chipBox.height,
    `${size}: the open preview sits below the chip, and the chip keeps its height (chip ${JSON.stringify(chipBox)}, panel ${JSON.stringify(panelBox)})`
  )
  check(
    await until(async () => (await preview.evaluate((el) => (el as HTMLImageElement).naturalWidth)) > 0),
    `${size}: tapping the image chip shows the image in the preview`
  )
  check(
    (await bubble.getByTestId('fullscreen-toggle').count()) === 1,
    `${size}: the preview has its Full screen button`
  )
  await shoot(page, 'preview', size)

  // The text file chip previews its text.
  await chips.nth(1).click()
  check(
    await until(async () =>
      ((await bubble.locator('.file-chip-expanded').last().textContent()) ?? '').includes('second line')
    ),
    `${size}: tapping the text chip shows its text`
  )

  // From history after a reload.
  await page.reload({ waitUntil: 'load' })
  await userBubble(page, text).waitFor()
  const again = userBubble(page, text).locator('.file-chip')
  check(await until(async () => (await again.count()) === 2), `${size}: after a reload the chips are still there`)
  check(((await again.first().textContent()) ?? '').includes('swatch.png'), `${size}: and keep the original name`)
  await shoot(page, 'reloaded', size)
  await ctx.close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const thread = (await api('POST', '/api/threads', { label: 'Upload chips' })).thread.id as string
  for (const size of ['1440x900', '412x915']) {
    await fetch(`${mock}/mock/script`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pattern: `chips ${size}`,
        response: `Got the files (${size}).`,
        once: true,
        needsTools: true
      })
    })
  }
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    await lane(browser, thread, 1440, 900)
    await lane(browser, thread, 412, 915)
  } finally {
    await browser.close()
  }
}

finish(run)
