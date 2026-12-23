/**
 * # Does persisted wrapping preserve one Collection history?
 *
 * This oracle owns the persisted wrapper's promise that a Collection from
 * `persistedCollectionOptions` keeps one history: each accepted sync
 * transaction becomes durable, stays replayable, or fails through an
 * observable channel, checked on the public rows, source receipts, durable
 * rows and metadata. It owns `src/persisted.ts`, `src/sqlite-core-adapter.ts`
 * and `src/remote-subset-owner.ts`.
 *
 * ```ts
 * commit()            // → its receipt fulfills once the transaction is durable and visible
 *                     // → its receipt rejects and that sync run fail-stops, when the durability boundary rejects
 *                     // → published once, in one coherent snapshot, when it commits during startup hydration
 *                     // → takes precedence over an older persisted row; a persisted read delays but never revokes it
 * truncate()          // → replaces earlier source rows, and later sync transactions apply to that replacement
 * ```
 *
 * RFC #1659 invariant 7 requires each accepted sync transaction to become
 * durable, remain replayable, or fail through an observable channel.
 * Persistence adds a durable replica beneath an optional upstream sync source.
 * Startup hydrates rows and metadata, buffers concurrent source work, then
 * publishes one coherent public snapshot. Complete committed transactions
 * route through the configured collection owner. Publication precedes
 * durability, but a rejected durability boundary must reject its wrapped sync
 * receipt and fail-stop that sync run without admitting a suffix.
 * An indeterminate coordinator response can be reconciled only by a replacement
 * leader that certifies the exact source transaction under its writer lock.
 * The source receipt remains pending through that check, then fulfills if the
 * transaction was already durable or was proved absent and durably applied.
 * The Collection and its dependent live queries keep the same sync run. An
 * uncertified outcome and other durability failures remain terminal.
 * Accepted sync transactions from the sync adapter take precedence over older
 * persisted rows. Reading those rows for a subset demand or a coordinator
 * notification may delay publication, but cannot revoke acceptance. Truncate
 * replay replaces earlier source rows; later sync transactions apply to that
 * replacement. The queued and completed persistence reads in this file are
 * compared with the same independent snapshot algebra.
 * Buffered hydration transactions retain the row metadata ownership captured
 * from their original persistence read.
 * A source abort before core application rejects that transaction's receipt.
 * It does not invalidate the durable baseline or an independent queued source
 * transaction when the failed transaction made no public or durable change.
 * Recovery reacquires active subsets, current index declarations, and a renewal
 * timer after the source restarts.
 * A retired source sync cannot publish new remote subset ownership.
 *
 * `foldDurabilityLedger` is the independent model for append-only source
 * obligations. The recording adapter in persisted-support.ts is a plain
 * durable-state model: Maps for rows and metadata plus ordered transaction,
 * index, load, and reload calls. Histories cross hydration, held adapters,
 * source FIFO ordering, independent/dependent aborts, open-transaction failure
 * boundaries, ambient owner operations, remote subset demand, follower rotation
 * and scoped recovery, queued startup reloads, and on-demand evidence. Tests
 * drive the real persisted wrapper, Collection, coordinator, adapter,
 * transactions, indexes, and local mutation path.
 *
 * Refinement checkpoints compare public rows, durable state, metadata, request
 * data, sequence evidence, exact errors, and late-work fencing. Fixed hostile
 * values challenge wire admission. Controlled failures challenge publication
 * and durability classification. Fixed witnesses and bounded schedule tables
 * preserve known failure paths, while omission and reordering controls
 * challenge the model's judgment. Focused Browser and Electron suites own the
 * multiprocess transport and host-specific replay partitions.
 *
 * The durability models, checks, and grammar live in
 * persisted-durability-model-oracle.ts, and their calibrations, which run no
 * production, in persisted-model-calibration.test.ts. The follower recovery
 * notice and remote-demand observations live in persisted-follower-recovery-oracle.ts.
 * The retained-demand model in follower-rotation-oracle.ts is also used by
 * the native Node and Chromium OPFS receivers.
 *
 * Known omissions: driver SQL behavior, native host ownership, and the shared
 * conformance portfolio have separate owners. This file proves the role
 * partition for non-single-process remote demand: an ownerless elected node
 * does not route, while a follower may route to the elected owner's registered
 * source. During scoped recovery a follower takes a current-generation commit
 * notice from the elected owner as source evidence and publishes its demanded
 * durable rows; a notice from any other sender still requests a refetch. Native
 * SQLite hosts, live Electric service behavior, adapter cancellation, and the
 * open B2-failure/E4 schedule remain separate evidence.
 *
 * Fixed scenarios that once lived in this file are ordinary tests in
 * persisted.test.ts, persisted-startup.test.ts, persisted-subset.test.ts,
 * persisted-source-receipts.test.ts, persisted-hydration-queue.test.ts,
 * persisted-reload-metadata.test.ts, persisted-demand.test.ts,
 * persisted-follower-indexes.test.ts, persisted-cache-claims.test.ts,
 * persisted-reset-startup.test.ts, persisted-hydration-scope.test.ts,
 * persisted-reconciliation.test.ts, and persisted-cleanup.test.ts. They keep
 * their titles and literal expectations and are not oracle evidence.
 */
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  BasicIndex,
  DbClient,
  IR,
  NoPendingSyncTransactionCommitError,
  NoPendingSyncTransactionWriteError,
  SyncTransactionAbortedError,
  collectionOptions,
  createCollection,
  whenSyncAccepted,
} from '@tanstack/db'
import {
  PersistedCollectionDurabilityError,
  SingleProcessCoordinator,
  persistedCollectionOptions,
  resolvePersistedStorageTarget,
} from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import {
  registerSourceClaimBoundaryOracle,
  registerSourceFifoOrderingOracle,
  registerSourcePublicationOracle,
} from './persisted-source-fifo-oracle'
import {
  heldSeedFamily,
  resetRaceFamily,
  retiredReloadFamily,
  startupStagedFamily,
} from './persisted-reload-validation-oracle'
import {
  assertGenerationNoticeHistory,
  atPersistedOracleCheckpoint,
  cleanupPersistedOracle,
  configureHydrationScope,
  createCoordinatorHarness,
  createDeferred,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  expectExactSnapshot,
  expectHydrationReceiptsPending,
  flushAsyncWork,
  generationNoticeHistory,
  hydrationScopeModes,
  installHydrationRoutingProbe,
  observeSettlement,
  overrideBaselineRows,
  stripVirtualProps,
} from './persisted-support'
import {
  abortGraphHistory,
  expectAbortGraphObservation,
  expectOnDemandEvidenceLaw,
  expectOpenTransactionBoundaryObservation,
  expectOwnerIsolationAdmission,
  expectRequestLocalFailureObservation,
  expectedScopedSnapshot,
  expectedTargetedSnapshot,
  foldDurabilityLedger,
  generatedPersistenceFixedSeeds,
  openTransactionBoundaryHistory,
  ownerIsolationHistory,
  persistedKeySetEvidenceStatuses,
  requestLocalFailureHistory,
} from './persisted-durability-model-oracle'
import {
  assertFollowerFailedClaimExpiry,
  assertFollowerGenerationNoticeHistory,
  assertFollowerRemoteDemandHistory,
  assertFollowerReplyRenewal,
  followerGenerationNoticeHistory,
  followerRemoteDemandHistories,
} from './persisted-follower-recovery-oracle'
import {
  followerErrorRepresentations,
  followerReacquisitionErrorInputs,
  followerRetirementInputs,
  rotatedReacquisitionHistories,
} from './follower-rotation-oracle'
import { assertRotatedReacquisition } from './follower-rotation-support'
import {
  assertFollowerReservedNotices,
  reservedNoticeInputs,
  reservedNoticeRegression,
  reservedNoticeState,
  reservedNoticeStates,
} from './persisted-reservation-notice-order-oracle'
import type {
  AbortGraphHistory,
  DurabilityLedgerEvent,
  OpenTransactionBoundaryHistory,
  OwnerIsolationHistory,
  RequestLocalFailureHistory,
  RequestLocalFailureOperation,
} from './persisted-durability-model-oracle'
import type { PersistedTx, PersistenceAdapter } from '../src'
import type { Collection, LoadSubsetOptions } from '@tanstack/db'
import type {
  FollowerRemoteDemandHistory,
  Todo,
  TodoSyncParams,
} from './persisted-support'
import type { FollowerReadEntry } from './follower-rotation-support'
import type {
  HeldSeed,
  ResetRace,
  RetiredReload,
  StartupStaged,
} from './persisted-reload-validation-oracle'

// D4, D11, and D15 distinguish cached rows from observed source writes.
// A cache read can update a cached seed without claiming it. The same
// changed row counts as a source write when a notice names it or leaves
// the authorship unknown. A late chunk distinguishes the two outcomes.
const validationSeedRoutes = [
  `complete subset read`,
  `retired demand with an unrelated notice`,
  `retired demand with a named write`,
  `retired demand with an unnamed write`,
] as const
// The reverse case is the held-seed family of
// persisted-reload-validation-oracle.ts: a seed this tab already holds stays
// across a validation read (D13). Its label selects it; the original routes
// ignore its dimensions.
type ValidationSeedHistory = {
  route: (typeof validationSeedRoutes)[number] | typeof heldSeedFamily.label
  rank: number
  heldSeed: HeldSeed
}
const validationSeedLaw = `validation keeps cached rows replaceable by hydration`
oracleProperty<ValidationSeedHistory, unknown>({
  id: `persistence.validation-seed-authority`,
  law: {
    statement: `Validation can refresh a cached row without claiming source authority. A later hydration seed replaces that row unless the read observed a named or unknown source write to it. A DbClient seed this tab already holds stays public and unchanged across a complete demand and across full-reload notices with no demand, an empty page or a bounded demand, whether storage lacks the row or holds an older or equal one; the same reads publish the durable rows a demand covers, admit no row without demand, and read rows at most once.`,
    authority: `Sync metadata session decisions D4, D11, D13 (a seed this tab holds stays under unknown writes), and D15; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: storage read counts are an implementation choice that the oracle bounds.`,
    limits: `One on-demand receiver with controlled storage and notices, one previously cached row and one unrelated sibling. The held-seed family has one seed and three sibling rows over two storage reads; it has no named notice or partial row update.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyRowsToCollection`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.holdsHydrationSeed`,
  ],
  histories: {
    arbitrary: fc.record({
      route: fc.constantFrom(...validationSeedRoutes, heldSeedFamily.label),
      rank: fc.integer({ min: 1, max: 10_000 }),
      heldSeed: heldSeedFamily.dimensions,
    }),
    fixedSeeds: [2_220_067],
    runs: 12,
    states: [...validationSeedRoutes, ...heldSeedFamily.states],
    constructed: [
      ...validationSeedRoutes.map((route) => ({
        name: route,
        enters: [route],
        build: (history: ValidationSeedHistory) => ({ ...history, route }),
      })),
      ...heldSeedFamily.states.map((state) => ({
        name: state,
        enters: [state],
        build: (history: ValidationSeedHistory): ValidationSeedHistory => ({
          ...history,
          route: heldSeedFamily.label,
          heldSeed: heldSeedFamily.enter(state, history.heldSeed),
        }),
      })),
    ],
  },
  model: ({ route, rank, heldSeed }) =>
    route === heldSeedFamily.label
      ? heldSeedFamily.model(heldSeed, rank)
      : validationSeedModel(route, rank),
  driver: ({ route, rank, heldSeed }, observe) =>
    route === heldSeedFamily.label
      ? heldSeedFamily.driver(heldSeed, rank, observe)
      : driveValidationSeed(route, rank, observe),
  reached: ({ route, heldSeed }, trace) =>
    route === heldSeedFamily.label
      ? heldSeedFamily.reached(heldSeed, trace)
      : trace.flatMap(({ checkpoint, value }) =>
          checkpoint === `validation path` ? [value as string] : [],
        ),
  check: ({ route, heldSeed }, trace, expected) =>
    route === heldSeedFamily.label
      ? heldSeedFamily.check(
          heldSeed,
          trace,
          expected as ReturnType<typeof heldSeedFamily.model>,
        )
      : (differs(
          `validation and later seed`,
          validationSeedLaw,
          trace.find(
            ({ checkpoint }) => checkpoint === `validation and later seed`,
          )?.value,
          expected,
        ) ?? pass),
  calibrations: heldSeedFamily.calibrations.map(
    ({ state, ...calibration }) => ({
      ...calibration,
      history: { constructed: state },
    }),
  ),
})

function validationSeedModel(
  route: (typeof validationSeedRoutes)[number],
  rank: number,
) {
  return {
    validated: { id: `cached`, title: `Durable ${rank}` },
    later:
      route === `complete subset read` ||
      route === `retired demand with an unrelated notice`
        ? { id: `cached`, title: `Seed ${rank}` }
        : { id: `cached`, title: `Durable ${rank}` },
  }
}

async function driveValidationSeed(
  route: (typeof validationSeedRoutes)[number],
  rank: number,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const cached = { id: `cached`, title: `Older ${rank}` }
  const sibling = { id: `sibling`, title: `Unrelated` }
  const adapter = createRecordingAdapter([cached, sibling])
  const coordinator = createCoordinatorHarness()
  const durable = { ...cached, title: `Durable ${rank}` }
  const changedSibling = { ...sibling, title: `Changed` }
  const client = new DbClient()
  let source!: TodoSyncParams
  const collection = client.collection(
    collectionOptions(
      persistedCollectionOptions<Todo, string>({
        id: `validation-seed-authority-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    ),
  )
  try {
    collection.startSyncImmediate()
    const demand = { limit: 4 }
    await collection._sync.loadSubset(demand)
    const loaded = collection.base.has(cached.id)
    const previousReads = adapter.loadResumeSnapshotCalls.length
    adapter.rows.set(cached.id, durable)
    if (route === `complete subset read`) {
      await collection._sync.loadSubset({})
    } else {
      collection._sync.unloadSubset(demand)
      adapter.rows.set(sibling.id, changedSibling)
      const notice = {
        type: `tx:committed` as const,
        term: 1,
        seq: 1,
        latestRowVersion: 1,
        txId: `validation`,
      }
      coordinator.emit(
        route === `retired demand with an unnamed write`
          ? { ...notice, requiresFullReload: true }
          : {
              ...notice,
              requiresFullReload: false,
              changedRows: [
                {
                  key: sibling.id,
                  value: changedSibling,
                },
                ...(route === `retired demand with a named write`
                  ? [{ key: durable.id, value: durable }]
                  : []),
              ],
              deletedKeys: [],
              rowMetadataMutations: [],
            },
        undefined,
        collection.id,
      )
      source.begin()
      await whenSyncAccepted(source.commit())
    }
    if (
      loaded &&
      (route === `complete subset read`
        ? adapter.loadSubsetCalls.some(
            ({ options }) => options.limit === undefined,
          )
        : adapter.loadResumeSnapshotCalls.length > previousReads)
    )
      observe(`validation path`, route)
    const validated = collection.base.get(cached.id)
    client.hydrate({
      collections: [
        {
          collectionId: collection.id,
          rows: [
            { key: cached.id, value: { ...cached, title: `Seed ${rank}` } },
          ],
        },
      ],
    })
    observe(`validation and later seed`, {
      validated,
      later: collection.base.get(cached.id),
    })
  } finally {
    await client.cleanup()
  }
}

// A storage comparison can call user code while it reads a stored value.
// A reentrant reload invalidates the old comparison. Its source authority
// cannot change what a subsequent cache read does to the new run's seed.
const validationLifetimes = [
  `current comparison`,
  `reload during comparison`,
] as const
type ValidationLifetime = {
  lifetime: (typeof validationLifetimes)[number]
  rank: number
}
const validationLifetimeLaw = `only an accepted storage read claims source authority`
oracleProperty<ValidationLifetime, unknown>({
  id: `persistence.retired-validation-seed-authority`,
  law: {
    statement: `An unnamed durable read can claim a changed row in its own sync run. A reentrant reload cannot transfer that claim to the replacement run or let a subsequent cache read displace its seed.`,
    authority: `Sync metadata session decisions D4 and D15, and the Collection reload contract.`,
    limits: `A controlled on-demand receiver and a stored row whose property getter reenters Collection reload during comparison.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.resolveStoredRow`,
    `src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`,
  ],
  histories: {
    arbitrary: fc.record({
      lifetime: fc.constantFrom(...validationLifetimes),
      rank: fc.integer({ min: 1, max: 10_000 }),
    }),
    fixedSeeds: [2_220_068],
    runs: 8,
    states: validationLifetimes,
    constructed: validationLifetimes.map((lifetime) => ({
      name: lifetime,
      enters: [lifetime],
      build: (history: ValidationLifetime) => ({ ...history, lifetime }),
    })),
  },
  model: ({ lifetime, rank }) => {
    const title =
      lifetime === `current comparison` ? `Durable ${rank}` : `Seed ${rank}`
    return { afterSeed: title, afterRead: title }
  },
  driver: async ({ lifetime, rank }, observe) => {
    const cached = { id: `cached`, title: `Older ${rank}` }
    const adapter = createRecordingAdapter([cached])
    const coordinator = createCoordinatorHarness()
    const client = new DbClient()
    const reloaded = createEventGate()
    const comparison = { entered: false }
    let source!: TodoSyncParams
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: `retired-validation-seed-${rank}`,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          sync: {
            sync: (controls) => {
              source = controls
              source.markReady()
              return { loadSubset: () => true }
            },
          },
          persistence: { adapter, coordinator },
        }),
      ),
    )
    try {
      collection.startSyncImmediate()
      const demand = { limit: 4 }
      await collection._sync.loadSubset(demand)
      collection._sync.unloadSubset(demand)
      const originalSource = source
      adapter.rows.set(cached.id, {
        id: cached.id,
        get title() {
          if (!comparison.entered) {
            comparison.entered = true
            if (lifetime === `reload during comparison`)
              void collection.reload().then(reloaded.resolve, reloaded.reject)
          }
          return `Durable ${rank}`
        },
      })
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `unnamed comparison`,
          requiresFullReload: true,
        },
        undefined,
        collection.id,
      )
      if (lifetime === `reload during comparison`)
        await atPersistedOracleCheckpoint(reloaded.promise, `replacement ready`)
      else {
        source.begin()
        await whenSyncAccepted(source.commit())
      }
      if (
        comparison.entered &&
        (source === originalSource) === (lifetime === `current comparison`)
      )
        observe(`comparison lifetime`, lifetime)
      client.hydrate({
        collections: [
          {
            collectionId: collection.id,
            rows: [
              { key: cached.id, value: { ...cached, title: `Seed ${rank}` } },
            ],
          },
        ],
      })
      const afterSeed = collection.base.get(cached.id)?.title
      await collection._sync.loadSubset({ limit: 5 })
      observe(`seed through the next read`, {
        afterSeed,
        afterRead: collection.base.get(cached.id)?.title,
      })
    } finally {
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `comparison lifetime` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `seed through the next read`,
      validationLifetimeLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `seed through the next read`,
      )?.value,
      expected,
    ) ?? pass,
})

let generatedOwnershipHistoryId = 0

function sortedTodoRows(rows: Iterable<Todo>): Array<Todo> {
  return Array.from(rows).sort((left, right) => left.id.localeCompare(right.id))
}

async function runAbortRelationshipLaw(
  relationship: `independent` | `same-key`,
  predecessorTitle: string,
  successorTitle: string,
): Promise<void> {
  const historyId = ++generatedOwnershipHistoryId
  const adapter = createRecordingAdapter()
  const firstPersistenceEntered = createEventGate()
  const releaseFirstPersistence = createEventGate()
  const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
  let applyCalls = 0
  adapter.applyCommittedTx = async (...args) => {
    applyCalls++
    if (applyCalls === 1) {
      firstPersistenceEntered.resolve()
      await releaseFirstPersistence.promise
    }
    await applyCommittedTx(...args)
  }
  let sourceParams!: TodoSyncParams
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: `generated-abort-graph-${historyId}`,
      getKey: (row) => row.id,
      sync: {
        rowUpdateMode: `partial`,
        sync: (params) => {
          sourceParams = params
          params.markReady()
        },
      },
      persistence: { adapter },
    }),
  )
  const abortController = new AbortController()
  const receipts: Array<Promise<void>> = []
  let hasPrimaryFailure = false

  try {
    await atPersistedOracleCheckpoint(
      collection.stateWhenReady(),
      `generated abort graph ready`,
    )
    sourceParams.begin()
    sourceParams.write({
      type: `insert`,
      value: { id: `gate`, title: `holds adapter` },
    })
    const gateReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(gateReceipt)
    void gateReceipt.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      firstPersistenceEntered.promise,
      `generated abort graph adapter hold`,
    )

    const predecessorKey = relationship === `same-key` ? `shared` : `aborted`
    sourceParams.begin()
    sourceParams.write({
      type: `insert`,
      value: {
        id: predecessorKey,
        title: predecessorTitle,
        detail: `predecessor-only`,
      },
    })
    const predecessorReceipt = Promise.resolve(
      sourceParams.commit(abortController.signal),
    ).then(() => undefined)
    receipts.push(predecessorReceipt)
    void predecessorReceipt.catch(() => undefined)

    const successorKey = relationship === `same-key` ? `shared` : `survivor`
    sourceParams.begin()
    sourceParams.write({
      type: relationship === `same-key` ? `update` : `insert`,
      value: { id: successorKey, title: successorTitle },
    })
    const successorReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(successorReceipt)
    void successorReceipt.catch(() => undefined)

    abortController.abort()
    releaseFirstPersistence.resolve()
    await atPersistedOracleCheckpoint(gateReceipt, `generated abort gate`)
    const predecessor = await atPersistedOracleCheckpoint(
      predecessorReceipt.then(
        () => ({ status: `fulfilled` as const }),
        (reason: unknown) => ({ status: `rejected` as const, reason }),
      ),
      `generated predecessor abort`,
    )
    const successor = await atPersistedOracleCheckpoint(
      successorReceipt.then(
        () => ({ status: `fulfilled` as const }),
        (reason: unknown) => ({ status: `rejected` as const, reason }),
      ),
      `generated successor settlement`,
    )
    const abortError =
      predecessor.status === `rejected` ? predecessor.reason : undefined

    expectAbortGraphObservation(
      {
        predecessorStatus: predecessor.status,
        predecessorName:
          abortError instanceof Error ? abortError.name : undefined,
        successorStatus: successor.status,
        sameFailure:
          successor.status === `rejected` && successor.reason === abortError,
        status: collection.status,
        publicSuccessor: stripVirtualProps(collection.get(successorKey)),
        durableSuccessor: adapter.rows.get(successorKey),
        pendingMarkers: collection._state.pendingSyncedTransactions.length,
      },
      relationship,
      successorKey,
      successorTitle,
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    releaseFirstPersistence.resolve()
    await cleanupPersistedOracle(
      [
        ...receipts.map((receipt) => () => receipt.catch(() => undefined)),
        () => collection.cleanup(),
      ],
      hasPrimaryFailure,
    )
  }
}

async function runBareOwnerOperationLaw(
  operation: `write` | `commit` | `truncate`,
  queuedTitle: string,
): Promise<void> {
  const historyId = ++generatedOwnershipHistoryId
  const adapter = createRecordingAdapter()
  const firstPersistenceEntered = createEventGate()
  const releaseFirstPersistence = createEventGate()
  const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
  let applyCalls = 0
  adapter.applyCommittedTx = async (...args) => {
    applyCalls++
    if (applyCalls === 1) {
      firstPersistenceEntered.resolve()
      await releaseFirstPersistence.promise
    }
    await applyCommittedTx(...args)
  }
  let sourceParams!: TodoSyncParams
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: `generated-owner-isolation-${historyId}`,
      getKey: (row) => row.id,
      sync: {
        sync: (params) => {
          sourceParams = params
          params.markReady()
        },
      },
      persistence: { adapter },
    }),
  )
  const receipts: Array<Promise<void>> = []
  let unexpectedReceipt: Promise<void> | undefined
  let hasPrimaryFailure = false

  try {
    await atPersistedOracleCheckpoint(
      collection.stateWhenReady(),
      `generated owner isolation ready`,
    )
    sourceParams.begin()
    sourceParams.write({
      type: `insert`,
      value: { id: `first`, title: `must survive` },
    })
    const firstReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(firstReceipt)
    void firstReceipt.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      firstPersistenceEntered.promise,
      `generated owner isolation adapter hold`,
    )

    sourceParams.begin()
    sourceParams.write({
      type: `insert`,
      value: { id: `queued`, title: queuedTitle },
    })
    const queuedReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(queuedReceipt)
    void queuedReceipt.catch(() => undefined)

    let observedError: unknown
    try {
      if (operation === `write`) {
        sourceParams.write({
          type: `insert`,
          value: { id: `stray`, title: `must not publish` },
        })
      } else if (operation === `truncate`) {
        sourceParams.truncate()
      } else {
        const result = sourceParams.commit()
        if (result !== true) {
          unexpectedReceipt = Promise.resolve(result).then(() => undefined)
          void unexpectedReceipt.catch(() => undefined)
        }
      }
    } catch (error) {
      observedError = error
    }
    expectOwnerIsolationAdmission({
      exactError:
        operation === `commit`
          ? observedError instanceof NoPendingSyncTransactionCommitError
          : observedError instanceof NoPendingSyncTransactionWriteError,
      strayVisible: collection.has(`stray`),
    })

    releaseFirstPersistence.resolve()
    await atPersistedOracleCheckpoint(firstReceipt, `generated first owner`)
    await atPersistedOracleCheckpoint(queuedReceipt, `generated queued owner`)
    oracleAssertion('existing comparison at 756', () =>
      expect({
        publicRows: sortedTodoRows(
          Array.from(collection.values()).map(stripVirtualProps),
        ),
        durableRows: sortedTodoRows(adapter.rows.values()),
        pendingMarkers: collection._state.pendingSyncedTransactions.length,
      }).toEqual({
        publicRows: sortedTodoRows([
          { id: `first`, title: `must survive` },
          { id: `queued`, title: queuedTitle },
        ]),
        durableRows: sortedTodoRows([
          { id: `first`, title: `must survive` },
          { id: `queued`, title: queuedTitle },
        ]),
        pendingMarkers: 0,
      }),
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    releaseFirstPersistence.resolve()
    await cleanupPersistedOracle(
      [
        ...receipts.map((receipt) => () => receipt.catch(() => undefined)),
        () => unexpectedReceipt?.catch(() => undefined),
        () => collection.cleanup(),
      ],
      hasPrimaryFailure,
    )
  }
}

async function runInternalOpenTransactionBoundaryLaw(
  boundary: `abort` | `cleanup` | `terminal-failure`,
  hydratedTitle: string,
): Promise<void> {
  const historyId = ++generatedOwnershipHistoryId
  const hydrated = { id: `hydrated`, title: hydratedTitle }
  const adapter = createRecordingAdapter([hydrated])
  const hydrationEntered = createEventGate()
  const releaseHydration = createEventGate()
  overrideBaselineRows(adapter, async () => {
    hydrationEntered.resolve()
    await releaseHydration.promise
    return [{ key: hydrated.id, value: hydrated }]
  })
  let sourceParams!: TodoSyncParams
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: `generated-internal-transaction-${historyId}`,
      getKey: (row) => row.id,
      sync: {
        sync: (params) => {
          sourceParams = params
          params.markReady()
        },
      },
      persistence: { adapter },
    }),
  )
  let internalReservationStarted = false
  const subscription = collection.subscribeChanges((changes) => {
    if (
      !internalReservationStarted &&
      changes.some((change) => change.key === hydrated.id)
    ) {
      internalReservationStarted = true
      sourceParams.begin()
    }
  })
  const receipts: Array<Promise<void>> = []
  let cleanedUp = false
  let hasPrimaryFailure = false

  try {
    const ready = collection.stateWhenReady()
    await atPersistedOracleCheckpoint(
      hydrationEntered.promise,
      `generated internal hydration entered`,
    )
    releaseHydration.resolve()
    await atPersistedOracleCheckpoint(ready, `generated internal ready`)
    oracleAssertion('existing comparison at 839', () =>
      expect({
        internalReservationStarted,
        pendingMarkers: collection._state.pendingSyncedTransactions.length,
      }).toEqual({ internalReservationStarted: true, pendingMarkers: 0 }),
    )

    if (boundary === `cleanup`) {
      await atPersistedOracleCheckpoint(
        collection.cleanup(),
        `generated internal cleanup`,
      )
      cleanedUp = true
      expectOpenTransactionBoundaryObservation(
        {
          status: collection.status,
          pendingMarkers: collection._state.pendingSyncedTransactions.length,
        },
        boundary,
      )
      return
    }

    if (boundary === `abort`) {
      const abortController = new AbortController()
      abortController.abort()
      const receipt = Promise.resolve(
        sourceParams.commit(abortController.signal),
      ).then(() => undefined)
      receipts.push(receipt)
      void receipt.catch(() => undefined)
      await oracleAssertion('existing comparison at 868', () =>
        expect(
          atPersistedOracleCheckpoint(receipt, `generated internal abort`),
        ).rejects.toMatchObject({ name: `AbortError` }),
      )
      expectOpenTransactionBoundaryObservation(
        {
          status: collection.status,
          pendingMarkers: collection._state.pendingSyncedTransactions.length,
        },
        boundary,
      )
      return
    }

    const terminalError = new Error(`generated terminal transaction failure`)
    adapter.applyCommittedTx = () => Promise.reject(terminalError)
    sourceParams.begin()
    sourceParams.write({
      type: `insert`,
      value: { id: `terminal`, title: `published before failure` },
    })
    const externalReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(externalReceipt)
    void externalReceipt.catch(() => undefined)
    await oracleAssertion('existing comparison at 893', () =>
      expect(
        atPersistedOracleCheckpoint(
          externalReceipt,
          `generated external terminal failure`,
        ),
      ).rejects.toMatchObject({
        name: `PersistedCollectionDurabilityError`,
        cause: terminalError,
      }),
    )

    const internalReceipt = Promise.resolve(sourceParams.commit()).then(
      () => undefined,
    )
    receipts.push(internalReceipt)
    void internalReceipt.catch(() => undefined)
    await oracleAssertion('existing comparison at 908', () =>
      expect(
        atPersistedOracleCheckpoint(
          internalReceipt,
          `generated terminal internal settlement`,
        ),
      ).rejects.toMatchObject({ name: `PersistedCollectionDurabilityError` }),
    )
    expectOpenTransactionBoundaryObservation(
      {
        status: collection.status,
        pendingMarkers: collection._state.pendingSyncedTransactions.length,
      },
      boundary,
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    releaseHydration.resolve()
    subscription.unsubscribe()
    await cleanupPersistedOracle(
      [
        ...receipts.map((receipt) => () => receipt.catch(() => undefined)),
        () => (cleanedUp ? undefined : collection.cleanup()),
      ],
      hasPrimaryFailure,
    )
  }
}

