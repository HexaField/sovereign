// The AD4M SDK copy this process runs. Runtime SDK values come from `sdk()`, never
// from a static import, so a new build takes effect without a restart
// (`Ad4mClientManager.reload`). `import type` from '@coasys/ad4m' stays as usual.
//
// Node caches an ES module by its URL, so the copy is imported as
// `lib/index.js?sdk=<hash of that file>`: a new build on disk loads as a new module,
// with its new content-hashed chunk, and an unchanged one is the module already loaded.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export type Ad4mSdk = typeof import('@coasys/ad4m')

export interface SdkCopy {
  module: Ad4mSdk
  /** The version in the SDK's package.json when it was loaded. */
  version: string
}

const packageDir = path.dirname(createRequire(import.meta.url).resolve('@coasys/ad4m/package.json'))

/** Import the SDK build that is on disk now. `sdk()` does not change until `useSdk`. */
export async function loadSdkCopy(dir: string = packageDir): Promise<SdkCopy> {
  const entry = path.join(dir, 'lib', 'index.js')
  const key = createHash('sha256').update(fs.readFileSync(entry)).digest('hex').slice(0, 16)
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')) as { version: string }
  const module = (await import(/* @vite-ignore */ `${pathToFileURL(entry).href}?sdk=${key}`)) as Ad4mSdk
  return { module, version }
}

let current = (await loadSdkCopy()).module

export function sdk(): Ad4mSdk {
  return current
}

export function useSdk(module: Ad4mSdk): void {
  current = module
}
