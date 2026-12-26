import { describe, expect, it } from 'vitest'
import { parseGoalOutput, routeGoalModel, type GoalEndpoints } from './goal-model.js'

const endpoints: GoalEndpoints = {
  studio: { baseUrl: 'http://studio.example:8090/v1', local: true },
  cloud: { baseUrl: 'https://api.example/v1', local: false, apiKeySecret: 'cloud-key' }
}
const local = { endpoint: 'studio', model: 'qwen4' }
const cloud = { endpoint: 'cloud', model: 'big' }

describe('routeGoalModel', () => {
  it('runs a private membrane on its local model', () => {
    const r = routeGoalModel('private', { localModel: local }, endpoints)
    expect(r).toEqual({
      ok: true,
      route: 'local',
      target: { endpoint: 'studio', model: 'qwen4', baseUrl: 'http://studio.example:8090/v1', local: true }
    })
  })

  it('never gives a private membrane a cloud route, even when a shared model is set', () => {
    const r = routeGoalModel('private', { sharedModel: cloud }, endpoints)
    expect(r).toMatchObject({ ok: false, reason: 'no-local-model' })
  })

  it('refuses a private membrane when the local model names an endpoint that is not local', () => {
    const r = routeGoalModel('private', { localModel: cloud }, endpoints)
    expect(r).toMatchObject({ ok: false, reason: 'endpoint-not-local' })
  })

  it('refuses a private membrane when the endpoint is not configured', () => {
    const r = routeGoalModel('private', { localModel: { endpoint: 'gone', model: 'm' } }, endpoints)
    expect(r).toMatchObject({ ok: false, reason: 'no-endpoint' })
  })

  it('treats an unknown membrane as private', () => {
    expect(routeGoalModel(undefined, { sharedModel: cloud }, endpoints)).toMatchObject({
      ok: false,
      reason: 'no-local-model'
    })
  })

  it.each(['shared', 'public'] as const)('lets a %s membrane use the shared model, cloud included', (v) => {
    const r = routeGoalModel(v, { localModel: local, sharedModel: cloud }, endpoints)
    expect(r).toMatchObject({
      ok: true,
      route: 'shared',
      target: { endpoint: 'cloud', model: 'big', local: false, apiKeySecret: 'cloud-key' }
    })
  })

  it('falls back to the local model for a shared membrane without a shared model', () => {
    expect(routeGoalModel('shared', { localModel: local }, endpoints)).toMatchObject({ ok: true, route: 'shared' })
  })

  it('skips a shared membrane when no model is set or the endpoint is missing', () => {
    expect(routeGoalModel('shared', {}, endpoints)).toMatchObject({ ok: false, reason: 'no-model' })
    expect(routeGoalModel('shared', { sharedModel: { endpoint: 'gone', model: 'm' } }, endpoints)).toMatchObject({
      ok: false,
      reason: 'no-endpoint'
    })
  })

  it('says why in plain words', () => {
    const r = routeGoalModel('private', {}, endpoints)
    expect(r.ok === false && r.text).toMatch(/private/i)
  })
})

describe('parseGoalOutput', () => {
  const obj = { stateLine: 'On course.', confidence: 0.9 }

  it('parses a bare JSON object', () => {
    expect(parseGoalOutput(JSON.stringify(obj))).toEqual(obj)
  })

  it('parses an object inside a code fence', () => {
    expect(parseGoalOutput('```json\n' + JSON.stringify(obj) + '\n```')).toEqual(obj)
  })

  it('parses an object that has text before and after it', () => {
    expect(parseGoalOutput(`Here you go: ${JSON.stringify(obj)} Done.`)).toEqual(obj)
  })

  it('skips a reasoning block before the answer', () => {
    expect(parseGoalOutput(`<think>{"a": 1}</think>${JSON.stringify(obj)}`)).toEqual(obj)
  })

  it('keeps braces that sit inside strings', () => {
    const o = { stateLine: 'a } b { c', confidence: 1 }
    expect(parseGoalOutput(`x ${JSON.stringify(o)} y`)).toEqual(o)
  })

  it.each(['', 'no json here', '{"a": ', '[1, 2]', '"text"', 'null'])('returns undefined for %j', (text) => {
    expect(parseGoalOutput(text)).toBeUndefined()
  })
})
