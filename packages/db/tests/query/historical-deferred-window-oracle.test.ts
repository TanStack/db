/**
 * This oracle owns the settlement of a window move that a source replay
 * defers, checked on the ordered live-query Collection's public rows once the
 * move settles. It owns the live-query Collection config builder, its
 * Collection subscriber and ordered source loader, and the subscription and
 * ordered snapshots of `src/collection/`.
 *
 * ```ts
 * live.utils.setWindow({ offset: 1, limit: 3 }) // → while a truncate replay is pending: a promise that settles after the replay and the window's source loads apply
 * await move; live.toArray                       // → the requested window of the full sort, ascending or descending
 * ```
 *
 * A current move deferred by root replay completes after that replay and the
 * source work its requested window needs. This receiving property composes five
 * commands already owned by checkOrderedReplay. It uses that owner's native
 * Collection path, full-sort model, return admission and public comparison.
 *
 * Native replay/result/application facts are receiving premises. They compute
 * no expected rows. Both exact historical targets still need separately
 * qualified emission/selection/current-guard reach and own controls; this file
 * establishes neither their old crash causes nor a provider/framework promise.
 */
import { aroundEach } from 'vitest'
import { oracleProperty } from '../oracle-config.js'
import { recordedAssertionJudgment } from '../oracle-assertion-adapter.js'
import {
  driveCurrentDeferredWindow,
  installOrderedReplayDriver,
} from './load-subset-replay-refinement-oracle.js'
import { createReplayDriverObservation } from './replay-driver-observation.js'
import type { Observation } from '../oracle-config.js'
import type { CurrentDeferredWindowHistory } from './load-subset-replay-refinement-oracle.js'

installOrderedReplayDriver(createReplayDriverObservation(aroundEach))

const histories: Array<CurrentDeferredWindowHistory> = (
  [`asc`, `desc`] as const
).flatMap((direction) =>
  ([0, 1] as const).flatMap((offset) =>
    ([2, 3] as const).map((limit) => ({ direction, offset, limit })),
  ),
)
const completionState = `native replay and source results fulfilled before deferred window comparison`
const requiredStates = [completionState, `resumed window settled`] as const
oracleProperty({
  id: `replay.current-deferred-window`,
  law: {
    statement: `A current move deferred by source replay settles with its coherent requested window after the replay and all required source loads have applied.`,
    authority: `ARCHITECTURE.md Atomic window publication; LiveQueryCollectionUtils.setWindow return contract; existing checkOrderedReplay full-sort/native settlement judgments.`,
    limits: `Finite controlled indexed root histories with numeric distinct ranks, no peer/join/include, widths1 then2/3 and offsets0/1. Original replay, all-shape source results and applied receipts are measured. No response-time quota, external-provider/framework or historical crash-attribution claim.`,
  },
  owns: [
    'src/query/live/collection-config-builder.ts',
    'src/query/live/collection-subscriber.ts',
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
  ],
  histories: { enumerated: histories, states: requiredStates },
  label: ({ direction, offset, limit }) =>
    `${direction} offset${offset} width${limit}`,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: driveCurrentDeferredWindow,
  check: (_plan, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const missing = requiredStates.find(
      (state) =>
        !observations.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        ),
    )
    return missing
      ? {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `actual replay completion`,
          difference: `Missing ${missing}`,
        }
      : verdict
  },
  calibrations: [
    ...requiredStates.map((state) => ({
      name: `rejects missing ${state}`,
      history: { enumerated: 0 },
      law: `constructed reach`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
    {
      name: `rejects a nonsettling public answer after actual native completion`,
      history: { enumerated: 0 },
      law: `replay.current-deferred-window`,
      driver: (plan, observe) =>
        driveCurrentDeferredWindow(plan, observe, {
          pendingPublicAnswer: true,
        }),
    },
  ],
})
