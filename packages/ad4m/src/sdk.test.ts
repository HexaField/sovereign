// The SDK loader against Node's own ES module cache. It runs in a child `node`: vitest
// loads modules itself, so it cannot show what the server's `import()` does.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const sdkDir = path.dirname(createRequire(import.meta.url).resolve('@coasys/ad4m/package.json'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-ad4m-sdk-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('loadSdkCopy', () => {
  it('answers the loaded module for an unchanged build, and a new one with its new chunk for a new build', () => {
    const lib = path.join(tmp, 'lib')
    fs.mkdirSync(lib)
    const chunk = fs.readdirSync(path.join(sdkDir, 'lib')).find((f) => /^shared-.*\.js$/.test(f))!
    const index = fs.readFileSync(path.join(sdkDir, 'lib', 'index.js'), 'utf-8')
    expect(index).toContain(`./${chunk}`)
    fs.writeFileSync(path.join(lib, 'index.js'), index)
    fs.copyFileSync(path.join(sdkDir, 'lib', chunk), path.join(lib, chunk))
    const writeVersion = (version: string) =>
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module', version }))
    writeVersion('1.0.0')

    // The new build: another chunk name, and an index that imports it, as rollup makes it.
    const script = `
      import fs from 'node:fs'
      import { loadSdkCopy } from ${JSON.stringify(new URL('./sdk.ts', import.meta.url).href)}
      const [dir, chunk] = process.argv.slice(1)
      const first = await loadSdkCopy(dir)
      const again = await loadSdkCopy(dir)
      fs.copyFileSync(dir + '/lib/' + chunk, dir + '/lib/shared-next.js')
      const index = fs.readFileSync(dir + '/lib/index.js', 'utf-8')
      fs.writeFileSync(dir + '/lib/index.js', index.replaceAll('./' + chunk, './shared-next.js'))
      fs.writeFileSync(dir + '/package.json', JSON.stringify({ type: 'module', version: '2.0.0' }))
      const next = await loadSdkCopy(dir)
      console.log(JSON.stringify({
        unchanged: again.module === first.module,
        newClientClass: next.module.Ad4mClient !== first.module.Ad4mClient,
        // Link lives in the shared chunk.
        newChunkClass: next.module.Link !== first.module.Link,
        versions: [first.version, next.version]
      }))
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, tmp, chunk], {
      cwd: path.dirname(fileURLToPath(import.meta.url)),
      encoding: 'utf-8'
    })
    expect(JSON.parse(out.trim().split('\n').pop()!)).toEqual({
      unchanged: true,
      newClientClass: true,
      newChunkClass: true,
      versions: ['1.0.0', '2.0.0']
    })
  })
})
