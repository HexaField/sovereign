// One real job with the real sd-cli, outside the server. Skipped unless IMAGE_GEN_E2E=1:
// it uses the GPU, about 17 GB of memory and a few minutes. Needs 30 GB available (`free -g`).
//
//   IMAGE_GEN_E2E=1 IMAGE_GEN_BIN=<sd-cli> IMAGE_GEN_LIB=<lib dir> IMAGE_GEN_MODELS=<models dir> \
//     npx vitest run --root ../.. packages/agent-backend/src/image-gen/image-gen.e2e.test.ts
//
// IMAGE_GEN_MODELS holds the four files of the engine facts in AGENTS.md. IMAGE_GEN_OUT is the output dir.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { defaults } from '@sovereign/config'
import { createImageQueue } from './image-gen.js'

const run = process.env.IMAGE_GEN_E2E === '1'

describe.skipIf(!run)('image generation with the real sd-cli', () => {
  it(
    'makes a 512x512 text-to-image in 8 steps under the systemd scope cap',
    async () => {
      const models = process.env.IMAGE_GEN_MODELS!
      const out = process.env.IMAGE_GEN_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-e2e-'))
      const sent: string[] = []
      const queue = createImageQueue({
        config: () => ({
          ...structuredClone(defaults.imageGen),
          enabled: true,
          binary: process.env.IMAGE_GEN_BIN!,
          libraryPath: process.env.IMAGE_GEN_LIB ?? '',
          models: {
            diffusion: path.join(models, 'qwen_image_2.1-Q8_0.gguf'),
            textEncoder: path.join(models, 'Qwen3VL-8B-Instruct-Q8_0.gguf'),
            visionEncoder: path.join(models, 'mmproj-Qwen3VL-8B-Instruct-F16.gguf'),
            vae: path.join(models, 'vae', 'qwen_image_2.1_vae_bf16.safetensors')
          },
          outputDir: out
        }),
        dataDir: out,
        notify: (_thread, text) => {
          sent.push(text)
        }
      })
      const t0 = Date.now()
      const job = queue.submit({
        threadKey: 'e2e',
        prompt: 'a red fox sitting in a snowy forest, soft morning light, photograph',
        width: 512,
        height: 512,
        steps: 8,
        seed: 42
      })
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 19 * 60_000, interval: 1000 })
      console.log(`image-gen e2e: ${Math.round((Date.now() - t0) / 1000)} s -> ${job.outputPath}`)
      console.log(sent.join('\n'))
      expect(sent[0]).toMatch(/^\[Image done: /)
      expect(fs.statSync(job.outputPath).size).toBeGreaterThan(10_000)
    },
    20 * 60_000
  )
})
