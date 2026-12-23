/**
 * This oracle owns a persisted Collection's promise that work begun for a
 * retired sync run cannot hold, warm, or write into the run that replaces it,
 * checked on the replacement's preload, source commits, rows, and acquisitions.
 * It owns `PersistedCollectionRuntime`'s `recoverFromSeqGapUnsafe`,
 * `reloadActiveSubsetsUnsafe`, `applyRowsToCollection`,
 * `replaceCollectionSnapshot`, `attachCoordinatorSubscription`,
 * `processCommittedTxUnsafe`, `invalidateFromTargetedTxUnsafe`, and
 * `loadHydratedSubset` in `src/persisted.ts`.
 *
 * ```ts
 * await collection.cleanup(); await collection.preload()                           // → the new durable rows, without waiting for work a retired peer notice started
 * source.begin(); source.write({ type: 'insert', value }); source.commit()         // → commits without waiting for provider work a retired replay starts
 * a peer's coordinator notice delivered after collection.cleanup() or reattachment // → starts no replay; the replacement subscription still receives notices
 * the adapter's reconciliation read rejects for the live run and claim             // → the Collection crashes; a retired read settles and starts no further reads
 * the same page loaded again after collection.reload() retired a peer reload       // → waits for its own fresh storage read
 * ```
 *
 * Cleanup and reload retire the old sync run. A replacement run can preload
 * durable rows and accept source transactions without waiting for new provider
 * work caused by a retired peer notice. The gates exercise a controlled
 * provider. Storage hosts schedule their own work.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { fc } from '@fast-check/vitest'
import {
  createCollection,
  createLiveQueryCollection,
  whenSyncAccepted,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type {
  HydrationPersistenceAdapter,
  PersistedStorageTarget,
} from '../src'
import type { ProtocolEnvelope, TxCommitted } from '../src/persisted'
import type { Todo, TodoSyncParams } from './persisted-support'

const cuts = [`targeted scope admission`, `rejected replay reply`] as const
type History = { cut: (typeof cuts)[number]; value: number }
const law = `retired peer work cannot hold the next run's preload`

oracleProperty({
  id: `persistence.retired-peer-work-leaves-fresh-preload-unblocked`,
  law: {
    statement: `Restart can preload the new durable rows without storage work newly started by a retired peer notice.`,
    authority: `Project glossary, cleanup and sync run. Persisted read admission retires with its sync run.`,
    limits: `Eager receiving Collection, controlled scheduler, a delayed targeted notice or a failed replay reply, no outstanding local writes.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...cuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_061],
    runs: 8,
    states: cuts,
    constructed: cuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: History) => ({ ...history, cut }),
    })),
  },
  // The old notice belongs to the previous run. Only the new durable
  // state governs the restarted Collection's first preload.
  model: ({ value }: History) => ({
    readyBeforeRelease: true,
    rows: [{ id: `fresh`, title: `Fresh ${value}` }],
  }),
  driver: async ({ cut, value }: History, observe) => {
    const old = { id: `old`, title: `Before cleanup` }
    const adapter = createRecordingAdapter([old])
    const coordinator = createCoordinatorHarness()
    const noticeContext = new AsyncLocalStorage<boolean>()
    const oldCheckpoint = createEventGate()
    const returnOldWork = createEventGate()
    const retiredIoStarted = createEventGate()
    const releaseRetiredIo = createEventGate()
    const targetReload = cut === `targeted scope admission`

    // Tag the provider call chain of the old notice. The fresh preload
    // takes the ordinary provider path. Holding only newly requested old
    // I/O distinguishes a blocked public preload from a call-count change.
    adapter.runInHydrationScope = async (task) => {
      if (!noticeContext.getStore()) return task(adapter)
      if (!targetReload) {
        retiredIoStarted.resolve()
        await releaseRetiredIo.promise
        return task(adapter)
      }
      oldCheckpoint.resolve()
      await returnOldWork.promise
      return task({
        ...adapter,
        loadCollectionMetadata: async (...args) => {
          retiredIoStarted.resolve()
          await releaseRetiredIo.promise
          return (await adapter.loadCollectionMetadata?.(...args)) ?? []
        },
      })
    }
    if (!targetReload) {
      coordinator.pullSince = async () => {
        oldCheckpoint.resolve()
        await returnOldWork.promise
        throw new Error(`Old leader closed before replying`)
      }
    }

    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `retired-peer-work-${value}`,
        getKey: (row) => row.id,
        sync: { sync: ({ markReady }) => markReady() },
        persistence: { adapter, coordinator },
      }),
    )

    try {
      await collection.preload()
      if (!collection.has(old.id)) throw new Error(`Old row was not preloaded`)
      const version = targetReload ? 1 : 2
      noticeContext.run(true, () =>
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: version,
            latestRowVersion: version,
            txId: `old-notice`,
            requiresFullReload: false,
            changedRows: [
              { key: old.id, value: { ...old, title: `Retired write` } },
            ],
            deletedKeys: [],
          },
          undefined,
          collection.id,
        ),
      )
      await atPersistedOracleCheckpoint(oldCheckpoint.promise, cut)
      if (targetReload && coordinator.pullSinceCalls !== 0)
        throw new Error(`Expected the targeted notice to arrive without a gap`)
      observe(`reached`, cut)

      await collection.cleanup()
      adapter.rows.clear()
      adapter.rows.set(`fresh`, { id: `fresh`, title: `Fresh ${value}` })
      collection.startSyncImmediate()
      const preload = collection.preload()
      returnOldWork.resolve()
      const readyBeforeRelease = await atPersistedOracleCheckpoint(
        Promise.race([
          preload.then(() => true),
          retiredIoStarted.promise.then(() => false),
        ]),
        `fresh preload or retired I/O`,
      )
      releaseRetiredIo.resolve()
      await atPersistedOracleCheckpoint(preload, `fresh preload settles`)
      observe(`fresh preload`, {
        readyBeforeRelease,
        rows: [...collection.base.values()],
      })
    } finally {
      returnOldWork.resolve()
      releaseRetiredIo.resolve()
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `fresh preload`,
      law,
      trace.find((entry) => entry.checkpoint === `fresh preload`)?.value,
      expected,
    ) ?? pass,
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
})

const replyScenarios = [
  { cache: `managed`, boundary: `cleanup`, reply: `detailed` },
  { cache: `managed`, boundary: `cleanup`, reply: `full` },
  { cache: `managed`, boundary: `cleanup`, reply: `rejected` },
  { cache: `managed`, boundary: `reload`, reply: `detailed` },
  { cache: `managed`, boundary: `reload`, reply: `full` },
  { cache: `managed`, boundary: `reload`, reply: `rejected` },
  { cache: `unmanaged`, boundary: `cleanup`, reply: `full` },
  { cache: `unmanaged`, boundary: `reload`, reply: `full` },
  { cache: `managed`, boundary: `same run`, reply: `full` },
  { cache: `managed`, boundary: `same run`, reply: `rejected` },
] as const
const replayScenarios = [
  ...replyScenarios.map((scenario) => ({
    ...scenario,
    retireAt: `reply` as const,
  })),
  ...replyScenarios
    .filter(
      ({ cache, boundary }) => cache === `managed` && boundary !== `same run`,
    )
    .map((scenario) => ({ ...scenario, retireAt: `renewal` as const })),
  {
    cache: `managed`,
    boundary: `cleanup`,
    reply: `full`,
    retireAt: `stream position`,
    positionRead: `capability`,
  } as const,
  {
    cache: `managed`,
    boundary: `reload`,
    reply: `full`,
    retireAt: `stream position`,
    positionRead: `capability`,
  } as const,
  {
    cache: `managed`,
    boundary: `cleanup`,
    reply: `full`,
    retireAt: `stream position`,
    positionRead: `snapshot`,
  } as const,
  ...([`cleanup`, `reload`] as const).map(
    (boundary) =>
      ({
        cache: `managed`,
        boundary,
        reply: `full`,
        retireAt: `later replay`,
        positionRead: `capability`,
      }) as const,
  ),
]
type ReplayScenario = (typeof replayScenarios)[number]
type ReplayHistory = { scenario: ReplayScenario; value: number }
const replayState = (scenario: ReplayScenario) => {
  const { cache, boundary, reply, retireAt } = scenario
  const boundaryName = retireAt === `reply` ? `` : ` during ${retireAt}`
  const snapshot =
    retireAt === `stream position` && scenario.positionRead === `snapshot`
  return `${cache} cache, ${boundary}, ${reply} replay reply${boundaryName}${snapshot ? ` via snapshot` : ``}`
}
const replayLaw = `a retired run cannot make a fresh source commit wait for new provider work`

oracleProperty({
  id: `persistence.retired-replay-cannot-hold-fresh-source-commit`,
  law: {
    statement: `Once a pending peer replay reply, authority check, stream position read, or later replay returns to a retired sync run, the replacement source can commit without waiting for provider work that the retired run starts next. An active run can finish its authority check first and continues serving source commits when a failed pull has a readable durable fallback.`,
    authority: `Project glossary, sync run, cleanup, reload, persisted cache claim, and accepted sync transaction.`,
    limits: `Controlled on-demand receiving Collection with unscheduled hydration. Both runs use the same durable cache, with distinct claims when managed. A full reply at the notice's watermark reads position for explicit row metadata. A later durable position asks the scoped provider for the replay through it.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      scenario: fc.constantFrom(...replayScenarios),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_064],
    runs: 8,
    states: replayScenarios.map(replayState),
    constructed: replayScenarios.map((scenario) => ({
      name: replayState(scenario),
      enters: [replayState(scenario)],
      build: (history: ReplayHistory) => ({ ...history, scenario }),
    })),
  },
  // The replacement source owns the only new write in this history. Its
  // applied receipt owes the row regardless of work the previous run did.
  // The same-run control allows its active reply to check authority first.
  model: ({ scenario, value }: ReplayHistory) => ({
    allowRenewalBeforeAcceptance: scenario.boundary === `same run`,
    status: `ready`,
    receipt: `fulfilled`,
    row: { id: `current`, title: `Source ${value}` },
  }),
  driver: async ({ scenario, value }: ReplayHistory, observe) => {
    const { cache, boundary, reply, retireAt } = scenario
    const collectionId = `retired-replay-${value}`
    const adapter = createRecordingAdapter()
    const coordinator = createFailStopCoordinatorHarness(collectionId)
    const noticeContext = new AsyncLocalStorage<boolean>()
    const replyPending = createEventGate()
    const returnReply = createEventGate()
    const renewalStarted = createEventGate()
    const finishRenewal = createEventGate()
    const scopeStarted = createEventGate()
    const finishScope = createEventGate()
    const followUpStarted = createEventGate()
    const finishFollowUp = createEventGate()
    const acknowledge = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return acknowledge(id, tx, scoped)
    }

    let claims = 0
    const expiresAt = () => Date.now() + 59_000
    if (retireAt === `renewal`) {
      // This provider has no scheduler. Restart proceeds while the old
      // renewal waits. Only a scope started after retirement is held.
      adapter.isHydrationScopeScheduled = () => false
      adapter.runInHydrationScope = async (task) => {
        if (noticeContext.getStore() && claims === 2) {
          scopeStarted.resolve()
          await finishScope.promise
        }
        return task(adapter)
      }
    }
    const afterReplyRead =
      retireAt === `stream position` || retireAt === `later replay`
    if (afterReplyRead) {
      const holdFollowUp = async () => {
        followUpStarted.resolve()
        await finishFollowUp.promise
        if (claims === 2)
          observe(`provider callback returns`, replayState(scenario))
      }
      const readPosition = async (target: PersistedStorageTarget) => {
        if (
          noticeContext.getStore() &&
          target.kind === `managed` &&
          target.claimId === `1`
        ) {
          if (retireAt === `stream position`) await holdFollowUp()
          const version = retireAt === `later replay` ? 3 : 2
          return {
            latestTerm: 1,
            latestSeq: version,
            latestRowVersion: version,
          }
        }
        return undefined
      }
      const loadSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (target, options) => {
        const position = await readPosition(target)
        return { ...(await loadSnapshot(target, options)), ...position }
      }
      if (scenario.positionRead === `capability`)
        adapter.getStreamPosition = async (target) =>
          (await readPosition(target)) ??
          loadSnapshot(target, { includeRows: false })
      if (retireAt === `later replay`) {
        adapter.isHydrationScopeScheduled = () => false
        adapter.runInHydrationScope = (task) => {
          const scoped: HydrationPersistenceAdapter = {
            ...adapter,
            pullSince: async (target, fromVersion) => {
              if (
                target.kind !== `managed` ||
                target.claimId !== `1` ||
                fromVersion !== 2 ||
                !noticeContext.getStore()
              )
                throw new Error(
                  `Later replay did not read the old claim through the notice version`,
                )
              await holdFollowUp()
              return {
                latestRowVersion: 3,
                requiresFullReload: false,
                changedKeys: [],
                deletedKeys: [],
                deltas: [
                  {
                    txId: `later metadata write`,
                    latestRowVersion: 3,
                    changedRows: [],
                    deletedKeys: [],
                    rowMetadataMutations: [
                      { type: `set`, key: `peer`, value: { value: value + 1 } },
                    ],
                    collectionMetadataMutations: [],
                  },
                ],
              }
            },
          }
          return task(scoped)
        }
      }
    }
    if (cache === `managed`) {
      adapter.claimCacheGeneration = () =>
        Promise.resolve({
          storageCollectionId: collectionId,
          claimId: String(++claims),
          expiresAtMs: expiresAt(),
        })
      adapter.renewCacheGenerationClaim = async (_id, claimId) => {
        // Only the reply callback can hold this gate. The current source
        // and claim timer take the ordinary provider path.
        if (
          noticeContext.getStore() &&
          claimId === String(claims) &&
          (!afterReplyRead || claimId === `2`)
        ) {
          renewalStarted.resolve()
          await finishRenewal.promise
          if (retireAt === `renewal` && claimId === `1` && claims === 2)
            observe(`provider callback returns`, replayState(scenario))
        }
        return expiresAt()
      }
      adapter.releaseCacheGenerationClaim = () => Promise.resolve()
      adapter.rotateCacheGeneration = () =>
        Promise.reject(
          new Error(`Replay schedule unexpectedly rotated the cache`),
        )
    }
    coordinator.pullSince = async (_id, _version, _scope, claimId) => {
      if (claimId !== (cache === `managed` ? `1` : undefined))
        throw new Error(`Replay did not start with the initial run's authority`)
      replyPending.resolve()
      await returnReply.promise
      if (retireAt === `reply`)
        observe(`provider callback returns`, replayState(scenario))
      if (reply === `rejected`) throw new Error(`Peer replay failed`)
      const position = {
        type: `rpc:pullSince:res`,
        rpcId: `retiring-replay`,
        ok: true,
        latestRowVersion: 2,
        latestTerm: 1,
        latestSeq: 2,
      } as const
      return reply === `full`
        ? { ...position, requiresFullReload: true }
        : {
            ...position,
            requiresFullReload: false,
            changedKeys: [],
            deletedKeys: [],
            deltas: [],
          }
    }
    let source!: TodoSyncParams
    let started = createEventGate()
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            started.resolve()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )

    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(started.promise, `initial source ready`)
      const original = source
      if (afterReplyRead) {
        adapter.rows.set(`peer`, { id: `peer`, title: `Peer row` })
        adapter.rowMetadata.set(`peer`, {
          value: retireAt === `later replay` ? value + 1 : value,
        })
      }
      noticeContext.run(true, () =>
        coordinator.emit({
          type: `tx:committed`,
          term: 1,
          seq: 2,
          latestRowVersion: 2,
          txId: `notice-after-gap`,
          requiresFullReload: false,
          changedRows: [],
          deletedKeys: [],
          ...(afterReplyRead
            ? {
                rowMetadataMutations: [
                  { type: `set`, key: `peer`, value: { value } },
                ],
              }
            : {}),
        }),
      )
      await atPersistedOracleCheckpoint(
        replyPending.promise,
        `replay is in flight`,
      )
      if (retireAt === `renewal`) {
        returnReply.resolve()
        await atPersistedOracleCheckpoint(
          renewalStarted.promise,
          `old claim renewal is in flight`,
        )
      }
      if (afterReplyRead) {
        returnReply.resolve()
        await atPersistedOracleCheckpoint(
          followUpStarted.promise,
          `old ${retireAt} read is in flight`,
        )
      }
      if (boundary !== `same run`) {
        started = createEventGate()
        if (boundary === `cleanup`) {
          await collection.cleanup()
          collection.startSyncImmediate()
        } else {
          await collection.reload()
        }
        await atPersistedOracleCheckpoint(
          started.promise,
          `replacement source ready`,
        )
        if (source === original)
          throw new Error(`The original source controls survived retirement`)
      }
      const expectedClaims =
        cache === `managed` ? (boundary === `same run` ? 1 : 2) : 0
      if (claims !== expectedClaims)
        throw new Error(`The current source has the wrong cache authority`)

      const row = { id: `current`, title: `Source ${value}` }
      source.begin()
      source.write({ type: `insert`, value: row })
      const applied = source.commit()
      const receipt = Promise.resolve(applied).then(
        () => `fulfilled`,
        (error: unknown) => String(error),
      )
      const accepted = Promise.resolve(whenSyncAccepted(applied)).then(
        () => true,
        () => false,
      )
      const nextProviderWork =
        retireAt === `renewal` ? scopeStarted.promise : renewalStarted.promise
      if (retireAt === `renewal`) finishRenewal.resolve()
      else if (afterReplyRead) finishFollowUp.resolve()
      else returnReply.resolve()
      // A concurrent provider call may enter its gate while the source
      // still progresses. Leave the gate closed through the next event
      // turn so all runnable source work on this adapter can finish.
      const acceptedBeforeProviderRelease = await atPersistedOracleCheckpoint(
        Promise.race([
          accepted,
          nextProviderWork.then(async () => {
            await flushAsyncWork()
            return false
          }),
        ]),
        `source acceptance or new replay provider work`,
      )
      finishRenewal.resolve()
      finishScope.resolve()
      observe(
        `source applied receipt`,
        await atPersistedOracleCheckpoint(receipt, `source applied receipt`),
      )
      observe(`Collection status`, collection.status)
      observe(`source acceptance`, acceptedBeforeProviderRelease)
      observe(`visible row at receipt`, collection.base.get(row.id))
      observe(`durable row at receipt`, adapter.rows.get(row.id))
    } finally {
      returnReply.resolve()
      finishRenewal.resolve()
      finishScope.resolve()
      finishFollowUp.resolve()
      await collection.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const at = (cut: string) =>
      trace.find(({ checkpoint }) => checkpoint === cut)?.value
    return (
      differs(
        `Collection status`,
        replayLaw,
        at(`Collection status`),
        expected.status,
      ) ??
      differs(
        `source applied receipt`,
        replayLaw,
        at(`source applied receipt`),
        expected.receipt,
      ) ??
      (expected.allowRenewalBeforeAcceptance
        ? undefined
        : differs(
            `source acceptance`,
            replayLaw,
            at(`source acceptance`),
            true,
          )) ??
      differs(
        `visible row at receipt`,
        replayLaw,
        at(`visible row at receipt`),
        expected.row,
      ) ??
      differs(
        `durable row at receipt`,
        replayLaw,
        at(`durable row at receipt`),
        expected.row,
      ) ??
      pass
    )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `provider callback returns` ? [value as string] : [],
    ),
})

const baselineCuts = [
  `cleanup during resume position read`,
  `ordinary resume`,
] as const
type BaselineHistory = { cut: (typeof baselineCuts)[number]; value: number }
const baselineLaw = `a current baseline fulfills and a retired baseline may settle without a persistence error`

oracleProperty({
  id: `persistence.resume-baseline-cleanup-settlement`,
  law: {
    statement: `An ordinary resume baseline fulfills after the provider returns its snapshot. A baseline whose run retires at that cut may fulfill or abort. A fresh run can read its own baseline.`,
    authority: `Project glossary, cleanup and sync run. The persistence capability reads the baseline on behalf of one sync run.`,
    limits: `An on-demand source and controlled adapter. The adapter supplies the snapshot position through an accessor that synchronously requests cleanup on its first read.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.applyRowsToCollection`],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...baselineCuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_062],
    runs: 8,
    states: baselineCuts,
    constructed: baselineCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: BaselineHistory) => ({ ...history, cut }),
    })),
  },
  // The current source can continue its reconciliation only after its
  // baseline fulfills. A request owned by a retired run may abort.
  model: ({ cut, value }: BaselineHistory) => ({
    mayAbort: cut === `cleanup during resume position read`,
    rows: [
      cut === `ordinary resume`
        ? { id: `old`, title: `Old ${value}` }
        : { id: `fresh`, title: `Fresh ${value}` },
    ],
  }),
  driver: async ({ cut, value }: BaselineHistory, observe) => {
    const adapter = createRecordingAdapter([
      { id: `old`, title: `Old ${value}` },
    ])
    let started = createEventGate()
    let source!: TodoSyncParams
    let retireOnRead = false
    const readResumePosition = createEventGate()
    let cleanup: Promise<void> | undefined
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `resume-baseline-settlement-${value}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
            started.resolve()
          },
        },
        persistence: { adapter },
      }),
    )
    const loadSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      const snapshot = await loadSnapshot(...args)
      return {
        ...snapshot,
        get latestSeq() {
          if (args[1]?.includeRows) {
            readResumePosition.resolve()
            if (retireOnRead) cleanup ??= collection.cleanup()
          }
          return snapshot.latestSeq
        },
      }
    }

    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(started.promise, `source ready`)
      retireOnRead = cut === `cleanup during resume position read`
      const settlement = await source
        .metadata!.persistence!.hydrateBaseline()
        .then(
          () => `fulfilled`,
          (error: unknown) =>
            error instanceof Error && error.name === `AbortError`
              ? `aborted`
              : String(error),
        )
      await atPersistedOracleCheckpoint(
        readResumePosition.promise,
        `baseline read its resume position`,
      )
      if (retireOnRead) {
        if (!cleanup)
          throw new Error(`Resume position reader did not request cleanup`)
        await cleanup
        retireOnRead = false
        adapter.rows.clear()
        adapter.rows.set(`fresh`, { id: `fresh`, title: `Fresh ${value}` })
        started = createEventGate()
        collection.startSyncImmediate()
        await atPersistedOracleCheckpoint(started.promise, `fresh source ready`)
        await source.metadata!.persistence!.hydrateBaseline()
      }
      observe(`baseline receipt`, settlement)
      observe(`baseline rows`, [...collection.base.values()])
      observe(`reached`, cut)
    } finally {
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) => {
    const settlement = trace.find(
      (entry) => entry.checkpoint === `baseline receipt`,
    )?.value
    return (
      (expected.mayAbort && settlement === `aborted`
        ? undefined
        : differs(`baseline receipt`, baselineLaw, settlement, `fulfilled`)) ??
      differs(
        `baseline rows`,
        baselineLaw,
        trace.find((entry) => entry.checkpoint === `baseline rows`)?.value,
        expected.rows,
      ) ??
      pass
    )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
})

const reconciliationCuts = [
  `cleanup during row comparison`,
  `cleanup while reading collection metadata`,
  `cleanup while reading the first subset`,
  `ordinary comparison`,
  `unchanged rows with row metadata`,
  `unchanged rows while the reload read is held`,
  `cleanup while a full reload reads its position`,
  `provider failure in the current run`,
  `provider failure after cleanup`,
  `provider failure during cache rotation`,
] as const
type ReconciliationHistory = {
  cut: (typeof reconciliationCuts)[number]
  value: number
}
const reconciliationLaw = `only the current provider read can fail the Collection`
const reconciliationPublicationLaw = `an unchanged reconciliation preserves live metadata without publishing a new row batch`
const reconciliationAdmissionLaw = `retirement stops the old reconciliation from starting another provider read`
// An unchanged reconciliation owes no batch to the source Collection or to a
// live query over it, while its read is held and after it returns. A plain
// full-reload notice's scope that retires during its position-only read is
// retired the same way: once cleanup returns it starts no read of any kind,
// and the restarted run serves the current durable rows.
const unchangedReconciliationCuts = new Set<ReconciliationHistory[`cut`]>([
  `unchanged rows with row metadata`,
  `unchanged rows while the reload read is held`,
])

oracleProperty({
  id: `persistence.reconciliation-scope-cleanup-settlement`,
  law: {
    statement: `A reconciliation read failure for a live run and claim crashes the Collection. Cleanup or cache rotation can retire the read. Its provider scope then settles successfully, starts no further reads, and the current source serves its own rows; so does the scope of a plain full-reload notice retired during its position-only read. An unchanged reconciliation publishes no row batch to the source or to a live query over it, while its read is held or after it returns, and preserves the row metadata of unchanged rows. Row metadata exists only with its row (decision 23).`,
    authority: `Project glossary, reconciliation reload, crash, cleanup, sync run, and persisted cache claim. Sync metadata session decisions D9 and D15 (an unchanged row or kept value is not a write) and 23 (row metadata exists only with its row; it retired D16). PersistenceAdapter.runInHydrationScope exposes the supplied hydration callback's settlement to the provider.`,
    limits: `A controlled receiver with eager or on-demand demand. Cache rotation uses a managed claim. Cleanup may retire the read during collection metadata, the first of two retained subsets, a full reload's position-only read, or row comparison. The unchanged cases observe the Collection and live-query subscriptions and the source getter.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...reconciliationCuts),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_063],
    runs: 8,
    states: reconciliationCuts,
    constructed: reconciliationCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: ReconciliationHistory) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, value }: ReconciliationHistory) => ({
    settlement:
      cut === `provider failure in the current run`
        ? `Error: durable reconciliation read failed`
        : `fulfilled`,
    status: cut === `provider failure in the current run` ? `crashed` : `ready`,
    recovery:
      cut === `provider failure during cache rotation`
        ? `fulfilled`
        : undefined,
    publication: unchangedReconciliationCuts.has(cut)
      ? {
          changedKeys: [],
          liveChangedKeys: [],
          rowMetadata: { live: value },
        }
      : undefined,
    heldPublication:
      cut === `unchanged rows while the reload read is held`
        ? { changedKeys: [], liveChangedKeys: [] }
        : undefined,
    retiredSubsetReads:
      cut === `cleanup while reading collection metadata` ||
      cut === `cleanup while reading the first subset`
        ? 0
        : undefined,
    retiredReads:
      cut === `cleanup while a full reload reads its position` ? 0 : undefined,
    rows: [
      cut === `ordinary comparison`
        ? { id: `old`, title: `Peer ${value}` }
        : cut === `provider failure in the current run` ||
            unchangedReconciliationCuts.has(cut)
          ? { id: `old`, title: `Old ${value}` }
          : { id: `fresh`, title: `Fresh ${value}` },
    ],
  }),
  driver: async ({ cut, value }: ReconciliationHistory, observe) => {
    const adapter = createRecordingAdapter([
      { id: `old`, title: `Old ${value}` },
    ])
    const coordinator = createCoordinatorHarness()
    const collectionId = `reconciliation-scope-settlement-${value}`
    const noticeContext = new AsyncLocalStorage<boolean>()
    const sourceStarted = createEventGate()
    const readStarted = createEventGate()
    const finishRead = createEventGate()
    const settled = createEventGate()
    const rotates = cut === `provider failure during cache rotation`
    const retiresDuringMetadata =
      cut === `cleanup while reading collection metadata`
    const retiresDuringSubset = cut === `cleanup while reading the first subset`
    const retiresDuringPosition =
      cut === `cleanup while a full reload reads its position`
    const retiresDuringRead =
      retiresDuringMetadata || retiresDuringSubset || retiresDuringPosition
    const unchanged = unchangedReconciliationCuts.has(cut)
    const holdsUnchanged =
      cut === `unchanged rows while the reload read is held`
    const fails =
      rotates ||
      cut === `provider failure in the current run` ||
      cut === `provider failure after cleanup`
    const fresh = { id: `fresh`, title: `Fresh ${value}` }
    let settlement: string | undefined
    let cleanup: Promise<void> | undefined
    let unsubscribe: (() => void) | undefined
    const changedKeys: Array<string> = []
    const liveChangedKeys: Array<string> = []
    let retiredSubsetReads = 0
    let retiredReads = 0
    let retired = false
    let source!: TodoSyncParams
    adapter.runInHydrationScope = async (task) => {
      if (!noticeContext.getStore()) return task(adapter)
      try {
        const result = await task(adapter)
        settlement = `fulfilled`
        return result
      } catch (error) {
        settlement = String(error)
        throw error
      } finally {
        settled.resolve()
      }
    }
    const blockProviderRead = async () => {
      if (!noticeContext.getStore()) return
      readStarted.resolve()
      await finishRead.promise
      if (fails) throw new Error(`durable reconciliation read failed`)
    }
    if (retiresDuringPosition) {
      // Hold the notice scope's first position-only read, then count every
      // read the retired scope starts after cleanup returns.
      let holding = true
      const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (...args) => {
        if (noticeContext.getStore()) {
          if (retired) retiredReads++
          else if (holding && args[1]?.includeRows === false) {
            holding = false
            await blockProviderRead()
          }
        }
        return loadResumeSnapshot(...args)
      }
      const loadSubset = adapter.loadSubset.bind(adapter)
      adapter.loadSubset = async (...args) => {
        if (noticeContext.getStore() && retired) retiredReads++
        return loadSubset(...args)
      }
    }
    if (holdsUnchanged) {
      // Hold the reconciliation's first provider read of either kind.
      let holding = true
      const hold = async () => {
        if (!holding || !noticeContext.getStore()) return
        holding = false
        await blockProviderRead()
      }
      const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (...args) => {
        await hold()
        return loadResumeSnapshot(...args)
      }
      const loadSubset = adapter.loadSubset.bind(adapter)
      adapter.loadSubset = async (...args) => {
        await hold()
        return loadSubset(...args)
      }
    }
    if (fails || retiresDuringMetadata) {
      const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
      adapter.loadResumeSnapshot = async (...args) => {
        await blockProviderRead()
        return loadResumeSnapshot(...args)
      }
      const loadCollectionMetadata =
        adapter.loadCollectionMetadata!.bind(adapter)
      adapter.loadCollectionMetadata = async (...args) => {
        await blockProviderRead()
        return loadCollectionMetadata(...args)
      }
    }
    if (retiresDuringMetadata || retiresDuringSubset) {
      const readSubset = adapter.loadSubset
      adapter.loadSubset = async (...args) => {
        if (noticeContext.getStore()) {
          if (retired) retiredSubsetReads++
          else if (retiresDuringSubset) await blockProviderRead()
        }
        return readSubset(...args)
      }
    }
    if (rotates) {
      const claim = (storageCollectionId: string) => ({
        storageCollectionId,
        claimId: storageCollectionId,
        expiresAtMs: Date.now() + 60_000,
      })
      adapter.claimCacheGeneration = () => Promise.resolve(claim(collectionId))
      adapter.renewCacheGenerationClaim = (storageId) =>
        Promise.resolve(claim(storageId).expiresAtMs)
      adapter.releaseCacheGenerationClaim = () => Promise.resolve()
      adapter.rotateCacheGeneration = () =>
        Promise.resolve(claim(`${collectionId}-rotated`))
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        syncMode: rotates || retiresDuringSubset ? `on-demand` : `eager`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
            sourceStarted.resolve()
            return {
              loadSubset: () => true,
              restartAfterScopedRecovery: () => {},
            }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    // Durable metadata of an in-view row. A rowless set writes nothing
    // (decision 23), so the unchanged case names a row that the preload loads.
    if (unchanged) adapter.rowMetadata.set(`old`, { live: value })
    try {
      if (rotates || retiresDuringSubset) {
        collection.startSyncImmediate()
        await atPersistedOracleCheckpoint(sourceStarted.promise, `source ready`)
        if (retiresDuringSubset) {
          await collection._sync.loadSubset({ limit: 1 })
          await collection._sync.loadSubset({ limit: 2 })
        }
      } else {
        await collection.preload()
        if (!collection.has(`old`)) throw new Error(`Old row was not preloaded`)
      }
      if (unchanged) {
        const live = createLiveQueryCollection((q) =>
          q.from({ row: collection }),
        )
        await atPersistedOracleCheckpoint(live.preload(), `live query ready`)
        const subscription = collection.subscribeChanges((changes) => {
          changedKeys.push(...changes.map(({ key }) => key))
        })
        const liveSubscription = live.subscribeChanges((changes) => {
          liveChangedKeys.push(...changes.map(({ key }) => String(key)))
        })
        unsubscribe = () => {
          subscription.unsubscribe()
          liveSubscription.unsubscribe()
          void live.cleanup()
        }
      }
      if (!fails && !unchanged && !retiresDuringRead) {
        adapter.rows.set(`old`, {
          id: `old`,
          get title() {
            if (cut === `cleanup during row comparison`)
              cleanup ??= collection.cleanup()
            return `Peer ${value}`
          },
        })
      }
      noticeContext.run(true, () =>
        coordinator.emit(
          {
            type: `tx:committed`,
            term: 1,
            seq: 1,
            latestRowVersion: 1,
            txId: `reconciliation`,
            requiresFullReload: true,
            // A plain full-reload notice reaches the same reload scope.
            ...(retiresDuringPosition
              ? {}
              : { reconciliationReload: true as const }),
          },
          undefined,
          collection.id,
        ),
      )
      let rotating: Promise<string> | undefined
      if (holdsUnchanged) {
        await atPersistedOracleCheckpoint(
          readStarted.promise,
          `reconciliation read held`,
        )
        await flushAsyncWork()
        observe(`held reconciliation publication`, {
          changedKeys: [...changedKeys],
          liveChangedKeys: [...liveChangedKeys],
        })
        finishRead.resolve()
      }
      if (fails || retiresDuringRead) {
        await atPersistedOracleCheckpoint(
          readStarted.promise,
          `provider read entered`,
        )
        if (cut === `provider failure after cleanup` || retiresDuringRead) {
          await collection.cleanup()
          retired = true
        }
        if (rotates) {
          rotating = source.metadata!.persistence!.startScopedRecovery!().then(
            () => `fulfilled`,
            (error: unknown) => String(error),
          )
        }
        finishRead.resolve()
      }
      await atPersistedOracleCheckpoint(
        settled.promise,
        `provider scope settled`,
      )
      let recovery: string | undefined
      if (rotating) {
        recovery = await atPersistedOracleCheckpoint(
          rotating,
          `cache rotation settles`,
        )
        if (recovery === `fulfilled`) {
          source.begin()
          source.write({ type: `insert`, value: fresh })
          await atPersistedOracleCheckpoint(
            Promise.resolve(source.commit()).catch(() => undefined),
            `rotated source commit settles`,
          )
        }
      }
      if (cut === `cleanup during row comparison`) {
        if (!cleanup) throw new Error(`Row comparison did not request cleanup`)
        await cleanup
      }
      if (
        cut === `cleanup during row comparison` ||
        cut === `provider failure after cleanup` ||
        retiresDuringRead
      ) {
        adapter.rows.clear()
        adapter.rows.set(fresh.id, fresh)
        if (retiresDuringSubset) {
          collection.startSyncImmediate()
          await atPersistedOracleCheckpoint(
            Promise.resolve(collection._sync.loadSubset({})),
            `fresh subset`,
          )
        } else {
          await atPersistedOracleCheckpoint(
            collection.preload(),
            `fresh preload`,
          )
        }
      }
      // The notice continuation can report a current failure after the
      // provider has observed its scope settle.
      await flushAsyncWork()
      observe(`scope settlement`, {
        settlement,
        status: collection.status,
        recovery,
        rows: [...collection.base.values()].map(({ id, title }) => ({
          id,
          title,
        })),
      })
      if (unchanged)
        observe(`reconciliation publication`, {
          changedKeys,
          liveChangedKeys,
          rowMetadata: source.metadata?.row.get(`old`),
        })
      if (retiresDuringMetadata || retiresDuringSubset)
        observe(`subset reads after retirement`, retiredSubsetReads)
      if (retiresDuringPosition)
        observe(`storage reads after retirement`, retiredReads)
      observe(`reached`, cut)
    } finally {
      unsubscribe?.()
      finishRead.resolve()
      await collection.cleanup()
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      `reconciliation publication`,
      reconciliationPublicationLaw,
      trace.find((entry) => entry.checkpoint === `reconciliation publication`)
        ?.value,
      expected.publication,
    ) ??
    differs(
      `held reconciliation publication`,
      reconciliationPublicationLaw,
      trace.find(
        (entry) => entry.checkpoint === `held reconciliation publication`,
      )?.value,
      expected.heldPublication,
    ) ??
    differs(
      `subset reads after retirement`,
      reconciliationAdmissionLaw,
      trace.find(
        (entry) => entry.checkpoint === `subset reads after retirement`,
      )?.value,
      expected.retiredSubsetReads,
    ) ??
    differs(
      `storage reads after retirement`,
      reconciliationAdmissionLaw,
      trace.find(
        (entry) => entry.checkpoint === `storage reads after retirement`,
      )?.value,
      expected.retiredReads,
    ) ??
    differs(
      `scope settlement`,
      reconciliationLaw,
      trace.find((entry) => entry.checkpoint === `scope settlement`)?.value,
      {
        settlement: expected.settlement,
        status: expected.status,
        recovery: expected.recovery,
        rows: expected.rows,
      },
    ) ??
    pass,
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached` ? [value as string] : [],
    ),
  calibrations: [
    {
      name: `a held unchanged reconciliation cannot publish to a live query`,
      law: reconciliationPublicationLaw,
      history: { constructed: `unchanged rows while the reload read is held` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `held reconciliation publication`
            ? {
                ...entry,
                value: { changedKeys: [], liveChangedKeys: [`old`] },
              }
            : entry,
        ),
    },
    {
      name: `a retired full reload cannot start another storage read`,
      law: reconciliationAdmissionLaw,
      history: {
        constructed: `cleanup while a full reload reads its position`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `storage reads after retirement`
            ? { ...entry, value: 1 }
            : entry,
        ),
    },
  ],
})

// A transport can dispatch a notice before it unregisters its callback.
// The callback still belongs to the subscription that received it. A
// rejection during subscribe also ends the work that subscription started.
const deliveryCuts = [
  `live subscription`,
  `delivery after cleanup`,
  `delivery after reattachment`,
  `subscription succeeds after dispatch`,
  `subscription fails after dispatch`,
] as const
type DeliveryCut = { cut: (typeof deliveryCuts)[number]; version: number }
const deliveryLaw = `retired subscriptions start no peer replay`

oracleProperty<DeliveryCut, unknown>({
  id: `persistence.peer-delivery-belongs-to-its-subscription`,
  law: {
    statement: `A notice dispatched to a coordinator subscription can start replay while that subscription is live. Delayed delivery after cleanup or reattachment starts no replay. A notice delivered during setup starts replay only after setup succeeds. The replacement subscription can still receive notices.`,
    authority: `The Collection cleanup and sync-run contracts in the project glossary and the persistence provider's subscription boundary.`,
    limits: `A controlled eager receiver. One valid gap notice dispatched while a subscription is live, then delivered before cleanup, after cleanup, after reattachment, or during successful or failed subscription setup.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.attachCoordinatorSubscription`,
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...deliveryCuts),
      version: fc.integer({ min: 2, max: 100 }),
    }),
    fixedSeeds: [2_220_090],
    runs: 8,
    states: deliveryCuts,
    constructed: deliveryCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut }) => ({
    setup: cut === `subscription fails after dispatch` ? `failed` : `ready`,
    deliveredReplay:
      cut === `live subscription` ||
      cut === `subscription succeeds after dispatch`
        ? 1
        : 0,
    replayDuringSetup: 0,
    nextReplay: cut === `delivery after reattachment` ? 1 : 0,
  }),
  driver: async ({ cut, version }, observe) => {
    const id = `peer-subscription-${version}`
    const coordinator = createCoordinatorHarness()
    const adapter = createRecordingAdapter()
    const onMessage: Array<(message: ProtocolEnvelope<unknown>) => void> = []
    const payload = {
      type: `tx:committed`,
      txId: `gap-notice`,
      term: 1,
      seq: version,
      latestRowVersion: version,
      requiresFullReload: true,
    } satisfies TxCommitted
    const message: ProtocolEnvelope<unknown> = {
      v: 1,
      dbName: `test-db`,
      collectionId: id,
      senderId: `peer`,
      ts: 0,
      payload,
    }

    let replayDuringSetup = 0
    const subscribe = coordinator.subscribe
    coordinator.subscribe = (storageId, deliver) => {
      onMessage.push(deliver)
      if (
        cut === `subscription succeeds after dispatch` ||
        cut === `subscription fails after dispatch`
      ) {
        deliver(message)
        replayDuringSetup = coordinator.pullSinceCalls
      }
      if (cut === `subscription fails after dispatch`)
        throw new Error(`subscription failed during setup`)
      return subscribe(storageId, deliver)
    }
    coordinator.setPullSinceResponse({
      type: `rpc:pullSince:res`,
      rpcId: `pending-peer-replay`,
      ok: true,
      latestTerm: 1,
      latestSeq: version,
      latestRowVersion: version,
      requiresFullReload: true,
    })

    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        sync: { sync: (source) => source.markReady() },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      const setup = await collection.preload().then(
        () => `ready`,
        () => `failed`,
      )
      const dispatch = onMessage[0]
      if (
        cut === `delivery after cleanup` ||
        cut === `delivery after reattachment`
      )
        await collection.cleanup()
      if (cut === `delivery after reattachment`) await collection.preload()
      if (cut !== `subscription succeeds after dispatch`) dispatch?.(message)
      await flushAsyncWork()
      const deliveredReplay = coordinator.pullSinceCalls

      if (cut === `delivery after reattachment`) {
        coordinator.emit(payload, message.senderId, id)
        await flushAsyncWork()
      }
      observe(`subscription delivery reached`, cut)
      observe(`peer replay after delivery`, {
        setup,
        deliveredReplay,
        replayDuringSetup,
        nextReplay: coordinator.pullSinceCalls - deliveredReplay,
      })
    } finally {
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `subscription delivery reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `peer replay after delivery`,
      deliveryLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `peer replay after delivery`,
      )?.value,
      expected,
    ) ?? pass,
})

// A new run can acquire the same request object while the old peer read
// unwinds. Only the new run's own read can make that request synchronous.
const retainedRequestCuts = [
  `reload from the peer row callback`,
  `reload after peer publication`,
] as const
type RetainedRequest = {
  cut: (typeof retainedRequestCuts)[number]
  rank: number
}
const retainedRequestLaw = `a retired reload cannot warm new demand`

oracleProperty<RetainedRequest, unknown>({
  id: `persistence.retired-reload-cannot-warm-new-demand`,
  law: {
    statement: `A fresh acquisition of the same demand waits for its own storage read. The old peer reload cannot make a repeated acquisition settle synchronously before that fresh read.`,
    authority: `The Collection cleanup, sync-run, and acquisition contracts in the project glossary and the persistence read admission law.`,
    limits: `A local-only on-demand Collection, one reused request object, and an unscheduled provider. Gate the fresh acquisition at the storage scope before hydration starts.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.loadHydratedSubset`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...retainedRequestCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_091],
    runs: 8,
    states: retainedRequestCuts,
    constructed: retainedRequestCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ rank }) => ({
    laterLoadIsSynchronous: false,
    finalRow: { id: `a`, title: `Peer row ${rank}` },
  }),
  driver: async ({ cut, rank }, observe) => {
    const id = `retired-reload-tail-${rank}`
    const options = {}
    const coordinator = createCoordinatorHarness()
    const adapter = createRecordingAdapter([{ id: `a`, title: `Old row` }])
    const reloadEntered = createEventGate()
    const freshScopeEntered = createEventGate()
    const releaseFreshScope = createEventGate()
    const value = { id: `a`, title: `Peer row ${rank}` }
    let reloading = false
    let reload: Promise<void> | undefined
    let replacementScopes = 0
    const acquisitions: Array<true | Promise<void>> = []
    adapter.isHydrationScopeScheduled = () => false
    adapter.runInHydrationScope = async (run) => {
      // The restarted local-only Collection takes one startup scope. The
      // first requested subset waits at the next scope, before hydration.
      if (reloading && ++replacementScopes === 2) {
        freshScopeEntered.resolve()
        await releaseFreshScope.promise
      }
      return run(adapter)
    }
    const startReplacement = () => {
      reloading = true
      reload = collection.reload()
      acquisitions.push(collection._sync.loadSubset(options))
      reloadEntered.resolve()
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        syncMode: `on-demand`,
        getKey: (row) => {
          if (
            !reloading &&
            cut === `reload from the peer row callback` &&
            row.title === value.title
          )
            startReplacement()
          return row.id
        },
        persistence: { adapter, coordinator },
      }),
    )
    try {
      collection.startSyncImmediate()
      await collection.stateWhenReady()
      await collection._sync.loadSubset(options)
      adapter.rows.set(value.id, value)
      coordinator.emit(
        {
          type: `tx:committed`,
          txId: `peer-row`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          changedRows: [{ key: value.id, value }],
          deletedKeys: [],
          rowMetadataMutations: [],
          requiresFullReload: false,
        },
        undefined,
        id,
      )
      if (cut === `reload after peer publication`) {
        await flushAsyncWork()
        startReplacement()
      }
      await atPersistedOracleCheckpoint(
        reloadEntered.promise,
        `fresh run started`,
      )
      await atPersistedOracleCheckpoint(
        freshScopeEntered.promise,
        `fresh acquisition has not reached storage`,
      )
      await flushAsyncWork()
      const laterLoad = collection._sync.loadSubset(options)
      acquisitions.push(laterLoad)
      observe(`retired reload demand reached`, cut)
      releaseFreshScope.resolve()
      await Promise.all([reload, ...acquisitions])
      observe(`fresh demand's receipt and final row`, {
        laterLoadIsSynchronous: laterLoad === true,
        finalRow: collection.base.get(value.id),
      })
    } finally {
      releaseFreshScope.resolve()
      await collection.cleanup()
      await Promise.allSettled([reload, ...acquisitions])
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `retired reload demand reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `fresh demand's receipt and final row`,
      retainedRequestLaw,
      trace.find(
        ({ checkpoint }) =>
          checkpoint === `fresh demand's receipt and final row`,
      )?.value,
      expected,
    ) ?? pass,
})
