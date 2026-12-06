import { describe, it, expect } from 'vitest'
import { checkFit, expectedBytes, GIB, type FitInput } from './rules.js'

const rules = {
  sizeFactor: 1.5,
  keepRamFreeGiB: 40,
  gttHeadroomGiB: 3,
  gttReserveGiB: 4,
  bigModelGiB: 10,
  soloModelGiB: 50
}

const input = (patch: Partial<FitInput> & { file?: number; ram?: number; gtt?: number } = {}): FitInput => ({
  model: { fileBytes: (patch.file ?? 8) * GIB, kvBytes: GIB },
  machine: { ramTotal: 128 * GIB, ramAvailable: (patch.ram ?? 80) * GIB, gttFree: (patch.gtt ?? 40) * GIB },
  freedBytes: patch.freedBytes ?? 0,
  others: patch.others ?? [],
  rules
})

describe('memory rules', () => {
  it('expects the file times the factor plus the KV cache', () => {
    expect(expectedBytes({ fileBytes: 10 * GIB, kvBytes: 2 * GIB }, rules)).toBe(17 * GIB)
  })

  it('lets a model that fits run', () => {
    expect(checkFit(input())).toEqual({ reasons: [], forceable: false })
  })

  it('keeps 40 GB of memory spare', () => {
    // 8 GiB file: 13 GiB expected. 52 GiB leaves 12 GiB over the spare 40.
    const fit = checkFit(input({ ram: 52 }))
    expect(fit.reasons).toEqual(['Needs 13 GB of memory. 12 GB is free after keeping 40 GB spare.'])
    expect(fit.forceable).toBe(true)
    expect(checkFit(input({ ram: 53 })).reasons).toEqual([])
  })

  it('wants the file plus 3 GiB inside free GPU memory less 4 GiB', () => {
    const fit = checkFit(input({ gtt: 14 }))
    expect(fit.reasons).toEqual(['Needs 11 GB of GPU memory. 10 GB is free.'])
    expect(fit.forceable).toBe(true)
    expect(checkFit(input({ gtt: 15 })).reasons).toEqual([])
  })

  it('counts what the replaced model gives back', () => {
    expect(checkFit(input({ ram: 45, gtt: 6, freedBytes: 10 * GIB })).reasons).toEqual([])
  })

  it('skips the GPU rule on a machine that does not report GPU memory', () => {
    const base = input()
    expect(checkFit({ ...base, machine: { ramTotal: 128 * GIB, ramAvailable: 80 * GIB } }).reasons).toEqual([])
  })

  it('allows one large model at a time, and force does not change that', () => {
    const fit = checkFit(input({ file: 20, others: [{ label: 'Voice', fileBytes: 11 * GIB }] }))
    expect(fit.reasons).toEqual(['Stop Voice first. Only one large model runs at a time.'])
    expect(fit.forceable).toBe(false)
    expect(checkFit(input({ file: 20, others: [{ label: 'Voice', fileBytes: 5 * GIB }] })).reasons).toEqual([])
  })

  it('runs nothing beside a model over 50 GiB', () => {
    const big = { ram: 128, gtt: 100 }
    const small = [{ label: 'Embeddings', fileBytes: GIB }]
    expect(checkFit(input({ ...big, file: 51, others: small })).reasons).toEqual([
      'Too large to run beside others. Stop Embeddings first.'
    ])
    expect(checkFit(input({ ...big, file: 2, others: [{ label: 'Main', fileBytes: 60 * GIB }] })).reasons).toEqual([
      'Stop Main first. It is too large to run beside others.'
    ])
    expect(checkFit(input({ ...big, file: 51 })).reasons).toEqual([])
  })
})
