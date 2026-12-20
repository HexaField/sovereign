// One real job against a real images endpoint, outside the server. Skipped unless IMAGE_GEN_ENDPOINT is set.
//
//   IMAGE_GEN_ENDPOINT=http://127.0.0.1:8790 \
//     npx vitest run --root ../.. packages/agent-backend/src/image-gen/image-gen.e2e.test.ts
//
// Optional: IMAGE_GEN_API_KEY, IMAGE_GEN_MODEL, IMAGE_GEN_STEPS, IMAGE_GEN_CFG, IMAGE_GEN_EXTRA_ARGS (JSON, e.g.
// {"sample_params":{"custom_sigmas":[1,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0]}} for a
// stable-diffusion.cpp Turbo model), IMAGE_GEN_REFERENCE (absolute path of a PNG: runs an edit too),
// IMAGE_GEN_OUT (output dir), IMAGE_GEN_SIZE (side in pixels, default 512).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { defaults } from '@sovereign/config'
import { createImageQueue } from './image-gen.js'

const endpoint = process.env.IMAGE_GEN_ENDPOINT

describe.skipIf(!endpoint)('image generation against a real endpoint', () => {
  it(
    'makes a text-to-image and, with IMAGE_GEN_REFERENCE, an edit',
    async () => {
      const env = process.env
      const out = env.IMAGE_GEN_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-e2e-'))
      const sent: string[] = []
      const queue = createImageQueue({
        config: () => ({
          ...structuredClone(defaults.imageGen),
          enabled: true,
          endpoint: endpoint!,
          apiKey: env.IMAGE_GEN_API_KEY ?? '',
          model: env.IMAGE_GEN_MODEL ?? '',
          outputDir: out,
          defaults: {
            steps: Number(env.IMAGE_GEN_STEPS ?? 8),
            cfgScale: Number(env.IMAGE_GEN_CFG ?? 1),
            sampler: 'euler'
          },
          extraArgs: env.IMAGE_GEN_EXTRA_ARGS ? JSON.parse(env.IMAGE_GEN_EXTRA_ARGS) : {},
          timeoutMs: 10 * 60_000
        }),
        dataDir: out,
        notify: (_thread, text) => {
          sent.push(text)
        }
      })
      const side = Number(env.IMAGE_GEN_SIZE ?? 512)
      const jobs = [
        queue.submit({
          threadKey: 'e2e',
          prompt: 'a red fox sitting in a snowy forest, soft morning light, photograph',
          width: side,
          height: side,
          seed: 42
        })
      ]
      if (env.IMAGE_GEN_REFERENCE) {
        jobs.push(
          queue.submit({
            threadKey: 'e2e',
            prompt: 'make it a night scene',
            reference: env.IMAGE_GEN_REFERENCE,
            seed: 42
          })
        )
      }
      const t0 = Date.now()
      await vi.waitFor(() => expect(sent).toHaveLength(jobs.length), { timeout: 10 * 60_000, interval: 500 })
      console.log(`image-gen e2e: ${Math.round((Date.now() - t0) / 1000)} s`)
      console.log(sent.join('\n'))
      for (const [i, job] of jobs.entries()) {
        expect(sent[i]).toMatch(/^\[Image done: /)
        const bytes = fs.readFileSync(job.outputPath)
        expect(bytes.subarray(1, 4).toString()).toBe('PNG')
        expect(bytes.length).toBeGreaterThan(1000)
      }
    },
    10 * 60_000
  )
})
