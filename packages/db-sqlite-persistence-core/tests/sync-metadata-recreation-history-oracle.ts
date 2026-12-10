/**
 * Row metadata exists only with its row (decision 23). A transaction may set
 * a row's metadata while the row exists, and an independent transaction may
 * then delete the row and commit first (D6). The set then applies after its
 * row's delete, so it is dropped: it never happened, and the update that
 * recreates the row does not revive it. D9/D18 say keeping is not writing.
 * Real metadata overwrite/delete, insert-clear, row delete and truncate/reset
 * are distinct effects after recreation. A fresh sync run restores only
 * durable metadata.
 *
 * The kernel starts with a present row. An outer transaction sets the row's
 * metadata and then updates it metadata-free; an inner transaction deletes
 * the row and commits before the outer one. Key 1 starts cached; key 2
 * receives a source-written prefix. Repeats vary the dropped value's step
 * payload; extra metadata-free updates challenge revival after recreation.
 * No holds, seed races or recovery gaps are authored here. The receiving
 * diagnostic retains the earliest mismatch and finishes later cuts, so the
 * cached-row/on-demand mismatch cannot conceal recreation.
 */
import fc from 'fast-check'
import {
  createSessionModel,
  planAction,
} from '../../db/tests/sync-metadata-session-oracle'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import type {
  SessionAction,
  SessionRowKey,
} from '../../db/tests/sync-metadata-session-oracle'

/**
 * Grammar controls: keep/one cached key/one set/no later update reconstructs
 * the minimal nested witness. Key 2 adds a committed source-written prefix.
 * Removing the key axis loses the cached-row distinction; removing the update
 * axis loses revival by a second metadata-free write. Repeated sets vary the
 * dropped value. Replacement and clearing variants distinguish keeping from
 * writing. Paths vary partial/full updates and demand restoration; roles vary
 * actual local versus coordinator-RPC commitment.
 *
 * The bounded plain-record domain has two keys, one to three metadata sets and
 * zero to three later updates. Every set is issued while its row exists, as
 * the sync API requires (decision 23): the outer transaction writes while the
 * row is present, then independent inner and outer commits legally reorder
 * deletion and recreation (D6).
 */
export const recreationVariants = [
  `keep`,
  `outer-set`,
  `outer-delete`,
  `insert-clear`,
  `later-set`,
  `later-delete`,
  `row-delete`,
  `truncate`,
] as const
export type RecreationVariant = (typeof recreationVariants)[number] | `reset`
export type MetadataRecreationHistory = {
  family: `recreation`
  variant: RecreationVariant
  path: keyof typeof sessionGrammarPaths
  role: 0 | 1 | undefined
  key: SessionRowKey
  repeats: number
  updates: number
}
export const recreationPaths = [`partial`, `full`, `on-demand`] as const
export function recreationArbitrary(
  variants: ReadonlyArray<RecreationVariant>,
  roles: ReadonlyArray<0 | 1 | undefined>,
): fc.Arbitrary<MetadataRecreationHistory> {
  return fc.record({
    family: fc.constant(`recreation` as const),
    variant: fc.noShrink(fc.constantFrom(...variants)),
    path: fc.noShrink(fc.constantFrom(...recreationPaths)),
    role: fc.noShrink(fc.constantFrom(...roles)),
    key: fc.noShrink(fc.constantFrom<SessionRowKey>(1, 2)),
    repeats: fc.integer({ min: 1, max: 3 }),
    updates: fc.integer({ min: 0, max: 3 }),
  })
}
export function recreationPlan(history: MetadataRecreationHistory) {
  const { key, variant } = history
  const actions: Array<SessionAction> =
    key === 2
      ? [
          { type: `begin` },
          { type: `upsert`, key, metadata: true },
          { type: `commit` },
        ]
      : []
  actions.push({ type: `begin` })
  // These sets apply after the inner delete, so they are dropped.
  for (let count = 0; count < history.repeats; count++)
    actions.push({ type: `rowSet`, key })
  actions.push(
    variant === `insert-clear`
      ? {
          type: key === 1 ? `insertOverSeed` : `conflictingInsert`,
          key,
          metadata: false,
        }
      : { type: `upsert`, key, metadata: false },
  )
  if (variant === `outer-set`) actions.push({ type: `rowSet`, key })
  if (variant === `outer-delete`) actions.push({ type: `rowDelete`, key })
  actions.push({ type: `begin` }, { type: `remove`, key }, { type: `commit` })
  const recreationStep = actions.length
  actions.push({ type: `commit` })
  for (let count = 0; count < history.updates; count++)
    actions.push(
      { type: `begin` },
      { type: `upsert`, key, metadata: false },
      { type: `commit` },
    )
  if (
    variant === `later-set` ||
    variant === `later-delete` ||
    variant === `row-delete` ||
    variant === `truncate`
  ) {
    actions.push(
      { type: `begin` },
      variant === `truncate`
        ? { type: `truncate` }
        : {
            type:
              variant === `later-set`
                ? `rowSet`
                : variant === `later-delete`
                  ? `rowDelete`
                  : `remove`,
            key,
          },
      { type: `commit` },
    )
  }
  if (variant === `reset`) actions.push({ type: `peer`, key, notice: `reset` })
  return { actions, recreationStep }
}
export function recreationState(history: MetadataRecreationHistory): string {
  return `${sessionGrammarPaths[history.path].name}: ${history.variant} after recreation of ${history.key === 1 ? `cached` : `source-written`} row${history.role === undefined ? `` : ` with tab ${history.role} elected`}${history.updates === 0 ? ` without later updates` : ` with later updates`}`
}
/** Reuses the primary independent model; no receiver computes expected values. */
export function recreationExpected(history: MetadataRecreationHistory) {
  const model = createSessionModel(sessionGrammarPaths[history.path])
  for (const [step, action] of recreationPlan(history).actions.entries())
    planAction(model, action, { s: step })
  return { rows: model.storedRows(), rowMetadata: model.storedRowMetadata() }
}
