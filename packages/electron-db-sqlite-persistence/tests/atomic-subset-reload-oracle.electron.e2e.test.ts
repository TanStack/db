/**
 * This oracle owns, on two Electron renderer IPC adapters, the promise that
 * every full reload publishes collection metadata and both active demands from
 * one durable revision, checked on the public rows, both demands' results and
 * collection metadata after each reload. It owns
 * `src/renderer.ts#createResolvedRendererAdapter`,
 * `src/main.ts#executeRequestAgainstAdapter` and
 * `../db-sqlite-persistence-core/src/persisted.ts`. The law, its authority and
 * its limits are in `atomic-subset-reload-campaign-oracle.ts`.
 *
 * ```ts
 * a notice, gap or reset reloads two active demands // → both demands and collection metadata come from one durable revision, never a mix of peer commits
 * collection.cleanup() during a reload              // → admits no further read of the ended sync run
 * ```
 *
 * Atomic active-subset reload over real Electron renderer/main IPC. Every
 * generated history uses the shared independent model and comparison. The
 * renderer sends reader and peer work to two real SQLite connections. This
 * supplies the host boundary for R5-007 and covers one app lifetime per
 * history, including filtered and paginated active demand.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll } from 'vitest'
import {
  atomicSubsetReloadOptions,
  atomicSubsetReloadRetirementOptions,
} from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-campaign-oracle'
import { oracleProperty } from '../../db/tests/oracle-property'
import { realHostBudget, withRealHost } from '../../db/tests/real-host-budget'
import { receiveAtomicSubsetReloadElectron } from './atomic-subset-reload-electron-driver'
import type { AtomicReloadHistory } from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

const fixture = resolve(import.meta.dirname, `e2e/atomic-subset-reload`)
const existingFixture = resolve(import.meta.dirname, `e2e/reload-class`)
const packages = resolve(import.meta.dirname, `../..`)
let output: string

beforeAll(async () => {
  output = mkdtempSync(join(tmpdir(), `atomic-subset-electron-app-`))
  const alias = {
    '@tanstack/db': join(packages, `db/src`),
    '@tanstack/db-ivm': join(packages, `db-ivm/src`),
    '@tanstack/db-sqlite-persistence-core': join(
      packages,
      `db-sqlite-persistence-core/src`,
    ),
  }
  await build({
    entryPoints: [join(fixture, `main.ts`)],
    outfile: join(output, `main.mjs`),
    bundle: true,
    platform: `node`,
    format: `esm`,
    external: [`electron`],
    alias,
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  })
  await build({
    entryPoints: [join(fixture, `renderer.ts`)],
    outfile: join(output, `renderer.js`),
    bundle: true,
    platform: `browser`,
    format: `iife`,
    alias,
  })
  copyFileSync(
    join(existingFixture, `preload.cjs`),
    join(output, `preload.cjs`),
  )
  copyFileSync(join(existingFixture, `page.html`), join(output, `page.html`))
}, 120_000)
afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

const receive = (history: AtomicReloadHistory) =>
  receiveAtomicSubsetReloadElectron(history, output)

// The renderer bridge currently supplies the legacy scoped adapter. It has
// no atomic multi-subset capability and receives only its actual two seams.
const options = atomicSubsetReloadOptions(receive, [`legacy`])
const retirementOptions = atomicSubsetReloadRetirementOptions(receive)

withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...options,
  check: options.check,
  id: `persistence.atomic-subset-reload-electron`,
  owns: [
    `src/renderer.ts#createResolvedRendererAdapter`,
    `src/main.ts#executeRequestAgainstAdapter`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  timeout: 600_000,
})

withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...retirementOptions,
  check: retirementOptions.check,
  id: `persistence.atomic-subset-reload-retirement-electron`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  timeout: 120_000,
})
