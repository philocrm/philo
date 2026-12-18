#!/usr/bin/env node
import { runCli } from './cli/main.ts'

process.exitCode = await runCli(process.argv.slice(2), process.env, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
