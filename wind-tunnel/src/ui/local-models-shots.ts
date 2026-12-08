// UI lane: the System view's Local models tab, with a faked backend in the
// container (it has no systemd and no llama-server).
//
// The script writes a small `systemctl` into the container that keeps unit
// state in files, starts one fake llama server (health, models, props, slots)
// per port of an active unit, and writes a registry of sparse model files. The
// servers, rules and routes are Sovereign's real ones.
//
//   ./wind-tunnel/run.sh --ui --ui-script local-models-shots [--baseline]

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const compose = ['compose', '-f', 'docker/docker-compose.yml', 'exec', '-T', 'sovereign']
const inContainer = (script: string) => execFileSync('docker', [...compose, 'sh', '-c', script])
const writeInContainer = (file: string, text: string) =>
  execFileSync('docker', [...compose, 'sh', '-c', `mkdir -p "$(dirname ${file})" && cat > ${file}`], { input: text })

const MODELS = '/root/.local/share/llama.cpp/models'
const UNITS = '/root/.config/systemd/user'

/** Answers as llama-server does for the model its unit file names. */
const FAKE_LLAMA = `
const fs = require('fs'), http = require('http')
const [unit, port] = process.argv.slice(2)
const text = fs.readFileSync('${UNITS}/' + unit, 'utf8')
const model = (text.match(/--model\\s+(\\S+)/) || [])[1]
const alias = (text.match(/--alias\\s+(\\S+)/) || [])[1] || model
http.createServer((req, res) => {
  const send = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url === '/health') return send({ status: 'ok' })
  if (req.url === '/v1/models') return send({ data: [{ id: alias }] })
  if (req.url === '/props') return send({ model_path: model, default_generation_settings: { n_ctx: 8192 } })
  if (req.url === '/slots') return send([{ id: 0, is_processing: unit === 'llama-server-qwen3-8b.service' }])
  res.writeHead(404); res.end()
}).listen(Number(port), '127.0.0.1')
`

const FAKE_SYSTEMCTL = `#!/bin/sh
# systemctl --user <verb> [unit] over files in /tmp/units
shift
verb=$1; unit=$2
mkdir -p /tmp/units
port() { sed -n 's/.*--port \\([0-9]*\\).*/\\1/p' ${UNITS}/$unit | head -1; }
stop() { [ -f /tmp/units/$unit ] && kill $(cat /tmp/units/$unit) 2>/dev/null; rm -f /tmp/units/$unit; sleep 0.3; }
start() {
  [ -f /tmp/units/$unit ] && return 0
  nohup node /root/fake-llama.js $unit $(port) >/dev/null 2>&1 &
  echo $! > /tmp/units/$unit
}
case $verb in
  daemon-reload|reset-failed) ;;
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 3; start ;;
  show)
    if [ -f ${UNITS}/$unit ]; then echo LoadState=loaded; else echo LoadState=not-found; fi
    if [ -f /tmp/units/$unit ]; then
      echo ActiveState=active; echo SubState=running; echo MainPID=$(cat /tmp/units/$unit); echo MemoryCurrent=4488163328
    else
      echo ActiveState=inactive; echo SubState=dead; echo MainPID=0; echo 'MemoryCurrent=[not set]'
    fi
    echo MemoryMax=34359738368; echo NRestarts=0; echo FragmentPath=${UNITS}/$unit ;;
esac
`

const unitFile = (file: string, port: number, alias: string) => `[Unit]
Description=fake

[Service]
ExecStart=/root/llama/llama-server \\
    --model ${MODELS}/${file} \\
    --host 127.0.0.1 --port ${port} --alias ${alias} \\
    --ctx-size 8192
`

const entry = (file: string, label: string, ctx: number, gib: number) => ({
  file,
  label,
  arch: 'dense',
  size_gib: gib,
  ctx_default: ctx,
  notes: ''
})

