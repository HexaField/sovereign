// UI lane: a video file opened from a file chip and from the workspace file panel.
//
// Makes a short test video with ffmpeg (or takes the one in SWT_VIDEO), copies it
// into an org root inside the Sovereign container, and then, in a browser:
//   1. sends a chat message that names the video and clicks its file chip: the chip's
//      panel must hold a <video> on /api/files/view/<path> and the page must not crash;
//   2. opens the video in the workspace file panel from the tree: the same <video>;
//   3. checks the player loaded (readyState, duration), seeks, and sees the server
//      answer that seek with 206 Partial Content and a matching Content-Range;
//   4. checks neither view got the file as text (/api/files/read and /workspace/read
//      send binary: true and no content) and the page raised no error.
//
//   ./wind-tunnel/run.sh --ui --ui-script file-video
//   SWT_VIDEO=/path/to/clip.mp4 ./wind-tunnel/run.sh --ui --ui-script file-video
//
// --baseline (a build without the fix) takes the same screenshots and checks nothing.
//
// SAFETY: like the runner, it refuses the production port (lib.ts).

import { chromium, type Page, type Response } from 'playwright-core'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const ROOT = '/app/.wt-fixtures/video-viewer'
const ORG_NAME = 'Video project'
const VIDEO_NAME = 'clip.mp4'
const VIDEO = `${ROOT}/${VIDEO_NAME}`
const GENERATED_SECONDS = 20

const composeFile = fileURLToPath(new URL('../../docker/docker-compose.yml', import.meta.url))
const compose = async (...args: string[]): Promise<void> => {
  await promisify(execFile)('docker', ['compose', '-f', composeFile, ...args], { timeout: 120_000 })
}

