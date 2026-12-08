#!/usr/bin/env node
import { text } from 'node:stream/consumers'
import { runCli } from './cli.js'

process.exitCode = await runCli(process.argv.slice(2), {
  out: (t) => process.stdout.write(t + '\n'),
  err: (t) => process.stderr.write(t + '\n'),
  cwd: process.cwd(),
  stdin: () => text(process.stdin)
})
