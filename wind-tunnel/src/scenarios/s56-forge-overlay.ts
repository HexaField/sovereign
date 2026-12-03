// S56: what the Forge costs while nothing happens. Five membranes whose scopes
// overlap on four repos (640 PRs and issues), tasks and epics, twelve running
// subagents with checkouts of PR branches, and PR watches on items that three
// membranes show. Once the history backfill is done, over a minute, with a chat
// message now and then to set off overlay passes:
//
//   auto-link   settles: each picked-up PR is assigned once, never again
//   graphs      none is rebuilt while its inputs stand still
//   events      no forge.updated
//   /health     probed every 100 ms and reported, not asserted: on a container disk,
//               synchronous writes outside the Forge (thread persistence, the bus
//               logger) still stall it; the counters above are what this pins
//   change      an assignment still reaches its membrane's forge.overlay
//
// The container stops twice: the PR watches are seeded (and removed) as the
// watcher's own file, since pr_watch needs a real GitHub. Their polls fail (no
// `gh` in the image), which leaves the watches in place for the run.

import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { waitForThreadIdle } from '../wait.js'

const OWNER = 's56-labs'
const REPOS = ['core', 'app', 'kit', 'docs']
const MEMBRANES = ['s56-all', 's56-front', 's56-tools', 's56-site', 's56-core']
const PULLS = 100
const ISSUES = 60
const SPAWNERS = 3
const PER_SPAWNER = 4
const SUBAGENTS = SPAWNERS * PER_SPAWNER
/** PRs of s56-labs/app (shown by s56-all, s56-front and s56-tools) that a PR watch follows. */
const WATCHED = [41, 42, 43, 44, 45, 46]
const WINDOW_MS = 60_000
const PROBE_MS = 100
const BUDGET = { assigns: 0, forgeUpdated: 0, graphBuilds: 0 }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const nodeId = (repo: string, n: number) => `github:github.com/${OWNER}/${repo}#${n}`
const branch = (repo: string, n: number) => `s56/${repo}-${n}`

function seed() {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
  return {
    viewer: 'hex-agent',
    repos: REPOS.map((repo, r) => ({
      repo: `${OWNER}/${repo}`,
      defaultBranch: 'main',
      issues: Array.from({ length: ISSUES }, (_, i) => ({
        number: PULLS + i + 1,
        title: `${repo}: follow-up ${i + 1}`,
        body: `What is left after #${i + 1}.\n\n${'Details of the report. '.repeat(20)}`,
        author: 'sam-reporter',
        labels: [i % 3 ? 'bug' : 'enhancement'],
        createdAt: at(5000 + r * 100 + i),
        updatedAt: at(300 + r * 10 + i)
      })),
      pulls: Array.from({ length: PULLS }, (_, i) => ({
        number: i + 1,
        title: `${repo}: change ${i + 1}`,
        body: `Part of #${PULLS + (i % ISSUES) + 1}.\n\n${'What the change does. '.repeat(20)}`,
        head: branch(repo, i + 1),
        base: 'main',
        author: i % 2 ? 'alex-dev' : 'kit-bot',
        state: i >= 90 ? 'MERGED' : 'OPEN',
        createdAt: at(4000 + r * 100 + i),
        updatedAt: at(100 + r * 10 + i)
      }))
    }))
  }
}