/** The video to serve: SWT_VIDEO, or a generated H.264 + AAC clip with a keyframe a second. */
async function makeVideo(): Promise<{ file: string; seconds: number }> {
  const given = process.env.SWT_VIDEO
  const file = given ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'swt-video-')), VIDEO_NAME)
  if (!given) {
    await promisify(execFile)(
      'ffmpeg',
      ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=25:duration=${GENERATED_SECONDS}`]
        .concat(['-f', 'lavfi', '-i', `sine=frequency=440:duration=${GENERATED_SECONDS}`])
        .concat(['-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]),
      { timeout: 120_000 }
    )
  }
  const probe = await promisify(execFile)('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'csv=p=0',
    file
  ])
  return { file, seconds: Number(probe.stdout.trim()) }
}

async function seed(file: string): Promise<void> {
  await compose('exec', '-T', 'sovereign', 'mkdir', '-p', ROOT)
  await compose('cp', file, `sovereign:${VIDEO}`)
  await api('POST', '/api/orgs', { name: ORG_NAME, path: ROOT })
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

async function shoot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(500)
  const target = path.join(outDir, `${prefix}-file-video-${name}.png`)
  await page.screenshot({ path: target })
  console.log(`  📸 ${target}`)
}

interface PlayerState {
  readyState: number
  duration: number
  src: string
  error: string | null
}

const playerState = (page: Page, selector: string): Promise<PlayerState> =>
  page.locator(selector).evaluate((v) => {
    const el = v as HTMLVideoElement
    return {
      readyState: el.readyState,
      duration: el.duration,
      src: el.getAttribute('src') ?? '',
      error: el.error ? `code ${el.error.code}` : null
    }
  })

/** Seeks to the middle and returns the 206 responses the server gave from then on. */
async function seekAndCollect(page: Page, selector: string, seconds: number, ranges: Response[]): Promise<number> {
  const before = ranges.length
  await page.locator(selector).evaluate(async (v, to) => {
    const el = v as HTMLVideoElement
    await new Promise<void>((resolve) => {
      el.addEventListener('seeked', () => resolve(), { once: true })
      el.currentTime = to
    })
  }, seconds / 2)
  await until(async () => ranges.length > before, 5000)
  return ranges.length - before
}

async function run(): Promise<void> {
  console.log(`${baseline ? 'Baseline' : 'Checking'}: ${base}`)
  await waitUntilSteady()
  const { file, seconds } = await makeVideo()
  await seed(file)
  const threadId = (await api('POST', '/api/threads', { label: 'Video viewer' })).thread.id

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--autoplay-policy=no-user-gesture-required']
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'laptop'))
    const errors: string[] = []
    // What the server sent for the video on the two read routes: the panel asks for the size, never the bytes.
    const reads: Promise<{ url: string; status: number; body: any }>[] = []
    const ranges: Response[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('crash', () => errors.push('page crashed'))
    page.on('response', (r) => {
      const p = new URL(r.url()).pathname
      if (p === '/api/files/read' || p === '/api/files/workspace/read')
        reads.push(r.json().then((body) => ({ url: r.url(), status: r.status(), body })))
      if (new URL(r.url()).pathname.endsWith(VIDEO_NAME) && r.status() === 206) ranges.push(r)
    })

    await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })
    await page.getByText('Video viewer', { exact: true }).first().waitFor({ timeout: 20_000 })
    await page.addStyleTag({ content: STYLE })

    // 1. The file chip. The chat shows a path as a chip once the file is known.
    const composer = page.locator('textarea').first()
    await composer.fill(`The video is at ${VIDEO} for you`)
    await composer.press('Enter')
    const chip = page.locator(`.file-chip[data-file-path="${VIDEO}"]`).first()
    await chip.waitFor({ timeout: 30_000 })
    await chip.click()
    const chipVideo = '.file-chip-expanded video'
    await page.locator(chipVideo).waitFor({ timeout: 10_000 })
    await until(async () => (await playerState(page, chipVideo)).readyState >= 1, 15_000)
    await shoot(page, 'chip')
    const chipState = await playerState(page, chipVideo)
    const chipSeek = await seekAndCollect(page, chipVideo, seconds, ranges)
    console.log(`  chip: ${JSON.stringify(chipState)}, ${chipSeek} range response(s) on seek`)
    if (!baseline) {
      check(chipState.src === `/api/files/view${VIDEO}`, `the chip's <video> plays the view URL (${chipState.src})`)
      check(chipState.error === null, `the chip's video has no error (${chipState.error})`)
      check(chipState.readyState >= 1, `the chip's video loaded its metadata (readyState ${chipState.readyState})`)
      check(
        Math.abs(chipState.duration - seconds) < 1,
        `the chip's video lasts ${seconds.toFixed(1)} s (${chipState.duration})`
      )
      check(chipSeek > 0, 'a seek in the chip made the server answer 206 Partial Content')
    }
    await page.locator('.file-chip-expanded-close').click()

    // 2. The workspace file panel, from the tree.
    ranges.length = 0
    await page.getByTestId('file-drawer-toggle').click()
    const row = page.locator(`[data-tree-path="${VIDEO}"]`)
    if (!(await row.isVisible())) await page.locator('button').filter({ hasText: ORG_NAME }).last().click()
    await row.waitFor({ timeout: 10_000 })
    await row.click()
    const panelVideo = '[data-testid="file-content"] video, video:not(.file-chip-video)'
    await page.locator(panelVideo).first().waitFor({ timeout: 10_000 })
    await until(async () => (await playerState(page, panelVideo)).readyState >= 1, 15_000)
    await shoot(page, 'workspace')
    const panelState = await playerState(page, panelVideo)
    const panelSeek = await seekAndCollect(page, panelVideo, seconds, ranges)
    const ok = ranges[0]
    const total = Number(ok?.headers()['content-range']?.split('/')[1])
    console.log(`  panel: ${JSON.stringify(panelState)}, ${panelSeek} range response(s) on seek`)
    if (ok)
      console.log(`  seek answer: ${ok.status()} ${ok.headers()['content-range']} ${ok.headers()['content-type']}`)
    if (!baseline) {
      check(
        panelState.src.startsWith(`/api/files/view${VIDEO}`),
        `the file panel's <video> plays the view URL (${panelState.src})`
      )
      check(panelState.error === null, `the panel's video has no error (${panelState.error})`)
      check(panelState.readyState >= 1, `the panel's video loaded its metadata (readyState ${panelState.readyState})`)
      check(Math.abs(panelState.duration - seconds) < 1, `the panel's video lasts ${seconds.toFixed(1)} s`)
      check(panelSeek > 0, 'a seek in the panel made the server answer 206 Partial Content')
      check(
        total === fs.statSync(file).size && ok?.headers()['content-type'] === 'video/mp4',
        `the 206 names the whole file's size (${total}) and is video/mp4`
      )

      // 3. Neither view read the video as text, and nothing crashed.
      const sent = await Promise.all(reads)
      const leaked = sent.filter((r) => r.body.content !== '' || r.body.binary !== true)
      console.log(
        `  read requests: ${sent.map((r) => `${new URL(r.url).pathname} binary=${r.body.binary} bytes=${r.body.content?.length}`).join('; ') || 'none'}`
      )
      check(
        leaked.length === 0,
        `the server sent no content for the video (${JSON.stringify(leaked.map((r) => r.url))})`
      )
      check(errors.length === 0, `no page errors ${errors.join(' | ')}`)
      check(await page.evaluate(() => document.body.innerText.length > 0), 'the page is still alive')
    }
  } finally {
    await browser.close()
  }
}

finish(run)
