import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { createFileService, PathTraversalError, detectLanguage } from './files.js'
import { createEventBus } from '@sovereign/core'
import type { BusEvent } from '@sovereign/core'

let tmpDir: string
let bus: ReturnType<typeof createEventBus>
let service: ReturnType<typeof createFileService>

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sovereign-files-'))
  const busDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sovereign-bus-'))
  bus = createEventBus(busDir)
  service = createFileService(bus)
  // Create sample files
  await fs.writeFile(path.join(tmpDir, 'hello.ts'), 'export const x = 1', 'utf-8')
  await fs.writeFile(path.join(tmpDir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

const tmpRoot = () => ({ id: 'tmp', name: 'Tmp', path: tmpDir })

describe('File Service', () => {
  it('reads a file from a project repo', async () => {
    const result = await service.readFile(tmpDir, 'hello.ts')
    expect(result.content).toBe('export const x = 1')
    expect(result.encoding).toBe('utf-8')
    expect(result.path).toBe('hello.ts')
    expect(result.size).toBeGreaterThan(0)
  })

  it('reads a binary file as base64', async () => {
    const result = await service.readFile(tmpDir, 'image.png')
    expect(result.encoding).toBe('base64')
    expect(result.content).toBe(Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'))
  })

  it('writes a file to a project repo', async () => {
    await service.writeFile(tmpDir, 'newfile.txt', 'hello world')
    const content = await fs.readFile(path.join(tmpDir, 'newfile.txt'), 'utf-8')
    expect(content).toBe('hello world')
  })

  it('detects language from file extension', () => {
    expect(detectLanguage('foo.ts')).toBe('typescript')
    expect(detectLanguage('foo.js')).toBe('javascript')
    expect(detectLanguage('foo.py')).toBe('python')
    expect(detectLanguage('foo.json')).toBe('json')
    expect(detectLanguage('foo.md')).toBe('markdown')
    expect(detectLanguage('foo.unknown')).toBeUndefined()
  })

  it('rejects path traversal attempts with error', async () => {
    await expect(service.readFile(tmpDir, '../../../etc/passwd')).rejects.toThrow(PathTraversalError)
  })

  it('rejects paths outside project repo', async () => {
    await expect(service.readFile(tmpDir, '/etc/passwd')).rejects.toThrow(PathTraversalError)
  })

  it('emits file.created on the bus when creating a new file', async () => {
    const events: BusEvent[] = []
    bus.on('file.created', (e) => {
      events.push(e)
    })
    await service.writeFile(tmpDir, 'brand-new.txt', 'content')
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('file.created')
    expect((events[0].payload as any).path).toBe('brand-new.txt')
  })

  it('emits file.deleted on the bus when deleting a file', async () => {
    const events: BusEvent[] = []
    bus.on('file.deleted', (e) => {
      events.push(e)
    })
    await service.deleteFile(tmpDir, 'hello.ts')
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('file.deleted')
  })
})

describe('File Tree', () => {
  it('lists directory contents as FileTreeNode array', async () => {
    const { buildTree } = await import('./tree.js')
    const nodes = await buildTree(tmpDir)
    expect(nodes.length).toBeGreaterThanOrEqual(2)
  })

  it('returns type file or directory correctly', async () => {
    const { buildTree } = await import('./tree.js')
    await fs.mkdir(path.join(tmpDir, 'subdir'))
    const nodes = await buildTree(tmpDir)
    const dir = nodes.find((n) => n.name === 'subdir')
    const file = nodes.find((n) => n.name === 'hello.ts')
    expect(dir?.type).toBe('directory')
    expect(file?.type).toBe('file')
  })

  it('includes file size', async () => {
    const { buildTree } = await import('./tree.js')
    const nodes = await buildTree(tmpDir)
    const file = nodes.find((n) => n.name === 'hello.ts')
    expect(file?.size).toBeGreaterThan(0)
  })

  it('does not recurse into children (lazy loading)', async () => {
    const { buildTree } = await import('./tree.js')
    await fs.mkdir(path.join(tmpDir, 'subdir'))
    await fs.writeFile(path.join(tmpDir, 'subdir', 'nested.ts'), 'x')
    const nodes = await buildTree(tmpDir)
    const dir = nodes.find((n) => n.name === 'subdir')
    expect(dir?.children).toBeUndefined()
  })

  it('excludes .git directory', async () => {
    const { buildTree } = await import('./tree.js')
    await fs.mkdir(path.join(tmpDir, '.git'))
    const nodes = await buildTree(tmpDir)
    expect(nodes.find((n) => n.name === '.git')).toBeUndefined()
  })

  it('handles empty directories', async () => {
    const { buildTree } = await import('./tree.js')
    const emptyDir = path.join(tmpDir, 'empty')
    await fs.mkdir(emptyDir)
    const nodes = await buildTree(emptyDir)
    expect(nodes).toEqual([])
  })
})

describe('File Tree (detailed)', () => {
  it('sorts directories before files', async () => {
    const { buildTree } = await import('./tree.js')
    await fs.mkdir(path.join(tmpDir, 'zdir'))
    await fs.writeFile(path.join(tmpDir, 'afile.txt'), 'x')
    const nodes = await buildTree(tmpDir)
    const firstDir = nodes.findIndex((n) => n.type === 'directory')
    const firstFile = nodes.findIndex((n) => n.type === 'file')
    if (firstDir !== -1 && firstFile !== -1) {
      expect(firstDir).toBeLessThan(firstFile)
    }
  })

  it('sorts entries alphabetically within groups', async () => {
    const { buildTree } = await import('./tree.js')
    await fs.writeFile(path.join(tmpDir, 'zebra.ts'), 'x')
    await fs.writeFile(path.join(tmpDir, 'alpha.ts'), 'x')
    const nodes = await buildTree(tmpDir)
    const files = nodes.filter((n) => n.type === 'file')
    const names = files.map((n) => n.name)
    const sorted = [...names].sort((a, b) => a.localeCompare(b))
    expect(names).toEqual(sorted)
  })
})

describe('File Routes', () => {
  it('GET /api/files/workspace lists files 8 levels deep and leaves out excluded dirs', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const deep = path.join(tmpDir, 'a/b/c/d/e/f')
    await fs.mkdir(deep, { recursive: true })
    await fs.writeFile(path.join(deep, 'deep.md'), 'x')
    await fs.mkdir(path.join(tmpDir, 'runtime'), { recursive: true })
    await fs.writeFile(path.join(tmpDir, 'runtime/log.jsonl'), 'x')
    const app = express()
    app.use(
      '/api/files',
      createFileRouter(service, undefined, undefined, {
        workspaceRoot: tmpDir,
        workspaceExclude: [path.join(tmpDir, 'runtime')]
      })
    )
    const res = await request(app).get('/api/files/workspace')
    const names = (res.body.entries as Array<{ name: string }>).map((e) => e.name)
    expect(names).toContain('a/b/c/d/e/f/deep.md')
    expect(names.some((n) => n.startsWith('runtime'))).toBe(false)
  })

  it('GET /api/files/search ranks files in a known root and refuses other roots', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use(
      '/api/files',
      createFileRouter(service, undefined, undefined, {
        getRoots: () => [{ id: 'org', name: 'Org', path: '/srv/org' }],
        listFiles: async () => ({
          files: ['repo/src/ChatView.tsx', 'repo/README.md', 'repo/src/chat.ts'],
          truncated: false
        })
      })
    )
    const res = await request(app).get('/api/files/search').query({ root: 'org', q: 'chatview' })
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(1)
    expect(res.body.results[0]).toEqual({
      rel: 'repo/src/ChatView.tsx',
      path: '/srv/org/repo/src/ChatView.tsx',
      positions: [9, 10, 11, 12, 13, 14, 15, 16]
    })
    expect((await request(app).get('/api/files/search').query({ root: '/srv/org', q: '' })).body.results).toHaveLength(
      3
    )
    expect((await request(app).get('/api/files/search').query({ root: '/etc', q: 'passwd' })).status).toBe(400)
  })

  it('GET /api/files/search puts a full, ~/ or :line path to a readable file first, in any root or none', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const home = path.join(tmpDir, 'home')
    const orgA = path.join(home, 'workspaces/a')
    const orgB = path.join(home, 'workspaces/b')
    await fs.mkdir(path.join(orgA, 'repo'), { recursive: true })
    await fs.mkdir(path.join(orgB, 'repo/docs'), { recursive: true })
    await fs.mkdir(path.join(home, 'notes'), { recursive: true })
    await fs.writeFile(path.join(orgA, 'repo/main.ts'), 'x')
    await fs.writeFile(path.join(orgB, 'repo/docs/proposal.md'), 'x')
    await fs.writeFile(path.join(home, 'notes/today.md'), 'x')
    const lists: Record<string, string[]> = { [orgA]: ['repo/main.ts'], [orgB]: ['repo/docs/proposal.md'] }
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      const app = express()
      app.use(
        '/api/files',
        createFileRouter(service, undefined, undefined, {
          getRoots: () => [
            { id: 'a', name: 'A', path: orgA },
            { id: 'b', name: 'B', path: orgB }
          ],
          listFiles: async (root) => ({ files: lists[root] ?? [], truncated: false })
        })
      )
      const search = async (q: string) =>
        (await request(app).get('/api/files/search').query({ root: 'a', q })).body.results as Array<{
          rel: string
          path: string
        }>
      const proposal = path.join(orgB, 'repo/docs/proposal.md')
      // A full path into another root.
      expect((await search(proposal))[0]).toMatchObject({ path: proposal, rel: 'repo/docs/proposal.md' })
      // With :line and :line:col.
      expect((await search(`${proposal}:12`))[0].path).toBe(proposal)
      expect((await search(`${proposal}:12:4`))[0].path).toBe(proposal)
      // ~/ into a root, and a file in no root.
      expect((await search('~/workspaces/b/repo/docs/proposal.md'))[0].path).toBe(proposal)
      const today = path.join(home, 'notes/today.md')
      expect((await search(`${today}:3`))[0]).toMatchObject({ path: today })
      expect((await search('~/notes/today.md'))[0]).toMatchObject({ path: today })
      // A partial full path searches the root it is in, with the part after the root.
      expect((await search(`${orgB}/repo/doc/propo`))[0].path).toBe(proposal)
      // Fuzzy queries keep searching the asked root; a path outside home finds nothing.
      expect((await search('main'))[0].path).toBe(path.join(orgA, 'repo/main.ts'))
      expect(await search('/etc/hostname')).toEqual([])
    } finally {
      process.env.HOME = prevHome
    }
  })

  it('serves the uploads dir for chips, inside the data dir that is otherwise credentials and outside home too', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const home = path.join(tmpDir, 'home-uploads')
    const uploads = path.join(home, '.sovereign/data/uploads')
    const outside = path.join(tmpDir, 'data-outside-home/uploads')
    await fs.mkdir(uploads, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(uploads, 'ab12cd34-notes.txt'), 'upload text')
    await fs.writeFile(path.join(outside, 'ef56ab78-notes.txt'), 'outside text')
    await fs.writeFile(path.join(home, '.sovereign/data/secret.json'), '{}')
    await fs.writeFile(path.join(tmpDir, 'data-outside-home/secret.json'), '{}')
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      const get = (app: ReturnType<typeof express>, p: string) => request(app).get(`/api/files/view${p}`)
      const without = express()
      without.use('/api/files', createFileRouter(service))
      expect((await get(without, path.join(uploads, 'ab12cd34-notes.txt'))).status).toBe(403)

      for (const dir of [uploads, outside]) {
        const app = express()
        app.use('/api/files', createFileRouter(service, undefined, undefined, { uploadsDir: dir }))
        const name = dir === uploads ? 'ab12cd34-notes.txt' : 'ef56ab78-notes.txt'
        const view = await get(app, path.join(dir, name))
        expect(view.status).toBe(200)
        expect(view.text).toContain('text')
        const read = await request(app)
          .get('/api/files/workspace/read')
          .query({ path: path.join(dir, name) })
        expect(read.status).toBe(200)
        expect(read.body.content).toContain('text')
        // The rest of the data dir stays closed, and so does a `..` out of the uploads dir.
        expect((await get(app, path.join(home, '.sovereign/data/secret.json'))).status).toBe(403)
        expect((await get(app, path.join(dir, '../secret.json'))).status).toBe(403)
      }
    } finally {
      process.env.HOME = prevHome
    }
  })

  it('POST /api/files/exists returns only the paths that are files under home', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const home = path.join(tmpDir, 'home2')
    await fs.mkdir(path.join(home, 'org/.specs'), { recursive: true })
    await fs.writeFile(path.join(home, 'org/.specs/PLAN.md'), '# plan')
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      const app = express()
      app.use(express.json())
      app.use('/api/files', createFileRouter(service))
      const plan = path.join(home, 'org/.specs/PLAN.md')
      const res = await request(app)
        .post('/api/files/exists')
        .send({
          paths: [
            plan,
            '~/org/.specs/PLAN.md',
            path.join(home, 'org/.specs'),
            `${home}/missing.md`,
            '/etc/hostname',
            42
          ]
        })
      expect(res.status).toBe(200)
      expect(res.body.files.sort()).toEqual([plan, '~/org/.specs/PLAN.md'].sort())
      expect((await request(app).post('/api/files/exists').send({})).status).toBe(400)
    } finally {
      process.env.HOME = prevHome
    }
  })

  it('GET /api/files/view/<path> serves files under home with their type; HTML and SVG sandboxed', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const home = path.join(tmpDir, 'home')
    await fs.mkdir(path.join(home, 'my plans'), { recursive: true })
    await fs.writeFile(path.join(home, 'my plans/tree.html'), '<script>x()</script>')
    await fs.writeFile(path.join(home, 'my plans/tree.json'), '{"a":1}')
    await fs.writeFile(path.join(home, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await fs.writeFile(path.join(home, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      const app = express()
      app.use('/api/files', createFileRouter(service))
      const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/')

      const html = await request(app).get(`/api/files/view${enc(path.join(home, 'my plans/tree.html'))}`)
      expect(html.status).toBe(200)
      expect(html.headers['content-type']).toMatch(/^text\/html/)
      expect(html.headers['content-security-policy']).toMatch(/^sandbox allow-scripts/)
      expect(html.text).toBe('<script>x()</script>')

      // A relative link in the page resolves to the file beside it.
      const json = await request(app).get(`/api/files/view${enc(path.join(home, 'my plans/tree.json'))}`)
      expect(json.headers['content-type']).toMatch(/^application\/json/)
      expect(json.headers['content-security-policy']).toBeUndefined()

      const svg = await request(app).get('/api/files/view/~/logo.svg')
      expect(svg.status).toBe(200)
      expect(svg.headers['content-type']).toBe('image/svg+xml')
      expect(svg.headers['content-security-policy']).toMatch(/^sandbox/)

      // XML may hold XHTML, which a browser runs as a page.
      await fs.writeFile(
        path.join(home, 'page.xml'),
        '<html xmlns="http://www.w3.org/1999/xhtml"><script>x()</script></html>'
      )
      const xml = await request(app).get('/api/files/view/~/page.xml')
      expect(xml.headers['content-type']).toMatch(/^application\/xml/)
      expect(xml.headers['content-security-policy']).toMatch(/^sandbox/)

      const png = await request(app).get(`/api/files/view${home}/pic.png`)
      expect(png.headers['content-type']).toBe('image/png')

      expect((await request(app).get(`/api/files/view${home}/missing.html`)).status).toBe(404)
      expect((await request(app).get('/api/files/view/etc/hostname')).status).toBe(403)
      expect((await request(app).get(`/api/files/view${home}/..%2F..%2Fetc%2Fhostname`)).status).toBe(403)
      expect((await request(app).get(`/api/files/view${home}/my%20plans`)).status).toBe(400)
    } finally {
      process.env.HOME = prevHome
    }
  })

  it('GET /api/files?path=...&project=... returns file content', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use('/api/files', createFileRouter(service, undefined, undefined, { getRoots: () => [tmpRoot()] }))
    const res = await request(app).get(`/api/files?path=hello.ts&project=${tmpDir}`)
    expect(res.status).toBe(200)
    expect(res.body.content).toBe('export const x = 1')
  })

  it('PUT /api/files writes file content', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use(express.json())
    app.use('/api/files', createFileRouter(service, undefined, undefined, { getRoots: () => [tmpRoot()] }))
    const res = await request(app).put('/api/files').send({ path: 'written.txt', project: tmpDir, content: 'hello' })
    expect(res.status).toBe(200)
    const content = await fs.readFile(path.join(tmpDir, 'written.txt'), 'utf-8')
    expect(content).toBe('hello')
  })

  it('GET /api/files/tree?path=...&project=... returns directory listing', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use('/api/files', createFileRouter(service, undefined, undefined, { getRoots: () => [tmpRoot()] }))
    const res = await request(app).get(`/api/files/tree?project=${tmpDir}`)
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })

  it('rejects path traversal with 403', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use('/api/files', createFileRouter(service, undefined, undefined, { getRoots: () => [tmpRoot()] }))
    const res = await request(app).get(`/api/files?path=../../../etc/passwd&project=${tmpDir}`)
    expect(res.status).toBe(403)
  })

  it('rejects missing project parameter with 400', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use('/api/files', createFileRouter(service, undefined, undefined, { getRoots: () => [tmpRoot()] }))
    const res = await request(app).get('/api/files?path=hello.ts')
    expect(res.status).toBe(400)
  })

  it('all routes reject unauthenticated requests with 401', async () => {
    const express = (await import('express')).default
    const request = (await import('supertest')).default
    const { createFileRouter } = await import('./routes.js')
    const authMiddleware: any = (_req: any, res: any) => {
      res.status(401).json({ error: 'unauthorized' })
    }
    const app = express()
    app.use(express.json())
    app.use('/api/files', createFileRouter(service, authMiddleware))
    const r1 = await request(app).get(`/api/files?path=hello.ts&project=${tmpDir}`)
    const r2 = await request(app).put('/api/files').send({ path: 'x', project: tmpDir, content: '' })
    const r3 = await request(app).get(`/api/files/tree?project=${tmpDir}`)
    expect(r1.status).toBe(401)
    expect(r2.status).toBe(401)
    expect(r3.status).toBe(401)
  })
})

