// @vitest-environment node
/**
 * This oracle owns, for six sync adapters in Chromium over worker/OPFS
 * storage, the promise that an exact ordered demand which settled online with
 * durable rows can settle from those rows after storage close and reopen, and
 * that no other demand earns that coverage. It owns the options factory of
 * the Query, Electric, PowerSync, TrailBase, Convex and Supabase adapters and
 * the core `persisted.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.rank).limit(2)).preload()
 *   // → after reopen, fulfills from the saved rows when its own wait passes or its upstream fails, if that exact demand settled online with durable rows
 *   // → gets no such coverage from an overlapping, unfinished, failed or never-requested earlier demand
 *   // → a source change applies to the restored rows and to SQLite
 *   // → after a value update the window stays covered; after a change in window membership it is not covered on the next restore, until it settles online again
 * ```
 *
 * The Node suite and Chromium share one grammar, model and comparison.
 * `db-adapter-conformance/tests/persisted-demand-receiving-oracle-suite.ts`
 * states the law and its limits, and the primary persisted demand coverage
 * model owns the expected readiness and rows. This receiver adds each actual
 * adapter SDK in Chromium over controlled provider input and closed and
 * reopened worker/OPFS storage.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerPersistedDemandReceiving } from '../../db-adapter-conformance/tests/persisted-demand-receiving-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type { Page } from '@playwright/test'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/adapter-persisted-demand.opfs.html`,
    ready: `runAdapterPersistedDemand`,
  })
}, 120000)
afterAll(async () => {
  await browser?.close()
}, 120000)
const profiles = {
  'adapter.supabase.persisted-demand.chromium-opfs': `supabase`,
  'adapter.query.persisted-demand.chromium-opfs': `query`,
  'adapter.electric.persisted-demand.chromium-opfs': `electric`,
  'adapter.powersync.persisted-demand.chromium-opfs': `powersync`,
  'adapter.trailbase.persisted-demand.chromium-opfs': `trailbase`,
  'adapter.convex.persisted-demand.chromium-opfs': `convex`,
} as const
for (const [property, name] of Object.entries(profiles)) {
  registerPersistedDemandReceiving(
    property,
    async (history, id) => {
      const active = browser
      if (!active) throw new Error(`Receiving browser did not start`)
      const record = (page: Page) =>
        page.evaluate(
          ({ name: adapter, history: input, id: collectionId }) =>
            window.runAdapterPersistedDemand(adapter, input, collectionId),
          { name, history, id },
        )
      return name === `powersync`
        ? active.captureFreshHistory(record)
        : captureBrowserHistory(active, () => record(active.page))
    },
    {
      owns: [
        `../query-db-collection/src/query.ts#queryCollectionOptions`,
        `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
        `../powersync-db-collection/src/powersync.ts#powerSyncCollectionOptions`,
        `../trailbase-db-collection/src/trailbase.ts#trailBaseCollectionOptions`,
        `../convex-db-collection/src/options.ts#createConvexOptions`,
        `../supabase-db-collection/src/db.ts#supabaseCollectionOptions`,
        `../db-sqlite-persistence-core/src/persisted.ts`,
      ],
      path: `Actual ${name} SDK in Chromium over controlled provider input and closed/reopened worker/OPFS`,
      realtime: name === `supabase`,
    },
  )
}
