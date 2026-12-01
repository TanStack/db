// @vitest-environment node
/** Same peer history grammar, primary model and comparison as the Node host. */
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