// Every root-relative route takes its root from the org roots only, and a
// path that leaves the root (`../`, an absolute path, a symlink) is refused.
describe('File Routes: confinement to org roots', () => {
  let outside: string
  let home: string
  let prevHome: string | undefined

  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'sovereign-outside-'))
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret')
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'sovereign-home-'))
    await fs.writeFile(path.join(home, 'note.md'), 'note')
    await fs.symlink(outside, path.join(home, 'link-out'))
    await fs.symlink(outside, path.join(tmpDir, 'link-out'))
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(tmpDir, 'secret-link.txt'))
    prevHome = process.env.HOME
    process.env.HOME = home
  })

  afterEach(async () => {
    process.env.HOME = prevHome
    await fs.rm(outside, { recursive: true, force: true })
    await fs.rm(home, { recursive: true, force: true })
  })

  async function makeApp(resolveProject?: (p: string) => string) {
    const express = (await import('express')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use(express.json())
    app.use('/api/files', createFileRouter(service, undefined, resolveProject, { getRoots: () => [tmpRoot()] }))
    return app
  }

  it('GET /api/files/raw serves a page sandboxed, never in Sovereign’s origin', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    await fs.writeFile(path.join(tmpDir, 'page.html'), '<script>fetch("/api/config")</script>')
    const res = await request(app).get('/api/files/raw').query({ project: tmpDir, path: 'page.html' })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/^text\/html/)
    expect(res.headers['content-security-policy']).toMatch(/^sandbox/)
    expect(res.headers['x-content-type-options']).toBe('nosniff')
  })

  it('GET /api/files/view serves a video with its type and answers Range requests with 206', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256))
    await fs.writeFile(path.join(home, 'clip.mp4'), bytes)
    const url = `/api/files/view${home}/clip.mp4`
    const binary = (r: any, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = []
      r.on('data', (c: Buffer) => chunks.push(c))
      r.on('end', () => cb(null, Buffer.concat(chunks)))
    }

    const full = await request(app).get(url).buffer(true).parse(binary)
    expect(full.status).toBe(200)
    expect(full.headers['content-type']).toBe('video/mp4')
    expect(full.headers['accept-ranges']).toBe('bytes')
    expect(full.headers['content-length']).toBe('1000')

    const part = await request(app).get(url).set('Range', 'bytes=100-199').buffer(true).parse(binary)
    expect(part.status).toBe(206)
    expect(part.headers['content-range']).toBe('bytes 100-199/1000')
    expect(part.headers['content-length']).toBe('100')
    expect(part.body.equals(bytes.subarray(100, 200))).toBe(true)

    const open = await request(app).get(url).set('Range', 'bytes=900-').buffer(true).parse(binary)
    expect(open.status).toBe(206)
    expect(open.headers['content-range']).toBe('bytes 900-999/1000')
    expect(open.body.equals(bytes.subarray(900))).toBe(true)

    const tail = await request(app).get(url).set('Range', 'bytes=-50').buffer(true).parse(binary)
    expect(tail.headers['content-range']).toBe('bytes 950-999/1000')

    const past = await request(app).get(url).set('Range', 'bytes=2000-')
    expect(past.status).toBe(416)
    expect(past.headers['content-range']).toBe('bytes */1000')
  })

  it('GET /read and /workspace/read never send a binary file as content', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    await fs.writeFile(path.join(home, 'clip.mp4'), Buffer.alloc(4096, 7))
    await fs.writeFile(path.join(home, 'blob.bin'), Buffer.from([1, 2, 0, 3]))
    await fs.writeFile(path.join(home, 'plain.txt'), 'hello')
    for (const route of ['/api/files/read', '/api/files/workspace/read']) {
      for (const name of ['clip.mp4', 'blob.bin']) {
        const res = await request(app)
          .get(route)
          .query({ path: path.join(home, name) })
        expect(res.status).toBe(200)
        expect(res.body.binary).toBe(true)
        expect(res.body.content).toBe('')
        expect(res.body.size).toBeGreaterThan(0)
      }
      const text = await request(app)
        .get(route)
        .query({ path: path.join(home, 'plain.txt') })
      expect(text.body).toMatchObject({ binary: false, content: 'hello', size: 5 })
    }
  })

  it('refuses a project outside the org roots on every route', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    expect((await request(app).get('/api/files/tree').query({ project: '/etc' })).status).toBe(403)
    expect((await request(app).get('/api/files').query({ project: outside, path: 'secret.txt' })).status).toBe(403)
    expect((await request(app).get('/api/files/raw').query({ project: outside, path: 'secret.txt' })).status).toBe(403)
    expect((await request(app).put('/api/files').send({ project: outside, path: 'w.txt', content: 'x' })).status).toBe(
      403
    )
    expect((await request(app).post('/api/files/create').send({ project: outside, path: 'c.txt' })).status).toBe(403)
    expect(
      (await request(app).post('/api/files/rename').send({ project: outside, oldPath: 'secret.txt', newName: 'r' }))
        .status
    ).toBe(403)
    expect((await request(app).post('/api/files/delete').send({ project: outside, path: 'secret.txt' })).status).toBe(
      403
    )
    // The parent of a root is not inside it.
    expect(
      (
        await request(app)
          .post('/api/files/delete')
          .send({ project: path.dirname(tmpDir), path: path.basename(tmpDir) })
      ).status
    ).toBe(403)
    expect(await fs.readdir(outside)).toEqual(['secret.txt'])
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret')
  })

  it('refuses ../ out of the root on tree, read, write and rename', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    const up = path.relative(tmpDir, outside)
    expect((await request(app).get('/api/files/tree').query({ project: tmpDir, path: up })).status).toBe(403)
    expect((await request(app).get('/api/files/tree').query({ project: tmpDir, path: '../../../etc' })).status).toBe(
      403
    )
    expect(
      (
        await request(app)
          .get('/api/files')
          .query({ project: tmpDir, path: `${up}/secret.txt` })
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .put('/api/files')
          .send({ project: tmpDir, path: `${up}/w.txt`, content: 'x' })
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .post('/api/files/rename')
          .send({ project: tmpDir, oldPath: 'hello.ts', newName: `../${up}/h` })
      ).status
    ).toBe(403)
    // The root itself is not an entry to delete or rename.
    expect((await request(app).post('/api/files/delete').send({ project: tmpDir, path: '.' })).status).toBe(403)
    expect(
      (await request(app).post('/api/files/rename').send({ project: tmpDir, oldPath: '.', newName: 'x' })).status
    ).toBe(403)
    expect(await fs.readdir(outside)).toEqual(['secret.txt'])
    expect(await fs.readFile(path.join(tmpDir, 'hello.ts'), 'utf-8')).toBe('export const x = 1')
  })

  it('refuses a symlink that points out of the root', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    expect((await request(app).get('/api/files/tree').query({ project: tmpDir, path: 'link-out' })).status).toBe(403)
    expect((await request(app).get('/api/files').query({ project: tmpDir, path: 'secret-link.txt' })).status).toBe(403)
    expect(
      (await request(app).get('/api/files/raw').query({ project: tmpDir, path: 'link-out/secret.txt' })).status
    ).toBe(403)
    expect(
      (await request(app).put('/api/files').send({ project: tmpDir, path: 'link-out/w.txt', content: 'x' })).status
    ).toBe(403)
    expect(
      (await request(app).put('/api/files').send({ project: tmpDir, path: 'secret-link.txt', content: 'x' })).status
    ).toBe(403)
    expect(
      (await request(app).post('/api/files/delete').send({ project: tmpDir, path: 'link-out/secret.txt' })).status
    ).toBe(403)
    // A project that is itself a symlink out of the roots is refused too.
    expect(
      (
        await request(app)
          .get('/api/files/tree')
          .query({ project: path.join(tmpDir, 'link-out') })
      ).status
    ).toBe(403)
    expect(await fs.readdir(outside)).toEqual(['secret.txt'])
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret')
  })

  it('serves and writes inside the root, by path or by project id', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp((id) => (id === '0000aaaa-1111' ? tmpDir : id))
    expect((await request(app).get('/api/files/tree').query({ project: '0000aaaa-1111', path: '.' })).status).toBe(200)
    expect((await request(app).get('/api/files').query({ project: tmpDir, path: 'hello.ts' })).body.content).toBe(
      'export const x = 1'
    )
    await fs.mkdir(path.join(tmpDir, 'sub'))
    // The file panel saves with project = the file's directory.
    const put = await request(app)
      .put('/api/files')
      .send({ project: path.join(tmpDir, 'sub'), path: 'new.txt', content: 'hi' })
    expect(put.status).toBe(200)
    expect(await fs.readFile(path.join(tmpDir, 'sub/new.txt'), 'utf-8')).toBe('hi')
    const created = await request(app).post('/api/files/create').send({ project: tmpDir, path: 'sub/deep/c.txt' })
    expect(created.status).toBe(200)
    expect((await request(app).post('/api/files/delete').send({ project: tmpDir, path: 'sub' })).status).toBe(200)
  })

  it('/read, /workspace/read, /view and /browse stay under home and the org roots, symlinks resolved', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    expect((await request(app).get('/api/files/read').query({ path: '/etc/hostname' })).status).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/files/read')
          .query({ path: path.join(outside, 'secret.txt') })
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/files/read')
          .query({ path: path.join(home, 'link-out/secret.txt') })
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/files/workspace/read')
          .query({ path: path.join(home, 'link-out/secret.txt') })
      ).status
    ).toBe(403)
    expect((await request(app).get(`/api/files/view${home}/link-out/secret.txt`)).status).toBe(403)
    expect((await request(app).get('/api/files/browse').query({ path: '/etc' })).status).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/files/browse')
          .query({ path: path.join(home, 'link-out') })
      ).status
    ).toBe(403)
    const exists = await request(app)
      .post('/api/files/exists')
      .send({ paths: [path.join(home, 'link-out/secret.txt'), path.join(home, 'note.md')] })
    expect(exists.body.files).toEqual([path.join(home, 'note.md')])

    expect(
      (
        await request(app)
          .get('/api/files/read')
          .query({ path: path.join(home, 'note.md') })
      ).body.content
    ).toBe('note')
    expect(
      (
        await request(app)
          .get('/api/files/read')
          .query({ path: path.join(tmpDir, 'hello.ts') })
      ).status
    ).toBe(200)
    expect((await request(app).get('/api/files/browse').query({ path: home })).status).toBe(200)
  })

  it('refuses credential folders under home on every absolute-path route', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    await fs.mkdir(path.join(home, '.ssh'))
    await fs.writeFile(path.join(home, '.ssh', 'id_ed25519'), 'key')
    await fs.mkdir(path.join(home, '.sovereign', 'data'), { recursive: true })
    await fs.writeFile(path.join(home, '.sovereign', 'data', 'secrets.json'), '{}')
    await fs.writeFile(path.join(home, '.sovereign', 'notes.md'), 'notes')
    const key = path.join(home, '.ssh', 'id_ed25519')
    expect((await request(app).get('/api/files/read').query({ path: key })).status).toBe(403)
    expect((await request(app).get('/api/files/workspace/read').query({ path: key })).status).toBe(403)
    expect((await request(app).get(`/api/files/view${key}`)).status).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/files/browse')
          .query({ path: path.join(home, '.ssh') })
      ).status
    ).toBe(403)
    const secrets = path.join(home, '.sovereign', 'data', 'secrets.json')
    expect((await request(app).get('/api/files/read').query({ path: secrets })).status).toBe(403)
    expect(
      (
        await request(app)
          .post('/api/files/exists')
          .send({ paths: [key, secrets] })
      ).body.files
    ).toEqual([])
    // The rest of home stays readable.
    expect(
      (
        await request(app)
          .get('/api/files/read')
          .query({ path: path.join(home, '.sovereign', 'notes.md') })
      ).status
    ).toBe(200)
  })
})

