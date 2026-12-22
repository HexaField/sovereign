import { describe, expect, it } from 'vitest'
import { createGraphcoderApi } from '../../graphcoder/api.js'
import { createForgeApi, ForgeApiError } from '../api.js'

const key = { path: '/work/app', base: 'b'.repeat(40), head: 'h'.repeat(40) }
const answer = (status: number, json: unknown) => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(JSON.stringify(json), { status })
  }
  return { calls, fetch: fetch as typeof globalThis.fetch }
}

describe('review endpoints', () => {
  it('asks for the patch of a change', async () => {
    const patch = { base: key.base, head: key.head, files: { 'a.ts': null } }
    const { calls, fetch } = answer(200, patch)
    expect(await createGraphcoderApi(fetch).patch(key)).toEqual({ state: 'ready', patch })
    expect(calls[0].url).toBe(`/api/graphcoder/patch?path=%2Fwork%2Fapp&base=${key.base}&head=${key.head}`)
    expect(await createGraphcoderApi(answer(500, { error: 'no repo' }).fetch).patch(key)).toEqual({
      state: 'failed',
      error: 'no repo'
    })
  })

  it('posts the description for its change map', async () => {
    const review = { shifts: [], groups: [], bound: false, problems: [] }
    const { calls, fetch } = answer(200, review)
    expect(await createGraphcoderApi(fetch).changeMap(key, 'text')).toEqual({ state: 'ready', review })
    expect(calls[0].url).toBe('/api/graphcoder/change-map')
    expect(calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ ...key, body: 'text' })
    expect(await createGraphcoderApi(answer(409, { state: 'computing' }).fetch).changeMap(key, 'text')).toEqual({
      state: 'failed',
      error: 'The structure is not ready yet'
    })
  })

  it('reads one node of a membrane', async () => {
    const { calls, fetch } = answer(200, { node: { id: 'n1' } })
    expect(await createForgeApi(fetch).node('acme', 'github:github.com/acme/app#4')).toEqual({ node: { id: 'n1' } })
    expect(calls[0].url).toBe('/api/forge/node?membrane=acme&node=github%3Agithub.com%2Facme%2Fapp%234')
  })

  it('reads a PR description, and passes on why it may not', async () => {
    const { calls, fetch } = answer(200, { body: 'hi' })
    expect(await createForgeApi(fetch).body('acme', 'change:acme/app#1')).toEqual({ body: 'hi' })
    expect(calls[0].url).toBe('/api/forge/body?membrane=acme&node=change%3Aacme%2Fapp%231')
    const refused = createForgeApi(answer(403, { error: 'The author is not trusted' }).fetch).body('acme', 'n')
    await expect(refused).rejects.toEqual(new ForgeApiError('The author is not trusted', 403))
  })
})
