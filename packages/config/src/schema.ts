// Config JSON Schema definition and validation

import Ajv from 'ajv'

/** A route catalogue price (`agentBackend.providers`): US dollars per million tokens, or a monthly plan. */
const ROUTE_PRICE_SCHEMA = {
  type: 'object',
  properties: {
    inPerM: { type: 'number', minimum: 0 },
    outPerM: { type: 'number', minimum: 0 },
    monthly: { type: 'number', minimum: 0 },
    note: { type: 'string' }
  },
  additionalProperties: false
} as const

export const schema = {
  type: 'object',
  properties: {
    server: {
      type: 'object',
      properties: {
        port: { type: 'number', minimum: 0, maximum: 65535 },
        host: { type: 'string' },
        tls: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' }
          },
          required: ['enabled'],
          additionalProperties: false
        },
        allowedOrigins: { type: 'array', items: { type: 'string', pattern: '^https?://[^/]+/?$' } }
      },
      additionalProperties: false
    },
    workspace: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        globalPath: { type: 'string' }
      },
      additionalProperties: false
    },
    agentBackend: {
      type: 'object',
      properties: {
        enabled: {
          type: 'array',
          items: { type: 'string', enum: ['claude-code', 'local-llm', 'mock'] }
        },
        default: { type: 'string', enum: ['claude-code', 'local-llm', 'mock'] },
        claudeCode: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            agentDir: { type: 'string' },
            defaultModel: { type: 'string' },
            modelContextWindows: {
              type: 'object',
              additionalProperties: { type: 'number' }
            },
            threadDisallowedTools: { type: 'array', items: { type: 'string' } },
            threadExtraSkills: {
              anyOf: [
                { type: 'array', items: { type: 'string' } },
                { type: 'string', enum: ['all'] }
              ]
            },
            litellm: {
              type: 'object',
              properties: {
                url: { type: 'string' },
                apiKey: { type: 'string' }
              },
              required: ['url'],
              additionalProperties: false
            }
          },
          additionalProperties: false
        },
        localLlm: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string' },
            model: { type: 'string' },
            contextWindow: { type: 'number', minimum: 1 },
            temperature: { type: 'number', minimum: 0, maximum: 2 },
            maxTokens: { type: 'number', minimum: 1 },
            timeoutMs: { type: 'number', minimum: 1000 },
            subagentTimeoutMs: { type: 'number', minimum: 1000 },
            /** @deprecated — use reasoning instead; kept for backward-compat deserialization */
            thinking: { type: 'boolean' },
            reasoning: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean' },
                effort: { type: 'string', enum: ['low', 'medium', 'high'] },
                maxTokens: { type: 'number', minimum: 0 }
              },
              required: ['enabled', 'effort', 'maxTokens'],
              additionalProperties: false
            },
            modelsRegistry: { type: 'string' },
            toolProfiles: {
              type: 'object',
              additionalProperties: {
                anyOf: [
                  { type: 'array', items: { type: 'string' } },
                  {
                    type: 'object',
                    properties: {
                      tools: { type: 'array', items: { type: 'string' } },
                      toolChoice: { enum: ['auto', 'required', 'schema'] },
                      replyTool: { type: 'string' }
                    },
                    required: ['tools'],
                    additionalProperties: false
                  }
                ]
              }
            },
            profilePrompts: { type: 'object', additionalProperties: { type: 'string' } },
            sandbox: {
              type: 'object',
              properties: {
                allowedCwds: { type: 'array', items: { type: 'string' } },
                bashTimeout: { type: 'number', minimum: 0 }
              },
              additionalProperties: false
            },
            endpoints: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  baseUrl: { type: 'string' },
                  models: { type: 'array', items: { type: 'string' } },
                  defaultModel: { type: 'string' },
                  overrides: {
                    type: 'object',
                    properties: {
                      temperature: { type: 'number', minimum: 0, maximum: 2 },
                      maxTokens: { type: 'number', minimum: 1 },
                      contextWindow: { type: 'number', minimum: 1 },
                      compactThreshold: { type: 'number', minimum: 1 },
                      timeoutMs: { type: 'number', minimum: 1000 },
                      reasoning: {
                        type: 'object',
                        properties: {
                          enabled: { type: 'boolean' },
                          effort: { type: 'string' },
                          maxTokens: { type: 'number', minimum: 0 }
                        },
                        additionalProperties: false
                      },
                      topP: { type: 'number', minimum: 0, maximum: 1 },
                      topK: { type: 'integer', minimum: 0 },
                      minP: { type: 'number', minimum: 0, maximum: 1 },
                      presencePenalty: { type: 'number', minimum: -2, maximum: 2 }
                    },
                    additionalProperties: false
                  }
                },
                required: ['id', 'baseUrl', 'models'],
                additionalProperties: false
              }
            },
            compactThreshold: { type: 'number', minimum: 1 },
            // Retired (nothing reads it); accepted so a config that still sets it deploys.
            toolCallFormat: { type: 'string' }
          },
          additionalProperties: false
        },
        harnesses: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              adapter: {
                type: 'string',
                enum: ['claude', 'local-llm', 'devin', 'codex', 'opencode', 'pi', 'grok', 'antigravity']
              },
              bin: { type: 'string' },
              model: { type: 'string' },
              endpoint: { type: 'string' },
              sandbox: { type: 'string', enum: ['harness', 'bwrap', 'none'] },
              allowedRoots: { type: 'array', items: { type: 'string' } },
              mcp: { type: 'boolean' },
              configFile: { type: 'string' },
              extraArgs: { type: 'array', items: { type: 'string' } },
              extraEnv: { type: 'object', additionalProperties: { type: 'string' } },
              timeoutMinutes: { type: 'number', minimum: 1 },
              maxConcurrent: { type: 'integer', minimum: 1 },
              overflow: { type: 'string' }
            },
            required: ['adapter'],
            additionalProperties: false
          }
        },
        defaultHarness: { type: 'string' },
        endpoints: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              api: { type: 'string', enum: ['openai', 'anthropic'] },
              baseUrl: { type: 'string', minLength: 1 },
              apiKeySecret: { type: 'string' },
              local: { type: 'boolean' }
            },
            required: ['api', 'baseUrl', 'local'],
            additionalProperties: false
          }
        },
        providers: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              protocol: { type: 'string', enum: ['anthropic', 'openai', 'openai-responses', 'vendor'] },
              protocols: {
                type: 'array',
                items: { type: 'string', enum: ['anthropic', 'openai', 'openai-responses'] }
              },
              vendor: { type: 'string' },
              credential: {
                oneOf: [
                  {
                    type: 'object',
                    properties: { kind: { const: 'login' }, login: { type: 'string', minLength: 1 } },
                    required: ['kind', 'login'],
                    additionalProperties: false
                  },
                  {
                    type: 'object',
                    properties: { kind: { const: 'apiKey' }, secret: { type: 'string', minLength: 1 } },
                    required: ['kind', 'secret'],
                    additionalProperties: false
                  },
                  {
                    type: 'object',
                    properties: { kind: { const: 'local' } },
                    required: ['kind'],
                    additionalProperties: false
                  }
                ]
              },
              endpoint: { type: 'string' },
              localLlmEndpoint: { type: 'string' },
              local: { type: 'boolean' },
              price: ROUTE_PRICE_SCHEMA,
              models: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', minLength: 1 },
                    label: { type: 'string' },
                    versions: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', minLength: 1 },
                          label: { type: 'string' },
                          price: ROUTE_PRICE_SCHEMA
                        },
                        required: ['id'],
                        additionalProperties: false
                      }
                    }
                  },
                  required: ['id', 'versions'],
                  additionalProperties: false
                }
              }
            },
            required: ['protocol', 'credential', 'models'],
            additionalProperties: false
          }
        },
        subagentDefaults: {
          type: 'object',
          properties: {
            harness: { type: 'string' },
            backend: { type: 'string' },
            model: { type: 'string' },
            timeoutMinutes: { type: 'number', minimum: 1 }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    ad4m: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        mcpUrl: { type: 'string' },
        wake: {
          type: 'object',
          properties: {
            template: { type: 'string' },
            contextMessages: { type: 'integer', minimum: 0, maximum: 30 },
            contextLine: { type: 'string' },
            routed: {
              type: 'object',
              properties: { explicit: { type: 'string' }, probable: { type: 'string' } },
              additionalProperties: false
            },
            labels: {
              type: 'object',
              properties: {
                verified: { type: 'string' },
                unverified: { type: 'string' },
                viaLink: { type: 'string' },
                viaText: { type: 'string' },
                unknownParents: { type: 'string' }
              },
              additionalProperties: false
            }
          },
          additionalProperties: false
        },
        routing: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            windowMs: { type: 'integer', minimum: 0 },
            retainMs: { type: 'integer', minimum: 0 }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    imageGen: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        endpoint: { type: 'string' },
        apiKey: { type: 'string' },
        model: { type: 'string' },
        outputDir: { type: 'string' },
        extraArgs: { type: 'object' },
        defaults: {
          type: 'object',
          properties: {
            steps: { type: 'integer', minimum: 1 },
            cfgScale: { type: 'number', minimum: 0 },
            sampler: { type: 'string' }
          },
          additionalProperties: false
        },
        maxPixels: { type: 'integer', minimum: 1024 },
        timeoutMs: { type: 'integer', minimum: 1000 }
      },
      additionalProperties: false
    },
    webSearch: {
      type: 'object',
      properties: {
        searxngUrl: { type: 'string' }
      },
      additionalProperties: false
    },
    uploads: {
      type: 'object',
      properties: {
        maxFileMb: { type: 'integer', minimum: 1 }
      },
      additionalProperties: false
    },
    calls: {
      type: 'object',
      properties: {
        defaultInput: { enum: ['stt', 'waker'] },
        addressNames: { type: 'array', items: { type: 'string' } },
        followUpMs: { type: 'integer', minimum: 0 },
        harness: { type: 'string' },
        model: { type: 'string' }
      },
      additionalProperties: false
    },
    voice: {
      type: 'object',
      properties: {
        transcribeUrl: { type: 'string' },
        ttsUrl: { type: 'string' },
        llmBaseUrl: { type: 'string' },
        llmModel: { type: 'string' },
        autoTts: { type: 'boolean' },
        ackDelayMs: { type: 'number', minimum: 0, maximum: 10000 },
        conversationSummary: { type: 'boolean' },
        prompts: {
          type: 'object',
          properties: {
            ackSystem: { type: 'string' },
            summarySystem: { type: 'string' },
            conversationSummarySystem: { type: 'string' }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    services: {
      type: 'object',
      properties: {
        external: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              label: { type: 'string' },
              healthUrl: { type: 'string' },
              port: { type: 'number', minimum: 1, maximum: 65535 },
              path: { type: 'string' }
            },
            required: ['name', 'healthUrl', 'port'],
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    },
    identity: {
      type: 'object',
      properties: {
        agentName: { type: 'string' },
        agentIcon: { type: 'string' }
      },
      additionalProperties: false
    },
    models: {
      type: 'object',
      properties: {
        available: { type: 'array', items: { type: 'string' } },
        default: { type: 'string' }
      },
      additionalProperties: false
    },
    personality: {
      type: 'object',
      properties: {
        sourceDir: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        separator: { type: 'string' }
      },
      additionalProperties: false
    },
    seed: {
      type: 'object',
      properties: {
        membraneId: { type: 'string' },
        membraneName: { type: 'string' },
        threadLabel: { type: 'string' }
      },
      additionalProperties: false
    },
    contextManagement: {
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            trimThresholdBytes: { type: 'number', minimum: 0 },
            trimMaxLines: { type: 'number', minimum: 1 },
            searchTrimBytes: { type: 'number', minimum: 0 },
            dedupMinBytes: { type: 'number', minimum: 0 },
            stripSignatures: { type: 'boolean' }
          },
          additionalProperties: false
        },
        // Retired (the session recycle and the cleanup sweep are gone; nothing
        // reads these); accepted so a config that still sets them deploys.
        recycle: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            thresholdPercent: { type: 'number', minimum: 0, maximum: 100 },
            minIntervalMs: { type: 'number', minimum: 0 },
            prescription: { type: 'string' },
            skipDuringSubagents: { type: 'boolean' },
            regrowPercent: { type: 'number', minimum: 0, maximum: 100 },
            minReclaimPercent: { type: 'number', minimum: 0, maximum: 100 },
            coldThresholdPercent: { type: 'number', minimum: 0, maximum: 100 }
          },
          additionalProperties: false
        },
        cleanup: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            maxSessionSizeMB: { type: 'number', minimum: 0 },
            schedule: { type: 'string' }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    hazards: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        label: { type: 'string' },
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lon: { type: 'number', minimum: -180, maximum: 180 },
        fireDistrict: { type: 'string' },
        fireRadiusKm: { type: 'number', minimum: 0 },
        anyFireRadiusKm: { type: 'number', minimum: 0 },
        pollMs: { type: 'number', minimum: 30000 },
        forecastPollMs: { type: 'number', minimum: 60000 },
        timeZone: { type: 'string' }
      },
      additionalProperties: false
    },
    forge: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        identities: {
          type: 'object',
          properties: { github: { type: 'string', minLength: 1 } },
          additionalProperties: false
        },
        planDirs: { type: 'array', items: { type: 'string', minLength: 1 } },
        repos: {
          type: 'object',
          additionalProperties: { type: 'array', items: { type: 'string', minLength: 1 } }
        },
        trustedAuthors: {
          type: 'object',
          additionalProperties: { type: 'array', items: { type: 'string', minLength: 1 } }
        },
        mentions: { type: 'array', items: { type: 'string', minLength: 1 } },
        triage: {
          type: 'object',
          additionalProperties: { type: 'string', enum: ['info', 'needs-agent', 'owned', 'model'] }
        },
        membraneTriage: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: { type: 'string', enum: ['info', 'needs-agent', 'owned', 'model'] }
          }
        },
        milestones: {
          type: 'object',
          additionalProperties: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1 },
                name: { type: 'string', minLength: 1 },
                note: { type: 'string' }
              },
              required: ['id', 'name'],
              additionalProperties: false
            }
          }
        },
        mentalModels: {
          type: 'object',
          additionalProperties: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                repo: { type: 'string', minLength: 1 },
                path: { type: 'string', minLength: 1 },
                ref: { type: 'string', minLength: 1 }
              },
              required: ['repo', 'path', 'ref'],
              additionalProperties: false
            }
          }
        },
        pollOpenMs: { type: 'number', minimum: 10000 },
        pollAllMs: { type: 'number', minimum: 30000 },
        windowDays: { type: 'number', minimum: 1, maximum: 365 },
        githubApiUrl: { type: 'string', minLength: 1 },
        githubToken: { type: 'string', minLength: 1 },
        classifier: {
          type: 'object',
          properties: {
            url: { type: 'string', minLength: 1 },
            model: { type: 'string', minLength: 1 },
            timeoutMs: { type: 'number', minimum: 100 }
          },
          required: ['url'],
          additionalProperties: false
        },
        rethink: {
          type: 'object',
          properties: {
            times: { type: 'array', items: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } },
            maxJobs: { type: 'number', minimum: 0 },
            tokenBudget: { type: 'number', minimum: 0 },
            harness: { type: 'string', minLength: 1 },
            // Retired (nothing reads it); accepted so a config that still sets it deploys.
            threads: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } },
            jobsFile: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    localModels: {
      type: 'object',
      properties: {
        registry: { type: 'string' },
        servers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^[A-Za-z0-9_-]+$' },
              label: { type: 'string' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              unit: { type: 'string', pattern: '^[A-Za-z0-9_@][A-Za-z0-9_.@-]*\\.service$' },
              protected: { type: 'boolean' },
              memoryMax: { type: 'string', pattern: '^[0-9]+[KMGT]?$' },
              conflicts: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9_.@-]+$' } }
            },
            required: ['id', 'label', 'port', 'unit'],
            additionalProperties: false
          }
        },
        rules: {
          type: 'object',
          properties: {
            sizeFactor: { type: 'number', minimum: 1 },
            keepRamFreeGiB: { type: 'number', minimum: 0 },
            gttHeadroomGiB: { type: 'number', minimum: 0 },
            gttReserveGiB: { type: 'number', minimum: 0 },
            bigModelGiB: { type: 'number', minimum: 0 },
            soloModelGiB: { type: 'number', minimum: 0 }
          },
          additionalProperties: false
        },
        loadTimeoutSec: { type: 'integer', minimum: 5 }
      },
      additionalProperties: false
    },
    goals: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        tokenBudget: { type: 'number', minimum: 0 },
        maxOutputTokens: { type: 'integer', minimum: 1 },
        debounceMs: { type: 'number', minimum: 0 },
        localModel: {
          type: 'object',
          properties: { endpoint: { type: 'string', minLength: 1 }, model: { type: 'string', minLength: 1 } },
          required: ['endpoint', 'model'],
          additionalProperties: false
        },
        sharedModel: {
          type: 'object',
          properties: { endpoint: { type: 'string', minLength: 1 }, model: { type: 'string', minLength: 1 } },
          required: ['endpoint', 'model'],
          additionalProperties: false
        },
        promptFile: { type: 'string', minLength: 1 }
      },
      additionalProperties: false
    },
    embeddings: {
      type: 'object',
      properties: {
        index: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            intervalMinutes: { type: 'number', minimum: 1 },
            sources: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  collection: { type: 'string', minLength: 1 },
                  root: { type: 'string' },
                  globs: { type: 'array', items: { type: 'string' } }
                },
                required: ['collection', 'root', 'globs'],
                additionalProperties: false
              }
            }
          },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    graphcoder: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' }
      },
      additionalProperties: false
    },
    deviceOverrides: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          sshHost: { type: 'string' },
          osHint: { type: 'string' },
          watchServices: { type: 'array', items: { type: 'string' } }
        },
        additionalProperties: false
      }
    }
  },
  additionalProperties: false
} as const