describe('File Routes: create, rename and upload never overwrite by accident', () => {
  let outside: string
  beforeEach(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'sovereign-outside-'))
    await fs.symlink(outside, path.join(tmpDir, 'link-out'))
  })
  afterEach(async () => {
    await fs.rm(outside, { recursive: true, force: true })
  })

  async function makeApp(maxUploadBytes?: number) {
    const express = (await import('express')).default
    const { createFileRouter } = await import('./routes.js')
    const app = express()
    app.use(express.json())
    app.use(
      '/api/files',
      createFileRouter(service, undefined, undefined, {
        getRoots: () => [tmpRoot()],
        maxUploadBytes: maxUploadBytes === undefined ? undefined : () => maxUploadBytes
      })
    )
    return app
  }
  const upload = async (app: unknown, query: Record<string, string>, files: Array<[string, string | Buffer]>) => {
    const request = (await import('supertest')).default
    let r = request(app as any)
      .post('/api/files/upload')
      .query(query)
    for (const [name, body] of files) r = r.attach('files', Buffer.from(body), name)
    return r
  }
  /** What the folder holds, upload temp files included. */
  const listing = async (dir: string) => (await fs.readdir(dir)).sort()

  it('POST /create refuses a name that exists (409), and leaves the file as it was', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    const again = await request(app).post('/api/files/create').send({ project: tmpDir, path: 'hello.ts', type: 'file' })
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('“hello.ts” already exists')
    expect(await fs.readFile(path.join(tmpDir, 'hello.ts'), 'utf-8')).toBe('export const x = 1')
    await fs.mkdir(path.join(tmpDir, 'src'))
    const dir = await request(app).post('/api/files/create').send({ project: tmpDir, path: 'src', type: 'directory' })
    expect(dir.status).toBe(409)
    const fresh = await request(app)
      .post('/api/files/create')
      .send({ project: tmpDir, path: 'src/a/b', type: 'directory' })
    expect(fresh.status).toBe(200)
    expect((await fs.stat(path.join(tmpDir, 'src/a/b'))).isDirectory()).toBe(true)
  })

  it('POST /rename refuses a target that exists (409); a case-only rename of the same entry goes through', async () => {
    const request = (await import('supertest')).default
    const app = await makeApp()
    await fs.writeFile(path.join(tmpDir, 'other.ts'), 'other')
    const clash = await request(app)
      .post('/api/files/rename')
      .send({ project: tmpDir, oldPath: 'hello.ts', newName: 'other.ts' })
    expect(clash.status).toBe(409)
    expect(clash.body.error).toBe('“other.ts” already exists')
    expect(await fs.readFile(path.join(tmpDir, 'other.ts'), 'utf-8')).toBe('other')
    expect(await fs.readFile(path.join(tmpDir, 'hello.ts'), 'utf-8')).toBe('export const x = 1')
    const ok = await request(app)
      .post('/api/files/rename')
      .send({ project: tmpDir, oldPath: 'hello.ts', newName: 'Hello.ts' })
    expect(ok.status).toBe(200)
    expect(ok.body.newPath).toBe('Hello.ts')
    expect(await fs.readFile(path.join(tmpDir, 'Hello.ts'), 'utf-8')).toBe('export const x = 1')
  })

  it('POST /upload streams files into a folder inside the root, names kept (UTF-8 too)', async () => {
    const app = await makeApp()
    await fs.mkdir(path.join(tmpDir, 'docs'))
    const res = await upload(app, { project: tmpDir, dir: 'docs' }, [
      ['a.txt', 'alpha'],
      ['café ünï.md', 'beta']
    ])
    expect(res.status).toBe(200)
    expect(res.body.files).toEqual([
      { name: 'a.txt', path: 'docs/a.txt', size: 5 },
      { name: 'café ünï.md', path: 'docs/café ünï.md', size: 4 }
    ])
    expect(await fs.readFile(path.join(tmpDir, 'docs/a.txt'), 'utf-8')).toBe('alpha')
    expect(await listing(path.join(tmpDir, 'docs'))).toEqual(['a.txt', 'café ünï.md'])
    // No dir: the root itself.
    const top = await upload(app, { project: tmpDir }, [['top.bin', Buffer.from([0, 1, 2])]])
    expect(top.status).toBe(200)
    expect(top.body.files[0].path).toBe('top.bin')
  })

  it('POST /upload refuses a folder outside the root, by ../ or a symlink, and a project outside the roots', async () => {
    const app = await makeApp()
    const up = path.relative(tmpDir, outside)
    expect((await upload(app, { project: tmpDir, dir: up }, [['x.txt', 'x']])).status).toBe(403)
    expect((await upload(app, { project: tmpDir, dir: 'link-out' }, [['x.txt', 'x']])).status).toBe(403)
    expect((await upload(app, { project: outside }, [['x.txt', 'x']])).status).toBe(403)
    expect((await upload(app, { project: tmpDir, dir: 'missing' }, [['x.txt', 'x']])).status).toBe(404)
    expect(await fs.readdir(outside)).toEqual([])
  })

  it('POST /upload refuses a name clash by default (409, nothing written); replace and keep both are asked for', async () => {
    const app = await makeApp()
    const clash = await upload(app, { project: tmpDir }, [
      ['new.txt', 'n'],
      ['hello.ts', 'changed']
    ])
    expect(clash.status).toBe(409)
    expect(clash.body).toEqual({ error: '“hello.ts” already exists', clashes: ['hello.ts'] })
    expect(await listing(tmpDir)).toEqual(['hello.ts', 'image.png', 'link-out'])
    expect(await fs.readFile(path.join(tmpDir, 'hello.ts'), 'utf-8')).toBe('export const x = 1')

    const kept = await upload(app, { project: tmpDir, clash: 'keep' }, [
      ['hello.ts', 'second'],
      ['hello.ts', 'third']
    ])
    expect(kept.status).toBe(200)
    expect(kept.body.files.map((f: { path: string }) => f.path)).toEqual(['hello (1).ts', 'hello (2).ts'])
    expect(await fs.readFile(path.join(tmpDir, 'hello (2).ts'), 'utf-8')).toBe('third')

    const replaced = await upload(app, { project: tmpDir, clash: 'replace' }, [['hello.ts', 'replaced']])
    expect(replaced.status).toBe(200)
    expect(await fs.readFile(path.join(tmpDir, 'hello.ts'), 'utf-8')).toBe('replaced')

    // A folder of that name is never replaced.
    await fs.mkdir(path.join(tmpDir, 'dir.txt'))
    const onDir = await upload(app, { project: tmpDir, clash: 'replace' }, [['dir.txt', 'x']])
    expect(onDir.status).toBe(409)
    expect(onDir.body.error).toBe('A folder named “dir.txt” is already there')
    expect((await upload(app, { project: tmpDir, clash: 'bogus' }, [['z.txt', 'x']])).status).toBe(400)
  })

  it('POST /upload refuses a file over the size limit (413) and leaves no part of it behind', async () => {
    const app = await makeApp(10)
    const res = await upload(app, { project: tmpDir }, [
      ['ok.txt', 'small'],
      ['big.txt', 'x'.repeat(64 * 1024)]
    ])
    expect(res.status).toBe(413)
    expect(res.body.error).toMatch(/larger than/)
    expect(await listing(tmpDir)).toEqual(['hello.ts', 'image.png', 'link-out'])
  })

  it('the tree hides an upload still in progress', async () => {
    const { buildTree, UPLOAD_TEMP_PREFIX } = await import('./tree.js')
    await fs.writeFile(path.join(tmpDir, `${UPLOAD_TEMP_PREFIX}1234`), 'partial')
    expect((await buildTree(tmpDir)).map((n) => n.name)).toEqual(['link-out', 'hello.ts', 'image.png'])
  })
})
