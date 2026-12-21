import { describe, it, expect } from 'vitest'
import { splitUploadLines } from './upload-lines.js'

describe('splitUploadLines', () => {
  it('splits trailing attachment lines from the text', () => {
    const text =
      'look at these\n\n📎 shot.png (/data/uploads/ab12cd34-shot.png)\n📎 notes.txt (/data/uploads/ef56ab78-notes.txt)'
    expect(splitUploadLines(text)).toEqual({
      text: 'look at these',
      files: [
        { name: 'shot.png', path: '/data/uploads/ab12cd34-shot.png' },
        { name: 'notes.txt', path: '/data/uploads/ef56ab78-notes.txt' }
      ]
    })
  })

  it('takes a message that is only attachment lines', () => {
    expect(splitUploadLines('📎 a b.png (/d/uploads/1-a b.png)')).toEqual({
      text: '',
      files: [{ name: 'a b.png', path: '/d/uploads/1-a b.png' }]
    })
  })

  it('keeps parentheses in the file name', () => {
    expect(splitUploadLines('📎 pic (1).png (/d/uploads/1-pic (1).png)').files).toEqual([
      { name: 'pic (1).png', path: '/d/uploads/1-pic (1).png' }
    ])
  })

  it('leaves a file that was not uploaded (no absolute path) as text', () => {
    const text = '📎 pic.png (pic.png)'
    expect(splitUploadLines(text)).toEqual({ text, files: [] })
  })

  it('leaves a line in the middle of the text alone', () => {
    const text = '📎 a.png (/d/uploads/1-a.png)\nthen more words'
    expect(splitUploadLines(text)).toEqual({ text, files: [] })
  })

  it('reads history, where the backend adds a `[File attached: …]` line per non-image file after the upload lines', () => {
    const text =
      'see\n\n📎 shot.png (/d/uploads/aa-shot.png)\n📎 notes.txt (/d/uploads/bb-notes.txt)\n[File attached: notes.txt — /d/uploads/cc-notes.txt]'
    expect(splitUploadLines(text)).toEqual({
      text: 'see',
      files: [
        { name: 'shot.png', path: '/d/uploads/aa-shot.png' },
        { name: 'notes.txt', path: '/d/uploads/bb-notes.txt' }
      ]
    })
  })

  it('chips a `[File attached: …]` line that has no upload line (a file sent through the API)', () => {
    expect(splitUploadLines('here\n[File attached: a.csv — /d/uploads/dd-a.csv]')).toEqual({
      text: 'here',
      files: [{ name: 'a.csv', path: '/d/uploads/dd-a.csv' }]
    })
  })

  it('leaves a `[File attached: …]` line without a path as text', () => {
    const text = 'x\n[File attached: a.bin (application/octet-stream) — no content available]'
    expect(splitUploadLines(text)).toEqual({ text, files: [] })
  })

  it('returns plain text unchanged', () => {
    expect(splitUploadLines('hello')).toEqual({ text: 'hello', files: [] })
  })
})
