/**
 * This oracle owns Query Collection's synchronous eager materialization in
 * real Chromium, checked on the Collection's rows and status when
 * `createCollection` returns. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * createCollection(queryCollectionOptions({ initialData, startSync: true })) // → its rows and status 'ready', when createCollection returns
 *                                                                           // → the exact-key cached rows instead, when the QueryClient already holds that key
 *                                                                           // → starts no request, when the Query is fresh and disabled
 * ```
 *
 * Real Chromium receives the same synchronous eager materialization judgment.
 * The shared module `immediate-eager-materialization-oracle.ts` states the
 * full law, its model and its check; this receiver adds the Chromium host,
 * which runs the Query path in the OPFS page and returns its trace.
 */
import { afterAll, beforeAll } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../../browser-db-sqlite-persistence/tests/adapter-chromium-host'
import { deliverQueryHistory } from '../../browser-db-sqlite-persistence/e2e/query-ownership-browser-support'
import { immediateEagerMaterializationOptions } from './immediate-eager-materialization-oracle'
import type { QueryReceivingResult } from '../../browser-db-sqlite-persistence/e2e/query-ownership-browser-support'
import type { ImmediateMaterializationHistory } from './immediate-eager-materialization-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry:
      '/packages/browser-db-sqlite-persistence/e2e/query-ownership.opfs.html',
    ready: 'runQueryImmediateEagerMaterialization',
  })
}, 120000)
afterAll(async () => {
  await browser?.close()
}, 120000)
const options = immediateEagerMaterializationOptions(async (h, id, observe) => {
  const activeBrowser = browser
  if (!activeBrowser) throw new Error('Chromium receiver not initialized')
  const result = await captureBrowserHistory(activeBrowser, () =>
    activeBrowser.page.evaluate(
      async ({ history, collectionId }) =>
        (
          window as unknown as {
            runQueryImmediateEagerMaterialization: (
              history: ImmediateMaterializationHistory,
              id: string,
            ) => Promise<QueryReceivingResult>
          }
        ).runQueryImmediateEagerMaterialization(history, collectionId),
      { history: h, collectionId: id },
    ),
  )
  deliverQueryHistory(result, observe)
}, 'chromium')
oracleProperty({
  owns: ['src/query.ts#queryCollectionOptions'],
  ...options,
  id: 'query.immediate-eager-materialization.chromium-opfs',
  check: (h, trace, expected) => options.check(h, trace, expected),
})
