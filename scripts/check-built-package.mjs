import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const directory = mkdtempSync(join(tmpdir(), 'tanstack-db-pack-'))
const tarball = join(directory, 'package.tgz')
try {
  execFileSync('pnpm', ['pack', '--out', tarball])
  execFileSync('publint', [tarball, '--strict'], { stdio: 'inherit' })
  execFileSync('attw', [tarball, ...args], { stdio: 'inherit' })
} finally {
  rmSync(directory, { recursive: true, force: true })
}
