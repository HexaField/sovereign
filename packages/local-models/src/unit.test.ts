import { describe, it, expect } from 'vitest'
import { execStartWords, memoryDropIn, serverCommand, unitText } from './unit.js'
import type { Registry } from './registry.js'

const registry: Registry = {
  models_dir: '/srv/models',
  server_bin: '/opt/llama/llama-server',
  common_flags: '--host 0.0.0.0 --port 9999 -ngl 99',
  models: {
    plain: { file: 'plain.gguf', label: 'Plain', ctx_default: 8192 },
    built: {
      file: 'dir/built.gguf',
      label: 'Built',
      ctx_default: 32768,
      server: { bin: '/opt/rocm/llama-server', flags: '--alias nice --jinja --port=1', env: { HSA_X: '1' } }
    }
  }
}

describe('server command', () => {
  it('takes the registry binary and flags, with the port of the server', () => {
    const command = serverCommand(registry, 'plain', registry.models.plain!, 9090)
    expect(command.bin).toBe('/opt/llama/llama-server')
    expect(command.args.join(' ')).toBe(
      '--model /srv/models/plain.gguf --host 0.0.0.0 -ngl 99 --port 9090 --alias plain --ctx-size 8192 --parallel 1'
    )
    expect(command.env).toEqual({ LD_LIBRARY_PATH: '/opt/llama' })
  })

  it("takes the model's own build, flags and environment", () => {
    const command = serverCommand(registry, 'built', registry.models.built!, 9090)
    expect(command.bin).toBe('/opt/rocm/llama-server')
    expect(command.args.join(' ')).toBe(
      '--model /srv/models/dir/built.gguf --alias nice --jinja --host 127.0.0.1 --port 9090 --ctx-size 32768 --parallel 1'
    )
    expect(command.env).toEqual({ LD_LIBRARY_PATH: '/opt/rocm', HSA_X: '1' })
  })
})

describe('unit file', () => {
  const text = unitText({
    description: 'llama.cpp inference server (Built)',
    command: serverCommand(registry, 'built', registry.models.built!, 9090),
    conflicts: ['other.service']
  })

  it('writes the service the way llama-swap does', () => {
    expect(text).toContain('[Unit]\nDescription=llama.cpp inference server (Built)\nConflicts=other.service\n')
    expect(text).toContain('WorkingDirectory=/opt/rocm\nEnvironment=LD_LIBRARY_PATH=/opt/rocm\nEnvironment=HSA_X=1\n')
    expect(text).toContain('ExecStart=/opt/rocm/llama-server \\\n    --model /srv/models/dir/built.gguf \\\n')
    expect(text).toContain('Restart=on-failure')
    expect(text).toContain('KillSignal=SIGINT')
    expect(text).toContain('WantedBy=default.target')
    expect(text).not.toContain('After=')
  })

  it('reads its own command line back', () => {
    const command = serverCommand(registry, 'built', registry.models.built!, 9090)
    expect(execStartWords(text)).toEqual([command.bin, ...command.args])
  })

  it('keeps spaces, percent and dollar signs literal', () => {
    const odd = { bin: '/opt/my llama/server', args: ['--alias', '100% $HOME "x"'], env: { A: 'b c' } }
    const unit = unitText({ description: 'x', command: odd })
    expect(unit).toContain('"/opt/my llama/server"')
    expect(unit).toContain('100%% $$HOME')
    expect(unit).toContain('Environment="A=b c"')
    expect(execStartWords(unit)).toEqual([odd.bin, ...odd.args])
  })

  it('refuses a value that would add a line to the unit', () => {
    const bad = { bin: '/b', args: ['--alias', 'x\nExecStartPre=/bin/evil'], env: {} }
    expect(() => unitText({ description: 'x', command: bad })).toThrow(/line break/)
    expect(() => unitText({ description: 'x', command: { bin: '/b', args: [], env: { 'A=1\nB': '' } } })).toThrow()
  })

  it('caps memory and forbids swap in the drop-in', () => {
    expect(memoryDropIn('32G')).toMatch(/\[Service\]\nMemoryMax=32G\nMemorySwapMax=0\n$/)
  })
})
