// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { copyText } from './copy-text.js'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  delete (document as { execCommand?: unknown }).execCommand
})

describe('copyText', () => {
  it('writes through the clipboard API', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    expect(await copyText('/r/a.ts')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('/r/a.ts')
  })

  it('falls back to a hidden textarea when there is no clipboard API (http on a LAN address)', async () => {
    vi.stubGlobal('navigator', {})
    let copied: string | undefined
    ;(document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c) => {
      copied = (document.querySelector('textarea') as HTMLTextAreaElement).value
      return c === 'copy'
    }
    expect(await copyText('/r/b.ts')).toBe(true)
    expect(copied).toBe('/r/b.ts')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('falls back when the clipboard API rejects, and reports false when nothing works', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    ;(document as unknown as { execCommand: () => boolean }).execCommand = () => false
    expect(await copyText('x')).toBe(false)
    expect(document.querySelector('textarea')).toBeNull()
  })
})
