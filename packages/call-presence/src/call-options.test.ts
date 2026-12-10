import { describe, it, expect } from 'vitest'
import { addressPattern, participantOptions, phrases, presenceState, threadCreateBody } from './call-options.ts'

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
