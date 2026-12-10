import { describe, it, expect, vi } from 'vitest'
import {
  addressPattern,
  followUps,
  needsWording,
  participantOptions,
  phrases,
  plainSpeech,
  presenceState,
  spokenForm,
  spokenMessages,
  threadCreateBody,
  whenQuiet
} from './call-options.ts'

const create = (argv: string[]) => threadCreateBody(participantOptions(argv), 'room-abc', 'http://127.0.0.1:5830')

describe('the call thread the participant asks for', () => {
  it('names its tile and leaves harness, model and input to the server config', () => {
    expect(create(['--sovereign', 'http://127.0.0.1:4100'])).toEqual({
      label: 'Call: room-abc',
      toolProfile: 'call',
      ephemeral: true,
      tile: 'http://127.0.0.1:5830'
    })
  })

  it('passes --harness and --model through', () => {
    expect(create(['--harness', 'claude', '--model', 'sonnet'])).toMatchObject({ harness: 'claude', model: 'sonnet' })
  })

  it('passes waker input as listen', () => {
    const argv = [
      '--sovereign',
      'http://127.0.0.1:4100',
      '--input',
      'waker',
      '--perspective',
      'p-1',
      '--record',
      'ad4m://obj/abc'
    ]
    expect(create(argv).listen).toEqual({ mode: 'waker', perspective: 'p-1', record: 'ad4m://obj/abc' })
    expect(create(['--input', 'stt']).listen).toEqual({ mode: 'stt' })
  })

  it('refuses an unknown input, and waker input without a Sovereign server', () => {
    expect(() => participantOptions(['--input', 'ears'])).toThrow(/--input/)
    expect(() => participantOptions(['--input', 'waker'])).toThrow(/--sovereign/)
  })

  it('refuses a flag with no value', () => {
    expect(() => participantOptions(['--harness'])).toThrow(/--harness/)
    expect(() => participantOptions(['--harness', '--model', 'm'])).toThrow(/--harness/)
  })
})

