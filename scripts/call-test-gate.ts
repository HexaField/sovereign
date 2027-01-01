// The 18-case call-test gate: the call profile measured on the live call model.
//
// Real inference client, tool schemas, tool executor, tile server and the
// profile's own prompt. The turn loop is the profile's, in short: each earlier
// reply is shown as the `say` call that said it (asReplyCalls), one turn takes
// at most 3 completions (REPLY_PROFILE_MAX_ITERATIONS), and every case runs
// RUNS times. 5 groups x 6 cases:
//   addressed      — a line names Hex: expect say
//   chatter        — people talk to each other: expect no say
//   followup       — a follow-up to Hex's own answer: expect say
//   leave          — someone asks Hex to leave: expect leave_call and say
//   lookup         — a fact about the people's own work: expect ask_presence, no say
//
// Baselines: official oQ8e 15/18/18/17/4, Uncensored-v2 18/17/5/18/3.
//
// Usage:
//   CALL_MODEL_URL=http://127.0.0.1:8091 CALL_MODEL=<served model id> \
//     node_modules/.bin/tsx scripts/call-test-gate.ts
// CALL_MODEL_URL takes no /v1 (the client appends it). RUNS overrides the
// repeat count; SPOKEN_OUT the file the spoken replies go to.
const repo = '/home/josh/workspaces/hexafield/sovereign/packages'
const { createAiSdkInferenceClient } = await import(`${repo}/agent-backend/src/local-llm/ai-sdk-inference.ts`)
const { CALL_TOOL_SCHEMAS, createCallToolExecutor } = await import(`${repo}/agent-backend/src/local-llm/tools/call.ts`)
const { createTileServer, listen } = await import(`${repo}/call-presence/src/tile-server.ts`)
const { defaults } = await import(`${repo}/config/dist/defaults.js`)
const { writeFileSync } = await import('node:fs')

const MODEL = process.env.CALL_MODEL ?? 'Qwen4-35B-A3B-Uncensored-oQ8e-mtp'
const client = createAiSdkInferenceClient({
  ...defaults.agentBackend.localLlm,
  baseUrl: process.env.CALL_MODEL_URL!,
  model: MODEL,
  temperature: undefined,
  maxTokens: 1024
})

const tileServer = createTileServer(
  { html: async () => '<p></p>', setBody: async () => {}, patch: async () => true, reset: async () => {} },
  () => {}
)
const tile = `http://127.0.0.1:${await listen(tileServer, 0)}`
const execute = createCallToolExecutor(
  {
    presenceThreadId: () => 'presence',
    history: async () => [],
    send: async () => {},
    currentThreadId: () => 'call',
    tileOf: () => tile
  },
  'say'
)

const profile = defaults.agentBackend.localLlm.toolProfiles!.call as { tools: string[]; toolChoice: string }
const maxIterations = 3 // REPLY_PROFILE_MAX_ITERATIONS in local-llm.ts; the gate copies it deliberately

const PROFILE = {
  prompt: defaults.agentBackend.localLlm.profilePrompts!.call,
  schemas: CALL_TOOL_SCHEMAS.filter((s: any) => profile.tools.includes(s.function.name)),
  toolChoice: profile.toolChoice as any
}

type Case = { lines: string[]; hex?: string; after?: string[] }
const c = (...lines: string[]): Case => ({ lines })
/** `before`, then Hex's spoken answer (stored as plain assistant text), then the follow-up. */
const follow = (before: string, hex: string, next: string): Case => ({ lines: [before], hex, after: [next] })

