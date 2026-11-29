import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function checkSvelteTypes(tarball) {
  // The CLI can ignore a whole rule. Its JSON still includes those diagnostics.
  const output = execFileSync(
    'attw',
    [
      tarball,
      '--profile',
      'esm-only',
      '--format',
      'json',
      '--ignore-rules',
      'internal-resolution-error',
    ],
    { encoding: 'utf8' },
  )
  const { analysis } = JSON.parse(output)
  const unexpected = analysis.problems
    .filter((problem) => problem.kind === 'InternalResolutionError')
    .filter(
      ({ fileName, moduleSpecifier }) =>
        fileName !== '/node_modules/@tanstack/svelte-db/dist/index.d.ts' ||
        moduleSpecifier !== './DbProvider.svelte',
    )
  if (unexpected.length > 0) {
    const details = unexpected.map(
      ({ fileName, moduleSpecifier, resolutionOption }) =>
        `Cannot resolve '${moduleSpecifier}' from ${fileName} (${resolutionOption})`,
    )
    throw new Error(details.join('\n'))
  }
  console.log(`ATTW passed for ${analysis.packageName}`)
}

const args = process.argv.slice(2)
const directory = mkdtempSync(join(tmpdir(), 'tanstack-db-pack-'))
const tarball = join(directory, 'package.tgz')
try {
  execFileSync('pnpm', ['pack', '--out', tarball])
  execFileSync('publint', [tarball, '--strict'], { stdio: 'inherit' })
  if (args[0] === '--allow-svelte-provider') {
    checkSvelteTypes(tarball)
  } else {
    execFileSync('attw', [tarball, ...args], { stdio: 'inherit' })
  }
} finally {
  rmSync(directory, { recursive: true, force: true })
}