async function seed(): Promise<void> {
  const files: Array<[string, string]> = [
    ['small-3b.gguf', '2G'],
    ['coder-7b.gguf', '5G'],
    ['huge-400b.gguf', '400G'],
    ['voice-8b.gguf', '5G'],
    ['embed.gguf', '270M'],
    ['extra/new-model-4b.gguf', '3G']
  ]
  // Sparse files: they take no room on disk.
  inContainer(
    `mkdir -p ${MODELS}/extra /root/llama && cp /bin/true /root/llama/llama-server && ` +
      files.map(([f, size]) => `truncate -s ${size} ${MODELS}/${f}`).join(' && ')
  )
  writeInContainer(
    '/root/.local/share/llama.cpp/models.json',
    JSON.stringify({
      models_dir: MODELS,
      server_bin: '/root/llama/llama-server',
      common_flags: '--host 127.0.0.1 --port 9090',
      active: 'coder-7b',
      models: {
        'coder-7b': entry('coder-7b.gguf', 'Coder 7B', 8192, 5),
        'small-3b': entry('small-3b.gguf', 'Small 3B', 8192, 2),
        'huge-400b': entry('huge-400b.gguf', 'Huge 400B', 8192, 400),
        'voice-8b': entry('voice-8b.gguf', 'Voice 8B', 8192, 5),
        embed: entry('embed.gguf', 'Embeddings', 2048, 0.27)
      }
    })
  )
  writeInContainer('/root/fake-llama.js', FAKE_LLAMA)
  writeInContainer('/usr/local/bin/systemctl', FAKE_SYSTEMCTL)
  inContainer('chmod +x /usr/local/bin/systemctl')
  writeInContainer(`${UNITS}/llama-server.service`, unitFile('coder-7b.gguf', 9090, 'coder-7b'))
  writeInContainer(`${UNITS}/llama-server-qwen3-8b.service`, unitFile('voice-8b.gguf', 9091, 'voice-8b'))
  writeInContainer(`${UNITS}/llama-embeddings.service`, unitFile('embed.gguf', 9092, 'embed'))
  for (const unit of ['llama-server', 'llama-server-qwen3-8b', 'llama-embeddings'])
    inContainer(`systemctl --user start ${unit}.service`)
  // The container reads the host's memory, which this fake machine knows nothing
  // about: lower the margins so only the 400 GB model is refused. The lane's
  // config file has a `summary` block the schema does not know, and the API then
  // refuses every change.
  inContainer(
    `node -e 'const f="/data/config/config.json",fs=require("fs"),c=JSON.parse(fs.readFileSync(f));delete c.summary;fs.writeFileSync(f,JSON.stringify(c))'`
  )
  await api('PATCH', '/api/config', {
    localModels: { rules: { sizeFactor: 1, keepRamFreeGiB: 0, gttHeadroomGiB: 0, gttReserveGiB: 0 } }
  })
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(500)
  const file = path.join(outDir, `${prefix}-local-models-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

const mainState = async () => (await api('GET', '/api/local-models')).servers.find((s: any) => s.id === 'main')

async function run(page: Page, size: string): Promise<void> {
  await page.goto(`${base}/?view=agent&tab=system`, { waitUntil: 'load' })
  await page.getByRole('button', { name: 'Status', exact: true }).waitFor({ timeout: 20000 })
  if (baseline) return shoot(page, size)

  await page.getByRole('button', { name: 'Local models', exact: true }).click()
  const main = page.getByTestId('model-server-main')
  const voice = page.getByTestId('model-server-voice')
  await main.getByText('Coder 7B').first().waitFor({ timeout: 20000 })
  check((await voice.getByRole('button', { name: 'Stop' }).count()) === 0, `${size}: a protected server has no Stop`)
  check((await voice.getByText('Locked').count()) === 1, `${size}: a protected server shows its lock`)
  check((await voice.getByRole('button', { name: 'Load model' }).count()) === 0, `${size}: nor a model picker`)
  await shoot(page, size)

  await main.getByRole('button', { name: 'Load model' }).click()
  const picker = page.getByRole('dialog')
  await picker.getByText('Huge 400B').waitFor()
  check(
    await picker.getByRole('button', { name: 'Load Huge 400B' }).isDisabled(),
    `${size}: a model that does not fit cannot be picked`
  )
  await shoot(page, `${size}-picker`)

  await picker.getByRole('button', { name: 'Load Small 3B' }).click()
  await main.getByText('Loading').first().waitFor({ timeout: 10000 })
  await shoot(page, `${size}-loading`)
  check(
    await until(async () => (await mainState()).modelKey === 'small-3b', 30000),
    `${size}: the chosen model is loaded`
  )
  await main.getByText('Small 3B').first().waitFor({ timeout: 15000 })

  await main.getByRole('button', { name: 'Stop' }).click()
  check(await until(async () => !(await mainState()).active, 15000), `${size}: Stop stops the server`)
  await main.getByRole('button', { name: 'Start' }).waitFor({ timeout: 15000 })
  await shoot(page, `${size}-stopped`)
  await main.getByRole('button', { name: 'Start' }).click()
  check(await until(async () => (await mainState()).healthy, 20000), `${size}: Start starts it again`)

  const refused = await fetch(`${base}/api/local-models/servers/voice/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ force: true })
  })
  check(refused.status === 403, `${size}: the API refuses to stop a protected server, also with force`)

  // Back to the first model for the next screen size. A server can answer a
  // moment before its start is done, so wait for that first.
  const startDone = async () => (await api('GET', '/api/local-models')).operation?.phase === 'done'
  check(await until(startDone, 15000), `${size}: the start is reported done`)
  await api('POST', '/api/local-models/servers/main/load', { model: 'coder-7b' })
  // The unit names the model before it has loaded: wait for the load to end.
  check(await until(startDone, 30000), `${size}: swapped back`)
  check((await mainState()).modelKey === 'coder-7b', `${size}: on the first model again`)
}

finish(async () => {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  await seed()
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    for (const [width, height, size] of [
      [1440, 900, 'desktop'],
      [390, 844, 'mobile']
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: 'light' })
      await context.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
      await run(await context.newPage(), size)
      await context.close()
    }
  } finally {
    await browser.close()
  }
})
