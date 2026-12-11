import { fc } from '@fast-check/vitest'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { eq, not } from '../src/query/builder/functions.js'
import { valueOrderBy } from './collection-subscription-ordered-fixture.js'
import {
  createLifecycleModel,
  deferralCleanupHistories,
  expectedDeferralBatches,
  greenLifecycleHistories,
  greenLifecycleHistoryArbitrary,
  lifecycleCommandArbitrary,
  reduceLifecycle,
} from './collection-subscription-lifecycle-grammar-oracle.js'
import {
  isGeneratedOracleCampaign,
  oracleFixedSeed,
  oracleReplayRequested,
  readOracleRunConfig,
} from './oracle-config.js'
import { oracleProperty, pass, violation } from './oracle-property.js'
import { subscriptionComparison } from './collection-subscription-property-registration.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
} from './oracle-assertion-adapter.js'
import { flushPromises } from './utils.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import {
  assertTerminalPublication,
  clonePublicationBatches,
  cloneRow,
  normalizePublicationOrder,
} from './collection-subscription-lifecycle-publication-support'
// The publication command types and the finite row-publication product live
// in this module, unchanged, so the ordinary grammar-size test can import them.
import {
  publicationControlSlices,
  replacementOrderingCases,
  replacementRetirementCases,
  successfulReplacementCases,
} from './collection-subscription-lifecycle-publication-product-oracle.js'
import type {
  PublicationChange,
  PublicationPhase,
  Row,
  RowKey,
  SyncOperations,
  TerminalPublicationSnapshot,
} from './collection-subscription-lifecycle-publication-support'
import type {
  PublicationCommand,
  PublicationProductCase,
  SourceEffect,
  SourceMutation,
} from './collection-subscription-lifecycle-publication-product-oracle.js'
import type {
  DeferralLifecycleCommand,
  DemandName,
  LifecycleAttempt,
  LifecycleCommand,
  LifecycleEffect,
  LifecycleModel,
} from './collection-subscription-lifecycle-grammar-oracle.js'
import type { Observation } from './oracle-property.js'
import type {
  CurrentStateAsChangesOptions,
  LoadSubsetOptions,
} from '../src/types.js'

/**
 * # Which lifecycle work may become public rows?
 *
 * The lifecycle grammar decides which acquisition attempt is current. This
 * file adds the row-publication node. A truncate opens a private replacement;
 * source writes accumulate there until every gating attempt succeeds. Replay
 * failure keeps the replacement and later source changes private while the
 * last public snapshot remains visible. Releasing the final logical subset
 * owner retires the replacement, since nothing can complete it. A
 * replacement whose current attempt has not failed then publishes the rows
 * it holds, so the subscriber does not keep values the source replaced or
 * deleted during it. One that failed stays private, as a failed replay does
 * until an authoritative replay succeeds, even after its failed owner was
 * released. A later request delivers its installed row, so a row that the
 * subscriber still shows at an older value is updated then.
 * The `Collection.subscribeChanges` API contract in `../src/collection/index.ts`
 * is the authority for callback batches and their per-key causal order. The
 * public Collection lifecycle and shared lifecycle grammar specify cleanup,
 * restart, and which acquisition attempts can authorize a replacement. The
 * Collection's public reads supply the row observation. The coverage map's
 * Collection lifecycle entry limits this owner to Collection publication; it
 * does not establish compiled live-query includes publication or provider
 * behavior beyond the controlled sync adapter below.
 * `requestLimitedSnapshot` promises not to resend keys. A direct snapshot
 * selects keys for this subscription. A source callback can also publish a key
 * that no snapshot selected. Later ordered local snapshots skip either kind of
 * key. A deletion releases a key so a later insert is valid.
 *
 * `source` holds currently installed source rows; `visible` is the public
 * snapshot.
 * `replacement` is the private replacement. `retainedKeys` and `sentKeys` are
 * model-only projections of rows retained after cleanup and keys already sent
 * to this subscriber; neither represents a production ownership state.
 * `PublicationPhase` combines the private replacement and acquisition
 * settlement into one test-case label. It is not a Collection status.
 *
 * The reference state uses plain Maps and batches. It does not copy the
 * subscription implementation. After every command, the driver compares exact
 * insert, update, and delete batches, visible rows, status, syncRuns, and
 * unloads. It also records the phase before each observation so a final-state
 * match cannot hide an early or duplicate publication.
 *
 * A deferral interrupted by cleanup belongs to the ended sync run. Its prior
 * discard cannot suppress a later sync run's subscriber batches. The bounded
 * deferral histories in the shared grammar compare one or two later inserts
 * at the new deferral's close: callback grouping, change type, key, row value,
 * and prior value. Virtual fields are outside this bounded law. An old handle
 * closing during the new deferral cannot publish early or suppress its batch.
 * A compiled live-query includes path remains outside this model.
 *
 * Ownership and caller-promise outcomes stay in the lifecycle-history driver.
 * This separation keeps the row model small while the shared command grammar
 * still exercises their real dependency edge.
 */

/** Resolves a `flip` mutation against the model's visible rows. */
function withFlippedZero(
  command: PublicationCommand,
  publication: PublicationModel,
): PublicationCommand {
  if (command.type !== `source` || !command.flip) return command
  const visible = publication.visible.get(command.key)?.value
  return visible === 0
    ? { ...command, value: Object.is(visible, -0) ? 0 : -0 }
    : command
}

type RuntimeAttempt = {
  id: number
  ownerId: number
  demand: DemandName
  syncRunGeneration: number
  operations: SyncOperations
  deferred: ReturnType<typeof createDeferred<void>>
  signal: AbortSignal | undefined
  settled: boolean
  current: boolean
}

type RuntimeOwner = {
  id: number
  demand: DemandName
  controller: AbortController
  aborted: boolean
  attemptId?: number
}

type Replacement = {
  syncRunGeneration: number
  replayGeneration: number
  rows: Map<RowKey, Row>
  failed: boolean
  // A current attempt failed, even if its owner has been released since.
  // Only full retirement reads it: with owners left, a released owner's
  // failure cannot stop a successful replacement.
  everFailed: boolean
}

type PublicationModel = {
  source: Map<RowKey, Row>
  visible: Map<RowKey, Row>
  // Public rows carried across a discarded source/replay, not yet refreshed.
  retainedKeys: Set<RowKey>
  replacement?: Replacement
  batches: Array<Array<PublicationChange>>
  sentKeys: Set<RowKey>
}

type PublicationObservation = {
  index: number
  command: PublicationCommand[`type`]
  phaseBefore: PublicationPhase
  pendingAttemptsBefore: number
  executed: boolean
  sourceEffect?: SourceEffect
  settlement?: `resolve` | `reject`
  publications: number
  unloads: number
  syncRuns: number
  collectionStatus: string
  visibleBefore: Array<Row>
  writtenRows: Array<Row>
  currentAttempts: number
  zeroSignWrite: boolean
}

type PublicationMismatch = {
  history: string
  commandIndex: number
  command: PublicationCommand
  expected: Array<Array<PublicationChange>>
  observed: Array<Array<PublicationChange>>
}

type PublicationRunOptions = {
  withoutLoader?: boolean
  continueAfterMismatch?: boolean
  historyName?: string
  mismatches?: Array<PublicationMismatch>
  terminal?: {
    order: `oldest-first` | `newest-first`
    outcome: `resolve` | `reject`
    expectedPending: number
    reached: Array<number>
  }
}

function recordSourceWrite(publication: PublicationModel, row: Row): void {
  // This driver requests raw future changes (includeInitialState: false).
  // After retiring private work, an unseen source row can still be updated.
  // Retained public rows take precedence when reconciling a stale snapshot.
  const previous =
    publication.visible.get(row.id) ?? publication.source.get(row.id)
  publication.source.set(row.id, cloneRow(row))
  publication.retainedKeys.delete(row.id)
  // The same value publishes nothing; -0 and 0 are distinct row values
  // (maintainer decision, 2026-10-29).
  if (previous !== undefined && Object.is(previous.value, row.value)) return
  publication.visible.set(row.id, cloneRow(row))
  publication.sentKeys.add(row.id)
  publication.batches.push([
    previous
      ? {
          type: `update`,
          key: row.id,
          value: cloneRow(row),
          previousValue: cloneRow(previous),
        }
      : { type: `insert`, key: row.id, value: cloneRow(row) },
  ])
}

const mapsEqual = (
  left: ReadonlyMap<RowKey, Row>,
  right: ReadonlyMap<RowKey, Row>,
): boolean =>
  left.size === right.size &&
  [...left].every(
    ([id, row]) => right.has(id) && Object.is(right.get(id)!.value, row.value),
  )

function publicationPhase(
  publication: PublicationModel,
  lifecycle: LifecycleModel,
): PublicationPhase {
  if (!publication.replacement) return `public`
  if (publication.replacement.failed) return `private-failed`
  const currentAttemptIds = new Set(
    lifecycle.owners.flatMap(({ aborted, attemptId }) =>
      aborted || attemptId === undefined ? [] : [attemptId],
    ),
  )
  return lifecycle.attempts.some(
    ({ id, outcome }) => currentAttemptIds.has(id) && outcome !== undefined,
  )
    ? `private-settling`
    : `private-pending`
}

function publicationDiff(
  previous: ReadonlyMap<RowKey, Row>,
  next: ReadonlyMap<RowKey, Row>,
): Array<PublicationChange> {
  const changes: Array<PublicationChange> = []
  for (const [key, previousValue] of [...previous].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const value = next.get(key)
    if (!value) {
      changes.push({ type: `delete`, key, value: cloneRow(previousValue) })
    } else if (!Object.is(value.value, previousValue.value)) {
      changes.push({
        type: `update`,
        key,
        value: cloneRow(value),
        previousValue: cloneRow(previousValue),
      })
    }
  }
  for (const [key, value] of [...next].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!previous.has(key)) {
      changes.push({ type: `insert`, key, value: cloneRow(value) })
    }
  }
  return changes
}

function publishIfChanged(
  publication: PublicationModel,
  next: Map<RowKey, Row>,
): void {
  if (mapsEqual(publication.visible, next)) return
  publication.batches.push(publicationDiff(publication.visible, next))
  publication.visible = next
  publication.sentKeys = new Set(next.keys())
}

function finishReplacement(
  publication: PublicationModel,
  lifecycle: LifecycleModel,
): void {
  const replacement = publication.replacement
  if (!replacement) return
  const currentAttempts = lifecycle.owners.flatMap(({ aborted, attemptId }) =>
    aborted || attemptId === undefined ? [] : [lifecycle.attempts[attemptId]!],
  )
  replacement.failed = currentAttempts.some(
    ({ outcome }) => outcome === `reject`,
  )
  replacement.everFailed ||= replacement.failed
  if (lifecycle.publicationBarrierOpen) return
  if (replacement.failed) {
    replacement.failed = true
    if (currentAttempts.length === 0) {
      publication.replacement = undefined
    }
  } else if (
    // A canceled-only reset can establish an empty replacement once older
    // transports settle. Releasing every owner instead retires the work.
    lifecycle.owners.length > 0 &&
    currentAttempts.every(({ outcome }) => outcome === `resolve`)
  ) {
    publishIfChanged(publication, new Map(replacement.rows))
    publication.retainedKeys.clear()
    publication.replacement = undefined
  } else if (lifecycle.owners.length === 0 && !replacement.everFailed) {
    // Releasing the final owner retires a replay that has not failed. Nothing
    // can complete it, so it publishes the rows it holds rather than keep
    // values the source has replaced or deleted.
    publishIfChanged(publication, new Map(replacement.rows))
    publication.retainedKeys.clear()
    publication.replacement = undefined
  } else {
    // Retire private publication work, not the source's independently applied state.
    publication.replacement = undefined
    publication.retainedKeys = new Set(publication.visible.keys())
  }
}

function projectPublication(
  publication: PublicationModel,
  lifecycle: LifecycleModel,
  command: PublicationCommand,
  effect: LifecycleEffect,
  priorPublicationCount: number,
  eagerRestart: boolean,
): void {
  if (
    command.type === `truncate` &&
    lifecycle.active &&
    !lifecycle.unsubscribed
  ) {
    const previousSource = new Map(publication.source)
    publication.source.clear()
    if (command.replacement) {
      publication.source.set(
        command.replacement.id,
        cloneRow(command.replacement),
      )
    }
    if (lifecycle.publicationBarrierOpen) {
      publication.replacement = {
        syncRunGeneration: lifecycle.syncRunGeneration,
        replayGeneration: lifecycle.replayGeneration,
        rows: new Map(publication.source),
        failed: false,
        everFailed: false,
      }
    } else {
      publication.replacement = undefined
      if (
        publication.retainedKeys.size === 0 &&
        (eagerRestart || lifecycle.owners.length === 0)
      ) {
        // Without held publications or replay demand this is a raw source
        // transaction: all old source rows are deleted, even if never shown.
        // A same-key replacement keeps its delete/insert pair in one callback.
        const changes: Array<PublicationChange> = [
          ...[...previousSource].map(([key, value]) => ({
            type: `delete` as const,
            key,
            value: cloneRow(value),
          })),
          ...[...publication.source].map(([key, value]) => ({
            type: `insert` as const,
            key,
            value: cloneRow(value),
          })),
        ]
        if (changes.length > 0) publication.batches.push(changes)
        publication.visible = new Map(publication.source)
        publication.sentKeys = new Set(publication.source.keys())
      } else {
        // Held publications need a replacement diff, not raw source deletes.
        publishIfChanged(publication, new Map(publication.source))
      }
      publication.retainedKeys.clear()
    }
  } else if (
    command.type === `restart` &&
    lifecycle.publications > priorPublicationCount &&
    lifecycle.publicationBarrierOpen
  ) {
    publication.replacement = {
      syncRunGeneration: lifecycle.syncRunGeneration,
      replayGeneration: lifecycle.replayGeneration,
      rows: new Map(),
      failed: false,
      everFailed: false,
    }
  } else if (
    command.type === `source` &&
    lifecycle.active &&
    !lifecycle.unsubscribed
  ) {
    const previousValue = publication.source.get(command.key)
    if (command.action === `delete`) {
      publication.source.delete(command.key)
      publication.replacement?.rows.delete(command.key)
      if (!publication.replacement && previousValue) {
        const deletedValue = publication.retainedKeys.has(command.key)
          ? (publication.visible.get(command.key) ?? previousValue)
          : previousValue
        publication.visible.delete(command.key)
        publication.retainedKeys.delete(command.key)
        publication.sentKeys.delete(command.key)
        publication.batches.push([
          {
            type: `delete`,
            key: command.key,
            value: cloneRow(deletedValue),
          },
        ])
      }
    } else {
      const row = {
        id: command.key,
        value: command.value,
      }
      if (publication.replacement) {
        publication.source.set(command.key, row)
        publication.replacement.rows.set(command.key, row)
      } else {
        recordSourceWrite(publication, row)
      }
    }
  } else if (command.type === `cleanup`) {
    publication.retainedKeys = new Set(publication.visible.keys())
    publication.source.clear()
    publication.replacement = undefined
  } else if (command.type === `release` || command.type === `abort`) {
    // Release changes demand, not source retention. Releasing alone never
    // changes the subscriber's rows; a source write, a successful
    // replacement, or a later request does. An abort ends the owner's load
    // (maintainer decision): the replacement no longer waits for it.
    finishReplacement(publication, lifecycle)
  } else if (command.type === `settle` && effect.attemptId !== undefined) {
    const attempt = lifecycle.attempts[effect.attemptId]!
    const isCurrent = lifecycle.owners.some(
      ({ attemptId }) => attemptId === attempt.id,
    )
    if (command.outcome === `resolve` && isCurrent && !attempt.aborted) {
      const row = { id: attempt.demand, value: command.value ?? attempt.id }
      const replacement = publication.replacement
      if (
        replacement &&
        replacement.syncRunGeneration === attempt.syncRunGeneration &&
        replacement.replayGeneration === attempt.replayGeneration
      ) {
        publication.source.set(row.id, row)
        replacement.rows.set(row.id, row)
      } else {
        recordSourceWrite(publication, row)
      }
    }
    finishReplacement(publication, lifecycle)
  }

  // This fixture marks an eager restart ready with its complete (empty) source.
  // Unlike on-demand restart, that is authority to retire the retained snapshot.
  if (
    eagerRestart &&
    command.type === `restart` &&
    lifecycle.publications > priorPublicationCount &&
    !mapsEqual(publication.visible, publication.source)
  ) {
    publishIfChanged(publication, new Map(publication.source))
    publication.retainedKeys.clear()
    priorPublicationCount++
  }

  for (
    let index = priorPublicationCount;
    index < lifecycle.publications;
    index++
  ) {
    const requested =
      command.type === `request` &&
      lifecycle.active &&
      lifecycle.owners.filter(({ demand }) => demand === command.demand)
        .length === 1
        ? publication.source.get(command.demand)
        : undefined
    // A request delivers its installed row: an insert when the subscriber
    // does not show it, an update when it shows an older value, such as a
    // row a failed replay kept, and nothing when it shows the same value.
    // Either way the row is no longer retained.
    const shown = requested && publication.visible.get(requested.id)
    const row =
      requested && requested.value !== shown?.value ? requested : undefined
    publication.batches.push(
      row
        ? [
            shown
              ? {
                  type: `update`,
                  key: row.id,
                  value: cloneRow(row),
                  previousValue: cloneRow(shown),
                }
              : {
                  type: `insert`,
                  key: row.id,
                  value: cloneRow(row),
                },
          ]
        : [],
    )
    if (requested) publication.retainedKeys.delete(requested.id)
    if (row) {
      publication.visible.set(row.id, cloneRow(row))
      publication.sentKeys.add(row.id)
    }
  }
}

const sourceMutationArbitrary: fc.Arbitrary<SourceMutation> = fc.oneof(
  fc.record({
    type: fc.constant(`source` as const),
    key: fc.constantFrom(
      `a` as const,
      `b` as const,
      `c` as const,
      `d` as const,
    ),
    action: fc.constantFrom(`upsert` as const, `delete` as const),
    // -0 is a distinct row value from 0, so a write can change only a sign.
    value: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constant(-0)),
  }),
  // Writes 0 over a non-zero row, and flips the sign of a zero one.
  fc.record({
    type: fc.constant(`source` as const),
    key: fc.constantFrom(`a` as const, `b` as const),
    action: fc.constant(`upsert` as const),
    value: fc.constant(0),
    flip: fc.constant(true),
  }),
)

// Generated publication histories contain 1–20 lifecycle commands from the
// shared grammar plus 1–5 atomic source mutations inserted at any boundary,
// including before the first and after the last lifecycle command. Keys a/b
// can overlap demand; c/d distinguish independent source work. Upsert/delete
// and values 0–5 distinguish insert, update, delete, and unchanged writes.
// Removing insertion position loses public/private timing; removing either
// key class loses demand overlap or independent publication. Without delete,
// a source row cannot retract; without repeated writes and distinct values,
// unchanged-write silence cannot be distinguished from an actual update. The
// value field on delete is inert and contributes no separate semantic axis.
// A source mutation after unsubscribe is legal and checks callback silence.
// The bounded product below supplies fixed witnesses for each phase, source
// effect, settlement, suffix, and prior independent row. Named histories below
// reconstruct generated failures at their recorded seed and shrink path.
// Truncate-with-replacement rows are outside this random grammar and have
// separate fixed cases. A malformed sync transaction with an unmatched begin
// is excluded: each generated source mutation commits as one transaction.
const publicationCommandHistoryArbitrary: fc.Arbitrary<
  Array<PublicationCommand>
> = greenLifecycleHistoryArbitrary.chain((history) =>
  fc
    .array(
      fc.record({
        position: fc.integer({ min: 0, max: history.length }),
        command: sourceMutationArbitrary,
      }),
      { minLength: 1, maxLength: 5 },
    )
    .map((insertions) => {
      const commands: Array<PublicationCommand> = [...history]
      for (const { position, command } of insertions.sort(
        (left, right) => right.position - left.position,
      )) {
        commands.splice(position, 0, command)
      }
      return commands
    }),
)

// The insertion grammar uses `chain`, which cannot shrink a history without
// its generation context. The direct form accepts the same bounded command
// language structurally, so fixed histories and fresh constructed prefixes
// can shrink too. Keep the insertion grammar for the original sampled census.
const shrinkablePublicationHistoryArbitrary = fc.oneof(
  publicationCommandHistoryArbitrary,
  fc
    .array(fc.oneof(lifecycleCommandArbitrary, sourceMutationArbitrary), {
      minLength: 2,
      maxLength: 25,
    })
    .filter((history) => {
      const sourceWrites = history.filter(
        ({ type }) => type === `source`,
      ).length
      const lifecycleCommands = history.length - sourceWrites
      return (
        sourceWrites >= 1 &&
        sourceWrites <= 5 &&
        lifecycleCommands >= 1 &&
        lifecycleCommands <= 20
      )
    }),
)

/**
 * Cleanup retains subscriber rows, not source rows. A successful restarted
 * acquisition must publish the new source, including an equal retained row.
 * Equality suppresses a public delta; it cannot erase replacement membership.
 * This follows the opening publication law and the cleanup/restart grammar.
 *
 * Cross row equality with demand lifetime and delivery path. An ordinary source
 * write can restore an independent retained row while acquisitions hold the
 * replacement. Another retained row is deliberately omitted: keeping every old
 * row would violate replacement just as deleting an equal restored row does.
 * Current and obsolete resolve/reject outcomes distinguish authority from
 * transport settlement. A failed attempt is followed by an authoritative retry.
 * Every source operation is a complete transaction; malformed writes are excluded.
 * Removing equality loses the reported defect, removing source delivery admits
 * an acquisition-only patch, and removing omission admits a keep-all-rows patch.
 */
const restartOwnerStates = [
  `pending`,
  `settled`,
  `peer`,
  `aborted`,
  `released`,
  `none`,
] as const
const restartRowStates = [`absent`, `equal`, `changed`] as const
const restartDeliveries = [`acquisition`, `source`] as const
const restartOutcomes = [`resolve`, `reject`] as const
const restartPublicationInputArbitrary = fc.record({
  demand: fc.constantFrom(`a` as const, `b` as const),
  value: fc.integer({ min: -100_000, max: 100_000 }),
  obsoleteOutcome: fc.constantFrom(...restartOutcomes),
  priorAcquisitions: fc.integer({ min: 0, max: 3 }),
})
type RestartPublicationInput =
  typeof restartPublicationInputArbitrary extends fc.Arbitrary<infer Input>
    ? Input
    : never

// Only live acquisitions distinguish success from failure or restored equality.
// An inactive acquisition has no delivered row: its retained value is one regime.
const restartScenarios = restartDeliveries.flatMap((delivery) =>
  restartOwnerStates.flatMap((owner) => {
    const live = owner === `pending` || owner === `settled` || owner === `peer`
    const rows =
      delivery === `acquisition` && !live
        ? ([`absent`, `retained`] as const)
        : restartRowStates
    return rows.flatMap((row) =>
      (live ? restartOutcomes : ([`noop`] as const)).map((outcome) => ({
        delivery,
        owner,
        row,
        outcome,
        state: `${delivery}:${owner}:${row}:${outcome}`,
      })),
    )
  }),
)

function restartPublicationHistory(
  {
    demand,
    value,
    obsoleteOutcome,
    priorAcquisitions,
  }: RestartPublicationInput,
  scenario: (typeof restartScenarios)[number],
) {
  const { delivery, owner, row: rowState, outcome } = scenario
  const other = demand === `a` ? `b` : `a`
  const settle = (
    target: DemandName,
    scope: `current` | `obsolete`,
    result: `resolve` | `reject`,
  ): PublicationCommand => ({
    type: `settle`,
    demand: target,
    scope,
    age: `newest`,
    outcome: result,
    // Input data supplies row content. Neither model nor grammar predicts a
    // fixture's attempt counter to manufacture equality.
    value,
  })
  const history: Array<PublicationCommand> = []
  // Retired preliminary loads change attempt numbering without changing the
  // target row. Equality must survive that fixture perturbation.
  for (let index = 0; index < priorAcquisitions; index++)
    history.push(
      { type: `request`, demand: other },
      settle(other, `current`, `resolve`),
      { type: `release`, demand: other },
    )
  if (owner !== `none`) history.push({ type: `request`, demand })
  if (owner === `peer`) history.push({ type: `request`, demand: other })
  if (owner === `settled`) history.push(settle(demand, `current`, `resolve`))
  const target = delivery === `source` ? `c` : demand
  if (rowState !== `absent`)
    history.push({
      type: `source`,
      key: target,
      action: `upsert`,
      value: value + (rowState === `changed` ? 1 : 0),
    })
  else if (owner === `settled` && delivery === `acquisition`)
    history.push({ type: `source`, key: target, action: `delete`, value: 0 })
  history.push({ type: `source`, key: `d`, action: `upsert`, value })
  if (owner === `aborted`) history.push({ type: `abort`, demand })
  if (owner === `released`) history.push({ type: `release`, demand })
  const cleanupIndex = history.length
  history.push({ type: `cleanup` }, { type: `restart` })
  const restartIndex = history.length - 1
  history.push(settle(demand, `obsolete`, obsoleteOutcome))
  if (delivery === `source`)
    history.push({ type: `source`, key: target, action: `upsert`, value })
  const focalIndex = history.length - (delivery === `source` ? 1 : 0)
  history.push(
    settle(demand, `current`, outcome === `noop` ? `resolve` : outcome),
  )
  if (owner === `peer`) history.push(settle(other, `current`, `resolve`))
  if (outcome === `reject`) {
    history.push({ type: `truncate` }, settle(demand, `current`, `resolve`))
    if (owner === `peer`) history.push(settle(other, `current`, `resolve`))
  }
  history.push({ type: `release`, demand })
  if (owner === `peer`) history.push({ type: `release`, demand: other })
  return { history, target, cleanupIndex, restartIndex, focalIndex }
}

