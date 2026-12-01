import type { SyncAppliedReceipt } from './types'

const ACCEPTED = Symbol(`tanstack-db.sync-receipt.accepted`)

type AcceptedReceipt = Promise<void> & { [ACCEPTED]?: SyncAppliedReceipt }

/**
 * Attaches the moment a sync transaction was accepted to the receipt that
 * resolves when it is visible. A wrapping sync, such as persistence, accepts
 * after its durable step.
 *
 * @internal Adapter infrastructure, not an application API.
 */
export function withAcceptedReceipt(
  visible: Promise<void>,
  accepted: SyncAppliedReceipt,
): Promise<void> {
  ;(visible as AcceptedReceipt)[ACCEPTED] = accepted
  return visible
}

/**
 * The moment a receipt's sync transaction was accepted. Handler-facing writes
 * and Collection readiness wait for this, not for visibility: a transaction
 * held by a persisting optimistic transaction becomes visible only when that
 * transaction settles, so a handler awaiting visibility would wait for itself.
 * Core normally accepts at `commit()`. An answer submitted during a raw
 * truncate callback with an acquisition signal predating the replacement
 * stays unaccepted and follows that replacement's index verdict: success
 * rejects the answer with `AbortError`, and failure rejects it with the
 * original cause. A receipt that carries no acceptance moment is treated as
 * accepted only when it resolves; a rejection establishes no acceptance.
 *
 * @internal Adapter infrastructure, not an application API.
 */
export function whenSyncAccepted(
  receipt: SyncAppliedReceipt,
): SyncAppliedReceipt {
  return receipt === true
    ? true
    : ((receipt as AcceptedReceipt)[ACCEPTED] ?? receipt)
}
