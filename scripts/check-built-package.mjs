import { mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import spawn from 'cross-spawn'

const bins = fileURLToPath(new URL('../node_modules/.bin/', import.meta.url))
const utf8 = new TextDecoder()

// Check the tarball, not the working directory: stale or accidentally packed
// legacy outputs are distribution defects even when every ESM import succeeds.
/** @param {string} tarball */
function checkEsmTarball(tarball) {
  const files = execFileSync('tar', ['-tzf', tarball], {
    encoding: 'utf8',
  }).split('\n')
  const manifest = JSON.parse(
    utf8.decode(execFileSync('tar', ['-xOf', tarball, 'package/package.json'])),
  )
  if (
    files.some((file) => /(?:^|\/)cjs\/|\.(?:cjs|cts)$/.test(file)) ||
    hasRuntimeRequire(manifest.exports)
  ) {
    throw new Error(
      'ESM-only package contains CommonJS output or a JavaScript require export',
    )
  }
}

/** @param {unknown} target @returns {boolean} */
function hasRuntimeRequire(target, requiring = false) {
  if (typeof target === 'string') return requiring && /\.[cm]?js$/.test(target)
  // JSON objects and arrays both expose their child targets through entries.
  return (
    target !== null &&
    typeof target === 'object' &&
    Object.entries(target).some(([condition, entry]) =>
      hasRuntimeRequire(entry, requiring || condition === 'require'),
    )
  )
}

/** @param {string} command @param {string[]} args */
function run(command, args) {
  const { error, signal, status } = spawn.sync(command, args, {
    stdio: 'inherit',
  })
  if (error) console.error(error.message)
  if (signal) console.error(`${command} was terminated by ${signal}`)
  return status ?? 1
}

const directory = mkdtempSync(join(tmpdir(), 'tanstack-db-pack-'))
const tarball = join(directory, 'package.tgz')
try {
  const packed = run('pnpm', ['pack', '--out', tarball])
  if (packed !== 0) process.exitCode = packed
  else {
    checkEsmTarball(tarball)
    process.exitCode =
      run(join(bins, 'publint'), [tarball, '--strict']) ||
      run(join(bins, 'attw'), [tarball, ...process.argv.slice(2)])
  }
} finally {
  rmSync(directory, { recursive: true })
}
