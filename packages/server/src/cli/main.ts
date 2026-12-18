import { runExport, runImport } from './transfer.ts'
import { runResetLink } from './reset-link.ts'

export interface CliIo {
  out: (line: string) => void
  err: (line: string) => void
}

const USAGE = ['usage: philo reset-link <email>', '       philo export <file>', '       philo import <file>'].join('\n')

/** The server's command. Returns the exit code. */
export async function runCli(args: readonly string[], env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const [command, argument, ...rest] = args
  if (argument === undefined || rest.length > 0) {
    io.err(USAGE)
    return 2
  }
  switch (command) {
    case 'reset-link':
      return runResetLink(argument, env, io)
    case 'export':
      return runExport(argument, env, io)
    case 'import':
      return runImport(argument, env, io)
    default:
      io.err(USAGE)
      return 2
  }
}
