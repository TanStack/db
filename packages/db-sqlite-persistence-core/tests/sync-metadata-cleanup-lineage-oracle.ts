/**
 * Cleanup invalidates the old sync run before a held recovery can apply. A
 * restart of the same Collection restores durable metadata as fresh source
 * state. Old captured callbacks cannot overwrite that run's later writes.
 *
 * Authority: glossary cleanup/restart; session D9/D18/D21/23; the recovery
 * oracle's response/read/application invalidation law. SessionModel supplies
 * every row and metadata prediction. This companion adds core-run identity,
 * late original notice delivery and a usable same-storage restart.
 *
 * The grammar holds one real recovery, starts cleanup, releases that hold,
 * then restarts. It promises no cleanup scheduling deadline and requires no
 * provider startup while an uncancelable old storage read remains held.
 * Original named metadata is delivered only after fresh source work applies.
 */
import fc from 'fast-check'
import {
  SessionModel,
  cachedMetadata,
  cachedRow,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  lineageDurableProjection,
  lineageRestoredModel,
  lineageSourceProjection,
} from './sync-metadata-cache-lineage-oracle'
import type {
  LineageDurableProjection,
  LineageSourceProjection,
} from './sync-metadata-cache-lineage-oracle'
import type { RecoveryPhase } from '../../db/tests/sync-metadata-recovery-oracle'

export type MetadataCleanupLineageHistory = {
  family: `metadata-cleanup-lineage`
  phase: RecoveryPhase
  role: 0 | 1
  fullRows: boolean
  metadata: `set` | `clear`
  value: number
  token: string
  repeats: number
  requiredState?: string
}
export const cleanupLineageName = (
  h: Pick<
    MetadataCleanupLineageHistory,
    `phase` | `role` | `fullRows` | `metadata`
  >,
) =>
  `${h.phase}: ${h.role === 0 ? `local` : `follower`} ${h.fullRows ? `full` : `partial`} source ${h.metadata} metadata across cleanup/restart`
export const cleanupLineageProfiles = (
  [`response`, `read`, `application`] as const
).flatMap((phase) =>
  ([0, 1] as const).flatMap((role) =>
    [false, true].flatMap((fullRows) =>
      ([`set`, `clear`] as const).map((metadata) => ({
        phase,
        role,
        fullRows,
        metadata,
      })),
    ),
  ),
)
const input = fc.record({
  family: fc.constant(`metadata-cleanup-lineage` as const),
  phase: fc.constantFrom(
    `response` as const,
    `read` as const,
    `application` as const,
  ),
  role: fc.constantFrom(0 as const, 1 as const),
  fullRows: fc.boolean(),
  metadata: fc.constantFrom(`set` as const, `clear` as const),
  value: fc.integer({ min: -100_000, max: 100_000 }),
  token: fc.string({ minLength: 1, maxLength: 32 }),
  repeats: fc.integer({ min: 1, max: 3 }),
})
export const cleanupLineageArbitrary = input.map(
  (history): MetadataCleanupLineageHistory => ({
    ...history,
    requiredState: cleanupLineageName(history),
  }),
  (value: unknown) => {
    if (!value || typeof value !== `object`)
      throw new Error(`invalid cleanup lineage input`)
    const { requiredState, ...history } = value as MetadataCleanupLineageHistory
    if (
      !input.canShrinkWithoutContext(history) ||
      requiredState !== cleanupLineageName(history)
    )
      throw new Error(`invalid cleanup lineage construction`)
    return history
  },
)
export const cleanupLineagePayload = (
  h: MetadataCleanupLineageHistory,
  stage: string,
) => ({ stage, value: h.value, nested: [h.token] })
export const cleanupLineageToken = (
  h: MetadataCleanupLineageHistory,
  stage: string,
) => `${h.token}:${stage}`
export type MetadataCleanupExpectedCut = {
  name: string
  statuses: ReadonlyArray<`ready` | `cleaned-up`>
  source: LineageSourceProjection
  durable?: LineageDurableProjection
}
/** Durable peer M never becomes the invalidated run's received source effect. */
export function cleanupLineageModel(
  h: MetadataCleanupLineageHistory,
): Array<MetadataCleanupExpectedCut> {
  let model = new SessionModel(h.fullRows, true, true)
  model.seed(1, cachedRow, { present: true, value: cachedMetadata }, true)
  model.begin()
  model.write(`rowMetadata`, 1, {
    present: true,
    value: cleanupLineagePayload(h, `old source`),
  })
  model.write(`collection`, `cursor`, {
    present: true,
    value: cleanupLineageToken(h, `old source`),
  })
  model.commit()
  const cuts: Array<MetadataCleanupExpectedCut> = []
  const record = (name: string, durable?: LineageDurableProjection) =>
    cuts.push({
      name,
      statuses:
        name === `cleanup started`
          ? [`ready`, `cleaned-up`]
          : name === `cleanup settled`
            ? [`cleaned-up`]
            : [`ready`],
      source: lineageSourceProjection(model),
      ...(durable ? { durable } : {}),
    })
  record(`source baseline`)
  model.stagePeerWrite(1, `metadata`, cleanupLineagePayload(h, `original M`))
  const persisted = lineageDurableProjection(model)
  record(`named original withheld`, persisted)
  // E clears metadata of the missing row 2: a legal no-op for the peer's
  // source (decision 23) that still commits, so it exposes the gap without
  // changing durable state.
  model.stagePeerWrite(
    2,
    `metadata-delete`,
    cleanupLineagePayload(h, `exposing E`),
  )
  record(`recovery held`)
  model = new SessionModel(h.fullRows, true, true)
  record(`cleanup started`)
  record(`cleanup settled`)
  model = lineageRestoredModel(h, persisted)
  record(`new run restored`, persisted)
  model.begin()
  model.writeRow(
    1,
    { id: 1, v: cleanupLineagePayload(h, `new source`) },
    `update`,
  )
  model.write(
    `rowMetadata`,
    1,
    h.metadata === `set`
      ? { present: true, value: cleanupLineagePayload(h, `new source`) }
      : { present: false },
  )
  model.write(`collection`, `cursor`, {
    present: true,
    value: cleanupLineageToken(h, `new source`),
  })
  model.commit()
  record(`new source applied`, lineageDurableProjection(model))
  record(`old original delivered`, lineageDurableProjection(model))
  record(`obsolete source callback attempted`, lineageDurableProjection(model))
  for (let stage = 1; stage < h.repeats; stage++) {
    model.begin()
    model.writeRow(
      1,
      { id: 1, v: cleanupLineagePayload(h, `successor ${stage}`) },
      `update`,
    )
    model.write(`collection`, `cursor`, {
      present: true,
      value: cleanupLineageToken(h, `successor ${stage}`),
    })
    model.commit()
    record(`fresh successor ${stage}`, lineageDurableProjection(model))
  }
  model.begin()
  model.writeRow(
    2,
    { id: 2, v: cleanupLineagePayload(h, `recreated`) },
    `insert`,
    true,
  )
  model.commit()
  record(`missing row recreated`, lineageDurableProjection(model))
  return cuts
}
