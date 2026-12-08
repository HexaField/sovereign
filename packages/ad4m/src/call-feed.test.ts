import { describe, it, expect } from 'vitest'
import { callSubscription, diffChildren, readChildren, readLines, shortDid, type ChildLink } from './call-feed.js'

const HEX = 'did:key:z6MkHex'
const ALEX = 'did:key:z6MkAlexAlexAlex'
const RECORD = 'ad4m://obj/abcdefghijklmnopqrstuvwx'
const lit = (s: string) => `literal:string:${encodeURIComponent(s)}`

type L = { author: string; timestamp: string; data: { source: string; predicate: string; target: string } }
const link = (
  source: string,
  predicate: string,
  target: string,
  author = ALEX,
  timestamp = '2026-12-02T10:00:00.000Z'
): L => ({
  author,
  timestamp,
  data: { source, predicate, target }
})

/** A fake perspective holding links; queryLinks filters by source and predicate. */
function client(links: L[]) {
  return {
    perspective: {
      queryLinks: async (_uuid: string, q: { source?: string; predicate?: string }) =>
        links.filter(
          (l) => (!q.source || l.data.source === q.source) && (!q.predicate || l.data.predicate === q.predicate)
        )
    }
  } as any
}

const line = (id: string, text: string | null, source: string | null, by = ALEX, at = '2026-12-02T10:00:01.000Z') => [
  link(RECORD, 'ad4m://has_child', id, by, at),
  ...(text === null ? [] : [link(id, 'we://text', lit(text), by, at)]),
  ...(source === null ? [] : [link(id, 'we://text_source', lit(source), by, at)])
]
const names = async (did: string) => (did === ALEX ? 'Alex' : shortDid(did))

describe('callSubscription', () => {
  it("is a channel-messages subscription over the record's children", () => {
    const sub = callSubscription({ id: 'call-1', perspective: 'p-1', record: RECORD })
    expect(sub).toMatchObject({
      id: 'call-1',
      type: 'channel-messages',
      perspective: 'p-1',
      channel: RECORD,
      className: 'ad4m://Container'
    })
    expect(JSON.parse(sub.query)).toEqual({ where: { id: RECORD }, properties: ['children'] })
  })
})

describe('diffChildren', () => {
  const c = (address: string): ChildLink => ({ address, author: ALEX })
  it('seeded with the existing children, only a new one is fresh', () => {
    const seed = new Set(['a', 'b'])
    const r = diffChildren(seed, [c('a'), c('b'), c('c')])
    expect(r.fresh.map((x) => x.address)).toEqual(['c'])
    expect([...r.seen]).toEqual(['a', 'b', 'c'])
  })
  it('the same rows again are not fresh', () => {
    const r = diffChildren(new Set(['a', 'b']), [c('a'), c('b')])
    expect(r.fresh).toEqual([])
  })
  it('a removed child leaves the set and is not fresh', () => {
    const r = diffChildren(new Set(['a', 'b']), [c('a')])
    expect(r.fresh).toEqual([])
    expect([...r.seen]).toEqual(['a'])
  })
})

describe('readChildren and readLines', () => {
  it("reads the record's children with the link author", async () => {
    const cl = client([...line('t1', 'hello', 'spoken'), link('other', 'ad4m://has_child', 'x')])
    expect(await readChildren(cl, 'p', RECORD)).toEqual([
      { address: 't1', author: ALEX, timestamp: '2026-12-02T10:00:01.000Z' }
    ])
  })

  it("returns spoken lines oldest first with the speaker's name", async () => {
    const links = [
      ...line('t2', 'second', 'spoken', ALEX, '2026-12-02T10:00:05.000Z'),
      ...line('t1', 'first', 'spoken')
    ]
    const cl = client(links)
    const fresh = await readChildren(cl, 'p', RECORD)
    const { lines, done, pending } = await readLines(cl, 'p', fresh, HEX, names)
    expect(lines.map((l) => [l.name, l.text])).toEqual([
      ['Alex', 'first'],
      ['Alex', 'second']
    ])
    expect(lines[0].at).toBe(Date.parse('2026-12-02T10:00:01.000Z'))
    expect(done.sort()).toEqual(['t1', 't2'])
    expect(pending).toEqual([])
  })

  it("skips Hex's own lines and children that are not spoken", async () => {
    const links = [
      ...line('own', 'I am Hex', 'spoken', HEX),
      ...line('typed', 'typed words', 'typed'),
      link(RECORD, 'ad4m://has_child', 'image'),
      link('image', 'we://kind', lit('image')),
      ...line('ok', 'kept', 'spoken')
    ]
    const cl = client(links)
    const { lines, done } = await readLines(cl, 'p', await readChildren(cl, 'p', RECORD), HEX, names)
    expect(lines.map((l) => l.text)).toEqual(['kept'])
    expect(done.sort()).toEqual(['image', 'ok', 'own', 'typed'])
  })

  it('a child whose links have not arrived is pending, not done', async () => {
    const cl = client([...line('late', null, null), ...line('half', 'words', null)])
    const { lines, done, pending } = await readLines(cl, 'p', await readChildren(cl, 'p', RECORD), HEX, names)
    expect(lines).toEqual([])
    expect(done).toEqual([])
    expect(pending.sort()).toEqual(['half', 'late'])
  })

  it('an unnamed speaker is a short DID', async () => {
    const cl = client(line('t', 'hi', 'spoken', 'did:key:z6MkStranger123456'))
    const { lines } = await readLines(cl, 'p', await readChildren(cl, 'p', RECORD), HEX, names)
    expect(lines[0].name).toBe('…123456')
  })
})
