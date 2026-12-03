import type { WakerSubscription } from '@coasys/ad4m'
import type { Ad4mTypedClient } from './client.js'
import { parseLiteralTarget } from './literal.js'
import { sdk } from './sdk.js'

// The call record feed: WE's call app writes each person's transcript into the call record in
// the AD4M space (a CollectionBlock with `we://kind` call): every spoken line is a TextBlock
// (`we://text`, `we://text_source` "spoken") linked `record ad4m://has_child line`, and the link's
// author is the speaker. This reads those lines: which children are new, and what each says.

const CONTAINER = 'ad4m://Container'
const CHILDREN = 'ad4m://has_child'
const TEXT = 'we://text'
const TEXT_SOURCE = 'we://text_source'
const SPOKEN = 'spoken'
const NAME_PREDICATES = new Set(['sioc://has_username', 'sioc://has_given_name', 'sioc://has_family_name'])

export interface CallSpec {
  /** Subscription id, `call-<threadId>`. */
  id: string
  /** The perspective UUID on the agent's executor. */
  perspective: string
  /** The call record's IRI. */
  record: string
}

/** One child of the call record: the address and the link that put it there. */
export interface ChildLink {
  address: string
  author: string
  /** ISO 8601, the link's. */
  timestamp?: string
}

/** One spoken line, ready for the gate. */
export interface CallLine {
  address: string
  /** Speaker's DID (the link author). */
  author: string
  /** Display name: the profile name when the executor gives one, else a short DID. */
  name: string
  text: string
  /** When the line was said, ms since the epoch (the link's timestamp, else when it was read). */
  at: number
}

/**
 * The `channel-messages` subscription over the call record's children: the shape the executor's
 * `generate_waker_query` makes (rust-executor/src/mcp/tools/subscriptions.rs). `children` covers
 * the `ad4m://has_child` relation. It fires on any change with the whole row set, never for its
 * opening result.
 */
export function callSubscription(spec: CallSpec): WakerSubscription {
  return {
    id: spec.id,
    type: 'channel-messages',
    perspective: spec.perspective,
    channel: spec.record,
    className: CONTAINER,
    query: JSON.stringify({ where: { id: spec.record }, properties: ['children'] })
  }
}

/**
 * The children not delivered yet, and the set to keep. A child gone from the record leaves the
 * set; a child already in it is never offered again, so a later wake with the same rows is empty.
 */
export function diffChildren(
  seen: ReadonlySet<string>,
  current: ChildLink[]
): { fresh: ChildLink[]; seen: Set<string> } {
  const fresh = current.filter((c) => !seen.has(c.address))
  return { fresh, seen: new Set(current.map((c) => c.address)) }
}

/** The record's children with their link authors. */
export async function readChildren(client: Ad4mTypedClient, perspective: string, record: string): Promise<ChildLink[]> {
  const links = await client.perspective.queryLinks(
    perspective,
    new (sdk().LinkQuery)({ source: record, predicate: CHILDREN })
  )
  const byAddress = new Map<string, ChildLink>()
  for (const l of links) {
    const address = l.data?.target
    if (typeof address !== 'string' || !address || byAddress.has(address)) continue
    byAddress.set(address, {
      address,
      author: l.author,
      ...(typeof l.timestamp === 'string' ? { timestamp: l.timestamp } : {})
    })
  }
  return [...byAddress.values()]
}

/** What a child is: a spoken line, something else, or not readable yet (its links may still be on their way). */
export type ChildReading = { kind: 'spoken'; text: string } | { kind: 'other' } | { kind: 'pending' }

/** The text and source links of one child. Text and source are the newest of each. */
export async function readChild(client: Ad4mTypedClient, perspective: string, address: string): Promise<ChildReading> {
  const links = await client.perspective.queryLinks(perspective, new (sdk().LinkQuery)({ source: address }))
  const newest = (predicate: string) =>
    links
      .filter((l) => l.data?.predicate === predicate)
      .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
      .pop()
  const source = newest(TEXT_SOURCE)
  const text = newest(TEXT)
  if (!source) return links.length && !text ? { kind: 'other' } : { kind: 'pending' }
  if (parseLiteralTarget(source.data.target) !== SPOKEN) return { kind: 'other' }
  const words = text ? parseLiteralTarget(text.data.target) : null
  return words ? { kind: 'spoken', text: words } : { kind: 'pending' }
}

/** A DID as a short name: its last six characters. */
export function shortDid(did: string): string {
  return `…${did.slice(-6)}`
}

/** The profile name an executor knows for `did`, else the short DID. Names are cached by the caller. */
export async function displayName(client: Ad4mTypedClient, did: string): Promise<string> {
  try {
    const agent = (await client.agent.byDID(did)) as any
    for (const link of agent?.perspective?.links ?? []) {
      if (link?.data?.source !== 'flux://profile' || !NAME_PREDICATES.has(link?.data?.predicate ?? '')) continue
      const name = parseLiteralTarget(link?.data?.target ?? '')
      if (name && name.length > 1) return name
    }
  } catch {
    /* no profile: the short DID names them */
  }
  return shortDid(did)
}

/**
 * Read the lines of `fresh` children, in the order they were written. Children by `ownDid` and
 * children that are not spoken TextBlocks are skipped for good (`done`); a child whose links
 * have not all arrived is `pending`, to be read again.
 */
export async function readLines(
  client: Ad4mTypedClient,
  perspective: string,
  fresh: ChildLink[],
  ownDid: string,
  nameOf: (did: string) => Promise<string>
): Promise<{ lines: CallLine[]; done: string[]; pending: string[] }> {
  const lines: CallLine[] = []
  const done: string[] = []
  const pending: string[] = []
  const ordered = [...fresh].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
  for (const child of ordered) {
    if (child.author === ownDid) {
      done.push(child.address)
      continue
    }
    let reading: ChildReading
    try {
      reading = await readChild(client, perspective, child.address)
    } catch {
      reading = { kind: 'pending' }
    }
    if (reading.kind === 'pending') {
      pending.push(child.address)
      continue
    }
    done.push(child.address)
    if (reading.kind !== 'spoken') continue
    const said = child.timestamp ? Date.parse(child.timestamp) : NaN
    lines.push({
      address: child.address,
      author: child.author,
      name: await nameOf(child.author),
      text: reading.text,
      at: Number.isFinite(said) ? said : Date.now()
    })
  }
  return { lines, done, pending }
}
