import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validate, invalidConfigPaths, validateSecrets } from './schema.js'
import { createSecretsStore } from './secrets.js'
import { defaults } from './defaults.js'

describe('Config Schema', () => {
  describe('validation', () => {
    it('accepts valid full config', () => {
      const result = validate(defaults)
      expect(result.valid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('accepts uploads.maxFileMb: default 2 GiB, a positive integer, nothing else', () => {
      expect(defaults.uploads.maxFileMb).toBe(2048)
      const uploads = (value: unknown) => ({ uploads: value })
      expect(invalidConfigPaths(uploads({ maxFileMb: 100 }))).toEqual([])
      expect(validate(uploads({ maxFileMb: 0 })).valid).toBe(false)
      expect(validate(uploads({ maxFileMb: 1.5 })).valid).toBe(false)
      expect(validate(uploads({ maxFileMb: 100, extra: 1 })).valid).toBe(false)
    })

    it("accepts ad4m.wake: defaults are today's text, a custom template and count validate, junk does not", () => {
      expect(defaults.ad4m.wake.contextMessages).toBe(5)
      expect(defaults.ad4m.wake.template).toContain('[AD4M] You were mentioned')
      const ad4m = (wake: unknown) => ({ ad4m: { ...defaults.ad4m, wake } })
      expect(invalidConfigPaths(ad4m({ ...defaults.ad4m.wake, template: '{body}', contextMessages: 0 }))).toEqual([])
      expect(validate(ad4m({ ...defaults.ad4m.wake, contextMessages: -1 })).valid).toBe(false)
      expect(validate(ad4m({ ...defaults.ad4m.wake, extra: 1 })).valid).toBe(false)
      expect(validate(ad4m({ ...defaults.ad4m.wake, labels: { verified: 3 } })).valid).toBe(false)
    })

    it('accepts forge.milestones and forge.mentalModels per membrane, default empty, and rejects junk', () => {
      expect(defaults.forge.milestones).toEqual({})
      expect(defaults.forge.mentalModels).toEqual({})
      const forge = (extra: Record<string, unknown>) => ({ forge: { ...defaults.forge, ...extra } })
      const ok = {
        milestones: {
          acme: [
            { id: 'beta', name: 'Beta', note: 'for testers' },
            { id: 'launch', name: 'Launch' }
          ]
        },
        mentalModels: { acme: [{ repo: 'acme-labs/widget', path: 'mental-models', ref: 'main' }] }
      }
      expect(invalidConfigPaths(forge(ok))).toEqual([])
      expect(validate(forge({ milestones: { acme: [{ id: 'beta' }] } })).valid).toBe(false)
      expect(validate(forge({ milestones: { acme: [{ id: '', name: 'x' }] } })).valid).toBe(false)
      expect(validate(forge({ mentalModels: { acme: [{ repo: 'a/b', path: 'm' }] } })).valid).toBe(false)
      expect(validate(forge({ mentalModels: { acme: 'a/b' } })).valid).toBe(false)
    })

    it('accepts server.allowedOrigins as a list of origins, default empty', () => {
      expect(defaults.server.allowedOrigins).toEqual([])
      const server = { ...defaults.server, allowedOrigins: ['https://app.example.org', 'http://192.0.2.10:3000/'] }
      expect(invalidConfigPaths({ server })).toEqual([])
      expect(validate({ server: { ...defaults.server, allowedOrigins: ['*'] } }).valid).toBe(false)
      expect(validate({ server: { ...defaults.server, allowedOrigins: 'https://app.example.org' } }).valid).toBe(false)
    })

    it('accepts the thread tool block list and extra skills, defaults included, and rejects junk', () => {
      const cc = defaults.agentBackend.claudeCode
      expect(cc.threadDisallowedTools).toEqual([
        'Agent',
        'Task',
        'CronCreate',
        'CronDelete',
        'CronList',
        'PushNotification',
        'RemoteTrigger',
        'Workflow',
        'EnterWorktree',
        'ExitWorktree',
        'NotebookEdit',
        'DesignSync',
        'ScheduleWakeup',
        'ReportFindings',
        'ListAgents'
      ])
      expect(cc.threadExtraSkills).toEqual(['cozempic'])
      const bad = (claudeCode: Record<string, unknown>) =>
        invalidConfigPaths({ agentBackend: { ...defaults.agentBackend, claudeCode: { ...cc, ...claudeCode } } })
      expect(bad({ threadDisallowedTools: [], threadExtraSkills: [] })).toEqual([])
      expect(bad({ threadExtraSkills: 'all' })).toEqual([])
      expect(bad({ threadDisallowedTools: 'Agent' })).toContain('/agentBackend/claudeCode/threadDisallowedTools')
      expect(bad({ threadExtraSkills: 'none' })).toContain('/agentBackend/claudeCode/threadExtraSkills')
      expect(bad({ threadExtraSkills: [1] })).not.toEqual([])
    })

    it('accepts calls settings: waker or stt input, address names, a follow-up window; junk is rejected', () => {
      expect(defaults.calls).toEqual({
        defaultInput: 'stt',
        addressNames: ['Hex'],
        followUpMs: 0,
        harness: 'local',
        model: 'qwen4-35b-a3b'
      })
      // The default harness of a call is a profile the defaults define.
      expect(Object.keys(defaults.agentBackend.harnesses)).toContain(defaults.calls.harness)
      const check = (calls: unknown) => validate({ ...structuredClone(defaults), calls }).valid
      expect(check(defaults.calls)).toBe(true)
      expect(check({ defaultInput: 'waker', addressNames: ['Hex', 'Hexa'], followUpMs: 8000 })).toBe(true)
      expect(check({ defaultInput: 'mic' })).toBe(false)
      expect(check({ followUpMs: -1 })).toBe(false)
      expect(check({ addressNames: 'Hex' })).toBe(false)
      expect(check({ harness: 'claude', model: 'claude-haiku-4-5' })).toBe(true)
      expect(check({ harness: 3 })).toBe(false)
      expect(check({ model: 3 })).toBe(false)
      expect(check({ other: 1 })).toBe(false)
    })

    it('accepts imageGen: off by default, a full block validates, junk is rejected', () => {
      expect(defaults.imageGen.enabled).toBe(false)
      expect(defaults.imageGen.timeoutMs).toBe(20 * 60_000)
      expect(defaults.imageGen.endpoint).toBe('')
      expect(defaults.imageGen.extraArgs).toEqual({})
      const check = (imageGen: unknown) => validate({ ...structuredClone(defaults), imageGen }).valid
      const on = { ...defaults.imageGen, enabled: true, endpoint: 'http://127.0.0.1:8790', apiKey: 'k', model: 'm' }
      expect(check(on)).toBe(true)
      expect(check({ ...on, defaults: { steps: 8, cfgScale: 1, sampler: 'euler' } })).toBe(true)
      expect(check({ ...on, extraArgs: { sample_params: { custom_sigmas: [1, 0.5, 0] } } })).toBe(true)
      expect(check({ ...on, enabled: 'yes' })).toBe(false)
      expect(check({ ...on, endpoint: 5 })).toBe(false)
      expect(check({ ...on, extraArgs: [1] })).toBe(false)
      expect(check({ ...on, binary: '/opt/sd/sd-cli' })).toBe(false)
      expect(check({ ...on, defaults: { ...on.defaults, steps: 0 } })).toBe(false)
      expect(check({ ...on, timeoutMs: 0 })).toBe(false)
      expect(check({ ...on, other: 1 })).toBe(false)
    })

    it('accepts webSearch: off by default, a URL validates, junk is rejected', () => {
      expect(defaults.webSearch.searxngUrl).toBe('')
      const check = (webSearch: unknown) => validate({ ...structuredClone(defaults), webSearch }).valid
      expect(check({ searxngUrl: 'http://127.0.0.1:8888' })).toBe(true)
      expect(check({ searxngUrl: 8888 })).toBe(false)
      expect(check({ searxngUrl: '', maxResults: 5 })).toBe(false)
    })

    it('accepts localLlm tool profiles: the call profile is the default, junk is rejected', () => {
      const ll = defaults.agentBackend.localLlm
      expect(ll.toolProfiles).toEqual({
        call: {
          tools: ['say', 'ask_presence', 'call_tile', 'leave_call'],
          toolChoice: 'auto',
          replyTool: 'say'
        }
      })
      // Both harnesses: silent unless `say` is called.
      for (const prompt of [ll.profilePrompts.call, ll.profilePrompts['call:text']]) {
        expect(prompt).toContain('You are silent unless you call say')
        expect(prompt).toContain('call no tool')
        expect(prompt).toContain('- say:')
        expect(prompt).toContain('- leave_call:')
        expect(prompt).toContain('ask_presence')
        expect(prompt).toContain('call_tile')
        expect(prompt).not.toContain('stay_silent')
        // No acknowledgement of a lookup: the answer from presence is what gets said.
        expect(prompt).toContain('Call it alone: no say with it or after it')
        expect(prompt).not.toMatch(/plain words|markdown/i)
      }
      const bad = (patch: Record<string, unknown>) =>
        invalidConfigPaths({ agentBackend: { ...defaults.agentBackend, localLlm: { ...ll, ...patch } } })
      expect(bad({ toolProfiles: { call: [], other: ['Read'] } })).toEqual([])
      expect(bad({ toolProfiles: { call: 'read_presence' } })).not.toEqual([])
      expect(bad({ toolProfiles: ['call'] })).not.toEqual([])
      expect(bad({ toolProfiles: { call: { tools: ['say'], toolChoice: 'required', replyTool: 'say' } } })).toEqual([])
      expect(bad({ toolProfiles: { call: { tools: ['say'], toolChoice: 'sometimes' } } })).not.toEqual([])
      expect(bad({ toolProfiles: { call: { toolChoice: 'required' } } })).not.toEqual([])
      expect(bad({ profilePrompts: { call: 3 } })).not.toEqual([])
    })

    it('gives local subagent turns a generous timeout; junk is rejected', () => {
      const ll = defaults.agentBackend.localLlm
      expect(ll.subagentTimeoutMs).toBe(1_800_000)
      const bad = (patch: Record<string, unknown>) =>
        invalidConfigPaths({ agentBackend: { ...defaults.agentBackend, localLlm: { ...ll, ...patch } } })
      expect(bad({ subagentTimeoutMs: 3_600_000 })).toEqual([])
      expect(bad({ subagentTimeoutMs: 10 })).not.toEqual([])
      expect(bad({ subagentTimeoutMs: 'long' })).not.toEqual([])
    })

    it('accepts per-endpoint sampling overrides; junk is rejected', () => {
      const ll = defaults.agentBackend.localLlm
      const withOverrides = (overrides: Record<string, unknown>) =>
        invalidConfigPaths({
          agentBackend: {
            ...defaults.agentBackend,
            localLlm: {
              ...ll,
              endpoints: [{ id: 'worker', baseUrl: 'http://192.0.2.10:8090', models: ['m'], overrides }]
            }
          }
        })
      expect(withOverrides({ topP: 0.95, topK: 20, minP: 0, presencePenalty: 1.5 })).toEqual([])
      expect(withOverrides({ topP: 1.5 })).not.toEqual([])
      expect(withOverrides({ topK: -1 })).not.toEqual([])
      expect(withOverrides({ minP: 2 })).not.toEqual([])
      expect(withOverrides({ presencePenalty: 3 })).not.toEqual([])
      expect(withOverrides({ topK: 'twenty' })).not.toEqual([])
    })

    // A key a release stops reading must stay valid in a config that sets it:
    // the build refuses to deploy a schema the live config fails.
    it('accepts the retired localLlm.toolCallFormat a config may still set', () => {
      const localLlm = { ...defaults.agentBackend.localLlm, toolCallFormat: 'auto' }
      expect(invalidConfigPaths({ agentBackend: { ...defaults.agentBackend, localLlm } })).toEqual([])
    })

    it('accepts the retired contextManagement.recycle and .cleanup a config may still set', () => {
      // The live config's shape when the session recycle and the cleanup sweep were removed.
      const live = { contextManagement: { recycle: { enabled: false }, cleanup: { enabled: false } } }
      expect(invalidConfigPaths(live)).toEqual([])
      expect(
        validate({ ...defaults, contextManagement: { ...defaults.contextManagement, ...live.contextManagement } }).valid
      ).toBe(true)
      // Every retired key, as a config written from the old defaults holds them.
      const recycle = {
        enabled: true,
        thresholdPercent: 55,
        minIntervalMs: 300_000,
        prescription: 'standard',
        skipDuringSubagents: true,
        regrowPercent: 10,
        minReclaimPercent: 5,
        coldThresholdPercent: 20
      }
      const cleanup = { enabled: true, maxSessionSizeMB: 50, schedule: '0 4 * * *' }
      expect(invalidConfigPaths({ contextManagement: { recycle, cleanup } })).toEqual([])
      // The defaults no longer hold them, and the filter is all that is left.
      expect(Object.keys(defaults.contextManagement)).toEqual(['filter'])
      expect(invalidConfigPaths({ contextManagement: { recycle: { unknown: 1 } } })).toContain(
        '/contextManagement/recycle/unknown'
      )
    })

    it('accepts the retired forge.rethink.threads a config may still set, and the rethink harness', () => {
      const rethink = { ...defaults.forge.rethink, threads: { acme: 'acme main' } }
      expect(defaults.forge.rethink.harness).toBe('devin')
      expect(invalidConfigPaths({ forge: { ...defaults.forge, rethink } })).toEqual([])
      expect(validate({ forge: { ...defaults.forge, rethink: { ...rethink, harness: '' } } }).valid).toBe(false)
    })

    it('accepts a full forge section and rejects bad forge values', () => {
      const forge = {
        ...defaults.forge,
        enabled: true,
        identities: { github: 'hex-agent' },
        repos: { acme: ['acme-labs/widget', 'git.example.org/acme-labs/gadget'] },
        githubApiUrl: 'http://mock-github:8910',
        githubToken: 'test-token',
        trustedAuthors: { acme: ['alex-dev', 'sam-reporter'], '*': ['alex-dev'] }
      }
      expect(defaults.forge.trustedAuthors).toEqual({})
      expect(validate({ forge }).valid).toBe(true)
      expect(validate({ forge: { ...forge, trustedAuthors: { acme: [''] } } }).valid).toBe(false)
      expect(validate({ forge: { ...forge, trustedAuthors: { acme: 'alex-dev' } } }).valid).toBe(false)
      expect(validate({ forge: { ...forge, rethink: { ...forge.rethink, times: ['25:00'] } } }).valid).toBe(false)
      expect(validate({ forge: { ...forge, pollOpenMs: 10 } }).valid).toBe(false)
      expect(validate({ forge: { ...forge, identities: { gitlab: 'x' } } }).valid).toBe(false)
      expect(invalidConfigPaths({ forge: { ...forge, unknown: 1 } })).toContain('/forge/unknown')
      const classifier = { url: 'http://127.0.0.1:8080', model: 'decider', timeoutMs: 3000 }
      expect(validate({ forge: { ...forge, classifier } }).valid).toBe(true)
      expect(validate({ forge: { ...forge, classifier: { model: 'decider' } } }).valid).toBe(false)
      expect(validate({ forge: { ...forge, classifier: { ...classifier, timeoutMs: 1 } } }).valid).toBe(false)
      expect(invalidConfigPaths({ forge: { ...forge, classifier: { ...classifier, extra: 1 } } })).toContain(
        '/forge/classifier/extra'
      )
    })

    it('accepts harness profiles and model endpoints, and rejects bad ones', () => {
      expect(Object.keys(defaults.agentBackend.harnesses)).toEqual([
        'claude',
        'local',
        'devin',
        'opencode',
        'pi',
        'grok',
        'antigravity'
      ])
      // Grok Build and Antigravity start on their own logins: no endpoint, the CLI's default model.
      for (const name of ['grok', 'antigravity'] as const) {
        expect(defaults.agentBackend.harnesses[name]).toEqual({ adapter: name, allowedRoots: ['~/workspaces'] })
      }
      // OpenCode and Pi start on DeepSeek's endpoint: a run needs only the key.
      for (const name of ['opencode', 'pi'] as const) {
        expect(defaults.agentBackend.harnesses[name]).toEqual({
          adapter: name,
          endpoint: 'deepseek',
          allowedRoots: ['~/workspaces']
        })
      }
      expect(defaults.agentBackend.harnesses.local).toEqual({ adapter: 'local-llm' })
      expect(defaults.agentBackend.defaultHarness).toBe('claude')
      expect(defaults.agentBackend.harnesses.devin).toEqual({
        adapter: 'devin',
        model: 'swe-2-high',
        sandbox: 'harness',
        allowedRoots: ['~/workspaces'],
        configFile: '~/.config/devin/executor.json',
        mcp: true,
        maxConcurrent: 4
      })
      expect(defaults.agentBackend.endpoints).toEqual({
        deepseek: {
          api: 'openai',
          baseUrl: 'https://api.deepseek.com',
          apiKeySecret: 'deepseek-api-key',
          local: false
        },
        gemini: {
          api: 'openai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
          apiKeySecret: 'gemini-api-key',
          local: false
        },
        xai: { api: 'openai', baseUrl: 'https://api.grok.com/v1', apiKeySecret: 'xai-api-key', local: false }
      })
      const ab = defaults.agentBackend
      const endpoints = {
        studio: { api: 'openai', baseUrl: 'http://studio.example:8080/v1', local: true },
        cloud: { api: 'anthropic', baseUrl: 'https://llm.example/v1', apiKeySecret: 'cloudKey', local: false }
      }
      const harnesses = {
        ...ab.harnesses,
        pi: { adapter: 'pi', model: 'qwen3', endpoint: 'studio', sandbox: 'bwrap', allowedRoots: ['~/w'] },
        codex: {
          adapter: 'codex',
          model: 'gpt-x',
          endpoint: 'cloud',
          extraArgs: ['--x'],
          extraEnv: { A: 'b' },
          timeoutMinutes: 30
        }
      }
      expect(validate({ agentBackend: { ...ab, harnesses, endpoints } }).valid).toBe(true)
      expect(validate({ agentBackend: { ...ab, subagentDefaults: { harness: 'pi' } } }).valid).toBe(true)
      // An unknown adapter, a sandbox mode that does not exist, an endpoint without a URL.
      expect(validate({ agentBackend: { ...ab, harnesses: { x: { adapter: 'cursor', model: 'm' } } } }).valid).toBe(
        false
      )
      expect(
        validate({ agentBackend: { ...ab, harnesses: { x: { adapter: 'pi', model: 'm', sandbox: 'docker' } } } }).valid
      ).toBe(false)
      expect(validate({ agentBackend: { ...ab, endpoints: { e: { api: 'openai', local: true } } } }).valid).toBe(false)
      // A key belongs in the secret store, never in config.json.
      expect(
        invalidConfigPaths({ agentBackend: { ...ab, endpoints: { e: { ...endpoints.studio, apiKey: 'sk-1' } } } })
      ).toContain('/agentBackend/endpoints/e/apiKey')
      // The key itself lives in the secret store under the name apiKeySecret gives.
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-test-'))
      try {
        createSecretsStore(dataDir).set('cloudKey', 'sk-1')
        expect(createSecretsStore(dataDir).get('cloudKey')).toBe('sk-1')
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
      expect(validateSecrets({ cloudKey: 'sk-1' }).valid).toBe(true)
      expect(validateSecrets({ cloudKey: 1 }).valid).toBe(false)
      // The 26cea62 Devin section is gone: its fields live in the devin profile.
      expect(invalidConfigPaths({ agentBackend: { ...ab, devin: { defaultModel: 'swe-2-high' } } })).toContain(
        '/agentBackend/devin'
      )
    })

    it('accepts the route catalogue (agentBackend.providers), seeded by default, and rejects bad entries', () => {
      const ab = defaults.agentBackend
      expect(Object.keys(ab.providers)).toEqual([
        'anthropic',
        'cognition',
        'openai',
        'google',
        'antigravity',
        'xai',
        'grok',
        'deepseek',
        'openrouter'
      ])
      expect(invalidConfigPaths({ agentBackend: ab })).toEqual([])
      const custom = {
        label: 'Studio',
        protocol: 'openai',
        credential: { kind: 'local' },
        endpoint: 'studio',
        local: true,
        price: { inPerM: 0, outPerM: 0 },
        models: [{ id: 'qwen', label: 'Qwen', versions: [{ id: 'qwen3', label: '3', price: { note: 'free' } }] }]
      }
      expect(invalidConfigPaths({ agentBackend: { ...ab, providers: { ...ab.providers, studio: custom } } })).toEqual(
        []
      )
      const bad = (provider: unknown) => invalidConfigPaths({ agentBackend: { ...ab, providers: { x: provider } } })
      // A protocol that does not exist, a credential of no known kind, a key given in place of its secret name.
      expect(bad({ ...custom, protocol: 'grpc' })).toContain('/agentBackend/providers/x/protocol')
      expect(bad({ ...custom, credential: { kind: 'oauth' } }).length).toBeGreaterThan(0)
      expect(bad({ ...custom, credential: { kind: 'apiKey', key: 'sk-1' } }).length).toBeGreaterThan(0)
      expect(bad({ ...custom, credential: { kind: 'apiKey', secret: 'k' } })).toEqual([])
      expect(bad({ ...custom, models: [{ id: 'm' }] }).length).toBeGreaterThan(0)
      expect(bad({ ...custom, price: { inPerM: -1 } }).length).toBeGreaterThan(0)
      expect(bad({ label: 'x', models: [] }).length).toBeGreaterThan(0)
    })

    it('accepts the graphcoder flag, off by default, and rejects bad values', () => {
      expect(defaults.graphcoder).toEqual({ enabled: false })
      expect(validate({ graphcoder: { enabled: true } }).valid).toBe(true)
      expect(validate({ graphcoder: { enabled: 'yes' } }).valid).toBe(false)
      expect(invalidConfigPaths({ graphcoder: { enabled: true, repos: [] } })).toContain('/graphcoder/repos')
    })

    it('accepts the goals flag, off by default, and rejects bad values', () => {
      expect(defaults.goals).toEqual({
        enabled: false,
        tokenBudget: 200_000,
        maxOutputTokens: 1_500,
        debounceMs: 60_000
      })
      expect(validate({ goals: { enabled: true } }).valid).toBe(true)
      expect(validate({ goals: { enabled: 'yes' } }).valid).toBe(false)
      expect(invalidConfigPaths({ goals: { enabled: true, repos: [] } })).toContain('/goals/repos')
    })

    it('accepts the goal-state model settings and rejects bad ones', () => {
      const model = { endpoint: 'studio', model: 'qwen4' }
      const goals = { ...defaults.goals, localModel: model, sharedModel: model, promptFile: '/p/goal.md' }
      expect(validate({ goals }).valid).toBe(true)
      expect(validate({ goals: { tokenBudget: -1 } }).valid).toBe(false)
      expect(validate({ goals: { maxOutputTokens: 0 } }).valid).toBe(false)
      expect(validate({ goals: { debounceMs: -5 } }).valid).toBe(false)
      expect(validate({ goals: { localModel: { endpoint: 'studio' } } }).valid).toBe(false)
      expect(validate({ goals: { localModel: { endpoint: '', model: 'm' } } }).valid).toBe(false)
      expect(validate({ goals: { promptFile: '' } }).valid).toBe(false)
    })

    it('defaults the notes indexer to the five note sources and rejects malformed ones', () => {
      const idx = defaults.embeddings.index
      expect(idx.enabled).toBe(true)
      expect(idx.intervalMinutes).toBe(30)
      expect(idx.sources.map((s) => s.collection)).toEqual(['daily-notes', 'plans', 'research', 'membranes', 'memory'])
      expect(
        validate({ embeddings: { index: { enabled: false, intervalMinutes: 5, sources: idx.sources } } }).valid
      ).toBe(true)
      expect(validate({ embeddings: { index: { intervalMinutes: 0 } } }).valid).toBe(false)
      expect(validate({ embeddings: { index: { sources: [{ collection: 'x', root: '.' }] } } }).valid).toBe(false)
    })

    it('accepts a live-shaped config with the fields running code reads', () => {
      const ab = defaults.agentBackend
      const live = {
        agentBackend: {
          ...ab,
          claudeCode: { ...ab.claudeCode, litellm: { url: 'http://litellm:4000', apiKey: 'k' } },
          localLlm: {
            ...ab.localLlm,
            compactThreshold: 20000,
            modelsRegistry: '/home/user/.local/share/llama.cpp/models.json'
          },
          subagentDefaults: { harness: 'devin', model: 'swe-2-high', timeoutMinutes: 60 }
        },
        deviceOverrides: { laptop: { label: 'Laptop', sshHost: 'laptop', watchServices: ['tts'] } }
      }
      const result = validate(live)
      expect(result.errors).toEqual([])
      expect(result.valid).toBe(true)
    })

    it('accepts config with only some keys (defaults fill rest)', () => {
      const result = validate({ server: { port: 3001, host: 'localhost' } })
      expect(result.valid).toBe(true)
    })

    it('rejects non-object config', () => {
      expect(validate('string').valid).toBe(false)
      expect(validate(null).valid).toBe(false)
      expect(validate(42).valid).toBe(false)
    })

    it('rejects invalid server.port type', () => {
      const result = validate({ server: { port: 'not-a-number', host: 'localhost' } })
      expect(result.valid).toBe(false)
      expect(result.errors.length).toBeGreaterThan(0)
    })

    it('rejects negative port number', () => {
      const result = validate({ server: { port: -1, host: 'localhost' } })
      expect(result.valid).toBe(false)
    })

    it('returns detailed error messages for each violation', () => {
      const result = validate({ server: { port: 'bad', host: 123 } })
      expect(result.valid).toBe(false)
      expect(result.errors.length).toBeGreaterThanOrEqual(2)
    })

    it('rejects unknown top-level keys', () => {
      const result = validate({ unknownKey: true })
      expect(result.valid).toBe(false)
    })
  })

  describe('invalidConfigPaths', () => {
    it('returns [] for valid config', () => {
      expect(invalidConfigPaths(defaults)).toEqual([])
      expect(invalidConfigPaths({ server: { port: 3001, host: 'localhost' } })).toEqual([])
    })

    it('returns [] for a non-object', () => {
      expect(invalidConfigPaths('nope')).toEqual([])
    })

    it('points at the bad leaf for a type/enum violation', () => {
      expect(invalidConfigPaths({ server: { port: 'bad' } })).toContain('/server/port')
    })

    it('points at the offending child key for additionalProperties violations', () => {
      // The dead key itself, not the whole /agentBackend section.
      const paths = invalidConfigPaths({ agentBackend: { openclaw: { gatewayUrl: 'ws://x' } } })
      expect(paths).toContain('/agentBackend/openclaw')
      expect(paths).not.toContain('/agentBackend')
    })

    it('trims an invalid array item back to the array key', () => {
      // /agentBackend/enabled/0 → /agentBackend/enabled, so the field is dropped
      // wholesale and defaults restore a coherent value.
      const paths = invalidConfigPaths({ agentBackend: { enabled: ['openclaw'] } })
      expect(paths).toContain('/agentBackend/enabled')
      expect(paths).not.toContain('/agentBackend/enabled/0')
    })
  })
})
