import { runBackupCommand, runVerify } from './backup.ts'
import { runExport, runImport } from './transfer.ts'
import { runResetLink } from './reset-link.ts'
import { runResetTwoStep } from './second-factor.ts'

export interface CliIo {
  out: (line: string) => void
  err: (line: string) => void
}

const USAGE = [
  'usage: philo reset-link <email>',
  '       philo reset-two-step <email>',
  '       philo export <file>',
  '       philo import <file>',
  '       philo backup',
  '       philo verify <file>',
].join('\n')

/** The server's command. Returns the exit code. */
export async function runCli(args: readonly string[], env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const [command, argument, ...rest] = args
  if (command === 'backup' && argument === undefined) return runBackupCommand(env, io)
  if (argument === undefined || rest.length > 0) {
    io.err(USAGE)
    return 2
  }
  switch (command) {
    case 'reset-link':
      return runResetLink(argument, env, io)
    case 'reset-two-step':
      return runResetTwoStep(argument, env, io)
    case 'export':
      return runExport(argument, env, io)
    case 'import':
      return runImport(argument, env, io)
    case 'verify':
      return runVerify(argument, io)
    default:
      io.err(USAGE)
      return 2
  }
}
