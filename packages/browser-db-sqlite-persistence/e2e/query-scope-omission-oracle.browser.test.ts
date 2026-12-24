/**
 * This receiver owns the persisted Query Collection's scope-omission promise
 * over real worker SQLite/OPFS, checked on the rows the page returns after
 * each step. It owns `src/browser-persistence.ts` and
 * `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`.
 *
 * ```ts
 * collection.utils.writeInsert(row) // → a later complete response for scope A that omits the row retires it
 *                                   // → a distinct retained Query entry B stays usable, not invalidated
 *                                   // → acquiring B again starts a new row lifetime from B's retained response
 * ```
 *
 * `options` in
 * `query-db-collection/tests/scope-omission-reacquisition-oracle.ts` states
 * the full law, model, grammar, check and limits. This receiver adds the
 * host: actual Chromium with a worker-owned OPFS database, reached through
 * `query-scope-omission.opfs.html`.
 */
import { afterAll, beforeAll } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import { options } from '../../query-db-collection/tests/scope-omission-reacquisition-oracle'
import { deliverQueryHistory } from './query-ownership-browser-support'
import type { History } from '../../query-db-collection/tests/scope-omission-reacquisition-oracle'
import type { QueryReceivingResult } from './query-ownership-browser-support'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry:
      '/packages/browser-db-sqlite-persistence/e2e/query-scope-omission.opfs.html',
    ready: 'runScopeOmission',
  })
}, 120000)
afterAll(async () => {
  await browser?.close()
}, 120000)
const receive: Parameters<typeof options>[0] = async (h, id, observe) => {
  if (!browser) throw new Error('Missing Chromium receiver')
  const host = browser
  const result = await captureBrowserHistory(host, () =>
    host.page.evaluate(
      ({ history, collectionId }) =>
        (
          window as unknown as {
            runScopeOmission: (
              h: History,
              id: string,
            ) => Promise<QueryReceivingResult>
          }
        ).runScopeOmission(history, collectionId),
      { history: h, collectionId: id },
    ),
  )
  observe('browserReceiver', true)
  deliverQueryHistory(result, observe)
}
const property = options(receive, 'chromium-opfs')
oracleProperty({
  owns: [
    'src/browser-persistence.ts',
    'src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase',
  ],
  ...property,
  check: (h, trace, expected) => property.check(h, trace, expected),
})
