import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { addModel, readRegistry, unregisteredFiles } from './registry.js'
import { ggufInfo, kvCacheBytes, modelFileBytes } from './gguf.js'
import { fixture, writeGguf } from './testing.js'

const made: string[] = []
const setup = () => {
  const f = fixture({ small: 4096 })
  made.push(f.root)
  return f
}
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('GGUF header', () => {
  it('gives the architecture and the KV bytes per token', () => {
    const f = setup()
    const info = ggufInfo(path.join(f.modelsDir, 'small.gguf'))
    // 4 layers × 2 KV heads × (128 + 128) × 2 bytes.
    expect(info).toEqual({ arch: 'llama', kvBytesPerToken: 4096 })
    expect(kvCacheBytes(info, 1000)).toBe(4096 * 1000)
  })

  it('falls back for a file it cannot read', () => {
    const f = setup()
    const file = path.join(f.root, 'odd.gguf')
    fs.writeFileSync(file, 'not a model')
    expect(ggufInfo(file)).toEqual({})
    expect(kvCacheBytes({}, 10)).toBe(10 * 128 * 1024)
  })

  it('adds up the parts of a split model', () => {
    const f = setup()
    writeGguf(path.join(f.modelsDir, 'big-00001-of-00002.gguf'), 3000)
    writeGguf(path.join(f.modelsDir, 'big-00002-of-00002.gguf'), 2000)
    expect(modelFileBytes(path.join(f.modelsDir, 'big-00001-of-00002.gguf'))).toBe(5000)
  })
})

describe('model registry', () => {
  it('lists the files it does not name: not later parts, not projectors, not incomplete sets', () => {
    const f = setup()
    writeGguf(path.join(f.modelsDir, 'extra', 'new.gguf'), 1000)
    writeGguf(path.join(f.modelsDir, 'big-00001-of-00002.gguf'), 3000)
    writeGguf(path.join(f.modelsDir, 'big-00002-of-00002.gguf'), 2000)
    writeGguf(path.join(f.modelsDir, 'half-00001-of-00002.gguf'), 2000)
    writeGguf(path.join(f.modelsDir, 'mmproj-x.gguf'), 1000)
    expect(unregisteredFiles(readRegistry(f.registryFile))).toEqual([
      { file: 'big-00001-of-00002.gguf', sizeBytes: 5000 },
      { file: path.join('extra', 'new.gguf'), sizeBytes: 1000 }
    ])
  })

  it('adds a model with the build of another, without its alias, keeping the file private', () => {
    const f = setup()
    const raw = JSON.parse(fs.readFileSync(f.registryFile, 'utf8'))
    raw.models.small.server = { bin: '~/llama/llama-server', flags: '--alias small-one --jinja' }
    fs.writeFileSync(f.registryFile, JSON.stringify(raw))
    writeGguf(path.join(f.modelsDir, 'new.gguf'), 2 * 1024 ** 3)

    addModel(f.registryFile, { key: 'new-1', file: 'new.gguf', label: ' New one ', ctx: 8192, basedOn: 'small' })

    const after = JSON.parse(fs.readFileSync(f.registryFile, 'utf8'))
    expect(after.models['new-1']).toMatchObject({
      file: 'new.gguf',
      label: 'New one',
      arch: 'llama',
      size_gib: 2,
      ctx_default: 8192,
      // The path stays as written in the file.
      server: { bin: '~/llama/llama-server', flags: '--jinja' }
    })
    expect(after.models.small.server.flags).toBe('--alias small-one --jinja')
    expect(after.active).toBe('small')
    expect(fs.statSync(f.registryFile).mode & 0o777).toBe(0o600)
    expect(readRegistry(f.registryFile).models['new-1']!.server!.bin).not.toContain('~')
  })

  it('refuses a taken name, an unlisted file and a bad context length', () => {
    const f = setup()
    writeGguf(path.join(f.modelsDir, 'new.gguf'), 1000)
    const add = (patch: object) => () =>
      addModel(f.registryFile, { key: 'n', file: 'new.gguf', label: 'N', ctx: 4096, ...patch })
    expect(add({ key: 'small' })).toThrow(/already/)
    expect(add({ key: '../x' })).toThrow(/short name/)
    expect(add({ file: '../../etc/passwd' })).toThrow(/Choose a model file/)
    expect(add({ file: 'small.gguf' })).toThrow(/Choose a model file/)
    expect(add({ ctx: 3 })).toThrow(/Context length/)
    expect(add({ label: 'a\nb' })).toThrow(/name/)
    expect(add({ basedOn: 'nope' })).toThrow(/not in the list/)
  })

  it('says when there is no model list', () => {
    expect(() => readRegistry('/nonexistent/models.json')).toThrow('No model list found.')
  })
})
