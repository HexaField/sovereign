import { describe, expect, it } from 'vitest'
import { change, merged, task } from './test-fixtures.js'
import {
  needsAttention,
  nodeState,
  STATE_COLORS,
  STATE_WORDS,
  stateColor,
  stateText,
  streamState
} from './state-words.js'

const rev = (state: 'approved' | 'changes_requested' | 'requested') => [{ login: 'sam', state }]

describe('nodeState', () => {
  it('maps a change by its review state', () => {
    expect(nodeState(merged('a/b', 1, 2)).word).toBe('Done')
    expect(nodeState(change('a/b', 2, { state: 'draft' })).word).toBe('Draft')
    expect(nodeState(change('a/b', 3)).word).toBe('In review')
    expect(nodeState(change('a/b', 4, { reviewers: rev('approved') })).word).toBe('Approved')
    expect(nodeState(change('a/b', 5, { reviewers: [...rev('approved'), ...rev('changes_requested')] })).word).toBe(
      'In review'
    )
    expect(nodeState(change('a/b', 6, { state: 'closed' })).word).toBe('Closed')
  })

  it('maps tasks and paused work', () => {
    expect(nodeState(task('t1')).word).toBe('Not started')
    expect(nodeState(task('t2', { state: 'in_progress' })).word).toBe('In progress')
    expect(nodeState(task('t3', { state: 'done' })).word).toBe('Done')
    expect(nodeState(task('t4', { paused: true })).word).toBe('Paused')
  })

  it('shows an open decision over the open states, never over done', () => {
    expect(nodeState(task('t1'), true).word).toBe('Decision open')
    expect(nodeState(task('t2', { state: 'done' }), true).word).toBe('Done')
  })

  it('flags red CI on open work only', () => {
    const red = nodeState(change('a/b', 7, { ci: 'failing' }))
    expect(red).toEqual({ word: 'In review', ciRed: true })
    expect(stateText(red)).toBe('In review, CI red')
    expect(nodeState(merged('a/b', 8, 1, { ci: 'failing' })).ciRed).toBe(false)
  })
})

describe('colours and attention', () => {
  it('gives every state word a colour, and a node its state word colour', () => {
    for (const w of STATE_WORDS) expect(STATE_COLORS[w]).toMatch(/^#[0-9a-f]{6}$/)
    expect(new Set(Object.values(STATE_COLORS)).size).toBe(STATE_WORDS.length)
    expect(stateColor(change('a/b', 2, { state: 'draft' }))).toBe(STATE_COLORS.Draft)
    expect(stateColor(task('t'), true)).toBe(STATE_COLORS['Decision open'])
  })

  it('needs the user only for open work with failed CI or changes requested', () => {
    expect(needsAttention(change('a/b', 1, { ci: 'failing' }))).toBe(true)
    expect(needsAttention(change('a/b', 2, { reviewers: rev('changes_requested') }))).toBe(true)
    expect(needsAttention(change('a/b', 3, { ci: 'pending' }))).toBe(false)
    expect(needsAttention(change('a/b', 4, { state: 'draft' }))).toBe(false)
    expect(needsAttention(change('a/b', 5, { reviewers: rev('approved') }))).toBe(false)
    expect(needsAttention(merged('a/b', 6, 1, { ci: 'failing' }))).toBe(false)
  })
})

describe('streamState', () => {
  it('rolls up done, started and not started', () => {
    expect(streamState([task('a', { state: 'done' }), task('b', { state: 'done' })])).toEqual({
      word: 'Done',
      done: 2,
      total: 2
    })
    expect(streamState([task('a', { state: 'done' }), task('b')])).toEqual({ word: 'In progress', done: 1, total: 2 })
    expect(streamState([task('a'), change('a/b', 1, { state: 'draft' })]).word).toBe('In progress')
    expect(streamState([task('a'), task('b', { paused: true })])).toEqual({ word: 'Not started', done: 0, total: 2 })
  })

  it('leaves cancelled items out, and an empty stream is not started', () => {
    expect(streamState([task('a', { state: 'done' }), task('b', { state: 'cancelled' })]).word).toBe('Done')
    expect(streamState([])).toEqual({ word: 'Not started', done: 0, total: 0 })
  })
})