/** Secret keys live in {dataDir}/secrets.json, not config.json. Names are
 *  free-form (an endpoint's `apiKeySecret` picks one); values are strings. */
export const secretsSchema = {
  type: 'object',
  additionalProperties: { type: 'string' }
} as const

const ajv = new Ajv({ allErrors: true, strict: false })
const validateFn = ajv.compile(schema)
const validateSecretsFn = ajv.compile(secretsSchema)

export function validate(config: unknown): { valid: boolean; errors: string[] } {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return { valid: false, errors: ['config must be an object'] }
  }
  const valid = validateFn(config)
  if (valid) return { valid: true, errors: [] }
  const errors = (validateFn.errors ?? []).map((e) => `${e.instancePath || '/'}: ${e.message}`)
  return { valid: false, errors }
}

/**
 * For an invalid config, return the JSON-pointer paths of the offending nodes —
 * precise enough to prune just the bad keys and let defaults backfill, instead
 * of discarding the entire config. Returns [] when the config is valid.
 *
 * - `additionalProperties` violations point at the parent (e.g. `/agentBackend`)
 *   with the offending key in `params.additionalProperty`; we append it so the
 *   path addresses the dead key itself (`/agentBackend/openclaw`), not the whole
 *   section.
 * - Array-item violations carry the index (e.g. `/agentBackend/enabled/0`); we
 *   trim back to the array key (`/agentBackend/enabled`) so the field is dropped
 *   wholesale and defaults restore a coherent value rather than a holey array.
 */
