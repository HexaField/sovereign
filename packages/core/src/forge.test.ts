import { describe, it, expect } from 'vitest'
import {
  isBotLogin,
  parseRefKey,
  PR_WATCH_EVENTS_VERSION,
  prWatchCiOnly,
  prWatchHears,
  prWatchWants,
  prWatchWantsCi,
  refKey,
  trustedAuthorsOf,
  type ForgeRef
} from './forge.js'

describe('isBotLogin', () => {
  it('takes a [bot] suffix or a bot name segment, and nothing else', () => {
    for (const l of ['coderabbitai[bot]', 'lal-bot', 'data-bot-coasys', 'Bot_ci', 'BOT'])
      expect(isBotLogin(l)).toBe(true)
    for (const l of ['bob', 'abbot', 'robotics', 'botany-fan', undefined, 3]) expect(isBotLogin(l)).toBe(false)
  })
})

describe('pr_watch events', () => {
  it('expands ci and reviews; a fine kind means only itself', () => {
    expect(prWatchWants(['ci'], 'ci_failed')).toBe(true)
    expect(prWatchWants(['ci'], 'ci_passed')).toBe(true)
    expect(prWatchWants(['reviews'], 'changes_requested')).toBe(true)
    expect(prWatchWants(['reviews'], 'approved')).toBe(true)
    expect(prWatchWants(['reviews'], 'comments')).toBe(false)
    expect(prWatchWants(['ci_failed'], 'ci_passed')).toBe(false)
    expect(prWatchWants(['comments'], 'bot_comments')).toBe(false)
    expect(prWatchWantsCi(['ci_passed', 'state'])).toBe(true)
    expect(prWatchWantsCi(['approved'])).toBe(false)
    expect(prWatchCiOnly(['ci_failed'])).toBe(true)
    expect(prWatchCiOnly(['ci', 'ci_passed'])).toBe(true)
    expect(prWatchCiOnly(['ci', 'approved'])).toBe(false)
  })

  it('hears comments by humans with comments, by bots with bot_comments; reviews by state', () => {
    const v = { eventsVersion: PR_WATCH_EVENTS_VERSION }
    const human = { kind: 'comment', author: 'bob' } as const
    const bot = { kind: 'comment', author: 'coderabbitai[bot]' } as const
    expect(prWatchHears({ ...v, events: ['comments'] }, human)).toBe(true)
    expect(prWatchHears({ ...v, events: ['comments'] }, bot)).toBe(false)
    expect(prWatchHears({ ...v, events: ['bot_comments'] }, bot)).toBe(true)
    expect(prWatchHears({ ...v, events: ['bot_comments'] }, human)).toBe(false)
    const review = (state: string, author = 'lal') => ({ kind: 'review', author, state }) as const
    expect(prWatchHears({ ...v, events: ['approved'] }, review('APPROVED'))).toBe(true)
    expect(prWatchHears({ ...v, events: ['approved'] }, review('CHANGES_REQUESTED'))).toBe(false)
    expect(prWatchHears({ ...v, events: ['changes_requested'] }, review('changes_requested'))).toBe(true)
    expect(prWatchHears({ ...v, events: ['comments'] }, review('COMMENTED'))).toBe(true)
    expect(prWatchHears({ ...v, events: ['comments'] }, review('COMMENTED', 'lal-bot'))).toBe(false)
    expect(prWatchHears({ ...v, events: ['bot_comments'] }, review('COMMENTED', 'lal-bot'))).toBe(true)
    expect(prWatchHears({ ...v, events: ['reviews'] }, review('DISMISSED', 'lal-bot'))).toBe(true)
    expect(prWatchHears({ ...v, events: ['ci'] }, { kind: 'ci_failed' })).toBe(true)
    expect(prWatchHears({ ...v, events: ['ci_passed'] }, { kind: 'ci_failed' })).toBe(false)
  })

  it('a watch stored before the fine kinds keeps its old meaning', () => {
    // No eventsVersion: comments = humans and bots; reviews only with reviews.
    expect(prWatchHears({ events: ['comments'] }, { kind: 'comment', author: 'lal-bot' })).toBe(true)
    expect(prWatchHears({ events: ['comments'] }, { kind: 'review', author: 'bob', state: 'COMMENTED' })).toBe(false)
    expect(prWatchHears({ events: ['reviews'] }, { kind: 'review', author: 'x[bot]', state: 'APPROVED' })).toBe(true)
  })
})

describe('refKey', () => {
  it('writes changes and issues with "#" and branches with "@", and reads them back', () => {
    const pr: ForgeRef = { forge: 'github', host: 'github.com', repo: 'org/repo', kind: 'change', id: '12' }
    const branch: ForgeRef = { forge: 'github', host: 'github.com', repo: 'org/repo', kind: 'branch', id: 'feat/a#b' }
    expect(refKey(pr)).toBe('github:github.com/org/repo#12')
    expect(refKey(branch)).toBe('github:github.com/org/repo@feat/a#b')
    expect(parseRefKey(refKey(pr), 'change')).toEqual(pr)
    expect(parseRefKey(refKey(branch), 'branch')).toEqual(branch)
    expect(parseRefKey('nonsense', 'issue')).toBeUndefined()
  })
})

describe('trustedAuthorsOf', () => {
  const map = { acme: ['Alex-Dev', 'sam-reporter'], '*': ['kit-ops'] }

  it('takes the membrane\'s list, else "*", else none', () => {
    expect(trustedAuthorsOf(map, 'acme')).toMatchObject({ source: 'membrane', logins: ['Alex-Dev', 'sam-reporter'] })
    expect(trustedAuthorsOf(map, 'other')).toMatchObject({ source: '*', logins: ['kit-ops'] })
    expect(trustedAuthorsOf(map, null)).toMatchObject({ source: '*', logins: ['kit-ops'] })
    expect(trustedAuthorsOf({ acme: ['alex-dev'] }, 'other')).toBeUndefined()
    expect(trustedAuthorsOf({}, 'acme')).toBeUndefined()
    expect(trustedAuthorsOf(undefined, 'acme')).toBeUndefined()
  })

  it('compares logins case-insensitively; an empty list trusts nobody', () => {
    const list = trustedAuthorsOf(map, 'acme')!
    expect(list.has('alex-dev')).toBe(true)
    expect(list.has('ALEX-DEV')).toBe(true)
    expect(list.has('Sam-Reporter')).toBe(true)
    expect(list.has('kit-ops')).toBe(false)
    expect(list.has('')).toBe(false)
    expect(trustedAuthorsOf({ acme: [] }, 'acme')!.has('alex-dev')).toBe(false)
  })
})
