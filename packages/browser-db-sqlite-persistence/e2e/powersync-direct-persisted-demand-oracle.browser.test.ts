// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter in Chromium over
 * worker/OPFS storage, the promise that only an exact on-demand load that
 * applied and saved its rows can become ready on them after SQLite close and
 * reopen. It owns `powerSyncCollectionOptions`, `createSubsetHandlers` and
 * the core `persisted.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).where(({ row }) => eq(row.group, 'a'))).preload()
 *   // → after reopen, ready on the saved rows when its own wait passes or its upstream fails, if this exact load reached applied settlement and saved its rows
 *   // → gets no such coverage from rows of an incomplete, failed, overlapping or never-loaded demand
 *   // → a source delete, or a replaced row of a limited window, ends that coverage
 *   // → coverage ends when the first successful nonempty stream load replaces the saved cache; a fresh SDK's empty listener, a failed load or an empty subscription mapper cannot replace it
 * ```
 *
 * OPFS receives the primary demand-coverage judgment through real Direct SDK
 * loads. `powersync-direct-db-collection/tests/persisted-demand-oracle-suite.ts`
 * states the law and its limits. This receiver adds the installed SDK in
 * Chromium over controlled HTTP with the public `persistedCollectionOptions`
 * and closed and reopened worker/OPFS storage.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerDirectPersistedDemand } from '../../powersync-direct-db-collection/tests/persisted-demand-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-persisted-demand.opfs.html`,
    ready: `runDirectPersistedDemand`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerDirectPersistedDemand(
  `adapter.powersync-direct.persisted-demand.chromium-opfs`,
  async (history, id) => {
    const host = browser
    if (!host) throw new Error(`Direct demand OPFS host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ input, collectionId }) =>
          window.runDirectPersistedDemand(input, collectionId),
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
    receivingPath: `Real installed SDK in actual Chromium over controlled HTTP with public persistedCollectionOptions and closed/reopened real worker/OPFS storage.`,
  },
)
