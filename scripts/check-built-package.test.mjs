import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

test('every public package has a build check', () => {
  const packages = new URL('../packages/', import.meta.url)
  const missing = []
  for (const directory of readdirSync(packages, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue
    const manifest = new URL(`${directory.name}/package.json`, packages)
    if (!existsSync(manifest)) continue
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (pkg.private !== true && !pkg.scripts?.['test:build']?.trim()) {
      missing.push(pkg.name)
    }
  }
  assert.deepEqual(missing, [])
})

test('preserves an existing tarball and rejects broken declaration imports', (t) => {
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

  writeFileSync(
    join(cwd, 'dist/DbProvider.svelte.d.ts'),
    "declare const provider: import('svelte').Component\nexport default provider\n",
  )

  const declarations = join(cwd, 'dist/index.d.ts')
  const provider =
    "export declare const DbProvider: import('svelte').Component\n"
  const existingTarball = join(cwd, 'tanstack-svelte-db-0.0.0.tgz')
  writeFileSync(existingTarball, 'previous package')

  const runCheck = () =>
    spawnSync(process.execPath, [check, '--profile', 'esm-only'], {
      cwd,
      encoding: 'utf8',
    })

  writeFileSync(declarations, provider)
  const accepted = runCheck()
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout)
  assert.equal(readFileSync(existingTarball, 'utf8'), 'previous package')

  for (const broken of [
    "export { default as DbProvider } from './DbProvider.svelte'\n",
    provider + "export * from './missing.js'\n",
  ]) {
    writeFileSync(declarations, broken)
    const rejected = runCheck()
    assert.equal(rejected.status, 1, rejected.stderr + rejected.stdout)
    assert.match(rejected.stdout, /internal resolution error/i)
    assert.doesNotMatch(rejected.stderr, /Error: Command failed/)
    assert.equal(readFileSync(existingTarball, 'utf8'), 'previous package')
  }
})
