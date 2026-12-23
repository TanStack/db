// @vitest-environment node
/**
 * This oracle owns, in Chromium over real worker/OPFS SQLite, the promise
 * that a persisted Collection applies source sync transactions in commit
 * order, under current authority, without losing a partial update's
 * baseline. It owns the core `persisted.ts` and `sqlite-core-adapter.ts`.
 *
 * ```ts
 * begin(); write(change); const receipt = commit(signal)
 *   // → committed source transactions apply in commit order, across persistence reads
 *   // → a partial update keeps the durable baseline's other fields, also after a failed request-local read
 *   // → when signal aborts before acceptance, receipt rejects and the Collection stays usable
 *   // → receipt rejects as an abort when the sync run or its cache claim is no longer current at application
 *   // → from an idle source without a cache claim, accepted at once and durable despite a later abort; an ordinary write waits behind optimistic work, a truncate applies beneath it
 * ```
 *
 * Real worker/OPFS receives the primary FIFO grammar and comparison.
 * `db-sqlite-persistence-core/tests/persisted-source-fifo-oracle.ts` states
 * the three laws and their limits. This receiver adds the actual Chromium
 * worker/OPFS path with the real SQLite adapter.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  registerSourceClaimBoundaryOracle,
  registerSourceFifoOrderingOracle,
  registerSourcePublicationOracle,
} from '../../db-sqlite-persistence-core/tests/persisted-source-fifo-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type { SourcePublicationObservation } from '../../db-sqlite-persistence-core/tests/persisted-source-publication-driver'
import type {
  SourceClaimHistory,
  SourceClaimObservation,
} from '../../db-sqlite-persistence-core/tests/persisted-source-claim-driver'
import type { SourceFifoOrderingHistory } from '../../db-sqlite-persistence-core/tests/persisted-durability-model-oracle'
import type { SourceFifoRunResult } from '../../db-sqlite-persistence-core/tests/persisted-source-fifo-driver'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/persisted-source-fifo.opfs.html`,
    ready: `runPersistedSourceFifo`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerSourceFifoOrderingOracle({
  property: `sqlite-persistence.source-fifo-order.chromium-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  receivingPath: `Actual Chromium worker/OPFS with the real SQLite adapter and scoped scheduler loans.`,
  constructTogether: true,
  run: async (history) => {
    const host = browser
    if (!host) throw new Error(`Chromium FIFO receiving host did not start`)
    const observed = await host.captureFreshHistory((page) =>
      page.evaluate(
        async (input) => ({
          cleanupErrors: [],
          results: await (
            window as unknown as {
              runPersistedSourceFifo: (
                history: SourceFifoOrderingHistory,
              ) => Promise<Array<SourceFifoRunResult>>
            }
          ).runPersistedSourceFifo(input),
        }),
        history,
      ),
    )
    return observed.results.map((result) => ({
      ...result,
      browserErrors: observed.browserErrors,
      cleanupErrors: [...result.cleanupErrors, ...observed.cleanupErrors],
    }))
  },
})

registerSourceClaimBoundaryOracle({
  property: `sqlite-persistence.source-claim-boundary.chromium-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  run: async (history) => {
    const host = browser
    if (!host) throw new Error(`Chromium claim receiving host did not start`)
    return host.captureFreshHistory((page) =>
      page.evaluate(
        (input) =>
          (
            window as unknown as {
              runPersistedSourceClaim: (
                history: SourceClaimHistory,
              ) => Promise<SourceClaimObservation>
            }
          ).runPersistedSourceClaim(input),
        history,
      ),
    )
  },
})

registerSourcePublicationOracle({
  property: `sqlite-persistence.source-publication.chromium-opfs`,
  owns: [`../db-sqlite-persistence-core/src/persisted.ts`],
  run: async (history, fault) => {
    const host = browser
    if (!host) throw new Error(`Chromium publication host did not start`)
    return host.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, fault: selected }) =>
          (
            window as unknown as {
              runPersistedSourcePublication: (
                h: typeof input,
                fault?: typeof selected,
              ) => Promise<SourcePublicationObservation>
            }
          ).runPersistedSourcePublication(input, selected),
        { history, fault },
      ),
    )
  },
})