export function invalidConfigPaths(config: unknown): string[] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return []
  if (validateFn(config)) return []
  const paths = new Set<string>()
  for (const e of validateFn.errors ?? []) {
    if (e.keyword === 'additionalProperties') {
      const extra = (e.params as { additionalProperty?: string }).additionalProperty
      if (extra) paths.add(`${e.instancePath}/${extra}`)
      continue
    }
    // Trim a trailing array index (and anything after it) back to the array key.
    const segs = e.instancePath.split('/')
    const firstIdx = segs.findIndex((s, i) => i > 0 && /^\d+$/.test(s))
    paths.add(firstIdx === -1 ? e.instancePath : segs.slice(0, firstIdx).join('/'))
  }
  // Drop the empty-string path (whole-document error) — nothing precise to prune.
  paths.delete('')
  return [...paths]
}

export function validateSecrets(secrets: unknown): { valid: boolean; errors: string[] } {
  if (typeof secrets !== 'object' || secrets === null || Array.isArray(secrets)) {
    return { valid: false, errors: ['secrets must be an object'] }
  }
  const valid = validateSecretsFn(secrets)
  if (valid) return { valid: true, errors: [] }
  const errors = (validateSecretsFn.errors ?? []).map((e) => `${e.instancePath || '/'}: ${e.message}`)
  return { valid: false, errors }
}

/** Returns true if `dotPath` is a secret key. Keep this in sync with secretsSchema. */
export function isSecretPath(dotPath: string): boolean {
  return dotPath === 'secrets' || dotPath.startsWith('secrets.')
}
