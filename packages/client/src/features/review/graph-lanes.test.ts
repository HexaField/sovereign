import { describe, expect, it } from 'vitest'
import { branchCommits, layoutLanes } from './graph-lanes.js'

const c = (id: string, ...parents: string[]) => ({ id, parents })

describe('layoutLanes', () => {
  it('keeps a linear branch in one column and colour', () => {
    const { rows, width } = layoutLanes([c('c3', 'c2'), c('c2', 'c1'), c('c1', 'c0'), c('c0')])
    expect(width).toBe(1)
    expect(rows.map((r) => [r.col, r.color])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0]
    ])
    // The tip has nothing coming in; every later row takes its line from above
    expect(rows[0].ins).toEqual([])
    expect(rows[1].ins).toEqual([{ from: 0, color: 0 }])
    expect(rows[0].outs).toEqual([{ to: 0, color: 0 }])
    // The last commit has no parent in the graph
    expect(rows[3].outs).toEqual([])
  })

  it('gives two branches off one base two lanes that meet at the base', () => {
    const { rows, width } = layoutLanes([c('a2', 'a1'), c('b1', 'base'), c('a1', 'base'), c('base')])
    expect(width).toBe(2)
    expect(rows.map((r) => r.col)).toEqual([0, 1, 0, 1])
    expect(rows.map((r) => r.color)).toEqual([0, 1, 0, 1])
    // b's line runs past a1
    expect(rows[2].through).toEqual([{ col: 1, color: 1 }])
    // b waits for the base in its lane; a1's line joins that lane, so one line reaches the base
    expect(rows[1].outs).toEqual([{ to: 1, color: 1 }])
    expect(rows[2].outs).toEqual([{ to: 1, color: 1 }])
    expect(rows[3].ins).toEqual([{ from: 1, color: 1 }])
  })

  it('draws a merge commit with a line to each parent and a new colour for the second', () => {
    const { rows, width } = layoutLanes([c('m', 'p1', 'p2'), c('p1', 'base'), c('p2', 'base'), c('base')])
    expect(width).toBe(2)
    expect(rows[0].outs).toEqual([
      { to: 0, color: 0 },
      { to: 1, color: 1 }
    ])
    expect(rows[1].col).toBe(0)
    expect(rows[2].col).toBe(1)
    expect(rows[2].color).toBe(1)
    // p2's line joined the lane p1 waits in: one line reaches the base
    expect(rows[2].outs).toEqual([{ to: 0, color: 0 }])
    expect(rows[3].ins.map((i) => i.from)).toEqual([0])
  })

  it('joins a line to a lane that already waits for the parent', () => {
    // m's second parent is the commit tip t also waits for
    const { rows } = layoutLanes([c('m', 'x', 'shared'), c('t', 'shared'), c('x', 'shared'), c('shared')])
    expect(rows[0].outs).toEqual([
      { to: 0, color: 0 },
      { to: 1, color: 1 }
    ])
    // t is not waited for: its own lane is the first free one, after m's two
    expect(rows[1].col).toBe(2)
    expect(rows[1].outs).toEqual([{ to: 1, color: 1 }])
  })

  it('follows a branch tip that is an ancestor of another tip', () => {
    // early is a tip, and also the parent of late: one lane, early gets no new line
    const { rows, width } = layoutLanes([c('late', 'early'), c('early', 'base'), c('base')])
    expect(width).toBe(1)
    expect(rows.map((r) => r.col)).toEqual([0, 0, 0])
  })

  it('draws no line to a parent below the cut', () => {
    const { rows } = layoutLanes([c('a', 'b'), c('b', 'gone')])
    expect(rows[1].outs).toEqual([])
  })
})

describe('branchCommits', () => {
  const commits = [c('m', 'a2', 's'), c('a2', 'a1'), c('s', 'base'), c('a1', 'base'), c('base', 'older'), c('older')]
  it('stops at the merge base and includes the merged-in side', () => {
    expect([...branchCommits(commits, 'm', 'base')].sort()).toEqual(['a1', 'a2', 'm', 's'])
  })
  it('takes every ancestor in the graph without a stop', () => {
    expect([...branchCommits(commits, 'a1', null)].sort()).toEqual(['a1', 'base', 'older'])
  })
  it('is empty for a tip that is not in the graph', () => {
    expect(branchCommits(commits, 'nope', null).size).toBe(0)
  })
})
