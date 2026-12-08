// The browser binary, its flags and the environment report. The binary is
// always the Chromium that Playwright installs for the `playwright-core` version
// of this package.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { chromium, type Browser } from 'playwright-core'
import type { BrowserEnvironment } from './types.js'

/** Hardware GL in headless Chromium on Linux. `--enable-gpu` alone does not do it. */
export const GPU_ARGS = ['--ignore-gpu-blocklist', '--use-angle=gl-egl']

export function launchArgs(gpu: boolean): string[] {
  return ['--no-first-run', '--no-default-browser-check', ...(gpu ? GPU_ARGS : [])]
}

/** Thrown when Playwright's Chromium is not installed, so callers can answer 503. */
export class BrowserUnavailableError extends Error {}

export function chromiumInstalled(): boolean {
  try {
    return existsSync(chromium.executablePath())
  } catch {
    return false
  }
}

export function missingBrowserMessage(): string {
  const { version } = createRequire(import.meta.url)('playwright-core/package.json') as { version: string }
  return `browser: Playwright Chromium is not installed. Run \`npx playwright@${version} install chromium\`.`
}

export function isHardware(renderer: string, gpuCompositing: string): boolean {
  if (renderer === 'unavailable' || /swiftshader|llvmpipe|softpipe|software/i.test(renderer)) return false
  return !/software|disabled|unavailable/i.test(gpuCompositing)
}

/** WebGL renderer string, read in a throwaway context so no session page changes. */
export async function readRenderer(browser: Browser): Promise<string> {
  try {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      const renderer: unknown = await page.evaluate(`(() => {
        const gl = document.createElement('canvas').getContext('webgl2')
        const info = gl && gl.getExtension('WEBGL_debug_renderer_info')
        return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unavailable'
      })()`)
      return typeof renderer === 'string' ? renderer : 'unavailable'
    } finally {
      await context.close().catch(() => {})
    }
  } catch {
    return 'unavailable'
  }
}

export interface EnvironmentReport {
  environment: BrowserEnvironment
  /** Full browser command line, for the trace file. */
  commandLine?: string
}

/** Read the feature status at each call: Chromium can fall back to software after launch. */
export async function readEnvironment(browser: Browser, renderer: string, args: string[]): Promise<EnvironmentReport> {
  let info: any
  try {
    const cdp = await browser.newBrowserCDPSession()
    try {
      info = await cdp.send('SystemInfo.getInfo')
    } finally {
      await cdp.detach().catch(() => {})
    }
  } catch {
    /* reported as unknown below */
  }
  const gpuCompositing: string = info?.gpu?.featureStatus?.gpu_compositing ?? 'unknown'
  const rasterization: string = info?.gpu?.featureStatus?.rasterization ?? 'unknown'
  return {
    environment: {
      version: browser.version(),
      renderer,
      gpuCompositing,
      rasterization,
      hardware: isHardware(renderer, gpuCompositing),
      args
    },
    commandLine: info?.commandLine
  }
}
