// @vitest-environment node
/**
 * This oracle owns, for the Convex and Supabase adapters in Chromium over
 * worker/OPFS storage, the promise that a limited provider reply proves only
 * its own prefix: it erases neither saved rows outside that prefix nor the
 * exact larger demand's offline coverage. It owns `createConvexOptions`,
 * `supabaseCollectionOptions` and the core `persisted.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.rank).limit(2)).preload()
 *   // → saved rows outside its prefix stay in the Collection and in SQLite, also a saved row tied with the prefix's last rank
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.rank).limit(5)).preload()
 *   // → after reopen, still settles offline from its saved rows, also when its restore was accepted but not applied as the prefix arrived
 * ```
 *
 * Same peer history grammar, primary model and comparison as the Node host.
 * `db-adapter-conformance/tests/persisted-demand-peer-oracle-suite.ts` states
 * the law and its limits. This receiver adds the actual adapter SDK in
 * Chromium over controlled provider delivery and closed and reopened
 * worker/OPFS storage.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerPersistedDemandPeer } from '../../db-adapter-conformance/tests/persisted-demand-peer-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/adapter-persisted-demand-peer.opfs.html`,
    ready: `runAdapterPersistedDemandPeer`,
  })
}, 120000)
afterAll(async () => {
  await browser?.close()
}, 120000)
const sources = {
  'adapter.convex.persisted-demand-peer.chromium-opfs': `convex`,
  'adapter.supabase.persisted-demand-peer.chromium-opfs': `supabase`,
} as const
for (const [property, source] of Object.entries(sources))
  registerPersistedDemandPeer(
    property,
    async (history, id) => {
      const active = browser
      if (!active) throw new Error(`Peer browser did not start`)
      return captureBrowserHistory(active, () =>
        active.page.evaluate(
          ({ name, input, collectionId }) =>
            window.runAdapterPersistedDemandPeer(name, input, collectionId),
          { name: source, input: history, collectionId: id },
        ),
      )
    },
    {
      owns: [
        `../convex-db-collection/src/options.ts#createConvexOptions`,
        `../supabase-db-collection/src/db.ts#supabaseCollectionOptions`,
        `../db-sqlite-persistence-core/src/persisted.ts`,
      ],
      path: `Actual adapter SDK in Chromium over controlled provider delivery and closed/reopened worker/OPFS`,
    },
  )
