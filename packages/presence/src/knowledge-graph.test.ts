// The knowledge-graph bootstrap registers its SHACL classes through the SDK's
// `registerShapes` (the SDK dropped `addSdna` and `subjectClasses` from
// PerspectiveProxy). The fake client implements only what the SDK now has, so a
// call to a removed method fails here.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SHACLShape } from '@coasys/ad4m'
import { bootstrapKnowledgeGraph } from './knowledge-graph.js'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const NOTE = {
  target_class: 'kg://Note',
  constructor_actions: [{ action: 'addLink', source: 'this', predicate: 'rdf://type', target: 'kg://Note' }],
  properties: [{ path: 'kg://title', name: 'title', datatype: 'xsd://string', max_count: 1 }]
}

describe('bootstrapKnowledgeGraph', () => {
  it('creates the perspective and registers each schema class through registerShapes', async () => {
    const dir = tmp()
    const schemasFile = path.join(dir, 'schemas.json')
    // One class as an object, one as a JSON string, both forms the file may hold.
    fs.writeFileSync(
      schemasFile,
      JSON.stringify({ Note: NOTE, Entity: JSON.stringify({ ...NOTE, target_class: 'kg://Entity' }) })
    )
    const registered: SHACLShape[][] = []
    const proxy = { uuid: 'p-1', registerShapes: vi.fn(async (s: SHACLShape[]) => void registered.push(s)) }
    const client = {
      perspective: {
        byUUID: vi.fn(async () => proxy),
        all: vi.fn(async () => []),
        add: vi.fn(async () => ({ uuid: 'p-1' }))
      }
    }
    let connected: () => Promise<void> = async () => {}
    const ad4m = {
      getClient: () => client,
      onConnected: (cb: () => Promise<void>) => {
        connected = cb
        return () => {}
      }
    }
    vi.spyOn(console, 'log').mockImplementation(() => {})
    bootstrapKnowledgeGraph({ ad4m: ad4m as any, agentName: 'Hex', schemasFile, dataDir: dir })
    await connected()
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'knowledge-graph.json'))).toBe(true))

    expect(registered.flat().map((s) => s.toJSON().target_class)).toEqual(['kg://Note', 'kg://Entity'])
    expect(registered.flat()[0].toJSON().constructor_actions).toEqual(NOTE.constructor_actions)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'knowledge-graph.json'), 'utf-8'))).toMatchObject({
      perspectiveName: 'hex-knowledge',
      perspectiveUuid: 'p-1',
      registeredModels: ['Note', 'Entity']
    })
  })
})