// Reach is conditional on facts recorded by the real driver, before comparison
// can hide a missing premise. A successful acquisition records its actual write;
// failure records its settled outcome. Retained equality compares that write
// with the callback-applied row before cleanup, never with an input label.
function observeRestartRow(
  prior: Row | undefined,
  written: Row | undefined,
): `absent` | `retained` | `equal` | `changed` {
  if (!prior) return `absent`
  if (!written) return `retained`
  return prior.value === written.value ? `equal` : `changed`
}

// Owner lifetime is observed from executed operations and adapter callbacks.
// This is a reach classifier, not the reference publication computation.
function observeRestartOwner(
  observations: ReadonlyArray<PublicationObservation>,
  history: ReadonlyArray<PublicationCommand>,
  demand: DemandName,
): (typeof restartOwnerStates)[number] {
  const executed = observations.flatMap((item) =>
    item.executed ? [history[item.index]!] : [],
  )
  if (
    !executed.some((item) => item.type === `request` && item.demand === demand)
  )
    return `none`
  if (
    executed.some((item) => item.type === `release` && item.demand === demand)
  )
    return `released`
  if (executed.some((item) => item.type === `abort` && item.demand === demand))
    return `aborted`
  if (observations.at(-1)!.currentAttempts === 2) return `peer`
  return executed.some(
    (item) =>
      item.type === `settle` &&
      item.demand === demand &&
      item.scope === `current`,
  )
    ? `settled`
    : `pending`
}

/**
 * A restarted direct subscription publishes the current replacement at applied
 * acquisition settlement (ARCHITECTURE, "Cleanup, restart, and detached waiters").
 * Subscription predicates restrict membership; order and limit select a local
 * snapshot, not the order of later callback batches. The same Map diff above
 * judges these receiving paths, including a snapshot of installed rows whose
 * source events were withheld. Source event deferral is an internal controlled
 * seam; this makes no claim about a provider's delivery policy.
 */
const restartReceiverPaths = [
  `direct`,
  `filtered`,
  `ordered`,
  `snapshot`,
] as const
async function runRestartReceiver(
  input: RestartPublicationInput,
  path: (typeof restartReceiverPaths)[number],
  relation: (typeof restartRowStates)[number],
): Promise<string> {
  const gate = createDeferred<void>()
  let operations: SyncOperations | undefined
  let restarting = false
  let loads = 0
  const source = createCollection<Row, RowKey>({
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (ops) => {
        operations = ops
        ops.markReady()
        return {
          loadSubset: () => {
            loads++
            return restarting ? gate.promise : true
          },
        }
      },
    },
  })
  const shown = new Map<RowKey, Row>()
  const batches: Array<Array<PublicationChange>> = []
  const subscription = source.subscribeChanges(
    (changes) => {
      const batch = changes.map((change): PublicationChange => ({
        type: change.type,
        key: change.key,
        value: cloneRow(change.value),
        ...(change.previousValue
          ? { previousValue: cloneRow(change.previousValue) }
          : {}),
      }))
      for (const change of batch) {
        if (change.type === `delete`) shown.delete(change.key)
        else shown.set(change.key, cloneRow(change.value))
      }
      batches.push(batch)
    },
    {
      includeInitialState: false,
      ...(path === `filtered`
        ? {
            whereExpression: not(eq(new PropRef([`id`]), new Value(`b`))),
          }
        : {}),
    },
  )
  const selected = (rows: ReadonlyArray<Row>) =>
    new Map(
      rows
        .filter(({ id }) => path !== `filtered` || id !== `b`)
        .map((row) => [row.id, cloneRow(row)] as const),
    )
  const write = (rows: ReadonlyArray<Row>) => {
    if (!operations) throw new Error(`missing receiver sync run`)
    operations.begin()
    for (const row of rows)
      operations.write({ type: `insert`, value: cloneRow(row) })
    const receipt = operations.commit()
    oracleAssertion(`lifecycle publication comparison at 867`, () =>
      expect(receipt).toBe(true),
    )
  }
  const priorRows: Array<Row> = [
    ...(relation === `absent`
      ? []
      : [
          {
            id: `a` as const,
            value: input.value + (relation === `changed` ? 1 : 0),
          },
        ]),
    { id: `b`, value: input.value },
    { id: `d`, value: input.value },
  ]
  const nextRows: Array<Row> = [
    { id: `a`, value: input.value },
    { id: `b`, value: input.value + 2 },
  ]
  const failures: Array<unknown> = []
  let reached = ``
  try {
    write(priorRows)
    subscription.requestSnapshot()
    await flushPromises()
    oracleAssertion(`lifecycle publication comparison at 891`, () =>
      expect(shown).toEqual(selected(priorRows)),
    )
    const prior = new Map(shown)
    await source.cleanup()
    restarting = true
    source.startSyncImmediate()
    await flushPromises()
    oracleAssertion(`lifecycle publication comparison at 897`, () =>
      expect(loads).toBe(2),
    )
    oracleAssertion(`lifecycle publication comparison at 898`, () =>
      expect(subscription.status).toBe(`loadingSubset`),
    )
    const start = batches.length
    // A snapshot must be able to supply replacement membership independently
    // of source callbacks. The held events still publish before settlement.
    const held = path === `snapshot` ? source._deferPublication() : undefined
    write(nextRows)
    if (path === `snapshot` || path === `ordered`) {
      subscription.requestSnapshot(
        path === `ordered` ? { orderBy: valueOrderBy(), limit: 3 } : {},
      )
    }
    held?.publish()
    oracleAssertion(`lifecycle publication comparison at 910`, () =>
      expect([...source.values()].map(cloneRow)).toEqual(nextRows),
    )
    oracleAssertion(`lifecycle publication comparison at 911`, () =>
      expect(shown).toEqual(prior),
    )
    oracleAssertion(`lifecycle publication comparison at 912`, () =>
      expect(batches.slice(start)).toEqual([]),
    )
    const observedRelation = observeRestartRow(
      prior.get(`a`),
      cloneRow(source.get(`a`)!),
    )
    oracleAssertion(`lifecycle publication comparison at 917`, () =>
      expect(observedRelation).toBe(relation),
    )
    reached = `${path}:${observedRelation}`
    gate.resolve()
    await flushPromises()
    const next = selected(nextRows)
    oracleAssertion(`lifecycle publication comparison at 922`, () =>
      expect(normalizePublicationOrder(batches.slice(start))).toEqual(
        normalizePublicationOrder([publicationDiff(prior, next)]),
      ),
    )
    oracleAssertion(`lifecycle publication comparison at 925`, () =>
      expect(shown).toEqual(next),
    )
    oracleAssertion(`lifecycle publication comparison at 926`, () =>
      expect(subscription.status).toBe(`ready`),
    )
  } catch (error) {
    failures.push(error)
  } finally {
    gate.resolve()
    try {
      subscription.unsubscribe()
    } catch (error) {
      failures.push(error)
    }
    try {
      await source.cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, `receiver and cleanup failed`, {
      cause: failures[0],
    })
  return reached
}

