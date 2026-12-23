/**
 * This oracle owns, for the direct PowerSync adapter in Chromium, the promise
 * that a write stays optimistic until its handler settles and then shows the
 * confirmed row without flicker, and that an aborted confirmation wait
 * rejects its handler. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.insert(row) // onInsert commits to the backend, then awaits collection.utils.confirmWrites()
 *   // → the row stays optimistic until onInsert settles, then shows the confirmed row with no flicker to the old row
 *   // → the transaction's outcome is onInsert's own outcome
 * collection.utils.confirmWrites({ signal }) // → when signal aborts, rejects onInsert and confirms no backend write; the unconfirmed base, or cleanup's cleared rows, remain
 * ```
 *
 * `powersync-direct-db-collection/tests/mutation-confirmation-registration-oracle.ts`
 * and `mutation-confirmation-cancellation-registration-oracle.ts` state the
 * laws and their limits.
 *
 * Chromium receives the same generated histories, model, held public cuts and
 * calibrations as Node. Only the host supplies the production trace; expected
 * rows and settlement never execute in the page. Error identity relations are
 * recorded before JSON transfer. Detached page failures remain observable.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerMutationConfirmation } from '../../powersync-direct-db-collection/tests/mutation-confirmation-registration-oracle'
import { registerMutationCancellation } from '../../powersync-direct-db-collection/tests/mutation-confirmation-cancellation-registration-oracle'
import { receiveMutationTrace } from '../../powersync-direct-db-collection/tests/mutation-confirmation-driver'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  DirectMutationHistory,
  TransportMutationTrace,
} from '../../powersync-direct-db-collection/tests/mutation-confirmation-driver'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectMutationConfirmation`,
  })
}, 120000)
afterAll(async () => {
  await browser?.close()
}, 120000)

async function runInChromium(history: DirectMutationHistory) {
  const active = browser
  if (!active) throw new Error(`Chromium mutation receiving host did not start`)
  const transported = await captureBrowserHistory(active, () =>
    active.page.evaluate(
      (input) =>
        (
          window as unknown as {
            runDirectMutationConfirmation: (
              history: DirectMutationHistory,
            ) => Promise<TransportMutationTrace>
          }
        ).runDirectMutationConfirmation(input),
      history,
    ),
  )
  return receiveMutationTrace(transported)
}

registerMutationConfirmation(
  `powersync-direct.mutation-confirmation.chromium`,
  runInChromium,
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
  },
)
registerMutationCancellation(
  `powersync-direct.mutation-confirmation-cancellation.chromium`,
  runInChromium,
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
  },
)
