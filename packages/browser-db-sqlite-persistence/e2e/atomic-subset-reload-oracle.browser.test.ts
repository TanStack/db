// @vitest-environment node
/**
 * This oracle owns, on two real Chromium OPFS connections, the promise that
 * every full reload publishes collection metadata and both active demands from
 * one durable revision, checked on the public rows, both demands' results and
 * collection metadata after each reload. It owns
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`. The law, its
 * authority and its limits are in `atomic-subset-reload-campaign-oracle.ts`.
 *
 * ```ts
 * a notice, gap or reset reloads two active demands // → both demands and collection metadata come from one durable revision, never a mix of peer commits
 * collection.cleanup() during a reload              // → admits no further read of the ended sync run
 * ```
 *
 * An active-subset reload publishes one durable snapshot of both demanded
 * rows and source-facing metadata. R5-007 and the shared SQLite oracle state
 * the law and model. This receiver runs the same histories over two real
 * Chromium OPFS connections. It controls notice delivery and makes no native
 * coordinator, browser-matrix, or unrelated demand claim.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  atomicSubsetReloadOptions,
  atomicSubsetReloadRetirementOptions,
} from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-campaign-oracle'
import { oracleProperty } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './atomic-subset-reload.opfs'
import { realHostBudget, withRealHost } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/atomic-subset-reload.opfs.html`,
    ready: `runAtomicSubsetReloadOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)

const receive: Parameters<typeof atomicSubsetReloadOptions>[0] = async (
  history,
) => {
  const activeHost = host
  if (!activeHost) throw new Error(`The Chromium receiving host did not start`)
  const { browserErrors, ...result } = await activeHost.captureFreshHistory(
    (page) =>
      page.evaluate(
        (input) => window.runAtomicSubsetReloadOPFS(input),
        history,
      ),
  )
  // The shared comparison judges the public observations before reporting
  // browser or database cleanup diagnostics.
  return {
    ...result,
    cleanupErrors: [...(result.cleanupErrors ?? []), ...browserErrors],
  }
}

const options = atomicSubsetReloadOptions(receive)
const retirementOptions = atomicSubsetReloadRetirementOptions(receive)

withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...options,
  check: options.check,
  id: `persistence.atomic-subset-reload-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  timeout: 120_000,
})

withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...retirementOptions,
  check: retirementOptions.check,
  id: `persistence.atomic-subset-reload-retirement-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  timeout: 120_000,
})