export const s56ForgeOverlay: Scenario = {
  id: 's56',
  name: 'Forge Overlay Load',
  description:
    'overlapping membranes, 640 forge items, 12 subagents and PR watches: auto-link settles, idle graphs stay built, /health stays fast',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl, mockGithubUrl, sovereignUrl, composeFile } = ctx
    const failures: string[] = []
    const metrics: Record<string, unknown> = {}
    const check = (ok: boolean, what: string) => {
      if (!ok) failures.push(what)
    }
    const compose = (args: string) =>
      execSync(`docker compose -f "${composeFile}" ${args}`, {
        encoding: 'utf-8',
        timeout: 90_000,
        maxBuffer: 256 * 1024 * 1024
      })
    const post = (url: string, body: unknown) =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(
        (r) => {
          if (!r.ok) throw new Error(`POST ${url} → ${r.status}`)
        }
      )
    const until = async (what: string, fn: () => Promise<boolean>, ms: number) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await fn().catch(() => false)) return
        await sleep(500)
      }
      throw new Error(`timed out waiting for ${what}`)
    }
    /** Stop Sovereign, write its PR watch file, start it again. */
    const restartWithWatches = async (watches: unknown[]) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-s56-'))
      fs.mkdirSync(path.join(dir, 'pr-watch'))
      fs.writeFileSync(path.join(dir, 'pr-watch', 'watches.json'), JSON.stringify(watches))
      compose('stop sovereign')
      compose(`cp "${path.join(dir, 'pr-watch')}" sovereign:/data/data/`)
      compose('start sovereign')
      await until('Sovereign after a restart', async () => (await fetch(`${sovereignUrl}/health`)).ok, 60_000)
    }
    const overlayOf = (m: string) => client.get(`/api/forge/overlay?membrane=${m}`)
    const work = async (): Promise<{ overlayRuns: number; graphBuilds: number }> =>
      (await client.get(`/api/forge/status?membrane=${MEMBRANES[0]}`)).work
    const autoLinks = () => compose('logs --no-color sovereign').match(/auto-link \S+ → /g)?.length ?? 0

    const threads: string[] = []
    const thread = async (name: string, membraneId = 's56-front') => {
      const id = (await client.createThread({ label: `swt-s56-${name}`, membraneId })).id as string
      threads.push(id)
      return id
    }

    try {
      // ── Setup ───────────────────────────────────────────────────────────
      await post(`${mockGithubUrl}/mock/github/reset`, {})
      await post(`${mockGithubUrl}/mock/github/seed`, seed())
      const existing = new Set((await client.membranes()).map((m: any) => m.id))
      for (const id of MEMBRANES) {
        if (existing.has(id)) await client.del(`/api/membranes/${id}`)
        await client.post('/api/membranes', { id, name: id, workspaceIds: [] })
      }
      for (const m of MEMBRANES) await client.timed('forge-sync', () => client.post(`/api/forge/sync?membrane=${m}`))

      const owner = await thread('owner', 's56-all')
      const watcher = await thread('watcher')
      const chatter = await thread('chatter')
      const spawners = await Promise.all(Array.from({ length: SPAWNERS }, (_, i) => thread(`spawner-${i}`)))
      for (let i = 0; i < 40; i++) {
        const repo = REPOS[i % REPOS.length]
        await client.post('/api/forge/assign', { membrane: 's56-all', nodeId: nodeId(repo, 60 + i), threadId: owner })
      }
      for (const m of MEMBRANES)
        for (let i = 0; i < 3; i++)
          await client.post(`/api/forge/streams?membrane=${m}`, { membrane: m, name: `s56 epic ${i}` })

      // Checkouts of PR branches, one per subagent (PRs 1…12 of app).
      compose(
        `exec -T sovereign sh -c 'for n in $(seq 1 ${SUBAGENTS}); do d=/data/s56-co/$n; mkdir -p $d && git init -q -b s56/app-$n $d && git -C $d remote add origin https://github.com/${OWNER}/app.git; done'`
      )
      await restartWithWatches(
        WATCHED.map((n) => ({
          id: `s56-watch-${n}`,
          threadKey: watcher,
          repo: `${OWNER}/app`,
          target: { kind: 'pr', number: n },
          events: ['ci', 'comments', 'state'],
          follow: true,
          label: `${OWNER}/app#${n}`,
          shaChanges: 0,
          createdAt: Date.now(),
          expiresAt: Date.now() + 3_600_000
        }))
      )

      await client.connectWs(['chat', 'forge'])
      for (let n = 1; n <= SUBAGENTS; n++) {
        const parent = spawners[(n - 1) % SPAWNERS]
        const tag = String(n).padStart(2, '0')
        // The child's reply is held past the end of the run, so it stays working.
        await post(`${mockLlmUrl}/mock/script`, {
          pattern: `s56-child-${tag}`,
          response: 's56 child done',
          delayMs: 280_000,
          needsTools: true
        })
        await post(`${mockLlmUrl}/mock/script`, {
          pattern: `s56-spawn-${tag}`,
          once: true,
          toolUse: {
            id: `toolu_s56_${tag}`,
            name: 'mcp__sovereign__agents_spawn',
            input: { task: `Work for s56-child-${tag}.`, label: `s56 helper ${tag}`, cwd: `/data/s56-co/${n}` }
          }
        })
        await client.sendMessage(parent, `please s56-spawn-${tag} a helper`)
        await waitForThreadIdle(client, parent, 30_000)
      }

      const seen = async () => {
        const o = await overlayOf('s56-all')
        const subagents = o.overlays.reduce((a: number, x: any) => a + x.subagents.length, 0)
        const watched = o.overlays.filter((x: any) => x.prWatch).length
        return { subagents, watched, claims: o.claims.length }
      }
      await until(
        'the subagents and watches on the overlay',
        async () => {
          const s = await seen()
          return s.subagents === SUBAGENTS && s.watched === WATCHED.length
        },
        60_000
      ).catch(async (err) => {
        throw new Error(`${err.message}: ${JSON.stringify(await seen())}`)
      })
      // History backfill saves a repo cache every few seconds until it ends: not idle yet.
      await until(
        'the history backfill',
        async () => {
          const all = await Promise.all(MEMBRANES.map((m) => client.get(`/api/forge/status?membrane=${m}`)))
          return all.every((s: any) => s.backfill.done)
        },
        120_000
      )
      // Two overlay passes: the first claims happen here, outside the window.
      await sleep(22_000)

      // ── The window ──────────────────────────────────────────────────────
      client.drainWs()
      const linksBefore = autoLinks()
      const before = await work()
      const waits: number[] = []
      const probes: Array<Promise<void>> = []
      const probeErrors: string[] = []
      const probe = setInterval(() => {
        const start = performance.now()
        // A connection of its own: a pooled one the server is just closing would fail the probe, not the server.
        probes.push(
          fetch(`${sovereignUrl}/health`, { headers: { connection: 'close' } })
            .then((r) => r.text())
            .then(
              () => void waits.push(performance.now() - start),
              (err) => void probeErrors.push(String(err.cause?.message ?? err.message))
            )
        )
      }, PROBE_MS)
      try {
        // A chat turn now and then sets off the debounced overlay pass, as busy agents do.
        const end = Date.now() + WINDOW_MS
        for (let i = 0; Date.now() < end; i++) {
          await client.sendMessage(chatter, `s56 tick ${i}`)
          await sleep(Math.min(5000, Math.max(0, end - Date.now())))
        }
      } finally {
        clearInterval(probe)
      }
      await Promise.all(probes)
      const after = await work()
      const forgeUpdated = client.drainWs('forge.updated').length
      const linksAfter = autoLinks()

      waits.sort((a, b) => a - b)
      const pct = (p: number) => waits[Math.min(waits.length - 1, Math.floor(waits.length * p))]
      const timeOf = async (url: string) => {
        const times: number[] = []
        for (let i = 0; i < 5; i++) {
          const start = performance.now()
          await client.get(url)
          times.push(performance.now() - start)
        }
        return times.sort((a, b) => a - b)[2]
      }
      const row = {
        'overlay passes': after.overlayRuns - before.overlayRuns,
        'graph builds': after.graphBuilds - before.graphBuilds,
        'auto-link assigns (before window)': linksBefore,
        'auto-link assigns (window)': linksAfter - linksBefore,
        'forge.updated events': forgeUpdated,
        '/health probes': waits.length,
        '/health errors': probeErrors.length,
        '/health p50 ms': Math.round(pct(0.5)),
        '/health p99 ms': Math.round(pct(0.99)),
        '/health worst ms': Math.round(waits[waits.length - 1]),
        'GET /api/forge median ms': Math.round(await timeOf('/api/forge?membrane=s56-all')),
        'GET /api/forge/overlay median ms': Math.round(await timeOf('/api/forge/overlay?membrane=s56-all'))
      }
      console.table(row)
      Object.assign(metrics, row)
      check(probeErrors.length === 0, `/health probes failed: ${probeErrors.slice(0, 3).join(', ')}`)

      check(
        row['auto-link assigns (window)'] <= BUDGET.assigns,
        `${row['auto-link assigns (window)']} auto-link assigns after the first`
      )
      check(forgeUpdated <= BUDGET.forgeUpdated, `${forgeUpdated} forge.updated events while idle`)
      check(row['graph builds'] <= BUDGET.graphBuilds, `${row['graph builds']} graph builds while idle`)
      const still = await seen()
      check(
        still.subagents === SUBAGENTS,
        `${still.subagents} of ${SUBAGENTS} subagents on the overlay after the window`
      )
      const links = (await client.get('/api/forge?membrane=s56-all')).nodes
      for (const n of WATCHED)
        check(Boolean(links.find((x: any) => x.id === nodeId('app', n))?.taskId), `watched app#${n} has no task`)

      // ── A change still reaches the overlay ─────────────────────────────
      client.drainWs()
      const late = await thread('late')
      const target = nodeId('core', 5)
      await client.post('/api/forge/assign', { membrane: 's56-front', nodeId: target, threadId: late })
      await client
        .waitForWs('forge.overlay', 15_000, (d) => JSON.stringify(d).includes(`"id":"${late}"`))
        .catch(() => check(false, 'a new assignment reached no forge.overlay event'))
    } catch (err: any) {
      failures.push(err.message)
    } finally {
      client.disconnectWs()
      for (const id of threads) await client.deleteThread(id).catch(() => {})
      await restartWithWatches([]).catch((err) => failures.push(`cleanup: ${err.message}`))
      for (const id of MEMBRANES) await client.del(`/api/membranes/${id}`).catch(() => {})
    }

    metrics.failures = failures
    return {
      passed: failures.length === 0,
      summary: failures.length
        ? failures.slice(0, 5).join('; ')
        : `auto-link settled, no idle graph builds, /health worst ${metrics['/health worst ms']} ms`,
      metrics,
      samples: client.samples.filter((s) => s.name.startsWith('forge'))
    }
  }
}
