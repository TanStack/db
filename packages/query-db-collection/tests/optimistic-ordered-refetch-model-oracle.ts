// The public-window model and the per-checkpoint comparison of
// optimistic-ordered-refetch-oracle.test.ts. That oracle and its checker
// calibrations in optimistic-ordered-refetch-calibration.test.ts both import
// them. This module registers no tests.
import { sameOrderedIds } from './refetch-ordered-prefix-support.js'
import type { Row } from './optimistic-ordered-refetch-probe.js'

export type OrderedMutationHistory = {
  operation: `insert` | `update` | `delete`
  ending:
    | `fulfilled-void`
    | `fulfilled-legacy`
    | `reject-before-write`
    | `reject-after-write`
  reportDuringHold: boolean
}

/**
 * The public window of the live query `inbox` order `at desc` limit 2, computed
 * from the plain remote row ledger. This is the model that the check compares
 * the live rows against at each checkpoint.
 */
export function expectedPublicWindow(
  remote: ReadonlyArray<Row>,
): Array<number> {
  return remote
    .filter(({ folder }) => folder === `inbox`)
    .sort((left, right) => right.at - left.at)
    .slice(0, 2)
    .map(({ id }) => id)
}

// Ordering derives from the backend ledger, while outcome derives from the
// handler's Promise. Rejecting after confirmation changes only the latter.
export function checkOrderedMutationObservation(
  remote: ReadonlyArray<Row>,
  ending: OrderedMutationHistory[`ending`],
  observed: { ids: Array<number>; error: unknown; state: string },
  failure: Error,
): void {
  const expected = expectedPublicWindow(remote)
  if (!sameOrderedIds(observed.ids, expected))
    throw new Error(
      `the settled ordered window was ${JSON.stringify(observed.ids)}, expected ${JSON.stringify(expected)}`,
    )
  const rejected = ending.startsWith(`reject`)
  if (observed.error !== (rejected ? failure : undefined))
    throw new Error(`the settlement did not report the authored handler result`)
  if (observed.state !== (rejected ? `failed` : `completed`))
    throw new Error(`the transaction state did not match the handler result`)
}