describe('what the participant says about itself', () => {
  it('names no owner unless told to', () => {
    const said = phrases(participantOptions([]))
    expect(said.system).toMatch(/^You are Hex, an assistant, /)
    expect(said.system).toContain('runs locally on this machine')
    expect(said.greeting(true)).toBe('Hi, Hex here. Everything I hear and say in this call stays on this machine.')
  })

  it('takes the name and the owner from the options', () => {
    const said = phrases(participantOptions(['--name', 'Ada', '--owner', 'Alex']))
    expect(said.system).toMatch(/^You are Ada, Alex's assistant, /)
    expect(said.greeting(true)).toBe("Hi, Ada here. Everything I hear and say in this call stays on Alex's machine.")
  })

  it('claims nothing about where the call goes when it is not all local', () => {
    expect(phrases(participantOptions([])).greeting(false)).toBe('Hi, Hex here.')
  })

  it('hears its own name', () => {
    expect(addressPattern('Hex').test('hecks, are you there?')).toBe(true)
    expect(addressPattern('Ada').test('Ada, are you there?')).toBe(true)
    expect(addressPattern('Ada').test('Hex, are you there?')).toBe(false)
    expect(addressPattern('Ada').test('adapter')).toBe(false)
  })
})

describe('the WE presence the participant beats', () => {
  it('holds one live call activity for the room, with the record WE named the room after', () => {
    expect(presenceState('did:key:hex', 'call:ad4m://obj/abc', 'neighbourhood://n', true, 7)).toEqual({
      agentId: 'did:key:hex',
      updatedAt: 7,
      availability: 'available',
      activities: [
        {
          type: 'call',
          id: 'call:ad4m://obj/abc',
          media: { audioEnabled: true, videoEnabled: true, screenShareEnabled: false },
          anchor: { datasetUri: 'neighbourhood://n' },
          record: 'ad4m://obj/abc'
        }
      ]
    })
  })

  it('names no record for a room that is not a call record', () => {
    expect(presenceState('did:key:hex', 'test-room', 'neighbourhood://n', true).activities[0]).not.toHaveProperty(
      'record'
    )
  })

  it('holds no activity once the participant leaves', () => {
    expect(presenceState('did:key:hex', 'call:ad4m://obj/abc', 'neighbourhood://n', false).activities).toEqual([])
  })
})

describe('which lines start a turn', () => {
  const gate = () => followUps(addressPattern('Hex'), 20_000)
  /** Alex names the assistant and the answer is spoken until `at`. */
  const answered = (at: number) => {
    const g = gate()
    g.addressed('Alex')
    g.answering()(at)
    return g
  }

  it('a line that names the assistant starts one', () => {
    expect(gate().startsTurn('Alex', 'Hex, are you there?', 0)).toBe(true)
    expect(gate().startsTurn('Alex', 'are you there?', 0)).toBe(false)
  })

  it('the speaker who got a spoken answer follows up without the name', () => {
    expect(answered(1000).startsTurn('Alex', 'and tomorrow?', 20_999)).toBe(true)
  })

  it('other speakers do not, unless they name the assistant', () => {
    const g = answered(1000)
    expect(g.startsTurn('Sam', 'see you tomorrow', 2000)).toBe(false)
    expect(g.startsTurn('Sam', 'Hex, and me?', 2000)).toBe(true)
  })

  it('the window expires', () => {
    expect(answered(1000).startsTurn('Alex', 'and tomorrow?', 21_000)).toBe(false)
  })

  it('a turn that ends silent opens no window and extends none', () => {
    const g = answered(1000)
    g.addressed('Alex')
    g.ended()
    expect(g.startsTurn('Alex', 'so anyway', 21_000)).toBe(false)
    const silent = gate()
    silent.addressed('Alex')
    silent.ended()
    expect(silent.startsTurn('Alex', 'so anyway', 1)).toBe(false)
  })

  it('speech with no addressed line before it, such as the answer from presence, opens no window', () => {
    const g = answered(1000)
    g.answering()(30_000)
    expect(g.startsTurn('Alex', 'and tomorrow?', 30_001)).toBe(false)
  })

  it('speech after a silent turn, such as a later answer from presence, opens no window', () => {
    const g = gate()
    g.addressed('Alex')
    g.ended()
    g.answering()(5000)
    expect(g.startsTurn('Alex', 'and tomorrow?', 6000)).toBe(false)
  })

  it('the window opens when the speech is heard, even if the turn ended first', () => {
    const g = gate()
    g.addressed('Alex')
    const heard = g.answering()
    g.ended()
    heard(5000)
    expect(g.startsTurn('Alex', 'and tomorrow?', 24_999)).toBe(true)
  })
})

describe('leaving once the goodbye is spoken', () => {
  const waiting = async (quiet: () => boolean) => {
    const done = vi.fn()
    void whenQuiet(quiet, 15_000).then(done)
    return done
  }

  it('waits until nothing is being said', async () => {
    vi.useFakeTimers()
    let quiet = false
    const done = await waiting(() => quiet)
    await vi.advanceTimersByTimeAsync(5000)
    expect(done).not.toHaveBeenCalled()
    quiet = true
    await vi.advanceTimersByTimeAsync(200)
    expect(done).toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('waits 15 s at most', async () => {
    vi.useFakeTimers()
    const done = await waiting(() => false)
    await vi.advanceTimersByTimeAsync(14_800)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    expect(done).toHaveBeenCalled()
    vi.useRealTimers()
  })
})

describe('the spoken form of a reply', () => {
  const reply = '**Two** PRs are open:\n- `#82`\n- `#83` 🎉'

  it('asks for a rewrite of the reply as it was written', () => {
    const [system, user, ...rest] = spokenMessages(reply)
    expect(system.role).toBe('system')
    expect(system.content).toContain('one to three short spoken sentences')
    expect(system.content).not.toContain('SKIP')
    expect(system.content).toContain('Keep every fact and add none. Do not add greetings, offers or questions.')
    expect(system.content).toContain('Replace file paths and URLs with a short plain name (the file or site name).')
    expect(user).toEqual({ role: 'user', content: reply })
    expect(rest).toEqual([])
  })

  it('is the rewrite, without markup', async () => {
    const complete = vi.fn(async () => '<think></think>\n**Two** are open, 82 and 83.')
    expect(await spokenForm(reply, complete, () => {})).toBe('Two are open, 82 and 83.')
    expect(complete).toHaveBeenCalledWith(spokenMessages(reply))
  })

  it.each([
    [
      'the model fails',
      async () => {
        throw new Error('LLM 500')
      }
    ],
    ['the model returns nothing', async () => '<think>hm</think> ']
  ])('is the reply itself, cleaned, when %s', async (_name, complete) => {
    const failed = vi.fn()
    expect(await spokenForm(reply, complete, failed)).toBe(plainSpeech(reply))
    expect(plainSpeech(reply)).toBe('Two PRs are open:\n- 82\n- 83')
    expect(failed).toHaveBeenCalledTimes(1)
  })
})

describe('which replies need wording', () => {
  it.each([
    'Yes.',
    'Paris.',
    'Four times three is twelve.',
    "Hey Nico! What's up?",
    'Still seven — a leap year only adds a day to the calendar year, making it 366.',
    'PR #82 is merged, and it is 24/7 and/or 3.5 hours.',
    'The meeting is on 10/12/2026 at 14:00.',
    '<think>**hm**</think> Two are open.',
    'a'.repeat(300)
  ])('speaks %j as it is', async (text) => {
    expect(needsWording(text)).toBe(false)
    const complete = vi.fn(async () => 'Something else.')
    expect(await spokenForm(text, complete, () => {})).toBe(text.replace('<think>**hm**</think>', '').trim())
    expect(complete).not.toHaveBeenCalled()
  })

  it.each([
    ['a heading', '## Today\nStand-up at ten.'],
    ['a bullet list', 'Open:\n- one\n- two'],
    ['a numbered list', '1. one\n2. two'],
    ['bold', '**PR 82** is merged.'],
    ['underscore emphasis', 'It is _really_ done.'],
    ['inline code', 'Run `pnpm test` first.'],
    ['a code fence', '```\nls\n```'],
    ['a table', '| a | b |\n| 1 | 2 |'],
    ['a link', 'See [the diff](diff).'],
    ['a URL', 'See https://example.com for it.'],
    ['a www address', 'It is on www.example.com now.'],
    ['a relative path', 'The fix is in packages/server/src/index.ts.'],
    ['a file in a folder', 'Look at src/index.ts.'],
    ['an absolute path', 'It is in /etc/hosts.'],
    ['a home path', 'It is in ~/notes.'],
    ['emoji', 'The build passed ✅.'],
    ['more than 300 characters', 'a'.repeat(301)]
  ])('words a reply with %s', (_name, text) => {
    expect(needsWording(text)).toBe(true)
  })
})
