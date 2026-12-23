// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter in Chromium, the promise
 * that an eager reload replaces the retained rows with the complete new
 * result, and that a terminal initial-gate failure rejects the load it ends.
 * It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * await collection.reload()
 *   // → the previous rows stay public until the new sync run delivers a complete result
 *   // → then the rows equal that result, and keys it omits are gone
 *   // → rejects on a terminal initial-gate failure, keeping the previous rows and status 'ready'
 * await collection.preload()
 *   // → rejects with status 'error' on a terminal initial-gate failure, also for a fresh Collection that shares the failed provider
 *   // → a new sync run afterwards can still succeed
 * ```
 *
 * `db-adapter-conformance/tests/eager-reload-oracle.ts` states the law, and
 * `eager-reload-oracle-suite.ts` registers both properties for every host.
 *
 * Real Chromium receives the same eager reload and terminal-gate grammars,
 * models, comparisons and calibrations as Node. The page supplies only the
 * receiving production path. No SQLite wrapper runs in these eager histories.
 * Browser errors remain raw observations checked alongside the product result.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  registerEagerGateFailureConformance,
  registerEagerReloadConformance,
} from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import {
  directEagerGateAdapter,
  directEagerReloadAdapter,
} from '../../powersync-direct-db-collection/tests/eager-reload-driver'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  EagerGateHistory,
  EagerGateObservation,
  EagerReloadHistory,
  EagerReloadObservation,
} from '../../db-adapter-conformance/tests/eager-reload-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectEagerReload`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerEagerReloadConformance(
  `adapter.powersync-direct.eager-reload.chromium`,
  directEagerReloadAdapter,
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
    replacement: `truncate`,
    receive: async (history, id, omitTruncate) => {
      const active = browser
      if (!active) throw new Error(`Chromium receiving host did not start`)
      const result = await captureBrowserHistory(active, () =>
        active.page.evaluate(
          ({ history: input, id: collectionId, omitTruncate: mutant }) =>
            (
              window as unknown as {
                runDirectEagerReload: (
                  history: EagerReloadHistory,
                  id: string,
                  omitTruncate: boolean,
                ) => Promise<EagerReloadObservation>
              }
            ).runDirectEagerReload(input, collectionId, mutant),
          { history, id, omitTruncate },
        ),
      )
      return { ...result, receivingErrors: result.browserErrors }
    },
  },
)
registerEagerGateFailureConformance(
  `adapter.powersync-direct.eager-gate-failure.chromium`,
  directEagerGateAdapter,
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
    receive: async (history, id) => {
      const active = browser
      if (!active) throw new Error(`Chromium receiving host did not start`)
      const result = await captureBrowserHistory(active, () =>
        active.page.evaluate(
          ({ history: input, id: collectionId }) =>
            (
              window as unknown as {
                runDirectEagerGateFailure: (
                  history: EagerGateHistory,
                  id: string,
                ) => Promise<EagerGateObservation>
              }
            ).runDirectEagerGateFailure(input, collectionId),
          { history, id },
        ),
      )
      return { ...result, receivingErrors: result.browserErrors }
    },
  },
)
