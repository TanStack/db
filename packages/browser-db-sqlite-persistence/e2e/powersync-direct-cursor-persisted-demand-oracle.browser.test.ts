// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter in Chromium over
 * worker/OPFS storage, the promise that only an exact cursor demand that
 * applied and was durably saved can settle offline after reopen. It owns
 * `powerSyncCollectionOptions`, `createSubsetHandlers` and the core
 * `persisted.ts`.
 *
 * ```ts
 * subscription.requestLimitedSnapshot({ orderBy, limit: 2, minValues })
 *   // → after storage reopen, settles offline when this exact cursor demand applied and was durably saved
 *   // → with a changed cursor, gets no coverage from those rows, even when they match
 *   // → after a first confirmed source checkpoint replaced the cache, follows its failed upstream
 *   // → a fresh SDK's initial empty listener does not replace the cache
 * ```
 *
 * Actual Chromium receives the same model, cursor grammar and comparison.
 * `powersync-direct-db-collection/tests/cursor-persisted-demand-oracle-suite.ts`
 * states the law and its limits. This receiver adds the installed SDK in
 * Chromium over controlled HTTP with closed and reopened worker/OPFS storage.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerCursorPersistedDemand } from '../../powersync-direct-db-collection/tests/cursor-persisted-demand-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-cursor-persisted-demand.opfs.html`,
    ready: `runDirectCursorDemand`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerCursorPersistedDemand(
  `adapter.powersync-direct.persisted-cursor.chromium-opfs`,
  async (history, id) => {
    const host = browser
    if (!host) throw new Error(`Direct cursor OPFS host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ input, collectionId }) =>
          window.runDirectCursorDemand(input, collectionId),
        { input: history, collectionId: id },
      ),
    )
  },
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
      `../powersync-direct-db-collection/src/subsets.ts#createSubsetHandlers`,
      `../db-sqlite-persistence-core/src/persisted.ts`,
    ],
    receivingPath: `Installed SDK in actual Chromium over controlled HTTP with closed/reopened real worker/OPFS storage.`,
  },
)
