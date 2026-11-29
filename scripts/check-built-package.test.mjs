import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const check = fileURLToPath(
  new URL('./check-built-package.mjs', import.meta.url),
)

test('preserves an existing tarball and rejects unexpected Svelte declaration errors', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'tanstack-db-pack-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'dist'))
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: '@tanstack/svelte-db',
      version: '0.0.0',
      type: 'module',
      svelte: './dist/index.js',
      types: './dist/index.d.ts',
      exports: {
        '.': { types: './dist/index.d.ts', svelte: './dist/index.js' },
      },
      files: ['dist'],
    }),
  )
  writeFileSync(join(cwd, 'dist/DbProvider.svelte'), '<slot />')
  writeFileSync(
    join(cwd, 'dist/index.js'),
    "export { default as DbProvider } from './DbProvider.svelte'\n",
  )

  const declarations = join(cwd, 'dist/index.d.ts')
  const provider =
    "export { default as DbProvider } from './DbProvider.svelte'\n"
  const existingTarball = join(cwd, 'tanstack-svelte-db-0.0.0.tgz')
  writeFileSync(existingTarball, 'previous package')

  const runCheck = () =>
    spawnSync(process.execPath, [check, '--allow-svelte-provider'], {
      cwd,
      encoding: 'utf8',
    })

  writeFileSync(declarations, provider)
  const accepted = runCheck()
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout)
  assert.equal(readFileSync(existingTarball, 'utf8'), 'previous package')

  writeFileSync(declarations, provider + "export * from './missing.js'\n")
  const rejected = runCheck()
  assert.equal(rejected.status, 1, rejected.stderr + rejected.stdout)
  assert.match(rejected.stderr, /Cannot resolve '\.\/missing\.js'/)
  assert.equal(readFileSync(existingTarball, 'utf8'), 'previous package')
})
