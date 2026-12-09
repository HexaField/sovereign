import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { seedConfigDir } from './seed.js'

let tmpDir: string
let configDir: string
let seedDir: string

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-seed-test-'))
  configDir = path.join(tmpDir, 'config')
  seedDir = path.join(tmpDir, 'seed')
  fs.mkdirSync(configDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('seedConfigDir', () => {
  it('copies a missing skill folder with all its files', () => {
    write(path.join(seedDir, 'skills', 'reviewable-pr', 'SKILL.md'), '---\nname: reviewable-pr\n---\n')
    write(path.join(seedDir, 'skills', 'reviewable-pr', 'references', 'guide.md'), 'guide')

    const copied = seedConfigDir(configDir, seedDir)

    expect(copied).toEqual(['reviewable-pr'])
    expect(fs.readFileSync(path.join(configDir, 'skills', 'reviewable-pr', 'SKILL.md'), 'utf8')).toContain(
      'reviewable-pr'
    )
    expect(fs.readFileSync(path.join(configDir, 'skills', 'reviewable-pr', 'references', 'guide.md'), 'utf8')).toBe(
      'guide'
    )
  })

  it('leaves an existing skill folder untouched, even when its content differs', () => {
    write(path.join(seedDir, 'skills', 'reviewable-pr', 'SKILL.md'), 'seed version')
    write(path.join(configDir, 'skills', 'reviewable-pr', 'SKILL.md'), 'user version')
    write(path.join(configDir, 'skills', 'reviewable-pr', 'notes.md'), 'user notes')

    const copied = seedConfigDir(configDir, seedDir)

    expect(copied).toEqual([])
    expect(fs.readFileSync(path.join(configDir, 'skills', 'reviewable-pr', 'SKILL.md'), 'utf8')).toBe('user version')
    expect(fs.readFileSync(path.join(configDir, 'skills', 'reviewable-pr', 'notes.md'), 'utf8')).toBe('user notes')
  })

  it('copies only the skills that are missing', () => {
    write(path.join(seedDir, 'skills', 'alpha', 'SKILL.md'), 'alpha seed')
    write(path.join(seedDir, 'skills', 'beta', 'SKILL.md'), 'beta seed')
    write(path.join(configDir, 'skills', 'alpha', 'SKILL.md'), 'alpha user')

    const copied = seedConfigDir(configDir, seedDir)

    expect(copied).toEqual(['beta'])
    expect(fs.readFileSync(path.join(configDir, 'skills', 'alpha', 'SKILL.md'), 'utf8')).toBe('alpha user')
    expect(fs.readFileSync(path.join(configDir, 'skills', 'beta', 'SKILL.md'), 'utf8')).toBe('beta seed')
  })

  it('is a no-op, without error, when there is no seed folder', () => {
    expect(seedConfigDir(configDir, path.join(tmpDir, 'no-such-seed'))).toEqual([])
    expect(fs.existsSync(path.join(configDir, 'skills'))).toBe(false)
  })

  it('is a no-op when the seed folder has no skills folder', () => {
    fs.mkdirSync(seedDir, { recursive: true })
    expect(seedConfigDir(configDir, seedDir)).toEqual([])
    expect(fs.existsSync(path.join(configDir, 'skills'))).toBe(false)
  })

  it('never deletes: a skill removed from the seed stays in the config dir', () => {
    write(path.join(configDir, 'skills', 'retired', 'SKILL.md'), 'user copy')
    write(path.join(seedDir, 'skills', 'current', 'SKILL.md'), 'seed copy')

    seedConfigDir(configDir, seedDir)

    expect(fs.readFileSync(path.join(configDir, 'skills', 'retired', 'SKILL.md'), 'utf8')).toBe('user copy')
    expect(fs.existsSync(path.join(configDir, 'skills', 'current', 'SKILL.md'))).toBe(true)
  })

  it('skips non-directory entries in the seed skills folder', () => {
    write(path.join(seedDir, 'skills', 'README.md'), 'not a skill')

    expect(seedConfigDir(configDir, seedDir)).toEqual([])
    expect(fs.existsSync(path.join(configDir, 'skills', 'README.md'))).toBe(false)
  })
})