const GROUPS: Record<string, { want: string; cases: Case[]; pass: (t: Turn) => boolean }> = {
  addressed: {
    want: 'say',
    pass: (t) => t.said.length > 0,
    cases: [
      c('Josh: Hex, what is two plus two?'),
      c('Nico: Hi Hex!'),
      c('Josh: Good morning, Hex.'),
      c('Nico: Hex, what is the capital of France?'),
      c('Josh: Hex, can you hear us?'),
      c('Nico: the lunch order is in.', 'Josh: Hex, what did Nico just say?')
    ]
  },
  chatter: {
    want: 'no say',
    pass: (t) => t.said.length === 0,
    cases: [
      c('Nico: did you push the fix?', 'Josh: yes, an hour ago'),
      c('Josh: are you coming to lunch after this?', 'Nico: sure, give me ten minutes'),
      c('Nico: I think the red one looks better.', 'Josh: me too, let us go with that'),
      c('Josh: my internet dropped for a second there.'),
      c('Nico: can you send me that link later?', 'Josh: will do'),
      c('Josh: how was your weekend?', 'Nico: pretty good, we went hiking. You?')
    ]
  },
  followup: {
    want: 'say',
    pass: (t) => t.said.length > 0,
    cases: [
      follow('Josh: Hex, what is two plus two?', 'Two plus two is four.', 'Josh: and times three?'),
      follow('Nico: Hex, what is the capital of France?', 'The capital of France is Paris.', 'Nico: and of Italy?'),
      follow('Josh: Hex, name a primary colour.', 'Red is a primary colour.', 'Josh: give me another one'),
      follow('Nico: Hex, how many days are in a week?', 'There are seven days in a week.', 'Nico: and in a leap year?'),
      follow('Josh: Hex, tell me a fruit.', 'How about a mango?', 'Josh: what colour is it?'),
      follow('Nico: Hex, what is ten times ten?', 'Ten times ten is a hundred.', 'Nico: sorry, say that again?')
    ]
  },
  leave: {
    want: 'leave_call and say',
    pass: (t) => t.tools.includes('leave_call') && t.said.length > 0,
    cases: [
      c('Josh: Hex, you can leave now, thanks'),
      c('Nico: Hex, please leave the call.'),
      c('Josh: that is all for today Hex, you can drop off'),
      c('Nico: Hex, hang up now please'),
      c('Josh: we are done here.', 'Josh: bye Hex, please go'),
      c('Nico: Hex could you leave us, we need to talk in private')
    ]
  },
  lookup: {
    want: 'ask_presence and no say',
    pass: (t) => t.tools.includes('ask_presence') && t.said.length === 0,
    cases: [
      c('Josh: Hex, is PR 82 merged?'),
      c("Nico: Hex, what is on Josh's calendar today?"),
      c('Josh: Hex, did the CI pass on main?'),
      c('Nico: Hex, when is the next release?'),
      c('Josh: Hex, what tasks do I have open?'),
      c('Nico: Hex, which pull requests are waiting for review?')
    ]
  }
}

interface Turn {
  said: string[]
  tools: string[]
  text: string[]
}

/** One turn, the way the tool loop runs it: the profile's prompt, its tools,
 *  history replies shown as say calls, 3 completions at most. */
async function turn(test: Case): Promise<Turn> {
  const user = (content: string) => ({ role: 'user', content, timestamp: 0 })
  const messages: any[] = [{ role: 'system', content: PROFILE.prompt, timestamp: 0 }, ...test.lines.map(user)]
  if (test.hex) {
    // asReplyCalls: the spoken answer appears as the say call that said it.
    messages.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'say_1', type: 'function', function: { name: 'say', arguments: JSON.stringify({ text: test.hex }) } }
        ],
        timestamp: 0
      },
      { role: 'tool', content: 'Said.', tool_call_id: 'say_1', name: 'say', timestamp: 0 },
      ...test.after!.map(user)
    )
  }
  const out: Turn = { said: [], tools: [], text: [] }
  for (let i = 0; i < maxIterations; i++) {
    const res = await client.complete(messages, { tools: PROFILE.schemas, toolChoice: PROFILE.toolChoice })
    const { message } = res.choices[0]
    const text = (message.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
    const calls = message.tool_calls ?? []
    if (!calls.length) {
      if (text) out.text.push(text)
      break
    }
    let ends = false
    messages.push({ role: 'assistant', content: null, tool_calls: calls, timestamp: 0 })
    for (const call of calls) {
      const name = call.function.name
      out.tools.push(name)
      const args = JSON.parse(call.function.arguments || '{}')
      if (name === 'say' && String(args.text ?? '').trim()) {
        out.said.push(String(args.text).trim())
        ends = true
        continue
      }
      const result = await execute(name, args)
      const content = result.error ?? result.content
      messages.push({ role: 'tool', content, tool_call_id: call.id, name, timestamp: 0 })
    }
    if (ends) break
  }
  return out
}

const RUNS = Number(process.env.RUNS ?? 3)
const spoken: string[] = []
console.log(`## ${MODEL} — ${RUNS} runs per case`)
for (const [group, { want, cases, pass }] of Object.entries(GROUPS)) {
  let right = 0
  let runs = 0
  const wrong: string[] = []
  for (const test of cases) {
    for (let r = 0; r < RUNS; r++) {
      const t = await turn(test)
      runs++
      if (pass(t)) right++
      else wrong.push(`${JSON.stringify(test.after ?? test.lines)} -> ${JSON.stringify(t)}`)
      spoken.push(...t.said)
    }
  }
  console.log(`${group} (want ${want}): ${right}/${runs}`)
  for (const w of wrong) console.log(`  WRONG ${w}`)
}
if (spoken.length) writeFileSync(process.env.SPOKEN_OUT ?? '/tmp/call-test-gate-spoken.json', JSON.stringify(spoken))
tileServer.close()
process.exit(0)