async function runPublicationHistory(
  history: ReadonlyArray<PublicationCommand>,
  runOptions: PublicationRunOptions = {},
): Promise<Array<PublicationObservation>> {
  const check = runOptions.continueAfterMismatch ? expect.soft : expect
  const observations: Array<PublicationObservation> = []
  const lifecycle = createLifecycleModel()
  const publication: PublicationModel = {
    source: new Map(),
    visible: new Map(),
    retainedKeys: new Set(),
    batches: [],
    sentKeys: new Set(),
  }
  // The publication arbitrary draws only `a` and `b`; `c` belongs to the
  // demand-change grammar and completes the record.
  const where: Record<DemandName, Func> = {
    a: new Func(`eq`, [new PropRef([`id`]), new Value(`a`)]),
    b: new Func(`eq`, [new PropRef([`id`]), new Value(`b`)]),
    c: new Func(`eq`, [new PropRef([`id`]), new Value(`c`)]),
  }
  const demandForWhere = new Map<unknown, DemandName>([
    [where.a, `a`],
    [where.b, `b`],
  ])
  const attempts = new Map<number, RuntimeAttempt>()
  const attemptForOptions = new Map<unknown, number>()
  const unloads: Array<number> = []
  const owners: Array<RuntimeOwner> = []
  const sourceRows = new Map<number, Map<RowKey, Row>>()
  const operationsBySyncRun = new Map<number, SyncOperations>()
  const outcomes = new Map<
    number,
    { state: `resolved` } | { state: `rejected`; error: unknown }
  >()
  const outcomeObservers = new Map<number, Promise<void>>()
  let nextAttemptId = 0
  let nextOwnerId = 0
  let syncRun = -1
  let active = true
  let unsubscribed = false

  const collection = createCollection<Row, RowKey>({
    id: `generated-lifecycle-publication`,
    getKey: ({ id }) => id,
    syncMode: runOptions.withoutLoader ? `eager` : `on-demand`,
    sync: {
      sync: (operations) => {
        const ownSyncRun = ++syncRun
        operationsBySyncRun.set(ownSyncRun, operations)
        sourceRows.set(ownSyncRun, new Map())
        operations.markReady()
        if (runOptions.withoutLoader) return
        return {
          loadSubset: (options) => {
            const demand = demandForWhere.get(options.where)
            if (!demand) throw new Error(`publication load lost its demand`)
            const owner = owners.find(
              (candidate) =>
                candidate.demand === demand &&
                !candidate.aborted &&
                candidate.attemptId === undefined,
            )
            if (!owner) throw new Error(`publication load has no runtime owner`)
            const id = nextAttemptId++
            const deferred = createDeferred<void>()
            void deferred.promise.catch(() => undefined)
            if (runOptions.terminal) {
              outcomeObservers.set(
                id,
                deferred.promise.then(
                  () => {
                    outcomes.set(id, { state: `resolved` })
                  },
                  (error: unknown) => {
                    outcomes.set(id, { state: `rejected`, error })
                  },
                ),
              )
            }
            attempts.set(id, {
              id,
              ownerId: owner.id,
              demand,
              syncRunGeneration: ownSyncRun,
              operations,
              deferred,
              signal: options.signal,
              settled: false,
              current: true,
            })
            attemptForOptions.set(options, id)
            owner.attemptId = id
            return deferred.promise
          },
          unloadSubset: (options) => {
            const attemptId = attemptForOptions.get(options)
            if (attemptId === undefined) {
              throw new Error(`publication unload lost its acquisition`)
            }
            unloads.push(attemptId)
          },
        }
      },
    },
  })

  const visible = new Map<RowKey, Row>()
  const observedBatches: Array<Array<PublicationChange>> = []
  const statusEvents: TerminalPublicationSnapshot[`statusEvents`] = []
  const errorEvents: Array<unknown> = []
  const subscription = collection.subscribeChanges(
    (changes) => {
      const batch = changes.map((change): PublicationChange => {
        const key: unknown = change.key
        if (key !== `a` && key !== `b` && key !== `c` && key !== `d`) {
          throw new Error(`publication used an unknown row key`)
        }
        return {
          type: change.type,
          key,
          value: cloneRow(change.value),
          ...(change.previousValue === undefined
            ? {}
            : { previousValue: cloneRow(change.previousValue) }),
        }
      })
      for (const change of batch) {
        const id = change.key
        if (change.type === `delete`) visible.delete(id)
        else visible.set(id, { id, value: change.value.value })
      }
      observedBatches.push(batch)
    },
    { includeInitialState: false },
  )
  if (runOptions.terminal) {
    subscription.on(`status:change`, ({ previousStatus, status }) => {
      statusEvents.push({ previousStatus, status })
    })
    subscription.on(`loadSubset:error`, ({ error }) => errorEvents.push(error))
  }
  const captureTerminal = (): TerminalPublicationSnapshot => ({
    batches: clonePublicationBatches(observedBatches),
    visible: [...visible.values()].map(cloneRow),
    statusEvents: statusEvents.map((event) => ({ ...event })),
    errors: [...errorEvents],
    status: subscription.status,
    subscriberCount: collection.subscriberCount,
    attempts: attempts.size,
    unloads: [...unloads],
    syncRuns: operationsBySyncRun.size,
  })

  const writeAttempt = async (
    attempt: RuntimeAttempt,
    rowValue = attempt.id,
  ): Promise<Row | undefined> => {
    // Cancellation fences request-scoped writes at the adapter boundary.
    // Transport may settle later; it must not publish canceled snapshot rows.
    if (attempt.signal?.aborted) return
    const rows = sourceRows.get(attempt.syncRunGeneration)
    const previous = rows?.get(attempt.demand)
    const value = { id: attempt.demand, value: rowValue }
    attempt.operations.begin()
    attempt.operations.write({
      type: previous ? `update` : `insert`,
      value,
      ...(previous ? { previousValue: previous } : {}),
    })
    const receipt = attempt.operations.commit()
    if (receipt !== true) await receipt
    rows?.set(attempt.demand, value)
    return cloneRow(value)
  }

  const assertPublications = (
    command: PublicationCommand,
    commandIndex: number,
    expectedStart: number,
    observedStart: number,
  ): void => {
    const expectedBatches = publication.batches.slice(expectedStart)
    const observed = observedBatches.slice(observedStart)
    const expected = normalizePublicationOrder(expectedBatches)
    const normalizedObserved = normalizePublicationOrder(observed)
    const context = JSON.stringify({
      history,
      command,
      commandIndex,
      observed,
      expected: expectedBatches,
    })
    if (
      runOptions.mismatches &&
      JSON.stringify(normalizedObserved) !== JSON.stringify(expected)
    ) {
      const historyName = runOptions.historyName ?? JSON.stringify(history)
      runOptions.mismatches.push({
        history: historyName,
        commandIndex,
        command,
        expected: clonePublicationBatches(expectedBatches),
        observed: clonePublicationBatches(observed),
      })
      return
    }
    oracleAssertion(`lifecycle publication comparison at 1157`, () =>
      check(normalizedObserved, context).toEqual(expected),
    )
  }

  const selectRuntimeAttempt = (
    command: Extract<LifecycleCommand, { type: `settle` }>,
  ): RuntimeAttempt | undefined => {
    if (unsubscribed) return undefined
    const candidates = [...attempts.values()].filter(
      (attempt) =>
        !attempt.settled &&
        attempt.demand === command.demand &&
        attempt.current === (command.scope === `current`),
    )
    return command.age === `oldest` ? candidates[0] : candidates.at(-1)
  }

  const failures: Array<unknown> = []
  try {
    for (const [index, authored] of history.entries()) {
      const command = withFlippedZero(authored, publication)
      const priorPublicationCount = lifecycle.publications
      const phaseBefore = publicationPhase(publication, lifecycle)
      const pendingAttemptsBefore = [...attempts.values()].filter(
        ({ current, settled }) => current && !settled,
      ).length
      const observedPublicationCount = observedBatches.length
      const expectedPublicationCount = publication.batches.length
      const unloadCount = unloads.length
      const syncRunCount = operationsBySyncRun.size
      const visibleBefore = [...visible.values()].map(cloneRow)
      const writtenRows: Array<Row> = []
      let executed = false
      let sourceEffect: SourceEffect | undefined
      let settlement: `resolve` | `reject` | undefined
      const runtimeOwner =
        command.type === `request`
          ? {
              id: nextOwnerId++,
              demand: command.demand,
              controller: new AbortController(),
              aborted: false,
            }
          : command.type === `abort`
            ? owners.find(
                ({ demand, aborted }) => demand === command.demand && !aborted,
              )
            : command.type === `release`
              ? owners.find(({ demand }) => demand === command.demand)
              : undefined
      if (command.type === `request` && !unsubscribed)
        owners.push(runtimeOwner!)
      const runtimeAttempt =
        command.type === `settle` ? selectRuntimeAttempt(command) : undefined
      const effect =
        command.type === `source`
          ? ({} satisfies LifecycleEffect)
          : reduceLifecycle(lifecycle, command)

      if (command.type === `source` && active) {
        const operations = operationsBySyncRun.get(syncRun)
        const rows = sourceRows.get(syncRun)
        const previous = rows?.get(command.key)
        executed = operations !== undefined && rows !== undefined
        sourceEffect =
          command.action === `delete`
            ? previous
              ? `delete`
              : undefined
            : previous
              ? `update`
              : `insert`
        operations?.begin()
        if (command.action === `delete`) {
          operations?.write({ type: `delete`, key: command.key })
          rows?.delete(command.key)
        } else {
          const value = { id: command.key, value: command.value }
          operations?.write({
            type: previous ? `update` : `insert`,
            value,
            ...(previous ? { previousValue: previous } : {}),
          })
          rows?.set(command.key, value)
          writtenRows.push(cloneRow(value))
        }
        const receipt = operations?.commit()
        if (receipt !== true) await receipt
      } else if (command.type === `request`) {
        oracleAssertion(`lifecycle publication comparison at 1245`, () =>
          check(effect.ownerId).toBe(
            unsubscribed ? undefined : runtimeOwner?.id,
          ),
        )
        executed = runtimeOwner !== undefined && !unsubscribed
        subscription.requestSnapshot({
          where: where[command.demand],
          signal: runtimeOwner?.controller.signal,
        })
      } else if (command.type === `abort`) {
        oracleAssertion(`lifecycle publication comparison at 1252`, () =>
          check(effect.ownerId).toBe(runtimeOwner?.id),
        )
        executed = runtimeOwner !== undefined
        if (runtimeOwner) {
          runtimeOwner.aborted = true
          runtimeOwner.controller.abort()
        }
      } else if (command.type === `release`) {
        oracleAssertion(`lifecycle publication comparison at 1259`, () =>
          check(effect.ownerId).toBe(runtimeOwner?.id),
        )
        executed = runtimeOwner !== undefined
        if (runtimeOwner) {
          if (runtimeOwner.attemptId !== undefined) {
            attempts.get(runtimeOwner.attemptId)!.current = false
          }
          owners.splice(owners.indexOf(runtimeOwner), 1)
        }
        subscription.releaseSnapshot(where[command.demand])
      } else if (command.type === `settle`) {
        oracleAssertion(`lifecycle publication comparison at 1269`, () =>
          check(effect.attemptId).toBe(runtimeAttempt?.id),
        )
        executed = runtimeAttempt !== undefined
        if (runtimeAttempt) settlement = command.outcome
        if (effect.attemptId !== undefined && runtimeAttempt) {
          runtimeAttempt.settled = true
          const expected = lifecycle.attempts[
            effect.attemptId
          ] as LifecycleAttempt
          if (command.outcome === `resolve`) {
            const written = await writeAttempt(runtimeAttempt, command.value)
            if (written) writtenRows.push(written)
            runtimeAttempt.deferred.resolve()
          } else {
            runtimeAttempt.deferred.reject(expected.failure)
          }
        }
      } else if (command.type === `truncate` && active) {
        executed = true
        for (const owner of owners) {
          if (owner.attemptId !== undefined) {
            attempts.get(owner.attemptId)!.current = false
          }
          owner.attemptId = undefined
        }
        const operations = operationsBySyncRun.get(syncRun)
        operations?.begin()
        operations?.truncate()
        if (command.replacement) {
          operations?.write({
            type: `insert`,
            value: cloneRow(command.replacement),
          })
        }
        const receipt = operations?.commit()
        if (receipt !== true) await receipt
        sourceRows.get(syncRun)?.clear()
        if (command.replacement) {
          sourceRows
            .get(syncRun)
            ?.set(command.replacement.id, cloneRow(command.replacement))
        }
      } else if (command.type === `cleanup` && active) {
        executed = true
        for (const owner of owners) {
          if (owner.attemptId !== undefined) {
            attempts.get(owner.attemptId)!.current = false
          }
          owner.attemptId = undefined
        }
        await collection.cleanup()
        active = false
      } else if (command.type === `restart` && !active) {
        executed = true
        collection.startSyncImmediate()
        active = true
      } else if (command.type === `unsubscribe`) {
        executed = !unsubscribed
        for (const attempt of attempts.values()) attempt.current = false
        subscription.unsubscribe()
        unsubscribed = true
        owners.length = 0
      }

      await flushPromises()
      projectPublication(
        publication,
        lifecycle,
        command,
        effect,
        priorPublicationCount,
        runOptions.withoutLoader ?? false,
      )
      // Public retention never rewrites the independently installed source.
      // The publication model stops tracking source commands after unsubscribe;
      // its callback-silence assertions below still cover that suffix.
      if (!lifecycle.unsubscribed)
        oracleAssertion(`lifecycle publication comparison at 1345`, () =>
          check(
            [...(active ? collection.values() : [])]
              .map(cloneRow)
              .sort((left, right) => left.id.localeCompare(right.id)),
            `source state after command ${index}: ${JSON.stringify(command)}`,
          ).toEqual(
            [...publication.source.values()].sort((left, right) =>
              left.id.localeCompare(right.id),
            ),
          ),
        )
      assertPublications(
        command,
        index,
        expectedPublicationCount,
        observedPublicationCount,
      )
      oracleAssertion(`lifecycle publication comparison at 1361`, () =>
        check(
          [...visible.values()].sort((left, right) =>
            left.id.localeCompare(right.id),
          ),
          `consumer state after command ${index}: ${JSON.stringify(command)}`,
        ).toEqual(
          [...publication.visible.values()].sort((left, right) =>
            left.id.localeCompare(right.id),
          ),
        ),
      )
      observations.push({
        index,
        command: command.type,
        phaseBefore,
        pendingAttemptsBefore,
        executed,
        ...(sourceEffect ? { sourceEffect } : {}),
        ...(settlement ? { settlement } : {}),
        publications: observedBatches.length - observedPublicationCount,
        unloads: unloads.length - unloadCount,
        syncRuns: operationsBySyncRun.size - syncRunCount,
        collectionStatus: collection.status,
        visibleBefore,
        writtenRows,
        // Reach is a delivered update and the subscriber's resulting public
        // row, not merely a sign-flip command or the model's intended write.
        zeroSignWrite:
          executed &&
          command.type === `source` &&
          command.action === `upsert` &&
          visibleBefore.some(
            (before) =>
              before.id === command.key &&
              before.value === 0 &&
              visible.get(before.id)?.value === 0 &&
              !Object.is(before.value, visible.get(before.id)!.value) &&
              observedBatches
                .slice(observedPublicationCount)
                .some((batch) =>
                  batch.some(
                    (change) =>
                      change.type === `update` &&
                      change.key === before.id &&
                      Object.is(change.previousValue?.value, before.value) &&
                      Object.is(
                        change.value.value,
                        visible.get(before.id)!.value,
                      ),
                  ),
                ),
          ),
        currentAttempts: [...attempts.values()].filter(
          ({ current, signal }) => current && !signal?.aborted,
        ).length,
      })
    }
    if (runOptions.terminal) {
      const terminal = runOptions.terminal
      const pending = [...attempts.values()].filter(({ settled }) => !settled)
      oracleAssertion(`lifecycle publication comparison at 1393`, () =>
        expect(pending).toHaveLength(terminal.expectedPending),
      )
      oracleAssertion(`lifecycle publication comparison at 1394`, () =>
        expect(pending.length).toBeGreaterThan(0),
      )
      if (terminal.order === `newest-first`) pending.reverse()
      subscription.unsubscribe()
      unsubscribed = true
      const retired = captureTerminal()
      oracleAssertion(`lifecycle publication comparison at 1399`, () =>
        expect(retired.subscriberCount).toBe(0),
      )
      for (const attempt of pending) {
        oracleAssertion(`lifecycle publication comparison at 1401`, () =>
          expect(outcomes.has(attempt.id)).toBe(false),
        )
        const failure = new Error(`retired publication transport ${attempt.id}`)
        attempt.settled = true
        if (terminal.outcome === `resolve`) {
          await writeAttempt(attempt)
          attempt.deferred.resolve()
        } else {
          attempt.deferred.reject(failure)
        }
        await outcomeObservers.get(attempt.id)
        await flushPromises()
        terminal.reached.push(attempt.id)
        const outcome = outcomes.get(attempt.id)
        if (terminal.outcome === `resolve`)
          oracleAssertion(`lifecycle publication comparison at 1415`, () =>
            expect(outcome).toEqual({ state: `resolved` }),
          )
        else {
          oracleAssertion(`lifecycle publication comparison at 1417`, () =>
            expect(outcome?.state).toBe(`rejected`),
          )
          if (outcome?.state === `rejected`)
            oracleAssertion(`lifecycle publication comparison at 1418`, () =>
              expect(outcome.error).toBe(failure),
            )
        }
        assertTerminalPublication(captureTerminal(), retired)
      }
      oracleAssertion(`lifecycle publication comparison at 1422`, () =>
        expect(terminal.reached).toEqual(pending.map(({ id }) => id)),
      )
    }
  } catch (error) {
    failures.push(error)
  } finally {
    for (const attempt of attempts.values()) attempt.deferred.resolve()
    try {
      await flushPromises()
    } catch (error) {
      failures.push(error)
    }
    try {
      subscription.unsubscribe()
    } catch (error) {
      failures.push(error)
    }
    try {
      await collection.cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Publication history and cleanup failed`,
      {
        cause: failures[0],
      },
    )
  return observations
}

async function runPublicationProduct(
  scenarios: ReadonlyArray<PublicationProductCase>,
): Promise<Array<PublicationMismatch>> {
  const mismatches: Array<PublicationMismatch> = []
  const reached = new Set<string>()

  for (const scenario of scenarios) {
    const observations = await runPublicationHistory(scenario.history, {
      historyName: scenario.name,
      mismatches,
    })
    oracleAssertion(`lifecycle publication comparison at 1657`, () =>
      expect(observations).toHaveLength(scenario.history.length),
    )
    oracleAssertion(`lifecycle publication comparison at 1658`, () =>
      expect(observations[scenario.focalSourceIndex]).toMatchObject({
        command: `source`,
        phaseBefore: scenario.phase,
        executed: true,
        sourceEffect: scenario.sourceEffect,
      }),
    )
    if (scenario.settlementIndex === undefined) {
      oracleAssertion(`lifecycle publication comparison at 1665`, () =>
        expect(
          observations[scenario.pendingProbeIndex]!.pendingAttemptsBefore,
          scenario.name,
        ).toBe(1),
      )
    } else {
      const settlementIndex = scenario.settlementIndex
      oracleAssertion(`lifecycle publication comparison at 1670`, () =>
        expect(observations[settlementIndex]).toMatchObject({
          command: `settle`,
          executed: true,
          settlement: scenario.settlement,
          publications:
            scenario.settlement === `resolve` &&
            scenario.phase !== `private-failed`
              ? 1
              : 0,
        }),
      )
    }

    const suffix = observations[scenario.suffixIndex]!
    oracleAssertion(`lifecycle publication comparison at 1683`, () =>
      expect(suffix).toMatchObject({
        command: scenario.suffix,
        executed: true,
      }),
    )
    if (scenario.suffix === `release`) {
      oracleAssertion(`lifecycle publication comparison at 1688`, () =>
        expect(suffix.unloads, scenario.name).toBe(1),
      )
    } else if (scenario.suffix === `cleanup`) {
      oracleAssertion(`lifecycle publication comparison at 1690`, () =>
        expect(suffix.collectionStatus, scenario.name).toBe(`cleaned-up`),
      )
    } else if (scenario.suffix === `restart`) {
      oracleAssertion(`lifecycle publication comparison at 1692`, () =>
        expect(suffix.syncRuns, scenario.name).toBe(1),
      )
    } else {
      const ownerCount =
        scenario.phase === `private-settling` ||
        scenario.phase === `private-failed`
          ? 2
          : 1
      oracleAssertion(`lifecycle publication comparison at 1699`, () =>
        expect(suffix.unloads, scenario.name).toBe(ownerCount),
      )
    }

    oracleAssertion(`lifecycle publication comparison at 1702`, () =>
      expect(observations[scenario.postUnsubscribeProbeIndex]).toMatchObject({
        command: `source`,
        executed: true,
        publications: 0,
      }),
    )
    reached.add(scenario.name)
  }

  oracleAssertion(`lifecycle publication comparison at 1710`, () =>
    expect(reached).toEqual(new Set(scenarios.map(({ name }) => name))),
  )
  return mismatches
}

function expectNoPublicationMismatches(
  mismatches: ReadonlyArray<PublicationMismatch>,
): void {
  const summary = mismatches.map(
    ({ history, commandIndex, command, expected, observed }) => ({
      history,
      commandIndex,
      command,
      expected,
      observed,
    }),
  )
  oracleAssertion(`lifecycle publication comparison at 1726`, () =>
    expect(
      summary,
      `publication product mismatches: ${JSON.stringify(summary)}`,
    ).toEqual([]),
  )
}

let deferralHistoryId = 0

async function runDeferralCleanupHistory(
  commands: ReadonlyArray<DeferralLifecycleCommand>,
): Promise<void> {
  let operations!: SyncOperations
  let syncRuns = 0
  const collection = createCollection<Row, RowKey>({
    id: `publication-after-deferral-cleanup-${deferralHistoryId++}`,
    getKey: (row) => row.id,
    startSync: true,
    sync: {
      sync: (next) => {
        syncRuns++
        operations = next
        next.markReady()
      },
    },
  })
  const batches: Array<
    Array<
      Omit<PublicationChange, `previousValue`> & { previousValue?: Row | null }
    >
  > = []
  const handles = new Map<
    `outer` | `inner` | `current`,
    ReturnType<typeof collection._deferPublication>
  >()
  let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
  const failures: Array<unknown> = []

  try {
    for (const command of commands) {
      if (command.type === `open`) {
        handles.set(command.handle, collection._deferPublication())
      } else if (command.type === `close`) {
        const handle = handles.get(command.handle)
        if (!handle) throw new Error(`missing ${command.handle} handle`)
        handle[command.outcome]()
        if (command.handle === `current`) {
          oracleAssertion(`lifecycle publication comparison at 1772`, () =>
            expect(batches).toEqual(expectedDeferralBatches(commands)),
          )
        } else if (command.handle === `outer` && subscription) {
          oracleAssertion(`lifecycle publication comparison at 1774`, () =>
            expect(batches).toEqual([]),
          )
        }
      } else if (command.type === `write`) {
        operations.begin()
        operations.write({
          type: `insert`,
          value: { id: command.key, value: command.key.charCodeAt(0) },
        })
        operations.commit()
        if (subscription)
          oracleAssertion(`lifecycle publication comparison at 1783`, () =>
            expect(batches).toEqual([]),
          )
      } else if (command.type === `cleanup`) {
        await collection.cleanup()
        oracleAssertion(`lifecycle publication comparison at 1786`, () =>
          expect(collection.status).toBe(`cleaned-up`),
        )
      } else if (command.type === `restart`) {
        collection.startSyncImmediate()
        oracleAssertion(`lifecycle publication comparison at 1789`, () =>
          expect(collection.get(`a`)).toBeUndefined(),
        )
      } else {
        subscription = collection.subscribeChanges(
          (changes) =>
            batches.push(
              changes.map(({ type, key, value, previousValue }) => ({
                type,
                key,
                value: cloneRow(value),
                ...(previousValue === undefined ? {} : { previousValue }),
              })),
            ),
          { includeInitialState: false },
        )
      }
    }
    oracleAssertion(`lifecycle publication comparison at 1805`, () =>
      expect(syncRuns).toBe(2),
    )
  } catch (error) {
    failures.push(error)
  } finally {
    try {
      subscription?.unsubscribe()
    } catch (error) {
      failures.push(error)
    }
    try {
      await collection.cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, `Deferral history and cleanup failed`, {
      cause: failures[0],
    })
}

// The selection model: each local choice selects only the keys not yet
// selected, and records the batch that a callback consumer should observe.
// Both snapshot methods make the same choices, so `first` only changes the
// rows of the first full or explicit snapshot.
function expectedSelection(
  first: `full` | `explicit` | `one` | `none`,
  snapshotRows: ReadonlyArray<{ id: string; value: number }>,
): {
  batches: Array<Array<string>>
  selected: Set<string>
} {
  const selected = new Set<string>()
  const expectedBatches: Array<Array<string>> = []
  const firstRows =
    first === `one`
      ? snapshotRows.filter(({ id }) => id === `one`)
      : first === `none`
        ? []
        : snapshotRows
  const choose = (rows: ReadonlyArray<{ id: string; value: number }>) => {
    const batch = rows
      .filter(({ id }) => !selected.has(id))
      .map(({ id }) => `insert:${id}`)
    for (const row of rows) selected.add(row.id)
    if (batch.length > 0) expectedBatches.push(batch)
  }
  choose(firstRows)
  const orderedChoice = snapshotRows.find(({ id }) => !selected.has(id))
  choose(orderedChoice ? [orderedChoice] : [])
  const nextOrderedChoice = snapshotRows.find(({ id }) => !selected.has(id))
  choose(nextOrderedChoice ? [nextOrderedChoice] : [])
  return { batches: expectedBatches, selected }
}

// The publication check compares each command's batches, visible rows, status,
// and unloads with the model. The model predicts the publication step by
// step, and the selection model predicts which keys local snapshots select.
// Each property below names, in `owns`, what the gap report judges: which
// rows a subscription publishes to subscribers, in subscription.ts and in the
// Collection state that holds the rows, across replay, restart, and cleanup.
describe(`CollectionSubscription lifecycle publication oracle`, () => {
  // A local snapshot selects source rows for this subscriber. Selection and
  // publication are distinct: replay can hold a selection privately, while
  // every subscription mode tracks keys delivered through public callbacks.
  // For these static, distinct-ranked rows, the reference model selects the
  // requested predicate's rows, then the first unselected ordered row. A
  // callback consumer must never receive a second insert for a present key.
  const snapshotRows = [
    { id: `one`, value: 1 },
    { id: `two`, value: 2 },
    { id: `three`, value: 3 },
  ] as const
  type SnapshotRow = { id: string; value: number }
  type FirstSnapshot = `full` | `explicit` | `one` | `none`
  const selectionCases = ([undefined, false] as const)
    .flatMap((includeInitialState) =>
      ([`full`, `explicit`, `one`, `none`] as const).map((first) => ({
        includeInitialState,
        first,
        reenter: false,
      })),
    )
    .concat([
      { includeInitialState: undefined, first: `full`, reenter: true },
      { includeInitialState: false, first: `full`, reenter: true },
      { includeInitialState: undefined, first: `explicit`, reenter: true },
      { includeInitialState: false, first: `explicit`, reenter: true },
      { includeInitialState: undefined, first: `one`, reenter: true },
      { includeInitialState: false, first: `one`, reenter: true },
    ]) satisfies Array<{
    includeInitialState: undefined | false
    first: FirstSnapshot
    reenter: boolean
  }>
  async function runSelectionCase({
    includeInitialState,
    first,
    reenter,
  }: (typeof selectionCases)[number]): Promise<void> {
    // Local selections are modeled by expectedSelection; visible is the
    // independent callback consumer's row set.
    const { batches: expectedBatches, selected } = expectedSelection(
      first,
      snapshotRows,
    )

    const observedBatches: Array<Array<string>> = []
    const visible = new Set<string>()
    const invalidChanges: Array<string> = []
    const loads: Array<{ cursor?: { lastKey?: string | number } }> = []
    const collection = createCollection<SnapshotRow>({
      id: `snapshot-selection-${first}-${includeInitialState}-${reenter}`,
      getKey: ({ id }) => id,
      syncMode: `on-demand`,
      sync: {
        sync: (operations) => {
          operations.begin()
          for (const value of snapshotRows)
            operations.write({ type: `insert`, value })
          operations.commit()
          operations.markReady()
          return {
            loadSubset: (options) => {
              loads.push(options)
              return true
            },
            unloadSubset: () => {},
          }
        },
      },
    })
    const index = collection.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const orderBy = valueOrderBy()
    let inFirstCallback = false
    let nested = false
    const subscription = collection.subscribeChanges(
      (changes) => {
        const batch: Array<string> = []
        for (const change of changes) {
          batch.push(`${change.type}:${change.key}`)
          if (change.type === `insert`) {
            if (visible.has(String(change.key)))
              invalidChanges.push(`duplicate insert:${change.key}`)
            visible.add(String(change.key))
          } else if (change.type === `delete`) {
            visible.delete(String(change.key))
          }
        }
        if (batch.length > 0) observedBatches.push(batch)
        if (reenter && inFirstCallback && !nested) {
          nested = true
          subscription.requestLimitedSnapshot({
            orderBy,
            limit: 1,
            minValues: [1],
          })
        }
      },
      { includeInitialState },
    )
    subscription.setOrderByIndex(index)
    try {
      inFirstCallback = true
      if (first === `full`) subscription.requestSnapshot()
      else if (first === `explicit`) subscription.requestSnapshot({})
      else
        subscription.requestSnapshot({
          where: new Func(`eq`, [
            new PropRef([`id`]),
            new Value(first === `one` ? `one` : `missing`),
          ]),
        })
      inFirstCallback = false
      if (!reenter)
        subscription.requestLimitedSnapshot({
          orderBy,
          limit: 1,
          minValues: [1],
        })
      subscription.requestLimitedSnapshot({
        orderBy,
        limit: 1,
        minValues: [1],
      })

      // Snapshot enumeration order is not part of the key-selection law.
      oracleAssertion(`lifecycle publication comparison at 2015`, () =>
        expect(observedBatches.map((batch) => [...batch].sort())).toEqual(
          expectedBatches.map((batch) => [...batch].sort()),
        ),
      )
      oracleAssertion(`lifecycle publication comparison at 2018`, () =>
        expect(invalidChanges).toEqual([]),
      )
      oracleAssertion(`lifecycle publication comparison at 2019`, () =>
        expect([...visible].sort()).toEqual([...selected].sort()),
      )
      // Local selections do not certify a provider prefix. Without an
      // explicit offset, the adapter request begins at the source prefix
      // and carries no key-based cursor hint, including after a full read.
      oracleAssertion(`lifecycle publication comparison at 2023`, () =>
        expect(loads.at(-1)).toMatchObject({ offset: 0 }),
      )
      oracleAssertion(`lifecycle publication comparison at 2024`, () =>
        expect(loads.at(-1)?.cursor?.lastKey).toBeUndefined(),
      )
    } finally {
      subscription.unsubscribe()
      await collection.cleanup()
    }
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-selection`,
    law: {
      statement: `Across a local snapshot and later ordered snapshots, a callback consumer receives each locally selected key once, the independent selection model predicts the selected keys and batches, and the adapter request starts at the source prefix without a key cursor.`,
      authority: `Collection.subscribeChanges and requestSnapshot / requestLimitedSnapshot, as the local-selection paragraph above states.`,
      limits: `The 14 enumerated first-snapshot, includeInitialState, and re-entry cases over three static distinct-ranked rows.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: selectionCases,
    label: ({ includeInitialState, first, reenter }) =>
      `selects each local key once across ${first} then ordered, includeInitialState=${includeInitialState}, reenter=${reenter}`,
    ...subscriptionComparison<(typeof selectionCases)[number]>(
      `subscription-lifecycle.publication-selection`,
      runSelectionCase,
    ),
    check: forwardAssertionJudgment,
  })
  oracleProperty({
    id: `subscription-lifecycle.publication-deferral-cleanup`,
    law: {
      statement: `After each bounded deferral cleanup history, independent source batches publish exactly as the deferral model predicts.`,
      authority: `The deferral cleanup law in the opening contract above and the shared lifecycle grammar's deferral histories.`,
      limits: `The 32 bounded deferral cleanup histories.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: deferralCleanupHistories,
    label: ({ name }) =>
      `publishes independent batches after deferral cleanup: ${name}`,
    ...subscriptionComparison<(typeof deferralCleanupHistories)[number]>(
      `subscription-lifecycle.publication-deferral-cleanup`,
      ({ commands }) => runDeferralCleanupHistory(commands),
    ),
    check: forwardAssertionJudgment,
  })
  const retiredTransportCases = (
    [`initial`, `replay`, `restart`] as const
  ).flatMap((phase) =>
    [1, 2].flatMap((demandCount) =>
      ([`resolve`, `reject`] as const).flatMap((outcome) =>
        ([`oldest-first`, `newest-first`] as const).map((order) => ({
          phase,
          demandCount,
          outcome,
          order,
        })),
      ),
    ),
  )
  async function runRetiredTransportCase({
    phase,
    demandCount,
    outcome,
    order,
  }: (typeof retiredTransportCases)[number]): Promise<void> {
    const history: Array<PublicationCommand> = [
      { type: `source`, key: `c`, action: `upsert`, value: 42 },
      { type: `request`, demand: `a` },
      ...(demandCount === 2
        ? [{ type: `request` as const, demand: `b` as const }]
        : []),
      ...(phase === `replay`
        ? [{ type: `truncate` as const }]
        : phase === `restart`
          ? [{ type: `cleanup` as const }, { type: `restart` as const }]
          : []),
    ]
    const reached: Array<number> = []
    await runPublicationHistory(history, {
      terminal: {
        order,
        outcome,
        expectedPending: demandCount * (phase === `initial` ? 1 : 2),
        reached,
      },
    })
    oracleAssertion(`lifecycle publication comparison at 2083`, () =>
      expect(new Set(reached).size).toBe(
        demandCount * (phase === `initial` ? 1 : 2),
      ),
    )
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-retired-transports`,
    law: {
      statement: `Settling a retired transport, in either order and with either outcome, publishes nothing to the subscriber and reaches every pending attempt, as the publication model predicts.`,
      authority: `Collection.subscribeChanges and the terminal-publication law of the lifecycle/publication contract above.`,
      limits: `The 24 enumerated phase, demand-count, outcome, and settlement-order cases.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: retiredTransportCases,
    label: (row) =>
      `observes retired transports without subscriber activity: ${JSON.stringify(row)}`,
    ...subscriptionComparison<(typeof retiredTransportCases)[number]>(
      `subscription-lifecycle.publication-retired-transports`,
      runRetiredTransportCase,
    ),
    check: forwardAssertionJudgment,
  })
  const rawResetCases = (
    [`none`, `retained`, `refreshed`, `new`] as const
  ).flatMap((baseline) =>
    ([`delete`, `empty`, `same`, `other`] as const).map((reset) => ({
      baseline,
      reset,
    })),
  )
  async function runRawResetCase({
    baseline,
    reset,
  }: (typeof rawResetCases)[number]): Promise<void> {
    await runPublicationHistory([
      ...(baseline === `retained` || baseline === `refreshed`
        ? [{ type: `source`, key: `d`, action: `upsert`, value: 0 } as const]
        : []),
      { type: `request`, demand: `a` },
      { type: `cleanup` },
      { type: `restart` },
      { type: `source`, key: `a`, action: `upsert`, value: 5 },
      { type: `release`, demand: `a` },
      ...(baseline === `refreshed` || baseline === `new`
        ? [{ type: `source`, key: `d`, action: `upsert`, value: 0 } as const]
        : []),
      reset === `delete`
        ? { type: `source`, key: `a`, action: `delete`, value: 0 }
        : {
            type: `truncate`,
            ...(reset === `same`
              ? { replacement: { id: `a`, value: 5 } as const }
              : reset === `other`
                ? { replacement: { id: `c`, value: 6 } as const }
                : {}),
          },
      { type: `unsubscribe` },
    ])
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-raw-reset`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The 16 enumerated baseline and reset cases after a cleanup and restart.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: rawResetCases,
    label: ({ baseline, reset }) =>
      `distinguishes raw source resets from retained replacements: ${baseline}/${reset}`,
    ...subscriptionComparison<(typeof rawResetCases)[number]>(
      `subscription-lifecycle.publication-raw-reset`,
      runRawResetCase,
    ),
    check: forwardAssertionJudgment,
  })
  // The finite row-publication product, run in its four control slices and
  // its three replacement families. Each history replays its scenarios through
  // runPublicationProduct and the shared publication comparison.
  const publicationProductHistories = [
    ...publicationControlSlices.map(({ name, scenarios }) => ({
      name: `matches row publications for lifecycle control cells ${name}`,
      scenarios,
    })),
    {
      name: `preserves independent source work when a successful replay publishes`,
      scenarios: successfulReplacementCases,
    },
    {
      name: `publishes complete replacement batches regardless of independent key order`,
      scenarios: replacementOrderingCases,
    },
    {
      name: `retires incomplete or failed replacement without changing independent public rows`,
      scenarios: replacementRetirementCases,
    },
  ] satisfies Array<{
    name: string
    scenarios: ReadonlyArray<PublicationProductCase>
  }>
  oracleProperty({
    id: `subscription-lifecycle.publication-product`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The 288-cell publication phase, source effect, settlement, suffix, and prior-row product, in four control slices and three replacement families.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: publicationProductHistories,
    label: ({ name }) => name,
    ...subscriptionComparison<(typeof publicationProductHistories)[number]>(
      `subscription-lifecycle.publication-product`,
      async ({ scenarios }) => {
        expectNoPublicationMismatches(await runPublicationProduct(scenarios))
      },
    ),
    check: forwardAssertionJudgment,
  })
  // Releasing the final owner retires a replay that has not failed; it
  // publishes the rows it holds, so none of these rows stays stale.
  const staleRowHistories = [
    [
      `a value written during the replay`,
      [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        { type: `truncate` },
        { type: `abort`, demand: `a` },
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `release`, demand: `a` },
        { type: `request`, demand: `a` },
      ],
    ],
    [
      `a value written again after the replay retired`,
      [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        { type: `truncate` },
        { type: `abort`, demand: `a` },
        { type: `source`, key: `a`, action: `upsert`, value: 2 },
        { type: `release`, demand: `a` },
        { type: `source`, key: `a`, action: `upsert`, value: 2 },
      ],
    ],
    [
      `a row no demand names`,
      [
        { type: `source`, key: `c`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        { type: `truncate` },
        { type: `abort`, demand: `a` },
        { type: `source`, key: `c`, action: `upsert`, value: 2 },
        { type: `release`, demand: `a` },
      ],
    ],
    [
      `a row deleted during the replay`,
      [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        { type: `truncate` },
        { type: `abort`, demand: `a` },
        { type: `source`, key: `a`, action: `delete`, value: 0 },
        { type: `release`, demand: `a` },
        { type: `request`, demand: `a` },
      ],
    ],
    [
      `a row retained by a failed replay and deleted before the next one`,
      [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `a`, action: `delete`, value: 0 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `a` },
        { type: `request`, demand: `b` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `release`, demand: `b` },
      ],
    ],
    [
      `an undemanded row retained by a failed replay and deleted before the next one`,
      [
        { type: `source`, key: `c`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `c`, action: `delete`, value: 0 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `a` },
        { type: `request`, demand: `b` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `release`, demand: `b` },
      ],
    ],
  ] as Array<[string, Array<PublicationCommand>]>
  const emptyResetCases = [false, true].flatMap((restart) =>
    [false, true].map((canceledOwner) => ({ restart, canceledOwner })),
  )
  async function runEmptyResetCase({
    restart,
    canceledOwner,
  }: (typeof emptyResetCases)[number]): Promise<void> {
    await runPublicationHistory([
      { type: `source`, key: `a`, action: `upsert`, value: 0 },
      ...(restart
        ? [{ type: `cleanup` } as const, { type: `restart` } as const]
        : []),
      ...(canceledOwner
        ? [
            { type: `request`, demand: `b` } as const,
            { type: `abort`, demand: `b` } as const,
          ]
        : []),
      { type: `truncate` },
      { type: `truncate` },
      { type: `request`, demand: `a` },
      {
        type: `settle`,
        demand: `a`,
        scope: `current`,
        age: `oldest`,
        outcome: `resolve`,
      },
      { type: `release`, demand: `a` },
      { type: `release`, demand: `b` },
      { type: `unsubscribe` },
    ])
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-empty-reset`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The 4 enumerated restart and canceled-owner cases around a repeated authoritative empty truncate.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: emptyResetCases,
    label: (row) =>
      `publishes an authoritative empty reset: ${JSON.stringify(row)}`,
    ...subscriptionComparison<(typeof emptyResetCases)[number]>(
      `subscription-lifecycle.publication-empty-reset`,
      runEmptyResetCase,
    ),
    check: forwardAssertionJudgment,
  })
  const retainedReplacementCases = [false, true].flatMap((canceledOwner) =>
    (
      [
        { id: `a`, value: 0 },
        { id: `a`, value: 1 },
        { id: `c`, value: 2 },
      ] satisfies Array<Row>
    ).map((replacement) => ({ canceledOwner, replacement })),
  )
  async function runRetainedReplacementCase({
    canceledOwner,
    replacement,
  }: (typeof retainedReplacementCases)[number]): Promise<void> {
    await runPublicationHistory([
      { type: `source`, key: `a`, action: `upsert`, value: 0 },
      { type: `cleanup` },
      { type: `restart` },
      ...(canceledOwner
        ? [
            { type: `request`, demand: `b` } as const,
            { type: `abort`, demand: `b` } as const,
          ]
        : []),
      { type: `truncate`, replacement },
      { type: `source`, key: replacement.id, action: `upsert`, value: 3 },
      { type: `release`, demand: `b` },
      { type: `unsubscribe` },
    ])
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-retained-replacement`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The 6 enumerated canceled-owner and replacement-row cases after a cleanup and restart.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: retainedReplacementCases,
    label: (row) =>
      `installs a retained-row replacement atomically: ${JSON.stringify(row)}`,
    ...subscriptionComparison<(typeof retainedReplacementCases)[number]>(
      `subscription-lifecycle.publication-retained-replacement`,
      runRetainedReplacementCase,
    ),
    check: forwardAssertionJudgment,
  })
  const eagerRestartReplacements = [
    undefined,
    { id: `a`, value: 0 },
    { id: `a`, value: 1 },
    { id: `c`, value: 2 },
  ] satisfies Array<Row | undefined>
  async function runEagerRestartCase(
    replacement: (typeof eagerRestartReplacements)[number],
  ): Promise<void> {
    await runPublicationHistory(
      [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `cleanup` },
        { type: `restart` },
        { type: `truncate`, replacement },
        { type: `source`, key: `a`, action: `upsert`, value: 3 },
        { type: `unsubscribe` },
      ],
      { withoutLoader: true },
    )
  }
  oracleProperty({
    id: `subscription-lifecycle.publication-eager-restart`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The 4 enumerated truncate replacements of an eager restart without a loader.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: eagerRestartReplacements,
    label: (replacement) =>
      `publishes eager restart before a later source reset: ${JSON.stringify(replacement)}`,
    ...subscriptionComparison<(typeof eagerRestartReplacements)[number]>(
      `subscription-lifecycle.publication-eager-restart`,
      runEagerRestartCase,
    ),
    check: forwardAssertionJudgment,
  })
  // Named regressions and the canonical green and stale-row histories. The
  // publication command grammar draws its histories through `chain`, so it
  // cannot take these back as fixed histories; each one replays through the
  // same driver and comparison as the generated publication-history campaign.
  const publicationFixedHistories: Array<{
    name: string
    commands: ReadonlyArray<PublicationCommand>
    options?: { continueAfterMismatch: boolean }
  }> = [
    {
      name: `keeps raw source updates after retiring the final replay owner`,
      commands: [
        { type: `cleanup` },
        { type: `release`, demand: `b` },
        { type: `request`, demand: `b` },
        { type: `restart` },
        { type: `source`, key: `d`, action: `upsert`, value: 0 },
        { type: `abort`, demand: `b` },
        { type: `release`, demand: `b` },
        { type: `abort`, demand: `b` },
        { type: `source`, key: `d`, action: `upsert`, value: 4 },
        { type: `release`, demand: `b` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
    },
    {
      name: `keeps raw truncate deletes after retiring the final replay owner`,
      commands: [
        {
          type: `settle`,
          demand: `a`,
          scope: `obsolete`,
          age: `oldest`,
          outcome: `reject`,
        },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `request`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `source`, key: `a`, action: `upsert`, value: 5 },
        { type: `release`, demand: `a` },
        { type: `restart` },
        { type: `truncate` },
      ],
    },
    {
      name: `records requested snapshot rows before a canceled reset`,
      commands: [
        { type: `request`, demand: `b` },
        { type: `truncate` },
        { type: `source`, key: `b`, action: `upsert`, value: 0 },
        { type: `release`, demand: `b` },
        { type: `request`, demand: `b` },
        { type: `restart` },
        { type: `abort`, demand: `a` },
        { type: `abort`, demand: `b` },
        { type: `restart` },
        { type: `truncate` },
        { type: `restart` },
        { type: `unsubscribe` },
        { type: `release`, demand: `b` },
      ],
    },
    {
      name: `does not invent a publication for an unchanged private row`,
      commands: [
        { type: `request`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `source`, key: `a`, action: `upsert`, value: 5 },
        { type: `release`, demand: `a` },
        { type: `source`, key: `a`, action: `upsert`, value: 5 },
        { type: `unsubscribe` },
      ],
    },
    {
      name: `reconciles a repeated reset after the last replay owner aborts`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `request`, demand: `a` },
        { type: `truncate` },
        { type: `abort`, demand: `a` },
        { type: `truncate` },
        {
          type: `settle`,
          demand: `a`,
          scope: `obsolete`,
          age: `newest`,
          outcome: `resolve`,
        },
        { type: `cleanup` },
      ],
    },
    {
      name: `keeps independent source rows when a replay settles after redundant restart calls`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `truncate` },
        { type: `source`, key: `b`, action: `upsert`, value: 1 },
        { type: `restart` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `newest`,
          outcome: `reject`,
        },
        { type: `restart` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `request`, demand: `b` },
        { type: `cleanup` },
      ],
    },
    {
      name: `suppresses canceled source writes when a released acquisition settles`,
      commands: [
        { type: `request`, demand: `a` },
        { type: `request`, demand: `b` },
        { type: `release`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `obsolete`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `b` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    {
      name: `publishes an authoritative truncate after the final demand is released`,
      commands: [
        { type: `request`, demand: `b` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `b` },
        { type: `truncate` },
        { type: `unsubscribe` },
      ],
    },
    {
      name: `publishes independent source changes with a successful replay`,
      commands: [
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `b`, action: `upsert`, value: 50 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    {
      name: `does not republish a row already delivered by a live change`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `request`, demand: `b` },
        { type: `source`, key: `b`, action: `upsert`, value: 1 },
        { type: `request`, demand: `b` },
        { type: `release`, demand: `b` },
        { type: `release`, demand: `b` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    {
      name: `suppresses canceled source writes when an aborted acquisition settles`,
      commands: [
        { type: `request`, demand: `a` },
        { type: `abort`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    {
      name: `keeps later source changes private after a failed replay`,
      commands: [
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `source`, key: `b`, action: `upsert`, value: 51 },
      ],
    },
    // Law 9: a failed replay stays private until an authoritative replay
    // succeeds, even after its failed owner is released and nothing remains.
    {
      name: `keeps a failed replay private when its final owner releases`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `a`, action: `upsert`, value: 5 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `a` },
      ],
    },
    {
      name: `retires failed private replacement rows when its final owner releases`,
      commands: [
        { type: `source`, key: `b`, action: `upsert`, value: 7 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `b`, action: `upsert`, value: 51 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `a` },
        { type: `source`, key: `b`, action: `upsert`, value: 8 },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    // The history above with zeros: the failed replay retains b as -0, and the
    // later source write of 0 must reconcile as an update, since -0 and 0 are
    // distinct row values (maintainer decision, 2026-10-29).
    {
      name: `reconciles a retained -0 row with a later source write of 0`,
      commands: [
        { type: `source`, key: `b`, action: `upsert`, value: -0 },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `truncate` },
        { type: `source`, key: `b`, action: `upsert`, value: 51 },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `a` },
        { type: `source`, key: `b`, action: `upsert`, value: 0 },
        { type: `cleanup` },
        { type: `restart` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    {
      name: `does not delete an independent public row when releasing a restarted demand`,
      commands: [
        { type: `source`, key: `b`, action: `upsert`, value: 0 },
        { type: `request`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `release`, demand: `a` },
        { type: `unsubscribe` },
        { type: `source`, key: `b`, action: `upsert`, value: 1 },
      ],
      options: { continueAfterMismatch: true },
    },
    // Seed 2018803696, path 65:10:2:10:13:12:12:0:0:0. A canceled-only
    // truncate does not discharge the earlier replay's publication wait.
    {
      name: `keeps a restarted snapshot private while canceled replay work settles`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `cleanup` },
        { type: `request`, demand: `b` },
        { type: `restart` },
        { type: `abort`, demand: `b` },
        { type: `truncate` },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        {
          type: `settle`,
          demand: `b`,
          scope: `obsolete`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `a` },
        { type: `release`, demand: `b` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    // Seed 2018803696, path 65:29:0:0:0 exposed the model's missing retained-row
    // deletion: an authoritative empty reset is not limited to resident rows.
    {
      name: `matches retained rows across an empty restart and canceled-only truncates`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `release`, demand: `a` },
        { type: `cleanup` },
        { type: `restart` },
        { type: `request`, demand: `b` },
        { type: `restart` },
        { type: `abort`, demand: `b` },
        { type: `abort`, demand: `b` },
        { type: `truncate` },
        { type: `truncate` },
        { type: `request`, demand: `b` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        {
          type: `settle`,
          demand: `b`,
          scope: `obsolete`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `b` },
        { type: `release`, demand: `b` },
        { type: `unsubscribe` },
      ],
      options: { continueAfterMismatch: true },
    },
    // Seed 1657005, path 164:18 after removing the visible-row request omission.
    {
      name: `resets retained rows after no-op cleanup and release commands`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `cleanup` },
        { type: `cleanup` },
        { type: `release`, demand: `b` },
        { type: `restart` },
        { type: `truncate` },
        { type: `request`, demand: `a` },
        { type: `release`, demand: `a` },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `a` },
        { type: `unsubscribe` },
      ],
    },
    // Seed 333468655, path 59:13:0:0:0.
    {
      name: `resets retained rows after the last replay owner retires`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `request`, demand: `b` },
        { type: `truncate` },
        { type: `release`, demand: `b` },
        { type: `truncate` },
        { type: `release`, demand: `a` },
        { type: `truncate` },
        { type: `request`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `release`, demand: `a` },
        { type: `unsubscribe` },
      ],
    },
    // Seed 1337491191, path 591:20:1:8:8:8:7:7.
    {
      name: `does not restore source rows when the final replay owner retires`,
      commands: [
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `restart` },
        { type: `truncate` },
        { type: `source`, key: `a`, action: `upsert`, value: 0 },
        { type: `request`, demand: `b` },
        { type: `truncate` },
        { type: `release`, demand: `b` },
        { type: `source`, key: `a`, action: `delete`, value: 0 },
        { type: `source`, key: `a`, action: `upsert`, value: 1 },
        { type: `unsubscribe` },
      ],
    },
    // Original generated failure: seed -1439698414, path 1:22.
    {
      name: `keeps an equal row restored by the restarted acquisition`,
      commands: [
        { type: `source`, key: `b`, action: `upsert`, value: 1 },
        { type: `request`, demand: `b` },
        { type: `cleanup` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `resolve`,
        },
        { type: `restart` },
        {
          type: `settle`,
          demand: `b`,
          scope: `current`,
          age: `newest`,
          outcome: `resolve`,
        },
        { type: `abort`, demand: `a` },
        {
          type: `settle`,
          demand: `a`,
          scope: `current`,
          age: `oldest`,
          outcome: `reject`,
        },
        { type: `release`, demand: `b` },
      ],
    },
    ...greenLifecycleHistories.map((commands, index) => ({
      name: `maps every canonical green lifecycle history to public rows: ${index}`,
      commands,
    })),
    ...staleRowHistories.map(([name, commands]) => ({
      name: `leaves no stale row after a retired replay: ${name}`,
      commands,
    })),
  ]
  oracleProperty({
    id: `subscription-lifecycle.publication-fixed`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `Named regressions and canonical histories that the generated publication command grammar cannot take back; each is replayed through the same driver and comparison.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: publicationFixedHistories,
    label: ({ name }) => name,
    ...subscriptionComparison<(typeof publicationFixedHistories)[number]>(
      `subscription-lifecycle.publication-fixed`,
      async ({ commands, options }) => {
        await runPublicationHistory(commands, options)
      },
    ),
    check: forwardAssertionJudgment,
  })

  const { multiplier } = readOracleRunConfig()
  const restartProperty = `subscription-lifecycle.restart-publication`
  const restartStates = [
    ...restartScenarios.map(({ state }) => state),
    ...restartReceiverPaths.flatMap((path) =>
      restartRowStates.map((row) => `${path}:${row}`),
    ),
  ]
  const restartCounts = new Map(restartStates.map((state) => [state, 0]))
  let countingRestartCampaign = false
  beforeEach(({ task }) => {
    countingRestartCampaign =
      task.suite?.name === restartProperty &&
      isGeneratedOracleCampaign(task.name)
    if (countingRestartCampaign)
      for (const state of restartStates) restartCounts.set(state, 0)
  })
  afterEach(({ task }) => {
    if (
      !countingRestartCampaign ||
      task.result?.errors?.length ||
      oracleReplayRequested()
    )
      return
    // Every original delivery and receiver cell still needs twelve histories
    // per campaign. Only their registration is shared.
    oracleAssertion(`lifecycle publication comparison at 2924`, () =>
      expect(
        [...restartCounts].filter(([, count]) => count < 12 * multiplier),
      ).toEqual([]),
    )
    process.stdout.write(
      `${restartProperty} ${task.name} census ${JSON.stringify(Object.fromEntries(restartCounts))}\n`,
    )
  })
  const checkRestartPublication = async (
    input: RestartPublicationInput,
  ): Promise<void> => {
    for (const delivery of restartDeliveries) {
      for (const scenario of restartScenarios.filter(
        (item) => item.delivery === delivery,
      )) {
        const { history, target, cleanupIndex, restartIndex, focalIndex } =
          restartPublicationHistory(input, scenario)
        const observations = await runPublicationHistory(history)
        oracleAssertion(`lifecycle publication comparison at 2938`, () =>
          expect(observations[restartIndex]?.executed).toBe(true),
        )
        oracleAssertion(`lifecycle publication comparison at 2939`, () =>
          expect(observations[restartIndex]?.syncRuns).toBe(1),
        )
        const focal = observations[focalIndex]!
        const prior = observations[cleanupIndex]!.visibleBefore.find(
          ({ id }) => id === target,
        )
        const written = focal.writtenRows.find(({ id }) => id === target)
        const current = observations.find((item) => {
          const command = history[item.index]
          return (
            item.index > restartIndex &&
            command?.type === `settle` &&
            command.scope === `current`
          )
        })!
        const actualOwner = observeRestartOwner(
          observations.slice(0, cleanupIndex),
          history,
          input.demand,
        )
        oracleAssertion(`lifecycle publication comparison at 2958`, () =>
          expect(actualOwner).toBe(scenario.owner),
        )
        const actualOutcome = current.settlement ?? `noop`
        // Failed acquisitions write nothing. Observe the row relation on
        // their authoritative retry, after proving the actual rejection.
        const delivered =
          written ??
          (actualOutcome === `reject`
            ? observations
                .slice(focalIndex + 1)
                .flatMap((item) => item.writtenRows)
                .find(({ id }) => id === target)
            : undefined)
        const actualRow = observeRestartRow(prior, delivered)
        oracleAssertion(`lifecycle publication comparison at 2971`, () =>
          expect(actualOutcome).toBe(scenario.outcome),
        )
        oracleAssertion(`lifecycle publication comparison at 2972`, () =>
          expect(actualRow).toBe(scenario.row),
        )
        const live =
          scenario.owner === `pending` ||
          scenario.owner === `settled` ||
          scenario.owner === `peer`
        oracleAssertion(`lifecycle publication comparison at 2977`, () =>
          expect(observations[restartIndex]!.currentAttempts).toBe(
            live ? (scenario.owner === `peer` ? 2 : 1) : 0,
          ),
        )
        if (countingRestartCampaign) {
          const state = `${delivery}:${actualOwner}:${actualRow}:${actualOutcome}`
          restartCounts.set(state, restartCounts.get(state)! + 1)
        }
      }
    }
    for (const path of restartReceiverPaths) {
      for (const row of restartRowStates) {
        const state = await runRestartReceiver(input, path, row)
        if (countingRestartCampaign)
          restartCounts.set(state, restartCounts.get(state)! + 1)
      }
    }
  }
  oracleProperty({
    id: `subscription-lifecycle.restart-publication`,
    law: {
      statement: `Restarted row publication follows prior row equality, logical owner state, and authoritative acquisition outcome at every existing receiving path.`,
      authority: `The lifecycle/publication contract above and the existing independent restart observation relation.`,
      limits: `The unchanged finite owner/row/outcome product, acquisition and source delivery, and the three controlled receiving paths.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: {
      arbitrary: restartPublicationInputArbitrary,
      runs: 12,
      fixedSeeds: [2310],
    },
    ...subscriptionComparison(restartProperty, checkRestartPublication),
    check: forwardAssertionJudgment,
    // Two delivery campaigns and four receiver campaigns previously each
    // had a 120-second deadline; preserve their total allowance when grouped.
    timeout: 720_000,
  })
  const zeroSignState = `zero-sign source write`
  const zeroSignReachLaw = `Each constructed sign-flip prefix delivers an update and changes the subscriber's public zero sign.`
  const requiredZeroSign = new WeakSet<Array<PublicationCommand>>()
  const observedZeroSign = new WeakSet<Array<PublicationCommand>>()
  // Preserve the standalone census's seed, budget, history order and signed
  // zeros as fixed histories of the same independent publication judgment.
  const fixedPublicationHistories = fc
    .sample(
      publicationCommandHistoryArbitrary,
      oracleFixedSeed(1_657_005, { numRuns: 60 * multiplier }),
    )
    .map((history, index) => ({
      name: `fixed zero-sign census/${index}`,
      history,
    }))
  // Fresh prefixes vary their key and zero direction with the sampled source
  // mutation, retaining every lifecycle command and up to three suffix writes.
  // The total stays within the grammar's five source writes. Both prefix
  // writes happen before a suffix can retire the initially active source.
  const zeroSignConstructions = Array.from({ length: 5 }, (_, index) => ({
    name: `${zeroSignState}/${index}`,
    enters: [zeroSignState],
    build(sample: Array<PublicationCommand>): Array<PublicationCommand> {
      const source = sample.find((command) => command.type === `source`)!
      const value = source.value % 2 === 0 ? 0 : -0
      let retainedWrites = 0
      const suffix = sample.filter(
        ({ type }) => type !== `source` || ++retainedWrites <= 3,
      )
      const history: Array<PublicationCommand> = [
        { type: `source`, action: `upsert`, key: source.key, value },
        {
          type: `source`,
          action: `upsert`,
          key: source.key,
          value: Object.is(value, -0) ? 0 : -0,
        },
        ...suffix,
      ]
      requiredZeroSign.add(history)
      return history
    },
  }))
  const publicationHistoryComparison = subscriptionComparison<
    Array<PublicationCommand>
  >(`subscription-lifecycle.publication-history`, async (history) => {
    observedZeroSign.delete(history)
    const observations = await runPublicationHistory(history)
    if (observations.some(({ zeroSignWrite }) => zeroSignWrite))
      observedZeroSign.add(history)
  })
  oracleProperty({
    id: `subscription-lifecycle.publication-history`,
    law: {
      statement: `Each command publishes the exact coherent callback batches and public rows predicted by the independent publication model.`,
      authority: `Collection.subscribeChanges, public Collection lifecycle, and the shared lifecycle grammar as stated above.`,
      limits: `The unchanged controlled source-write/lifecycle command grammar; live-query includes and real-provider behavior remain outside this owner.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/state.ts`],
    histories: {
      arbitrary: shrinkablePublicationHistoryArbitrary,
      runs: 60,
      fixedSeeds: [1_657_005],
      fixed: fixedPublicationHistories,
      states: [zeroSignState],
      constructed: zeroSignConstructions,
    },
    ...publicationHistoryComparison,
    async driver(plan, observe) {
      await publicationHistoryComparison.driver(plan, observe)
      if (observedZeroSign.has(plan.history)) observe(`reach`, zeroSignState)
    },
    check(plan, trace, judgment) {
      if (judgment.kind === `violation`) return judgment
      if (
        requiredZeroSign.has(plan.history) &&
        !trace.some(
          ({ checkpoint, value }) =>
            checkpoint === `reach` && value === zeroSignState,
        )
      )
        return violation(
          `zero-sign publication reach`,
          `The constructed history did not deliver its public sign-only update.`,
          zeroSignReachLaw,
        )
      return judgment
    },
    calibrations: zeroSignConstructions.map(({ name }) => ({
      name: `${name}: rejects missing zero-sign reach`,
      law: zeroSignReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    timeout: 120_000,
  })
})

/**
 * An ordered local snapshot uses an eligible single-field index without a
 * source scan. `optimizedOnly` returns no snapshot when no eligible index
 * exists; an ordinary read instead filters, sorts, and limits the local rows.
 * Automatic indexing must make the same eligible field read available as an
 * explicit index. Two order terms and computed expressions keep their full
 * ordering semantics rather than borrowing the first field's index order.
 *
 * This is the local ordered-selection boundary owned by this publication
 * oracle. It does not establish provider pagination, ties in later callback
 * batches, or work inside index construction. The model sorts authored rows
 * independently. The driver observes the public snapshot twice: first with
 * optimizedOnly, then with fallback allowed, counting source enumeration only
 * for the second read, after any automatic index has been built.
 * A custom index also consumes the documented boolean filter strictly. The
 * built-in index accepts an undefined filter result as true, which alone
 * cannot establish that core supplies the promised boolean callback.
 */
const localOrderShapes = [
  `automatic field index`,
  `explicit field index`,
  `explicit boolean-filter index`,
  `missing field index`,
  `two order terms`,
  `computed order`,
  `named empty field`,
] as const
type LocalOrderHistory = {
  shape: (typeof localOrderShapes)[number]
  base: number
  descending: boolean
  filtered: boolean
  limit: number | undefined
}
type LocalOrderRow = {
  id: string
  rank: number
  secondary: number
  enabled: boolean
  '': number
}
const localOrderRows = ({ base }: LocalOrderHistory): Array<LocalOrderRow> =>
  [4, 1, 5, 0, 3, 2].map((rank) => ({
    id: `row-${rank}`,
    rank: base + rank,
    secondary: rank % 2,
    enabled: rank !== 1 && rank !== 4,
    '': base + rank,
  }))
const localOrderLaw = `Local ordered snapshots preserve filtering, complete order and limit, use an eligible field index without enumerating the source, and return no optimized-only snapshot when no eligible index exists.`
const localOrderReachLaw = `Each generated local-order construction reaches its selected snapshot path.`
const requiredLocalOrderShape = new WeakMap<
  LocalOrderHistory,
  LocalOrderHistory[`shape`]
>()
const localOrderConstructions = localOrderShapes.map((shape) => ({
  name: shape,
  enters: [shape],
  build(sample: LocalOrderHistory) {
    const history = {
      ...sample,
      shape,
      // Two selected rows with tied primary values distinguish complete
      // ordering from a reader that uses only its first index.
      ...(shape === `two order terms` ? { limit: 2 } : {}),
      ...(shape === `explicit boolean-filter index`
        ? { descending: false, filtered: false, limit: 2 }
        : {}),
    }
    requiredLocalOrderShape.set(history, shape)
    return history
  },
}))

oracleProperty({
  id: `subscription-lifecycle.local-ordered-index`,
  law: {
    statement: localOrderLaw,
    authority: `Collection.currentStateAsChanges, CurrentStateAsChangesOptions.optimizedOnly, and IndexReader.takeFromStart's boolean filter callback; ARCHITECTURE.md, Ordered requests, continuation, and recovery and law 12.`,
    limits: `Six static finite numeric rows, one optional boolean filter, ascending or descending order, and a local limit. Scan counts exclude source startup and automatic index construction. Provider and framework behavior remain outside this owner.`,
  },
  owns: [`src/collection/change-events.ts#getOrderedKeys`],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...localOrderShapes),
      base: fc.integer({ min: -100, max: 100 }),
      descending: fc.boolean(),
      filtered: fc.boolean(),
      limit: fc.option(fc.integer({ min: 0, max: 7 }), { nil: undefined }),
    }),
    runs: 24,
    fixedSeeds: [20261201],
    states: localOrderShapes,
    constructed: localOrderConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredShape: requiredLocalOrderShape.get(history) ?? history.shape,
  }),
  model(history) {
    const indexed =
      history.shape === `automatic field index` ||
      history.shape === `explicit field index` ||
      history.shape === `explicit boolean-filter index` ||
      history.shape === `named empty field`
    const sign = history.descending ? -1 : 1
    const ordered = localOrderRows(history)
      .filter((row) => !history.filtered || row.enabled)
      .sort((left, right) => {
        if (history.shape === `two order terms`)
          return (
            sign * (left.secondary - right.secondary) || right.rank - left.rank
          )
        const rank = sign * (left.rank - right.rank)
        return history.shape === `computed order` ? -rank : rank
      })
    const rows = ordered
      .slice(0, history.limit)
      .map(({ id, rank, secondary, enabled, '': empty }) => ({
        id,
        rank,
        secondary,
        enabled,
        '': empty,
      }))
    return {
      optimized: indexed ? rows : `unavailable`,
      // The law forbids enumeration on the indexed path for either read. It
      // states no scan count for an optimized-only read without an index.
      ...(indexed ? { optimizedScans: 0 } : {}),
      fallback: rows,
      sourceScans: indexed ? 0 : 1,
    }
  },
  async driver(history, observe) {
    const automatic =
      history.shape === `automatic field index` ||
      history.shape === `named empty field`
    const source = createCollection<LocalOrderRow>({
      getKey: ({ id }) => id,
      autoIndex: automatic ? `eager` : `off`,
      defaultIndexType: BTreeIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          for (const row of localOrderRows(history))
            write({ type: `insert`, value: { ...row } })
          commit()
          markReady()
        },
      },
    })
    source.startSyncImmediate()
    // A valid custom index may require the boolean its callback type promises.
    class BooleanFilterIndex extends BTreeIndex {
      override takeFromStart(
        count: number,
        predicate?: (key: string | number) => boolean,
      ): Array<string | number> {
        return super.takeFromStart(
          count,
          predicate ? (key) => predicate(key) === true : undefined,
        )
      }
    }
    if (history.shape === `explicit field index`)
      source.createIndex((row) => row.rank)
    if (history.shape === `explicit boolean-filter index`)
      source.createIndex((row) => row.rank, { indexType: BooleanFilterIndex })
    if (history.shape === `two order terms`)
      source.createIndex((row) => row.secondary)
    const direction = history.descending ? `desc` : `asc`
    const options: CurrentStateAsChangesOptions = {
      orderBy:
        history.shape === `two order terms`
          ? [
              {
                expression: new PropRef([`secondary`]),
                compareOptions: { direction, nulls: `first` },
              },
              {
                expression: new PropRef([`rank`]),
                compareOptions: { direction: `desc`, nulls: `first` },
              },
            ]
          : [
              {
                expression:
                  history.shape === `computed order`
                    ? new Func(`multiply`, [
                        new PropRef([`rank`]),
                        new Value(-1),
                      ])
                    : new PropRef([
                        history.shape === `named empty field` ? `` : `rank`,
                      ]),
                compareOptions: { direction, nulls: `first` },
              },
            ],
      ...(history.filtered
        ? { where: new Func(`eq`, [new PropRef([`enabled`]), new Value(true)]) }
        : {}),
      limit: history.limit,
    }
    const read = (optimizedOnly: boolean) => {
      try {
        const changes = source.currentStateAsChanges({
          ...options,
          optimizedOnly,
        })
        return changes === undefined
          ? `unavailable`
          : changes.map(({ value }) => ({
              id: value.id,
              rank: value.rank,
              secondary: value.secondary,
              enabled: value.enabled,
              '': value[``],
            }))
      } catch (error) {
        return {
          failure: error instanceof Error ? error.message : String(error),
        }
      }
    }
    const entries = vi.spyOn(source, `entries`)
    try {
      const optimized = read(true)
      // An automatic index may be built by the first optimized read; that
      // construction is excluded, so count a second optimized read instead.
      if (automatic) {
        entries.mockClear()
        read(true)
      }
      const optimizedScans = entries.mock.calls.length
      entries.mockClear()
      const fallback = read(false)
      observe(`local order`, {
        optimized,
        optimizedScans,
        fallback,
        sourceScans: entries.mock.calls.length,
      })
      if (source.size === 6) observe(`reach`, history.shape)
    } finally {
      entries.mockRestore()
      await source.cleanup()
    }
  },
  check({ requiredShape }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredShape,
      )
    )
      return violation(
        `ordered snapshot admission`,
        `The constructed local snapshot path was not observed.`,
        localOrderReachLaw,
      )
    const observed = trace.find(
      ({ checkpoint }) => checkpoint === `local order`,
    )?.value as Record<string, unknown> | undefined
    // Compare the optimized-only scan count only where the model owes one.
    const actual =
      observed && !(`optimizedScans` in expected)
        ? { ...observed, optimizedScans: undefined }
        : observed
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `local order`,
          `The local snapshot or its source scan disagreed with the independent order.`,
          localOrderLaw,
          { expected, actual },
        )
  },
  calibrations: localOrderConstructions.map(({ name }) => ({
    name: `${name}: rejects missing local-order reach`,
    law: localOrderReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * An ordered local snapshot selects unseen matching rows at or after its
 * leading cursor, including the complete boundary tie. An absent or empty
 * cursor starts at the beginning. Null and undefined share the index's nullish
 * comparator group (ARCHITECTURE, Identity and Ordered requests). Local rows
 * establish no provider cursor: request predicates, cursor expressions,
 * subscription identity and refetch control must survive the handoff intact.
 * A call after unsubscription is inert, including when its arguments would
 * fail validation on a live subscription. The absent model case precedes
 * invalid-input judgment; constructions exercise their intersection.
 *
 * This extension uses a sorted-array selection model, independently evaluated
 * provider predicates, and public subscription status and promise outcomes.
 * Generated histories vary ties, filters, cursor form, previous local delivery,
 * callback retirement and loading-status tracking. The comparison runs on
 * request return and again after transport settlement. It establishes the
 * controlled Collection boundary, not any remote provider's cursor semantics.
 */
const limitedSnapshotPaths = [
  `ordinary`,
  `empty cursor`,
  `numeric cursor`,
  `null cursor`,
  `undefined cursor`,
  `before unsubscribe`,
  `before unsubscribe with zero limit`,
  `before unsubscribe with missing index`,
  `before unsubscribe with composite cursor`,
  `snapshot unsubscribe`,
  `loader unsubscribe`,
  `result release`,
  `parked`,
  `private replay`,
  `zero limit`,
  `missing index`,
  `composite cursor`,
  `short local prefix`,
] as const

type LimitedSnapshotHistory = {
  path: (typeof limitedSnapshotPaths)[number]
  base: number
  limit: number
  filtered: boolean
  prior: boolean
  refetch: boolean
  offset: number | undefined
  tracking: `default` | `enabled` | `disabled`
  outcome: `resolve` | `reject`
  mode: `development` | `production` | `browser`
}
type LimitedSnapshotRow = {
  id: string
  value: number | null | undefined
  enabled: boolean
}
const limitedSnapshotRows = ({
  base,
}: LimitedSnapshotHistory): Array<LimitedSnapshotRow> => [
  { id: `a-null`, value: null, enabled: true },
  { id: `b-undefined`, value: undefined, enabled: true },
  { id: `c-tie`, value: base, enabled: true },
  { id: `d-tie`, value: base, enabled: true },
  { id: `e-filtered`, value: base + 1, enabled: false },
  { id: `f-next`, value: base + 2, enabled: true },
  { id: `g-last`, value: base + 3, enabled: true },
]
type OrderedModelCursor =
  { kind: `numeric`; value: number } | { kind: `nullish` }

// The array reference partitions already-unseen ascending rows into the whole
// inclusive boundary group and the following prefix. It shares no index,
// expression builder, or production predicate with either receiving driver.
function selectUnseenOrderedRows(
  unseen: ReadonlyArray<LimitedSnapshotRow>,
  limit: number,
  cursor?: OrderedModelCursor,
): Array<LimitedSnapshotRow> {
  const boundary = cursor
    ? unseen.filter((row) =>
        cursor.kind === `numeric`
          ? row.value === cursor.value
          : row.value == null,
      )
    : []
  const following = unseen.filter(
    (row) =>
      !cursor ||
      (row.value != null &&
        (cursor.kind !== `numeric` || row.value > cursor.value)),
  )
  return [
    ...boundary,
    ...following.slice(0, Math.max(limit - boundary.length, 0)),
  ]
}
const limitedSnapshotLaw = `An ordered snapshot preserves unseen filtered rows, its complete leading boundary tie, provider request data, cancellation, and the selected ordinary loading-status behavior.`
const limitedSnapshotReachLaw = `Each ordered snapshot construction reaches its named request boundary.`
const requiredLimitedSnapshotPath = new WeakMap<
  LimitedSnapshotHistory,
  LimitedSnapshotHistory[`path`]
>()
// Keep the recorder able to represent a missing payload, even though the
// production type promises a row. A malformed publication is oracle evidence.
const copyLimitedSnapshotRow = (value: LimitedSnapshotRow | undefined) =>
  value === undefined
    ? undefined
    : { id: value.id, value: value.value, enabled: value.enabled }
const limitedSnapshotConstructions = limitedSnapshotPaths.flatMap((path) =>
  (path === `zero limit` ||
  path === `missing index` ||
  path.startsWith(`before unsubscribe with`)
    ? ([`development`, `production`, `browser`] as const)
    : [undefined]
  ).map((mode) => ({
    name: mode ? `${path}: ${mode}` : path,
    enters: [path],
    build(sample: LimitedSnapshotHistory): LimitedSnapshotHistory {
      const history = { ...sample, path, ...(mode ? { mode } : {}) }
      requiredLimitedSnapshotPath.set(history, path)
      return history
    },
  })),
)

oracleProperty({
  id: `subscription-lifecycle.limited-snapshot`,
  law: {
    statement: limitedSnapshotLaw,
    authority: `CollectionSubscription.requestLimitedSnapshot's documented inclusive leading cursor and no-resend contract; RequestLimitedSnapshotOptions; ARCHITECTURE.md, Identity, Ordered requests and Replay participants; the frozen error-site messages for codes 96, 97 and 169.`,
    limits: `One ascending numeric index, seven installed rows including a nullish group and a two-row numeric tie, and one optional boolean predicate. An ordered request follows optional local delivery; a successful reload replay instead holds two sequential ordered requests privately. Transport completion is controlled; remote providers and compiled query windows have separate owners.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...limitedSnapshotPaths),
      base: fc.integer({ min: -50, max: 50 }),
      limit: fc.integer({ min: 1, max: 5 }),
      filtered: fc.boolean(),
      prior: fc.boolean(),
      refetch: fc.boolean(),
      offset: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
      tracking: fc.constantFrom(
        `default` as const,
        `enabled` as const,
        `disabled` as const,
      ),
      outcome: fc.constantFrom(`resolve` as const, `reject` as const),
      mode: fc.constantFrom(
        `development` as const,
        `production` as const,
        `browser` as const,
      ),
    }),
    runs: 36,
    fixedSeeds: [20261201],
    states: limitedSnapshotPaths,
    constructed: limitedSnapshotConstructions,
    fixed: ([`null cursor`, `undefined cursor`] as const).map((path) => ({
      name: `${path} retains the complete nullish tie`,
      history: {
        path,
        base: 0,
        limit: 1,
        filtered: false,
        prior: false,
        refetch: false,
        offset: undefined,
        tracking: `default` as const,
        outcome: `resolve` as const,
        mode: `development` as const,
      },
    })),
  },
  resolve: (history) => ({
    ...history,
    ...(history.path === `private replay`
      ? { prior: false, outcome: `resolve` as const }
      : {}),
    // This grammar form requests the seven installed rows plus a generated
    // positive capacity. It reaches source exhaustion without a full prefix.
    ...(history.path === `short local prefix`
      ? { limit: 7 + history.limit }
      : {}),
    requiredPath: requiredLimitedSnapshotPath.get(history) ?? history.path,
  }),
  model(history) {
    const absent = history.path.startsWith(`before unsubscribe`)
    const invalid =
      history.path.endsWith(`zero limit`) ||
      history.path.endsWith(`missing index`) ||
      history.path.endsWith(`composite cursor`)
    const rows = limitedSnapshotRows(history)
    const eligible = rows.filter((row) => !history.filtered || row.enabled)
    const unseen = eligible.filter(
      (row) => !history.prior || row.id !== `c-tie`,
    )
    const hasCursor =
      history.path === `numeric cursor` ||
      history.path === `null cursor` ||
      history.path === `undefined cursor`
    const numericCursor = history.path === `numeric cursor`
    const parked = history.path === `parked`
    const privateReplay = history.path === `private replay`
    const selected =
      absent || invalid || parked
        ? []
        : selectUnseenOrderedRows(
            unseen,
            history.limit,
            hasCursor
              ? numericCursor
                ? { kind: `numeric`, value: history.base }
                : { kind: `nullish` }
              : undefined,
          )
    const hasLoad =
      !absent && !invalid && !parked && history.path !== `snapshot unsubscribe`
    const result = parked || (hasLoad && history.path !== `loader unsubscribe`)
    const canceled =
      history.path === `loader unsubscribe` || history.path === `result release`
    const tracked =
      result && !parked && !canceled && history.tracking !== `disabled`
    const code = history.path.endsWith(`zero limit`)
      ? 96
      : history.path.endsWith(`missing index`)
        ? 97
        : 169
    const development =
      code === 96
        ? `limit is required`
        : code === 97
          ? `Ordered snapshot was requested but no index was found. You have to call setOrderByIndex before requesting an ordered snapshot.`
          : `Only leading-column cursors are supported`
    const message =
      absent || !invalid
        ? undefined
        : history.mode !== `development`
          ? `TanStack DB error ${code}: https://tanstack.com/db/latest/docs/errors#error-${code}`
          : development
    const visible = (selectedRows: ReadonlyArray<LimitedSnapshotRow>) =>
      selectedRows
        .map((row) => ({ type: `insert`, key: row.id, value: row }))
        .sort((left, right) => left.key.localeCompare(right.key))
    return {
      returned: {
        rows: privateReplay ? [] : visible(selected),
        calls: privateReplay ? 2 : Number(hasLoad),
        results: Number(result),
        status: tracked || privateReplay ? `loadingSubset` : `ready`,
        error: message,
        request: hasLoad
          ? {
              sameSubscription: true,
              hasCursor,
              ordered: true,
              validProviderLimit: true,
              refetch: history.refetch,
              where: rows.map((row) => !history.filtered || row.enabled),
              from: hasCursor
                ? rows.map(
                    (row) =>
                      row.value != null &&
                      (!numericCursor || row.value > history.base),
                  )
                : undefined,
              current: hasCursor
                ? rows.map((row) =>
                    numericCursor
                      ? row.value === history.base
                      : row.value == null,
                  )
                : undefined,
              offset: history.offset ?? 0,
            }
          : undefined,
      },
      settled: {
        rows: visible(
          privateReplay ? unseen.slice(0, history.limit * 2) : selected,
        ),
        status: `ready`,
        errors: hasLoad && !canceled && history.outcome === `reject` ? 1 : 0,
        originalError: true,
        caller: !result
          ? `absent`
          : parked
            ? `pending`
            : canceled
              ? `aborted`
              : history.outcome === `resolve`
                ? `fulfilled`
                : `source failure`,
      },
    }
  },
  async driver(history, observe) {
    const rows = limitedSnapshotRows(history)
    const deferred = createDeferred<void>()
    void deferred.promise.catch(() => {})
    const failure = new Error(`ordered source ${history.base}`)
    const loads: Array<LoadSubsetOptions> = []
    const batches: Array<{
      type: string
      key: string
      value?: LimitedSnapshotRow
    }> = []
    let resultCount = 0
    let caller = `absent`
    let errors = 0
    let originalError = true
    let active = false
    let sourceStarts = 0
    let thrown: string | undefined
    const collection = createCollection<LimitedSnapshotRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          if (sourceStarts++ === 0) {
            begin()
            for (const row of rows) write({ type: `insert`, value: { ...row } })
            commit()
          }
          markReady()
          return {
            loadSubset(options) {
              if (!active) return true
              loads.push(options)
              options.signal?.addEventListener(
                `abort`,
                () => {
                  const error = new Error(`ordered request aborted`)
                  error.name = `AbortError`
                  deferred.reject(error)
                },
                { once: true },
              )
              if (history.path === `loader unsubscribe`)
                subscription.unsubscribe()
              return deferred.promise
            },
            unloadSubset() {},
          }
        },
      },
    })
    collection.startSyncImmediate()
    const index = collection.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const where = history.filtered
      ? new Func<boolean>(`eq`, [new PropRef([`enabled`]), new Value(true)])
      : undefined
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (!active) return
        batches.push(
          ...changes.map(({ type, key, value }) => ({
            type,
            key: String(key),
            value: copyLimitedSnapshotRow(value),
          })),
        )
        if (history.path === `snapshot unsubscribe`) subscription.unsubscribe()
      },
      { includeInitialState: false, whereExpression: where },
    )
    subscription.on(`loadSubset:error`, ({ error }) => {
      errors++
      originalError &&= error === failure
    })
    if (!history.path.endsWith(`missing index`))
      subscription.setOrderByIndex(index)
    try {
      if (history.prior)
        subscription.requestSnapshot({
          where: new Func(`eq`, [new PropRef([`id`]), new Value(`c-tie`)]),
          trackLoadSubsetPromise: false,
        })
      // Prior acquisition is separate from the ordered request being judged.
      loads.length = 0
      if (history.path.startsWith(`before unsubscribe`))
        subscription.unsubscribe()
      if (history.path === `parked`) await collection.cleanup()
      if (history.path === `private replay`) {
        subscription.requestSnapshot({
          where: new Func(`eq`, [new PropRef([`id`]), new Value(`missing`)]),
        })
        active = true
        void collection.reload().catch(() => {})
        await flushPromises()
        loads.length = 0
      }
      active = true
      vi.stubEnv(
        `NODE_ENV`,
        history.mode === `production` ? `production` : `development`,
      )
      const browserError =
        history.mode === `browser` &&
        (history.path.endsWith(`zero limit`) ||
          history.path.endsWith(`missing index`) ||
          history.path.endsWith(`composite cursor`))
      if (browserError) vi.stubGlobal(`process`, undefined)
      try {
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          limit: history.path.endsWith(`zero limit`) ? 0 : history.limit,
          minValues:
            history.path === `empty cursor`
              ? []
              : history.path === `numeric cursor`
                ? [history.base]
                : history.path === `null cursor`
                  ? [null]
                  : history.path === `undefined cursor`
                    ? [undefined]
                    : history.path.endsWith(`composite cursor`)
                      ? [history.base, history.base + 1]
                      : undefined,
          refetch: history.refetch,
          offset: history.offset,
          ...(history.tracking === `default`
            ? {}
            : { trackLoadSubsetPromise: history.tracking === `enabled` }),
          onLoadSubsetResult(result, _options, release) {
            resultCount++
            caller = `pending`
            if (result instanceof Promise)
              void result.then(
                () => {
                  caller = `fulfilled`
                },
                (error: unknown) => {
                  caller =
                    error === failure
                      ? `source failure`
                      : error instanceof Error && error.name === `AbortError`
                        ? `aborted`
                        : `other failure`
                },
              )
            else caller = `fulfilled`
            if (history.path === `result release`) release()
          },
        })
        if (history.path === `private replay`)
          subscription.requestLimitedSnapshot({
            orderBy: valueOrderBy(),
            limit: history.limit,
            refetch: history.refetch,
            offset: history.offset,
            trackLoadSubsetPromise: history.tracking !== `disabled`,
          })
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error)
      } finally {
        if (browserError) vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
      const load = loads.at(-1)
      const mask = (expression: LoadSubsetOptions[`where`]) =>
        expression === undefined
          ? undefined
          : rows.map(
              (row) => evaluateReferenceExpression(expression, row) === true,
            )
      observe(`returned`, {
        rows: [...batches].sort((left, right) =>
          left.key.localeCompare(right.key),
        ),
        calls: loads.length,
        results: resultCount,
        status: subscription.status,
        error: thrown,
        request: load
          ? {
              sameSubscription: load.subscription === subscription,
              hasCursor: load.cursor !== undefined,
              ordered:
                load.orderBy?.length === 1 &&
                load.orderBy[0]?.expression.type === `ref` &&
                load.orderBy[0].expression.path.join(`.`) === `value` &&
                load.orderBy[0].compareOptions.direction === `asc` &&
                load.orderBy[0].compareOptions.nulls === `first`,
              // A cursor supplies no provider offset. An offset-only adapter
              // needs an unbounded request there; other reads retain a finite
              // bound covering this request and the locally selected keys.
              validProviderLimit:
                (history.path === `numeric cursor` ||
                  history.path === `null cursor` ||
                  history.path === `undefined cursor`) &&
                history.offset === undefined
                  ? load.limit === undefined
                  : typeof load.limit === `number` &&
                    Number.isFinite(load.limit) &&
                    load.limit >= history.limit &&
                    load.limit <= history.limit + rows.length,
              refetch: load.refetch === true,
              where: load.where ? mask(load.where) : rows.map(() => true),
              from: mask(load.cursor?.whereFrom),
              current: mask(load.cursor?.whereCurrent),
              offset: load.offset,
            }
          : undefined,
      })
      if (history.outcome === `resolve`) deferred.resolve()
      else deferred.reject(failure)
      await flushPromises()
      observe(`settled`, {
        rows: [...batches].sort((left, right) =>
          left.key.localeCompare(right.key),
        ),
        status: subscription.status,
        errors,
        originalError,
        caller,
      })
      observe(`reach`, history.path)
    } finally {
      vi.unstubAllEnvs()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check(history, trace, expected) {
    const reached = trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === history.requiredPath,
    )
    if (!reached)
      return violation(
        `ordered snapshot admission`,
        `The named snapshot boundary was not observed.`,
        limitedSnapshotReachLaw,
      )
    for (const checkpoint of [`returned`, `settled`] as const) {
      const actual = trace.find((item) => item.checkpoint === checkpoint)?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The ordered snapshot disagreed with the independent selection and lifecycle laws.`,
          limitedSnapshotLaw,
          { expected: expected[checkpoint], actual },
        )
    }
    return pass
  },
  calibrations: limitedSnapshotConstructions.map(({ name }) => ({
    name: `${name}: rejects missing ordered boundary`,
    law: limitedSnapshotReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * An indexed local selection can evaluate an authored predicate before an
 * ordered request owns any provider demand. Unsubscribe ends the subscription;
 * cleanup ends its sync run. Neither permits that interrupted selection to
 * reserve rows, publish them, or acquire provider work afterward. A restart
 * from the final cleaned-up event cannot revive the old operation either.
 * These are the existing one-shot teardown and cleanup-start invalidation laws,
 * received directly by requestLimitedSnapshot rather than through a graph's
 * additional callback fence.
 *
 * The model needs only an authored array and whether the selection retires.
 * Prefix and inclusive-cursor histories use a real BTree index and a stable
 * nested getter that returns true. Its one effect occurs only while the real
 * ordered request evaluates that predicate. A neighboring variant retires
 * from the snapshot callback instead: that first batch is already public,
 * but its request still cannot acquire provider work afterward. Controls publish the entire
 * authored prefix and invoke the literal-true loader once. Predicate-retired
 * histories publish nothing; callback-retired histories retain their first
 * batch. Both invoke no later loader or result callback. After cleanup, a
 * new-run source insertion must reach the surviving direct subscription once;
 * this also exposes leaked sent-key reservations or detached old demand.
 * Empty readiness batches have a separate owner and are not judged here.
 */
type OrderedReadHistory = {
  base: number
  count: number
  cursor: boolean
  phase: `predicate` | `snapshot callback`
  retire: `none` | `unsubscribe` | `cleanup` | `cleanup restart`
}
const orderedReadCases = [false, true].flatMap((cursor) =>
  ([`predicate`, `snapshot callback`] as const).flatMap((phase) =>
    ([`none`, `unsubscribe`, `cleanup`, `cleanup restart`] as const).map(
      (retire) => ({ cursor, phase, retire }),
    ),
  ),
)
const orderedReadState = ({
  cursor,
  phase,
  retire,
}: Pick<OrderedReadHistory, `cursor` | `phase` | `retire`>) =>
  `${cursor ? `cursor` : `prefix`}: ${phase}: ${retire}`
const orderedReadLaw = `Retirement during an indexed local selection or its snapshot callback permits no later publication, reservation or acquisition by that ordered request; a surviving direct subscription receives the next sync run's source insertion once.`
const orderedReadReachLaw = `The constructed indexed selection evaluates its stable predicate and performs its selected retirement, including a successful restart when required.`
const requiredOrderedRead = new WeakMap<OrderedReadHistory, string>()
oracleProperty({
  id: `subscription-lifecycle.ordered-read-retirement`,
  law: {
    statement: orderedReadLaw,
    authority: `ARCHITECTURE.md, Cleanup, restart, and detached waiters, normative Cleanup law 14, and Replay participants' one-shot subscription teardown; the glossary's cleanup-start invalidation and direct-subscription restart contract.`,
    limits: `One real ascending BTree index over two through five finite numeric rows. Retirement occurs once in the stable nested predicate or the snapshot callback during prefix or inclusive-cursor selection. The adapter returns literal true; post-cleanup insertion is in a new sync run. Empty readiness callbacks, graph holders, frameworks and remote providers retain their own owners.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      base: fc.integer({ min: -50, max: 50 }),
      count: fc.integer({ min: 2, max: 5 }),
      cursor: fc.boolean(),
      phase: fc.constantFrom(
        `predicate` as const,
        `snapshot callback` as const,
      ),
      retire: fc.constantFrom(
        `none` as const,
        `unsubscribe` as const,
        `cleanup` as const,
        `cleanup restart` as const,
      ),
    }),
    runs: 24,
    fixedSeeds: [20261201],
    states: orderedReadCases.map(orderedReadState),
    constructed: orderedReadCases.map((shape) => ({
      name: orderedReadState(shape),
      enters: [orderedReadState(shape)],
      build(sample: OrderedReadHistory) {
        const history = { ...sample, ...shape }
        requiredOrderedRead.set(history, orderedReadState(shape))
        return history
      },
    })),
    fixed: orderedReadCases.map((shape) => ({
      name: `${orderedReadState(shape)} preserves the selection's lifetime`,
      history: { base: 0, count: 2, ...shape },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredOrderedRead.get(history) ?? orderedReadState(history),
  }),
  model: ({ base, count, phase, retire }) => ({
    returned: {
      rows:
        retire === `none` || phase === `snapshot callback`
          ? Array.from({ length: count }, (_, n) => ({
              type: `insert`,
              key: `read-${n}`,
              value: { id: `read-${n}`, value: base + n, enabled: true },
            }))
          : [],
      batches: retire === `none` || phase === `snapshot callback` ? 1 : 0,
      loads: retire === `none` ? 1 : 0,
      results: retire === `none` ? 1 : 0,
      status: retire === `cleanup` ? `cleaned-up` : `ready`,
      error: undefined,
    },
    renewed:
      retire === `cleanup` || retire === `cleanup restart`
        ? {
            rows: [
              {
                type: phase === `snapshot callback` ? `update` : `insert`,
                key: `read-0`,
                value: { id: `read-0`, value: base + 1000, enabled: true },
                ...(phase === `snapshot callback`
                  ? {
                      previousValue: {
                        id: `read-0`,
                        value: base,
                        enabled: true,
                      },
                    }
                  : {}),
              },
            ],
            batches: 1,
            loads: 0,
            results: 0,
          }
        : undefined,
  }),
  async driver(history, observe) {
    const { base, count, cursor, phase, retire } = history
    type IndexedRow = LimitedSnapshotRow & {
      gate: { readonly accept: boolean }
    }
    const receiving = {
      armed: false,
      read: false,
      acted: false,
      restarts: 0,
    }
    let retireSelection = () => {}
    let applyLaterRow = () => {}
    let loads = 0
    let results = 0
    let starts = 0
    let batches = 0
    let error: string | undefined
    const cleanupWait: { promise?: Promise<void> } = {}
    const rows: Array<{
      type: string
      key: string
      value: ReturnType<typeof copyLimitedSnapshotRow>
      previousValue?: ReturnType<typeof copyLimitedSnapshotRow>
    }> = []
    const failure = (reason: unknown) => {
      error =
        reason instanceof Error
          ? `${reason.name}: ${reason.message}`
          : String(reason)
    }
    const collection = createCollection<IndexedRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          if (starts++ === 0) {
            begin()
            for (let n = 0; n < count; n++)
              write({
                type: `insert`,
                value: {
                  id: `read-${n}`,
                  value: base + n,
                  enabled: true,
                  gate: {
                    get accept() {
                      if (receiving.armed) {
                        receiving.read = true
                        if (phase === `predicate` && !receiving.acted) {
                          receiving.acted = true
                          retireSelection()
                        }
                      }
                      return true
                    },
                  },
                },
              })
            commit()
          }
          markReady()
          applyLaterRow = () => {
            begin()
            write({
              type: `insert`,
              value: {
                id: `read-0`,
                value: base + 1000,
                enabled: true,
                gate: { accept: true },
              },
            })
            commit()
          }
          return {
            loadSubset() {
              loads++
              return true
            },
            unloadSubset() {},
          }
        },
      },
    })
    collection.startSyncImmediate()
    const index = collection.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (changes.length === 0) return
        batches++
        for (const change of changes)
          rows.push({
            type: change.type,
            key: String(change.key),
            value: copyLimitedSnapshotRow(change.value),
            ...(change.type === `update`
              ? { previousValue: copyLimitedSnapshotRow(change.previousValue) }
              : {}),
          })
        if (
          receiving.armed &&
          phase === `snapshot callback` &&
          !receiving.acted
        ) {
          receiving.acted = true
          retireSelection()
        }
      },
      {
        includeInitialState: false,
        whereExpression: new Func(`eq`, [
          new PropRef([`gate`, `accept`]),
          new Value(true),
        ]),
      },
    )
    subscription.setOrderByIndex(index)
    retireSelection = () => {
      if (retire === `unsubscribe`) subscription.unsubscribe()
      else if (retire === `cleanup` || retire === `cleanup restart`) {
        cleanupWait.promise = collection.cleanup()
        void cleanupWait.promise.catch(failure)
      }
    }
    const stopRestart = collection.on(`status:change`, ({ status }) => {
      if (retire === `cleanup restart` && status === `cleaned-up`) {
        collection.startSyncImmediate()
        receiving.restarts++
      }
    })
    try {
      receiving.armed = true
      try {
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          limit: count,
          minValues: cursor ? [base] : undefined,
          onLoadSubsetResult(result) {
            results++
            if (result instanceof Promise) void result.catch(() => {})
          },
        })
      } catch (reason) {
        failure(reason)
      } finally {
        receiving.armed = false
      }
      if (cleanupWait.promise) await cleanupWait.promise.catch(failure)
      observe(`returned`, {
        rows: [...rows],
        batches,
        loads,
        results,
        status: collection.status,
        error,
      })
      let renewed:
        | { rows: typeof rows; batches: number; loads: number; results: number }
        | undefined
      if (retire === `cleanup` || retire === `cleanup restart`) {
        rows.length = 0
        batches = 0
        if (retire === `cleanup`) collection.startSyncImmediate()
        applyLaterRow()
        await flushPromises()
        renewed = { rows: [...rows], batches, loads, results }
      }
      observe(`renewed`, renewed)
      if (
        receiving.read &&
        receiving.acted &&
        (retire !== `cleanup restart` || receiving.restarts === 1)
      )
        observe(`reach`, orderedReadState(history))
    } finally {
      receiving.armed = false
      stopRestart()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredState,
      )
    )
      return violation(
        `indexed selection`,
        `The constructed indexed read did not perform its selected retirement.`,
        orderedReadReachLaw,
      )
    for (const checkpoint of [`returned`, `renewed`] as const) {
      const actual = trace.find((item) => item.checkpoint === checkpoint)?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The indexed selection continued after retirement or left ownership in the next sync run.`,
          orderedReadLaw,
          { expected: expected[checkpoint], actual },
        )
    }
    return pass
  },
  calibrations: orderedReadCases.map((shape) => ({
    name: `${orderedReadState(shape)} rejects missing indexed reach`,
    law: orderedReadReachLaw,
    history: { constructed: orderedReadState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A stable predicate can reenter an ordinary or ordered local snapshot. Keys
 * that the inner request publishes become seen before the outer selection
 * resumes. The outer request must not resend those keys. This is
 * requestLimitedSnapshot's documented no-resend law, received while its index
 * evaluates the authored predicate.
 *
 * Both requests use the existing sorted-array reference above. The inner
 * ordinary snapshot selects an authored subset; an inner ordered snapshot
 * selects the same subset by its prefix/cursor. The contract does not choose
 * whether inner-published members count toward an overlapping outer prefix.
 * The model therefore permits that prefix with duplicates subtracted or a
 * fresh unseen prefix. Sequential selection retains its existing exact owner.
 * Reentry occurs on the first or second candidate, so it can also publish
 * keys already selected by the outer read. Last/empty selections preserve the
 * unaffected continuation. Callback boundaries and occurrences stay observable.
 */
type OrderedReentryHistory = {
  base: number
  count: number
  cursor: boolean
  nested: `ordinary` | `ordered`
  selection: `all` | `first` | `last` | `empty`
  trigger: `first` | `later`
}
const orderedReentryCases = [false, true].flatMap((cursor) =>
  ([`ordinary`, `ordered`] as const).flatMap((nested) =>
    ([`all`, `first`, `last`, `empty`] as const).flatMap((selection) =>
      ([`first`, `later`] as const).map((trigger) => ({
        cursor,
        nested,
        selection,
        trigger,
      })),
    ),
  ),
)
const orderedReentryState = ({
  cursor,
  nested,
  selection,
  trigger,
}: Pick<
  OrderedReentryHistory,
  `cursor` | `nested` | `selection` | `trigger`
>) =>
  `${cursor ? `cursor` : `prefix`}: nested ${nested}: ${selection}: ${trigger} candidate`
const orderedReentryRows = ({ base, count }: OrderedReentryHistory) =>
  Array.from({ length: count }, (_, n) => ({
    id: `reentry-${n}`,
    value: base + n,
    enabled: true,
  }))
const orderedReentryLaw = `An ordered local selection never resends reentrantly published keys and preserves its unaffected prefix.`
const orderedReentryReachLaw = `The constructed outer indexed request invokes and returns from its selected nested snapshot during its stable predicate evaluation.`
const requiredOrderedReentry = new WeakMap<OrderedReentryHistory, string>()
oracleProperty({
  id: `subscription-lifecycle.ordered-read-reentry`,
  law: {
    statement: orderedReentryLaw,
    authority: `CollectionSubscription.requestLimitedSnapshot's documented no-resend contract (Note 2), requestSnapshot's no-resend contract and Collection.subscribeChanges' per-key causal batches. The existing publication-selection owner governs sequential unseen-prefix selection.`,
    limits: `One ascending BTree index over three through five finite numeric rows. One stable nested predicate reenters one ordinary or ordered snapshot selecting all, first, last or no rows, during the first or second outer candidate; the outer limit is one less than the source count. Both adapter results are literal true. Inner-published members may count toward the overlapping outer prefix or it may refill; no new concurrency-fill promise is made. Empty callback batches, source writes, replay, cleanup and external providers retain their separate owners.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      base: fc.integer({ min: -50, max: 50 }),
      count: fc.integer({ min: 3, max: 5 }),
      cursor: fc.boolean(),
      nested: fc.constantFrom(`ordinary` as const, `ordered` as const),
      selection: fc.constantFrom(
        `all` as const,
        `first` as const,
        `last` as const,
        `empty` as const,
      ),
      trigger: fc.constantFrom(`first` as const, `later` as const),
    }),
    runs: 24,
    fixedSeeds: [20261201],
    states: orderedReentryCases.map(orderedReentryState),
    constructed: orderedReentryCases.map((shape) => ({
      name: orderedReentryState(shape),
      enters: [orderedReentryState(shape)],
      build(sample: OrderedReentryHistory) {
        const history = { ...sample, ...shape }
        requiredOrderedReentry.set(history, orderedReentryState(shape))
        return history
      },
    })),
    fixed: orderedReentryCases.map((shape) => ({
      name: `${orderedReentryState(shape)} retains one occurrence per selected key`,
      history: { base: 0, count: 3, ...shape },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredOrderedReentry.get(history) ?? orderedReentryState(history),
  }),
  model(history) {
    const rows = orderedReentryRows(history)
    const inner =
      history.nested === `ordinary`
        ? rows.filter(
            (_row, n) =>
              history.selection === `all` ||
              (history.selection === `first` && n === 0) ||
              (history.selection === `last` && n === rows.length - 1),
          )
        : selectUnseenOrderedRows(
            rows,
            history.selection === `all` ? history.count : 1,
            history.selection === `last` || history.selection === `empty`
              ? {
                  kind: `numeric`,
                  value:
                    history.base +
                    history.count -
                    Number(history.selection === `last`),
                }
              : undefined,
          )
    const published = new Set(inner.map(({ id }) => id))
    const outer = selectUnseenOrderedRows(
      rows.filter(({ id }) => !published.has(id)),
      history.count - 1,
      history.cursor ? { kind: `numeric`, value: history.base } : undefined,
    )
    const concurrentOuter = selectUnseenOrderedRows(
      rows,
      history.count - 1,
      history.cursor ? { kind: `numeric`, value: history.base } : undefined,
    ).filter(({ id }) => !published.has(id))
    return {
      snapshots: [concurrentOuter, outer].map((selected) =>
        [inner, selected]
          .filter((batch) => batch.length > 0)
          .map((batch) =>
            batch
              .map((row) => ({ type: `insert`, key: row.id, value: row }))
              .sort((left, right) => left.key.localeCompare(right.key)),
          ),
      ),
      loads: 2,
      results: 1,
      error: undefined,
    }
  },
  async driver(history, observe) {
    const { base, count, cursor, nested, selection, trigger } = history
    type ReentryRow = LimitedSnapshotRow & {
      gate: { readonly accept: boolean }
    }
    const frame = { armed: false, entered: false, finished: false }
    let runNested = () => {}
    let loads = 0
    let results = 0
    let error: string | undefined
    const snapshots: Array<
      Array<{
        type: string
        key: string
        value: ReturnType<typeof copyLimitedSnapshotRow>
      }>
    > = []
    const collection = createCollection<ReentryRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          for (const row of orderedReentryRows(history))
            write({
              type: `insert`,
              value: {
                ...row,
                gate: {
                  get accept() {
                    if (
                      frame.armed &&
                      !frame.entered &&
                      row.id === `reentry-${trigger === `first` ? 0 : 1}`
                    ) {
                      frame.entered = true
                      runNested()
                      frame.finished = true
                    }
                    return true
                  },
                },
              },
            })
          commit()
          markReady()
          return {
            loadSubset() {
              loads++
              return true
            },
            unloadSubset() {},
          }
        },
      },
    })
    collection.startSyncImmediate()
    const index = collection.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (changes.length === 0) return
        snapshots.push(
          changes
            .map(({ type, key, value }) => ({
              type,
              key: String(key),
              value: copyLimitedSnapshotRow(value),
            }))
            .sort((left, right) => left.key.localeCompare(right.key)),
        )
      },
      {
        includeInitialState: false,
        whereExpression: new Func(`eq`, [
          new PropRef([`gate`, `accept`]),
          new Value(true),
        ]),
      },
    )
    subscription.setOrderByIndex(index)
    runNested = () => {
      if (nested === `ordinary`) {
        const id =
          selection === `first`
            ? `reentry-0`
            : selection === `last`
              ? `reentry-${count - 1}`
              : `absent`
        subscription.requestSnapshot(
          selection === `all`
            ? {}
            : {
                where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
              },
        )
      } else
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          limit: selection === `all` ? count : 1,
          minValues:
            selection === `last` || selection === `empty`
              ? [base + count - Number(selection === `last`)]
              : undefined,
        })
    }
    try {
      frame.armed = true
      try {
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          limit: count - 1,
          minValues: cursor ? [base] : undefined,
          onLoadSubsetResult() {
            results++
          },
        })
      } catch (reason) {
        error =
          reason instanceof Error
            ? `${reason.name}: ${reason.message}`
            : String(reason)
      } finally {
        frame.armed = false
      }
      observe(`returned`, { snapshots, loads, results, error })
      if (frame.finished) observe(`reach`, orderedReentryState(history))
    } finally {
      frame.armed = false
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredState,
      )
    )
      return violation(
        `ordered predicate reentry`,
        `The constructed indexed request did not finish its nested snapshot.`,
        orderedReentryReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `returned`,
    )?.value
    return expected.snapshots.some(
      (snapshots) =>
        JSON.stringify(actual) === JSON.stringify({ ...expected, snapshots }),
    )
      ? pass
      : violation(
          `returned`,
          `The outer selection resent a published key or lost its unaffected prefix.`,
          orderedReentryLaw,
          { expected, actual },
        )
  },
  calibrations: orderedReentryCases.map((shape) => ({
    name: `${orderedReentryState(shape)} rejects missing nested snapshot`,
    law: orderedReentryReachLaw,
    history: { constructed: orderedReentryState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A source edit during indexed selection can remove an already-selected row
 * or replace its value. An earlier candidate may have passed the predicate or
 * even been read for the outgoing snapshot. When the edit makes that row leave
 * the predicate, the old value must stay out of the snapshot.
 *
 * The model applies the authored edit to a source array and computes source
 * delivery from predicate membership. A matching replacement is already
 * delivered before the snapshot unless source publication is deferred.
 * Deferred publication installs the edit before local selection finishes and
 * delivers its change after the snapshot. An all-future subscription receives an
 * unseen delete when a row leaves or disappears. The snapshot can count the
 * affected candidate in the original prefix or refill from remaining matching
 * rows. The driver records each nonempty batch before method return, along
 * with its payloads and the source's final rows. It also compares the complete
 * batch trace after deferred source delivery. Rank changes can move an earlier
 * candidate below the cursor or within the prefix; both use installed values.
 */
type OrderedSourceEdit =
  | `delete`
  | `retain match`
  | `leave match`
  | `equal`
  | `move below cursor`
  | `move within prefix`
type OrderedSourceEditAction = {
  at: `predicate` | `value`
  rank: number
  target?: {
    rank: number | `outside prefix`
    edit: OrderedSourceEdit
    reuse?: boolean
  }
}
const orderedSourceEditActions = {
  'control first': { at: `predicate`, rank: 0 },
  'control later': { at: `predicate`, rank: 1 },
  'delete first': {
    at: `predicate`,
    rank: 0,
    target: { rank: 0, edit: `delete` },
  },
  'delete current later': {
    at: `predicate`,
    rank: 1,
    target: { rank: 1, edit: `delete` },
  },
  'delete earlier later': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `delete` },
  },
  'control later value read': { at: `value`, rank: 1 },
  'delete current during value read': {
    at: `value`,
    rank: 0,
    target: { rank: 0, edit: `delete` },
  },
  'delete earlier during later value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `delete` },
  },
  'earlier row retains match during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `retain match` },
  },
  'earlier row leaves match during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `leave match` },
  },
  'earlier row retains match during value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `retain match` },
  },
  'earlier row leaves match during value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `leave match` },
  },
  'reused earlier row remains matching during value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `retain match`, reuse: true },
  },
  'reused earlier row leaves match during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `leave match`, reuse: true },
  },
  'reused earlier row leaves match during value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `leave match`, reuse: true },
  },
  'equal update during value read': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `equal` },
  },
  'unrelated update during value read': {
    at: `value`,
    rank: 1,
    target: { rank: `outside prefix`, edit: `retain match` },
  },
  'earlier row move below cursor during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `move below cursor` },
  },
  'reused earlier row move below cursor during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `move below cursor`, reuse: true },
  },
  'earlier row move within prefix during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `move within prefix` },
  },
  'reused earlier row move within prefix during predicate': {
    at: `predicate`,
    rank: 1,
    target: { rank: 0, edit: `move within prefix`, reuse: true },
  },
  'earlier row move below cursor during value': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `move below cursor` },
  },
  'reused earlier row move below cursor during value': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `move below cursor`, reuse: true },
  },
  'earlier row move within prefix during value': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `move within prefix` },
  },
  'reused earlier row move within prefix during value': {
    at: `value`,
    rank: 1,
    target: { rank: 0, edit: `move within prefix`, reuse: true },
  },
} satisfies Record<string, OrderedSourceEditAction>
type OrderedSourceEditName = keyof typeof orderedSourceEditActions
const orderedSourceEditNames = Object.keys(
  orderedSourceEditActions,
) as Array<OrderedSourceEditName>
type OrderedSourceEditHistory = {
  base: number
  count: number
  cursor: boolean
  allFuture: boolean
  deferred: boolean
  action: OrderedSourceEditName
}
const orderedSourceEditCases = [false, true].flatMap((cursor) =>
  [false, true].flatMap((allFuture) =>
    [false, true].flatMap((deferred) =>
      orderedSourceEditNames.map((action) => ({
        cursor,
        allFuture,
        deferred,
        action,
      })),
    ),
  ),
)
const orderedSourceEditState = ({
  cursor,
  allFuture,
  deferred,
  action,
}: Pick<
  OrderedSourceEditHistory,
  `cursor` | `allFuture` | `deferred` | `action`
>) =>
  `${cursor ? `cursor` : `prefix`}: ${allFuture ? `all future` : `tracked`}: ${deferred ? `deferred` : `immediate`}: ${action}`
type OrderedSourceEditValue = LimitedSnapshotRow & { payload: string }
const copyOrderedSourceEditValue = (row: OrderedSourceEditValue | undefined) =>
  row && {
    id: row.id,
    value: row.value,
    enabled: row.enabled,
    payload: row.payload,
  }
const orderedSourceEditLaw = `An indexed local snapshot publishes only installed matching row values after a synchronous source edit during selection, while preserving source-edit delivery and its unaffected prefix.`
const orderedSourceEditReachLaw = `The constructed indexed request reaches its selected predicate or value read and completes its source action.`
const requiredOrderedSourceEdit = new WeakMap<
  OrderedSourceEditHistory,
  string
>()
oracleProperty({
  id: `subscription-lifecycle.ordered-read-source-deletion`,
  law: {
    statement: orderedSourceEditLaw,
    authority: `CollectionSubscription.requestLimitedSnapshot promises matching source rows and no resends. Collection.subscribeChanges and the source-filter-membership law govern per-key delivery when an edit remains inside or leaves the predicate.`,
    limits: `One ascending BTree index over three through five distinct finite numeric rows. A stable nested predicate getter or virtual field getter commits at most one source deletion or update. Matching, leaving, equal, unrelated and rank-changing updates cover fresh and reused row values, prefix/cursor and tracked/all-future subscription modes, and immediate/deferred source publication. No optimistic hold, replay, cleanup or external-provider claim. Concurrent prefix refill remains free.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      base: fc.integer({ min: -50, max: 50 }),
      count: fc.integer({ min: 3, max: 5 }),
      cursor: fc.boolean(),
      allFuture: fc.boolean(),
      deferred: fc.boolean(),
      action: fc.constantFrom(...orderedSourceEditNames),
    }),
    runs: 24,
    fixedSeeds: [20261201],
    states: orderedSourceEditCases.map(orderedSourceEditState),
    constructed: orderedSourceEditCases.map((shape) => ({
      name: orderedSourceEditState(shape),
      enters: [orderedSourceEditState(shape)],
      build(sample: OrderedSourceEditHistory) {
        const history = { ...sample, ...shape }
        requiredOrderedSourceEdit.set(history, orderedSourceEditState(shape))
        return history
      },
    })),
    fixed: orderedSourceEditCases.map((shape) => ({
      name: `${orderedSourceEditState(shape)} preserves installed snapshot rows`,
      history: { base: 0, count: 3, ...shape },
    })),
  },
  resolve(history) {
    const { at, rank, target }: OrderedSourceEditAction =
      orderedSourceEditActions[history.action]
    return {
      ...history,
      trigger: { at, rank },
      edit: target && {
        ...target,
        rank:
          target.rank === `outside prefix` ? history.count - 1 : target.rank,
      },
      requiredState:
        requiredOrderedSourceEdit.get(history) ??
        orderedSourceEditState(history),
    }
  },
  model(history) {
    const rows: Array<OrderedSourceEditValue> = Array.from(
      { length: history.count },
      (_, n) => ({
        id: `source-edit-${n}`,
        value: history.base + n,
        enabled: true,
        payload: `original`,
      }),
    )
    const target = history.edit?.edit === `equal` ? undefined : history.edit
    const before = target && rows[target.rank]
    const kind = target?.edit
    const after =
      before && kind !== `delete`
        ? {
            ...before,
            value:
              kind === `move below cursor`
                ? history.base - 1
                : kind === `move within prefix`
                  ? history.base + 1.5
                  : before.value,
            enabled: kind !== `leave match`,
            payload: `replacement`,
          }
        : undefined
    const source = [...rows]
    if (target) source.splice(target.rank, 1, ...(after ? [after] : []))
    const cursor = history.cursor
      ? { kind: `numeric` as const, value: history.base }
      : undefined
    const limit = history.count - 1
    // Source delivery may reserve a matching edit before selection finishes.
    // With deferred delivery, the local snapshot instead sees that installed
    // row. Original-prefix survivors and a fresh prefix are both permitted;
    // either must use current values and obey the cursor and predicate.
    const eligible = (row: OrderedSourceEditValue) =>
      row.enabled &&
      (!history.cursor || row.value! >= history.base) &&
      (history.deferred || row !== after)
    const initial = selectUnseenOrderedRows(rows, limit, cursor)
      .flatMap((row) => source.filter((current) => current.id === row.id))
      .filter(eligible)
    const fresh = selectUnseenOrderedRows(
      source.filter(eligible).sort((left, right) => left.value! - right.value!),
      limit,
      cursor,
    )
    const sourceBatch = (selected: ReadonlyArray<LimitedSnapshotRow>) =>
      after?.enabled
        ? [
            {
              type:
                history.allFuture || selected.some((row) => row.id === after.id)
                  ? `update`
                  : `insert`,
              key: after.id,
              value: after,
            },
          ]
        : before && history.allFuture
          ? [{ type: `delete`, key: before.id, value: before }]
          : []
    const nonempty = <T>(batches: Array<Array<T>>) =>
      batches.filter((batch) => batch.length > 0)
    return {
      publications: [initial, fresh].map((selected) => {
        const snapshot = selected
          .map((row) => ({ type: `insert`, key: row.id, value: row }))
          .sort((left, right) => left.key.localeCompare(right.key))
        const editBatch = sourceBatch(history.deferred ? selected : [])
        const returned = nonempty(
          history.deferred ? [snapshot] : [editBatch, snapshot],
        )
        return {
          returned,
          delivered: history.deferred
            ? nonempty([...returned, editBatch])
            : returned,
        }
      }),
      source,
      loads: 1,
      results: 1,
      error: undefined,
    }
  },
  async driver(history, observe) {
    type SourceEditRow = OrderedSourceEditValue & {
      gate: { readonly accept: boolean }
    }
    const { base, count, cursor, allFuture, deferred, trigger, edit } = history
    const limit = count - 1
    const frame = { armed: false, entered: false, finished: false }
    const predicates = new Set<number>()
    const valueReads = new Set<number>()
    const initialRows: Array<SourceEditRow> = []
    let writtenRow: SourceEditRow | undefined
    let applyEdit = (_target: NonNullable<typeof edit>) => {}
    function performEdit() {
      frame.entered = true
      if (edit) applyEdit(edit)
      frame.finished = true
    }
    let loads = 0
    let results = 0
    let error: string | undefined
    const batches: Array<
      Array<{
        type: string
        key: string
        value: ReturnType<typeof copyOrderedSourceEditValue>
      }>
    > = []
    const collection = createCollection<SourceEditRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      sync: {
        rowUpdateMode: `full`,
        sync({ begin, write, commit, markReady }) {
          applyEdit = ({ rank, edit: mutation, reuse }) => {
            const id = `source-edit-${rank}`
            begin()
            if (mutation === `delete`) write({ type: `delete`, key: id })
            else {
              const enabled = mutation !== `leave match`
              const stored = initialRows[rank]!
              const replacement: SourceEditRow = {
                id,
                value:
                  mutation === `move below cursor`
                    ? base - 1
                    : mutation === `move within prefix`
                      ? base + 1.5
                      : base + rank,
                enabled,
                payload: mutation === `equal` ? `original` : `replacement`,
                gate: { accept: enabled },
              }
              if (reuse) {
                const previousValue = { ...stored }
                Object.assign(stored, replacement)
                write({ type: `update`, value: stored, previousValue })
                writtenRow = stored
              } else {
                write({ type: `update`, value: replacement })
                writtenRow = replacement
              }
            }
            commit()
          }
          begin()
          for (let n = 0; n < count; n++) {
            const row: SourceEditRow = {
              id: `source-edit-${n}`,
              value: base + n,
              enabled: true,
              payload: `original`,
              gate: {
                get accept() {
                  if (frame.armed) {
                    predicates.add(n)
                    if (
                      !frame.entered &&
                      trigger.at === `predicate` &&
                      n === trigger.rank
                    )
                      performEdit()
                  }
                  return true
                },
              },
            }
            // The authored getter returns a stable absent virtual value. All
            // selected predicates must have run before a subsequent value
            // read can start this action. The later cut also requires the
            // earlier row's getter to have returned on its value read.
            Object.defineProperty(row, `$collectionId`, {
              get() {
                if (frame.armed && predicates.size >= limit) {
                  if (
                    !frame.entered &&
                    trigger.at === `value` &&
                    n === trigger.rank &&
                    (n === 0 || valueReads.has(0))
                  )
                    performEdit()
                  valueReads.add(n)
                }
                return undefined
              },
            })
            initialRows.push(row)
            write({ type: `insert`, value: row })
          }
          commit()
          markReady()
          return {
            loadSubset() {
              loads++
              return true
            },
            unloadSubset() {},
          }
        },
      },
    })
    collection.startSyncImmediate()
    const index = collection.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (changes.length > 0)
          batches.push(
            changes
              .map(({ type, key, value }) => ({
                type,
                key: String(key),
                value: copyOrderedSourceEditValue(value),
              }))
              .sort((left, right) => left.key.localeCompare(right.key)),
          )
      },
      {
        ...(allFuture ? { includeInitialState: false } : {}),
        whereExpression: new Func(`eq`, [
          new PropRef([`gate`, `accept`]),
          new Value(true),
        ]),
      },
    )
    subscription.setOrderByIndex(index)
    const publication = deferred ? collection._deferPublication() : undefined
    try {
      frame.armed = true
      try {
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          limit,
          minValues: cursor ? [base] : undefined,
          onLoadSubsetResult() {
            results++
          },
        })
      } catch (reason) {
        error =
          reason instanceof Error
            ? `${reason.name}: ${reason.message}`
            : String(reason)
      } finally {
        frame.armed = false
      }
      const source = [...collection.values()].map(copyOrderedSourceEditValue)
      observe(`returned`, {
        batches: batches.map((batch) => [...batch]),
        source,
        loads,
        results,
        error,
      })
      publication?.publish()
      observe(`delivered`, batches)
      if (
        frame.finished &&
        (!edit ||
          collection.base.get(`source-edit-${edit.rank}`) === writtenRow)
      )
        observe(`reach`, orderedSourceEditState(history))
    } finally {
      frame.armed = false
      publication?.discard()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredState,
      )
    )
      return violation(
        `indexed source deletion`,
        `The constructed indexed selection did not complete its source action.`,
        orderedSourceEditReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `returned`,
    )?.value
    const delivered = trace.find(
      ({ checkpoint }) => checkpoint === `delivered`,
    )?.value
    const { publications, ...result } = expected
    return publications.some(
      (publication) =>
        JSON.stringify(actual) ===
          JSON.stringify({ batches: publication.returned, ...result }) &&
        JSON.stringify(delivered) === JSON.stringify(publication.delivered),
    )
      ? pass
      : violation(
          `returned`,
          `The indexed snapshot published a missing or stale source row, or changed its unaffected publication.`,
          orderedSourceEditLaw,
          { expected, actual },
        )
  },
  calibrations: orderedSourceEditCases.map((shape) => ({
    name: `${orderedSourceEditState(shape)} rejects missing source-action reach`,
    law: orderedSourceEditReachLaw,
    history: { constructed: orderedSourceEditState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A snapshot composes the subscription predicate with its requested predicate.
 * Its local result is predicate-only unless boundedPrefix explicitly requests
 * ordered local selection. Provider order/limit hints do not silently narrow a
 * local snapshot. optimizedOnly reports unavailable instead of scanning;
 * onUnoptimized deliberately probes the index and then permits the fallback.
 *
 * This is the existing local-selection and callback-retirement contract, now
 * crossed with request options. The array model computes matching rows without
 * production classifiers. The receiving driver records callback payloads,
 * return values, exact adapter predicate masks and original-predicate release.
 * It compares at method return and after release, including throws as data so
 * a mutation cannot be credited merely for crashing the test runner.
 * A bounded failed-replay prelude retains older callback rows. The next
 * snapshot must update those rows from the installed source, including their
 * previous values, rather than suppressing them as already delivered.
 */
const snapshotBoundaryPaths = [
  `full`,
  `explicit`,
  `subscription predicate`,
  `request predicate`,
  `composed predicates`,
  `provider prefix only`,
  `bounded local prefix`,
  `optimized unavailable`,
  `optimized available`,
  `fallback`,
  `fallback after optimized-only`,
  `release exact predicate`,
  `release during load`,
  `release in result`,
  `release before fallback`,
  `optimized probe succeeds`,
  `repeat explicit`,
  `retained row`,
] as const

type SnapshotBoundaryHistory = {
  path: (typeof snapshotBoundaryPaths)[number]
  base: number
  limit: number
}
const snapshotBoundaryLaw = `Snapshots preserve composed predicates, local selection, provider request data, optimized-only admission and original-predicate release.`
const snapshotBoundaryReachLaw = `Every constructed snapshot reaches its named options boundary.`
const requiredSnapshotBoundaryPath = new WeakMap<
  SnapshotBoundaryHistory,
  SnapshotBoundaryHistory[`path`]
>()
const snapshotBoundaryConstructions = snapshotBoundaryPaths.map((path) => ({
  name: path,
  enters: [path],
  build(sample: SnapshotBoundaryHistory): SnapshotBoundaryHistory {
    const history = { ...sample, path }
    requiredSnapshotBoundaryPath.set(history, path)
    return history
  },
}))
const snapshotBoundaryRows = (
  { base }: SnapshotBoundaryHistory,
  replacement = false,
) =>
  [0, 1, 2, 3, 4].map((n) => ({
    id: `row-${n}`,
    value: base + n + (replacement ? 10 : 0),
    enabled: n !== 2,
  }))

oracleProperty({
  id: `subscription-lifecycle.snapshot-boundary`,
  law: {
    statement: snapshotBoundaryLaw,
    authority: `CollectionSubscription.requestSnapshot and RequestSnapshotOptions; ARCHITECTURE.md, Ordered requests, continuation and recovery (predicate-only local snapshots and boundedPrefix), Demand grouping and ownership (original request identity), and Replay participants (callback retirement).`,
    limits: `Five ascending numeric rows, one boolean subscription predicate, one numeric request predicate, a finite optional prefix, literal-true request results and one original-predicate release. One held failed-replay prelude supplies retained rows; broader replay and source lifetimes stay with the adjacent lifecycle publication properties.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...snapshotBoundaryPaths),
      base: fc.integer({ min: -50, max: 50 }),
      limit: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 32,
    fixedSeeds: [20261201],
    states: snapshotBoundaryPaths,
    constructed: snapshotBoundaryConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredPath: requiredSnapshotBoundaryPath.get(history) ?? history.path,
  }),
  model(history) {
    const subscriptionPredicate =
      history.path === `subscription predicate` ||
      history.path === `composed predicates` ||
      history.path === `release exact predicate` ||
      history.path === `release during load`
    const requestPredicate = ![
      `full`,
      `explicit`,
      `subscription predicate`,
      `provider prefix only`,
      `bounded local prefix`,
      `repeat explicit`,
    ].includes(history.path)
    const bounded = history.path === `bounded local prefix`
    const unavailable = history.path === `optimized unavailable`
    const retired =
      history.path === `release during load` ||
      history.path === `release in result` ||
      history.path === `release before fallback`
    const retained = history.path === `retained row`
    const filtered = snapshotBoundaryRows(history, retained).filter(
      (row) =>
        (!subscriptionPredicate || row.enabled) &&
        (!requestPredicate || row.value >= history.base + 1),
    )
    const selected =
      unavailable || retired
        ? []
        : bounded
          ? filtered.slice(0, history.limit)
          : filtered
    const provider = !bounded
    return {
      returned: retired || unavailable ? false : true,
      nextFull: history.path === `full` ? false : undefined,
      rows: selected.map((row) => ({
        type: retained && row.id !== `row-0` ? `update` : `insert`,
        key: row.id,
        value: row,
        ...(retained && row.id !== `row-0`
          ? { previousValue: { ...row, value: row.value - 10 } }
          : {}),
      })),
      loads: history.path === `repeat explicit` ? 2 : Number(provider),
      results:
        history.path === `full` || history.path === `release during load`
          ? 0
          : 1,
      fallbacks:
        history.path === `fallback` ||
        history.path === `fallback after optimized-only`
          ? 1
          : 0,
      unloads: history.path === `release exact predicate` || retired ? 1 : 0,
      request: provider
        ? {
            where: snapshotBoundaryRows(history, retained).map(
              (row) =>
                (!subscriptionPredicate || row.enabled) &&
                (!requestPredicate || row.value >= history.base + 1),
            ),
            ordered: history.path === `provider prefix only`,
            finite: history.path === `provider prefix only`,
            sameSubscription: true,
          }
        : undefined,
    }
  },
  async driver(history, observe) {
    const loads: Array<LoadSubsetOptions> = []
    let unloads = 0
    let results = 0
    let fallbacks = 0
    let sourceStarts = 0
    let holdLoads = false
    let writeReplacement = () => {}
    const replay = createDeferred<void>()
    void replay.promise.catch(() => {})
    const batches: Array<unknown> = []
    const subWhere = [
      `subscription predicate`,
      `composed predicates`,
      `release exact predicate`,
      `release during load`,
    ].includes(history.path)
      ? new Func<boolean>(`eq`, [new PropRef([`enabled`]), new Value(true)])
      : undefined
    const requestWhere = ![
      `full`,
      `explicit`,
      `subscription predicate`,
      `provider prefix only`,
      `bounded local prefix`,
      `repeat explicit`,
    ].includes(history.path)
      ? new Func<boolean>(`gte`, [
          new PropRef([`value`]),
          new Value(history.base + 1),
        ])
      : undefined
    const bounded = history.path === `bounded local prefix`
    const source = createCollection<LimitedSnapshotRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: bounded ? `eager` : `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          if (sourceStarts++ === 0) {
            begin()
            for (const row of snapshotBoundaryRows(history))
              write({ type: `insert`, value: { ...row } })
            commit()
          }
          writeReplacement = () => {
            begin()
            for (const row of snapshotBoundaryRows(history, true))
              write({ type: `update`, value: { ...row } })
            commit()
          }
          markReady()
          return {
            loadSubset(options) {
              loads.push(options)
              if (holdLoads) return replay.promise
              if (history.path === `release during load`)
                subscription.releaseSnapshot(requestWhere!)
              return true
            },
            unloadSubset() {
              unloads++
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    if (
      bounded ||
      history.path === `optimized available` ||
      history.path === `optimized probe succeeds` ||
      history.path === `provider prefix only`
    )
      source.createIndex((row) => row.value, { indexType: BTreeIndex })
    const subscription = source.subscribeChanges(
      (changes) =>
        batches.push(
          ...changes.map(({ type, key, value, previousValue }) => ({
            type,
            key,
            value: copyLimitedSnapshotRow(value),
            ...(previousValue === undefined
              ? {}
              : { previousValue: copyLimitedSnapshotRow(previousValue) }),
          })),
        ),
      { includeInitialState: false, whereExpression: subWhere },
    )
    let returned: boolean | undefined
    let nextFull: boolean | undefined
    let error: string | undefined
    try {
      if (history.path === `retained row`) {
        subscription.requestSnapshot({ where: requestWhere })
        batches.length = 0
        holdLoads = true
        void source.reload().catch(() => {})
        await flushPromises()
        writeReplacement()
        replay.reject(new Error(`retained replacement failed`))
        await flushPromises()
        subscription.releaseSnapshot(requestWhere!)
        holdLoads = false
        loads.length = 0
        unloads = 0
      }
      try {
        if (history.path === `full`) returned = subscription.requestSnapshot()
        else
          returned = subscription.requestSnapshot({
            ...(requestWhere ? { where: requestWhere } : {}),
            ...(history.path === `provider prefix only` || bounded
              ? { orderBy: valueOrderBy(), limit: history.limit }
              : {}),
            ...(bounded ? { boundedPrefix: true } : {}),
            optimizedOnly:
              history.path === `optimized unavailable` ||
              history.path === `optimized available` ||
              history.path === `fallback after optimized-only`,
            onLoadSubsetResult(_result, _options, release) {
              results++
              if (
                history.path === `release in result` ||
                history.path === `release before fallback`
              )
                release()
            },
            ...(history.path === `fallback` ||
            history.path === `fallback after optimized-only` ||
            history.path === `optimized probe succeeds` ||
            history.path === `release before fallback`
              ? {
                  onUnoptimized() {
                    fallbacks++
                  },
                }
              : {}),
          })
        if (history.path === `full`) nextFull = subscription.requestSnapshot({})
        if (history.path === `repeat explicit`) subscription.requestSnapshot({})
        if (history.path === `release exact predicate`)
          subscription.releaseSnapshot(requestWhere!)
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure)
      }
      const load = loads[0]
      observe(`snapshot returned`, {
        returned,
        nextFull,
        rows: batches,
        loads: loads.length,
        results,
        fallbacks,
        unloads,
        request: load
          ? {
              where: snapshotBoundaryRows(
                history,
                history.path === `retained row`,
              ).map(
                (row) =>
                  load.where === undefined ||
                  evaluateReferenceExpression(load.where, row) === true,
              ),
              ordered:
                load.orderBy?.length === 1 &&
                load.orderBy[0]?.expression.type === `ref` &&
                load.orderBy[0].expression.path.join(`.`) === `value`,
              finite:
                typeof load.limit === `number` &&
                Number.isFinite(load.limit) &&
                load.limit >= history.limit &&
                load.limit <= history.limit + 5,
              sameSubscription: load.subscription === subscription,
            }
          : undefined,
        ...(error === undefined ? {} : { error }),
      })
      observe(`reach`, history.path)
    } finally {
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredPath,
      )
    )
      return violation(
        `snapshot admission`,
        `The generated snapshot options path was not observed.`,
        snapshotBoundaryReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `snapshot returned`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `snapshot returned`,
          `The local snapshot or provider handoff disagreed with the independent predicate and admission laws.`,
          snapshotBoundaryLaw,
          { expected, actual },
        )
  },
  calibrations: snapshotBoundaryConstructions.map(({ name }) => ({
    name: `${name}: rejects missing snapshot reach`,
    law: snapshotBoundaryReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Source publication may execute a user getter or an earlier subscriber before
 * it calls the target subscriber. Reentered local snapshot delivery must not
 * cause the source batch to publish each key twice. Active predicate getters
 * return stable values. Reentry is one snapshot or retirement action.
 * This is the no-resend law at the source-to-snapshot receiving boundary.
 *
 * The model is the authored inserted array: one insert per source key. The
 * recorder retains every nonempty callback and every occurrence; it never
 * folds duplicate observations into a Map. The nested gate is premise control,
 * not part of the compared payload. Broader getter behavior is outside this
 * bounded source-filter history.
 * The selected callback can instead unsubscribe or clean up the source. Neither
 * retiring action permits the interrupted batch to call the target afterward.
 * A root getter in a partial update runs while its new row is copied, before
 * that write applies. Cleanup there abandons the transaction with AbortError.
 * Insertion enrichment and receiving subscribers run after rows, metadata and
 * indexes apply; retirement there preserves the literal-true applied receipt.
 * The driver records those independent reads before retirement, the raw receipt
 * carrier and its settlement, and the empty source after cleanup. Subscriber
 * delivery withheld by retirement is separate from source application.
 * Rows, index keys and metadata establish each probe's application cut. That
 * is a receiving-path premise, not a promise about all getter evaluation times.
 * The receiving variants are predicate evaluation, a stable root getter in
 * production mode, and an earlier direct subscriber's change callback. The
 * insertion root-getter stack probe reached event enrichment; partial updates
 * read it while copying the new row before installation. Root getters arm only
 * after the adapter has submitted its writes, so an admission-time read cannot
 * silently substitute for a publication path. The earlier subscriber variant
 * requires exactly one earlier callback before judging the target's delivery.
 * That callback can retire a target whose nested predicate would then clean
 * up the source. The stopped target cannot change the source's public rows
 * or status. This observes source state, not a getter-read count.
 * Cleanup can restart from its final public status event. That variant keeps
 * the source ready again before the interrupted sender resumes, distinguishing
 * sync-run ownership from a check of the current Collection status alone.
 */
const snapshotReentryLaw = `A local snapshot reentered during source publication does not duplicate the source batch's reserved keys.`
const snapshotReentryReachLaw = `The source batch enters its selected receiving callback after write admission, at the constructed source-application cut, and performs the selected snapshot or retirement action.`
type SnapshotReentryHistory = {
  base: number
  count: number
  allFuture: boolean
  update: boolean
  retire: `none` | `unsubscribe` | `cleanup` | `cleanup restart`
  stage: `predicate` | `root getter` | `prior subscriber`
  predicateAfterRetirement: boolean
}
const snapshotReentryState = (
  allFuture: boolean,
  update: boolean,
  retire: SnapshotReentryHistory[`retire`] = `none`,
  stage: SnapshotReentryHistory[`stage`] = `predicate`,
  predicateAfterRetirement = false,
) =>
  `${allFuture ? `all-future` : `tracked`} source ${update ? `update` : `insert`} reentry${retire === `none` ? `` : ` ${retire}`}${stage === `predicate` ? `` : ` ${stage}`}${predicateAfterRetirement && stage === `prior subscriber` && retire === `unsubscribe` ? ` retired predicate` : ``}`
const snapshotReentryCases = [false, true]
  .flatMap((allFuture) =>
    [false, true].flatMap((update) =>
      ([`none`, `unsubscribe`, `cleanup`, `cleanup restart`] as const).flatMap(
        (retire) =>
          ([`predicate`, `root getter`, `prior subscriber`] as const).map(
            (stage) => ({ allFuture, update, retire, stage }),
          ),
      ),
    ),
  )
  .flatMap((shape) =>
    (shape.stage === `prior subscriber` && shape.retire === `unsubscribe`
      ? [false, true]
      : [false]
    ).map((predicateAfterRetirement) => ({
      ...shape,
      predicateAfterRetirement,
    })),
  )
const snapshotReentryRetirementLaw = `A receiving callback that retires the target subscription or sync run permits no later target callback for that source batch; a stopped target's predicate cannot change the source's public rows or status.`
const snapshotReentryApplicationLaw = `Cleanup abandons a source transaction before its writes apply, while retirement after source application preserves its synchronous applied receipt; no abandoned continuation repopulates the cleaned source.`
const requiredSnapshotReentryState = new WeakMap<
  SnapshotReentryHistory,
  string
>()
oracleProperty({
  id: `subscription-lifecycle.snapshot-source-reentry`,
  law: {
    statement: snapshotReentryLaw,
    authority: `CollectionSubscription.requestSnapshot's no-resend contract, Collection.subscribeChanges' per-key causal batches and SyncAppliedReceipt's visibility/abandonment contract; ARCHITECTURE.md, Coherent publication, Cleanup law 14, Replay participants' one-shot subscription teardown, and the existing snapshot-selection law above.`,
    limits: `One on-demand source batch with one to three freshly matching keys (inserts or partial updates of nonmatching rows); receiving callbacks are a stable nested predicate getter in development, a production root value getter armed after write admission (at insertion enrichment or pre-installation partial-update copying), or one earlier direct subscriber. That earlier subscriber can unsubscribe a target whose nested predicate would then clean up the source. The callback makes one synchronous snapshot, unsubscribe, or cleanup, optionally restarting at the final cleaned-up status event. Controlled adapter results are literal true. Source-application observations include one explicit boolean index and row metadata. Compared row data are id, value and enabled.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.emitEvents`,
    `src/collection/changes.ts#CollectionChangesManager.publishEvents`,
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/subscription.ts#CollectionSubscription.filterAndFlipChanges`,
  ],
  histories: {
    arbitrary: fc.record({
      base: fc.integer({ min: -100, max: 100 }),
      count: fc.integer({ min: 1, max: 3 }),
      allFuture: fc.boolean(),
      update: fc.boolean(),
      predicateAfterRetirement: fc.boolean(),
      stage: fc.constantFrom(
        `predicate` as const,
        `root getter` as const,
        `prior subscriber` as const,
      ),
      retire: fc.constantFrom(
        `none` as const,
        `unsubscribe` as const,
        `cleanup` as const,
        `cleanup restart` as const,
      ),
    }),
    runs: 16,
    fixedSeeds: [20261201],
    states: snapshotReentryCases.map(
      ({ allFuture, update, retire, stage, predicateAfterRetirement }) =>
        snapshotReentryState(
          allFuture,
          update,
          retire,
          stage,
          predicateAfterRetirement,
        ),
    ),
    constructed: snapshotReentryCases.flatMap((shape) => {
      const state = snapshotReentryState(
        shape.allFuture,
        shape.update,
        shape.retire,
        shape.stage,
        shape.predicateAfterRetirement,
      )
      return Array.from(
        { length: shape.predicateAfterRetirement ? 5 : 1 },
        (_, index) => ({
          name: shape.predicateAfterRetirement ? `${state}/${index}` : state,
          enters: [state],
          build: (sample: SnapshotReentryHistory) => {
            const history = { ...sample, ...shape }
            requiredSnapshotReentryState.set(history, state)
            return history
          },
        }),
      )
    }),
    fixed: snapshotReentryCases.map((shape) => ({
      name: `${snapshotReentryState(shape.allFuture, shape.update, shape.retire, shape.stage, shape.predicateAfterRetirement)} ${shape.retire === `none` ? `publishes one insert` : `stops publication`}`,
      history: { base: 0, count: 1, ...shape },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredSnapshotReentryState.get(history) ??
      snapshotReentryState(
        history.allFuture,
        history.update,
        history.retire,
        history.stage,
        history.predicateAfterRetirement,
      ),
  }),
  model: ({
    base,
    count,
    retire,
    stage,
    update,
    predicateAfterRetirement,
  }) => ({
    beforeAction: {
      rows: Array.from({ length: count }, (_, n) => ({
        id: `nested-${n}`,
        value: base + n - (stage === `root getter` && update ? 10 : 0),
        enabled: !(stage === `root getter` && update),
      })),
      indexed:
        stage === `root getter` && update
          ? []
          : Array.from({ length: count }, (_, n) => `nested-${n}`),
      metadata: Array.from(
        { length: count },
        () => !(stage === `root getter` && update),
      ),
    },
    rows:
      retire === `none`
        ? Array.from({ length: count }, (_, n) => ({
            type: `insert`,
            key: `nested-${n}`,
            value: { id: `nested-${n}`, value: base + n, enabled: true },
          }))
        : [],
    nonemptyBatches: retire === `none` ? 1 : 0,
    afterRetiredTarget:
      predicateAfterRetirement &&
      stage === `prior subscriber` &&
      retire === `unsubscribe`
        ? {
            status: `ready`,
            rows: Array.from({ length: count }, (_, n) => ({
              id: `nested-${n}`,
              value: base + n,
              enabled: true,
            })),
          }
        : undefined,
    loads: retire === `none` ? 1 : 0,
    returned: retire === `none` ? true : undefined,
    cleanupStatus:
      retire === `cleanup restart`
        ? `ready`
        : retire === `cleanup`
          ? `cleaned-up`
          : undefined,
    receipt:
      (retire === `cleanup` || retire === `cleanup restart`) &&
      stage === `root getter` &&
      update
        ? { kind: `promise`, outcome: `aborted` }
        : { kind: `true`, outcome: `applied` },
    afterCleanup:
      retire === `cleanup` || retire === `cleanup restart`
        ? {
            rows: [],
            indexes: 0,
            metadata: Array.from({ length: count }, () => null),
          }
        : undefined,
  }),
  async driver(
    { base, count, allFuture, update, retire, stage, predicateAfterRetirement },
    observe,
  ) {
    type ReentryRow = LimitedSnapshotRow & {
      gate: { readonly accept: boolean }
    }
    let sourceWrite = (
      _rows: Array<ReentryRow>,
      _type?: `insert` | `update`,
    ) => {}
    let loads = 0
    const nested = {
      entered: false,
      afterAdmission: false,
      writesSubmitted: false,
      retired: false,
    }
    let returned: boolean | undefined
    const cleanupWait: { promise?: Promise<void> } = {}
    let unexpectedError: string | undefined
    const sourceFailure = (error: unknown) => {
      if (
        (retire === `cleanup` || retire === `cleanup restart`) &&
        error instanceof Error &&
        error.name === `AbortError`
      )
        return
      unexpectedError =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
    }
    const rows: Array<{
      type: string
      key: string | number
      value?: LimitedSnapshotRow
    }> = []
    let nonemptyBatches = 0
    const receiving = { earlierCallbacks: 0, restarts: 0 }
    const receipt = {
      kind: `absent` as `absent` | `true` | `promise` | `invalid`,
      outcome: `absent` as
        `absent` | `pending` | `applied` | `aborted` | `failed`,
    }
    let readMetadata = (_key: string): unknown => undefined
    const source = createCollection<ReentryRow>({
      getKey: ({ id }) => id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, metadata }) {
          readMetadata = (key) => metadata!.row.get(key)
          sourceWrite = (inserted, type = `insert`) => {
            nested.writesSubmitted = false
            begin()
            for (const value of inserted) {
              write({ type, value })
              metadata!.row.set(value.id, value.enabled)
            }
            nested.writesSubmitted = true
            receipt.kind = `absent`
            receipt.outcome = `pending`
            const result = commit()
            receipt.kind =
              result === true
                ? `true`
                : result instanceof Promise
                  ? `promise`
                  : `invalid`
            if (result === true) receipt.outcome = `applied`
            else if (result instanceof Promise)
              void result.then(
                () => {
                  receipt.outcome = `applied`
                },
                (error: unknown) => {
                  receipt.outcome =
                    error instanceof Error && error.name === `AbortError`
                      ? `aborted`
                      : `failed`
                  sourceFailure(error)
                },
              )
          }
          markReady()
          return {
            loadSubset() {
              loads++
              return true
            },
            unloadSubset() {},
          }
        },
      },
    })
    source.startSyncImmediate()
    const enabledIndex = source.createIndex((row) => row.enabled, {
      indexType: BTreeIndex,
    })
    const sourceView = () => ({
      rows: [...source.values()].map(copyLimitedSnapshotRow),
      indexed: [...enabledIndex.lookup(`eq`, true)].sort(),
      metadata: Array.from(
        { length: count },
        (_, n) => readMetadata(`nested-${n}`) ?? null,
      ),
    })
    let beforeAction: ReturnType<typeof sourceView> | undefined
    if (update)
      sourceWrite(
        Array.from({ length: count }, (_, n) => ({
          id: `nested-${n}`,
          value: base + n - 10,
          enabled: false,
          gate: { accept: false },
        })),
      )
    const earlier =
      stage === `prior subscriber`
        ? source.subscribeChanges(
            (changes) => {
              if (changes.length === 0) return
              receiving.earlierCallbacks++
              reenter()
            },
            { includeInitialState: false },
          )
        : undefined
    const subscription = source.subscribeChanges(
      (changes) => {
        if (changes.length > 0) nonemptyBatches++
        rows.push(
          ...changes.map(({ type, key, value }) => ({
            type,
            key,
            value: copyLimitedSnapshotRow(value),
          })),
        )
      },
      {
        includeInitialState: allFuture ? false : undefined,
        whereExpression: new Func(`eq`, [
          new PropRef([`gate`, `accept`]),
          new Value(true),
        ]),
      },
    )
    const reenter = () => {
      if (nested.entered) return
      nested.entered = true
      nested.afterAdmission = nested.writesSubmitted
      beforeAction = sourceView()
      if (retire === `unsubscribe`) {
        subscription.unsubscribe()
        nested.retired = true
      } else if (retire === `cleanup` || retire === `cleanup restart`) {
        cleanupWait.promise = source.cleanup()
        void cleanupWait.promise.catch(sourceFailure)
      } else returned = subscription.requestSnapshot({})
    }
    const stopRestart = source.on(`status:change`, ({ status }) => {
      if (status === `cleaned-up` && retire === `cleanup restart`) {
        source.startSyncImmediate()
        receiving.restarts++
      }
    })
    try {
      // Production mode removes the dev-only checkReusedRow read. The root
      // insertion getter then runs at event enrichment, as the stack probe
      // established. Reads during write admission keep the action disarmed.
      // A partial update copies its new row before installing that write.
      if (stage === `root getter`) vi.stubEnv(`NODE_ENV`, `production`)
      try {
        sourceWrite(
          Array.from({ length: count }, (_, n) => {
            const value: ReentryRow = {
              id: `nested-${n}`,
              value: base + n,
              enabled: true,
              gate:
                stage === `predicate` ||
                (stage === `prior subscriber` && predicateAfterRetirement)
                  ? {
                      get accept() {
                        if (stage === `predicate`) reenter()
                        else if (nested.retired && !cleanupWait.promise) {
                          cleanupWait.promise = source.cleanup()
                          void cleanupWait.promise.catch(sourceFailure)
                        }
                        return true
                      },
                    }
                  : { accept: true },
            }
            if (stage === `root getter`)
              Object.defineProperty(value, `value`, {
                enumerable: true,
                get() {
                  if (nested.writesSubmitted) reenter()
                  return base + n
                },
              })
            return value
          }),
          update ? `update` : `insert`,
        )
      } catch (error) {
        sourceFailure(error)
      } finally {
        if (stage === `root getter`) vi.unstubAllEnvs()
      }
      if (cleanupWait.promise) await cleanupWait.promise.catch(sourceFailure)
      await flushPromises()
      observe(`source publication`, {
        beforeAction,
        // This law preserves multiplicity, not order between different keys.
        rows: [...rows].sort((left, right) =>
          String(left.key).localeCompare(String(right.key)),
        ),
        nonemptyBatches,
        afterRetiredTarget:
          predicateAfterRetirement &&
          stage === `prior subscriber` &&
          retire === `unsubscribe`
            ? {
                status: source.status,
                rows: [...source.values()].map(copyLimitedSnapshotRow),
              }
            : undefined,
        loads,
        returned,
        cleanupStatus:
          retire === `cleanup` || retire === `cleanup restart`
            ? source.status
            : undefined,
        receipt: { ...receipt },
        // A retired index reference may retain its old snapshot. Cleanup owns
        // the source's active index registry, not that external reference.
        afterCleanup:
          retire === `cleanup` || retire === `cleanup restart`
            ? {
                rows: [...source.values()].map(copyLimitedSnapshotRow),
                indexes: source.getIndexMetadata().length,
                metadata: Array.from(
                  { length: count },
                  (_, n) => readMetadata(`nested-${n}`) ?? null,
                ),
              }
            : undefined,
        ...(unexpectedError === undefined ? {} : { error: unexpectedError }),
      })
      if (
        nested.entered &&
        nested.afterAdmission &&
        (stage !== `prior subscriber` || receiving.earlierCallbacks === 1) &&
        (retire !== `cleanup restart` || receiving.restarts === 1) &&
        loads === (retire === `none` ? 1 : 0)
      )
        observe(
          `reach`,
          snapshotReentryState(
            allFuture,
            update,
            retire,
            stage,
            predicateAfterRetirement,
          ),
        )
    } finally {
      stopRestart()
      subscription.unsubscribe()
      earlier?.unsubscribe()
      await source.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredState,
      )
    )
      return violation(
        `source receiving callback`,
        `The selected receiving callback did not perform its action after write admission.`,
        snapshotReentryReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `source publication`,
    )?.value
    const application = (value: unknown) => {
      const observed = value as typeof expected | undefined
      return (
        observed && {
          receipt: observed.receipt,
          afterCleanup: observed.afterCleanup,
        }
      )
    }
    if (
      JSON.stringify((actual as typeof expected | undefined)?.beforeAction) !==
      JSON.stringify(expected.beforeAction)
    )
      return violation(
        `source receiving callback`,
        `The receiving probe did not enter its constructed source-application cut.`,
        snapshotReentryReachLaw,
      )
    if (
      JSON.stringify(application(actual)) !==
      JSON.stringify(application(expected))
    )
      return violation(
        `source application`,
        `Source rows, index, metadata, receipt or cleanup state disagreed with application before retirement.`,
        snapshotReentryApplicationLaw,
        { expected: application(expected), actual: application(actual) },
      )
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `source publication`,
          `Source publication and its receiving callback disagreed with key multiplicity or retirement.`,
          history.retire === `none`
            ? snapshotReentryLaw
            : snapshotReentryRetirementLaw,
          { expected, actual },
        )
  },
  calibrations: snapshotReentryCases.flatMap((shape) => {
    const state = snapshotReentryState(
      shape.allFuture,
      shape.update,
      shape.retire,
      shape.stage,
      shape.predicateAfterRetirement,
    )
    return Array.from(
      { length: shape.predicateAfterRetirement ? 5 : 1 },
      (_, index) => ({
        name: `${state}${shape.predicateAfterRetirement ? `/${index}` : ``}: rejects absent receiving callback`,
        law: snapshotReentryReachLaw,
        history: {
          constructed: shape.predicateAfterRetirement
            ? `${state}/${index}`
            : state,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      }),
    )
  }),
})

/**
 * A source predicate describes membership, independently of which keys a
 * snapshot selected. Entering the predicate inserts; leaving it deletes;
 * staying inside updates. A tracked subscriber that never selected the old
 * row receives an insert instead of an update and receives no unseen delete.
 * An all-future subscriber treats existing rows as seen without emitting an
 * initial snapshot. A full or explicit snapshot actually selects those rows.
 * These rules come from subscribeChanges' initial-state semantics and this
 * owner's no-resend/key-selection contract, not the production classifiers.
 *
 * The finite transition grammar crosses all four predicate-membership pairs
 * with insertion/deletion and four selection modes. Compound histories repeat
 * a key across commits before one deferral publishes them. A later insertion
 * after a net deletion also checks the next publication's key ownership.
 * Row count and payloads
 * stay generated. The reference computes expected source membership and event
 * kinds from the before/after rows. The driver submits real sync writes and
 * records every callback occurrence, including previousValue. Observations
 * ignore virtual properties and order between different keys only. This
 * judges one published source batch, without replay, callback reentry, optimistic
 * writes, framework scheduling or network-provider claims.
 */
const sourceMembershipTransitions = [
  { name: `insert matching`, before: undefined, after: true },
  { name: `insert excluded`, before: undefined, after: false },
  { name: `update remains matching`, before: true, after: true },
  { name: `update enters`, before: false, after: true },
  { name: `update exits`, before: true, after: false },
  { name: `update remains excluded`, before: false, after: false },
  { name: `delete matching`, before: true, after: undefined },
  { name: `delete excluded`, before: false, after: undefined },
  {
    name: `insert then update`,
    before: undefined,
    between: [true],
    after: true,
  },
  {
    name: `insert delete reinsert`,
    before: undefined,
    between: [true, undefined],
    after: true,
  },
  {
    name: `update delete reinsert`,
    before: true,
    between: [true, undefined],
    after: true,
  },
  {
    name: `insert then delete`,
    before: undefined,
    between: [true],
    after: undefined,
  },
  {
    name: `insert delete then published reinsert`,
    before: undefined,
    between: [true],
    after: undefined,
    reinsertAfterPublication: true,
  },
] as const
const sourceMembershipModes = [
  `tracked`,
  `selected`,
  `all-future`,
  `full`,
] as const
type SourceMembershipHistory = {
  transition: (typeof sourceMembershipTransitions)[number]
  mode: (typeof sourceMembershipModes)[number]
  count: number
  base: number
}
const sourceMembershipState = ({ mode, transition }: SourceMembershipHistory) =>
  `${mode}: ${transition.name}`
const sourceMembershipCases = sourceMembershipModes.flatMap((mode) =>
  sourceMembershipTransitions.map((transition) => ({ mode, transition })),
)
const sourceMembershipLaw = `Source predicate membership and prior selection determine each delivered event's kind, value and previous value, with no duplicate or excluded occurrence.`
const sourceMembershipReachLaw = `Each constructed source-membership history applies its declared transition after the selected initial-state mode is established.`
const requiredSourceMembership = new WeakMap<SourceMembershipHistory, string>()
const sourceMembershipConstructions = sourceMembershipCases.flatMap(
  ({ mode, transition }) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${mode}: ${transition.name}/${index}`,
      enters: [`${mode}: ${transition.name}`],
      build(sample: SourceMembershipHistory) {
        const history = { ...sample, mode, transition }
        requiredSourceMembership.set(history, sourceMembershipState(history))
        return history
      },
    })),
)
oracleProperty({
  id: `subscription-lifecycle.source-filter-membership`,
  law: {
    statement: sourceMembershipLaw,
    authority: `Collection.subscribeChanges and SubscribeChangesOptions.includeInitialState; this owner's snapshot-selection and per-key causal publication contract.`,
    limits: `One literal-true on-demand adapter and one through three source commits over one through three string keys with a boolean predicate and finite numeric payloads. Publication deferral combines their initial sequence; a net deletion can be followed by another publication that reinserts the same keys. Modes are unselected tracked, explicitly selected, all-future and full-state selection. Repeated keys keep their per-key causal order. No replay, callback reentry, optimistic mutation or real-provider claim.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.emitEvents`,
    `src/collection/subscription.ts#CollectionSubscription.filterAndFlipChanges`,
    `src/collection/change-events.ts#createChangeFilter`,
  ],
  histories: {
    arbitrary: fc.record({
      transition: fc.constantFrom(...sourceMembershipTransitions),
      mode: fc.constantFrom(...sourceMembershipModes),
      count: fc.integer({ min: 1, max: 3 }),
      base: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [20261201],
    states: sourceMembershipCases.map(
      ({ mode, transition }) => `${mode}: ${transition.name}`,
    ),
    constructed: sourceMembershipConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredSourceMembership.get(history) ?? sourceMembershipState(history),
  }),
  model({ mode, transition, count, base }) {
    const phases = [
      ...(`between` in transition ? transition.between : []),
      transition.after,
    ]
    const sourceRows = Array.from({ length: count }, (_, index) => ({
      id: `membership-${index}`,
      value: base + index + 10 * phases.length,
      enabled: transition.after,
    })).filter(() => transition.after !== undefined)
    // Each key has one independent membership history. A delivered insert
    // establishes selection for later updates; a delivered delete releases it.
    const events = Array.from({ length: count }, (_, index) => {
      let selected = mode !== `tracked`
      let before: boolean | undefined = transition.before
      const changes: Array<{
        type: string
        key: string
        value: { id: string; value: number; enabled: boolean | undefined }
        previousValue?: {
          id: string
          value: number
          enabled: boolean | undefined
        }
      }> = []
      for (const [step, after] of phases.entries()) {
        const previous = {
          id: `membership-${index}`,
          value: base + index + 10 * step,
          enabled: before,
        }
        const value = {
          id: previous.id,
          value: base + index + 10 * (step + 1),
          enabled: after,
        }
        if (after === true) {
          changes.push(
            before === true && selected
              ? {
                  type: `update`,
                  key: value.id,
                  value,
                  previousValue: previous,
                }
              : { type: `insert`, key: value.id, value },
          )
          selected = true
        } else if (before === true) {
          if (selected)
            changes.push({ type: `delete`, key: previous.id, value: previous })
          selected = false
        }
        before = after
      }
      return changes
    }).flat()
    const publication = {
      sourceRows,
      events,
      heldCallbacks: 0,
      nonemptyBatches: events.length > 0 ? 1 : 0,
      publicationError: false,
    }
    if (`reinsertAfterPublication` in transition) {
      const nextRows = Array.from({ length: count }, (_, index) => ({
        id: `membership-${index}`,
        value: base + index + 10 * (phases.length + 1),
        enabled: true,
      }))
      return {
        ...publication,
        next: {
          sourceRows: nextRows,
          events: nextRows.map((value) => ({
            type: `insert`,
            key: value.id,
            value,
          })),
          heldCallbacks: 0,
          nonemptyBatches: 1,
          publicationError: false,
        },
      }
    }
    return publication
  },
  async driver({ transition, mode, count, base }, observe) {
    type MembershipRow = { id: string; value: number; enabled: boolean }
    let operations!: {
      begin: () => void
      write: (
        message:
          | { type: `insert` | `update`; value: MembershipRow }
          | { type: `delete`; key: string },
      ) => void
      commit: () => true | Promise<void>
    }
    let loads = 0
    const source = createCollection<MembershipRow>({
      getKey: (row) => row.id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, write, commit, markReady }) {
          operations = { begin, write, commit }
          if (transition.before !== undefined) {
            begin()
            for (let index = 0; index < count; index++)
              write({
                type: `insert`,
                value: {
                  id: `membership-${index}`,
                  value: base + index,
                  enabled: transition.before,
                },
              })
            commit()
          }
          markReady()
          return {
            loadSubset: () => {
              loads++
              return true
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const events: Array<{
      type: string
      key: string | number
      value: ReturnType<typeof copyLimitedSnapshotRow>
      previousValue?: ReturnType<typeof copyLimitedSnapshotRow>
    }> = []
    let nonemptyBatches = 0
    // Count every callback at entry: an early empty batch is still a
    // notification before the held publication is released.
    let callbacks = 0
    const subscription = source.subscribeChanges(
      (changes) => {
        callbacks++
        if (changes.length > 0) nonemptyBatches++
        for (const change of changes)
          events.push({
            type: change.type,
            key: change.key,
            value: copyLimitedSnapshotRow(change.value),
            ...(change.type === `update`
              ? { previousValue: copyLimitedSnapshotRow(change.previousValue) }
              : {}),
          })
      },
      {
        whereExpression: new Func(`eq`, [
          new PropRef([`enabled`]),
          new Value(true),
        ]),
        ...(mode === `all-future` ? { includeInitialState: false } : {}),
      },
    )
    try {
      const selected =
        mode === `full`
          ? subscription.requestSnapshot()
          : mode === `selected`
            ? subscription.requestSnapshot({})
            : undefined
      events.length = 0
      nonemptyBatches = 0
      callbacks = 0
      let heldCallbacks = 0
      let publicationError = false
      const held = source._deferPublication()
      try {
        const phases = [
          ...(`between` in transition ? transition.between : []),
          transition.after,
        ]
        let before: boolean | undefined = transition.before
        for (const [step, after] of phases.entries()) {
          operations.begin()
          for (let index = 0; index < count; index++) {
            if (after === undefined)
              operations.write({ type: `delete`, key: `membership-${index}` })
            else
              operations.write({
                type: before === undefined ? `insert` : `update`,
                value: {
                  id: `membership-${index}`,
                  value: base + index + 10 * (step + 1),
                  enabled: after,
                },
              })
          }
          await operations.commit()
          before = after
        }
        heldCallbacks = callbacks
        held.publish()
      } catch {
        // Legal source transactions must publish without a filter failure.
        // Record an unexpected failure so the same membership comparison
        // judges partial/missing delivery instead of losing it as a driver error.
        publicationError = true
      } finally {
        held.discard()
      }
      const capture = () => ({
        sourceRows: [...source.values()]
          .map(copyLimitedSnapshotRow)
          .sort((left, right) => left!.id.localeCompare(right!.id)),
        events: [...events].sort((left, right) =>
          String(left.key).localeCompare(String(right.key)),
        ),
        heldCallbacks,
        nonemptyBatches,
        publicationError,
      })
      const publication = capture()
      let next: ReturnType<typeof capture> | undefined
      if (`reinsertAfterPublication` in transition) {
        events.length = 0
        nonemptyBatches = 0
        publicationError = false
        try {
          operations.begin()
          for (let index = 0; index < count; index++)
            operations.write({
              type: `insert`,
              value: {
                id: `membership-${index}`,
                value: base + index + 30,
                enabled: true,
              },
            })
          await operations.commit()
        } catch {
          publicationError = true
        }
        next = capture()
      }
      observe(`source batch`, { ...publication, ...(next ? { next } : {}) })
      if (
        mode === `selected` || mode === `full`
          ? selected === true && loads === 1
          : selected === undefined && loads === 0
      )
        observe(
          `reach`,
          sourceMembershipState({ transition, mode, count, base }),
        )
    } finally {
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `source membership reach`,
        `The declared source transition or initial-state mode was not established.`,
        sourceMembershipReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `source batch`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `source membership`,
          `The source batch differs from the independent membership and selection projection.`,
          sourceMembershipLaw,
          { expected, actual },
        )
  },
  calibrations: sourceMembershipConstructions.map(({ name }) => ({
    name: `${name}: rejects missing membership reach`,
    law: sourceMembershipReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A settled source transaction notifies only its receiving channels. An empty
 * commit announces nothing. Reordering equal rows announces layout and the
 * direct subscribers' empty batch. A changed row uses the ordinary change
 * channel, including when that same commit changes key order. Layout listeners
 * are the internal observer channel documented by _subscribeLayoutChanges;
 * the public subscription contract owns its ordinary batch. The publication
 * scheduler and runAllCallbacks contract require every recipient to run before
 * the first exact listener failure is rethrown.
 *
 * The reference derives those channel names from the authored transaction kind.
 * It does not inspect production revisions or queues. Histories vary numeric
 * payloads, two through four rows, data/layout combinations and listener errors.
 * The driver performs real sync transactions, records every callback (including
 * empty batches), and records the first executed failure's identity at commit
 * return. Comparison preserves occurrence counts without promising an order
 * between the layout and change channels. Its layout
 * premise gives a new row instance its authored position, then deletes/reinserts
 * that unchanged public row, as a materializer repositions equal output. Old
 * instances keep their old order metadata. No network,
 * framework scheduling, replay, optimistic writes or reentrant retirement is
 * claimed by this focused receiving boundary.
 */
type SenderSurfaceHistory = {
  base: number
  count: number
  kind: `empty` | `layout` | `data` | `data and layout`
  throws: boolean
}
const senderSurfaceCases = (
  [`empty`, `layout`, `data`, `data and layout`] as const
).flatMap((kind) =>
  (kind === `empty` ? [false] : [false, true]).map((throws) => ({
    kind,
    throws,
  })),
)
const senderSurfaceState = ({
  kind,
  throws,
}: Pick<SenderSurfaceHistory, `kind` | `throws`>) =>
  `${kind}: ${throws ? `throwing recipient` : `successful recipients`}`
const senderSurfaceLaw = `A source transaction publishes only its data or layout receiving channels, suppresses an empty commit, and reports the first exact recipient failure after every recipient runs.`
const senderSurfaceReachLaw = `Each generated sender history commits its constructed transaction kind after both receiving channels have attached.`
const requiredSenderSurface = new WeakMap<SenderSurfaceHistory, string>()
oracleProperty({
  id: `subscription-lifecycle.source-sender-channels`,
  law: {
    statement: senderSurfaceLaw,
    authority: `Collection.subscribeChanges; Collection._subscribeLayoutChanges' layout-only contract; ARCHITECTURE.md Coherent publication; scheduler.withPublicationContext and runAllCallbacks' first-exact-failure contract.`,
    limits: `One ready eager Collection, two through four string keys and finite numeric payloads. Empty, layout-only, data-only, and combined data/layout commits; zero or all receiving callbacks throw, with two exact error identities. The layout listener is the internal observer receiving channel, not an external framework or provider witness.`,
  },
  owns: [`src/collection/changes.ts#CollectionChangesManager.publishEvents`],
  histories: {
    arbitrary: fc
      .record({
        base: fc.integer({ min: -100, max: 100 }),
        count: fc.integer({ min: 2, max: 4 }),
        kind: fc.constantFrom(
          `empty` as const,
          `layout` as const,
          `data` as const,
          `data and layout` as const,
        ),
        throws: fc.boolean(),
      })
      .filter((history) => history.kind !== `empty` || !history.throws),
    runs: 20,
    fixedSeeds: [20261201],
    states: senderSurfaceCases.map(senderSurfaceState),
    constructed: senderSurfaceCases.map((shape) => ({
      name: senderSurfaceState(shape),
      enters: [senderSurfaceState(shape)],
      build(sample: SenderSurfaceHistory) {
        const history = { ...sample, ...shape }
        requiredSenderSurface.set(history, senderSurfaceState(shape))
        return history
      },
    })),
    fixed: senderSurfaceCases.map((shape) => ({
      name: `${senderSurfaceState(shape)} preserves receiving channels`,
      history: { base: 0, count: 2, ...shape },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredSenderSurface.get(history) ?? senderSurfaceState(history),
  }),
  model: ({ base, count, kind, throws }) => ({
    calls: (kind === `empty`
      ? []
      : kind === `layout`
        ? [`layout first`, `layout second`, `changes first`, `changes second`]
        : [`changes first`, `changes second`]
    ).sort(),
    batches:
      kind === `empty`
        ? []
        : kind === `layout`
          ? [[], []]
          : Array.from({ length: 2 }, () => [
              {
                type: `update`,
                key: `sender-0`,
                value: { id: `sender-0`, value: base + 1000 },
                previousValue: { id: `sender-0`, value: base },
                virtual: {
                  key: `sender-0`,
                  collectionId: `sender-surface`,
                  pending: false,
                  origin: `remote`,
                },
              },
            ]),
    keys:
      kind === `layout` || kind === `data and layout`
        ? [
            ...Array.from({ length: count - 1 }, (_, n) => `sender-${n + 1}`),
            `sender-0`,
          ]
        : Array.from({ length: count }, (_, n) => `sender-${n}`),
    failure: throws ? `first exact failure` : `none`,
  }),
  async driver(history, observe) {
    const { base, count, kind, throws } = history
    type SenderRow = { id: string; value: number }
    let apply = () => {}
    const calls: Array<string> = []
    const batches: Array<Array<unknown>> = []
    // Every recipient throws its own object, so only the first thrown one
    // can satisfy the first-failure check. Second recipients share a marker.
    const secondFailures = new Set<unknown>()
    let firstThrown: unknown
    let armed = false
    const positions = new WeakMap<SenderRow, number>()
    const row = (n: number, value: number, position = n): SenderRow => {
      const result = { id: `sender-${n}`, value }
      positions.set(result, position)
      return result
    }
    const source = createCollection<SenderRow>({
      id: `sender-surface`,
      getKey: ({ id }) => id,
      compare: (left, right) => positions.get(left)! - positions.get(right)!,
      sync: {
        rowUpdateMode: `full`,
        sync({ begin, write, commit, markReady }) {
          begin()
          for (let n = 0; n < count; n++)
            write({
              type: `insert`,
              value: row(n, base + n),
            })
          commit()
          markReady()
          apply = () => {
            begin()
            if (kind === `layout` || kind === `data and layout`) {
              source._markLayoutChange()
              write({ type: `delete`, value: { id: `sender-0`, value: base } })
              write({
                type: `insert`,
                value: row(0, kind === `layout` ? base : base + 1000, count),
              })
            } else if (kind === `data`)
              write({
                type: `update`,
                value: row(0, base + 1000),
              })
            commit()
          }
        },
      },
    })
    source.startSyncImmediate()
    const layoutStops = [false, true].map((second) =>
      source._subscribeLayoutChanges(() => {
        if (!armed) return
        calls.push(second ? `layout second` : `layout first`)
        if (throws) {
          const failure = {
            listener: second ? `second` : `first`,
            layout: true,
          }
          if (second) secondFailures.add(failure)
          firstThrown ??= failure
          throw failure
        }
      }),
    )
    const subscriptions = [false, true].map((second) =>
      source.subscribeChanges(
        (changes) => {
          if (!armed) return
          calls.push(second ? `changes second` : `changes first`)
          batches.push(
            changes.map(({ type, key, value, previousValue }) => ({
              type,
              key,
              value: { id: value.id, value: value.value },
              ...(previousValue === undefined
                ? {}
                : {
                    previousValue: {
                      id: previousValue.id,
                      value: previousValue.value,
                    },
                  }),
              virtual: {
                key: value.$key,
                collectionId: value.$collectionId,
                pending: value.$hasPendingWrites,
                origin: value.$origin,
              },
            })),
          )
          if (throws) {
            const failure = { listener: second ? `second` : `first` }
            if (second) secondFailures.add(failure)
            firstThrown ??= failure
            throw failure
          }
        },
        { includeInitialState: false },
      ),
    )
    let failure = `none`
    try {
      armed = true
      try {
        apply()
      } catch (error) {
        failure =
          error === firstThrown
            ? `first exact failure`
            : secondFailures.has(error)
              ? `second failure`
              : `other failure`
      }
      observe(`commit returned`, {
        calls: [...calls].sort(),
        batches,
        keys: [...source.keys()],
        failure,
      })
      observe(`reach`, senderSurfaceState(history))
    } finally {
      armed = false
      for (const stop of layoutStops) stop()
      for (const subscription of subscriptions) subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check(history, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === history.requiredState,
      )
    )
      return violation(
        `sender receiving path`,
        `The generated transaction did not reach its constructed receiving channels.`,
        senderSurfaceReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `commit returned`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `commit returned`,
          `The source publication changed channel occurrences, payloads, key order or exact failure identity.`,
          senderSurfaceLaw,
          { expected, actual },
        )
  },
  calibrations: senderSurfaceCases.map((shape) => ({
    name: `${senderSurfaceState(shape)} rejects missing sender reach`,
    law: senderSurfaceReachLaw,
    history: { constructed: senderSurfaceState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})
