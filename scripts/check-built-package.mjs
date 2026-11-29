import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import spawn from 'cross-spawn'

const bins = fileURLToPath(new URL('../node_modules/.bin/', import.meta.url))

function run(command, args, captureOutput = false) {
  const { error, signal, status, stdout } = spawn.sync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', captureOutput ? 'pipe' : 'inherit', 'inherit'],
  })
  if (error) console.error(error.message)
  if (signal) console.error(`${command} was terminated by ${signal}`)
  if (status !== 0 && stdout) process.stderr.write(stdout)
  return status ?? 1
}

const directory = mkdtempSync(join(tmpdir(), 'tanstack-db-pack-'))
const tarball = join(directory, 'package.tgz')
try {
  process.exitCode =
    run('pnpm', ['pack', '--out', tarball], true) ||
    run(join(bins, 'publint'), [tarball, '--strict']) ||
    run(join(bins, 'attw'), [tarball, ...process.argv.slice(2)])
} finally {
  rmSync(directory, { recursive: true, force: true })
}
