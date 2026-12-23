// @vitest-environment node
/**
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
import { realHostBases } from '../../db/tests/real-host-budget'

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

oracleProperty({
  ...options,
  histories: { ...options.histories, bases: realHostBases() },
  check: options.check,
  id: `persistence.atomic-subset-reload-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  timeout: 120_000,
})

oracleProperty({
  ...retirementOptions,
  histories: { ...retirementOptions.histories, bases: realHostBases() },
  check: retirementOptions.check,
  id: `persistence.atomic-subset-reload-retirement-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  timeout: 120_000,
})
