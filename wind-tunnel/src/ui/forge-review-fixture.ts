// The change-review fixture (fixtures/forge-review): a pantry repo whose pull request #7 has a computed structure
// and a description with a change-map block. Shared by forge-review-shots (the Forge card) and thread-work-shots
// (the same card opened from a thread's Work tab).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/forge-review')
export const BRANCH = 'feat/reservation-ledger'
/** A later commit on top of the head (build-repo.sh): the pull request after a push */
export const PUSH_BRANCH = 'feat/reservation-ledger-push'
export const PANTRY_REPO = 'acme-labs/pantry'
/** The membrane whose config (docker/config.json) holds the pantry repo, its milestones and mental models */
export const PANTRY_MEMBRANE = 'forge-review'
/** Where the image keeps the checkout; the org is its parent folder (sovereign.Dockerfile) */
export const ORG_PATH = '/app/.wt-fixtures/forge-review/org'
export const CHECKOUT = `${ORG_PATH}/pantry`
export const PANTRY_NODE = `github:github.com/${PANTRY_REPO}#7`
export const DESCRIPTION = fs.readFileSync(path.join(FIXTURE, 'pr-body.md'), 'utf-8')
export const PANTRY_TITLE = 'Reserve stock while an order is placed'

/** Build the fixture on the host to learn its shas: the same script gives the image's. */
export async function fixtureShas(): Promise<{ base: string; head: string; push: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-'))
  const repo = path.join(dir, 'pantry')
  try {
    await exec('bash', [path.join(FIXTURE, 'build-repo.sh'), repo])
    const sha = async (ref: string) => (await exec('git', ['-C', repo, 'rev-parse', ref])).stdout.trim()
    return { base: await sha('main'), head: await sha(BRANCH), push: await sha(PUSH_BRANCH) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