async function runRequestLocalFailureOperationLaw(
  operation: RequestLocalFailureOperation,
  baselineTitle: string,
  sourceTitle: string,
): Promise<void> {
  const historyId = ++generatedOwnershipHistoryId
  const baseline: Todo = {
    id: `shared`,
    title: baselineTitle,
    detail: `required baseline detail`,
  }
  const inserted: Todo = {
    id: baseline.id,
    title: sourceTitle,
    detail: `complete insert detail`,
  }
  const adapter = createRecordingAdapter(
    operation === `insert` ? [] : [baseline],
  )
  const loadPersistedRows = adapter.loadSubset.bind(adapter)
  const loadEntered = createEventGate()
  const rejectLoad = createEventGate()
  const loadFailure = new Error(
    `generated request-local ${operation} load failure`,
  )
  let loadCalls = 0
  adapter.loadSubset = async (...args) => {
    loadCalls++
    if (loadCalls === 1) {
      loadEntered.resolve()
      await rejectLoad.promise
      throw loadFailure
    }
    return loadPersistedRows(...args)
  }
  let sourceParams!: TodoSyncParams
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: `generated-request-local-failure-${historyId}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        rowUpdateMode: `partial`,
        sync: (params) => {
          sourceParams = params
          params.markReady()
          return { loadSubset: () => true }
        },
      },
      persistence: { adapter },
    }),
  )
  const expectedRows =
    operation === `delete`
      ? []
      : operation === `insert`
        ? [inserted]
        : [{ ...baseline, title: sourceTitle }]
  let load: Promise<void> | undefined
  let receipt: Promise<void> | undefined
  let hasPrimaryFailure = false

  try {
    await atPersistedOracleCheckpoint(
      collection.stateWhenReady(),
      `generated request-local collection ready`,
    )
    load = Promise.resolve(collection._sync.loadSubset({ limit: 1 })).then(
      () => undefined,
    )
    void load.catch(() => undefined)
    await atPersistedOracleCheckpoint(
      loadEntered.promise,
      `generated request-local load entered`,
    )

    sourceParams.begin()
    sourceParams.write(
      operation === `delete`
        ? { type: `delete`, key: baseline.id }
        : operation === `insert`
          ? { type: `insert`, value: inserted }
          : {
              type: `update`,
              value: { id: baseline.id, title: sourceTitle } as Todo,
            },
    )
    receipt = Promise.resolve(sourceParams.commit()).then(() => undefined)
    const receiptState = observeSettlement(receipt)
    oracleAssertion('existing comparison at 1028', () =>
      expect(receiptState.read()).toEqual({ status: `pending` }),
    )

    rejectLoad.resolve()
    const rejectedLoad = load
    await oracleAssertion('existing comparison at 1031', () =>
      expect(
        atPersistedOracleCheckpoint(
          rejectedLoad,
          `generated request-local rejection`,
        ),
      ).rejects.toBe(loadFailure),
    )
    await atPersistedOracleCheckpoint(
      receipt,
      `generated request-local receipt settlement`,
    )
    expectRequestLocalFailureObservation(
      {
        receiptStatus: receiptState.read().status,
        publicRows: sortedTodoRows(
          [...collection.values()].map(stripVirtualProps),
        ),
        durableRows: sortedTodoRows(adapter.rows.values()),
        status: collection.status,
        publicError: collection._lifecycle.getSyncError(),
      },
      expectedRows,
    )

    await atPersistedOracleCheckpoint(
      Promise.resolve(collection._sync.loadSubset({ limit: 1 })),
      `generated request-local retry`,
    )
    expectRequestLocalFailureObservation(
      {
        receiptStatus: receiptState.read().status,
        publicRows: sortedTodoRows(
          [...collection.values()].map(stripVirtualProps),
        ),
        durableRows: sortedTodoRows(adapter.rows.values()),
        status: collection.status,
        publicError: collection._lifecycle.getSyncError(),
      },
      expectedRows,
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    rejectLoad.resolve()
    await cleanupPersistedOracle(
      [
        () => load?.catch(() => undefined),
        () => receipt?.catch(() => undefined),
        () => collection.cleanup(),
      ],
      hasPrimaryFailure,
    )
  }
}

async function runGeneratedAbortGraphHistory(
  history: AbortGraphHistory,
): Promise<void> {
  for (const relationship of history.relationships) {
    await runAbortRelationshipLaw(
      relationship,
      history.titles[0],
      history.titles[1],
    )
  }
}

async function runGeneratedOwnerIsolationHistory(
  history: OwnerIsolationHistory,
): Promise<void> {
  for (const operation of history.operations) {
    await runBareOwnerOperationLaw(operation, history.queuedTitle)
  }
}

async function runGeneratedOpenTransactionBoundaryHistory(
  history: OpenTransactionBoundaryHistory,
): Promise<void> {
  for (const boundary of history.boundaries) {
    await runInternalOpenTransactionBoundaryLaw(boundary, history.hydratedTitle)
  }
}

async function runGeneratedRequestLocalFailureHistory(
  history: RequestLocalFailureHistory,
): Promise<void> {
  for (const operation of history.operations) {
    await runRequestLocalFailureOperationLaw(
      operation,
      history.titles[0],
      history.titles[1],
    )
  }
}

function registerExistingPersistenceProperty<Value>(
  property: string,
  arbitrary: fc.Arbitrary<Value>,
  runs: number,
  fixedSeeds: ReadonlyArray<number>,
  run: (value: Value) => Promise<void>,
): void {
  oracleProperty({
    id: property,
    law: {
      statement: `The existing independent persistence models judge each legal history at its original public, receipt, durable-row, and metadata checkpoints.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the individual laws stated beside the retained model helpers.`,
      limits: `The existing bounded recording-adapter histories; no additional provider, native host, schedule, or gap-closure claim.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: { arbitrary, runs, fixedSeeds },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => run(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
}
function registerGeneratedPersistenceProperty<Value>(options: {
  property: string
  title: string
  arbitrary: fc.Arbitrary<Value>
  fixedSeed: number
  run: (value: Value) => Promise<void>
}): void {
  registerExistingPersistenceProperty(
    options.property,
    options.arbitrary,
    4,
    [options.fixedSeed],
    options.run,
  )
}

// Each property stands aside during another property's replay, so the block
// needs no replay guard of its own. Its grammar and check calibrations run no
// production and live in persisted-model-calibration.test.ts.
describe(`generated persistence durability oracles`, () => {
  registerSourceFifoOrderingOracle({
    property: `sqlite-persistence.source-fifo-order`,
    owns: [`src/persisted.ts`],
    receivingPath: `Controlled single-process persistence adapter.`,
  })
  registerGeneratedPersistenceProperty({
    property: `sqlite-persistence.abort-graph`,
    title: `abort graphs preserve independent siblings and reject dependent suffixes`,
    arbitrary: abortGraphHistory,
    fixedSeed: generatedPersistenceFixedSeeds.abortGraph,
    run: runGeneratedAbortGraphHistory,
  })
  registerGeneratedPersistenceProperty({
    property: `sqlite-persistence.owner-isolation`,
    title: `bare operations cannot capture another owner's transaction`,
    arbitrary: ownerIsolationHistory,
    fixedSeed: generatedPersistenceFixedSeeds.ownerIsolation,
    run: runGeneratedOwnerIsolationHistory,
  })
  registerGeneratedPersistenceProperty({
    property: `sqlite-persistence.open-transaction-boundary`,
    title: `open transaction boundaries leave no core marker`,
    arbitrary: openTransactionBoundaryHistory,
    fixedSeed: generatedPersistenceFixedSeeds.openTransactionBoundary,
    run: runGeneratedOpenTransactionBoundaryHistory,
  })
  registerGeneratedPersistenceProperty({
    property: `sqlite-persistence.request-local-failure-buffered-source`,
    title: `request-local load failure preserves buffered source semantics`,
    arbitrary: requestLocalFailureHistory,
    fixedSeed: generatedPersistenceFixedSeeds.requestLocalFailure,
    run: runGeneratedRequestLocalFailureHistory,
  })
})

// The block needs no replay guard: each property in it stands aside during
// another property's replay.
describe(`persistedCollectionOptions`, () => {
  const hydrationBoundaryPositions = [`during`, `straddles`, `after`] as const

  async function runHydrationBoundaryCommit(
    position: (typeof hydrationBoundaryPositions)[number],
  ): Promise<void> {
    const hydrationEntered = createEventGate()
    const hydration = createEventGate()
    const adapter = createRecordingAdapter()
    const restoreBaselineRows = overrideBaselineRows(adapter, async () => {
      hydrationEntered.resolve()
      await hydration.promise
      return []
    })

    const persistedTransactionOrder: Array<string> = []
    const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
    adapter.applyCommittedTx = async (...args) => {
      const title = args[1].mutations.find(
        (mutation) => mutation.type !== `delete`,
      )?.value as Todo | undefined
      if (title) persistedTransactionOrder.push(title.title)
      await applyCommittedTx(...args)
    }

    let remoteBegin: (() => void) | undefined
    let remoteWrite:
      ((message: { type: `insert`; value: Todo }) => void) | undefined
    let remoteCommit: (() => true | Promise<void>) | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `hydration-boundary-${position}`,
        getKey: (item) => item.id,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            remoteBegin = begin
            remoteWrite = write as (message: {
              type: `insert`
              value: Todo
            }) => void
            remoteCommit = commit
            markReady()
          },
        },
        persistence: { adapter },
      }),
    )
    const ledger: Array<DurabilityLedgerEvent> = []
    const transactionId = position
    const row = { id: `shared`, title: position }
    let receipt: Promise<void> | undefined
    let hasPrimaryFailure = false

    const beginAndWrite = () => {
      ledger.push({ type: `begin`, transactionId })
      remoteBegin?.()
      ledger.push({ type: `write`, transactionId, row })
      remoteWrite?.({ type: `insert`, value: row })
    }
    const commit = () => {
      ledger.push({ type: `commit`, transactionId })
      const applied = remoteCommit?.()
      oracleAssertion('existing comparison at 1746', () =>
        expect(applied).toBeInstanceOf(Promise),
      )
      receipt = Promise.resolve(applied).then(() => undefined)
    }

    try {
      const ready = collection.stateWhenReady()
      await atPersistedOracleCheckpoint(
        hydrationEntered.promise,
        `${position} hydration entered`,
      )
      oracleAssertion('existing comparison at 1756', () =>
        expect(remoteBegin).toBeTypeOf(`function`),
      )
      oracleAssertion('existing comparison at 1757', () =>
        expect(remoteCommit).toBeTypeOf(`function`),
      )

      if (position === `during`) {
        beginAndWrite()
        commit()
        hydration.resolve()
        await atPersistedOracleCheckpoint(
          ready,
          `${position} hydration completed`,
        )
      } else {
        if (position === `straddles`) beginAndWrite()
        hydration.resolve()
        await atPersistedOracleCheckpoint(
          ready,
          `${position} hydration completed`,
        )
        if (position === `after`) beginAndWrite()
        commit()
      }

      const settlement = observeSettlement(receipt!)
      const checkpointId = `checkpoint-${position}`
      const checkpointRow = { id: checkpointId, title: checkpointId }
      ledger.push({ type: `begin`, transactionId: checkpointId })
      remoteBegin?.()
      ledger.push({
        type: `write`,
        transactionId: checkpointId,
        row: checkpointRow,
      })
      remoteWrite?.({ type: `insert`, value: checkpointRow })
      ledger.push({ type: `commit`, transactionId: checkpointId })
      const checkpointReceipt = remoteCommit?.()
      oracleAssertion('existing comparison at 1791', () =>
        expect(checkpointReceipt).toBeInstanceOf(Promise),
      )
      await atPersistedOracleCheckpoint(
        Promise.resolve(checkpointReceipt),
        `${position} later durable receipt`,
      )

      // A settled later durable receipt is the exact cut: FIFO forbids it
      // from overtaking an earlier commit opened in the old phase.
      oracleAssertion('existing comparison at 1799', () =>
        expect(settlement.read()).toEqual({ status: `fulfilled` }),
      )
      const expected = foldDurabilityLedger(ledger)
      oracleAssertion('existing comparison at 1801', () =>
        expect(persistedTransactionOrder).toEqual(expected.commitOrder),
      )
      oracleAssertion('existing comparison at 1802', () =>
        expect(stripVirtualProps(collection.get(`shared`))).toEqual(row),
      )
      oracleAssertion('existing comparison at 1803', () =>
        expect(adapter.rows.get(`shared`)).toEqual(row),
      )
      oracleAssertion('existing comparison at 1804', () =>
        expect(adapter.rows.get(checkpointId)).toEqual(checkpointRow),
      )

      await collection.cleanup()
      restoreBaselineRows()
      const reopened = createCollection(
        persistedCollectionOptions<Todo, string>({
          id: `hydration-boundary-${position}`,
          getKey: (item) => item.id,
          sync: { sync: ({ markReady }) => markReady() },
          persistence: { adapter },
        }),
      )
      let hasReopenFailure = false
      try {
        await atPersistedOracleCheckpoint(
          reopened.stateWhenReady(),
          `${position} reopened hydration completed`,
        )
        oracleAssertion('existing comparison at 1822', () =>
          expect(stripVirtualProps(reopened.get(`shared`))).toEqual(
            expected.committedRows.get(`shared`),
          ),
        )
      } catch (error) {
        hasReopenFailure = true
        throw error
      } finally {
        await cleanupPersistedOracle(
          [() => reopened.cleanup()],
          hasReopenFailure,
        )
      }
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      hydration.resolve()
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.hydration-boundary-commit`,
    law: {
      statement: `A source transaction that commits during, straddling, or after a persisted hydration settles durably, with its row public and durable once.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The three commit positions relative to one held recording-adapter hydration.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: hydrationBoundaryPositions,
    label: (position) =>
      `durably settles a source transaction that commits ${position} persisted hydration`,
    resolve: (position) => ({ position }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runHydrationBoundaryCommit(plan.position),
      ),
    check: forwardAssertionJudgment,
  })

  async function runHydrationStraddleSiblingFifo(): Promise<void> {
    const hydrationEntered = createEventGate()
    const hydration = createEventGate()
    const adapter = createRecordingAdapter()
    overrideBaselineRows(adapter, async () => {
      hydrationEntered.resolve()
      await hydration.promise
      return []
    })
    const persistedTransactionOrder: Array<string> = []
    const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
    adapter.applyCommittedTx = async (...args) => {
      const row = args[1].mutations.find(
        (mutation) => mutation.type !== `delete`,
      )?.value as Todo | undefined
      if (row) persistedTransactionOrder.push(row.title)
      await applyCommittedTx(...args)
    }

    let remoteBegin: (() => void) | undefined
    let remoteWrite:
      ((message: { type: `insert`; value: Todo }) => void) | undefined
    let remoteCommit: (() => true | Promise<void>) | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `hydration-straddle-sibling-fifo`,
        getKey: (item) => item.id,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            remoteBegin = begin
            remoteWrite = write as (message: {
              type: `insert`
              value: Todo
            }) => void
            remoteCommit = commit
            markReady()
          },
        },
        persistence: { adapter },
      }),
    )
    const ledger: Array<DurabilityLedgerEvent> = []
    let firstReceipt: Promise<void> | undefined
    let secondReceipt: Promise<void> | undefined
    let hasPrimaryFailure = false

    const sourceTransaction = (transactionId: string, title: string) => {
      const row = { id: `shared`, title }
      ledger.push({ type: `begin`, transactionId })
      remoteBegin?.()
      ledger.push({ type: `write`, transactionId, row })
      remoteWrite?.({ type: `insert`, value: row })
      ledger.push({ type: `commit`, transactionId })
      return Promise.resolve(remoteCommit?.()).then(() => undefined)
    }

    try {
      const ready = collection.stateWhenReady()
      await atPersistedOracleCheckpoint(
        hydrationEntered.promise,
        `FIFO hydration entered`,
      )

      const firstRow = { id: `shared`, title: `first` }
      ledger.push({ type: `begin`, transactionId: `first` })
      remoteBegin?.()
      ledger.push({ type: `write`, transactionId: `first`, row: firstRow })
      remoteWrite?.({ type: `insert`, value: firstRow })
      hydration.resolve()
      await atPersistedOracleCheckpoint(ready, `FIFO hydration completed`)
      ledger.push({ type: `commit`, transactionId: `first` })
      firstReceipt = Promise.resolve(remoteCommit?.()).then(() => undefined)
      const firstSettlement = observeSettlement(firstReceipt)

      secondReceipt = sourceTransaction(`second`, `second`)
      const secondSettlement = observeSettlement(secondReceipt)
      await atPersistedOracleCheckpoint(
        secondReceipt,
        `later same-key receipt settled`,
      )

      const expected = foldDurabilityLedger(ledger)
      oracleAssertion('existing comparison at 1930', () =>
        expect(persistedTransactionOrder).toEqual(expected.commitOrder),
      )
      oracleAssertion('existing comparison at 1931', () =>
        expect(firstSettlement.read()).toEqual({ status: `fulfilled` }),
      )
      oracleAssertion('existing comparison at 1932', () =>
        expect(secondSettlement.read()).toEqual({ status: `fulfilled` }),
      )
      oracleAssertion('existing comparison at 1933', () =>
        expect(adapter.rows.get(`shared`)).toEqual(
          expected.committedRows.get(`shared`),
        ),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      hydration.resolve()
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  async function runAbortedHydrationStraddle(): Promise<void> {
    const hydrationEntered = createEventGate()
    const hydration = createEventGate()
    const adapter = createRecordingAdapter()
    overrideBaselineRows(adapter, async () => {
      hydrationEntered.resolve()
      await hydration.promise
      return []
    })
    let remoteBegin: (() => void) | undefined
    let remoteWrite:
      ((message: { type: `insert`; value: Todo }) => void) | undefined
    let remoteCommit:
      ((signal?: AbortSignal) => true | Promise<void>) | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `aborted-hydration-straddle`,
        getKey: (item) => item.id,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            remoteBegin = begin
            remoteWrite = write as (message: {
              type: `insert`
              value: Todo
            }) => void
            remoteCommit = commit
            markReady()
          },
        },
        persistence: { adapter },
      }),
    )
    const ledger: Array<DurabilityLedgerEvent> = []
    const controller = new AbortController()
    let hasPrimaryFailure = false

    try {
      const ready = collection.stateWhenReady()
      await atPersistedOracleCheckpoint(
        hydrationEntered.promise,
        `abort hydration entered`,
      )
      ledger.push({ type: `begin`, transactionId: `aborted` })
      remoteBegin?.()
      const row = { id: `aborted`, title: `must not apply` }
      ledger.push({ type: `write`, transactionId: `aborted`, row })
      remoteWrite?.({ type: `insert`, value: row })
      controller.abort()
      ledger.push({ type: `abort`, transactionId: `aborted` })
      hydration.resolve()
      await atPersistedOracleCheckpoint(ready, `abort hydration completed`)
      const abortedReceipt = Promise.resolve(
        remoteCommit?.(controller.signal),
      ).then(() => undefined)
      await oracleAssertion('existing comparison at 2004', () =>
        expect(
          atPersistedOracleCheckpoint(
            abortedReceipt,
            `aborted receipt settled`,
          ),
        ).rejects.toMatchObject({ name: `AbortError` }),
      )
      oracleAssertion('existing comparison at 2007', () =>
        expect(foldDurabilityLedger(ledger).committedRows.size).toBe(0),
      )
      oracleAssertion('existing comparison at 2008', () =>
        expect(collection.get(`aborted`)).toBeUndefined(),
      )
      oracleAssertion('existing comparison at 2009', () =>
        expect(adapter.rows.get(`aborted`)).toBeUndefined(),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      hydration.resolve()
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.hydration-straddle-fifo`,
    law: {
      statement: `A hydration-straddling source commit keeps its source order against a later same-key transaction, and an aborted one settles without applying.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `One fixed recording-adapter history with one held hydration and a later same-key transaction.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: [
      {
        name: `does not let a later same-key transaction overtake a hydration-straddling commit`,
      },
    ],
    label: ({ name }) => name,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runHydrationStraddleSiblingFifo(),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `persistence.hydration-straddle-abort`,
    law: {
      statement: `A hydration-straddling source commit keeps its source order against a later same-key transaction, and an aborted one settles without applying.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `One fixed recording-adapter history with one held hydration and an aborted commit.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: [
      {
        name: `settles an aborted hydration-straddling commit without applying it`,
      },
    ],
    label: ({ name }) => name,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runAbortedHydrationStraddle(),
      ),
    check: forwardAssertionJudgment,
  })

  const bufferedAbortEntries = [`startup`, `resume`, `reset`] as const

  async function runBufferedAbortReadiness(
    entry: (typeof bufferedAbortEntries)[number],
  ): Promise<void> {
    const adapter = createRecordingAdapter()
    const hydrationEntered = createEventGate()
    const releaseHydration = createEventGate()
    const coordinator =
      entry === `reset` ? createCoordinatorHarness() : undefined
    if (coordinator) {
      coordinator.requestApplyCommittedTx = async (collectionId, tx) => {
        await adapter.applyCommittedTx(
          { kind: `eager`, collectionId: collectionId },
          tx,
        )
        return {
          type: `rpc:applyCommittedTx:res`,
          rpcId: tx.txId,
          ok: true,
          term: tx.term,
          seq: tx.seq,
          latestRowVersion: tx.rowVersion,
        }
      }
    } else {
      overrideBaselineRows(adapter, async () => {
        hydrationEntered.resolve()
        await releaseHydration.promise
        return []
      })
    }
    let sourceParams!: TodoSyncParams
    let hydrateResumeBaseline: (() => Promise<void>) | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: coordinator ? `sync-present` : `buffered-abort-${entry}`,
        getKey: (row) => row.id,
        syncMode: entry === `resume` ? `on-demand` : `eager`,
        sync: {
          sync: (params) => {
            sourceParams = params
            hydrateResumeBaseline =
              params.metadata?.persistence?.hydrateBaseline
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const aborted = new AbortController()
    let keyReads = 0
    let hydration: Promise<unknown> | undefined
    let abortedReceipt: Promise<void> | undefined
    let independentReceipt: Promise<void> | undefined
    let hasPrimaryFailure = false

    try {
      if (entry === `resume`) {
        collection.startSyncImmediate()
        await atPersistedOracleCheckpoint(
          collection.stateWhenReady(),
          `resume collection ready before baseline`,
        )
        oracleAssertion('existing comparison at 2115', () =>
          expect(hydrateResumeBaseline).toBeTypeOf(`function`),
        )
        hydration = hydrateResumeBaseline!()
      } else if (coordinator) {
        await atPersistedOracleCheckpoint(
          collection.stateWhenReady(),
          `reset collection ready before reload`,
        )
        const loadSubset = adapter.loadSubset.bind(adapter)
        adapter.loadSubset = async (...args) => {
          hydrationEntered.resolve()
          await releaseHydration.promise
          return loadSubset(...args)
        }
        coordinator.emit({
          type: `collection:reset`,
          schemaVersion: 1,
          resetEpoch: 1,
        })
        hydration = Promise.resolve()
      } else {
        hydration = collection.stateWhenReady()
      }
      void hydration.catch(() => undefined)
      await atPersistedOracleCheckpoint(
        hydrationEntered.promise,
        `${entry} hydration entered`,
      )

      sourceParams.begin()
      sourceParams.write({
        type: `insert`,
        value: { id: `prefix`, title: `staged before abort` },
      })
      sourceParams.write({
        type: `insert`,
        value: {
          get id() {
            keyReads++
            if (keyReads === 2) aborted.abort()
            return `aborting`
          },
          title: `cancel before core application`,
        },
      })
      abortedReceipt = Promise.resolve(
        sourceParams.commit(aborted.signal),
      ).then(() => undefined)
      void abortedReceipt.catch(() => undefined)

      sourceParams.begin()
      sourceParams.write({
        type: `insert`,
        value: { id: `independent`, title: `survives abort` },
      })
      independentReceipt = Promise.resolve(sourceParams.commit()).then(
        () => undefined,
      )
      void independentReceipt.catch(() => undefined)

      releaseHydration.resolve()
      const outcomes = await atPersistedOracleCheckpoint(
        Promise.allSettled([hydration, abortedReceipt, independentReceipt]),
        `${entry} buffered abort settled`,
      )
      const expected = foldDurabilityLedger([
        { type: `begin`, transactionId: `aborted` },
        {
          type: `write`,
          transactionId: `aborted`,
          row: { id: `prefix`, title: `staged before abort` },
        },
        { type: `abort`, transactionId: `aborted` },
        { type: `begin`, transactionId: `independent` },
        {
          type: `write`,
          transactionId: `independent`,
          row: { id: `independent`, title: `survives abort` },
        },
        { type: `commit`, transactionId: `independent` },
      ])

      oracleAssertion('existing comparison at 2196', () =>
        expect(keyReads).toBeGreaterThanOrEqual(2),
      )
      oracleAssertion('existing comparison at 2197', () =>
        expect(outcomes.map((outcome) => outcome.status)).toEqual([
          `fulfilled`,
          `rejected`,
          `fulfilled`,
        ]),
      )
      const abortedOutcome = outcomes[1]
      if (abortedOutcome.status === `rejected`) {
        oracleAssertion('existing comparison at 2203', () =>
          expect(abortedOutcome.reason).toBeInstanceOf(
            SyncTransactionAbortedError,
          ),
        )
      }
      oracleAssertion('existing comparison at 2205', () =>
        expect(collection.status).toBe(`ready`),
      )
      oracleAssertion('existing comparison at 2206', () =>
        expect(collection._lifecycle.getSyncError()).toBeUndefined(),
      )
      oracleAssertion('existing comparison at 2207', () =>
        expect(collection.get(`prefix`)).toBeUndefined(),
      )
      oracleAssertion('existing comparison at 2208', () =>
        expect(collection.get(`aborting`)).toBeUndefined(),
      )
      oracleAssertion('existing comparison at 2209', () =>
        expect(stripVirtualProps(collection.get(`independent`))).toEqual(
          expected.committedRows.get(`independent`),
        ),
      )
      oracleAssertion('existing comparison at 2212', () =>
        expect(adapter.rows).toEqual(expected.committedRows),
      )
      oracleAssertion('existing comparison at 2213', () =>
        expect(
          adapter.applyCommittedTxCalls.map(({ tx }) =>
            tx.mutations.map(({ key }) => key),
          ),
        ).toEqual([[`independent`]]),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      releaseHydration.resolve()
      aborted.abort()
      await cleanupPersistedOracle(
        [
          () => hydration?.catch(() => undefined),
          () => abortedReceipt?.catch(() => undefined),
          () => independentReceipt?.catch(() => undefined),
          () => collection.cleanup(),
        ],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.buffered-abort-readiness`,
    law: {
      statement: `A startup, resume, or reset hydration stays ready after a buffered source transaction aborts before it applies, and the independent sibling survives.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The three hydration entries with one buffered pre-application abort.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: bufferedAbortEntries,
    label: (entry) =>
      `keeps the ${entry} hydration ready after a buffered pre-application abort`,
    resolve: (entry) => ({ entry }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runBufferedAbortReadiness(plan.entry),
      ),
    check: forwardAssertionJudgment,
  })

  // Commit acceptance creates a source obligation. Successful subset hydration
  // queued ahead of publication cannot revoke it. This finite grammar crosses
  // one/two/three queued hydrations, unreserved/reserved commit turns,
  // insert/update, and absent/present dependent successors. The two-read
  // unreserved case
  // reconstructs the report; one and three distinguish a misplaced threshold.
  // Open transactions crossing hydration are excluded here. Unreserved ones are
  // rejected below; reserved ones are covered by the persisted-read precedence
  // grammar's open commit timings.
  // This driver supplies adapter scheduling, not live Electric or OPFS delivery.
  const queuedHydrationPublications = ([`insert`, `update`] as const).flatMap(
    (type) =>
      [1, 2, 3].flatMap((hydrationCount) =>
        [false, true].flatMap((reserveCommitTurn) =>
          [false, true].map((hasSuccessor) => ({
            type,
            hydrationCount,
            reserveCommitTurn,
            hasSuccessor,
          })),
        ),
      ),
  )

  async function runQueuedHydrationPublication({
    type,
    hydrationCount,
    reserveCommitTurn,
    hasSuccessor,
  }: (typeof queuedHydrationPublications)[number]): Promise<void> {
    // https://github.com/TanStack/db/issues/2036
    const adapter = createRecordingAdapter([
      { id: `shared`, title: `persisted`, detail: `retained baseline` },
    ])
    adapter.rowMetadata.set(`shared`, { owner: `persisted` })
    const persistenceEntered = createEventGate()
    const releasePersistence = createEventGate()
    const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
    let applyCalls = 0
    adapter.applyCommittedTx = async (...args) => {
      if (++applyCalls === 1) {
        persistenceEntered.resolve()
        await releasePersistence.promise
      }
      await applyCommittedTx(...args)
      for (const mutation of args[1].mutations) {
        if (mutation.type !== `delete` && mutation.key === `shared`) {
          durableSourceTitles.push((mutation.value as Todo).title)
        }
      }
    }
    const durableSourceTitles: Array<string> = []
    const hydrationTitles: Array<string | undefined> = []
    const loadSubset = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      hydrationTitles.push(collection.get(`shared`)?.title)
      return loadSubset(...args)
    }
    let sourceParams!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `committed-source-${type}-queued-behind-hydration`,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: {
          sync: (params) => {
            sourceParams = params
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter },
      }),
    )
    const options = Array.from({ length: hydrationCount }, (_, index) => ({
      limit: index + 1,
    }))
    // Model complete source obligations independently of production queues.
    // Hydration establishes the baseline first. A cached baseline row is a
    // snapshot older than every source write, like a hydration seed
    // (maintainer decision C1 of 2026-10-23, recorded in
    // docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md):
    // a source insert names the whole row, so it replaces the baseline row
    // and resets its metadata, while a partial update merges over it and
    // keeps baseline ownership. A later partial update merges over the row
    // the first source write left.
    const sourceTitles = hasSuccessor
      ? [`first source value`, `second source value`]
      : [`first source value`]
    const expected = foldDurabilityLedger(
      sourceTitles.flatMap((title): Array<DurabilityLedgerEvent> => [
        { type: `begin`, transactionId: title },
        {
          type: `write`,
          transactionId: title,
          row:
            type === `insert`
              ? { id: `shared`, title }
              : { id: `shared`, title, detail: `retained baseline` },
        },
        { type: `commit`, transactionId: title },
      ]),
    )
    const receipts: Array<Promise<true | void>> = []
    let hasPrimaryFailure = false
    try {
      await collection.stateWhenReady()
      sourceParams.begin()
      sourceParams.write({
        type: `insert`,
        value: { id: `gate`, title: `holds apply mutex` },
      })
      const gateReceipt = Promise.resolve(sourceParams.commit())
      void gateReceipt.catch(() => undefined)
      receipts.push(gateReceipt)
      await atPersistedOracleCheckpoint(
        persistenceEntered.promise,
        `predecessor persistence entered`,
      )

      // Reserve hydrations while the predecessor holds the mutex.
      // None has started when the source transaction begins and commits.
      for (const option of options) {
        const hydration = Promise.resolve(collection._sync.loadSubset(option))
        void hydration.catch(() => undefined)
        receipts.push(hydration)
      }
      await flushAsyncWork()
      oracleAssertion('existing comparison at 2362', () =>
        expect(adapter.loadSubsetCalls).toHaveLength(0),
      )
      sourceParams.begin()
      if (reserveCommitTurn) {
        sourceParams.metadata!.persistence!.reserveCommitTurn()
      }
      sourceParams.write({
        type,
        value: { id: `shared`, title: `first source value` },
      })
      sourceParams.metadata!.collection.set(`cursor`, `first`)
      const firstReceipt = Promise.resolve(sourceParams.commit())
      void firstReceipt.catch(() => undefined)
      receipts.push(firstReceipt)

      if (hasSuccessor) {
        sourceParams.begin()
        if (reserveCommitTurn) {
          sourceParams.metadata!.persistence!.reserveCommitTurn()
        }
        oracleAssertion('existing comparison at 2381', () =>
          expect(sourceParams.metadata!.collection.get(`cursor`)).toBe(`first`),
        )
        sourceParams.write({
          type: `update`,
          value: { id: `shared`, title: `second source value` },
        })
        sourceParams.metadata!.collection.set(`cursor`, `second`)
        const secondReceipt = Promise.resolve(sourceParams.commit())
        void secondReceipt.catch(() => undefined)
        receipts.push(secondReceipt)
      }
      oracleAssertion('existing comparison at 2391', () =>
        expect(collection.get(`shared`)).toBeUndefined(),
      )

      releasePersistence.resolve()
      // Observe every receipt before cleanup. allSettled preserves rejection
      // identity alongside the wrong public/durable snapshot on main.
      const outcomes = await atPersistedOracleCheckpoint(
        Promise.allSettled(receipts),
        `committed source receipts after queued hydrations`,
      )
      oracleAssertion('existing comparison at 2400', () =>
        expect({
          outcomes,
          hydrationTitles,
          durableSourceTitles,
          status: collection.status,
          publicRow: stripVirtualProps(collection.get(`shared`)),
          durableRow: adapter.rows.get(`shared`),
          rowMetadata: adapter.rowMetadata.get(`shared`),
          cursor: adapter.collectionMetadata.get(`cursor`),
          durableKeys: adapter.applyCommittedTxCalls.map(({ tx }) =>
            tx.mutations.map(({ key }) => key),
          ),
        }).toEqual({
          outcomes: receipts.map(() => ({
            status: `fulfilled`,
            value: undefined,
          })),
          hydrationTitles: options.map((_, index) =>
            index === 0 ? undefined : `persisted`,
          ),
          durableSourceTitles: expected.commitOrder,
          status: `ready`,
          publicRow: expected.committedRows.get(`shared`),
          durableRow: expected.committedRows.get(`shared`),
          rowMetadata: type === `insert` ? undefined : { owner: `persisted` },
          cursor: hasSuccessor ? `second` : `first`,
          durableKeys: [[`gate`], ...sourceTitles.map(() => [`shared`])],
        }),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      releasePersistence.resolve()
      await cleanupPersistedOracle(
        [
          ...options.map(
            (option) => () => collection._sync.unloadSubset(option),
          ),
          () => Promise.allSettled(receipts),
          () => collection.cleanup(),
        ],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.queued-hydration-publication`,
    law: {
      statement: `A committed source insert or update queued behind persisted hydrations publishes its durable result once the hydrations finish, with or without reserveCommitTurn and a successor.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The enumerated mutation type, one to three queued hydrations, reserveCommitTurn, and successor cells.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: queuedHydrationPublications,
    label: (history) =>
      `publishes committed source ${history.type} after ${history.hydrationCount} queued hydrations (reserveCommitTurn=${history.reserveCommitTurn}, successor=${history.hasSuccessor})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runQueuedHydrationPublication(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // Law: a complete persisted value replaces the old value in every field,
  // including field absence. This follows the durable snapshot contract and
  // the chosen demand-scoped notice/reset contract above. The model at the top
  // of this file selects keys using demand and seed authority, then takes the
  // authored durable value whole. The legal grammar crosses complete demand,
  // retired-demand peer notice, and retired-demand reset with field removal,
  // addition, present-undefined transitions in a custom adapter, and scalar
  // replacement. Field-only changes keep title unchanged to reject a
  // comparator that watches title alone. The Collection and coordinator are
  // the driver; whole public rows at the settled publication checkpoint are
  // the observation. The old title-only checks could not see a retained field.
  // The removal arm reconstructs that counterexample. Removing it would lose
  // the stale-field witness; removing a route would lose its distinct admission
  // path. Addition and scalar change are neighboring controls, not a claim
  // about arbitrary nested values. Keys agree with row IDs and the fixture has
  // no accepted source transaction; a mismatched key or source-owned ordinary
  // row is outside this grammar and has a separate owner below.
  // Built-in SQLite drops undefined object fields during encoding, so those
  // two arms exercise the generic adapter boundary only; removal of a defined
  // field is the receiving SQLite-representable case.
  const durableRowShapes = (
    [`complete demand`, `retired peer notice`, `retired reset`] as const
  ).flatMap((route) =>
    (
      [
        `remove`,
        `remove with metadata`,
        `add`,
        `remove undefined`,
        `add undefined`,
        `scalar`,
      ] as const
    ).map((shape) => ({
      route,
      shape,
    })),
  )

  async function runDurableRowShape({
    route,
    shape,
  }: (typeof durableRowShapes)[number]): Promise<void> {
    const ordinary: Todo =
      shape === `add undefined`
        ? { id: `ordinary`, title: `Old` }
        : shape === `remove undefined`
          ? { id: `ordinary`, title: `Old`, detail: undefined }
          : { id: `ordinary`, title: `Old`, detail: `obsolete` }
    const removed = { id: `removed`, title: `Old` }
    const seed = { id: `seed`, title: `Hydrated`, detail: `source-owned` }
    const unseen = { id: `unseen`, title: `Only in storage` }
    const fresh: Todo =
      shape === `remove` ||
      shape === `remove with metadata` ||
      shape === `remove undefined`
        ? { id: ordinary.id, title: ordinary.title }
        : shape === `add`
          ? { ...ordinary, payload: { rank: 1 } }
          : shape === `add undefined`
            ? { ...ordinary, detail: undefined }
            : { ...ordinary, title: `Fresh` }
    const expectedFresh = structuredClone(fresh)
    const before = new Map<string, Todo>([
      [ordinary.id, structuredClone(ordinary)],
      [removed.id, structuredClone(removed)],
      [seed.id, structuredClone(seed)],
    ])
    const after = new Map<string, Todo>([
      [fresh.id, fresh],
      [unseen.id, unseen],
      [seed.id, { id: seed.id, title: `Older durable seed` }],
    ])
    const adapter = createRecordingAdapter([ordinary, removed])
    if (shape === `remove with metadata`)
      adapter.rowMetadata.set(ordinary.id, { source: `durable` })
    const coordinator = createCoordinatorHarness()
    const collectionId = `exact-shape-${route}-${shape}`
    let source!: TodoSyncParams
    const descriptor = collectionOptions(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const client = new DbClient()
    client.hydrate({
      collections: [{ collectionId, rows: [{ key: seed.id, value: seed }] }],
    })
    const collection = client.collection(descriptor)
    const firstDemand = { limit: 10 }
    const publishedOrdinaryValues: Array<Todo> = []
    const publishedChanges: Array<string> = []
    const publishedSnapshots: Array<Map<string, Todo>> = []
    const publicRows = () =>
      new Map(
        Array.from(collection.values(), (row) => [
          row.id,
          stripVirtualProps(row),
        ]),
      )
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    let hasPrimaryFailure = false
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      await collection._sync.loadSubset(firstDemand)
      expectExactSnapshot(publicRows(), before)
      if (route !== `complete demand`)
        collection._sync.unloadSubset(firstDemand)
      // An initial-state subscription would itself acquire subset demand.
      // Observe subsequent changes without changing this route's demand.
      subscription = collection.subscribeChanges(
        (batch) => {
          publishedSnapshots.push(
            new Map(
              Array.from(publicRows(), ([key, row]) => [
                key,
                structuredClone(row),
              ]),
            ),
          )
          publishedChanges.push(
            ...batch.map((change) => `${change.type}:${change.key}`),
          )
          for (const change of batch) {
            if (change.key === ordinary.id && change.type !== `delete`) {
              publishedOrdinaryValues.push(
                structuredClone(stripVirtualProps(change.value)),
              )
            }
          }
        },
        { includeInitialState: false },
      )
      const subsetReadsBeforeRevision = adapter.loadSubsetCalls.length

      adapter.rows.clear()
      for (const [key, row] of after) adapter.rows.set(key, row)
      // The peer/reset signal and its subsequent durable read describe one
      // coherent generation. Direct fixture row edits do not advance the
      // recording adapter's transaction ledger, so supply that position here.
      const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (...args) => ({
        ...(await loadResumeSnapshot(...args)),
        latestTerm: route === `retired peer notice` ? 1 : 0,
        latestSeq: route === `retired peer notice` ? 1 : 0,
        latestRowVersion: route === `retired peer notice` ? 1 : 0,
        resetEpoch: route === `retired reset` ? 1 : 0,
      })
      const expected = expectedScopedSnapshot(
        before,
        after,
        new Map([[seed.id, before.get(seed.id)!]]),
        route === `complete demand`,
      )
      const published = createEventGate()
      const runInHydrationScope = adapter.runInHydrationScope?.bind(adapter)
      adapter.runInHydrationScope = async (task) => {
        const result = await (runInHydrationScope?.(task) ?? task(adapter))
        published.resolve()
        return result
      }
      if (route === `complete demand`) {
        const completeDemand = {}
        await collection._sync.loadSubset(completeDemand)
        collection._sync.unloadSubset(completeDemand)
      } else if (route === `retired peer notice`) {
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: 1,
            txId: `exact-shape`,
            latestRowVersion: 1,
            requiresFullReload: true,
          },
          undefined,
          collectionId,
        )
        await atPersistedOracleCheckpoint(
          published.promise,
          `exact-shape peer notice published`,
        )
      } else {
        coordinator.emit(
          { type: `collection:reset`, schemaVersion: 1, resetEpoch: 1 },
          undefined,
          collectionId,
        )
        await atPersistedOracleCheckpoint(
          published.promise,
          `exact-shape reset published`,
        )
      }
      expectExactSnapshot(publicRows(), expected)
      oracleAssertion('existing comparison at 2652', () =>
        expect(publishedSnapshots).toHaveLength(1),
      )
      for (const snapshot of publishedSnapshots)
        expectExactSnapshot(snapshot, expected)
      if (shape === `remove with metadata`)
        oracleAssertion('existing comparison at 2656', () =>
          expect(source.metadata?.row.get(ordinary.id)).toStrictEqual({
            source: `durable`,
          }),
        )
      oracleAssertion('existing comparison at 2659', () =>
        expect(adapter.loadSubsetCalls).toHaveLength(
          subsetReadsBeforeRevision + (route === `complete demand` ? 1 : 0),
        ),
      )
      oracleAssertion('existing comparison at 2662', () =>
        expect(publishedOrdinaryValues.length).toBeGreaterThan(0),
      )
      for (const row of publishedOrdinaryValues)
        oracleAssertion('existing comparison at 2664', () =>
          expect(row).toStrictEqual(expectedFresh),
        )
      oracleAssertion('existing comparison at 2665', () =>
        expect(publishedChanges).toContain(`delete:removed`),
      )
      oracleAssertion('existing comparison at 2666', () =>
        expect(
          publishedChanges.some((change) => change.endsWith(`:seed`)),
        ).toBe(false),
      )
      if (route === `complete demand`)
        oracleAssertion('existing comparison at 2670', () =>
          expect(publishedChanges).toContain(`insert:unseen`),
        )
      else
        oracleAssertion('existing comparison at 2672', () =>
          expect(
            publishedChanges.some((change) => change.endsWith(`:unseen`)),
          ).toBe(false),
        )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      subscription?.unsubscribe()
      if (route === `complete demand`)
        collection._sync.unloadSubset(firstDemand)
      await cleanupPersistedOracle([() => client.cleanup()], hasPrimaryFailure)
    }
  }

  oracleProperty({
    id: `persistence.durable-row-shape`,
    law: {
      statement: `A durable row published within complete demand, a retired peer notice, or a retired reset keeps its exact durable field set, as the scoped snapshot model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The enumerated route and row-shape cells over the recording adapter.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: durableRowShapes,
    label: (history) =>
      `publishes exact durable row shape within ${history.route} (${history.shape})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runDurableRowShape(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // A durable read supplies no new source write for an unchanged
  // row (sync metadata session decision 15). VirtualOrigin therefore keeps
  // the attribution earned by its previous local confirmation. A peer
  // rescan with retired demand can validate only accepted keys. With none,
  // it still owes collection metadata but has no row domain to scan.
  const validationStates = [
    `complete read retains local confirmation`,
    `bounded read retains local confirmation`,
    `bounded read replaces a changed row`,
    `bounded read replaces only row metadata`,
    `empty retired demand`,
    `targeted notice without a metadata API`,
    `bounded read without a metadata API`,
    `peer reload without a metadata API`,
    `bounded read keeps held metadata without a named write`,
    `retired demand with an accepted row`,
    `seed during metadata-only read`,
    `seed during metadata-only read after a named row`,
    `retired demand confirms a durable deletion`,
  ] as const
  // The retired-full-reload family of persisted-reload-validation-oracle.ts
  // crosses a no-demand full reload with previously public rows that keep,
  // change, clear metadata or lose their row, and a later demand. Its label
  // selects it; the original states ignore its dimensions.
  type ValidationHistory = {
    state: (typeof validationStates)[number] | typeof retiredReloadFamily.label
    rank: number
    limit: number
    retiredReload: RetiredReload
  }
  const validationHistory = fc.record({
    state: fc.constantFrom(...validationStates, retiredReloadFamily.label),
    rank: fc.integer({ min: 1, max: 10_000 }),
    limit: fc.integer({ min: 1, max: 8 }),
    retiredReload: retiredReloadFamily.dimensions,
  })
  const localValidationRow = (rank: number) => ({
    id: `local-${rank}`,
    title: `Row ${rank}`,
  })
  const changedValidationRow = (rank: number) => ({
    ...localValidationRow(rank),
    title: `Changed row ${rank}`,
  })
  function validationModel({ state, rank }: ValidationHistory) {
    const lateSeed =
      state === `seed during metadata-only read` ||
      state === `seed during metadata-only read after a named row`
    const deleted = state === `retired demand confirms a durable deletion`
    const boundedWithoutMetadata =
      state === `bounded read without a metadata API`
    const reloadWithoutMetadata = state === `peer reload without a metadata API`
    const noMetadataApi = state === `targeted notice without a metadata API`
    const retired =
      state === `empty retired demand` ||
      noMetadataApi ||
      state === `retired demand with an accepted row` ||
      lateSeed ||
      deleted
    const empty =
      state === `empty retired demand` ||
      noMetadataApi ||
      lateSeed ||
      boundedWithoutMetadata ||
      reloadWithoutMetadata
    const heldMetadata =
      state === `bounded read keeps held metadata without a named write`
    const changed =
      state === `bounded read replaces a changed row` || heldMetadata
    const rows = empty
      ? []
      : [
          {
            ...localValidationRow(rank),
            origin: heldMetadata ? `remote` : `local`,
          },
        ]
    const seeded = [{ ...localValidationRow(rank), origin: `remote` }]
    const cuts: Array<{ checkpoint: string; law: string; value: unknown }> = [
      {
        checkpoint: `before validation`,
        law: `local confirmation`,
        value: rows,
      },
      ...(state === `bounded read replaces only row metadata`
        ? [
            {
              checkpoint: `old row metadata`,
              law: `no old row metadata`,
              value: undefined,
            },
            {
              checkpoint: `new row metadata`,
              law: `same-row validation receives authoritative row metadata`,
              value: { revision: rank },
            },
          ]
        : []),
      ...(heldMetadata
        ? [
            {
              checkpoint: `new row metadata`,
              law: `an ordinary bounded cache read keeps held row metadata`,
              value: { revision: 0 },
            },
          ]
        : []),
      ...(deleted
        ? [
            {
              checkpoint: `authoritative base after the deletion`,
              law: `a durable deletion removes the key from the exposed authoritative base`,
              value: false,
            },
          ]
        : []),
      ...(lateSeed
        ? [
            {
              checkpoint: `seed during the read`,
              law: `the Collection accepts the seed while only metadata is being read`,
              value: seeded,
            },
          ]
        : []),
      {
        checkpoint: `after validation`,
        law: reloadWithoutMetadata
          ? `a peer reload publishes durable rows without optional metadata controls`
          : boundedWithoutMetadata
            ? `the bounded read admits the durable row without optional metadata controls`
            : changed
              ? `changed accepted rows receive durable values`
              : lateSeed
                ? `a read without rows cannot establish row absence`
                : deleted
                  ? `a complete durable read can establish row absence`
                  : `unchanged accepted rows retain their origin`,
        value:
          boundedWithoutMetadata || reloadWithoutMetadata
            ? seeded
            : changed
              ? [{ ...changedValidationRow(rank), origin: `remote` }]
              : lateSeed
                ? seeded
                : deleted
                  ? []
                  : rows,
      },
      {
        checkpoint: `reach`,
        law: `the selected validation path ran`,
        value: state,
      },
    ]
    // A peer rescan owes its collection metadata even when there are no
    // accepted rows. It has no row work in the empty case.
    if (retired)
      cuts.push(
        {
          checkpoint: `following source receipt`,
          law: `the read lets the next source transaction reach acceptance`,
          value: `accepted`,
        },
        {
          checkpoint: `peer collection metadata`,
          law: `retired demand receives collection metadata`,
          value: noMetadataApi ? undefined : rank,
        },
      )
    if (boundedWithoutMetadata || reloadWithoutMetadata)
      cuts.push({
        checkpoint: `following source receipt`,
        law: `the read lets the next source transaction reach acceptance`,
        value: `accepted`,
      })
    if ((empty && !boundedWithoutMetadata && !reloadWithoutMetadata) || deleted)
      cuts.push({
        checkpoint: `retired row reads`,
        law: empty
          ? `no row reads without demand or accepted rows`
          : `a row read establishes the deletion`,
        value: empty ? 0 : 1,
      })
    return cuts
  }

  oracleProperty({
    id: `persistence.accepted-row-validation`,
    law: {
      statement: `Validation preserves an unchanged accepted row's origin and does no row reads after demand retires from an empty Collection. A metadata-only read supplies no evidence of row absence, even if the Collection accepts a row during the read. A bounded read, peer reload and targeted metadata notice leave a source usable when its sync controls omit the optional metadata API. A full-reload notice with no active demand corrects only the rows already public from complete durable evidence: an unchanged row keeps its value and row metadata without a change batch, a changed row takes its stored value and metadata, a row storage lacks is deleted, and no stored row is admitted; it reads rows at most once, and not at all when no row is public. A later complete, constrained or empty-page demand adds only the rows it covers, retracts nothing outside its scope, and reads rows once.`,
      authority: `Sync metadata session decisions 15 (unchanged rows keep their status; changed stored metadata is a source write) and 23 (row metadata exists only with its row), VirtualOrigin (local confirmation), scoped retired-demand validation (P6: a retired demand validates previously public keys and admits none), maintainer decision of 2026-12-10 (a tab reads no metadata for a row it lacks in view), and decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: storage read counts are an implementation choice that the oracle bounds.`,
      limits: `One complete or bounded demand, or one peer rescan, with a controlled adapter and coordinator. A seed can enter while a retired-demand metadata read is held. Core-held rows and native delivery are separate witnesses. The full-reload family has two candidate rows and one unrequested row, one notice, and no metadata-only peer edit.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: validationHistory,
      fixedSeeds: [2_220_043],
      runs: 36,
      states: [...validationStates, ...retiredReloadFamily.states],
      constructed: [
        ...validationStates.map((state) => ({
          name: state,
          enters: [state],
          build: (history: ValidationHistory) => ({ ...history, state }),
        })),
        ...retiredReloadFamily.states.map((state) => ({
          name: state,
          enters: [state],
          build: (history: ValidationHistory): ValidationHistory => ({
            ...history,
            state: retiredReloadFamily.label,
            retiredReload: retiredReloadFamily.enter(
              state,
              history.retiredReload,
            ),
          }),
        })),
      ],
      fixed: [
        {
          name: `a metadata-only read keeps a row accepted during the read`,
          history: {
            state: `seed during metadata-only read after a named row`,
            rank: 1,
            limit: 1,
            retiredReload: {
              before: `none`,
              a: { metadata: false, peer: `keep` },
              b: { metadata: false, peer: `keep` },
              later: `none`,
            },
          },
        },
      ],
    },
    model: (history): unknown =>
      history.state === retiredReloadFamily.label
        ? retiredReloadFamily.model(history.retiredReload, history.rank)
        : validationModel(history),
    driver: async (history, observe) => {
      if (history.state === retiredReloadFamily.label)
        return retiredReloadFamily.driver(
          history.retiredReload,
          history.rank,
          observe,
        )
      const { state, rank, limit } = history
      const adapter = createRecordingAdapter()
      const coordinator = createCoordinatorHarness()
      const acknowledge = coordinator.requestApplyCommittedTx
      coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
        await (scoped ?? adapter).applyCommittedTx(
          { kind: `eager`, collectionId: id },
          tx,
        )
        return acknowledge(id, tx, scoped)
      }
      const complete = state === `complete read retains local confirmation`
      const heldMetadata =
        state === `bounded read keeps held metadata without a named write`
      const changed =
        state === `bounded read replaces a changed row` || heldMetadata
      const metadataOnly = state === `bounded read replaces only row metadata`
      const boundedWithoutMetadata =
        state === `bounded read without a metadata API`
      const bounded =
        boundedWithoutMetadata ||
        state === `bounded read retains local confirmation` ||
        changed ||
        metadataOnly
      const priorNotice =
        state === `seed during metadata-only read after a named row`
      const lateSeed = priorNotice || state === `seed during metadata-only read`
      const deleted = state === `retired demand confirms a durable deletion`
      const reloadWithoutMetadata =
        state === `peer reload without a metadata API`
      const noMetadataApi =
        boundedWithoutMetadata ||
        reloadWithoutMetadata ||
        state === `targeted notice without a metadata API`
      const empty =
        state === `empty retired demand` || noMetadataApi || lateSeed
      const demand = { limit: bounded ? limit + 1 : limit }
      const started = createEventGate()
      const metadataRead = createEventGate()
      const finishMetadataRead = createEventGate()
      const client = new DbClient()
      let source!: TodoSyncParams
      const config = persistedCollectionOptions<Todo, string>({
        id: `accepted-row-validation-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            source.markReady()
            started.resolve()
            return { loadSubset: () => true }
          },
        },
        onInsert: async ({ transaction }) => {
          source.begin()
          // A source truncate leaves storage authorship unknown (D15).
          // Confirm the local row with an update that writes no metadata.
          if (metadataOnly) source.truncate({ markReady: false })
          for (const mutation of transaction.mutations)
            source.write({
              type: metadataOnly ? `update` : `insert`,
              value: mutation.modified,
            })
          await whenSyncAccepted(source.commit())
        },
        persistence: { adapter, coordinator },
      })
      const collection = client.collection(
        collectionOptions(
          noMetadataApi
            ? {
                ...config,
                sync: {
                  ...config.sync,
                  sync: (controls) =>
                    config.sync.sync({ ...controls, metadata: undefined }),
                },
              }
            : config,
        ),
      )
      const drainNotice = async () => {
        source.begin()
        await whenSyncAccepted(source.commit())
      }
      const rows = () =>
        Array.from(collection.values(), (row) => ({
          id: row.id,
          title: row.title,
          origin: row.$origin,
        }))
      try {
        collection.startSyncImmediate()
        await atPersistedOracleCheckpoint(started.promise, `source started`)
        if (heldMetadata) {
          const row = localValidationRow(rank)
          adapter.rows.set(row.id, row)
          adapter.rowMetadata.set(row.id, { revision: 0 })
        }
        await collection._sync.loadSubset(demand)
        if (!empty && !heldMetadata)
          await collection.insert(localValidationRow(rank)).when(`settled`)
        const before = rows()
        observe(`before validation`, before)
        if (reloadWithoutMetadata) {
          const row = localValidationRow(rank)
          adapter.rows.set(row.id, row)
          adapter.rowMetadata.set(row.id, { revision: rank })
          coordinator.emit(
            {
              type: `tx:committed`,
              term: 1,
              seq: 1,
              txId: `reload-without-metadata-controls`,
              latestRowVersion: 1,
              requiresFullReload: true,
            },
            undefined,
            collection.id,
          )
          observe(
            `following source receipt`,
            await drainNotice().then(
              () => `accepted`,
              (error: unknown) =>
                error instanceof Error ? error.name : `rejected`,
            ),
          )
          observe(`reach`, state)
        } else if (complete || bounded) {
          if (changed) {
            const row = changedValidationRow(rank)
            adapter.rows.set(row.id, row)
          }
          const rowKey = localValidationRow(rank).id
          if (heldMetadata) adapter.rowMetadata.set(rowKey, { revision: rank })
          if (boundedWithoutMetadata) {
            adapter.rows.set(rowKey, localValidationRow(rank))
            adapter.rowMetadata.set(rowKey, { revision: rank })
          }
          if (metadataOnly) {
            observe(`old row metadata`, source.metadata?.row.get(rowKey))
            adapter.rowMetadata.set(rowKey, { revision: rank })
          }
          const reads = adapter.loadSubsetCalls.length
          const read = collection._sync.loadSubset(bounded ? { limit } : {})
          if (boundedWithoutMetadata) {
            // A receiving host can omit SyncConfig.metadata. Read and settle
            // through the wrapper so a failure is seen on the public row or
            // the next source transaction's acceptance.
            await Promise.resolve(read).catch(() => undefined)
            observe(
              `following source receipt`,
              await drainNotice().then(
                () => `accepted`,
                (error: unknown) =>
                  error instanceof Error ? error.name : `rejected`,
              ),
            )
          } else await read
          if (metadataOnly || heldMetadata)
            observe(`new row metadata`, source.metadata?.row.get(rowKey))
          if (
            adapter.loadSubsetCalls.length > reads &&
            adapter.loadSubsetCalls.at(-1)?.options.limit ===
              (bounded ? limit : undefined) &&
            (boundedWithoutMetadata ||
              heldMetadata ||
              before.some((row) => row.origin === `local`))
          )
            observe(`reach`, state)
        } else {
          collection._sync.unloadSubset(demand)
          const row = localValidationRow(rank)
          if (deleted) adapter.rows.delete(row.id)
          if (priorNotice) {
            const peerRow = changedValidationRow(rank)
            adapter.rows.set(peerRow.id, peerRow)
            coordinator.emit(
              {
                type: `tx:committed`,
                term: 1,
                seq: 1,
                txId: `named-row-while-undemanded`,
                latestRowVersion: 1,
                requiresFullReload: false,
                changedRows: [{ key: peerRow.id, value: peerRow }],
                deletedKeys: [],
                rowMetadataMutations: [],
              },
              undefined,
              collection.id,
            )
            await drainNotice()
          }
          if (lateSeed) {
            // The reload reads collection metadata inside its resume snapshot;
            // the standalone loadCollectionMetadata read is no longer called.
            const read = adapter.loadResumeSnapshot.bind(adapter)
            adapter.loadResumeSnapshot = async (...args) => {
              metadataRead.resolve()
              await finishMetadataRead.promise
              return read(...args)
            }
          }
          if (!deleted)
            adapter.rows.set(`peer-${rank}`, {
              id: `peer-${rank}`,
              title: `Outside retired demand`,
            })
          adapter.collectionMetadata.set(`peer`, rank)
          const scans = adapter.loadResumeSnapshotCalls.length
          const subsetReads = adapter.loadSubsetCalls.length
          const last = adapter.applyCommittedTxCalls.at(-1)?.tx
          coordinator.emit(
            {
              type: `tx:committed`,
              term: last?.term ?? 1,
              seq: (last?.seq ?? (priorNotice ? 1 : 0)) + 1,
              txId: `retired-peer-write`,
              latestRowVersion: (last?.rowVersion ?? (priorNotice ? 1 : 0)) + 1,
              ...(noMetadataApi
                ? {
                    requiresFullReload: false,
                    changedRows: [],
                    deletedKeys: [],
                    rowMetadataMutations: [
                      { type: `set`, key: row.id, value: { revision: rank } },
                    ],
                    collectionMetadataMutations: [
                      { type: `set`, key: `peer`, value: rank },
                    ],
                  }
                : { requiresFullReload: true }),
            },
            undefined,
            collection.id,
          )
          if (lateSeed) {
            await atPersistedOracleCheckpoint(
              metadataRead.promise,
              `metadata read`,
            )
            client.hydrate({
              collections: [
                {
                  collectionId: collection.id,
                  rows: [{ key: row.id, value: row }],
                },
              ],
            })
            observe(`seed during the read`, rows())
            finishMetadataRead.resolve()
          }
          // This empty source commit sits behind the notice's application on
          // the wrapper's apply lock, so the observation includes its I/O.
          observe(
            `following source receipt`,
            await drainNotice().then(
              () => `accepted`,
              (error: unknown) =>
                error instanceof Error ? error.name : `rejected`,
            ),
          )
          observe(
            `peer collection metadata`,
            source.metadata?.collection.get(`peer`),
          )
          observe(
            `retired row reads`,
            adapter.loadSubsetCalls.length -
              subsetReads +
              adapter.loadResumeSnapshotCalls
                .slice(scans)
                .filter((call) => call.includeRows !== false).length,
          )
          if (empty === (before.length === 0)) observe(`reach`, state)
        }
        observe(`after validation`, rows())
        if (deleted)
          observe(
            `authoritative base after the deletion`,
            collection.base.has(localValidationRow(rank).id),
          )
      } finally {
        finishMetadataRead.resolve()
        await client.cleanup()
      }
    },
    check: (plan, trace, expected) => {
      if (plan.state === retiredReloadFamily.label)
        return retiredReloadFamily.check(
          plan.retiredReload,
          trace,
          expected as ReturnType<typeof retiredReloadFamily.model>,
        )
      for (const { checkpoint, law, value } of expected as ReturnType<
        typeof validationModel
      >) {
        const observed = trace.find((entry) => entry.checkpoint === checkpoint)
        const difference = differs(checkpoint, law, observed?.value, value)
        if (difference) return difference
      }
      return pass
    },
    reached: (plan, trace) =>
      plan.state === retiredReloadFamily.label
        ? retiredReloadFamily.reached(plan.retiredReload, trace)
        : validationStates.filter((state) =>
            trace.some(
              (entry) => entry.checkpoint === `reach` && entry.value === state,
            ),
          ),
    calibrations: [
      ...retiredReloadFamily.calibrations.map(({ state, ...calibration }) => ({
        ...calibration,
        history: { constructed: state },
      })),
      {
        name: `rejects a lost local confirmation`,
        law: `unchanged accepted rows retain their origin`,
        history: { constructed: `complete read retains local confirmation` },
        corrupt: (trace, { rank }) =>
          trace.map((entry) =>
            entry.checkpoint === `after validation`
              ? {
                  ...entry,
                  value: [{ ...localValidationRow(rank), origin: `remote` }],
                }
              : entry,
          ),
      },
      {
        name: `rejects an unrestricted read with no rows to validate`,
        law: `no row reads without demand or accepted rows`,
        history: { constructed: `empty retired demand` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retired row reads`
              ? { ...entry, value: 1 }
              : entry,
          ),
      },
    ],
  })

  // A commit notice carries a term and row version without a reset epoch.
  // The durable rows after a reset determine what the Collection can publish
  // when a notice in that same term arrives, including an old notice.
  const sameTermOrders = [
    `current notice first`,
    `retired notice first`,
  ] as const
  const sameTermNoticeLaw = `a reset fences same-term notices to durable rows`
  type SameTermHistory = {
    order: (typeof sameTermOrders)[number]
    rank: number
  }
  oracleProperty<SameTermHistory, Array<Array<string>>>({
    id: `persistence.same-term-notice-after-reset`,
    law: {
      statement: `A same-term notice after a reset publishes the current durable rows. An old-epoch notice cannot insert its stale row or prevent the current row from appearing.`,
      authority: `Sync metadata session decisions D15, D19 and D20. The collection reset contract fences notices from before the durable reset epoch.`,
      limits: `An eager Collection with a recording adapter and controlled notices. This property varies the order of one current and one retired notice in the reset term.`,
    },
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    ],
    histories: {
      arbitrary: fc.record({
        order: fc.constantFrom(...sameTermOrders),
        rank: fc.integer({ min: 1, max: 100 }),
      }),
      fixedSeeds: [2_220_052],
      runs: 8,
      states: sameTermOrders,
      constructed: sameTermOrders.map((order) => ({
        name: order,
        enters: [order],
        build: (input) => ({ ...input, order }),
      })),
    },
    model: ({ order, rank }) => {
      const current = [`current-${rank}`]
      return order === `current notice first`
        ? [current, current]
        : [[], current]
    },
    driver: async ({ order, rank }, observe) => {
      const old = { id: `old-${rank}`, title: `before reset` }
      const current = { id: `current-${rank}`, title: `after reset` }
      const retired = { id: `retired-${rank}`, title: `before reset` }
      const adapter = createRecordingAdapter([old])
      const coordinator = createCoordinatorHarness()
      let position = {
        latestTerm: 1,
        latestSeq: 1,
        latestRowVersion: 1,
        resetEpoch: 0,
      }
      const read = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (...args) => ({
        ...(await read(...args)),
        ...position,
      })
      let source!: TodoSyncParams
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id: `same-term-reset-${rank}`,
          getKey: (row) => row.id,
          sync: {
            sync: (controls) => {
              source = controls
              controls.markReady()
            },
          },
          persistence: { adapter, coordinator },
        }),
      )
      const drain = async () => {
        source.begin()
        await whenSyncAccepted(source.commit())
      }
      try {
        await collection.preload()
        if (!collection.has(old.id))
          throw new Error(`the old cache row was not loaded`)
        adapter.rows.clear()
        position = {
          ...position,
          latestSeq: 0,
          latestRowVersion: 0,
          resetEpoch: 1,
        }
        coordinator.emit(
          { type: `collection:reset`, schemaVersion: 2, resetEpoch: 1 },
          undefined,
          collection.id,
        )
        await drain()
        const rows = () => [...collection.keys()].sort()
        const publishes: Array<Array<string>> = []
        const subscription = collection.subscribeChanges(
          () => publishes.push(rows()),
          { includeInitialState: false },
        )
        try {
          const notices =
            order === `current notice first`
              ? [current, retired]
              : [retired, current]
          for (const row of notices) {
            if (row === current) {
              adapter.rows.set(row.id, row)
              position = { ...position, latestSeq: 1, latestRowVersion: 1 }
            }
            coordinator.emit(
              {
                type: `tx:committed`,
                term: 1,
                seq: row === current ? 1 : 2,
                latestRowVersion: row === current ? 1 : 2,
                txId: row.id,
                requiresFullReload: false,
                changedRows: [{ key: row.id, value: row }],
                deletedKeys: [],
              },
              undefined,
              collection.id,
            )
            await drain()
            observe(`same-term notice rows`, rows())
          }
          observe(`publications`, publishes)
          observe(`same-term order`, order)
        } finally {
          subscription.unsubscribe()
        }
      } finally {
        await collection.cleanup()
      }
    },
    check: ({ rank }, trace, expected) => {
      const snapshots = trace
        .filter(({ checkpoint }) => checkpoint === `same-term notice rows`)
        .map(({ value }) => value)
      const publications = trace.find(
        ({ checkpoint }) => checkpoint === `publications`,
      )?.value as Array<Array<string>> | undefined
      return (
        differs(
          `same-term notice rows`,
          sameTermNoticeLaw,
          snapshots,
          expected,
        ) ??
        differs(
          `publications`,
          sameTermNoticeLaw,
          publications?.some((rows) => rows.includes(`retired-${rank}`)),
          false,
        ) ??
        pass
      )
    },
    reached: (_history, trace) =>
      trace.flatMap(({ checkpoint, value }) =>
        checkpoint === `same-term order` ? [String(value)] : [],
      ),
  })

  // Source startup receives the cursor for the epoch it actually enters.
  // An unscheduled provider can return a snapshot taken before a reset
  // after the new epoch has already published its eager baseline.
  const startupResetCuts = [
    `reset while startup reads metadata`,
    `reset after startup`,
  ] as const
  // The reset-race family of persisted-reload-validation-oracle.ts holds a
  // reset's position-only read while a peer may commit, then delivers a
  // later-term notice. Its label selects it; the original cuts ignore its
  // dimensions.
  type StartupResetHistory = {
    cut: (typeof startupResetCuts)[number] | typeof resetRaceFamily.label
    value: number
    race: ResetRace
  }
  const startupResetLaw = `a source cannot start from a retired reset epoch's cursor`

  oracleProperty<StartupResetHistory, unknown>({
    id: `persistence.eager-reset-during-startup-metadata`,
    law: {
      statement: `When a reset publishes while initial metadata is still being read, eager startup uses the new epoch's rows, cursor, and source progress evidence. A reset after source startup also publishes its own rows and cursor. A row a peer commits while that reset's position-only read is held is public once the next notice in a later term settles, together with that notice's own row; before then the reset may publish it or not. Recovery pulls at most once for that notice.`,
      authority: `Sync metadata session decisions D15, D19 and D20. The persisted restore and reset epoch contracts in the project glossary, and the persisted wrapper's gap recovery: a notice that follows unseen commits recovers them. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: storage read counts are an implementation choice that the oracle bounds.`,
      limits: `An eager unscheduled adapter and one Collection reset. The scope overlap occurs before any initial baseline demand. The recorder sees the row after reset rebases its stream and the metadata the source reads when it starts. The reset-race family has one peer commit during the held position read and one later targeted notice.`,
    },
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.loadStartupMetadataInternal`,
      `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
      `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
      `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    ],
    histories: {
      arbitrary: fc.record({
        cut: fc.constantFrom(...startupResetCuts, resetRaceFamily.label),
        value: fc.integer({ min: 1, max: 100 }),
        race: resetRaceFamily.dimensions,
      }),
      fixedSeeds: [2_220_078],
      runs: 8,
      states: [...startupResetCuts, ...resetRaceFamily.states],
      constructed: [
        ...startupResetCuts.map((cut) => ({
          name: cut,
          enters: [cut],
          build: (history: StartupResetHistory) => ({ ...history, cut }),
        })),
        ...resetRaceFamily.states.map((state) => ({
          name: state,
          enters: [state],
          build: (history: StartupResetHistory): StartupResetHistory => ({
            ...history,
            cut: resetRaceFamily.label,
            race: resetRaceFamily.enter(state, history.race),
          }),
        })),
      ],
    },
    model: ({ cut, value, race }) =>
      cut === resetRaceFamily.label
        ? resetRaceFamily.model(race, value)
        : {
            startup: `ready`,
            beforeReset:
              cut === `reset after startup` ? `Before ${value}` : undefined,
            afterReset: `After ${value}`,
            afterStartup: `After ${value}`,
            sourceCursor:
              cut === `reset while startup reads metadata` ? value + 1 : value,
            sourceProgressCompatible:
              cut === `reset while startup reads metadata`,
            liveCursor: value + 1,
          },
    driver: async ({ cut, value, race }, observe) => {
      if (cut === resetRaceFamily.label)
        return resetRaceFamily.driver(race, value, observe)
      const overlaps = cut === `reset while startup reads metadata`
      const id = `eager-startup-reset-${value}`
      const adapter = {
        ...createRecordingAdapter([{ id: `row`, title: `Before ${value}` }]),
        supportsSourceProgress: true,
      }
      adapter.collectionMetadata.set(`cursor`, value)
      const coordinator = createCoordinatorHarness()
      const startupEntered = createEventGate()
      const releaseStartup = createEventGate()
      const resetRebased = createEventGate()
      const repeatedRead = createEventGate()
      const releaseRepeatedRead = createEventGate()
      const read = adapter.loadResumeSnapshot
      let epoch = 0
      let holdStartup = overlaps
      let readCount = 0
      adapter.loadResumeSnapshot = async (target, context) => {
        // The fixture has one reset and no other durable changes. End an
        // idle retry loop at a provider boundary so the oracle can judge it.
        if (++readCount > 8) {
          repeatedRead.resolve()
          await releaseRepeatedRead.promise
        }
        const capturedEpoch = epoch
        const snapshot = await read(target, context)
        if (context?.includeRows === false) {
          if (holdStartup) {
            holdStartup = false
            startupEntered.resolve()
            await releaseStartup.promise
          } else if (capturedEpoch === 1) resetRebased.resolve()
        }
        return {
          ...snapshot,
          resetEpoch: capturedEpoch,
          sourceProgressCompatible: capturedEpoch === 1,
        }
      }
      let source: TodoSyncParams | undefined
      let sourceCursor: unknown
      let sourceProgressCompatible: boolean | undefined
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id,
          getKey: (row) => row.id,
          persistence: { adapter, coordinator },
          sync: {
            sync: (controls) => {
              source = controls
              sourceCursor = controls.metadata?.collection.get(`cursor`)
              sourceProgressCompatible =
                controls.metadata?.persistence?.resumeSnapshot.getSourceProgressCompatible?.()
              controls.markReady()
            },
          },
        }),
      )
      const startup = Promise.race([
        collection.preload().then(
          () => `ready` as const,
          () => `failed` as const,
        ),
        repeatedRead.promise.then(() => `pending` as const),
      ])
      let beforeReset: string | undefined
      const report = (result: Awaited<typeof startup>, afterReset?: string) =>
        observe(`source after reset startup`, {
          startup: result,
          beforeReset,
          afterReset,
          afterStartup: collection.base.get(`row`)?.title,
          sourceCursor,
          sourceProgressCompatible,
          liveCursor: source?.metadata?.collection.get(`cursor`),
        })
      try {
        if (overlaps) {
          const entered = await atPersistedOracleCheckpoint(
            Promise.race([
              startupEntered.promise.then(() => true),
              startup.then(() => false),
            ]),
            `startup captured metadata or settled`,
          )
          if (!entered) return report(await startup)
        } else {
          const result = await startup
          if (result !== `ready`) return report(result)
          beforeReset = collection.base.get(`row`)?.title
        }
        adapter.rows.set(`row`, { id: `row`, title: `After ${value}` })
        adapter.collectionMetadata.set(`cursor`, value + 1)
        epoch = 1
        coordinator.emit(
          { type: `collection:reset`, schemaVersion: 2, resetEpoch: 1 },
          undefined,
          id,
        )
        await atPersistedOracleCheckpoint(
          resetRebased.promise,
          `reset rebased its stream`,
        )
        await flushAsyncWork()
        const afterReset = collection.base.get(`row`)?.title
        releaseStartup.resolve()
        const result = await startup
        observe(`reset startup reached`, cut)
        report(result, afterReset)
      } finally {
        releaseStartup.resolve()
        const cleanup = collection.cleanup()
        releaseRepeatedRead.resolve()
        await cleanup
      }
    },
    reached: ({ cut, race }, trace) =>
      cut === resetRaceFamily.label
        ? resetRaceFamily.reached(race, trace)
        : trace.flatMap(({ checkpoint, value }) =>
            checkpoint === `reset startup reached`
              ? [value as StartupResetHistory[`cut`]]
              : [],
          ),
    check: ({ cut, race }, trace, expected) =>
      cut === resetRaceFamily.label
        ? resetRaceFamily.check(
            race,
            trace,
            expected as ReturnType<typeof resetRaceFamily.model>,
          )
        : (differs(
            `source after reset startup`,
            startupResetLaw,
            trace.find(
              ({ checkpoint }) => checkpoint === `source after reset startup`,
            )?.value,
            expected,
          ) ?? pass),
    calibrations: resetRaceFamily.calibrations.map(
      ({ state, ...calibration }) => ({
        ...calibration,
        history: { constructed: state },
      }),
    ),
  })

  // An on-demand source can start with metadata evidence and no loaded row.
  // Decision 23: row metadata exists only with its row, so a peer's rowless
  // set writes nothing, whether the notice is delayed or current. The
  // delayed and current cuts both keep that absence.
  const startupPositionCuts = [
    `earlier term notice`,
    `next term notice`,
  ] as const
  const startupPositionLaw = `a rowless peer set writes no metadata without its row (decision 23)`
  type StartupPositionHistory = {
    cut: (typeof startupPositionCuts)[number]
    rank: number
  }
  oracleProperty<StartupPositionHistory, undefined>({
    id: `persistence.startup-stream-fences-peer-metadata`,
    law: {
      statement: `A source that has read only its startup metadata writes no metadata for a rowless peer set, whether the notice is delayed behind the startup evidence or arrives at the next stream position. Row metadata exists only with its row.`,
      authority: `Sync metadata session decision 23 (row metadata exists only with its row), decisions D11 and D15, and the glossary on the publicly applied row version.`,
      limits: `An unmanaged on-demand Collection, no row demand, and one delayed or current notice. The older notice has no replay capability.`,
    },
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.loadStartupMetadataInternal`,
    ],
    histories: {
      arbitrary: fc.record({
        cut: fc.constantFrom(...startupPositionCuts),
        rank: fc.integer({ min: 1, max: 100 }),
      }),
      fixedSeeds: [2_220_079],
      runs: 8,
      states: startupPositionCuts,
      constructed: startupPositionCuts.map((cut) => ({
        name: cut,
        enters: [cut],
        build: (history) => ({ ...history, cut }),
      })),
    },
    model: () => undefined,
    driver: async ({ cut, rank }, observe) => {
      const delayed = cut === `earlier term notice`
      const id = `startup-notice-${rank}`
      const adapter = createRecordingAdapter()
      const coordinator = createCoordinatorHarness()
      delete coordinator.pullSince
      const read = adapter.loadResumeSnapshot
      adapter.loadResumeSnapshot = async (target, options) => ({
        ...(await read(target, options)),
        latestTerm: 2,
        latestSeq: 0,
        latestRowVersion: delayed ? 2 : 0,
      })
      let source!: TodoSyncParams
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          persistence: { adapter, coordinator },
          sync: {
            sync: (controls) => {
              source = controls
              source.markReady()
            },
          },
        }),
      )
      try {
        collection.startSyncImmediate()
        await collection.stateWhenReady()
        coordinator.emit(
          {
            type: `tx:committed`,
            txId: `rowless-set-${rank}`,
            term: delayed ? 1 : 3,
            seq: 1,
            latestRowVersion: 1,
            requiresFullReload: false,
            changedRows: [],
            deletedKeys: [],
            rowMetadataMutations: [
              { type: `set`, key: `rowless`, value: { rank } },
            ],
          },
          undefined,
          id,
        )
        await flushAsyncWork()
        observe(`startup notice reached`, cut)
        observe(
          `rowless metadata after startup notice`,
          source.metadata?.row.get(`rowless`),
        )
      } finally {
        await collection.cleanup()
      }
    },
    reached: (_, trace) =>
      trace.flatMap(({ checkpoint, value }) =>
        checkpoint === `startup notice reached`
          ? [value as (typeof startupPositionCuts)[number]]
          : [],
      ),
    calibrations: [
      {
        name: `rejects a rowless set that writes metadata`,
        law: startupPositionLaw,
        history: { constructed: `next term notice` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `rowless metadata after startup notice`
              ? { ...entry, value: { rank: 1 } }
              : entry,
          ),
      },
    ],
    check: (_, trace, expected) =>
      differs(
        `rowless metadata after startup notice`,
        startupPositionLaw,
        trace.find(
          ({ checkpoint }) =>
            checkpoint === `rowless metadata after startup notice`,
        )?.value,
        expected,
      ) ?? pass,
  })

  // The provider authorizes the startup snapshot and index requests for one
  // claim. If that claim expires during the read, startup needs a new claim
  // before it may use the snapshot or bootstrap indexes.
  const startupClaimCuts = [
    `claim stays live`,
    `claim expires during the read`,
  ] as const
  type StartupClaim = { cut: (typeof startupClaimCuts)[number]; rank: number }
  const startupClaimLaw = `startup only uses a live provider claim`

  oracleProperty<StartupClaim, unknown>({
    id: `persistence.startup-metadata-claim-admission`,
    law: {
      statement: `A managed startup uses the cursor from a live cache claim and performs its index work under that claim. If the read outlives its claim, startup uses the replacement cache before it enters the source.`,
      authority: `The SQLite cache claim lifetime contract and the persisted resume snapshot contract.`,
      limits: `One on-demand Collection, controlled clock, one held startup snapshot, and one named index.`,
    },
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.loadStartupMetadataInternal`,
    ],
    histories: {
      arbitrary: fc.record({
        cut: fc.constantFrom(...startupClaimCuts),
        rank: fc.integer({ min: 1, max: 100 }),
      }),
      fixedSeeds: [2_220_082],
      runs: 8,
      states: startupClaimCuts,
      constructed: startupClaimCuts.map((cut) => ({
        name: cut,
        enters: [cut],
        build: (history) => ({ ...history, cut }),
      })),
    },
    model: ({ cut, rank }) => ({
      result: `ready`,
      cursor:
        cut === `claim stays live` ? `original ${rank}` : `rotated ${rank}`,
      expiredIndexRequest: false,
    }),
    driver: async ({ cut, rank }, observe) => {
      let now = Date.now()
      const original = {
        storageCollectionId: `first-${rank}`,
        claimId: `first-claim-${rank}`,
        expiresAtMs: now + 90_000,
      }
      let claim = original
      const adapter = createRecordingAdapter()
      const readEntered = createEventGate()
      const releaseRead = createEventGate()
      const repeatedRead = createEventGate()
      const releaseRepeatedRead = createEventGate()
      let reads = 0
      adapter.getCacheGenerationNow = () => now
      adapter.claimCacheGeneration = () => Promise.resolve(claim)
      adapter.releaseCacheGenerationClaim = () => Promise.resolve()
      adapter.renewCacheGenerationClaim = () =>
        Promise.resolve(now < claim.expiresAtMs ? claim.expiresAtMs : undefined)
      adapter.rotateCacheGeneration = () => {
        claim = {
          storageCollectionId: `rotated-${rank}`,
          claimId: `rotated-claim-${rank}`,
          expiresAtMs: now + 90_000,
        }
        return Promise.resolve(claim)
      }
      const read = adapter.loadResumeSnapshot
      adapter.loadResumeSnapshot = async (target, options) => {
        if (++reads > 8) {
          repeatedRead.resolve()
          await releaseRepeatedRead.promise
        }
        const saved = await read(target, options)
        const authority = resolvePersistedStorageTarget(
          target,
          options?.cacheGenerationClaimId,
        )
        if (reads === 1) {
          readEntered.resolve()
          await releaseRead.promise
        }
        return {
          ...saved,
          collectionMetadata: [
            {
              key: `cursor`,
              value:
                authority.claimId === original.claimId
                  ? `original ${rank}`
                  : `rotated ${rank}`,
            },
          ],
        }
      }
      let expiredIndexRequest = false
      const ensureIndex = adapter.ensureIndex
      adapter.ensureIndex = (target, signature, spec, options) => {
        const authority = resolvePersistedStorageTarget(
          target,
          options?.cacheGenerationClaimId,
        )
        if (
          authority.claimId === original.claimId &&
          now >= original.expiresAtMs
        ) {
          expiredIndexRequest = true
          return Promise.reject(new Error(`Provider claim expired`))
        }
        return ensureIndex(target, signature, spec, options)
      }
      let cursor: unknown
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id: `startup-admission-${rank}`,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          defaultIndexType: BasicIndex,
          persistence: { adapter },
          sync: {
            sync: (source) => {
              cursor = source.metadata?.collection.get(`cursor`)
              source.markReady()
            },
          },
        }),
      )
      collection.createIndex((row) => row.title, { name: `title` })
      collection.startSyncImmediate()
      const settled = Promise.race([
        collection.stateWhenReady().then(
          () => `ready` as const,
          () => `failed` as const,
        ),
        repeatedRead.promise.then(() => `pending` as const),
      ])
      try {
        const entered = await atPersistedOracleCheckpoint(
          Promise.race([
            readEntered.promise.then(() => true),
            settled.then(() => false),
          ]),
          `managed startup read or settlement`,
        )
        if (entered) {
          if (cut === `claim expires during the read`)
            now = original.expiresAtMs + 1
          releaseRead.resolve()
          observe(`startup claim reached`, cut)
        }
        observe(`managed startup`, {
          result: await settled,
          cursor,
          expiredIndexRequest,
        })
      } finally {
        releaseRead.resolve()
        const cleanup = collection.cleanup()
        releaseRepeatedRead.resolve()
        await cleanup
      }
    },
    reached: (_, trace) =>
      trace.flatMap(({ checkpoint, value }) =>
        checkpoint === `startup claim reached` ? [value as string] : [],
      ),
    check: (_, trace, expected) =>
      differs(
        `managed startup`,
        startupClaimLaw,
        trace.find(({ checkpoint }) => checkpoint === `managed startup`)?.value,
        expected,
      ) ?? pass,
  })

  // A replacement run can start before an unscheduled metadata read finishes.
  // The old cursor belongs to its retired run even after that read returns.
  const startupLifetimeCuts = [
    `current startup read`,
    `retired startup read`,
  ] as const
  // The staged-startup family of persisted-reload-validation-oracle.ts
  // holds a current eager startup's row read while its source stages row and
  // collection metadata and may truncate. Its label selects it; the original
  // cuts ignore its dimensions.
  type StartupLifetime = {
    cut: (typeof startupLifetimeCuts)[number] | typeof startupStagedFamily.label
    rank: number
    staged: StartupStaged
  }
  const startupLifetimeLaw = `startup metadata belongs to the reading sync run`

  oracleProperty<StartupLifetime, unknown>({
    id: `persistence.retired-startup-metadata-keeps-live-cursor`,
    law: {
      statement: `An unscheduled read from a retired startup cannot change the live source's metadata after the replacement run reaches readiness. A current startup receives its own snapshot. While a current eager startup's row read is held, the source's open transaction reads its own staged row metadata, collection metadata and collection metadata list together with the startup collection metadata; a truncate in that transaction clears the row metadata and keeps every collection metadata value, and startup then reaches readiness.`,
      authority: `Project glossary on the sync run and cleanup, and sync metadata decision D20. Sync metadata session decisions D3 (read your writes) and D12 (a transaction stays open across a storage read and follows the same metadata rules), the session model's truncate rule, which discards a transaction's earlier row data and row metadata only, and the recorded rule that core truncate keeps collection metadata (docs/contributing/oracle-reviews/2026-12-07-metadata-claim-lineage.md).`,
      limits: `One unmanaged on-demand Collection, one metadata-only read held across cleanup and restart, and a current-run control. The staged-startup family holds one eager startup row read with one source transaction; it does not judge list order.`,
    },
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.loadStartupMetadataInternal`,
      `src/persisted.ts#snapshotIsCurrent`,
      `src/persisted.ts#createWrappedSyncConfig`,
    ],
    histories: {
      arbitrary: fc.record({
        cut: fc.constantFrom(...startupLifetimeCuts, startupStagedFamily.label),
        rank: fc.integer({ min: 1, max: 100 }),
        staged: startupStagedFamily.dimensions,
      }),
      fixedSeeds: [2_220_083],
      runs: 8,
      states: [...startupLifetimeCuts, ...startupStagedFamily.states],
      constructed: [
        ...startupLifetimeCuts.map((cut) => ({
          name: cut,
          enters: [cut],
          build: (history: StartupLifetime) => ({ ...history, cut }),
        })),
        ...startupStagedFamily.states.map((state) => ({
          name: state,
          enters: [state],
          build: (history: StartupLifetime): StartupLifetime => ({
            ...history,
            cut: startupStagedFamily.label,
            staged: startupStagedFamily.enter(state, history.staged),
          }),
        })),
      ],
    },
    model: ({ cut, rank, staged }) => {
      if (cut === startupStagedFamily.label)
        return startupStagedFamily.model(staged, rank)
      const cursor =
        cut === `retired startup read` ? `Fresh ${rank}` : `First ${rank}`
      return { atStart: [cursor], liveCursor: cursor }
    },
    driver: async ({ cut, rank, staged }, observe) => {
      if (cut === startupStagedFamily.label)
        return startupStagedFamily.driver(staged, rank, observe)
      const adapter = createRecordingAdapter()
      const capturedRead = createEventGate()
      const releaseRead = createEventGate()
      const read = adapter.loadResumeSnapshot
      let hold = true
      adapter.collectionMetadata.set(`cursor`, `First ${rank}`)
      adapter.loadResumeSnapshot = async (...args) => {
        const snapshot = await read(...args)
        if (hold) {
          hold = false
          capturedRead.resolve()
          await releaseRead.promise
        }
        return snapshot
      }
      let source!: TodoSyncParams
      const cursors: Array<unknown> = []
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id: `retired-startup-read-${rank}`,
          syncMode: `on-demand`,
          getKey: ({ id }) => id,
          persistence: { adapter },
          sync: {
            sync: (controls) => {
              source = controls
              cursors.push(source.metadata?.collection.get(`cursor`))
              source.markReady()
            },
          },
        }),
      )
      try {
        collection.startSyncImmediate()
        const ready = collection.stateWhenReady()
        void ready.catch(() => {})
        await atPersistedOracleCheckpoint(
          capturedRead.promise,
          `startup captured cursor`,
        )
        if (cut === `retired startup read`) {
          await collection.cleanup()
          adapter.collectionMetadata.set(`cursor`, `Fresh ${rank}`)
          collection.startSyncImmediate()
          await atPersistedOracleCheckpoint(
            collection.stateWhenReady(),
            `replacement startup ready`,
          )
        }
        releaseRead.resolve()
        if (cut === `current startup read`)
          await atPersistedOracleCheckpoint(ready, `startup ready`)
        await flushAsyncWork()
        observe(`startup lifetime reached`, cut)
        observe(`live startup metadata`, {
          atStart: cursors,
          liveCursor: source.metadata?.collection.get(`cursor`),
        })
      } finally {
        releaseRead.resolve()
        await collection.cleanup()
      }
    },
    reached: ({ cut, staged }, trace) =>
      cut === startupStagedFamily.label
        ? startupStagedFamily.reached(staged, trace)
        : trace.flatMap(({ checkpoint, value }) =>
            checkpoint === `startup lifetime reached` ? [value as string] : [],
          ),
    check: ({ cut, staged }, trace, expected) =>
      cut === startupStagedFamily.label
        ? startupStagedFamily.check(
            staged,
            trace,
            expected as ReturnType<typeof startupStagedFamily.model>,
          )
        : (differs(
            `live startup metadata`,
            startupLifetimeLaw,
            trace.find(
              ({ checkpoint }) => checkpoint === `live startup metadata`,
            )?.value,
            expected,
          ) ?? pass),
    calibrations: startupStagedFamily.calibrations.map(
      ({ state, ...calibration }) => ({
        ...calibration,
        history: { constructed: state },
      }),
    ),
  })

  // Law: a small peer delta must lead to the same demand-scoped public rows as
  // the committed durable relation. The wire value is a partial source patch,
  // so its omitted predicate and payload fields are not evidence of absence.
  // A retired demand validates previously public keys but admits no new key.
  // The model above chooses from authored full durable rows; the recording
  // adapter applies the patch before the notice and is checked against that
  // authored state. The driver then delivers the real targeted-notice entry
  // point. A change callback establishes the publication checkpoint, and the
  // comparison checks exact public keys and row fields. `stay` omits the
  // predicate field, `enter` omits an existing payload field, and `leave`
  // changes the predicate; each has a neighboring route with no active demand.
  // These controlled notices do not prove native SQLite sender or host delivery.
  const targetedPartialTransitions = (
    [`active filter`, `retired demand`] as const
  ).flatMap((route) =>
    ([`stay`, `enter`, `leave`] as const).map((transition) => ({
      route,
      transition,
    })),
  )

  async function runTargetedPartialTransition({
    route,
    transition,
  }: (typeof targetedPartialTransitions)[number]): Promise<void> {
    const old: Todo = {
      id: `ordinary`,
      title: transition === `enter` ? `Other` : `Keep`,
      detail: `retained field`,
    }
    const patch: Partial<Todo> & Pick<Todo, `id`> =
      transition === `stay`
        ? { id: old.id, detail: `new detail` }
        : { id: old.id, title: transition === `enter` ? `Keep` : `Other` }
    const durable: Todo = {
      ...old,
      ...patch,
    }
    const unseen: Todo = { id: `unseen`, title: `Keep` }
    const adapter = createRecordingAdapter([old])
    const priorMetadata = { owner: `cached row` }
    adapter.rowMetadata.set(old.id, priorMetadata)
    const originalLoad = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (id, options, context) =>
      (await originalLoad(id, options, context)).filter(
        (row) => !options.where || row.value.title === `Keep`,
      )
    const coordinator = createCoordinatorHarness()
    const collectionId = `targeted-partial-${route}-${transition}`
    let metadata: TodoSyncParams[`metadata`]
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            metadata = controls.metadata
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const demand =
      route === `active filter`
        ? {
            where: new IR.Func(`eq`, [
              new IR.PropRef([`title`]),
              new IR.Value(`Keep`),
            ]),
          }
        : {}
    const published = createEventGate()
    const publishedSnapshots: Array<Map<string, Todo>> = []
    const publishedOrdinaryValues: Array<Todo> = []
    const publishedChanges: Array<string> = []
    const publicRows = () =>
      new Map(
        Array.from(collection.values(), (row) => [
          row.id,
          stripVirtualProps(row),
        ]),
      )
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    let hasPrimaryFailure = false
    try {
      await collection.stateWhenReady()
      await collection._sync.loadSubset(demand)
      const before = new Map(
        Array.from(publicRows(), ([key, row]) => [key, structuredClone(row)]),
      )
      expectExactSnapshot(
        before,
        new Map(
          route === `active filter` && transition === `enter`
            ? []
            : [[old.id, old]],
        ),
      )
      if (route === `retired demand`) collection._sync.unloadSubset(demand)
      subscription = collection.subscribeChanges(
        (batch) => {
          publishedSnapshots.push(
            new Map(
              Array.from(publicRows(), ([key, row]) => [
                key,
                structuredClone(row),
              ]),
            ),
          )
          publishedChanges.push(
            ...batch.map((change) => `${change.type}:${change.key}`),
          )
          for (const change of batch) {
            if (change.key === old.id && change.type !== `delete`)
              publishedOrdinaryValues.push(
                structuredClone(stripVirtualProps(change.value)),
              )
          }
          published.resolve()
        },
        { includeInitialState: false },
      )
      const mutations: PersistedTx[`mutations`] = [
        { type: `update`, key: old.id, value: patch },
        ...(route === `retired demand`
          ? [{ type: `insert` as const, key: unseen.id, value: unseen }]
          : []),
      ]
      await adapter.applyCommittedTx(
        { kind: `eager`, collectionId },
        {
          txId: `targeted-partial`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          mutations,
        },
      )
      const authoredDurable = new Map<string, Todo>([
        [old.id, durable],
        ...(route === `retired demand`
          ? ([[unseen.id, unseen]] as Array<[string, Todo]>)
          : []),
      ])
      expectExactSnapshot(adapter.rows, authoredDurable)
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          txId: `targeted-partial`,
          latestRowVersion: 1,
          requiresFullReload: false,
          changedRows: [
            { key: old.id, value: patch },
            ...(route === `retired demand`
              ? [{ key: unseen.id, value: unseen }]
              : []),
          ],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        collectionId,
      )
      await atPersistedOracleCheckpoint(
        published.promise,
        `targeted partial notice published`,
      )
      await flushAsyncWork()
      const expected = expectedTargetedSnapshot(
        before,
        authoredDurable,
        route === `active filter` ? `Keep` : undefined,
      )
      expectExactSnapshot(publicRows(), expected)
      if (route === `active filter` && transition === `enter`)
        oracleAssertion(
          `a row entering demand retains its durable metadata`,
          () => expect(metadata?.row.get(old.id)).toEqual(priorMetadata),
        )
      oracleAssertion('existing comparison at 2863', () =>
        expect(publishedSnapshots).toHaveLength(1),
      )
      for (const snapshot of publishedSnapshots)
        expectExactSnapshot(snapshot, expected)
      if (expected.has(old.id)) {
        oracleAssertion('existing comparison at 2867', () =>
          expect(publishedOrdinaryValues).toHaveLength(1),
        )
        oracleAssertion('existing comparison at 2868', () =>
          expect(publishedOrdinaryValues[0]).toStrictEqual(durable),
        )
      } else {
        oracleAssertion('existing comparison at 2870', () =>
          expect(publishedChanges).toContain(`delete:${old.id}`),
        )
      }
      if (route === `retired demand`)
        oracleAssertion('existing comparison at 2873', () =>
          expect(
            publishedChanges.some((change) => change.endsWith(`:unseen`)),
          ).toBe(false),
        )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      subscription?.unsubscribe()
      if (route === `active filter`) collection._sync.unloadSubset(demand)
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.targeted-partial-transition`,
    law: {
      statement: `A targeted partial update that stays in, enters, or leaves an active filter or retired demand publishes its durable result, as the scoped snapshot model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The enumerated route and transition cells over the recording adapter.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: targetedPartialTransitions,
    label: (history) =>
      `publishes the durable result of a targeted partial ${history.transition} with ${history.route}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runTargetedPartialTransition(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // A peer's notice reports a source write in this run, and the last write
  // wins: it replaces a DbClient seed this tab holds, row and metadata
  // (decision 11 in docs/contributing/oracle-reviews/
  // 2026-10-22-sync-metadata-session.md). Before that decision this test held
  // the seed against the peer. Active complete and filtered demand, and
  // retired demand, each publish the peer's durable result for the seed key
  // as for any public row. The filtered case makes the durable row leave the
  // predicate. The ordinary row beside it proves the notice was processed.
  // The authored durable snapshot supplies the expected public rows. The
  // peer's explicit metadata edit follows its row writes. A set after a
  // delete supplies run-only metadata for that missing key (decision 16).
  // Exiting a filter changes row visibility. The named metadata still
  // reaches the sync source. A plain row deletion clears earlier metadata.
  // Check the source getter at publication and after the notice settles.
  const targetedSeedReplacements = (
    [`active demand`, `active filter`, `retired demand`] as const
  ).flatMap((route) =>
    ([`replacement`, `partial update`, `deletion`] as const).flatMap(
      (mutation) => {
        const actions = [`set`, `delete`] as Array<`set` | `delete` | `omit`>
        if (mutation === `deletion`) actions.push(`omit`)
        return actions.map((metadataAction) => ({
          route,
          mutation,
          metadataAction,
        }))
      },
    ),
  )

  async function runTargetedSeedReplacement({
    route,
    mutation,
    metadataAction,
  }: (typeof targetedSeedReplacements)[number]): Promise<void> {
    const ordinary =
      route === `active filter`
        ? { id: `ordinary`, title: `Keep`, detail: `old` }
        : { id: `ordinary`, title: `Old durable` }
    const ordinaryPatch =
      route === `active filter`
        ? { id: ordinary.id, detail: `fresh` }
        : { id: ordinary.id, title: `Fresh durable` }
    const durableOrdinary = { ...ordinary, ...ordinaryPatch }
    const seed = {
      id: `seed`,
      title: route === `active filter` ? `Keep` : `Hydrated seed`,
      detail: `source-owned`,
    }
    const storedSeed = {
      id: `seed`,
      title: route === `active filter` ? `Keep` : `Older durable seed`,
      detail: `older`,
    }
    const seedMutation: PersistedTx[`mutations`][number] =
      mutation === `deletion`
        ? { type: `delete`, key: seed.id, value: storedSeed }
        : mutation === `partial update`
          ? {
              type: `update`,
              key: seed.id,
              value:
                route === `active filter`
                  ? { id: seed.id, title: `Other` }
                  : { id: seed.id, detail: `still older` },
            }
          : {
              type: `update`,
              key: seed.id,
              value: {
                id: seed.id,
                title:
                  route === `active filter` ? `Other` : `Still older durable`,
                detail: `older`,
              },
            }
    const durableSeed: Todo | undefined =
      mutation === `deletion`
        ? undefined
        : mutation === `partial update`
          ? route === `active filter`
            ? { ...storedSeed, title: `Other` }
            : { ...storedSeed, detail: `still older` }
          : {
              ...storedSeed,
              title:
                route === `active filter` ? `Other` : `Still older durable`,
            }
    const peerMetadata = { owner: `peer` }
    // Row metadata exists only with its row (decision 23), and a reader keeps
    // metadata only for a row in this tab's view (2026-12-10 scope). A set
    // after the peer deletes the row lands nowhere. A replacement or partial
    // update that moves the row out of the active filter leaves the view.
    const setLands =
      metadataAction === `set` &&
      mutation !== `deletion` &&
      route !== `active filter`
    const expectedMetadata = setLands ? peerMetadata : undefined
    const rowMetadataMutations: PersistedTx[`rowMetadataMutations`] =
      metadataAction === `set`
        ? [{ type: `set`, key: seed.id, value: peerMetadata }]
        : metadataAction === `delete`
          ? [{ type: `delete`, key: seed.id }]
          : []

    const adapter = createRecordingAdapter([ordinary, storedSeed])
    adapter.rowMetadata.set(seed.id, { owner: `older durable` })
    if (route === `active filter`) {
      const originalLoad = adapter.loadSubset.bind(adapter)
      adapter.loadSubset = async (id, options, context) =>
        (await originalLoad(id, options, context)).filter(
          (row) => !options.where || row.value.title === `Keep`,
        )
    }
    const coordinator = createCoordinatorHarness()
    const collectionId = `targeted-seed-${route}`
    let sourceParams!: TodoSyncParams
    const descriptor = collectionOptions(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            sourceParams = params
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const client = new DbClient()
    const seedMetadata = { owner: `hydrated source` }
    client.hydrate({
      collections: [
        {
          collectionId,
          rows: [{ key: seed.id, value: seed, metadata: seedMetadata }],
        },
      ],
    })
    const collection = client.collection(descriptor)
    const demand =
      route === `active filter`
        ? {
            where: new IR.Func(`eq`, [
              new IR.PropRef([`title`]),
              new IR.Value(`Keep`),
            ]),
          }
        : {}
    const published = createEventGate()
    const publishedKeys: Array<string> = []
    const publishedOrdinaryValues: Array<Todo> = []
    const publishedSnapshots: Array<Map<string, Todo>> = []
    const publishedMetadata: Array<unknown> = []
    const publicRows = () =>
      new Map(
        Array.from(collection.values(), (row) => [
          row.id,
          stripVirtualProps(row),
        ]),
      )
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    let hasPrimaryFailure = false
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      await collection._sync.loadSubset(demand)
      const before = new Map<string, Todo>([
        [ordinary.id, ordinary],
        [seed.id, seed],
      ])
      expectExactSnapshot(publicRows(), before)
      oracleAssertion('existing comparison at 3040', () =>
        expect(sourceParams.metadata?.row.get(seed.id)).toEqual(seedMetadata),
      )
      if (route === `retired demand`) collection._sync.unloadSubset(demand)
      subscription = collection.subscribeChanges(
        (batch) => {
          publishedSnapshots.push(
            new Map(
              Array.from(publicRows(), ([key, row]) => [
                key,
                structuredClone(row),
              ]),
            ),
          )
          publishedMetadata.push(
            structuredClone(sourceParams.metadata?.row.get(seed.id)),
          )
          publishedKeys.push(...batch.map((change) => String(change.key)))
          for (const change of batch) {
            if (change.key === ordinary.id && change.type !== `delete`)
              publishedOrdinaryValues.push(
                structuredClone(stripVirtualProps(change.value)),
              )
          }
          published.resolve()
        },
        { includeInitialState: false },
      )
      await adapter.applyCommittedTx(
        { kind: `eager`, collectionId },
        {
          txId: `targeted-seed`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          mutations: [
            {
              type: `update`,
              key: ordinary.id,
              value: ordinaryPatch,
            },
            seedMutation,
          ],
          rowMetadataMutations,
        },
      )
      const authoredDurable = new Map<string, Todo>([
        [ordinary.id, durableOrdinary],
        ...(durableSeed
          ? ([[seed.id, durableSeed]] as Array<[string, Todo]>)
          : []),
      ])
      expectExactSnapshot(adapter.rows, authoredDurable)
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          txId: `targeted-seed`,
          latestRowVersion: 1,
          requiresFullReload: false,
          changedRows: [
            { key: ordinary.id, value: ordinaryPatch },
            ...(seedMutation.type === `delete`
              ? []
              : [{ key: seed.id, value: seedMutation.value }]),
          ],
          deletedKeys: seedMutation.type === `delete` ? [seed.id] : [],
          rowMetadataMutations,
        },
        undefined,
        collectionId,
      )
      await atPersistedOracleCheckpoint(
        published.promise,
        `targeted seed notice published`,
      )
      await flushAsyncWork()
      const expected =
        route === `active filter`
          ? expectedTargetedSnapshot(before, authoredDurable, `Keep`)
          : expectedScopedSnapshot(
              before,
              authoredDurable,
              new Map(),
              route === `active demand`,
            )
      expectExactSnapshot(publicRows(), expected)
      oracleAssertion('metadata after targeted notice settles', () =>
        expect(sourceParams.metadata?.row.get(seed.id)).toEqual(
          expectedMetadata,
        ),
      )
      oracleAssertion('metadata at targeted notice publication', () =>
        expect(publishedMetadata).toEqual([expectedMetadata]),
      )
      oracleAssertion('existing comparison at 3146', () =>
        expect(publishedSnapshots).toHaveLength(1),
      )
      for (const snapshot of publishedSnapshots)
        expectExactSnapshot(snapshot, expected)
      oracleAssertion('existing comparison at 3149', () =>
        expect(publishedOrdinaryValues).toEqual([durableOrdinary]),
      )
      oracleAssertion('existing comparison at 3150', () =>
        expect(publishedKeys).toContain(ordinary.id),
      )
      oracleAssertion('existing comparison at 3151', () =>
        expect(publishedKeys).toContain(seed.id),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      subscription?.unsubscribe()
      if (route !== `retired demand`) collection._sync.unloadSubset(demand)
      await cleanupPersistedOracle([() => client.cleanup()], hasPrimaryFailure)
    }
  }

  oracleProperty({
    id: `persistence.targeted-seed-replacement`,
    law: {
      statement: `A targeted peer write replaces a hydrated seed within active or retired demand. An explicit metadata edit reaches the receiving source in the same publication while its row is in this tab's view. A set after the peer deletes its row writes nothing, and a set on a row that leaves the active filter reaches no source. A plain row deletion clears earlier metadata.`,
      authority: `Sync metadata session decisions D11 (named writes), decision 23 (row metadata exists only with its row), the 2026-12-10 read scope (its row means the row in this tab's view), and the Collection subscription contract.`,
      limits: `The enumerated route, mutation, and metadata-action cells over the recording adapter.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: targetedSeedReplacements,
    label: (history) =>
      `replaces a hydrated seed and metadata with a peer's targeted ${history.mutation} with ${history.route} (${history.metadataAction})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runTargetedSeedReplacement(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // A source transaction can write the same key more than once. The durable
  // store folds operations in order, but the targeted notice separates all
  // changed rows from deleted keys. Delete -> update and update -> delete have
  // identical wire arrays and opposite durable outcomes, so a receiver cannot
  // reconstruct either result from that envelope alone. The independent case
  // table authors the final durable relation; the recording adapter checks
  // that each operation sequence reaches it before the notice is delivered.
  // A same-key insert also shares the targeted changedRows shape with an
  // update, yet replaces rather than merges the durable row. Both active
  // complete and retired demand compare the public row at each callback and
  // after the next task turn. Two updates are a neighboring control that
  // retains the old field omitted by each patch.
  const targetedSameKeySequences = (
    [`active demand`, `retired demand`] as const
  ).flatMap((route) =>
    (
      [
        `delete then update`,
        `update then delete`,
        `two updates`,
        `insert replacement`,
      ] as const
    ).map((sequence) => ({ route, sequence })),
  )

  async function runTargetedSameKeyOrder({
    route,
    sequence,
  }: (typeof targetedSameKeySequences)[number]): Promise<void> {
    const old = { id: `row`, title: `Old`, detail: `old detail` }
    const fresh = { id: old.id, title: `Fresh` }
    const detailPatch = { id: old.id, detail: `new detail` }
    const titlePatch = { id: old.id, title: `Fresh` }
    const mutations: PersistedTx[`mutations`] =
      sequence === `delete then update`
        ? [
            { type: `delete`, key: old.id, value: old },
            { type: `update`, key: old.id, value: fresh },
          ]
        : sequence === `update then delete`
          ? [
              { type: `update`, key: old.id, value: fresh },
              { type: `delete`, key: old.id, value: old },
            ]
          : sequence === `insert replacement`
            ? [{ type: `insert`, key: old.id, value: fresh }]
            : [
                { type: `update`, key: old.id, value: detailPatch },
                { type: `update`, key: old.id, value: titlePatch },
              ]
    const authoredDurable = new Map<string, Todo>(
      sequence === `update then delete`
        ? []
        : sequence === `delete then update` || sequence === `insert replacement`
          ? [[old.id, fresh]]
          : [[old.id, { ...old, ...detailPatch, ...titlePatch }]],
    )
    const adapter = createRecordingAdapter([old])
    const coordinator = createCoordinatorHarness()
    const collectionId = `targeted-order-${route}-${sequence}`
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: ({ markReady }) => {
            markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const demand = {}
    const published = createEventGate()
    const publishedSnapshots: Array<Map<string, Todo>> = []
    const publicRows = () =>
      new Map(
        Array.from(collection.values(), (row) => [
          row.id,
          stripVirtualProps(row),
        ]),
      )
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    let hasPrimaryFailure = false
    try {
      await collection.stateWhenReady()
      await collection._sync.loadSubset(demand)
      expectExactSnapshot(publicRows(), new Map([[old.id, old]]))
      if (route === `retired demand`) collection._sync.unloadSubset(demand)
      subscription = collection.subscribeChanges(
        () => {
          publishedSnapshots.push(
            new Map(
              Array.from(publicRows(), ([key, row]) => [
                key,
                structuredClone(row),
              ]),
            ),
          )
          published.resolve()
        },
        { includeInitialState: false },
      )
      await adapter.applyCommittedTx(
        { kind: `eager`, collectionId },
        {
          txId: `targeted-order`,
          term: 1,
          seq: 1,
          rowVersion: 1,
          mutations,
        },
      )
      expectExactSnapshot(adapter.rows, authoredDurable)
      const changedRows =
        sequence === `two updates`
          ? [
              { key: old.id, value: detailPatch },
              { key: old.id, value: titlePatch },
            ]
          : [{ key: old.id, value: fresh }]
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          txId: `targeted-order`,
          latestRowVersion: 1,
          requiresFullReload: false,
          changedRows,
          deletedKeys:
            sequence === `two updates` || sequence === `insert replacement`
              ? []
              : [old.id],
        },
        undefined,
        collectionId,
      )
      await atPersistedOracleCheckpoint(
        published.promise,
        `targeted same-key notice published`,
      )
      await flushAsyncWork()
      const expected = expectedScopedSnapshot(
        new Map([[old.id, old]]),
        authoredDurable,
        new Map(),
        route === `active demand`,
      )
      expectExactSnapshot(publicRows(), expected)
      oracleAssertion('existing comparison at 3318', () =>
        expect(publishedSnapshots).toHaveLength(1),
      )
      for (const snapshot of publishedSnapshots)
        expectExactSnapshot(snapshot, expected)
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      subscription?.unsubscribe()
      if (route === `active demand`) collection._sync.unloadSubset(demand)
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.targeted-same-key-order`,
    law: {
      statement: `Targeted same-key sequences publish in durable order within active or retired demand.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The enumerated route and same-key sequence cells over the recording adapter.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: targetedSameKeySequences,
    label: (history) =>
      `follows durable same-key order for targeted ${history.sequence} with ${history.route}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runTargetedSameKeyOrder(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  type RetainedDemandOperation =
    | { type: `acquire` | `release`; demand: `one` | `two` }
    | { type: `truncate` }
  // The generated prefix varies demand ownership and reset history. Its
  // terminal suffix reaches a retained hydrated demand, fails a source write,
  // then checks the exact error and absence of a new upstream acquisition.
  // The pre-fix fast path returned true and incremented upstreamLoads here.
  // This recording adapter does not establish browser/OPFS behavior.
  const retainedDemandHistory = fc
    .array(
      fc.record({
        type: fc.constantFrom(`acquire` as const, `release` as const),
        demand: fc.constantFrom(`one` as const, `two` as const),
      }),
      { minLength: 1, maxLength: 20 },
    )
    .chain((operations) =>
      fc
        .array(fc.integer({ min: 0, max: operations.length }), {
          maxLength: 4,
        })
        .map((truncatePositions): Array<RetainedDemandOperation> => {
          const positions = new Set(truncatePositions)
          return operations.flatMap((operation, index) =>
            positions.has(index)
              ? [{ type: `truncate` as const }, operation]
              : [operation],
          )
        }),
    )
  const runRetainedDemandHistory = async (
    history: ReadonlyArray<RetainedDemandOperation>,
  ): Promise<void> => {
    const adapter = createRecordingAdapter([
      { id: `1`, title: `one` },
      { id: `2`, title: `two` },
    ])
    const loadRows = adapter.loadSubset
    adapter.loadSubset = async (...args) => {
      const rows = await loadRows(...args)
      return rows.slice(0, args[1].limit)
    }
    let truncateSource: (() => void) | undefined
    let failSource: (() => true | Promise<void>) | undefined
    let upstreamLoads = 0
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `hydrated-demand-history`,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: {
          sync: ({ begin, write, truncate, commit, markReady }) => {
            truncateSource = () => {
              begin()
              truncate()
              commit()
            }
            failSource = () => {
              begin()
              write({
                type: `insert`,
                value: { id: `terminal-write`, title: `must not persist` },
              })
              return commit()
            }
            markReady()
            return {
              loadSubset: () => {
                upstreamLoads++
                return true
              },
            }
          },
        },
        persistence: { adapter },
      }),
    )
    collection.startSyncImmediate()
    for (let attempt = 0; attempt < 20 && !truncateSource; attempt++) {
      await flushAsyncWork()
    }
    oracleAssertion('existing comparison at 3416', () =>
      expect(truncateSource).toBeTypeOf(`function`),
    )

    const active: Record<`one` | `two`, Array<LoadSubsetOptions>> = {
      one: [],
      two: [],
    }
    const hydrated = new Set<`one` | `two`>()
    const optionsFor = (demand: `one` | `two`): LoadSubsetOptions => ({
      limit: demand === `one` ? 1 : 2,
    })

    try {
      for (const operation of history) {
        if (operation.type === `truncate`) {
          truncateSource?.()
          hydrated.clear()
          continue
        }

        const demand = operation.demand
        if (operation.type === `release`) {
          const options = active[demand].pop()
          if (!options) continue
          collection._sync.unloadSubset(options)
          if (active[demand].length === 0) hydrated.delete(demand)
          continue
        }

        const options = optionsFor(demand)
        const result = collection._sync.loadSubset(options)
        oracleAssertion('existing comparison at 3446', () =>
          expect(result === true).toBe(hydrated.has(demand)),
        )
        if (result !== true) await result
        active[demand].push(options)
        hydrated.add(demand)
      }

      // A terminal durability failure is absorbing even when a retained
      // demand still has hydrated rows. No later acquisition owns a new
      // upstream lease or receives synchronous readiness.
      const retained = optionsFor(`one`)
      const retainedResult = collection._sync.loadSubset(retained)
      if (retainedResult !== true) await retainedResult
      const adapterFailure = new Error(`retained demand durability failed`)
      adapter.applyCommittedTx = () => Promise.reject(adapterFailure)
      const failedReceipt = failSource?.()
      if (!(failedReceipt instanceof Promise)) {
        throw new Error(`expected a failing source receipt`)
      }
      const receiptOutcome = await failedReceipt.then(
        () => ({ status: `fulfilled` as const }),
        (reason: unknown) => ({ status: `rejected` as const, reason }),
      )
      const terminalError = collection._lifecycle.getSyncError()
      oracleAssertion('existing comparison at 3469', () =>
        expect(receiptOutcome).toEqual({
          status: `rejected`,
          reason: terminalError,
        }),
      )
      oracleAssertion('existing comparison at 3473', () =>
        expect(terminalError).toMatchObject({
          name: `PersistedCollectionDurabilityError`,
          cause: adapterFailure,
        }),
      )

      const loadsBeforeRetry = upstreamLoads
      let retryFailure: unknown
      try {
        await collection._sync.loadSubset(optionsFor(`one`))
      } catch (error) {
        retryFailure = error
      }
      oracleAssertion('existing comparison at 3485', () =>
        expect({ retryFailure, upstreamLoads }).toEqual({
          retryFailure: terminalError,
          upstreamLoads: loadsBeforeRetry,
        }),
      )
    } finally {
      await collection.cleanup()
    }
  }

  oracleProperty({
    id: `persistence.retained-demand`,
    law: {
      statement: `The retained independent persistence helper judges its existing legal histories at every original observation checkpoint.`,
      authority: `The persistence contracts and individual law stated beside the independent helper.`,
      limits: `The existing bounded recording-adapter histories; no additional provider, native host, schedule, or gap-closure claim.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: {
      arbitrary: retainedDemandHistory,
      runs: 50,
      fixedSeeds: [186001],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runRetainedDemandHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  const checkFollowerGeneratedReach = (
    required: ReadonlyArray<string>,
    plan: unknown,
    trace: Parameters<typeof forwardAssertionJudgment>[1],
    judgment: ReturnType<typeof recordedAssertionJudgment>,
  ): ReturnType<typeof forwardAssertionJudgment> => {
    const semantic = forwardAssertionJudgment(plan, trace, judgment)
    if (semantic.kind === `violation`) return semantic
    const missing = required.find(
      (state) =>
        !trace.some(
          ({ checkpoint, value }) => checkpoint === state && value === true,
        ),
    )
    return missing === undefined
      ? semantic
      : {
          kind: `violation`,
          law: `follower generated reach`,
          checkpoint: `complete generated follower history`,
          difference: `missing ${missing}`,
        }
  }

  // Each later step after rotation is its own cell: no later notice, an
  // owner update read into the fresh cache, an owner update whose read fails
  // (the follower crashes and keeps the rows it showed), or a peer notice.
  // Each cell runs from an owner row committed before and after rotation, and
  // every cell replays plain, gap and reconciliation notice shapes. The old
  // read that fails as rotation starts is a control in every history.
  type FollowerNoticeCell = {
    ownerCommit: `before-rotation` | `after-rotation`
    later: `none` | `owner` | `peer`
    ownerRead: `ok` | `fails`
  }
  const followerNoticeLater = ({ later, ownerRead }: FollowerNoticeCell) =>
    later === `owner`
      ? ownerRead === `fails`
        ? `an owner update whose read fails`
        : `an owner update`
      : later === `peer`
        ? `a peer notice`
        : `no later notice`
  const followerNoticeCellState = (history: FollowerNoticeCell) =>
    `owner commit ${history.ownerCommit}, then ${followerNoticeLater(history)}, processed after rotation`
  const followerNoticeCells: ReadonlyArray<FollowerNoticeCell> = (
    [`before-rotation`, `after-rotation`] as const
  ).flatMap((ownerCommit) =>
    (
      [
        [`none`, `ok`],
        [`owner`, `ok`],
        [`owner`, `fails`],
        [`peer`, `ok`],
      ] as const
    ).map(([later, ownerRead]) => ({ ownerCommit, later, ownerRead })),
  )
  const followerNoticeStates = [
    `fresh acquisition reached after rotation`,
    `an old read failing as rotation starts is ignored`,
    ...followerNoticeCells.map(followerNoticeCellState),
  ] as const
  const followerNoticeRequired = (history: FollowerNoticeCell) => [
    followerNoticeStates[0],
    followerNoticeStates[1],
    followerNoticeCellState(history),
  ]
  const followerNoticeConstruction = (cell: FollowerNoticeCell) =>
    `notice cell: ${followerNoticeCellState(cell)}`
  oracleProperty({
    id: `persistence.follower-generation-notice`,
    law: {
      statement: `When the elected owner reacquires demand into the fresh cache, the follower trusts its durable rows and a later notice does not repeat acquisition.`,
      authority: `#2139 design items 1, 2 and 5 and the published on-demand cache contract.`,
      limits: `Controlled elected owner that commits on every ensure. Includes normal, gap and reconciliation notices and an old read crossing rotation.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: followerGenerationNoticeHistory,
      runs: 12,
      fixedSeeds: [2128],
      states: followerNoticeStates,
      constructed: followerNoticeCells.map((cell) => ({
        name: followerNoticeConstruction(cell),
        enters: followerNoticeRequired(cell),
        build: (history: FollowerNoticeCell): FollowerNoticeCell => ({
          ...history,
          ...cell,
        }),
      })),
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `fresh elected-owner notice`,
        plan,
        observe,
        async () => {
          for (const noticeShape of [`plain`, `gap`, `reconciliation`] as const)
            await assertFollowerGenerationNoticeHistory(
              { ...plan.history, noticeShape },
              () => observe(followerNoticeStates[0], true),
              () => observe(followerNoticeCellState(plan.history), true),
            )
          await assertFollowerGenerationNoticeHistory(
            {
              ownerCommit: `before-rotation`,
              later: `none`,
              ownerRead: `ok`,
              readFailsAsRotationStarts: true,
            },
            undefined,
            () => observe(followerNoticeStates[1], true),
          )
        },
      ),
    check: (plan, trace, judgment) =>
      checkFollowerGeneratedReach(
        followerNoticeRequired(plan.history),
        plan,
        trace,
        judgment,
      ),
    // A regenerated construction must still prove every state it promises.
    // These corruptions exposed the former semantic-only check on v86.
    // Each cell's own state is calibrated on its construction; the two
    // states every history shares are calibrated once.
    calibrations: [
      ...followerNoticeCells.map((cell) => ({
        cell,
        state: followerNoticeCellState(cell),
      })),
      ...followerNoticeStates.slice(0, 2).map((state) => ({
        cell: followerNoticeCells[0]!,
        state,
      })),
    ].map(({ cell, state }) => ({
      name: `${followerNoticeConstruction(cell)} cannot omit ${state}`,
      law: `follower generated reach`,
      history: { constructed: followerNoticeConstruction(cell) },
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(({ checkpoint }) => checkpoint !== state),
    })),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 30_000,
  })

  // A follower helper's comparison names the checkpoint where it failed. The
  // difference carries that name, so a calibration can require the specific
  // comparison that a wrong answer must reach, not only the helper's law.
  const atFollowerComparison = (
    verdict: ReturnType<typeof forwardAssertionJudgment>,
  ): ReturnType<typeof forwardAssertionJudgment> =>
    verdict.kind === `violation`
      ? {
          ...verdict,
          difference: `at ${verdict.checkpoint}: ${verdict.difference}`,
        }
      : verdict
  const checkFollowerReplyReach = (
    required: string,
    plan: unknown,
    trace: Parameters<typeof forwardAssertionJudgment>[1],
    judgment: ReturnType<typeof recordedAssertionJudgment>,
  ) => {
    const semantic = forwardAssertionJudgment(plan, trace, judgment)
    if (semantic.kind === `violation`) return atFollowerComparison(semantic)
    return trace.some(
      ({ checkpoint, value }) => checkpoint === required && value === true,
    )
      ? semantic
      : {
          kind: `violation` as const,
          law: `follower reply reach`,
          checkpoint: `complete generated follower reply history`,
          difference: `missing ${required}`,
        }
  }
  const replyRotationStates = [
    `direct load reply wait starts rotated ensure`,
    `compiled live query reply wait starts rotated ensure`,
    `direct load expiry after the durable apply scope starts rotated ensure`,
    `compiled live query expiry after the durable apply scope starts rotated ensure`,
  ] as const
  const replyRotationConstructionNames = [
    `rotate during a direct load's reply wait`,
    `rotate during a compiled live query's reply wait`,
    `expire after a direct load's durable apply scope`,
    `expire after a compiled live query's durable apply scope`,
  ] as const
  const replyRotationState = (history: {
    consumer: `load` | `live-query`
    renewal: `rotates-at-reply` | `rotates-after-flush`
  }) =>
    history.renewal === `rotates-at-reply`
      ? history.consumer === `load`
        ? replyRotationStates[0]
        : replyRotationStates[1]
      : history.consumer === `load`
        ? replyRotationStates[2]
        : replyRotationStates[3]
  oracleProperty({
    id: `persistence.follower-reply-rotation`,
    law: {
      statement: `A follower load discovering claim loss inside the old owner's reply wait remains pending until the new owner's establishing rows apply.`,
      authority: `#2139 design item 7 and the reply-wait case from #2128 review; ARCHITECTURE.md law 7.`,
      limits: `Controlled coordinator, controlled clock, one direct consumer or a compiled live query, and successful or failing local application.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: fc.record({
        apply: fc.constantFrom(`ok` as const, `fails` as const),
        consumer: fc.constantFrom(`load` as const, `live-query` as const),
        renewal: fc.constantFrom(
          `rotates-at-reply` as const,
          `rotates-after-flush` as const,
        ),
      }),
      runs: 12,
      fixedSeeds: [21391],
      states: replyRotationStates,
      constructed: [
        {
          name: replyRotationConstructionNames[0],
          enters: [replyRotationStates[0]],
          build: (history) => ({
            ...history,
            consumer: `load` as const,
            renewal: `rotates-at-reply` as const,
          }),
        },
        {
          name: replyRotationConstructionNames[1],
          enters: [replyRotationStates[1]],
          build: (history) => ({
            ...history,
            consumer: `live-query` as const,
            renewal: `rotates-at-reply` as const,
          }),
        },
        {
          name: replyRotationConstructionNames[2],
          enters: [replyRotationStates[2]],
          build: (history) => ({
            ...history,
            consumer: `load` as const,
            renewal: `rotates-after-flush` as const,
          }),
        },
        {
          name: replyRotationConstructionNames[3],
          enters: [replyRotationStates[3]],
          build: (history) => ({
            ...history,
            consumer: `live-query` as const,
            renewal: `rotates-after-flush` as const,
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `reply crosses cache rotation`,
        plan,
        observe,
        () =>
          assertFollowerRemoteDemandHistory(
            {
              ...plan.history,
              placement: `direct`,
            },
            () => observe(replyRotationState(plan.history), true),
          ),
      ),
    check: (plan, trace, judgment) =>
      checkFollowerReplyReach(
        replyRotationState(plan.history),
        plan,
        trace,
        judgment,
      ),
    calibrations: [
      ...replyRotationStates.map((state, index) => ({
        name: `a rotation history cannot omit ${state}`,
        history: {
          constructed: replyRotationConstructionNames[index]!,
        },
        law: `follower reply reach`,
        corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
          trace.filter(({ checkpoint }) => checkpoint !== state),
      })),
      // The replacement ensure or read is sent to the retired cache while
      // rows and settlement otherwise follow the current owner. The target
      // comparison, not the final rows, must reject it.
      ...([`ensure`, `read`] as const).map((targetFault) => ({
        name: `a reply-rotation ${targetFault} cannot be credited against the retired cache`,
        history: { constructed: replyRotationConstructionNames[0] },
        law: `reply crosses cache rotation`,
        difference: /^at replacement (ensure|read) names the current cache:/,
        driver: (
          plan: { history: { apply: `ok` | `fails` } },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `reply crosses cache rotation`,
            plan,
            observe,
            () =>
              assertFollowerRemoteDemandHistory(
                {
                  apply: plan.history.apply,
                  consumer: `load`,
                  renewal: `rotates-at-reply`,
                  placement: `direct`,
                },
                undefined,
                targetFault,
              ),
          ),
      })),
    ],
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
  })

  const replyRenewalStates = [
    `reply renewal rejects with its current error`,
    `reply renewal succeeds with its applied rows`,
  ] as const
  oracleProperty({
    id: `persistence.follower-reply-renewal`,
    law: {
      statement: `A transient claim-renewal error rejects the current follower load without releasing its owner's acquisition or crashing the Collection; successful renewal preserves applied settlement.`,
      authority: `LoadSubsetFn failure contract and the transient reply-renewal contract in persisted-cache-claims.test.ts.`,
      limits: `Controlled clock and coordinator, a direct load, one already-applied owner row, and a single transient renewal failure or successful renewal.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: fc.record({
        group: fc.constantFrom(`a` as const, `b` as const),
        renewal: fc.constantFrom(
          `fails-at-reply` as const,
          `renews-at-reply` as const,
        ),
      }),
      runs: 12,
      fixedSeeds: [21392],
      states: replyRenewalStates,
      constructed: [
        {
          name: `a current renewal error reaches its caller`,
          enters: [replyRenewalStates[0]],
          build: (history) => ({
            ...history,
            renewal: `fails-at-reply` as const,
          }),
        },
        {
          name: `a current renewal retains its applied row`,
          enters: [replyRenewalStates[1]],
          build: (history) => ({
            ...history,
            renewal: `renews-at-reply` as const,
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `reply renews its cache claim`,
        plan,
        observe,
        () =>
          assertFollowerReplyRenewal(plan.history, () =>
            observe(
              replyRenewalStates[
                plan.history.renewal === `fails-at-reply` ? 0 : 1
              ],
              true,
            ),
          ),
      ),
    check: (plan, trace, judgment) =>
      checkFollowerReplyReach(
        replyRenewalStates[plan.history.renewal === `fails-at-reply` ? 0 : 1],
        plan,
        trace,
        judgment,
      ),
    calibrations: [
      ...replyRenewalStates.map((state, index) => ({
        name: `a renewal history cannot omit ${state}`,
        history: {
          constructed:
            index === 0
              ? `a current renewal error reaches its caller`
              : `a current renewal retains its applied row`,
        },
        law: `follower reply reach`,
        corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
          trace.filter(({ checkpoint }) => checkpoint !== state),
      })),
      // A copy with the renewal error's name, message and own properties
      // passes a structural comparison; the caller must get the same object.
      {
        name: `a copied renewal error with the same name and message is not the caller's error`,
        history: { constructed: `a current renewal error reaches its caller` },
        law: `reply renews its cache claim`,
        difference: `at the caller receives the exact reply renewal error:`,
        driver: (
          plan: { history: { group: `a` | `b` } },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `reply renews its cache claim`,
            plan,
            observe,
            () =>
              assertFollowerReplyRenewal(
                { group: plan.history.group, renewal: `fails-at-reply` },
                undefined,
                (error) =>
                  error instanceof Error
                    ? Object.defineProperties(
                        new Error(error.message),
                        Object.getOwnPropertyDescriptors(error),
                      )
                    : error,
              ),
          ),
      },
    ],
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
  })

  const failedClaimExpiryStates = [
    `expired failed claim obtains current owner rows`,
    `expired failed claim returns the current owner error`,
  ] as const
  oracleProperty({
    id: `persistence.follower-failed-claim-expiry`,
    law: {
      statement: `Once a cache claim is lost, a retained failure in that generation cannot settle a later follower load; the current elected owner's acquisition decides its rows or exact error.`,
      authority: `#2139 retained-demand and cache-generation rules, #2128 applied settlement, and the glossary's persisted cache claim.`,
      limits: `Controlled clock/coordinator, two direct subset demands, a retained first-generation failure, and successful or failing second-rotation owner acquisition.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: fc.record({
        failedGroup: fc.constantFrom(`a` as const, `b` as const),
        currentResult: fc.constantFrom(`resolve` as const, `reject` as const),
      }),
      runs: 12,
      fixedSeeds: [21394],
      states: failedClaimExpiryStates,
      constructed: [
        {
          name: `a lost failed claim reacquires its retained demands`,
          enters: [failedClaimExpiryStates[0]],
          build: (history) => ({
            ...history,
            currentResult: `resolve` as const,
          }),
        },
        {
          name: `a lost failed claim reports the current owner's failure`,
          enters: [failedClaimExpiryStates[1]],
          build: (history) => ({
            ...history,
            currentResult: `reject` as const,
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `current acquisition supersedes an expired failed claim`,
        plan,
        observe,
        () =>
          assertFollowerFailedClaimExpiry(plan.history, () =>
            observe(
              failedClaimExpiryStates[
                plan.history.currentResult === `resolve` ? 0 : 1
              ],
              true,
            ),
          ),
      ),
    check: (plan, trace, judgment) =>
      checkFollowerReplyReach(
        failedClaimExpiryStates[
          plan.history.currentResult === `resolve` ? 0 : 1
        ],
        plan,
        trace,
        judgment,
      ),
    calibrations: [
      ...failedClaimExpiryStates.map((state, index) => ({
        name: `an expired failed claim history cannot omit ${state}`,
        history: {
          constructed:
            index === 0
              ? `a lost failed claim reacquires its retained demands`
              : `a lost failed claim reports the current owner's failure`,
        },
        law: `follower reply reach`,
        corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
          trace.filter(({ checkpoint }) => checkpoint !== state),
      })),
      // The second rotation's ensure or read names the retired first cache.
      // Current-owner credit must come from current-cache provenance.
      ...([`ensure`, `read`] as const).map((targetFault) => ({
        name: `current-owner credit is refused when the ${targetFault} names a retired generation`,
        history: {
          constructed: `a lost failed claim reacquires its retained demands`,
        },
        law: `current acquisition supersedes an expired failed claim`,
        difference:
          /^at current cache provenance (before owner replies|at the receiving read):/,
        driver: (
          plan: { history: { failedGroup: `a` | `b` } },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `current acquisition supersedes an expired failed claim`,
            plan,
            observe,
            () =>
              assertFollowerFailedClaimExpiry(
                {
                  failedGroup: plan.history.failedGroup,
                  currentResult: `resolve`,
                },
                undefined,
                targetFault,
              ),
          ),
      })),
    ],
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
  })

  // One generated input crosses both ways to retire a demand with all late
  // transport outcomes. A retained owner result must apply even when the
  // retired transport is still pending. The late rejection and fulfillment
  // controls preserve the same rows and health.
  const overlappingRotationStates = {
    rotation: {
      success: `original callers receive current rows after overlapping bindings`,
      failure: `original callers receive current error after overlapping bindings`,
    },
    index: {
      success: `original callers receive current rows after overlapping index setup`,
      failure: `original callers receive current error after overlapping index setup`,
    },
  } as const
  const recoveryControlStates = {
    'current-route': `a current routed failure rejects without recovery`,
    unmanaged: `a same-route failure survives unmanaged recovery`,
    'local-leader': `owner takeover cannot fulfill without current source rows`,
  } as const
  const retirementStates = [
    `release leaves transport pending`,
    `abort leaves transport pending`,
    `obsolete success arrives after retained failure`,
    `superseded owner returns success after current failure`,
    `superseded owner returns failure after current success`,
    `original loads settle while superseded owner results are held`,
    `original loads settle while initial owner results are held`,
    overlappingRotationStates.rotation.success,
    overlappingRotationStates.rotation.failure,
    overlappingRotationStates.index.success,
    overlappingRotationStates.index.failure,
    recoveryControlStates.unmanaged,
    recoveryControlStates[`local-leader`],
    recoveryControlStates[`current-route`],
  ] as const
  // Every generated input runs the complete construction. The framework also
  // checks the named constructed unit; this shared check makes its required
  // states mandatory in generated units and calibrations as well. Preserve a
  // semantic mismatch before diagnosing an incomplete trace.
  const checkRetirement: typeof forwardAssertionJudgment = (
    plan,
    trace,
    judgment,
  ) => {
    const semantic = forwardAssertionJudgment(plan, trace, judgment)
    if (semantic.kind === `violation`) return semantic
    const missing = retirementStates.find(
      (state) =>
        !trace.some(
          ({ checkpoint, value }) => checkpoint === state && value === true,
        ),
    )
    return missing
      ? {
          kind: `violation`,
          law: `follower retirement reach`,
          checkpoint: `complete generated retirement history`,
          difference: `missing ${missing}`,
        }
      : semantic
  }
  oracleProperty({
    id: `persistence.follower-retirement`,
    law: {
      statement: `An elected-owner follower handoff settles a retained caller from the fresh acquisition's result and applied rows. Retired transport cannot change its rows or health. Ordinary and unmanaged request errors remain failures; local owner takeover cannot fulfill a caller without current applied rows.`,
      authority: `#2139 design items 1, 2, 6 and 7, the glossary's abort and applied-settlement laws, and #2168 remote health.`,
      limits: `Two retained demands through the controlled persisted wrapper. Covers release, abort, overlapping follower rotations, ordinary request failure, unmanaged recovery and managed owner takeover; an unmanaged control holds and cancels a separate adapter read.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: followerRetirementInputs,
      fixedSeeds: [21393],
      runs: 4,
      states: retirementStates,
      constructed: [
        {
          name: `retire a pending demand by release and abort`,
          enters: retirementStates,
          build: (history) => ({ ...history }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `follower retirement`,
        plan,
        observe,
        async () => {
          for (const [supersededResult, trigger, state] of [
            [`resolve`, plan.history.trigger, retirementStates[3]],
            [`reject`, `initial-transport-held`, retirementStates[6]],
            [`reject`, `claim-lost-during-reads`, retirementStates[4]],
          ] as const) {
            // When an old result succeeds, use a current failure to expose
            // a stale health clear. The other two cases hold real callers.
            await assertRotatedReacquisition(
              {
                ...plan.history,
                noticeBetween: false,
                newDemand: false,
                trigger,
                fails:
                  supersededResult === `resolve`
                    ? plan.history.order[1]
                    : `none`,
                supersededResult,
              },
              undefined,
              undefined,
              undefined,
              () => {
                observe(state, true)
                if (
                  trigger === `claim-lost-during-reads` &&
                  supersededResult === `reject`
                )
                  observe(retirementStates[5], true)
              },
            )
          }
          // R1 is held at a real adapter await. The old original transport
          // rejects on either side of R2 starting; only R2 may decide the
          // retained caller, including when R1 never dispatched reacquisition.
          for (const boundary of [`rotation`, `index`] as const) {
            for (const rejection of [
              `before-supersession`,
              `after-supersession`,
            ] as const) {
              for (const outcome of [`success`, `failure`] as const) {
                await assertRotatedReacquisition(
                  {
                    ...plan.history,
                    noticeBetween: false,
                    newDemand: false,
                    trigger: `initial-transport-held`,
                    fails:
                      outcome === `failure` ? plan.history.order[1] : `none`,
                    supersededResult:
                      outcome === `failure` ? `resolve` : `reject`,
                    overlappingRotation: {
                      boundary,
                      rejection,
                      idleTurns: plan.history.overlapIdleTurns,
                    },
                  },
                  () =>
                    observe(overlappingRotationStates[boundary][outcome], true),
                )
              }
            }
          }
          for (const recoveryControl of [
            `current-route`,
            `unmanaged`,
            `local-leader`,
          ] as const)
            await assertRotatedReacquisition(
              {
                ...plan.history,
                noticeBetween: false,
                newDemand: false,
                trigger: `initial-transport-held`,
                fails: plan.history.order[0],
                recoveryControl,
                recoveryControlIdleTurns: plan.history.overlapIdleTurns,
              },
              () => observe(recoveryControlStates[recoveryControl], true),
            )
          for (const retirement of [`release`, `abort`] as const) {
            for (const retiredSettlement of [
              `held`,
              `resolve`,
              `reject`,
            ] as const) {
              await assertRotatedReacquisition(
                {
                  ...plan.history,
                  fails: `released`,
                  retirement,
                  retiredSettlement,
                },
                undefined,
                undefined,
                undefined,
                () => observe(`${retirement} leaves transport pending`, true),
              )
            }
            await assertRotatedReacquisition(
              {
                ...plan.history,
                fails: `released`,
                retirement,
                retiredSettlement: `resolve`,
                retainedFailure: true,
              },
              undefined,
              undefined,
              undefined,
              () =>
                observe(
                  `obsolete success arrives after retained failure`,
                  true,
                ),
            )
          }
        },
      ),
    check: checkRetirement,
    calibrations: retirementStates.map((state) => ({
      name: `a complete retirement history cannot omit ${state}`,
      history: { constructed: `retire a pending demand by release and abort` },
      law: `follower retirement reach`,
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(({ checkpoint }) => checkpoint !== state),
    })),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 30_000,
  })

  const deferredPeerApplication = `deferred peer receipt establishes a crossing load`
  const earlyCrossingDemand = `fresh crossing demand before source restart finishes`
  const restartRaces = [
    `retired fresh demand fulfills after retained failure`,
    `old transport resolves while source restart is held`,
    `old transport rejects while source restart is held`,
    `old transport rejects during fresh index setup`,
  ] as const
  type RestartHandoffInput = {
    input: typeof followerRetirementInputs extends fc.Arbitrary<infer Input>
      ? Input
      : never
    race: (typeof restartRaces)[number]
  }
  oracleProperty({
    id: `persistence.follower-restart-handoff`,
    law: {
      statement: `Only the current retained acquisition may settle its caller or change the failure reasons, including while source restart is held.`,
      authority: `#2139 design items 4, 6 and 7, and the glossary's applied-settlement and abort laws.`,
      limits: `Controlled coordinator outcomes over the production persisted wrapper; a retained original caller and a new demand admitted before source restart finishes.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: fc.record({
        input: followerRetirementInputs,
        race: fc.constantFrom(...restartRaces),
      }),
      fixedSeeds: [21395],
      runs: 4,
      states: restartRaces,
      constructed: restartRaces.map((race) => ({
        name: race,
        enters: [race],
        build: (history: RestartHandoffInput) => ({ ...history, race }),
      })),
    },
    resolve: ({ input, race }) => ({ input, race }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`source restart handoff`, plan, observe, () => {
        const retiredNewDemand = plan.race === restartRaces[0]
        const indexing = plan.race === restartRaces[3]
        return assertRotatedReacquisition(
          {
            ...plan.input,
            fails: retiredNewDemand ? `released` : `none`,
            newDemand: false,
            noticeBetween: false,
            demandBeforeSourceRestart: !indexing,
            trigger: retiredNewDemand ? `source` : `initial-transport-held`,
            ...(retiredNewDemand
              ? {
                  retiredNewDemand: true,
                  retainedFailure: true,
                  retirement: `release`,
                  retiredSettlement: `held`,
                }
              : indexing
                ? { oldRejectionDuringIndex: true }
                : {
                    oldResultDuringRestart:
                      plan.race === restartRaces[1] ? `resolve` : `reject`,
                  }),
          },
          () => observe(plan.race, true),
        )
      }),
    check: (plan, trace, judgment) =>
      checkFollowerGeneratedReach([plan.race], plan, trace, judgment),
    // A regenerated construction must still prove every state it promises.
    // These corruptions exposed the former semantic-only check on v86.
    calibrations: restartRaces.map((state) => ({
      name: `a generated construction cannot omit ${state}`,
      law: `follower generated reach`,
      history: { constructed: state },
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(({ checkpoint }) => checkpoint !== state),
    })),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 30_000,
  })

  // A restart hook can remain pending after its rotation releases the mutex.
  // Only the current recovery may terminalize the runtime. The stale hook's
  // own caller outcome is deliberately outside this runtime-authority law.
  const restartFailureStates = {
    current: `current source restart rejection remains terminal`,
    'before-current-result': `obsolete restart rejects while current acquisition is held`,
    'after-current-result': `obsolete restart rejects after current rows apply`,
  } as const
  type RestartFailure = keyof typeof restartFailureStates
  type RestartFailureInput = {
    input: typeof followerRetirementInputs extends fc.Arbitrary<infer Input>
      ? Input
      : never
    restartFailure: RestartFailure
  }
  oracleProperty({
    id: `persistence.follower-restart-failure`,
    law: {
      statement: `A superseded source restart cannot terminalize the current recovery, before or after its result applies; a current restart failure remains terminal.`,
      authority: `#2139 generation and retained-demand rules; the glossary's generation fence; SyncConfigRes.restartAfterScopedRecovery.`,
      limits: `A controlled custom source hook and coordinator over the production persisted wrapper; no policy for the obsolete recovery caller's promise, and no provider-specific restart implementation.`,
    },
    owns: [`src/persisted.ts#PersistedCollectionRuntime.startScopedRecovery`],
    histories: {
      arbitrary: fc.record({
        input: followerRetirementInputs,
        restartFailure: fc.constantFrom<RestartFailure>(
          `current`,
          `before-current-result`,
          `after-current-result`,
        ),
      }),
      fixedSeeds: [21396],
      runs: 6,
      states: Object.values(restartFailureStates),
      constructed: (
        [`current`, `before-current-result`, `after-current-result`] as const
      ).map((restartFailure) => ({
        name: restartFailureStates[restartFailure],
        enters: [restartFailureStates[restartFailure]],
        build: (history: RestartFailureInput) => ({
          ...history,
          restartFailure,
        }),
      })),
    },
    resolve: (history) => history,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `source restart failure authority`,
        plan,
        observe,
        () =>
          assertRotatedReacquisition(
            {
              order: plan.input.order,
              fails: `none`,
              noticeBetween: false,
              trigger: `source`,
              restartFailure: plan.restartFailure,
              ...(plan.restartFailure === `current`
                ? {}
                : { supersededResult: `resolve` as const }),
            },
            () => observe(restartFailureStates[plan.restartFailure], true),
          ),
      ),
    check: (plan, trace, judgment) =>
      checkFollowerReplyReach(
        restartFailureStates[plan.restartFailure],
        plan,
        trace,
        judgment,
      ),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    calibrations: (
      [`current`, `before-current-result`, `after-current-result`] as const
    ).map((restartFailure) => ({
      name: `missing ${restartFailureStates[restartFailure]}`,
      history: { constructed: restartFailureStates[restartFailure] },
      law: `follower reply reach`,
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(
          ({ checkpoint }) =>
            checkpoint !== restartFailureStates[restartFailure],
        ),
    })),
    timeout: 30_000,
  })

  oracleProperty({
    id: `persistence.follower-deferred-application`,
    law: {
      statement: `A crossing load follows its current elected owner and fulfills only with its applied row, including admission before local source restart finishes and application held by optimism.`,
      authority: `#2139 design item 7 and live-query ARCHITECTURE.md law 7.`,
      limits: `Controlled coordinator and one crossing demand. The histories hold a source restart or a real optimistic transaction and record the caller's row at fulfillment.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: followerRetirementInputs,
      fixedSeeds: [21394],
      runs: 4,
      states: [deferredPeerApplication, earlyCrossingDemand],
      constructed: [
        {
          name: `cross a held peer application`,
          enters: [deferredPeerApplication, earlyCrossingDemand],
          build: (history) => ({ ...history }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `follower applied settlement`,
        plan,
        observe,
        async () => {
          await assertRotatedReacquisition({
            ...plan.history,
            fails: `none`,
            newDemand: true,
            trigger: `source`,
            demandBeforeSourceRestart: true,
          })
          observe(earlyCrossingDemand, true)
          await assertRotatedReacquisition(
            { ...plan.history, fails: `none`, newDemand: true },
            undefined,
            undefined,
            undefined,
            undefined,
            () => observe(deferredPeerApplication, true),
          )
        },
      ),
    check: (plan, trace, judgment) =>
      checkFollowerGeneratedReach(
        [deferredPeerApplication, earlyCrossingDemand],
        plan,
        trace,
        judgment,
      ),
    // A regenerated construction must still prove every state it promises.
    // These corruptions exposed the former semantic-only check on v86.
    calibrations: [deferredPeerApplication, earlyCrossingDemand].map(
      (state) => ({
        name: `a generated construction cannot omit ${state}`,
        law: `follower generated reach`,
        history: { constructed: `cross a held peer application` },
        corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
          trace.filter(({ checkpoint }) => checkpoint !== state),
      }),
    ),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 30_000,
  })

  const rejectionStates = [
    `retained AbortError rejected`,
    `retired ordinary error rejected`,
    `later owner notice after failed demand retires`,
  ] as const
  oracleProperty({
    id: `persistence.follower-reacquisition-errors`,
    law: {
      statement: `Demand retention decides whether a failed reacquisition holds quarantine and reports failure, independently of the rejection value.`,
      authority: `#2139 design items 2, 3, and 6; #2168 for the remote health frame.`,
      limits: `Controlled coordinator that preserves error identity; native RPC normalization is a separate premise.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: followerReacquisitionErrorInputs,
      fixedSeeds: [21392],
      runs: 6,
      states: rejectionStates,
      constructed: [
        {
          name: `retained and retired error representations`,
          enters: rejectionStates,
          build: (history) => ({ ...history }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `follower error classification`,
        plan,
        observe,
        async () => {
          for (const errorRepresentation of followerErrorRepresentations) {
            for (const retired of [false, true]) {
              await assertRotatedReacquisition(
                {
                  ...plan.history,
                  errorRepresentation,
                  fails: retired ? `released` : plan.history.fails,
                },
                undefined,
                (ignored) => {
                  if (!ignored && errorRepresentation === `abort-error`)
                    observe(rejectionStates[0], true)
                  if (ignored && errorRepresentation === `error`)
                    observe(rejectionStates[1], true)
                },
              )
            }
          }
          for (const [fails, failedDemand] of [
            [`b`, `retain`],
            [`both`, plan.history.retirement],
            [`b`, plan.history.retirement],
          ] as const)
            await assertRotatedReacquisition(
              {
                order: [`a`, `b`],
                fails,
                noticeBetween: false,
                failedDemand,
                errorRepresentation: `error`,
              },
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              () => {
                if (failedDemand !== `retain`) observe(rejectionStates[2], true)
              },
            )
        },
      ),
    check: (plan, trace, judgment) =>
      checkFollowerGeneratedReach(rejectionStates, plan, trace, judgment),
    // A regenerated construction must still prove every state it promises.
    // These corruptions exposed the former semantic-only check on v86.
    calibrations: rejectionStates.map((state) => ({
      name: `a generated construction cannot omit ${state}`,
      law: `follower generated reach`,
      history: { constructed: `retained and retired error representations` },
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(({ checkpoint }) => checkpoint !== state),
    })),
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 30_000,
  })

  oracleProperty({
    id: `persistence.rotated-reacquisition`,
    law: {
      statement: `A follower ends scoped recovery only after every reacquisition into the rotated generation succeeds, holding the generation's notices until then, as the reacquisition model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The exhaustive two-demand grid through the controlled coordinator, including a third demand crossing recovery.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: rotatedReacquisitionHistories,
    label: (history) =>
      `ends a follower's scoped recovery only after every reacquisition succeeds: order [ ${history.order.map((demand) => `'${demand}'`).join(`, `)} ], notice between ${history.noticeBetween}, fails ${history.fails}, new demand ${history.newDemand}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => assertRotatedReacquisition(plan.history),
      ),
    check: forwardAssertionJudgment,
    timeout: 10_000,
  })
  // Two callers request hydration while the first old-generation adapter read
  // is held. Claim loss starts recovery after that read resumes. Their flushes
  // must leave held notices alone rather than repeatedly refresh the demand.
  const rotatedReacquisitionFixedHistories = [
    {
      name: `holds a rotated follower's notices for two callers after a held old read: fails 'a'`,
      history: {
        order: [`a`, `b`],
        noticeBetween: false,
        fails: `a`,
        trigger: `claim-lost-during-reads`,
      },
    },
    {
      name: `holds a rotated follower's notices for two callers after a held old read and both succeed`,
      history: {
        order: [`a`, `b`],
        noticeBetween: false,
        fails: `none`,
        trigger: `claim-lost-during-reads`,
      },
    },
  ] satisfies Array<{
    name: string
    history: Parameters<typeof assertRotatedReacquisition>[0]
  }>

  // The read premise. At the first old read's hold, both callers have been
  // invoked and exactly one adapter read has entered, without returning; the
  // gate is still closed. When the history settles with every reacquisition
  // successful, the gate was released and the fresh generation was read; a
  // retained failure leaves recovery open, so no fresh read is owed. The driver records the entries as they
  // happened; the premise below is computed from that record, so a wrong
  // recording (a second read entering, an early return) loses the premise.
  const rotatedReadPremiseStates = [
    `two invoked callers precede one held old-generation read`,
    `the released gate admits a fresh-generation read`,
  ] as const
  const rotatedReadEntries = (
    trace: Parameters<typeof forwardAssertionJudgment>[1],
    checkpoint: `first old read held` | `history settled`,
  ) =>
    (trace.find((entry) => entry.checkpoint === `read entries: ${checkpoint}`)
      ?.value ?? []) as ReadonlyArray<FollowerReadEntry>
  const rotatedReadPremise = (
    trace: Parameters<typeof forwardAssertionJudgment>[1],
  ) => {
    const held = rotatedReadEntries(trace, `first old read held`)
    const settled = rotatedReadEntries(trace, `history settled`)
    const invoked = held
      .filter(({ kind }) => kind === `caller invoked`)
      .map(({ group }) => group)
    return [
      ...(invoked.join() === `a,b` &&
      held.filter(({ kind }) => kind === `adapter entered`).length === 1 &&
      held.every(
        ({ kind }) => kind !== `adapter returned` && kind !== `gate released`,
      )
        ? [rotatedReadPremiseStates[0]]
        : []),
      ...(settled.some(({ kind }) => kind === `gate released`) &&
      settled.some(
        ({ kind, storageId }) =>
          kind === `adapter entered` && storageId === `reacquire-new`,
      )
        ? [rotatedReadPremiseStates[1]]
        : []),
    ]
  }
  const rotatedFailedCallerFaults = {
    pending: () => ({ outcome: `pending` as const }),
    fulfilled: () => ({ outcome: `fulfilled` as const, visibleVersion: 2 }),
    'copied error': (error: unknown) => ({
      outcome: `rejected` as const,
      error: new Error(
        error instanceof Error ? error.message : `copied rejection`,
      ),
    }),
  }
  oracleProperty({
    id: `persistence.rotated-reacquisition-fixed`,
    law: {
      statement: `When two callers encounter claim loss after a held old-generation read, their flushes leave new-generation notices held until retained reacquisition succeeds.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `Two invoked callers and one entered old-generation read held before gate release, with and without a retained failure, through the shared controlled driver. This establishes no parallel adapter-read premise.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: {
      enumerated: rotatedReacquisitionFixedHistories,
      states: rotatedReadPremiseStates,
    },
    label: ({ name }) => name,
    resolve: ({ history }) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () =>
          assertRotatedReacquisition(
            plan.history,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (checkpoint, entries) =>
              observe(`read entries: ${checkpoint}`, entries),
          ),
      ),
    check: (plan, trace, judgment) => {
      const semantic = forwardAssertionJudgment(plan, trace, judgment)
      if (semantic.kind === `violation`) return atFollowerComparison(semantic)
      const reached = rotatedReadPremise(trace)
      const missing = rotatedReadPremiseStates
        .slice(0, plan.history.fails === `none` ? 2 : 1)
        .find((state) => !reached.includes(state))
      return missing === undefined
        ? semantic
        : {
            kind: `violation`,
            law: `follower read premise`,
            checkpoint:
              missing === rotatedReadPremiseStates[0]
                ? `first old read held`
                : `history settled`,
            difference: `missing ${missing}`,
          }
    },
    reached: (_plan, trace) => rotatedReadPremise(trace),
    calibrations: [
      // The failed original caller is pending, fulfilled, or rejected with a
      // copy of the current error, while final rows and health still agree.
      // Only the caller comparison can reject it.
      ...(
        Object.keys(rotatedFailedCallerFaults) as Array<
          keyof typeof rotatedFailedCallerFaults
        >
      ).map((fault) => ({
        name: `a ${fault} failed original caller is refused even when final rows and health agree`,
        history: { enumerated: 0 },
        law: `existing persistence judgments`,
        difference: `at failed original caller follows the current acquisition:`,
        driver: (
          plan: {
            history: (typeof rotatedReacquisitionFixedHistories)[0][`history`]
          },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(
            `existing persistence judgments`,
            plan,
            observe,
            () =>
              assertRotatedReacquisition(
                plan.history,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                (checkpoint, entries) =>
                  observe(`read entries: ${checkpoint}`, entries),
                (group, observation) =>
                  group !== `a` || observation.outcome !== `rejected`
                    ? observation
                    : rotatedFailedCallerFaults[fault](observation.error),
              ),
          ),
      })),
      // Wrong recordings of the read premise.
      ...(
        [
          [
            `a second caller's read entering the held adapter`,
            `first old read held`,
            (entries: ReadonlyArray<FollowerReadEntry>) => [
              ...entries,
              { kind: `adapter entered` as const, storageId: `reacquire-old` },
            ],
          ],
          [
            `the held read returning before the gate opens`,
            `first old read held`,
            (entries: ReadonlyArray<FollowerReadEntry>) => [
              ...entries,
              { kind: `adapter returned` as const, storageId: `reacquire-old` },
            ],
          ],
          [
            `an invoked caller missing at the hold`,
            `first old read held`,
            (entries: ReadonlyArray<FollowerReadEntry>) =>
              entries.filter(
                ({ kind, group }) => kind !== `caller invoked` || group !== `b`,
              ),
          ],
          [
            `no fresh-generation read after the gate`,
            `history settled`,
            (entries: ReadonlyArray<FollowerReadEntry>) =>
              entries.filter(({ storageId }) => storageId !== `reacquire-new`),
          ],
        ] as const
      ).map(([name, checkpoint, wrong]) => ({
        name: `the read premise refuses ${name}`,
        // A fresh-generation read is owed only when every reacquisition
        // succeeds, the second enumerated history.
        history: { enumerated: checkpoint === `history settled` ? 1 : 0 },
        law: `follower read premise`,
        corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
          trace.map((entry) =>
            entry.checkpoint === `read entries: ${checkpoint}`
              ? {
                  ...entry,
                  value: wrong(entry.value as ReadonlyArray<FollowerReadEntry>),
                }
              : entry,
          ),
      })),
    ],
    timeout: 10_000,
  })

  const followerRemoteDemandHistory = fc.record({
    placement: fc.constantFrom<FollowerRemoteDemandHistory[`placement`]>(
      `direct`,
      `queued`,
      `rotated`,
      `expired`,
    ),
    apply: fc.constantFrom<FollowerRemoteDemandHistory[`apply`]>(`ok`, `fails`),
    consumer: fc.constantFrom<FollowerRemoteDemandHistory[`consumer`]>(
      `live-query`,
      `load`,
    ),
  })
  oracleProperty({
    id: `persistence.follower-remote-demand`,
    law: {
      statement: `The retained independent persistence helper judges its existing legal histories at every original observation checkpoint.`,
      authority: `The persistence contracts and individual law stated beside the independent helper.`,
      limits: `The existing bounded recording-adapter histories; no additional provider, native host, schedule, or gap-closure claim.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: {
      arbitrary: followerRemoteDemandHistory,
      runs: 12,
      fixedSeeds: [2128],
      fixed: followerRemoteDemandHistories.map((history) => ({
        name: `settles a follower's remote demand with the owner's applied rows: ${history.placement} broadcast, apply ${history.apply}, ${history.consumer}`,
        history,
      })),
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => assertFollowerRemoteDemandHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  const onDemandBaselineStatuses = persistedKeySetEvidenceStatuses.map(
    (status) => ({ status }),
  )

  async function runOnDemandBaselineEvidence({
    status,
  }: (typeof onDemandBaselineStatuses)[number]): Promise<void> {
    const adapter = createRecordingAdapter([
      { id: `on-demand`, title: `On-demand row` },
    ])
    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await loadResumeSnapshot(...args)),
      rows: [
        {
          key: `baseline`,
          value: { id: `baseline`, title: `Baseline row` },
        },
      ],
      keySet: { status },
    })
    let hydrateBaseline: (() => Promise<void>) | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `${status}-baseline-and-on-demand`,
        syncMode: `on-demand`,
        getKey: (item) => item.id,
        sync: {
          sync: ({ markReady, metadata }) => {
            const capability = metadata?.persistence
            if (!capability) {
              throw new Error(`Expected persisted sync capability`)
            }
            hydrateBaseline = capability.hydrateBaseline
            markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter },
      }),
    )

    try {
      collection.startSyncImmediate()
      await vi.waitFor(() =>
        oracleAssertion('existing comparison at 4681', () =>
          expect(hydrateBaseline).toBeTypeOf(`function`),
        ),
      )
      await hydrateBaseline!()
      await flushAsyncWork()
      await flushAsyncWork()

      const baselineVisible = collection.has(`baseline`)
      oracleAssertion('existing comparison at 4687', () =>
        expect(collection.has(`on-demand`)).toBe(false),
      )
      await collection._sync.loadSubset({})

      expectOnDemandEvidenceLaw({
        status,
        route: `loadSubset`,
        baselineVisible,
        onDemandVisible: collection.has(`on-demand`),
      })
    } finally {
      await collection.cleanup()
    }
  }

  oracleProperty({
    id: `persistence.on-demand-evidence-baseline`,
    law: {
      statement: `On-demand rows stay visible whatever the persisted key-set evidence status of the baseline, which shows only when the evidence is not incompatible.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The three persisted key-set evidence statuses through loadSubset.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: onDemandBaselineStatuses,
    label: (history) =>
      `keeps on-demand rows independent from ${history.status} baseline evidence`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runOnDemandBaselineEvidence(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  const onDemandForceReloadStatuses = persistedKeySetEvidenceStatuses.map(
    (status) => ({ status }),
  )

  async function runOnDemandForceReloadEvidence({
    status,
  }: (typeof onDemandForceReloadStatuses)[number]): Promise<void> {
    const adapter = createRecordingAdapter([
      { id: `on-demand`, title: `On-demand row` },
    ])
    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => ({
      ...(await loadResumeSnapshot(...args)),
      keySet: { status },
    })
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `${status}-local-only-force-reload`,
        syncMode: `on-demand`,
        getKey: (item) => item.id,
        persistence: { adapter },
      }),
    )

    try {
      collection.startSyncImmediate()
      await vi.waitFor(() =>
        oracleAssertion('existing comparison at 4726', () =>
          expect(adapter.loadResumeSnapshotCalls.length).toBeGreaterThan(0),
        ),
      )
      await collection.utils.forceReloadSubset!({})

      oracleAssertion('existing comparison at 4730', () =>
        expect(adapter.loadResumeSnapshotCalls[0]?.includeRows).toBe(false),
      )
      expectOnDemandEvidenceLaw({
        status,
        route: `forceReloadSubset`,
        // This local-only route reads startup evidence but does not expose
        // baseline hydration. Do not claim a baseline observation here.
        baselineVisible: `not-observed`,
        onDemandVisible: collection.has(`on-demand`),
      })
    } finally {
      await collection.cleanup()
    }
  }

  oracleProperty({
    id: `persistence.on-demand-evidence-force-reload`,
    law: {
      statement: `Force-reloaded on-demand rows stay visible whatever the persisted key-set evidence status at startup.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The three persisted key-set evidence statuses through forceReloadSubset.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: onDemandForceReloadStatuses,
    label: (history) =>
      `keeps force reload rows independent from ${history.status} startup evidence`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runOnDemandForceReloadEvidence(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  let indexRun = 0
  const crossedLeadershipIndexHistory = fc.record({
    tabCount: fc.integer({ min: 2, max: 4 }),
    indexCount: fc.integer({ min: 1, max: 2 }),
    direction: fc.constantFrom(-1, 1),
  })
  const runCrossedLeadershipIndexHistory = async ({
    tabCount,
    indexCount,
    direction,
  }: {
    tabCount: number
    indexCount: number
    direction: number
  }) => {
    const run = ++indexRun
    const allTabsAtLocalIndex = createDeferred()
    let tabsAtLocalIndex = 0
    const tabs = Array.from({ length: tabCount }, () => {
      const adapter = createRecordingAdapter()
      let hydrationScopeActive = false
      let localIndexCalls = 0
      const remoteScopeObservations: Array<boolean> = []
      const publicEnsureIndex = adapter.ensureIndex.bind(adapter)
      const scopedAdapter: PersistenceAdapter = {
        ...adapter,
        ensureIndex: async (...args) => {
          localIndexCalls++
          if (localIndexCalls === 1) {
            tabsAtLocalIndex++
            if (tabsAtLocalIndex === tabCount) {
              allTabsAtLocalIndex.resolve()
            }
            await allTabsAtLocalIndex.promise
          }
          await publicEnsureIndex(...args)
        },
      }
      adapter.runInHydrationScope = async (task) => {
        hydrationScopeActive = true
        try {
          return await task(scopedAdapter)
        } finally {
          hydrationScopeActive = false
        }
      }
      adapter.ensureIndex = async (...args) => {
        remoteScopeObservations.push(hydrationScopeActive)
        await publicEnsureIndex(...args)
      }
      return { adapter, remoteScopeObservations }
    })

    const collections = tabs.map((tab, index) => {
      const remoteIndex = (index + direction + tabCount) % tabCount
      const coordinator = createCoordinatorHarness()
      coordinator.isLeader = () => false
      coordinator.requestEnsurePersistedIndex = (
        collectionId,
        signature,
        spec,
      ) =>
        tabs[remoteIndex]!.adapter.ensureIndex(
          { kind: `eager`, collectionId: collectionId },
          signature,
          spec,
        )
      const collection = createCollection(
        persistedCollectionOptions<Todo, string>({
          id: `generated-crossed-${run}-${index}`,
          getKey: (item) => item.id,
          defaultIndexType: BasicIndex,
          sync: {
            sync: ({ markReady }) => {
              markReady()
            },
          },
          persistence: { adapter: tab.adapter, coordinator },
        }),
      )
      for (let indexOrdinal = 0; indexOrdinal < indexCount; indexOrdinal++) {
        collection.createIndex(
          indexOrdinal % 2 === 0 ? (row) => row.title : (row) => row.id,
          { name: `idx-${indexOrdinal}` },
        )
      }
      return collection
    })

    try {
      await Promise.all(collections.map((collection) => collection.preload()))
      for (const tab of tabs) {
        oracleAssertion('existing comparison at 4854', () =>
          expect(tab.remoteScopeObservations).toEqual(
            Array.from({ length: indexCount }, () => false),
          ),
        )
      }
    } finally {
      await Promise.all(collections.map((collection) => collection.cleanup()))
    }
  }
  registerExistingPersistenceProperty(
    `persistence.crossed-leadership-index`,
    crossedLeadershipIndexHistory,
    8,
    [1868],
    runCrossedLeadershipIndexHistory,
  )

  // Focused R7 causal-replay witness: after hydration releases its buffer, the
  // source receipt must replay without awaiting the persisting operation whose
  // callback is itself awaiting that receipt. Persistence reach, both public
  // settlements, and the final source row expose the otherwise hidden cycle.
  async function runBufferedReceiptCausalReplay(
    scopeMode: (typeof hydrationScopeModes)[number],
  ): Promise<void> {
    const adapter = createRecordingAdapter()
    const hydrateLoadEntered = createDeferred()
    const allowHydrateLoad = createDeferred()
    let gateHydrationLoad = true
    const replayState = { persisted: false }

    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      if (args[1]?.includeRows === true && gateHydrationLoad) {
        gateHydrationLoad = false
        hydrateLoadEntered.resolve()
        await allowHydrateLoad.promise
      }
      return loadResumeSnapshot(...args)
    }
    const applyCommittedTx = adapter.applyCommittedTx
    adapter.applyCommittedTx = async (...args) => {
      replayState.persisted = true
      await applyCommittedTx(...args)
    }
    const routing = configureHydrationScope(adapter, scopeMode)
    const accepted = createDeferred()
    const releaseMutation = createDeferred()

    let remoteBegin: (() => void) | undefined
    let remoteWrite:
      ((message: { type: `update`; value: Todo }) => void) | undefined
    let remoteCommit: (() => true | Promise<void>) | undefined
    const sourceReady = createDeferred()
    const bufferedCommitReturned = createDeferred<{
      receipt: Promise<void>
    }>()

    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `sync-present-buffered-causal-replay`,
        getKey: (item) => item.id,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            remoteBegin = begin
            remoteWrite = write as (message: {
              type: `update`
              value: Todo
            }) => void
            remoteCommit = commit
            sourceReady.resolve()
            markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter },
        onInsert: async () => {
          if (!remoteBegin || !remoteWrite || !remoteCommit) {
            throw new Error(`source sync is not ready`)
          }
          remoteBegin()
          remoteWrite({
            type: `update`,
            value: { id: `source-row`, title: `Buffered during hydrate` },
          })
          const applied = remoteCommit()
          if (applied === true) {
            throw new Error(`source commit was not buffered during hydration`)
          }
          bufferedCommitReturned.resolve({ receipt: applied })
          // The handler waits for acceptance; the row becomes visible when
          // this mutation settles.
          await whenSyncAccepted(applied)
          accepted.resolve()
          await releaseMutation.promise
        },
      }),
    )

    const preload = Promise.resolve(collection.preload())
    void preload.catch(() => undefined)
    let mutationPersisted: Promise<unknown> | undefined
    let bufferedReceipt: Promise<void> | undefined
    let hasPrimaryFailure = false

    try {
      await atPersistedOracleCheckpoint(
        hydrateLoadEntered.promise,
        `buffered causal replay hydration entered`,
      )
      await atPersistedOracleCheckpoint(
        sourceReady.promise,
        `buffered causal replay source ready`,
      )

      const mutation = collection.insert({ id: `local`, title: `Pending` })
      mutationPersisted = mutation.when(`settled`)
      void mutationPersisted.catch(() => undefined)
      const bufferedCommit = await atPersistedOracleCheckpoint(
        bufferedCommitReturned.promise,
        `buffered causal replay commit returned`,
      )
      bufferedReceipt = bufferedCommit.receipt
      void bufferedReceipt.catch(() => undefined)

      allowHydrateLoad.resolve()

      await atPersistedOracleCheckpoint(
        accepted.promise,
        `source accepted before optimistic publication`,
      )
      oracleAssertion('existing comparison at 4980', () =>
        expect(routing?.violations() ?? []).toEqual([]),
      )
      const appliedState = observeSettlement(bufferedReceipt)
      await flushAsyncWork()
      oracleAssertion('existing comparison at 4983', () =>
        expect(appliedState.read()).toEqual({ status: `pending` }),
      )
      oracleAssertion('existing comparison at 4984', () =>
        expect(adapter.rows.get(`source-row`)).toEqual({
          id: `source-row`,
          title: `Buffered during hydrate`,
        }),
      )
      oracleAssertion('existing comparison at 4988', () =>
        expect(collection.get(`source-row`)).toBeUndefined(),
      )
      releaseMutation.resolve()
      // The replay is accepted and stored while the mutation persists; its
      // receipt resolves when the mutation settles and the row publishes.
      const causalMutationPersisted = mutationPersisted
      const causalBufferedReceipt = bufferedReceipt
      await oracleAssertion('existing comparison at 4992', () =>
        expect(
          atPersistedOracleCheckpoint(
            causalMutationPersisted,
            `buffered causal replay mutation persisted`,
          ),
        ).resolves.toBeDefined(),
      )
      oracleAssertion('existing comparison at 4998', () =>
        expect(replayState.persisted).toBe(true),
      )
      await oracleAssertion('existing comparison at 4999', () =>
        expect(
          atPersistedOracleCheckpoint(
            causalBufferedReceipt,
            `buffered causal replay source receipt`,
          ),
        ).resolves.toBeUndefined(),
      )
      await oracleAssertion('existing comparison at 5005', () =>
        expect(
          atPersistedOracleCheckpoint(
            preload,
            `buffered causal replay preload settled`,
          ),
        ).resolves.toBeUndefined(),
      )
      oracleAssertion('existing comparison at 5011', () =>
        expect(stripVirtualProps(collection.get(`source-row`))).toEqual({
          id: `source-row`,
          title: `Buffered during hydrate`,
        }),
      )
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      allowHydrateLoad.resolve()
      releaseMutation.resolve()
      await cleanupPersistedOracle(
        [() => collection.cleanup()],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.buffered-receipt-causal-replay`,
    law: {
      statement: `After hydration releases its buffer, a buffered source receipt replays without awaiting the persisting operation whose callback awaits that receipt, and both public settlements and the final source row follow.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The three hydration scope modes over the recording adapter.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: hydrationScopeModes,
    label: (scopeMode) =>
      `replays a buffered source receipt without blocking its persisting predecessor (${scopeMode} scope)`,
    resolve: (scopeMode) => ({ scopeMode }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runBufferedReceiptCausalReplay(plan.scopeMode),
      ),
    check: forwardAssertionJudgment,
  })

  // # Do persisted reads preserve sync history, and do reserved commits survive them?
  //
  // Law 1 (persisted-baseline precedence, maintainer decision on #2036):
  // persisted rows are an older baseline for newer sync-adapter changes, and
  // an internal read never revokes an accepted sync transaction. Every
  // history must reach the independent final rows, row metadata, and cursor
  // below, and a persistence read must observe the durable rows after exactly
  // the source steps whose durable writes completed before it.
  //
  // Law 2 (reserved commits): a persisted hydration that would start while a
  // reserved sync transaction is open waits until that transaction ends, and
  // the commit is accepted. Authority: SyncPersistenceCapabilityV1
  // `reserveCommitTurn` (packages/db/src/types.ts), widened by maintainer
  // decision on #2226 to every persisted hydration. Maintainer decisions on
  // #2226 also fix its edges:
  // - While a hydration waits, readers keep the rows from before it began.
  //   A hydration that already began when the reservation opened continues;
  //   the transaction straddles it.
  // - A notice that waited may be retried as gap recovery, because the
  //   reserved commit lands first and takes the next stream position. A tab
  //   asks the leader only to fill a gap it has not already filled, and
  //   sends no added upstream request. Each reservation a notice waited for
  //   can open one gap, so the oracle allows one more pullSince request per
  //   wait (maintainer decision on PR #2265).
  // - A source that stops for good abandons its reserved transaction; waiting
  //   hydrations then proceed and the abandoned writes never apply.
  // - A peer change that starts no hydration is not delayed. A load aborted
  //   while it waits settles before the commit. Cleanup while a hydration
  //   waits settles and reads nothing more. A pre-reset commit never publishes
  //   its own rows. A source that awaits its own baseline hydration inside its
  //   reservation is rejected at once rather than waiting on itself.
  //
  // History grammar. A held earlier durable write ("gate") queues the route,
  // the hydration that a cell exercises:
  // - `subset`, `complete subset`: on-demand demand;
  // - `routed subset`: a follower's demand, which the owner serves by
  //   committing a row, broadcasting it, then replying;
  // - `source baseline`: the source's own `hydrateBaseline` request;
  // - `collection-reset`, `full-reload`, `seq-gap`, `seq-gap pull`,
  //   `seq-gap deltas`: peer notices (`seq-gap pull` recovers through a
  //   pullSince full reload; `seq-gap deltas` through pullSince deltas, a
  //   targeted row change and then a delta too large to apply in place,
  //   which reloads partway through the recovery);
  // - `targeted`: a peer change for a key that is not public, which starts
  //   no hydration.
  // The commit timing places the first sync transaction against the route:
  // - `after read`: it begins after the read is published;
  // - `queued`: it begins and commits while the read waits;
  // - `open before admission`: it begins and reserves before the route's
  //   subset load is admitted, so the load waits in the wrapper's admission
  //   path. Whether the reservation commits or is abandoned, the load runs
  //   after it ends (maintainer decision on PR #2265);
  // - `unreserved across pullSince`: it begins without reserving before a
  //   gap notice and commits while recovery waits for pullSince. Recovery
  //   is a hydration cycle only from the point where it will change rows, so
  //   the commit is accepted (maintainer decision on PR #2265);
  // - `open during pullSince`: it begins and reserves while recovery waits
  //   for pullSince, before recovery's cycle begins, so recovery waits for
  //   its commit and asks the leader again;
  // - `open across mutex turn`: it begins and reserves while the read waits
  //   behind the gate, before the read's turn;
  // - `open across scope entry`: it reserves after the read's turn began and
  //   its hydration scope was entered, as a shared scheduler can hold it;
  // - `open during the read`: it reserves while the route's first persisted
  //   read is in progress, so the transaction straddles the hydration (for an
  //   eager reset, after its truncate published);
  // - `open in the first publication`: it reserves from the route's first
  //   public change, through a microtask, as a source reacting to it would;
  //   for an eager reset that lands between its truncate and its reload;
  // - `open across startup`: the source begins and reserves inside its sync
  //   function, before startup has settled.
  // The ending says how the reserved transaction ends: it `commits`, is
  // `abandoned` (committed with an aborted signal), meets `cleanup` of the
  // Collection, or the route's demand is aborted while it waits (`demand
  // aborted). Cleanup during pullSince crosses both reply orders. A reply
  // delivered after cleanup cannot start a read from the retired sync run.
  // With `source awaits own baseline` the source also awaits
  // `hydrateBaseline` inside its reservation. A follow-up delivers, while
  // the route waits, a peer reset and then a pre-reset peer commit whose row
  // the reset superseded. After an aborted demand, the follow-up
  // `peer change after the abort` delivers a peer's targeted change while the aborted
  // load still waits for its turn. No live demand covers that row, so it
  // stays out of the Collection and nothing reads for it. For a follower's
  // routed subset, `owner replies, then the source reserves again` releases
  // the owner's held reply while the owner's broadcast waits for the
  // reservation. The source commits a few microtasks later and reserves an
  // empty second transaction a few microtasks after that, as a source that
  // reacts through promise continuations does. The follower can then find no
  // reservation open while the broadcast still waits, and the second
  // reservation defers the broadcast again. Law 7 still requires the load to
  // settle after the owner's row is public. The delays range over 0 to 8 and
  // 0 to 12 microtasks. A late second reservation holds the broadcast twice,
  // so it may ask the leader twice.
  //
  // Three registrations share this one driver and model: the row-algebra
  // cross (every operation and truncate replay; committed endings; the
  // original routes and timings), the reservation cross (every route, timing,
  // ending, and follow-up, with one insert and no truncate replay), and the
  // follower window (the second-reservation delays above). The
  // controlled coordinator does not prove host delivery; the Browser-host
  // receiving witness is the multi-tab Electric oracle.
  type PersistedReadRoute =
    | `subset`
    | `complete subset`
    | `routed subset`
    | `source baseline`
    | `collection-reset`
    | `full-reload`
    | `seq-gap`
    | `seq-gap pull`
    | `seq-gap deltas`
    | `targeted`
  type PersistedReadTiming =
    | `after read`
    | `queued`
    | `open before admission`
    | `unreserved across pullSince`
    | `open during pullSince`
    | `open across mutex turn`
    | `open across scope entry`
    | `open during the read`
    | `open in the first publication`
    | `open across startup`
  type PersistedReadEnding =
    | `commits`
    | `abandoned`
    | `cleanup`
    | `demand aborted`
    | `source awaits own baseline`
  type PersistedReadHistory = {
    syncMode: `eager` | `on-demand`
    route: PersistedReadRoute
    operation: `insert` | `update` | `delete`
    truncateReplay: `none` | `before` | `after`
    commitTiming: PersistedReadTiming
    ending: PersistedReadEnding
    pullReplyAfterCleanup?: true
    // For `owner replies, then the source reserves again`: the microtasks
    // the source takes after the owner replies to commit its reservation,
    // then to reserve a second transaction.
    reReserveDelays?: readonly [number, number]
    followUp:
      | `none`
      | `reset then pre-reset commit`
      | `reset, re-reserve, then pre-reset commit`
      | `retired-storage reset`
      | `peer change after the abort`
      | `owner replies, then the source reserves again`
  }
  type PersistedReadReach =
    | `route performed a persisted read`
    | `reservation opened while the read was pending`
    | `reservation opened before the route was admitted`
    | `unreserved transaction committed while recovery waited for pullSince`
    | `reservation opened while recovery waited for pullSince`
    | `peer reply released after the sync run cleaned up`
    | `reservation opened while a read was in progress`
    | `reservation opened in the route's first publication`
    | `reservation opened before startup settled`
    | `peer change announced while reserved`
    | `reset and pre-reset commit announced while waiting`
    | `retired-storage reset announced while reserved`
    | `peer change announced after the demand aborted`
    | `source reserved again after the owner replied`

  // The rows of the persisted-reads histories. Each history gets fresh
  // objects, so no history can observe another's.
  const createPersistedReadRows = () => {
    const storedRow = { id: `shared`, title: `persisted`, detail: `old` }
    const storedOnly = { id: `stored-only`, title: `removed by truncate` }
    const gateRow = { id: `gate`, title: `earlier sync transaction` }
    const networkRow = { id: `shared`, title: `network`, detail: `new` }
    const replacementRow = { id: `replacement`, title: `truncate replay` }
    const peerRow = { id: `peer`, title: `peer change` }
    const remoteRow = { id: `remote`, title: `owner` }
    const supersededRow = { id: `superseded`, title: `before the reset` }
    return {
      storedRow,
      storedOnly,
      gateRow,
      networkRow,
      replacementRow,
      peerRow,
      remoteRow,
      supersededRow,
    }
  }
  type PersistedReadRows = ReturnType<typeof createPersistedReadRows>

  // Independent model. It reads only the history and its input rows,
  // never an observation from production, so it can be reviewed and
  // calibrated apart from the driver.
  const expectedPersistedReadOutcome = (
    history: PersistedReadHistory,
    fixtureRows: PersistedReadRows,
  ) => {
    const {
      syncMode,
      route,
      operation,
      truncateReplay,
      commitTiming,
      ending,
      followUp,
    } = history
    const {
      storedRow,
      storedOnly,
      gateRow,
      networkRow,
      replacementRow,
      peerRow,
      remoteRow,
    } = fixtureRows
    const waits =
      commitTiming === `open before admission` ||
      commitTiming === `open during pullSince` ||
      commitTiming === `open across mutex turn` ||
      commitTiming === `open across scope entry`
    // The transaction straddles a hydration that already began.
    const straddles =
      commitTiming === `open during the read` ||
      commitTiming === `open in the first publication`
    const reserves =
      waits || straddles || commitTiming === `open across startup`
    // Gap recovery is a hydration cycle only from the point where it will
    // change rows (maintainer decision on PR #2265). With pullSince that is
    // after the leader answers, before recovery enters its hydration scope,
    // so a reservation that opens at scope entry straddles the recovery.
    // Without pullSince it is the reload inside the scope, so such a
    // reservation comes first and the recovery waits. Every other route
    // begins its hydration inside the scope.
    const recoveryStraddles =
      commitTiming === `open across scope entry` &&
      (route === `seq-gap pull` || route === `seq-gap deltas`)
    // A peer reset abandons a reserved transaction that opened before the
    // reset's hydration began: the route reset when the reservation opened
    // before its turn, or a follow-up reset delivered while the reservation
    // is open (maintainer decision on PR #2265). Its commit rejects, its
    // first step applies nothing, and the reset runs without waiting.
    const resetAbandons =
      waits &&
      (route === `collection-reset` ||
        followUp === `reset then pre-reset commit` ||
        followUp === `reset, re-reserve, then pre-reset commit`)
    const hydrationWaits = waits && !recoveryStraddles && !resetAbandons
    const hydrationStraddles = straddles || recoveryStraddles || resetAbandons
    const noticeWaited = waits && !recoveryStraddles
    const sourceSteps =
      truncateReplay === `none`
        ? [`network`]
        : truncateReplay === `before`
          ? [`replacement`, `network`]
          : [`network`, `replacement`]
    const demandRoute =
      route === `subset` ||
      route === `complete subset` ||
      route === `routed subset`
    const noDemandRead =
      syncMode === `on-demand` && !demandRoute && route !== `source baseline`
    // Rows the route adds durably. The owner's row for a routed subset lands
    // after the follower's own read, so reads never see it.
    const routeRows =
      route === `targeted` ||
      route === `seq-gap deltas` ||
      followUp === `peer change after the abort`
        ? [peerRow]
        : route === `routed subset`
          ? [remoteRow]
          : []
    const lateRowIds = new Set(route === `routed subset` ? [remoteRow.id] : [])
    const readBaselineRows = [
      storedRow,
      storedOnly,
      gateRow,
      ...routeRows,
    ].filter((row) => !lateRowIds.has(row.id))
    // Steps that apply: an abandoned reservation applies none of its writes.
    const firstStepAbandoned = ending === `abandoned` || resetAbandons
    const appliedSteps = firstStepAbandoned ? sourceSteps.slice(1) : sourceSteps
    const abandonedStep = firstStepAbandoned ? sourceSteps[0] : undefined

    // Independent snapshot algebra over the source steps that apply, in
    // order. A replacement discards every earlier row and leaves only its
    // own; a network step writes or deletes the shared key. An abandoned step
    // applies nothing. Complete row values and explicit metadata avoid the
    // separate partial-update contract. Source steps are input history, never
    // observations from production.
    const baselineRows = [storedRow, storedOnly, gateRow, ...routeRows]
    const foldSteps = (initialRows: Array<Todo>) => {
      const rows = new Map<string, Todo>(
        initialRows.map((row) => [row.id, row]),
      )
      for (const step of appliedSteps) {
        if (step === `replacement`) {
          rows.clear()
          rows.set(replacementRow.id, replacementRow)
        } else if (operation === `delete`) rows.delete(`shared`)
        else rows.set(networkRow.id, networkRow)
      }
      return [...rows.values()]
    }
    let durableSharedMetadata: unknown = { owner: `persisted` }
    let expectedCursor = `persisted` as string
    for (const step of appliedSteps) {
      durableSharedMetadata =
        step === `replacement` || operation === `delete`
          ? undefined
          : { owner: `network` }
      expectedCursor = step
    }
    const expectedRows = foldSteps(baselineRows)
    // On-demand without demand exposes the source's own rows, folded from its
    // earlier row; an aborted demand loads nothing. Every other route exposes
    // the durable rows. Uncertified on-demand cache rows stay quarantined
    // after a baseline hydration (electric.ts: "loaded only through fresh
    // subset snapshots").
    const exposesSourceRowsOnly =
      noDemandRead || route === `source baseline` || ending === `demand aborted`
    const expectedPublicRows = exposesSourceRowsOnly
      ? foldSteps([gateRow])
      : expectedRows
    // The persisted shared metadata is public only where the durable rows are.
    const sharedMetadata = {
      public:
        exposesSourceRowsOnly && appliedSteps.length === 0
          ? undefined
          : durableSharedMetadata,
      durable: durableSharedMetadata,
    }
    const replacementMetadata = appliedSteps.includes(`replacement`)
      ? { owner: `replacement` }
      : undefined
    const readsSomething =
      !noDemandRead &&
      route !== `targeted` &&
      route !== `source baseline` &&
      ending !== `demand aborted`
    // A routed subset reads its local rows, then rereads to admit the
    // owner's row; a reset follow-up reloads, and so does the fenced
    // pre-reset notice. Those reloads read only active demand: an eager
    // Collection's baseline, or a subset whose demand was not aborted. An
    // aborted demand loads no rows.
    const expectedReadCount =
      (!readsSomething ? 0 : route === `routed subset` ? 2 : 1) +
      ((followUp === `reset then pre-reset commit` ||
        followUp === `reset, re-reserve, then pre-reset commit`) &&
      (syncMode === `eager` || readsSomething)
        ? 2
        : 0)
    const applyDurableEvent = (rows: Map<string, Todo>, event: string) => {
      if (event === `replacement`) {
        rows.clear()
        rows.set(replacementRow.id, replacementRow)
      } else if (event === `network`) {
        if (operation === `delete`) rows.delete(`shared`)
        else rows.set(networkRow.id, networkRow)
      } else if (event === `owner commit`) rows.set(remoteRow.id, remoteRow)
    }
    // The first step committed before the route's reads inside startup. A
    // commit made while gap recovery waits for pullSince is accepted, but its
    // durable write waits behind recovery's apply-mutex turn, so recovery's
    // reads still come first.
    const startupStepCommitted =
      commitTiming === `open across startup` && abandonedStep === undefined
    const noWaitPullSinceCalls =
      route === `seq-gap pull` || route === `seq-gap deltas` ? 1 : 0
    // A route notice waits in the waiting timings; a follower's owner notice
    // arrives during a straddled reservation and waits there. A tab asks the
    // leader only to fill a new gap, and each reservation a notice waited
    // for can open one, so the bound is one request per wait; nothing else
    // opens a gap. A second reservation can hold the owner's notice again.
    const waitedNotices =
      (noticeWaited &&
        (route === `full-reload` ||
          route === `seq-gap pull` ||
          route === `seq-gap deltas`)) ||
      (straddles && route === `routed subset`)
        ? followUp === `owner replies, then the source reserves again`
          ? 2
          : 1
        : 0
    const expectedSourceLoads =
      route === `subset` ||
      route === `complete subset` ||
      route === `routed subset`
        ? ending === `demand aborted`
          ? 0
          : 1
        : route === `seq-gap` && syncMode === `eager`
          ? 1
          : 0
    const metadataKeys = [`shared`, `stored-only`, `gate`, `replacement`]
    const expectedMetadata = (side: `public` | `durable`) =>
      metadataKeys.map((key) =>
        key === `shared`
          ? sharedMetadata[side]
          : key === `replacement`
            ? replacementMetadata
            : undefined,
      )
    return {
      waits,
      straddles,
      reserves,
      hydrationWaits,
      resetAbandons,
      hydrationStraddles,
      sourceSteps,
      demandRoute,
      readBaselineRows,
      appliedSteps,
      expectedRows,
      exposesSourceRowsOnly,
      expectedPublicRows,
      expectedCursor,
      expectedReadCount,
      applyDurableEvent,
      startupStepCommitted,
      noWaitPullSinceCalls,
      waitedNotices,
      expectedSourceLoads,
      metadataKeys,
      expectedMetadata,
    }
  }

  const runPersistedReadHistory = async (
    history: PersistedReadHistory,
    teardownProbe?: {
      failure: Error
      beforeTeardown: (pullReleased: boolean) => void
    },
  ) => {
    const { syncMode, route, operation, commitTiming, ending, followUp } =
      history
    const fixtureRows = createPersistedReadRows()
    const {
      storedRow,
      storedOnly,
      gateRow,
      networkRow,
      replacementRow,
      peerRow,
      remoteRow,
      supersededRow,
    } = fixtureRows
    const {
      waits,
      reserves,
      hydrationWaits,
      resetAbandons,
      hydrationStraddles,
      sourceSteps,
      demandRoute,
      readBaselineRows,
      appliedSteps,
      expectedRows,
      exposesSourceRowsOnly,
      expectedPublicRows,
      expectedCursor,
      expectedReadCount,
      applyDurableEvent,
      startupStepCommitted,
      noWaitPullSinceCalls,
      waitedNotices,
      expectedSourceLoads,
      metadataKeys,
      expectedMetadata,
    } = expectedPersistedReadOutcome(history, fixtureRows)
    const adapter = createRecordingAdapter([
      { ...storedRow },
      { ...storedOnly },
    ])
    adapter.rowMetadata.set(`shared`, { owner: `persisted` })
    adapter.collectionMetadata.set(`cursor`, `persisted`)
    const coordinator = createFailStopCoordinatorHarness(
      `persisted-read-precedence`,
    )
    const persistenceEntered = createEventGate()
    const releasePersistence = createEventGate()
    const readApplied = createEventGate()
    const trace: Array<string> = []
    // Every adapter call advances this counter. The quiescence checkpoint
    // reads it; it is driver evidence, not part of the model.
    let adapterCalls = 0
    const applyCommittedTx = adapter.applyCommittedTx.bind(adapter)
    adapter.applyCommittedTx = async (...args) => {
      adapterCalls++
      if (args[1].mutations.some(({ key }) => key === `gate`)) {
        persistenceEntered.resolve()
        await releasePersistence.promise
      }
      await applyCommittedTx(...args)
      // Record durable completion, including a delete or truncate. A rejected
      // adapter write must never appear as a completed source obligation.
      if (args[1].truncate) trace.push(`replacement`)
      else if (args[1].mutations.some(({ key }) => key === `shared`)) {
        trace.push(`network`)
      }
    }
    // The fixture leader allocates each commit the next durable position,
    // after every commit already stored, including the peer commits that
    // notices announce. A Browser leader does the same
    // (`nextPersistedTxIfLeader`), so two commits never share a position.
    const leaderPosition = { seq: 0, rowVersion: 0 }
    const advanceLeaderPosition = (seq: number, rowVersion: number) => {
      leaderPosition.seq = Math.max(leaderPosition.seq, seq)
      leaderPosition.rowVersion = Math.max(
        leaderPosition.rowVersion,
        rowVersion,
      )
    }
    const nextPeerPosition = () => {
      advanceLeaderPosition(
        leaderPosition.seq + 1,
        leaderPosition.rowVersion + 1,
      )
      return { seq: leaderPosition.seq, rowVersion: leaderPosition.rowVersion }
    }
    // A peer commit stored durably at the next position, then announced.
    const peerCommit = async (row: Todo, txId: string) => {
      const position = nextPeerPosition()
      await applyCommittedTx(
        { kind: `eager`, collectionId: `persisted-read-precedence` },
        {
          txId,
          term: 1,
          seq: position.seq,
          rowVersion: position.rowVersion,
          mutations: [{ type: `insert`, key: row.id, value: row }],
        } as never,
      )
      if (row.id === remoteRow.id) trace.push(`owner commit`)
      coordinator.emit({
        type: `tx:committed`,
        term: 1,
        seq: position.seq,
        txId,
        latestRowVersion: position.rowVersion,
        requiresFullReload: false,
        changedRows: [{ key: row.id, value: row }],
        deletedKeys: [],
      })
    }
    // Every route but `seq-gap` has a leader that answers pullSince with a
    // full reload.
    let pullSinceCalls = 0
    // Holds the next pullSince request open for the pullSince timings.
    let pullSinceHold:
      | {
          entered: ReturnType<typeof createEventGate>
          release: ReturnType<typeof createEventGate>
        }
      | undefined =
      commitTiming === `unreserved across pullSince` ||
      commitTiming === `open during pullSince`
        ? { entered: createEventGate(), release: createEventGate() }
        : undefined
    const pullHold = pullSinceHold
    let pullReplyReleased = false
    if (pullHold) {
      const release = pullHold.release.resolve
      pullHold.release.resolve = () => {
        pullReplyReleased = true
        release()
      }
    }
    coordinator.pullSince =
      route === `seq-gap`
        ? undefined
        : async () => {
            pullSinceCalls++
            const hold = pullSinceHold
            pullSinceHold = undefined
            if (hold) {
              hold.entered.resolve()
              await hold.release.promise
            }
            if (route === `seq-gap deltas`) {
              // A targeted delta for the row the peer stored at the skipped
              // position, then a delta past the targeted-invalidation limit.
              const bulkKeys = Array.from(
                { length: 129 },
                (_, index) => `absent-${index}`,
              )
              return Promise.resolve({
                type: `rpc:pullSince:res`,
                rpcId: `gap-deltas`,
                ok: true,
                latestTerm: 1,
                latestSeq: leaderPosition.seq,
                latestRowVersion: leaderPosition.rowVersion,
                requiresFullReload: false,
                changedKeys: [peerRow.id],
                deletedKeys: bulkKeys,
                deltas: [
                  {
                    txId: `gap-delta-row`,
                    latestRowVersion: leaderPosition.rowVersion - 1,
                    changedRows: [{ key: peerRow.id, value: peerRow }],
                    deletedKeys: [],
                  },
                  {
                    txId: `gap-delta-bulk`,
                    latestRowVersion: leaderPosition.rowVersion,
                    changedRows: [],
                    deletedKeys: bulkKeys,
                  },
                ],
              } as never)
            }
            return Promise.resolve({
              type: `rpc:pullSince:res`,
              rpcId: `gap-pull`,
              ok: true,
              latestTerm: 1,
              latestSeq: leaderPosition.seq,
              latestRowVersion: leaderPosition.rowVersion,
              requiresFullReload: true,
            })
          }
    // Upstream requests: direct source loads and remote-subset ensures,
    // which owned demand, a follower's routed demand, and recovery's refetch
    // go through. A follower's owner commits its row, broadcasts, then
    // replies, as law 7 assumes.
    let sourceLoads = 0
    if (route === `routed subset`) coordinator.isLeader = () => false
    const requestEnsureRemoteSubset =
      coordinator.requestEnsureRemoteSubset.bind(coordinator)
    let ownerCommitted = false
    const ownerReply = createEventGate()
    if (followUp !== `owner replies, then the source reserves again`) {
      ownerReply.resolve()
    }
    coordinator.requestEnsureRemoteSubset = async (...args) => {
      sourceLoads++
      if (route === `routed subset` && !ownerCommitted) {
        ownerCommitted = true
        await peerCommit(remoteRow, `owner-commit`)
        await ownerReply.promise
        return
      }
      return requestEnsureRemoteSubset(...args)
    }
    coordinator.requestApplyCommittedTx = async (id, tx) => {
      const positioned = {
        ...tx,
        seq: Math.max(tx.seq, leaderPosition.seq + 1),
        rowVersion: Math.max(tx.rowVersion, leaderPosition.rowVersion + 1),
      }
      advanceLeaderPosition(positioned.seq, positioned.rowVersion)
      await adapter.applyCommittedTx(
        { kind: `eager`, collectionId: id },
        positioned,
      )
      return {
        type: `rpc:applyCommittedTx:res`,
        rpcId: tx.txId,
        ok: true,
        term: positioned.term,
        seq: positioned.seq,
        latestRowVersion: positioned.rowVersion,
      }
    }
    // Reads. A reserved sync transaction is open between its reservation and
    // its end. A read that starts in that window, outside a straddled
    // hydration, belongs to a hydration that did not wait. Every adapter read
    // method is recorded. When armed, the first read after the route was
    // admitted is held, so a reservation can open while it is in progress.
    let reservationOpen = false
    let routeAdmitted = false
    let cleanupStarted = false
    const routeReads: Array<string> = []
    const readsDuringReservation: Array<string> = []
    const readsAfterCleanup: Array<string> = []
    const startupOrder: Array<string> = []
    let heldRead:
      | {
          entered: ReturnType<typeof createEventGate>
          release: ReturnType<typeof createEventGate>
        }
      | undefined
    const recordRead = async (method: string) => {
      adapterCalls++
      if (!routeAdmitted) startupOrder.push(`startup read`)
      if (routeAdmitted) routeReads.push(method)
      if (reservationOpen) readsDuringReservation.push(method)
      if (cleanupStarted) readsAfterCleanup.push(method)
      const hold = routeAdmitted ? heldRead : undefined
      if (hold) {
        heldRead = undefined
        hold.entered.resolve()
        await hold.release.promise
      }
    }
    const loadSubset = adapter.loadSubset.bind(adapter)
    const readRows: Array<Array<Record<string, unknown>>> = []
    adapter.loadSubset = async (...args) => {
      await recordRead(`loadSubset`)
      const rows = await loadSubset(...args)
      readRows.push(rows.map(({ value }) => ({ ...value })))
      trace.push(`persisted read`)
      return rows
    }
    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      await recordRead(`loadResumeSnapshot`)
      return loadResumeSnapshot(...args)
    }
    // The recording adapter defines every optional read method.
    const loadCollectionMetadata = adapter.loadCollectionMetadata!.bind(adapter)
    adapter.loadCollectionMetadata = async (...args) => {
      await recordRead(`loadCollectionMetadata`)
      return loadCollectionMetadata(...args)
    }
    const scanRows = adapter.scanRows!.bind(adapter)
    adapter.scanRows = async (...args) => {
      await recordRead(`scanRows`)
      return scanRows(...args)
    }
    let sourceParams!: TodoSyncParams
    const writeSourceStep = (step: (typeof sourceSteps)[number]) => {
      if (step === `replacement`) {
        sourceParams.truncate()
        sourceParams.write({ type: `insert`, value: { ...replacementRow } })
        sourceParams.metadata!.row.set(`replacement`, { owner: `replacement` })
      } else if (operation === `delete`) {
        sourceParams.write({ type: `delete`, key: `shared` })
      } else {
        sourceParams.write({ type: operation, value: { ...networkRow } })
        sourceParams.metadata!.row.set(`shared`, { owner: `network` })
      }
      sourceParams.metadata!.collection.set(`cursor`, step)
    }
    const requiredReadStates: ReadonlyArray<PersistedReadReach> = [
      ...(ending === `cleanup` ||
      ((route === `targeted` || ending === `demand aborted`) &&
        followUp !== `reset then pre-reset commit` &&
        followUp !== `reset, re-reserve, then pre-reset commit`)
        ? []
        : ([`route performed a persisted read`] as const)),
      ...(waits &&
      commitTiming !== `open before admission` &&
      commitTiming !== `open during pullSince`
        ? ([`reservation opened while the read was pending`] as const)
        : []),
      ...(commitTiming === `open before admission`
        ? ([`reservation opened before the route was admitted`] as const)
        : []),
      ...(commitTiming === `unreserved across pullSince`
        ? ([
            `unreserved transaction committed while recovery waited for pullSince`,
          ] as const)
        : []),
      ...(commitTiming === `open during pullSince`
        ? ([`reservation opened while recovery waited for pullSince`] as const)
        : []),
      ...(history.pullReplyAfterCleanup
        ? ([`peer reply released after the sync run cleaned up`] as const)
        : []),
      ...(commitTiming === `open during the read`
        ? ([`reservation opened while a read was in progress`] as const)
        : []),
      ...(commitTiming === `open in the first publication`
        ? ([`reservation opened in the route's first publication`] as const)
        : []),
      ...(commitTiming === `open across startup`
        ? ([`reservation opened before startup settled`] as const)
        : []),
      ...(route === `targeted` && waits
        ? ([`peer change announced while reserved`] as const)
        : []),
      ...((followUp === `reset then pre-reset commit` ||
        followUp === `reset, re-reserve, then pre-reset commit`) &&
      waits
        ? ([`reset and pre-reset commit announced while waiting`] as const)
        : []),
      ...(followUp === `retired-storage reset`
        ? ([`retired-storage reset announced while reserved`] as const)
        : []),
      ...(followUp === `peer change after the abort`
        ? ([`peer change announced after the demand aborted`] as const)
        : []),
      ...(followUp === `owner replies, then the source reserves again`
        ? ([`source reserved again after the owner replied`] as const)
        : []),
    ]
    const reachedReadStates = new Set<PersistedReadReach>()
    const reach = {
      reach: (state: PersistedReadReach) => {
        if (!requiredReadStates.includes(state))
          throw new Error(`undeclared persisted-read premise: ${state}`)
        reachedReadStates.add(state)
      },
      assertReached: () =>
        oracleAssertion(`persisted read premises`, () =>
          expect(
            requiredReadStates.filter((state) => !reachedReadStates.has(state)),
          ).toEqual([]),
        ),
    }
    const beginReservedSourceStep = () => {
      sourceParams.begin()
      sourceParams.metadata!.persistence!.reserveCommitTurn()
      writeSourceStep(sourceSteps[0]!)
      reservationOpen = true
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `persisted-read-precedence`,
        getKey: (row) => row.id,
        syncMode,
        sync: {
          sync: (params) => {
            sourceParams = params
            if (commitTiming === `open across startup`) {
              startupOrder.push(`source entered`)
              beginReservedSourceStep()
              reach.reach(`reservation opened before startup settled`)
            }
            params.markReady()
            return {
              loadSubset: () => {
                sourceLoads++
                return true
              },
            }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const abortDemand = new AbortController()
    const options =
      route === `complete subset`
        ? { signal: abortDemand.signal }
        : { limit: 100, signal: abortDemand.signal }
    // Pending operations and the outcome each one owes.
    const pendingOperations: Array<Promise<unknown>> = []
    const expectedOutcomes: Array<`fulfilled` | `rejected`> = []
    const retainOperation = (
      receipt: unknown,
      expected: `fulfilled` | `rejected` = `fulfilled`,
    ) => {
      const pending = Promise.resolve(receipt)
      void pending.catch(() => undefined)
      pendingOperations.push(pending)
      expectedOutcomes.push(expected)
    }
    const commitSourceTransaction = (
      signal?: AbortSignal,
      expected: `fulfilled` | `rejected` = signal ? `rejected` : `fulfilled`,
    ) => {
      try {
        retainOperation(sourceParams.commit(signal), expected)
      } catch (error) {
        retainOperation(Promise.reject(error), expected)
      }
    }
    const endReservation = () => {
      reservationOpen = false
      if (ending === `abandoned`) {
        const cancelled = new AbortController()
        cancelled.abort()
        commitSourceTransaction(cancelled.signal)
      } else {
        // A reset that abandoned the reservation rejects its commit.
        commitSourceTransaction(
          undefined,
          resetAbandons ? `rejected` : `fulfilled`,
        )
      }
    }
    const published = new Set<string>()
    let hasPrimaryFailure = false
    try {
      await atPersistedOracleCheckpoint(
        collection.stateWhenReady(),
        `precedence collection ready`,
      )
      const startupObservation =
        commitTiming === `open across startup`
          ? {
              readsBeforeSource: startupOrder.indexOf(`source entered`) > 0,
              sourceEnteredLast:
                startupOrder[startupOrder.length - 1] === `source entered`,
            }
          : undefined
      if (commitTiming === `open across startup`) endReservation()
      const subscription = collection.subscribeChanges(
        () => {
          for (const key of collection.keys()) published.add(String(key))
        },
        { includeInitialState: false },
      )
      // The scope callback witnesses publication, not just completion of the
      // adapter's load promise. When armed, it holds one scope after entry
      // and before its task, as a shared logical scheduler can.
      let heldScope:
        | {
            entered: ReturnType<typeof createEventGate>
            release: ReturnType<typeof createEventGate>
          }
        | undefined
      // Set inside the scope hook, so TypeScript cannot narrow it here.
      let readPublished = false as boolean
      adapter.runInHydrationScope = async (task) => {
        const hold = heldScope
        heldScope = undefined
        if (hold) {
          hold.entered.resolve()
          await hold.release.promise
        }
        const result = await task(adapter)
        if (routeAdmitted) {
          readPublished = true
          readApplied.resolve()
        }
        return result
      }
      // Progress checkpoint: wait until three consecutive tasks pass with no
      // adapter call; the bound turns a livelock into a named failure.
      const persistenceQuiesced = async (label: string) => {
        let quietTasks = 0
        for (let task = 0; task < 200 && quietTasks < 3; task++) {
          const callsBefore = adapterCalls
          await flushAsyncWork()
          quietTasks = adapterCalls === callsBefore ? quietTasks + 1 : 0
        }
        if (quietTasks < 3) {
          throw new Error(
            `Persisted oracle checkpoint did not quiesce: ${label}`,
          )
        }
      }
      sourceParams.begin()
      sourceParams.write({ type: `insert`, value: { ...gateRow } })
      retainOperation(sourceParams.commit())
      await atPersistedOracleCheckpoint(
        persistenceEntered.promise,
        `predecessor held`,
      )
      const rowsAtAdmission = new Map(
        Array.from(collection.values(), (row) => [
          row.id,
          stripVirtualProps(row),
        ]),
      )
      if (commitTiming === `unreserved across pullSince`) {
        sourceParams.begin()
        writeSourceStep(sourceSteps[0]!)
      }
      if (commitTiming === `open before admission`) {
        beginReservedSourceStep()
        reach.reach(`reservation opened before the route was admitted`)
      }
      routeAdmitted = true
      let ownBaselineRejection: string | undefined
      let ownerVisibleAtSettlement: boolean | undefined
      if (
        route === `subset` ||
        route === `complete subset` ||
        route === `routed subset`
      ) {
        const load = collection._sync.loadSubset(options)
        retainOperation(
          load,
          ending === `demand aborted` ? `rejected` : `fulfilled`,
        )
        // Law 7 at the load's settlement: a routed load settles only after
        // the owner's broadcast rows are public.
        if (route === `routed subset`) {
          void Promise.resolve(load).then(
            () => {
              ownerVisibleAtSettlement = collection.has(remoteRow.id)
            },
            () => undefined,
          )
        }
      } else if (route === `source baseline`) {
        retainOperation(sourceParams.metadata!.persistence!.hydrateBaseline())
      } else if (route === `collection-reset`) {
        coordinator.emit({
          type: `collection:reset`,
          schemaVersion: 1,
          resetEpoch: 1,
        })
      } else if (route === `full-reload`) {
        const position = nextPeerPosition()
        coordinator.emit({
          type: `tx:committed`,
          term: 1,
          seq: position.seq,
          txId: `remote-reload`,
          latestRowVersion: position.rowVersion,
          requiresFullReload: true,
        })
      } else if (route === `targeted`) {
        // Waiting timings deliver the change after the reservation opens.
        if (!waits && commitTiming !== `open in the first publication`) {
          await peerCommit(peerRow, `peer-change`)
        }
      } else {
        // Sequence gap, with or without pullSince. A peer commit this tab has
        // not observed arrives past a sequence gap and carries no rows, as a
        // peer's must-refetch reset commit does in a multi-tab refetch storm.
        // Recovery rereads durable rows. For `seq-gap deltas` the skipped
        // position holds a peer row that only pullSince reports.
        const skipped = nextPeerPosition()
        if (route === `seq-gap deltas`) {
          await applyCommittedTx(
            { kind: `eager`, collectionId: `persisted-read-precedence` },
            {
              txId: `gap-row`,
              term: 1,
              seq: skipped.seq,
              rowVersion: skipped.rowVersion,
              mutations: [{ type: `insert`, key: peerRow.id, value: peerRow }],
            } as never,
          )
        }
        const position = nextPeerPosition()
        coordinator.emit({
          type: `tx:committed`,
          term: 1,
          seq: position.seq,
          txId: `remote-gap`,
          latestRowVersion: position.rowVersion,
          requiresFullReload: false,
          changedRows: [],
          deletedKeys: [],
        })
      }
      await flushAsyncWork()
      oracleAssertion('existing comparison at 6039', () =>
        expect(readRows).toEqual([]),
      )
      // A peer reset, then a pre-reset peer commit whose row the reset
      // superseded. The reset removed that commit's row from durable storage.
      const deliverFollowUp = () => {
        if (followUp === `none`) return
        // A reset for a storage generation this Collection no longer uses
        // does not apply here, so it abandons nothing.
        if (followUp === `retired-storage reset`) {
          coordinator.emit(
            { type: `collection:reset`, schemaVersion: 1, resetEpoch: 1 },
            undefined,
            `retired-storage`,
          )
          return
        }
        coordinator.emit({
          type: `collection:reset`,
          schemaVersion: 1,
          resetEpoch: 1,
        })
        // The source reserves its turn again on the transaction the reset
        // abandoned; a dead transaction cannot reserve.
        if (
          followUp === `reset, re-reserve, then pre-reset commit` &&
          reservationOpen
        ) {
          sourceParams.metadata!.persistence!.reserveCommitTurn()
        }
        const position = nextPeerPosition()
        coordinator.emit({
          type: `tx:committed`,
          term: 1,
          seq: position.seq,
          txId: `pre-reset-commit`,
          latestRowVersion: position.rowVersion,
          requiresFullReload: false,
          changedRows: [{ key: supersededRow.id, value: supersededRow }],
          deletedKeys: [],
        })
      }
      // With `owner replies, then the source reserves again`, the owner's
      // reply is released first; the source then ends its reservation and
      // reserves an empty second transaction after the history's delays.
      const endStraddledReservation = async () => {
        if (followUp !== `owner replies, then the source reserves again`) {
          return endReservation()
        }
        const [commitDelay, reserveDelay] = history.reReserveDelays!
        ownerReply.resolve()
        for (let i = 0; i < commitDelay; i++) await Promise.resolve()
        endReservation()
        for (let i = 0; i < reserveDelay; i++) await Promise.resolve()
        sourceParams.begin()
        sourceParams.metadata!.persistence!.reserveCommitTurn()
        reservationOpen = true
        reach.reach(`source reserved again after the owner replied`)
        await persistenceQuiesced(`owner's broadcast waits again`)
        reservationOpen = false
        commitSourceTransaction()
      }
      let remainingSteps: ReadonlyArray<(typeof sourceSteps)[number]> =
        commitTiming === `open across startup`
          ? sourceSteps.slice(1)
          : sourceSteps
      let rowsWhileReserved: Map<string, unknown> | undefined
      let peerWhileReserved: unknown
      let abortedBeforeEnd: string | undefined
      const observeWhileReserved = () => {
        rowsWhileReserved = new Map(
          Array.from(collection.values(), (row) => [
            row.id,
            stripVirtualProps(row),
          ]),
        )
      }
      if (
        commitTiming === `after read` ||
        commitTiming === `open across startup`
      ) {
        releasePersistence.resolve()
        if (route !== `targeted`) {
          await atPersistedOracleCheckpoint(
            readApplied.promise,
            `read published`,
          )
        } else await persistenceQuiesced(`targeted change applied`)
        deliverFollowUp()
        await persistenceQuiesced(`follow-up applied`)
      } else if (commitTiming === `unreserved across pullSince`) {
        releasePersistence.resolve()
        await atPersistedOracleCheckpoint(
          pullHold!.entered.promise,
          `recovery waits for pullSince`,
        )
        commitSourceTransaction()
        reach.reach(
          `unreserved transaction committed while recovery waited for pullSince`,
        )
        pullHold!.release.resolve()
        await persistenceQuiesced(`recovery finished`)
        remainingSteps = sourceSteps.slice(1)
      } else if (commitTiming === `queued`) {
        // The sync transaction commits while the read waits (below).
      } else if (commitTiming === `open in the first publication`) {
        const reserved = createEventGate()
        let armed = true
        const firstPublication = collection.subscribeChanges(
          () => {
            if (!armed) return
            armed = false
            queueMicrotask(() => {
              beginReservedSourceStep()
              reach.reach(`reservation opened in the route's first publication`)
              reserved.resolve()
            })
          },
          { includeInitialState: false },
        )
        releasePersistence.resolve()
        if (route === `targeted`) await peerCommit(peerRow, `peer-change`)
        await atPersistedOracleCheckpoint(reserved.promise, `route published`)
        firstPublication.unsubscribe()
        await persistenceQuiesced(`straddled hydration finished`)
        observeWhileReserved()
        await endStraddledReservation()
        remainingSteps = sourceSteps.slice(1)
      } else if (commitTiming === `open during the read`) {
        heldRead = { entered: createEventGate(), release: createEventGate() }
        const { entered, release } = heldRead
        releasePersistence.resolve()
        await atPersistedOracleCheckpoint(
          entered.promise,
          `route read in progress`,
        )
        beginReservedSourceStep()
        reach.reach(`reservation opened while a read was in progress`)
        release.resolve()
        await persistenceQuiesced(`straddled read finished`)
        observeWhileReserved()
        await endStraddledReservation()
        remainingSteps = sourceSteps.slice(1)
      } else {
        if (commitTiming === `open during pullSince`) {
          releasePersistence.resolve()
          await atPersistedOracleCheckpoint(
            pullHold!.entered.promise,
            `recovery waits for pullSince`,
          )
          beginReservedSourceStep()
          reach.reach(`reservation opened while recovery waited for pullSince`)
          if (!history.pullReplyAfterCleanup) pullHold!.release.resolve()
        } else if (commitTiming === `open before admission`) {
          // The reservation opened before the route was admitted.
          releasePersistence.resolve()
          await atPersistedOracleCheckpoint(
            pendingOperations[0]!,
            `predecessor applied while the reservation is open`,
          )
        } else if (commitTiming === `open across mutex turn`) {
          // The read was admitted before this reservation.
          beginReservedSourceStep()
          if (!readPublished) {
            reach.reach(`reservation opened while the read was pending`)
          }
          releasePersistence.resolve()
          await atPersistedOracleCheckpoint(
            pendingOperations[0]!,
            `predecessor applied while the reservation is open`,
          )
        } else {
          // The read already holds its mutex turn and hydration scope.
          heldScope = { entered: createEventGate(), release: createEventGate() }
          const { entered, release } = heldScope
          releasePersistence.resolve()
          if (route === `targeted`) {
            await persistenceQuiesced(`targeted change pending`)
            heldScope = undefined
            release.resolve()
          } else {
            await atPersistedOracleCheckpoint(
              entered.promise,
              `read entered its scope`,
            )
          }
          beginReservedSourceStep()
          if (!readPublished) {
            reach.reach(`reservation opened while the read was pending`)
          }
          release.resolve()
        }
        if (route === `targeted`) {
          await peerCommit(peerRow, `peer-change`)
          reach.reach(`peer change announced while reserved`)
        }
        const announceFollowUp = () => {
          deliverFollowUp()
          reach.reach(
            followUp === `retired-storage reset`
              ? `retired-storage reset announced while reserved`
              : `reset and pre-reset commit announced while waiting`,
          )
        }
        // An aborted demand meets its follow-up after the abort (below).
        if (followUp !== `none` && ending !== `demand aborted`) {
          announceFollowUp()
        }
        await persistenceQuiesced(`reservation open, route waiting`)
        observeWhileReserved()
        peerWhileReserved = stripVirtualProps(collection.get(peerRow.id))
        if (ending === `cleanup`) {
          cleanupStarted = true
          reservationOpen = false
          await atPersistedOracleCheckpoint(
            teardownProbe
              ? Promise.reject(teardownProbe.failure)
              : collection.cleanup(),
            `cleanup settles while the route waits`,
          )
          if (history.pullReplyAfterCleanup) {
            pullHold!.release.resolve()
            await persistenceQuiesced(`retired pull reply returned`)
            reach.reach(`peer reply released after the sync run cleaned up`)
          }
        } else {
          if (ending === `demand aborted`) {
            abortDemand.abort()
            abortedBeforeEnd = await atPersistedOracleCheckpoint(
              pendingOperations[1]!.then(
                () => `fulfilled`,
                () => `rejected`,
              ),
              `aborted demand settles before the reservation ends`,
            )
            // A reset after the abort reloads only demand that is still
            // active, so the aborted demand loads nothing.
            if (followUp === `peer change after the abort`) {
              await peerCommit(peerRow, `peer-change`)
              reach.reach(`peer change announced after the demand aborted`)
              await persistenceQuiesced(`peer change after the abort applied`)
            } else if (followUp !== `none`) {
              announceFollowUp()
              await persistenceQuiesced(`follow-up after the abort applied`)
            }
          }
          if (ending === `source awaits own baseline`) {
            ownBaselineRejection = await atPersistedOracleCheckpoint(
              sourceParams.metadata!.persistence!.hydrateBaseline().then(
                () => `fulfilled`,
                (error: unknown) => (error as Error).message,
              ),
              `own baseline settles inside the reservation`,
            )
          }
          endReservation()
        }
        remainingSteps = sourceSteps.slice(1)
      }
      if (ending !== `cleanup`) {
        for (const step of remainingSteps) {
          sourceParams.begin()
          writeSourceStep(step)
          commitSourceTransaction()
        }
      }
      releasePersistence.resolve()
      const outcomes = await atPersistedOracleCheckpoint(
        Promise.allSettled(pendingOperations),
        `sync history applied and durable`,
      )
      if (ending === `cleanup`) {
        await flushAsyncWork()
        subscription.unsubscribe()
        reach.assertReached()
        oracleAssertion(`retired sync does not start persisted reads`, () =>
          expect({ status: collection.status, readsAfterCleanup }).toEqual({
            status: `cleaned-up`,
            readsAfterCleanup: [],
          }),
        )
        return
      }
      // A read that waited runs after the reservation ends.
      if (reserves && route !== `targeted` && ending !== `demand aborted`) {
        await atPersistedOracleCheckpoint(
          readApplied.promise,
          `route read published`,
        )
      }
      if (followUp !== `none`) await persistenceQuiesced(`follow-up settled`)
      subscription.unsubscribe()

      // Observations and the values the model owes. The trace records durable
      // completions (source steps and the owner's commit) beside persisted
      // reads. Each read must observe the fold of the durable events before
      // it, which proves the baseline it saw. Without waiting, every read
      // precedes every source step, so the older baseline runs first; after a
      // startup reservation commits, its step precedes the reads; while a read
      // waits for a reserved commit, reads and later steps may interleave.
      // Rows are compared by key: the adapter's row order is not part of the law.
      const durableBefore = (index: number) => {
        const rows = new Map(readBaselineRows.map((row) => [row.id, row]))
        for (const event of trace.slice(0, index))
          applyDurableEvent(rows, event)
        return rows
      }
      const sameRows = (
        left: Map<string, unknown>,
        right: Map<string, unknown>,
      ) =>
        left.size === right.size &&
        [...left].every(([key, value]) =>
          isDeepStrictEqual(value, right.get(key)),
        )
      const byKey = (rows: Array<Todo>) =>
        new Map(rows.map((row) => [row.id, row]))
      const readIndexes = trace.flatMap((event, index) =>
        event === `persisted read` ? [index] : [],
      )
      const stepIndexes = trace.flatMap((event, index) =>
        event === `network` || event === `replacement` ? [index] : [],
      )
      const observedReadOrder = hydrationWaits
        ? `may interleave`
        : hydrationStraddles
          ? readIndexes.length === 0 ||
            stepIndexes.every((step) => readIndexes[0]! < step)
            ? `straddled read before every step`
            : `other`
          : startupStepCommitted
            ? readIndexes.every(
                (read) =>
                  read > stepIndexes[0]! &&
                  stepIndexes.slice(1).every((step) => read < step),
              )
              ? `after the startup step`
              : `other`
            : readIndexes.every((read) =>
                  stepIndexes.every((step) => read < step),
                )
              ? `before every step`
              : `other`
      const observed = {
        outcomes: outcomes.map(({ status }) => status),
        readsDuringReservation: hydrationStraddles
          ? []
          : readsDuringReservation,
        stepOrder: trace.filter(
          (event) => event === `network` || event === `replacement`,
        ),
        ownerCommits: trace.filter((event) => event === `owner commit`).length,
        readCount: readIndexes.length,
        readsObserveDurable: readIndexes.map((index, read) =>
          sameRows(byKey(readRows[read] as Array<Todo>), durableBefore(index)),
        ),
        readOrder: observedReadOrder,
        finalDurable: durableBefore(trace.length),
        pullSinceWithinBound:
          pullSinceCalls >= noWaitPullSinceCalls &&
          pullSinceCalls <= noWaitPullSinceCalls + waitedNotices,
        sourceLoads,
        status: collection.status,
        publicRows: new Map(
          Array.from(collection.values(), (row) => [
            row.id,
            stripVirtualProps(row),
          ]),
        ),
        durableRows: adapter.rows,
        publicMetadata: metadataKeys.map((key) =>
          sourceParams.metadata!.row.get(key),
        ),
        durableMetadata: metadataKeys.map((key) =>
          adapter.rowMetadata.get(key),
        ),
        publicCursor: sourceParams.metadata!.collection.get(`cursor`),
        durableCursor: adapter.collectionMetadata.get(`cursor`),
        ...(hydrationWaits && route !== `targeted`
          ? { rowsWhileReserved }
          : {}),
        ...(hydrationStraddles ? { rowsWhileReserved } : {}),
        ...(route === `targeted` && waits ? { peerWhileReserved } : {}),
        ...(followUp === `reset then pre-reset commit` ||
        followUp === `reset, re-reserve, then pre-reset commit`
          ? { publishedSuperseded: published.has(supersededRow.id) }
          : {}),
        ...(route === `routed subset` ? { ownerVisibleAtSettlement } : {}),
        ...(ending === `demand aborted` ? { abortedBeforeEnd } : {}),
        ...(ending === `source awaits own baseline`
          ? { ownBaselineRejection }
          : {}),
        ...(startupObservation ? { startupObservation } : {}),
      }
      const expected = {
        outcomes: expectedOutcomes,
        readsDuringReservation: [],
        stepOrder: appliedSteps,
        ownerCommits: route === `routed subset` ? 1 : 0,
        readCount: expectedReadCount,
        readsObserveDurable: Array.from(
          { length: expectedReadCount },
          () => true,
        ),
        readOrder: hydrationWaits
          ? `may interleave`
          : hydrationStraddles
            ? `straddled read before every step`
            : startupStepCommitted
              ? `after the startup step`
              : `before every step`,
        // The fold over durable events must agree with the closed form.
        finalDurable: byKey(expectedRows),
        pullSinceWithinBound: true,
        sourceLoads: expectedSourceLoads,
        status: `ready`,
        publicRows: byKey(expectedPublicRows),
        durableRows: byKey(expectedRows),
        publicMetadata: expectedMetadata(`public`),
        durableMetadata: expectedMetadata(`durable`),
        publicCursor: expectedCursor,
        durableCursor: expectedCursor,
        // While a hydration waits, readers keep the rows from before it; a
        // straddled read has published the pre-source durable rows.
        ...(hydrationWaits && route !== `targeted`
          ? { rowsWhileReserved: rowsAtAdmission }
          : {}),
        ...(hydrationStraddles
          ? {
              rowsWhileReserved: byKey(
                exposesSourceRowsOnly ? [gateRow] : readBaselineRows,
              ),
            }
          : {}),
        ...(route === `targeted` && waits
          ? { peerWhileReserved: peerRow }
          : {}),
        ...(followUp === `reset then pre-reset commit` ||
        followUp === `reset, re-reserve, then pre-reset commit`
          ? { publishedSuperseded: false }
          : {}),
        ...(route === `routed subset`
          ? { ownerVisibleAtSettlement: true }
          : {}),
        ...(ending === `demand aborted`
          ? { abortedBeforeEnd: `rejected` }
          : {}),
        ...(ending === `source awaits own baseline`
          ? {
              ownBaselineRejection: `hydrateBaseline cannot run while this source's reserved sync transaction is open`,
            }
          : {}),
        ...(startupObservation
          ? {
              startupObservation: {
                readsBeforeSource: true,
                sourceEnteredLast: true,
              },
            }
          : {}),
      }
      oracleAssertion('existing comparison at 6489', () =>
        expect(observed).toEqual(expected),
      )
      // Reach is judged after the comparison, so an unexpected read fails on
      // the read count rather than as an undeclared reach state.
      if (routeReads.length > 0) reach.reach(`route performed a persisted read`)
      reach.assertReached()
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      releasePersistence.resolve()
      pullHold?.release.resolve()
      if (teardownProbe) {
        // Observe the existing teardown before rescue. The diagnostic must
        // fail for an orphaned reply without itself retaining that reply.
        teardownProbe.beforeTeardown(pullReplyReleased)
        pullHold?.release.resolve()
      }
      await cleanupPersistedOracle(
        [
          ...(demandRoute
            ? [() => collection._sync.unloadSubset(options)]
            : []),
          () => Promise.allSettled(pendingOperations),
          () => collection.cleanup(),
        ],
        hasPrimaryFailure,
      )
    }
  }

  // This fixture law concerns every failure at the held cleanup cut. It is
  // separate from the product's successful late-reply ordering law above.
  oracleProperty({
    id: `persistence.persisted-read-failure-teardown`,
    owns: [
      `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    ],
    law: {
      statement: `Failure at cleanup cannot retain the fixture's held peer reply, and teardown preserves the original failure.`,
      authority: `ORC-010 failure fidelity and resource release.`,
      limits: `One injected cleanup rejection after actual pull entry; rescue occurs only after the release observation.`,
    },
    histories: [
      {
        syncMode: `on-demand`,
        route: `seq-gap pull`,
        operation: `insert`,
        truncateReplay: `none`,
        commitTiming: `open during pullSince`,
        ending: `cleanup`,
        followUp: `none`,
        pullReplyAfterCleanup: true,
      } as PersistedReadHistory,
    ],
    model: () => ({ released: true, preserved: true }),
    driver: async (history, observe) => {
      const failure = new Error(`injected cleanup rejection`)
      let released: boolean | undefined
      let caught: unknown
      try {
        await runPersistedReadHistory(history, {
          failure,
          beforeTeardown: (value) => {
            released = value
          },
        })
      } catch (error) {
        caught = error
      }
      observe(`failure teardown`, { released, preserved: caught === failure })
    },
    check: (_history, trace, expected) => {
      const result = trace[0]?.value as typeof expected | undefined
      return result?.released === expected.released &&
        result.preserved === expected.preserved
        ? { kind: `pass` as const }
        : {
            kind: `violation` as const,
            law: `held reply released on failure`,
            checkpoint: `failure teardown`,
            difference: JSON.stringify(result),
          }
    },
    timeout: 30_000,
  })

  // Row-algebra cross: the original routes and timings, every operation and
  // truncate replay, with a reservation that commits.
  const persistedReadRowAlgebraHistories = (
    [
      { syncMode: `on-demand`, route: `subset` },
      { syncMode: `on-demand`, route: `complete subset` },
      { syncMode: `on-demand`, route: `collection-reset` },
      { syncMode: `on-demand`, route: `full-reload` },
      { syncMode: `on-demand`, route: `seq-gap` },
      { syncMode: `on-demand`, route: `seq-gap pull` },
      { syncMode: `on-demand`, route: `seq-gap deltas` },
      { syncMode: `eager`, route: `collection-reset` },
      { syncMode: `eager`, route: `full-reload` },
      { syncMode: `eager`, route: `seq-gap` },
      { syncMode: `eager`, route: `seq-gap pull` },
      { syncMode: `eager`, route: `seq-gap deltas` },
    ] as const
  ).flatMap(({ syncMode, route }) =>
    ([`insert`, `update`, `delete`] as const).flatMap((operation) =>
      ([`none`, `before`, `after`] as const).flatMap((truncateReplay) =>
        (
          [
            `after read`,
            `queued`,
            `open across mutex turn`,
            `open across scope entry`,
          ] as const
        ).map((commitTiming): PersistedReadHistory => ({
          syncMode,
          route,
          operation,
          truncateReplay,
          commitTiming,
          ending: `commits`,
          followUp: `none`,
        })),
      ),
    ),
  )

  oracleProperty({
    id: `persistence.persisted-read-row-algebra`,
    law: {
      statement: `Sync history survives persisted reads: every operation and truncate replay over the original routes and timings ends as the persisted-read model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The row-algebra cross of the persisted-read grammar, with a reservation that commits.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: persistedReadRowAlgebraHistories,
    label: (history) =>
      `preserves sync history over persisted reads (${history.syncMode}, ${history.route}, ${history.operation}, truncate=${history.truncateReplay}, timing=${history.commitTiming})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runPersistedReadHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // Reservation cross: every route, reserving timing, ending, and follow-up,
  // with one insert and no truncate replay. `after read` is each route's
  // control. An ending or follow-up appears only where it can happen: cleanup,
  // aborted demand, and the source's own baseline need a waiting route; the
  // follow-up's reset fence is judged on eager Collections, whose reset
  // reloads every durable row.
  const reservationRoutes = [
    { syncMode: `on-demand`, route: `subset` },
    { syncMode: `on-demand`, route: `complete subset` },
    { syncMode: `on-demand`, route: `routed subset` },
    { syncMode: `on-demand`, route: `source baseline` },
    { syncMode: `on-demand`, route: `collection-reset` },
    { syncMode: `on-demand`, route: `full-reload` },
    { syncMode: `on-demand`, route: `seq-gap` },
    { syncMode: `on-demand`, route: `seq-gap pull` },
    { syncMode: `on-demand`, route: `seq-gap deltas` },
    { syncMode: `eager`, route: `collection-reset` },
    { syncMode: `eager`, route: `full-reload` },
    { syncMode: `eager`, route: `seq-gap` },
    { syncMode: `eager`, route: `seq-gap pull` },
    { syncMode: `eager`, route: `seq-gap deltas` },
    { syncMode: `eager`, route: `targeted` },
  ] as const
  const reservationHistories = reservationRoutes
    .flatMap(({ syncMode, route }) =>
      (
        [
          `after read`,
          `open before admission`,
          `unreserved across pullSince`,
          `open during pullSince`,
          `open across mutex turn`,
          `open across scope entry`,
          `open during the read`,
          `open in the first publication`,
          `open across startup`,
        ] as const
      ).flatMap((commitTiming) => {
        // Only a gap recovery that asks the leader waits for pullSince.
        if (
          (commitTiming === `unreserved across pullSince` ||
            commitTiming === `open during pullSince`) &&
          route !== `seq-gap pull` &&
          route !== `seq-gap deltas`
        ) {
          return []
        }
        // Only a subset load is admitted through the wrapper's admission.
        if (
          commitTiming === `open before admission` &&
          route !== `subset` &&
          route !== `complete subset`
        ) {
          return []
        }
        if (commitTiming === `open during the read` && route === `targeted`)
          return []
        // Only a route whose hydration publishes rows reaches a publication.
        if (
          commitTiming === `open in the first publication` &&
          syncMode === `on-demand` &&
          route !== `subset` &&
          route !== `complete subset` &&
          route !== `routed subset`
        ) {
          return []
        }
        const waits =
          commitTiming === `open before admission` ||
          commitTiming === `open during pullSince` ||
          commitTiming === `open across mutex turn` ||
          commitTiming === `open across scope entry`
        const endings: Array<PersistedReadEnding> =
          commitTiming === `after read` ||
          commitTiming === `unreserved across pullSince`
            ? [`commits`]
            : waits
              ? [
                  `commits`,
                  `abandoned`,
                  `cleanup`,
                  ...(route === `subset` || route === `complete subset`
                    ? ([`demand aborted`] as const)
                    : []),
                  ...(route === `source baseline`
                    ? ([`source awaits own baseline`] as const)
                    : []),
                ]
              : [`commits`, `abandoned`]
        return endings.flatMap((ending) =>
          (
            [
              `none`,
              ...((syncMode === `eager` &&
                (commitTiming === `after read` || waits) &&
                (ending === `commits` || ending === `abandoned`)) ||
              ending === `demand aborted`
                ? ([
                    `reset then pre-reset commit`,
                    `reset, re-reserve, then pre-reset commit`,
                  ] as const)
                : []),
              ...(ending === `demand aborted`
                ? ([`peer change after the abort`] as const)
                : []),
              ...(syncMode === `eager` &&
              waits &&
              (ending === `commits` || ending === `abandoned`)
                ? ([`retired-storage reset`] as const)
                : []),
            ] as const
          ).map((followUp): PersistedReadHistory => ({
            syncMode,
            route,
            operation: `insert`,
            truncateReplay: `none`,
            commitTiming,
            ending,
            followUp,
          })),
        )
      }),
    )
    .flatMap((history) =>
      history.commitTiming === `open during pullSince` &&
      history.ending === `cleanup`
        ? [history, { ...history, pullReplyAfterCleanup: true as const }]
        : [history],
    )
  // The follower window: a second reservation after the owner replied.
  const reReserveHistories = Array.from({ length: 9 }, (_, commitDelay) =>
    Array.from(
      { length: 13 },
      (_reserve, reserveDelay): PersistedReadHistory => ({
        syncMode: `on-demand`,
        route: `routed subset`,
        operation: `insert`,
        truncateReplay: `none`,
        commitTiming: `open during the read`,
        ending: `commits`,
        followUp: `owner replies, then the source reserves again`,
        reReserveDelays: [commitDelay, reserveDelay],
      }),
    ),
  ).flat()
  oracleProperty({
    id: `persistence.persisted-read-re-reserve`,
    law: {
      statement: `A follower's load stays behind a second reservation, as the persisted-read model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The re-reserve commit and reserve delays of the persisted-read grammar.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: reReserveHistories,
    label: (history) =>
      `keeps a follower's load behind a second reservation (delays=[ ${history.reReserveDelays!.join(`, `)} ])`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runPersistedReadHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
  oracleProperty({
    id: `persistence.persisted-read-reservation`,
    law: {
      statement: `Reserved commits and their neighbours stay lawful over persisted reads, as the persisted-read model predicts.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The reservation routes, timings, endings, and follow-ups of the persisted-read grammar.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: reservationHistories,
    label: (history) =>
      `keeps reserved commits and their neighbours lawful (${history.syncMode}, ${history.route}, timing=${history.commitTiming}, ending=${history.ending}, follow-up=${history.followUp}${history.pullReplyAfterCleanup ? `, reply after cleanup` : ``})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runPersistedReadHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // A later notice may coalesce data from earlier peer invalidations. It may
  // not let the original routed load fulfill without its establishing row.
  // Each construction keeps randomized row fields, demand and task delays.
  // Reach is checked on every generated trace as well as constructed units.
  const checkReservedNoticeSettlement = (
    plan: { history: typeof reservedNoticeRegression },
    trace: Parameters<typeof forwardAssertionJudgment>[1],
    judgment: ReturnType<typeof recordedAssertionJudgment>,
  ): ReturnType<typeof forwardAssertionJudgment> => {
    const semantic = forwardAssertionJudgment(plan, trace, judgment)
    if (semantic.kind === `violation`) return semantic
    const reached = trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reserved owner notice state` &&
        value === reservedNoticeState(plan.history),
    )
    return reached
      ? semantic
      : {
          kind: `violation`,
          checkpoint: `complete generated reserved owner history`,
          law: `reserved notice settlement reach`,
          difference: `missing ${reservedNoticeState(plan.history)}`,
        }
  }
  oracleProperty({
    id: `persistence.persisted-read-notice-settlement`,
    law: {
      statement: `A follower load fulfills only with its owner's complete applied row, including while several later notices arrive around a deferred establishing notice. At a held unrelated scan, the caller may remain pending or already have that correct result.`,
      authority: `ARCHITECTURE.md law 7, reserveCommitTurn in packages/db/src/types.ts, and the #2226/#2265 reservation decisions beside the primary persisted-read model.`,
      limits: `Controlled coordinator and recording adapter with two to five notices, a cancelled unrelated subset read, and a held persisted-row scan. Progress may come from a delayed rejected scope result or the cancelled load's settlement. This does not require every peer notice to publish or establish native channel delivery.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: reservedNoticeInputs,
      fixedSeeds: [22263],
      runs: 8,
      states: reservedNoticeStates,
      constructed: [2, 3, 4, 5].map((noticeCount) => ({
        name: `${noticeCount} deferred owner notices`,
        enters: [reservedNoticeStates[noticeCount - 2]!],
        build: (history: typeof reservedNoticeRegression) => ({
          ...history,
          ownerRow: { ...history.ownerRow },
          noticeCount,
        }),
      })),
      fixed: [
        {
          name: `minimal three-notice owner settlement`,
          history: reservedNoticeRegression,
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `reserved follower applied settlement`,
        plan,
        observe,
        () =>
          assertFollowerReservedNotices(
            plan.history,
            () =>
              observe(
                `reserved owner notice state`,
                reservedNoticeState(plan.history),
              ),
            (progress) => observe(`reserved owner progress boundary`, progress),
          ),
      ),
    check: checkReservedNoticeSettlement,
    calibrations: [2, 3, 4, 5].map((noticeCount) => ({
      name: `${noticeCount} notices cannot omit their held application state`,
      history: { constructed: `${noticeCount} deferred owner notices` },
      law: `reserved notice settlement reach`,
      corrupt: (trace: Parameters<typeof forwardAssertionJudgment>[1]) =>
        trace.filter(
          ({ checkpoint }) => checkpoint !== `reserved owner notice state`,
        ),
    })),
    reached: (_plan, trace) =>
      trace.flatMap(({ checkpoint, value }) =>
        checkpoint === `reserved owner notice state` &&
        typeof value === `string`
          ? [value]
          : [],
      ),
    timeout: 10_000,
  })
})

/**
 * Source durability refines RFC #1659's durable-or-observably-failed law and
 * PersistenceAdapter.runInHydrationScope's ownership/lifetime contract. Each
 * source receipt waits for its own durability and visibility. Nested storage
 * uses the current supplied adapter; ordinary storage uses the registered
 * adapter after that callback exits. Empty transactions have no durable work;
 * metadata and truncate do, even with no row mutations.
 *
 * The finite grammar below composes those laws with startup, subscription,
 * and after-ready source commits, zero/one baseline row, distinct/same keys,
 * metadata, truncate, independent aborts, and first/second durability failure.
 * It does not model arbitrary schedules, dependent aborts, optimistic state,
 * SQL, or fairness. Existing owners below/above retain those laws; the OPFS
 * receiver supplies the actual shared scheduler premise. No random campaign
 * or universal liveness claim follows from this bounded enumeration.
 */
type HydrationSourceEdit =
  | { type: `put`; row: Todo }
  | { type: `remove`; key: string }
  | { type: `truncate` }
  | {
      type: `row-metadata` | `collection-metadata`
      key: string
      value?: unknown
    }

type HydrationSourceTransaction = {
  edits: Array<HydrationSourceEdit>
  abort?: boolean
}

// An immutable edit log supplies the model. The last row edit after the last
// truncate wins; metadata follows its own last edit, and deleting a row drops
// its metadata. Collection metadata survives truncate. This recomputation has
// no hydration state, queue, adapter classifier, or production helper. Aborted
// independent transactions contribute no edits. Inputs are cloned before the
// driver sees them so a mutated input cannot alter the expected answer.
function hydrationSourceSnapshot(
  baseline: Array<Todo>,
  transactions: Array<HydrationSourceTransaction>,
): {
  rows: Array<Todo>
  rowMetadata: Array<[string, unknown]>
  collectionMetadata: Array<[string, unknown]>
} {
  const edits: Array<HydrationSourceEdit> = [
    ...baseline.map((row) => ({ type: `put` as const, row })),
    ...transactions.filter((tx) => !tx.abort).flatMap((tx) => tx.edits),
  ]
  const keys = new Set(
    edits.flatMap((edit) => (edit.type === `put` ? [edit.row.id] : [])),
  )
  const rows = [...keys]
    .flatMap((key) => {
      const latest = [...edits]
        .reverse()
        .find(
          (edit) =>
            edit.type === `truncate` ||
            (edit.type === `put` && edit.row.id === key) ||
            (edit.type === `remove` && edit.key === key),
        )
      return latest?.type === `put` ? [structuredClone(latest.row)] : []
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  const metadata = (kind: `row-metadata` | `collection-metadata`) => {
    const metadataKeys = new Set(
      edits.flatMap((edit) => (edit.type === kind ? [edit.key] : [])),
    )
    return [...metadataKeys].sort().flatMap((key): Array<[string, unknown]> => {
      const latest = [...edits]
        .reverse()
        .find(
          (edit) =>
            (edit.type === kind && edit.key === key) ||
            (kind === `row-metadata` &&
              (edit.type === `truncate` ||
                (edit.type === `remove` && edit.key === key))),
        )
      return latest?.type === kind && latest.value !== undefined
        ? [[key, structuredClone(latest.value)]]
        : []
    })
  }
  return {
    rows,
    rowMetadata: metadata(`row-metadata`),
    collectionMetadata: metadata(`collection-metadata`),
  }
}

// Durable admission law: only transactions that are not aborted and carry at
// least one edit reach the durable write path, in submission order. Aborted and
// empty transactions never admit, so they are not counted or awaited as durable.
function expectedDurableHydrationTransactions(
  transactions: Array<HydrationSourceTransaction>,
): Array<HydrationSourceTransaction> {
  return transactions.filter((tx) => !tx.abort && tx.edits.length > 0)
}

// A routing reproduction must not contaminate a requested generated-property
// replay from this shared file. These bounded cases exclude every explicit replay.
// Terminal local persistence failures crash the Collection after readiness,
// following the IndexedDB closure precedent. Upstream (wrapped sync adapter)
// failures after readiness stay health metadata; this block holds both.
// The block needs no replay guard: its property stands aside during another
// property's replay.
describe(`hydration source durability routing`, () => {
  const first = { id: `shared`, title: `first source value` }
  const second = { id: `shared`, title: `last source value` }
  const other = { id: `other`, title: `independent source value` }
  const histories: Array<{
    name: string
    transactions: Array<HydrationSourceTransaction>
    failAt?: number
  }> = [
    {
      name: `one upsert`,
      transactions: [{ edits: [{ type: `put`, row: first }] }],
    },
    {
      name: `two distinct upserts`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        { edits: [{ type: `put`, row: other }] },
      ],
    },
    {
      name: `same-key replacement and delete`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        { edits: [{ type: `put`, row: second }] },
        { edits: [{ type: `remove`, key: first.id }] },
      ],
    },
    {
      name: `truncate and replacement`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        {
          edits: [
            { type: `collection-metadata`, key: `cursor`, value: 2 },
            { type: `truncate` },
          ],
        },
        { edits: [{ type: `put`, row: other }] },
      ],
    },
    {
      name: `metadata-only and delete`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        {
          edits: [
            { type: `row-metadata`, key: first.id, value: { owner: `source` } },
            { type: `collection-metadata`, key: `cursor`, value: 1 },
          ],
        },
        {
          edits: [
            { type: `row-metadata`, key: first.id },
            { type: `collection-metadata`, key: `cursor` },
          ],
        },
      ],
    },
    {
      name: `collection metadata only`,
      transactions: [
        { edits: [{ type: `collection-metadata`, key: `cursor`, value: 3 }] },
      ],
    },
    {
      name: `truncate only`,
      transactions: [{ edits: [{ type: `truncate` }] }],
    },
    { name: `empty transaction`, transactions: [{ edits: [] }] },
    {
      name: `atomic row batch`,
      transactions: [
        {
          edits: [
            { type: `put`, row: first },
            { type: `put`, row: other },
            { type: `collection-metadata`, key: `cursor`, value: 4 },
          ],
        },
      ],
    },
    {
      name: `independent aborted predecessor`,
      transactions: [
        { edits: [{ type: `put`, row: first }], abort: true },
        { edits: [{ type: `put`, row: other }] },
      ],
    },
    {
      name: `first durability failure`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        { edits: [{ type: `put`, row: other }] },
      ],
      failAt: 0,
    },
    {
      name: `second durability failure`,
      transactions: [
        { edits: [{ type: `put`, row: first }] },
        { edits: [{ type: `put`, row: second }] },
        { edits: [{ type: `put`, row: other }] },
      ],
      failAt: 1,
    },
  ]
  const cases = ([`startup`, `subscription`, `after-ready`] as const).flatMap(
    (phase) =>
      [false, true].flatMap((scoped) =>
        [0, 1].flatMap((baselineCount) =>
          histories.map((history) => ({
            phase,
            scoped,
            baselineCount,
            ...history,
          })),
        ),
      ),
  )

  async function runHydrationSourceCase({
    phase,
    scoped,
    baselineCount,
    transactions,
    failAt,
  }: (typeof cases)[number]): Promise<void> {
    // The shared key makes source precedence over persisted data observable.
    const baseline = baselineCount
      ? [{ id: `shared`, title: `old persisted value` }]
      : []
    const modelTransactions = structuredClone(transactions)
    const adapter = createRecordingAdapter(structuredClone(baseline))
    const peerAfterCrash =
      phase === `after-ready` && failAt !== undefined
        ? createCoordinatorHarness()
        : undefined
    const coordinator =
      peerAfterCrash &&
      Object.assign(new SingleProcessCoordinator(), {
        subscribe: peerAfterCrash.subscribe,
        pullSince: peerAfterCrash.pullSince!,
      })
    let readAfterCrash = false
    let readsFromCrashedRun = 0
    let readEntered = createDeferred()
    let releaseRead = createDeferred()
    let holdRead = phase === `startup`
    const load = adapter.loadSubset.bind(adapter)
    const resume = adapter.loadResumeSnapshot.bind(adapter)
    const held = async <T>(snapshot: T): Promise<T> => {
      if (holdRead) {
        holdRead = false
        readEntered.resolve()
        await releaseRead.promise
      }
      return snapshot
    }
    adapter.loadResumeSnapshot = async (...args) => {
      if (readAfterCrash) readsFromCrashedRun++
      const result = await resume(...args)
      return args[1]?.includeRows === false ? result : held(result)
    }
    adapter.loadSubset = async (...args) => {
      if (readAfterCrash) readsFromCrashedRun++
      return held(await load(...args))
    }
    const readMetadata = adapter.loadCollectionMetadata!.bind(adapter)
    adapter.loadCollectionMetadata = async (...args) => {
      if (readAfterCrash) readsFromCrashedRun++
      return readMetadata(...args)
    }
    const durableTransactions =
      expectedDurableHydrationTransactions(modelTransactions)
    const admissions = durableTransactions.map(() => createDeferred())
    const releases = durableTransactions.map(() => createDeferred())
    const store = adapter.applyCommittedTx.bind(adapter)
    const storageError = Object.assign(new Error(`held durable write failed`), {
      code: `SQLITE_IOERR_FSYNC`,
      path: [`database`, `wal`],
    })
    const admitted: Array<PersistedTx> = []
    let admissionCount = 0
    let holdDurability = true
    adapter.applyCommittedTx = async (...args) => {
      const index = admissionCount++
      admitted.push(structuredClone(args[1]))
      if (holdDurability) {
        admissions[index]?.resolve()
        await releases[index]?.promise
        if (index === failAt) throw storageError
      }
      await store(...args)
    }
    const probe = scoped ? installHydrationRoutingProbe(adapter) : undefined
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `hydration-source-routing`,
        getKey: (row) => row.id,
        syncMode: phase === `subscription` ? `on-demand` : `eager`,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const preload = (
      phase === `subscription`
        ? collection.stateWhenReady()
        : collection.preload()
    ).then(() => undefined)
    const preloadState = observeSettlement(preload)
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    const receipts: Array<Promise<void>> = []
    const settlements: Array<ReturnType<typeof observeSettlement>> = []
    const acceptances: Array<ReturnType<typeof observeSettlement>> = []
    let reopened: Collection<Todo, string> | undefined
    let hasPrimaryFailure = false
    const rows = () =>
      [...collection.values()]
        .map(stripVirtualProps)
        .sort((a, b) => a.id.localeCompare(b.id))
    const durable = () => ({
      rows: [...adapter.rows.values()].sort((a, b) => a.id.localeCompare(b.id)),
      rowMetadata: [...adapter.rowMetadata].sort(),
      collectionMetadata: [...adapter.collectionMetadata].sort(),
    })
    const commit = (transaction: HydrationSourceTransaction) => {
      source.begin()
      for (const edit of structuredClone(transaction.edits)) {
        if (edit.type === `put`)
          source.write({ type: `update`, value: edit.row })
        else if (edit.type === `remove`)
          source.write({ type: `delete`, key: edit.key })
        else if (edit.type === `truncate`) source.truncate()
        else {
          const metadata =
            edit.type === `row-metadata`
              ? source.metadata!.row
              : source.metadata!.collection
          if (edit.value === undefined) metadata.delete(edit.key)
          else metadata.set(edit.key, edit.value)
        }
      }
      const controller = new AbortController()
      if (transaction.abort) controller.abort()
      const receipt = source.commit(controller.signal)
      const promise = Promise.resolve(receipt).then(() => undefined)
      receipts.push(promise)
      settlements.push(observeSettlement(promise))
      acceptances.push(
        observeSettlement(
          Promise.resolve(whenSyncAccepted(receipt)).then(() => undefined),
        ),
      )
    }
    try {
      if (phase !== `startup`)
        await atPersistedOracleCheckpoint(preload, `initial readiness`)
      if (phase === `subscription`) {
        holdRead = true
        subscription = collection.subscribeChanges(() => {}, {
          includeInitialState: true,
        })
      }
      if (phase !== `after-ready`)
        await atPersistedOracleCheckpoint(
          readEntered.promise,
          `held persistence read`,
        )
      for (const transaction of modelTransactions) commit(transaction)
      await flushAsyncWork()
      if (phase !== `after-ready`) {
        expectHydrationReceiptsPending(
          settlements.filter((_, index) => !modelTransactions[index]!.abort),
        )
        expectHydrationReceiptsPending(
          acceptances.filter((_, index) => !modelTransactions[index]!.abort),
        )
        oracleAssertion('existing comparison at 7091', () =>
          expect(rows()).toEqual([]),
        )
        oracleAssertion('existing comparison at 7092', () =>
          expect(admissionCount).toBe(0),
        )
      }
      releaseRead.resolve()
      for (let index = 0; index < durableTransactions.length; index++) {
        await atPersistedOracleCheckpoint(
          admissions[index]!.promise,
          `durability admission ${index}`,
        )
        oracleAssertion('existing comparison at 7100', () =>
          expect(
            probe?.violations() ?? [],
            `nested source durability must use its current scoped adapter`,
          ).toEqual([]),
        )
        // Capture the full transaction at admission, before awaiting any
        // receipt. A FIFO reversal must fail here, not time out waiting for
        // the transaction that should have occupied this durable turn.
        const edits = durableTransactions[index]!.edits
        oracleAssertion('existing comparison at 7108', () =>
          expect(
            admitted[index]!.mutations.map((mutation) =>
              mutation.type === `delete`
                ? { type: `remove`, key: mutation.key }
                : { type: `put`, row: mutation.value },
            ),
          ).toEqual(
            edits.filter(
              (edit) => edit.type === `put` || edit.type === `remove`,
            ),
          ),
        )
        oracleAssertion('existing comparison at 7119', () =>
          expect([admitted[index]!.seq, admitted[index]!.rowVersion]).toEqual([
            index + 1,
            index + 1,
          ]),
        )
        oracleAssertion('existing comparison at 7123', () =>
          expect(admitted[index]!.truncate === true).toBe(
            edits.some((edit) => edit.type === `truncate`),
          ),
        )
        await flushAsyncWork()
        const modelIndex = modelTransactions.indexOf(
          durableTransactions[index]!,
        )
        expectHydrationReceiptsPending(
          settlements
            .slice(modelIndex)
            .filter(
              (_, offset) => !modelTransactions[modelIndex + offset]!.abort,
            ),
        )
        expectHydrationReceiptsPending(
          acceptances
            .slice(modelIndex)
            .filter(
              (_, offset) => !modelTransactions[modelIndex + offset]!.abort,
            ),
        )
        oracleAssertion('existing comparison at 7144', () =>
          expect(durable()).toEqual(
            hydrationSourceSnapshot(
              baseline,
              modelTransactions.slice(0, modelIndex),
            ),
          ),
        )
        oracleAssertion('existing comparison at 7150', () =>
          expect(
            admissionCount,
            `the suffix cannot overtake held durability`,
          ).toBe(index + 1),
        )
        // Core truncate may establish Collection readiness at publication.
        // Source acceptance/receipt must still wait for durability above.
        if (
          phase === `startup` &&
          !modelTransactions
            .slice(0, modelIndex + 1)
            .some((tx) => tx.edits.some((edit) => edit.type === `truncate`))
        )
          oracleAssertion('existing comparison at 7162', () =>
            expect(preloadState.read()).toEqual({ status: `pending` }),
          )
        releases[index]!.resolve()
        if (index === failAt) break
        await atPersistedOracleCheckpoint(
          receipts[modelIndex]!,
          `individual source receipt ${modelIndex}`,
        )
        oracleAssertion('existing comparison at 7169', () =>
          expect(settlements[modelIndex]!.read()).toEqual({
            status: `fulfilled`,
          }),
        )
      }
      const allSettled = Promise.allSettled(receipts)
      if (failAt !== undefined && admissions[failAt + 1]) {
        await atPersistedOracleCheckpoint(
          Promise.race([allSettled, admissions[failAt + 1]!.promise]),
          `terminal failure fences the suffix`,
        )
        oracleAssertion('existing comparison at 7179', () =>
          expect(
            admissionCount,
            `failed durability must not admit a suffix`,
          ).toBe(failAt + 1),
        )
      }
      await atPersistedOracleCheckpoint(
        allSettled,
        `all source receipts settled`,
      )
      await flushAsyncWork()
      if (failAt !== undefined) {
        const failingIndex = modelTransactions.indexOf(
          durableTransactions[failAt]!,
        )
        const rejected = settlements[failingIndex]!.read()
        oracleAssertion('existing comparison at 7194', () =>
          expect(rejected.status).toBe(`rejected`),
        )
        if (rejected.status !== `rejected`)
          throw new Error(`missing durable failure`)
        oracleAssertion('existing comparison at 7197', () =>
          expect(rejected.reason).toBeInstanceOf(
            PersistedCollectionDurabilityError,
          ),
        )
        oracleAssertion('existing comparison at 7200', () =>
          expect(rejected.reason).toMatchObject({
            code: `SQLITE_IOERR_FSYNC`,
            path: [`database`, `wal`],
          }),
        )
        for (const state of settlements.slice(failingIndex))
          oracleAssertion('existing comparison at 7205', () =>
            expect(state.read()).toEqual({
              status: `rejected`,
              reason: rejected.reason,
            }),
          )
        oracleAssertion('existing comparison at 7209', () =>
          expect(collection.status).toBe(`crashed`),
        )
        oracleAssertion('existing comparison at 7210', () =>
          expect(collection._lifecycle.getSyncError()).toBe(rejected.reason),
        )
        oracleAssertion('existing comparison at 7211', () =>
          expect((rejected.reason as Error).cause).toBe(storageError),
        )
        await oracleAssertion('existing comparison at 7212', () =>
          expect(
            Promise.resolve().then(async () => {
              source.begin()
              source.write({
                type: `insert`,
                value: { id: `late`, title: `rejected same-run admission` },
              })
              await source.commit()
            }),
          ).rejects.toBe(rejected.reason),
        )
        oracleAssertion('existing comparison at 7222', () =>
          expect(admissionCount).toBe(failAt + 1),
        )
        oracleAssertion('existing comparison at 7223', () =>
          expect(durable()).toEqual(
            hydrationSourceSnapshot(
              baseline,
              modelTransactions.slice(0, failingIndex),
            ),
          ),
        )
        if (peerAfterCrash) {
          // The failing run relinquishes its authority, while a peer may
          // still commit to the same database under a later leader term.
          const peer = { id: `peer`, title: `later peer write` }
          const version = failAt + 2
          await store(
            { kind: `eager`, collectionId: `hydration-source-routing` },
            {
              txId: `after-crash`,
              term: 2,
              seq: 1,
              rowVersion: version,
              mutations: [{ type: `insert`, key: peer.id, value: peer }],
            },
          )
          readAfterCrash = true
          peerAfterCrash.setPullSinceResponse({
            type: `rpc:pullSince:res`,
            rpcId: `after-crash`,
            ok: true,
            latestTerm: 2,
            latestSeq: 1,
            latestRowVersion: version,
            requiresFullReload: true,
          })
          peerAfterCrash.emit(
            {
              type: `tx:committed`,
              term: 2,
              seq: 1,
              txId: `after-crash`,
              latestRowVersion: version,
              requiresFullReload: true,
            },
            `remote-node`,
            `hydration-source-routing`,
          )
          await flushAsyncWork()
          oracleAssertion(
            `a peer notice cannot restart a crashed persistence run`,
            () => {
              expect(readsFromCrashedRun).toBe(0)
              expect(collection.status).toBe(`crashed`)
              expect(collection._lifecycle.getSyncError()).toBe(rejected.reason)
            },
          )
        }
      } else {
        await atPersistedOracleCheckpoint(preload, `Collection readiness`)
        const expected = hydrationSourceSnapshot(baseline, modelTransactions)
        oracleAssertion('existing comparison at 7232', () =>
          expect(rows()).toEqual(expected.rows),
        )
        oracleAssertion('existing comparison at 7233', () =>
          expect(durable()).toEqual(expected),
        )
        oracleAssertion('existing comparison at 7234', () =>
          expect(
            source
              .metadata!.collection.list()
              .map(({ key, value }) => [key, value])
              .sort(),
          ).toEqual(expected.collectionMetadata),
        )
        for (const row of expected.rows)
          oracleAssertion('existing comparison at 7241', () =>
            expect(source.metadata!.row.get(row.id)).toEqual(
              new Map(expected.rowMetadata).get(row.id),
            ),
          )
        modelTransactions.forEach((tx, index) =>
          oracleAssertion('existing comparison at 7245', () =>
            expect(settlements[index]!.read()).toEqual(
              tx.abort
                ? {
                    status: `rejected`,
                    reason: expect.objectContaining({ name: `AbortError` }),
                  }
                : { status: `fulfilled` },
            ),
          ),
        )
        oracleAssertion('existing comparison at 7254', () =>
          expect(admissionCount).toBe(durableTransactions.length),
        )
        oracleAssertion('existing comparison at 7255', () =>
          expect(collection.status).toBe(`ready`),
        )
        // Same-run next use distinguishes a valid scope loan from a cached
        // unscheduled adapter. This ordinary commit must take the public route.
        holdDurability = false
        await flushAsyncWork()
        const tail: HydrationSourceTransaction = {
          edits: [
            { type: `put`, row: { id: `tail`, title: `after scope exit` } },
          ],
        }
        commit(tail)
        await atPersistedOracleCheckpoint(
          receipts.at(-1)!,
          `ordinary source after scope exit`,
        )
        oracleAssertion('existing comparison at 7270', () =>
          expect(probe?.violations() ?? []).toEqual([]),
        )
        if (probe)
          oracleAssertion('existing comparison at 7272', () =>
            expect(probe.calls.at(-1)).toMatchObject({
              route: `public`,
              scope: undefined,
              live: true,
            }),
          )
        const withTail = hydrationSourceSnapshot(baseline, [
          ...modelTransactions,
          tail,
        ])
        oracleAssertion('existing comparison at 7281', () =>
          expect(rows()).toEqual(withTail.rows),
        )
        oracleAssertion('existing comparison at 7282', () =>
          expect(durable()).toEqual(withTail),
        )
        oracleAssertion('existing comparison at 7283', () =>
          expect(adapter.applyCommittedTxCalls.map(({ tx }) => tx.seq)).toEqual(
            Array.from(
              { length: durableTransactions.length + 1 },
              (_, index) => index + 1,
            ),
          ),
        )
        subscription?.unsubscribe()
        subscription = undefined
        let afterSecondScope = withTail
        if (phase === `subscription`) {
          readEntered = createDeferred()
          releaseRead = createDeferred()
          holdRead = true
          const nextLoad = Promise.resolve(
            collection._sync.loadSubset({ limit: 7 }),
          )
          void nextLoad.catch(() => undefined)
          await atPersistedOracleCheckpoint(
            readEntered.promise,
            `second hydration entered`,
          )
          const priorScope = Math.max(
            0,
            ...(probe?.calls.map((call) => call.scope ?? 0) ?? []),
          )
          const next: HydrationSourceTransaction = {
            edits: [
              {
                type: `put`,
                row: { id: `next-scope`, title: `fresh adapter loan` },
              },
            ],
          }
          commit(next)
          releaseRead.resolve()
          await atPersistedOracleCheckpoint(
            Promise.all([nextLoad, receipts.at(-1)!]),
            `second hydration source settled`,
          )
          oracleAssertion('existing comparison at 7322', () =>
            expect(probe?.violations() ?? []).toEqual([]),
          )
          if (probe) {
            oracleAssertion('existing comparison at 7324', () =>
              expect(probe.calls.at(-1)).toMatchObject({
                route: `scoped`,
                live: true,
              }),
            )
            oracleAssertion('existing comparison at 7328', () =>
              expect(probe.calls.at(-1)!.scope).toBeGreaterThan(priorScope),
            )
          }
          afterSecondScope = hydrationSourceSnapshot(baseline, [
            ...modelTransactions,
            tail,
            next,
          ])
          oracleAssertion('existing comparison at 7335', () =>
            expect(rows()).toEqual(afterSecondScope.rows),
          )
          oracleAssertion('existing comparison at 7336', () =>
            expect(durable()).toEqual(afterSecondScope),
          )
        }
        await atPersistedOracleCheckpoint(
          collection.cleanup(),
          `source cleanup before reopen`,
        )
        reopened = createCollection(
          persistedCollectionOptions<Todo, string>({
            id: `hydration-source-routing`,
            getKey: (row) => row.id,
            persistence: { adapter },
          }),
        )
        await atPersistedOracleCheckpoint(reopened.preload(), `durable reopen`)
        const reopenedRows = [...reopened.values()]
        oracleAssertion('existing comparison at 7353', () =>
          expect(
            reopenedRows
              .map(stripVirtualProps)
              .sort((a, b) => a.id.localeCompare(b.id)),
          ).toEqual(afterSecondScope.rows),
        )
      }
    } catch (error) {
      hasPrimaryFailure = true
      throw error
    } finally {
      releaseRead.resolve()
      releases.forEach((release) => release.resolve())
      await cleanupPersistedOracle(
        [
          () => Promise.allSettled([preload, ...receipts]),
          () => subscription?.unsubscribe(),
          () => collection.cleanup(),
          () => reopened?.cleanup(),
        ],
        hasPrimaryFailure,
      )
    }
  }

  oracleProperty({
    id: `persistence.hydration-source-routing`,
    law: {
      statement: `Source transactions around a persisted hydration route to durable admission as the hydration source snapshot model predicts, and a source key keeps precedence over persisted data.`,
      authority: `RFC #1659, the public persistence and sync contracts, and the law stated beside this test.`,
      limits: `The startup, subscription, and after-ready phases, scoped or not, with zero or one baseline row, crossed with the authored transaction histories.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: cases,
    label: (history) =>
      `${history.phase} scoped=${history.scoped} baseline=${history.baselineCount} ${history.name}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => runHydrationSourceCase(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})

describe(`persistedCollectionOptions`, () => {
  oracleProperty({
    id: `persistence.generation-notice`,
    law: {
      statement: `The retained independent persistence helper judges its existing legal histories at every original observation checkpoint.`,
      authority: `The persistence contracts and individual law stated beside the independent helper.`,
      limits: `The existing bounded recording-adapter histories; no additional provider, native host, schedule, or gap-closure claim.`,
    },
    owns: [
      `src/persisted.ts`,
      `src/sqlite-core-adapter.ts`,
      `src/remote-subset-owner.ts`,
    ],
    histories: {
      arbitrary: generationNoticeHistory,
      runs: 24,
      fixedSeeds: [2069],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `existing persistence judgments`,
        plan,
        observe,
        () => assertGenerationNoticeHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})

registerSourceClaimBoundaryOracle({
  property: `sqlite-persistence.source-claim-boundary.recording`,
  owns: [`src/persisted.ts`],
})

registerSourcePublicationOracle({
  property: `sqlite-persistence.source-publication.recording`,
  owns: [`src/persisted.ts`],
})

// A row-key callback can retire the run inside a storage write. The old
// request may stop, and its failed application cannot fail the next run.
const retirementActions = [`cleanup`, `reload`] as const
const retirementReads = [`bounded demand`, `source baseline`] as const
type MetadataReadRetirement = {
  action: (typeof retirementActions)[number]
  read: (typeof retirementReads)[number]
  rank: number
}
const readRetirementState = ({
  action,
  read,
}: Omit<MetadataReadRetirement, `rank`>) => `${action} / ${read}`
const readRetirementCuts = retirementActions.flatMap((action) =>
  retirementReads.map((read) => ({ action, read })),
)
const retiringMetadataReadLaw = `retiring a storage read leaves source receipts coherent`

oracleProperty<MetadataReadRetirement, unknown>({
  id: `persistence.retirement-during-metadata-read`,
  law: {
    statement: `When a row-key callback retires a run during a storage read, the old load settles without a provider failure and the next run can accept a source row.`,
    authority: `Cleanup and reload invalidate the old sync run in the project glossary.`,
    limits: `Controlled storage and coordinator, one on-demand Collection and one row-key callback during a bounded read or a source baseline request.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`],
  histories: {
    arbitrary: fc.record({
      action: fc.constantFrom(...retirementActions),
      read: fc.constantFrom(...retirementReads),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_062],
    runs: 8,
    states: readRetirementCuts.map(readRetirementState),
    constructed: readRetirementCuts.map((cut) => ({
      name: readRetirementState(cut),
      enters: [readRetirementState(cut)],
      build: (history: MetadataReadRetirement) => ({ ...history, ...cut }),
    })),
  },
  model: ({ rank }) => ({
    oldLoad: `retired`,
    freshReceipt: `accepted`,
    restart: `ready`,
    freshKeys: [`live-${rank}`],
  }),
  driver: async ({ action, read, rank }, observe) => {
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const started = [createEventGate(), createEventGate()]
    const old = { id: `old-${rank}`, title: `Retired row` }
    let starts = 0
    let armed = false
    let retired: Promise<void> | undefined
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `retire-read-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => {
          if (armed && row.id === old.id) {
            armed = false
            adapter.rows.clear()
            retired =
              action === `cleanup` ? collection.cleanup() : collection.reload()
            void retired.catch(() => {})
          }
          return row.id
        },
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            started[starts++]?.resolve()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(started[0]!.promise, `source started`)
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `unknown`,
          requiresFullReload: true,
        },
        undefined,
        collection.id,
      )
      source.begin()
      await whenSyncAccepted(source.commit())

      adapter.rows.set(old.id, old)
      adapter.rowMetadata.set(old.id, { revision: rank })
      armed = true
      const capability = source.metadata?.persistence
      if (!capability)
        throw new Error(`the source has no persistence capability`)
      const request =
        read === `source baseline`
          ? capability.hydrateBaseline()
          : collection._sync.loadSubset({ limit: 1 })
      const oldLoad = await Promise.resolve(request).then(
        () => `retired`,
        (error: unknown) =>
          error instanceof Error
            ? error.name === `AbortError`
              ? `retired`
              : error.name
            : `rejected`,
      )
      if (!retired)
        throw new Error(`the row-key callback did not retire the sync run`)
      const restart = await retired.then(
        () => `ready`,
        (error: unknown) => (error instanceof Error ? error.name : `rejected`),
      )
      if (action === `cleanup`) collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(
        started[1]!.promise,
        `fresh source started`,
      )
      const freshReceipt = await Promise.resolve()
        .then(async () => {
          source.begin()
          source.write({
            type: `insert`,
            value: { id: `live-${rank}`, title: `Live row` },
          })
          await whenSyncAccepted(source.commit())
          return `accepted`
        })
        .catch((error: unknown) =>
          error instanceof Error ? error.name : `rejected`,
        )
      observe(`getKey retirement`, readRetirementState({ action, read }))
      observe(`old load and fresh source`, {
        oldLoad,
        freshReceipt,
        restart,
        freshKeys: [...collection.base.keys()],
      })
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `getKey retirement` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `old load and fresh source`,
      retiringMetadataReadLaw,
      trace.find(({ checkpoint }) => checkpoint === `old load and fresh source`)
        ?.value,
      expected,
    ) ?? pass,
})

// A durable commit can advance the source's expected resume generation. A
// separate source progress claim travels to the provider with that write.
const resumeCommitCuts = [
  `owned with progress`,
  `owned without progress`,
  `unowned with progress`,
  `unowned without progress`,
] as const
type ResumeCommit = { cut: (typeof resumeCommitCuts)[number]; rank: number }
const resumeCommitLaw = `a source receipt preserves its resume declarations`

oracleProperty<ResumeCommit, unknown>({
  id: `persistence.durable-resume-declarations`,
  law: {
    statement: `An expected nonempty commit advances the generation that the source can certify. An unexpected write makes the previous generation incompatible. The source can reserve its expected commit. A declared predecessor reaches the provider with the durable transaction. Only an open live transaction can reserve the read.`,
    authority: `The SyncPersistenceCapability resumeSnapshot contract, including expectCurrentCommit and expectSourceProgress.`,
    limits: `One on-demand Collection, a successful source commit, then one storage failure, with a controlled provider that supports resume evidence. Native SQLite separately judges source-progress compatibility.`,
  },
  owns: [
    `src/persisted.ts#commit`,
    `src/persisted.ts#reserveCommitTurn`,
    `src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...resumeCommitCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_093],
    runs: 8,
    states: resumeCommitCuts,
    constructed: resumeCommitCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, rank }) => ({
    initialEvidence: `consistent`,
    evidence: cut.startsWith(`owned`) ? `consistent` : `incompatible`,
    providerProgress: cut.endsWith(`with progress`)
      ? { key: `cursor`, previous: `epoch-${rank}` }
      : undefined,
    durableRow: { id: `next`, title: `Source ${rank}` },
    durableCursor: { epoch: rank + 1 },
    readsOwnReservation: cut.startsWith(`owned`) ? `rejected` : undefined,
    terminalReservationPreservesError: true,
  }),
  driver: async ({ cut, rank }, observe) => {
    const adapter = {
      ...createRecordingAdapter(),
      supportsSourceProgress: true,
    }
    const coordinator = createCoordinatorHarness()
    let source!: TodoSyncParams
    let providerProgress: PersistedTx[`sourceProgress`]
    let rejectWrites = false
    const writeError = new Error(`resume provider is offline`)
    const acknowledge = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx) => {
      if (rejectWrites) throw writeError
      await adapter.applyCommittedTx({ kind: `eager`, collectionId: id }, tx)
      providerProgress = tx.sourceProgress
      return acknowledge(id, tx)
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `resume-declarations-${rank}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      const capability = source.metadata!.persistence!
      const resume = capability.resumeSnapshot
      const initialEvidence = resume.getKeySetEvidence()?.status
      capability.reserveCommitTurn()
      source.begin()
      let readsOwnReservation: string | undefined
      if (cut.startsWith(`owned`)) {
        capability.reserveCommitTurn()
        readsOwnReservation = await capability.hydrateBaseline().then(
          () => `fulfilled`,
          () => `rejected`,
        )
        resume.expectCurrentCommit()
      }
      if (cut.endsWith(`with progress`))
        resume.expectSourceProgress!({
          key: `cursor`,
          previous: `epoch-${rank}`,
        })
      source.write({
        type: `insert`,
        value: { id: `next`, title: `Source ${rank}` },
      })
      source.metadata!.collection.set(`cursor`, { epoch: rank + 1 })
      await source.commit()
      await resume.certify()
      const evidence = resume.getKeySetEvidence()?.status
      // Fail after the modeled durable write. A follow-up reservation must
      // leave the provider failure visible at the source's baseline request.
      rejectWrites = true
      source.begin()
      source.write({
        type: `insert`,
        value: { id: `failed`, title: `Rejected at storage` },
      })
      const failure = await Promise.resolve(source.commit()).then(
        () => undefined,
        (error: unknown) => error,
      )
      source.begin()
      capability.reserveCommitTurn()
      const baselineFailure = await capability.hydrateBaseline().then(
        () => undefined,
        (error: unknown) => error,
      )
      await Promise.resolve(source.commit()).catch(() => undefined)
      observe(`resume declaration reached`, cut)
      observe(`certified source commit`, {
        initialEvidence,
        evidence,
        providerProgress,
        durableRow: adapter.rows.get(`next`),
        durableCursor: adapter.collectionMetadata.get(`cursor`),
        readsOwnReservation,
        terminalReservationPreservesError:
          failure !== undefined && failure === baselineFailure,
      })
    } catch (error) {
      observe(`certified source commit`, {
        sourceFailure: error instanceof Error ? error.name : String(error),
      })
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `resume declaration reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `certified source commit`,
      resumeCommitLaw,
      trace.find(({ checkpoint }) => checkpoint === `certified source commit`)
        ?.value,
      expected,
    ) ?? pass,
})

// A subset read that completes successfully still owes the source receipt it
// hands to core. An abort during that handoff rejects both promises.
const handoffCuts = [
  `applied handoff`,
  `aborted handoff`,
  `partial handoff over a seed`,
  `partial handoff without a seed`,
] as const
type Handoff = { cut: (typeof handoffCuts)[number]; rank: number }
const handoffLaw = `a buffered handoff preserves its receipts and complete row`

oracleProperty<Handoff, unknown>({
  id: `persistence.subset-handoff-receipt`,
  law: {
    statement: `If a source commit aborts during the buffered handoff, the subset load and source receipt reject with the same error. The abandoned row reaches neither the Collection nor storage. A successful handoff fulfills both promises. A partial update over a hydration seed also stores the seed fields that survive the merge.`,
    authority: `SyncConfig.commit, the subset load contract, the operation-owned receipt rule for buffered hydration, and decision D17 of the sync metadata session.`,
    limits: `One controlled on-demand read and one buffered insert or partial update. The insert may abort from the row-key callback. The update may start over a DbClient seed that never reached storage.`,
  },
  owns: [
    `src/persisted.ts#commit`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...handoffCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_094],
    runs: 8,
    states: handoffCuts,
    constructed: handoffCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, rank }) => {
    const canceled = cut === `aborted handoff`
    const status = canceled ? `rejected` : `fulfilled`
    const row = canceled
      ? undefined
      : {
          id: `next`,
          title: `Row ${rank}`,
          ...(cut === `partial handoff over a seed`
            ? { detail: `Seed detail ${rank}` }
            : {}),
        }
    return {
      load: status,
      receipt: status,
      sameError: canceled,
      visible: row,
      durable: row,
    }
  },
  driver: async ({ cut, rank }, observe) => {
    const adapter = createRecordingAdapter()
    const loading = createEventGate()
    const resumeLoad = createEventGate()
    const abort = new AbortController()
    let holdNextRead = true
    let abortNextWrite = false
    let source!: TodoSyncParams
    const read = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      if (holdNextRead) {
        holdNextRead = false
        loading.resolve()
        await resumeLoad.promise
      }
      return read(...args)
    }
    const value = { id: `next`, title: `Row ${rank}` }
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: `subset-handoff-${rank}`,
          syncMode: `on-demand`,
          getKey: (row) => {
            if (abortNextWrite && row === value) {
              abortNextWrite = false
              abort.abort()
            }
            return row.id
          },
          sync: {
            rowUpdateMode: `partial`,
            sync: (controls) => {
              source = controls
              controls.markReady()
              return { loadSubset: () => true }
            },
          },
          persistence: { adapter },
        }),
      ),
    )
    const pending: Array<Promise<unknown>> = []
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      const load = Promise.resolve(collection._sync.loadSubset({ limit: 1 }))
      pending.push(load)
      void load.catch(() => undefined)
      await atPersistedOracleCheckpoint(loading.promise, `subset read held`)
      if (cut === `partial handoff over a seed`) {
        client.hydrate({
          collections: [
            {
              collectionId: collection.id,
              rows: [
                {
                  key: value.id,
                  value: {
                    id: value.id,
                    title: `Seed`,
                    detail: `Seed detail ${rank}`,
                  },
                },
              ],
            },
          ],
        })
      }
      source.begin()
      source.write({
        type: cut.startsWith(`partial`) ? `update` : `insert`,
        value,
      })
      const receipt = Promise.resolve(source.commit(abort.signal))
      pending.push(receipt)
      void receipt.catch(() => undefined)
      abortNextWrite = cut === `aborted handoff`
      resumeLoad.resolve()
      const [loadResult, sourceResult] = await Promise.allSettled([
        load,
        receipt,
      ])
      observe(`subset handoff reached`, cut)
      observe(`subset handoff outcome`, {
        load: loadResult.status,
        receipt: sourceResult.status,
        sameError:
          loadResult.status === `rejected` &&
          sourceResult.status === `rejected` &&
          loadResult.reason === sourceResult.reason,
        visible: collection.base.get(value.id),
        durable: adapter.rows.get(value.id),
      })
    } finally {
      resumeLoad.resolve()
      await Promise.allSettled(pending)
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `subset handoff reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `subset handoff outcome`,
      handoffLaw,
      trace.find(({ checkpoint }) => checkpoint === `subset handoff outcome`)
        ?.value,
      expected,
    ) ?? pass,
})
