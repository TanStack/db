import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { eq, gte } from '../../src/query/builder/functions.js'
import { createEffect } from '../../src/query/effect.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises } from '../utils.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type {
  LoadSubsetOptions,
  Subscription,
  SyncConfig,
} from '../../src/types.js'

type Row = { id: number; rank: number }
type Marker = { id: number; rowId: number }

export type JoinedReplayHistory = {
  receiver: `collection` | `effect`
  limit: 1 | 2
  indexed: boolean
  trigger: `explicit` | `retirement` | `reload`
  holdJoined: boolean
  answer: `complete` | `refill` | `refill-rejection`
  initial: ReadonlyArray<Row>
  replacement: ReadonlyArray<Row>
  eligible: ReadonlyArray<number>
  /** Authored rows whose order change starts the held bounded repair. */
  repairKeys?: ReadonlyArray<number>
  /** Generator dimension: which source prefix first reaches an eligible row. */
  initialEligibility?: `early` | `late`
  literalRoot?: boolean
  /** Replace a still-held replay attempt or retire its complete sync run. */
  replaceHeldReplayVia?: `truncate` | `reload`
  /** Start the successor from the predecessor's actual ready notification. */
  successorAt?: `held predecessor` | `predecessor ready`
  /** A later valid order mutation checks that successor coverage stays usable. */
  nextUse?: { type: `update`; value: Row }
  retirementWrite?: { backgroundKey: number; deleteKey?: number }
  move?: { offset: number; limit: number }
  laterReplay?: {
    rows: ReadonlyArray<Row>
    subsequentWrite?:
      { type: `update`; value: Row } | { type: `delete`; key: number }
    outcome: `fulfills` | `rejects`
    obsoleteRefill: `fulfills` | `rejects`
  }
}

type MoveOutcome = `pending` | `fulfilled` | `rejected` | `different error`

type Cut = {
  rows: Array<Row>
  publications: Array<Array<Row>>
  installed: Array<Row>
  window?: JoinedReplayHistory[`move`]
  moveOutcome?: MoveOutcome
}

type SourceRequestShape = {
  ordered: boolean
  cursor: boolean
  filtered: boolean
  limit: number | undefined
}

export type ReplayRepairRequest = {
  refetch: boolean
  ordered: boolean
  cursor: boolean
  limit: number | undefined
  /** Plain-data denotation of the effective where and cursor predicates. */
  rankProbes: Array<{ rank: number; boundary: boolean; matches: boolean }>
}

export type JoinedReplayTrace = {
  initial: Array<Row>
  initialInstalled: Array<Row>
  initialRequestShapes: Array<SourceRequestShape>
  waitingForReplay: Cut
  afterReplayAnswers: Cut
  waitingForRefill: Cut
  settled: Cut
  repairStarted: boolean
  replayRequests: number
  replayRequestShapes: Array<SourceRequestShape>
  appliedReplayRequests: Array<
    SourceRequestShape & { installed: Array<Row>; readySuccessor?: boolean }
  >
  joinedDemandHeld: boolean
  rootReadyWhileJoined: boolean
  heldRefill: boolean
  postReplayRequests: Array<ReplayRepairRequest>
  firstRefillReturnedTrue: boolean
  repeatedReplay?: {
    obsoleteAborted: boolean
    successorStarted: boolean
    sharedCompletion: boolean
    previousCompletion: `pending` | `fulfilled` | `aborted` | `different error`
    currentCompletionPending: boolean
    held: Cut
    error: `none` | `originating error` | `different error`
  }
  readyReplay?: {
    listenerRan: boolean
    predecessorReady: boolean
    predecessorInstalled: Array<Row>
    predecessorPublic?: Pick<Cut, `rows` | `publications`>
    predecessorPostReplayRequests: number
    staleCallbackOpportunity: boolean
    successorSettled: boolean
    predecessorDemands: Array<ReplayRepairRequest>
    heldSuccessorDemands: Array<ReplayRepairRequest>
    nextRepair?: {
      rows: Array<Row>
      requests: Array<ReplayRepairRequest>
      publications: Array<Array<Row>>
    }
  }
  retirementDelete?: {
    before: Array<Row>
    applied: boolean
    requestIndex: number
  }
  reportedError: `none` | `originating error` | `different error`
  rowsAtMoveFulfillment?: Array<Row>
  windowAtMoveFulfillment?: JoinedReplayHistory[`move`]
  laterReplay?: {
    held: Cut
    started: boolean
    obsoleteAborted: boolean
    obsoleteStillPending: boolean
    settledError: JoinedReplayTrace[`reportedError`]
    afterObsoleteSettlement: Cut
    nextRepair?: {
      rows: Array<Row>
      requests: Array<ReplayRepairRequest>
    }
  }
}

type Sync<T extends object> = Parameters<SyncConfig<T, number>[`sync`]>[0]

function queryMatches(options: LoadSubsetOptions, row: Row | Marker): boolean {
  return (
    (options.where === undefined ||
      evaluateReferenceExpression(options.where, row) === true) &&
    (options.cursor === undefined ||
      evaluateReferenceExpression(options.cursor.whereFrom, row) === true)
  )
}

function snapshot(rows: Iterable<Row>): Array<Row> {
  return Array.from(rows, ({ id, rank }) => ({ id, rank })).sort(
    (left, right) => left.rank - right.rank,
  )
}

// Both query receivers use the same provider history. The adapter applies each
// exact demand independently of the query's local join. It can hold the
// original repair, replay, joined acquisition, and subsequent root refill at
// different cuts. The root subscription is supplied by the public adapter API.
export async function receiveJoinedReplay(
  history: JoinedReplayHistory,
): Promise<JoinedReplayTrace> {
  let rootSync!: Sync<Row>
  let rootSubscription: Subscription | undefined
  let providerRows = history.initial
  const installed = new Map<number, Row>()
  const installedMarkers = new Set<number>()
  const markers = history.eligible.map((id) => ({ id, rowId: id }))
  const repair = createDeferred<void>()
  const replay = createDeferred<void>()
  const readySuccessor = createDeferred<void>()
  const laterReplay = createDeferred<void>()
  const joined = createDeferred<void>()
  const refill = createDeferred<void>()
  const failure = new Error(`root refill rejected`)
  const laterFailure = new Error(`second root replay rejected`)
  const requests = {
    phase: `initial` as
      `initial` | `repair` | `replay` | `later replay` | `after replay`,
    repairStarted: false,
    replay: 0,
    laterReplay: 0,
    pendingJoined: 0,
    pendingRefill: 0,
    firstRefillReturnedTrue: false,
  }
  const postReplayRequests: JoinedReplayTrace[`postReplayRequests`] = []
  const nextRepairRequests: Array<ReplayRepairRequest> = []
  // This rank-only fixture authors every possible request boundary. Probe its
  // immediate neighbors and exterior too: an unlimited >= request must not
  // masquerade as an exact-rank tie merely because it has a predicate. The
  // trace retains denotation, not production IR instances or classifications.
  // These finite probes distinguish this grammar's rank boundaries; they do
  // not prove arbitrary predicates over the real numbers equivalent.
  const boundaryRanks = new Set([
    ...history.initial.map(({ rank }) => rank),
    ...history.replacement.map(({ rank }) => rank),
    ...(history.repairKeys ?? [history.initial[0]!.id]).map(
      (_, index) =>
        Math.max(...history.initial.map(({ rank }) => rank)) + 1 + index,
    ),
    ...(history.laterReplay?.rows.map(({ rank }) => rank) ?? []),
    ...(history.laterReplay?.subsequentWrite?.type === `update`
      ? [history.laterReplay.subsequentWrite.value.rank]
      : []),
    ...(history.nextUse ? [history.nextUse.value.rank] : []),
  ])
  const rankProbes = Array.from(
    new Set([
      ...Array.from(boundaryRanks).flatMap((rank) => [
        rank - 0.5,
        rank,
        rank + 0.5,
      ]),
      Math.min(...boundaryRanks) - 1,
      Math.max(...boundaryRanks) + 1,
    ]),
  ).sort((left, right) => left - right)
  const describeRepairRequest = (
    options: LoadSubsetOptions,
  ): ReplayRepairRequest => ({
    refetch: options.refetch === true,
    ordered: options.orderBy !== undefined,
    cursor: options.cursor !== undefined,
    limit: options.limit,
    rankProbes: rankProbes.map((rank) => ({
      rank,
      boundary: boundaryRanks.has(rank),
      matches: queryMatches(options, { id: history.initial[0]!.id, rank }),
    })),
  })
  const initialRequestShapes: Array<SourceRequestShape> = []
  const replayRequestShapes: JoinedReplayTrace[`replayRequestShapes`] = []
  const appliedReplayRequests: JoinedReplayTrace[`appliedReplayRequests`] = []
  let refillSignal: AbortSignal | undefined
  const pendingRefillSignals = new Set<AbortSignal | undefined>()
  let replacedReloadRows = false
  const replaySignals: Array<AbortSignal> = []
  const sourceAcquisitions: Array<LoadSubsetOptions> = []
  const replayCompletions: Array<Promise<void>> = []
  const completionVerdicts = new Map<
    Promise<void>,
    NonNullable<JoinedReplayTrace[`repeatedReplay`]>[`previousCompletion`]
  >()
  let retirementDelete: JoinedReplayTrace[`retirementDelete`]
  const readyReplay: JoinedReplayTrace[`readyReplay`] =
    history.successorAt === `predecessor ready`
      ? {
          listenerRan: false,
          predecessorReady: false,
          predecessorInstalled: [],
          predecessorPostReplayRequests: 0,
          staleCallbackOpportunity: false,
          successorSettled: false,
          predecessorDemands: [],
          heldSuccessorDemands: [],
        }
      : undefined
  let readyReentryArmed = false
  let readySuccessorStarted = false
  let readyPredecessor: Promise<void> | undefined
  let readyCurrent: Promise<void> | undefined
  const readyUnsubscribers: Array<() => void> = []

  const truncateTo = (rows: ReadonlyArray<Row>) => {
    providerRows = rows
    installed.clear()
    rootSync.begin()
    rootSync.truncate()
    return rootSync.commit()
  }
  const startReplay = () => {
    requests.phase = `replay`
    return truncateTo(history.replacement)
  }

  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: history.indexed ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        rootSync = operations
        operations.markReady()
        const deliver = (
          options: LoadSubsetOptions,
        ): ReturnType<Sync<Row>[`commit`]> => {
          if (options.signal?.aborted) return true
          const offset = options.cursor ? 0 : (options.offset ?? 0)
          const page = providerRows
            .filter((row) => queryMatches(options, row))
            .sort((left, right) => left.rank - right.rank)
            .slice(
              offset,
              options.limit === undefined ? undefined : offset + options.limit,
            )
          operations.begin()
          // Reload preserves rows across sync runs. The new provider applies
          // its removals together with its first replacement answer.
          if (
            history.trigger === `reload` &&
            requests.phase === `replay` &&
            !replacedReloadRows
          ) {
            replacedReloadRows = true
            for (const key of installed.keys())
              operations.write({ type: `delete`, key })
            installed.clear()
          }
          for (const value of page) {
            if (installed.get(value.id) === value) continue
            operations.write({
              type: installed.has(value.id) ? `update` : `insert`,
              value: { ...value },
            })
            installed.set(value.id, value)
          }
          return operations.commit(options.signal)
        }
        const acquire = async (
          options: LoadSubsetOptions,
          phase: typeof requests.phase,
          isReplayDemand: boolean,
          replayGate: typeof replay,
        ) => {
          if (phase === `after replay`)
            nextRepairRequests.push(describeRepairRequest(options))
          if (phase === `later replay`) {
            requests.laterReplay++
            await laterReplay.promise
          }
          if (phase === `repair`) {
            requests.repairStarted ||=
              options.refetch === true &&
              options.orderBy !== undefined &&
              options.limit === history.limit &&
              options.cursor === undefined
            if (history.trigger !== `retirement`) await repair.promise
          }
          if (isReplayDemand) {
            requests.replay++
            if (options.signal) replaySignals.push(options.signal)
            await replayGate.promise
          } else if (
            phase === `replay` &&
            (history.answer !== `complete` || retirementDelete?.applied)
          ) {
            refillSignal ??= options.signal
            requests.pendingRefill++
            pendingRefillSignals.add(options.signal)
            try {
              await refill.promise
            } finally {
              requests.pendingRefill--
              pendingRefillSignals.delete(options.signal)
            }
            if (
              history.answer === `refill-rejection` ||
              history.laterReplay?.obsoleteRefill === `rejects`
            )
              throw failure
          }
          // A superseded held response is already aborted before provider
          // entry. A current response can release its own lease when
          // commit publishes, so judge admission before awaiting that receipt.
          const currentReplayResponse =
            isReplayDemand && !options.signal?.aborted
          await deliver(options)
          if (currentReplayResponse)
            appliedReplayRequests.push({
              ordered: options.orderBy !== undefined,
              cursor: options.cursor !== undefined,
              filtered: options.where !== undefined,
              limit: options.limit,
              installed: snapshot(source.values()),
              readySuccessor: replayGate === readySuccessor,
            })
          if (
            phase === `later replay` &&
            history.laterReplay?.outcome === `rejects` &&
            !options.signal?.aborted
          )
            throw laterFailure
        }
        return {
          loadSubset: (options) => {
            sourceAcquisitions.push(options)
            rootSubscription = options.subscription
            const phase = requests.phase
            const replayGate = readySuccessorStarted ? readySuccessor : replay
            const isReplayDemand = phase === `replay` && replayGate.isPending()
            if (isReplayDemand && readyReplay && readySuccessorStarted)
              readyReplay.heldSuccessorDemands.push(
                describeRepairRequest(options),
              )
            if (phase === `initial` || isReplayDemand) {
              const shape = {
                ordered: options.orderBy !== undefined,
                cursor: options.cursor !== undefined,
                filtered: options.where !== undefined,
                limit: options.limit,
              }
              if (phase === `initial`) initialRequestShapes.push(shape)
              else replayRequestShapes.push(shape)
            }
            if (phase === `replay` && !isReplayDemand) {
              postReplayRequests.push(describeRepairRequest(options))
              if (history.literalRoot && postReplayRequests.length === 1) {
                const result = deliver(options)
                requests.firstRefillReturnedTrue = result === true
                return result
              }
            }
            return acquire(options, phase, isReplayDemand, replayGate)
          },
          unloadSubset: () => {
            const key = history.retirementWrite?.deleteKey
            if (
              key !== undefined &&
              retirementDelete === undefined &&
              requests.phase === `replay` &&
              !replay.isPending() &&
              installed.has(key)
            ) {
              // This provider delete is independent of the lease it unloads.
              const deleted = {
                before: snapshot(source.values()),
                applied: true,
                requestIndex: postReplayRequests.length,
              }
              retirementDelete = deleted
              providerRows = providerRows.filter(({ id }) => id !== key)
              installed.delete(key)
              operations.begin()
              operations.write({ type: `delete`, key })
              deleted.applied = operations.commit() === true
            }
            if (requests.phase === `repair` && history.trigger === `retirement`)
              void startReplay()
          },
        }
      },
    },
  })
  if (history.replaceHeldReplayVia) {
    const subscribe = source.subscribeChanges.bind(source)
    source.subscribeChanges = (callback, options) => {
      const subscription = subscribe(callback, {
        ...options,
        onTruncateReplayStart: (completion) => {
          replayCompletions.push(completion)
          if (!completionVerdicts.has(completion)) {
            completionVerdicts.set(completion, `pending`)
            void completion.then(
              () => {
                completionVerdicts.set(completion, `fulfilled`)
              },
              (error: unknown) => {
                completionVerdicts.set(
                  completion,
                  error instanceof Error && error.name === `AbortError`
                    ? `aborted`
                    : `different error`,
                )
              },
            )
          }
          options?.onTruncateReplayStart?.(completion)
          // This observer is installed AFTER the real consumer's follower.
          // When A settles, it supplies a positive native microtask cut after
          // A's production success callback had its opportunity to run. B's
          // own native completion and adapter gate still remain held there.
          if (readyReplay)
            void completion.then(
              () => {
                if (
                  completion === readyPredecessor &&
                  readySuccessorStarted &&
                  readyCurrent !== undefined &&
                  readyCurrent !== completion &&
                  readySuccessor.isPending() &&
                  rootSubscription?.status === `loadingSubset`
                )
                  readyReplay.staleCallbackOpportunity = true
              },
              () => {},
            )
        },
      })
      if (readyReplay)
        readyUnsubscribers.push(
          subscription.on(`status:ready`, () => {
            if (!readyReentryArmed) return
            readyReentryArmed = false
            readyReplay.listenerRan = true
            readyReplay.predecessorReady = subscription.status === `ready`
            readyReplay.predecessorInstalled = snapshot(source.values())
            const preceding = cut()
            readyReplay.predecessorPublic = {
              rows: preceding.rows,
              publications: preceding.publications,
            }
            readyReplay.predecessorPostReplayRequests =
              postReplayRequests.length
            // A Collection's replay publication can start its owed refill
            // before its ready event. That is already retained demand when
            // B begins, even though A's adapter gate has stopped being held.
            // Snapshot every actual live lease at this exact handoff.
            readyReplay.predecessorDemands = sourceAcquisitions
              .filter((acquisition) => acquisition.signal?.aborted === false)
              .map(describeRepairRequest)
            readyPredecessor = replayCompletions.at(-1)
            readySuccessorStarted = true
            // The real ready event runs synchronously after A resolves its
            // completion and before its queued Promise reactions. B starts
            // in that interval, through the public source operation.
            if (history.replaceHeldReplayVia === `reload`) void source.reload()
            else void startReplay()
            readyCurrent = replayCompletions.at(-1)
          }),
        )
      return subscription
    }
  }
  const markerSource = createCollection<Marker, number>({
    getKey: (marker) => marker.id,
    syncMode: `on-demand`,
    sync: {
      sync: (operations) => {
        operations.markReady()
        return {
          loadSubset: (options) => {
            const deliver = () => {
              if (options.signal?.aborted) return true
              operations.begin()
              for (const value of markers) {
                if (
                  installedMarkers.has(value.id) ||
                  !queryMatches(options, value)
                )
                  continue
                installedMarkers.add(value.id)
                operations.write({ type: `insert`, value })
              }
              return operations.commit(options.signal)
            }
            if (!history.holdJoined) return deliver()
            return (async () => {
              if (requests.phase === `replay` && joined.isPending()) {
                requests.pendingJoined++
                await joined.promise
                requests.pendingJoined--
              }
              await deliver()
            })()
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ row: source })
      .leftJoin({ marker: markerSource }, ({ row, marker }) =>
        eq(row.id, marker.rowId),
      )
      .where(({ marker }) => gte(marker.rowId, 0))
      .orderBy(({ row }) => row.rank)
      .limit(history.limit)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))

  const effectRows = new Map<number, Row>()
  const errors: Array<unknown> = []
  const publications: Array<Array<Row>> = []
  const makeLive = () => createLiveQueryCollection(query)
  let live: ReturnType<typeof makeLive> | undefined
  let subscription:
    ReturnType<ReturnType<typeof makeLive>[`subscribeChanges`]> | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  const visible = () =>
    live
      ? live.toArray.map(({ id, rank }) => ({ id, rank }))
      : snapshot(effectRows.values())
  const move: {
    outcome?: MoveOutcome
    rowsAtFulfillment?: Array<Row>
    windowAtFulfillment?: JoinedReplayHistory[`move`]
  } = {}
  const cut = (): Cut => ({
    rows: visible(),
    publications: [...publications],
    installed: snapshot(source.values()),
    window: live?.utils.getWindow(),
    moveOutcome: move.outcome,
  })
  const reportedError = (): JoinedReplayTrace[`reportedError`] => {
    const error = live ? live.utils.lastSubsetError : errors[0]
    if (error === undefined) return `none`
    const originatingError =
      history.laterReplay?.outcome === `rejects` ? laterFailure : failure
    return error === originatingError ? `originating error` : `different error`
  }

  return withHistoryCleanup(
    async () => {
      if (history.receiver === `collection`) {
        live = makeLive()
        subscription = live.subscribeChanges(() => publications.push(visible()))
      } else {
        effect = createEffect<Row, number>({
          query,
          onBatch: (events) => {
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, event.value)
            }
            publications.push(visible())
          },
          onSourceError: (error) => errors.push(error),
        })
      }
      await live?.preload()
      await flushPromises()
      const initial = visible()
      const initialInstalled = snapshot(source.values())
      publications.length = 0

      requests.phase = `repair`
      const moved = new Map(
        (history.repairKeys ?? [history.initial[0]!.id]).map((key, index) => {
          const row = history.initial.find(({ id }) => id === key)
          if (row === undefined)
            throw new Error(`The authored repair row is absent`)
          return [
            key,
            {
              ...row,
              rank:
                Math.max(...history.initial.map(({ rank }) => rank)) +
                1 +
                index,
            },
          ] as const
        }),
      )
      providerRows = history.initial.map((row) => moved.get(row.id) ?? row)
      rootSync.begin()
      for (const row of moved.values()) {
        installed.set(row.id, row)
        rootSync.write({ type: `update`, value: row })
      }
      await rootSync.commit()
      await flushPromises()
      if (history.trigger !== `retirement`) {
        if (history.trigger === `reload`) {
          requests.phase = `replay`
          providerRows = history.replacement
          void source.reload()
        } else {
          await startReplay()
        }
        repair.resolve()
      }
      await flushPromises()
      const waitingForReplay = cut()
      let repeatedReplay: JoinedReplayTrace[`repeatedReplay`]
      if (
        history.replaceHeldReplayVia &&
        history.successorAt !== `predecessor ready`
      ) {
        const obsoleteSignals = [...replaySignals]
        const previousRequests = requests.replay
        const previousCompletion = replayCompletions.at(-1)
        // A truncate replaces its attempt under the same completion. Reload
        // retires that sync run and aborts its completion before starting a
        // new one. Flush those real Promise callbacks while rows stay held.
        if (history.replaceHeldReplayVia === `reload`) void source.reload()
        else await startReplay()
        await flushPromises()
        const currentCompletion = replayCompletions.at(-1)
        repeatedReplay = {
          obsoleteAborted:
            obsoleteSignals.length > 0 &&
            obsoleteSignals.every((signal) => signal.aborted),
          successorStarted: requests.replay > previousRequests,
          sharedCompletion:
            previousCompletion !== undefined &&
            previousCompletion === currentCompletion,
          previousCompletion:
            previousCompletion === undefined
              ? `different error`
              : (completionVerdicts.get(previousCompletion) ??
                `different error`),
          currentCompletionPending:
            currentCompletion !== undefined &&
            completionVerdicts.get(currentCompletion) === `pending`,
          held: cut(),
          error: reportedError(),
        }
      }

      if (history.move && live) {
        const movingLive = live
        move.outcome = `pending`
        const fulfilled = () => {
          move.outcome = `fulfilled`
          move.rowsAtFulfillment = visible()
          move.windowAtFulfillment = movingLive.utils.getWindow()
        }
        const result = live.utils.setWindow(history.move)
        if (result === true) fulfilled()
        else
          void result.then(fulfilled, (error: unknown) => {
            move.outcome = error === failure ? `rejected` : `different error`
          })
      }

      if (history.retirementWrite) {
        // An ordinary sync write can install a row served to other demand.
        const row = providerRows.find(
          ({ id }) => id === history.retirementWrite!.backgroundKey,
        )!
        installed.set(row.id, row)
        rootSync.begin()
        rootSync.write({ type: `insert`, value: { ...row } })
        await rootSync.commit()
      }
      const readyPreviousSignals = readyReplay ? [...replaySignals] : []
      const readyPreviousRequests = requests.replay
      if (readyReplay) readyReentryArmed = true
      replay.resolve()
      await flushPromises()
      if (readyReplay) {
        repeatedReplay = {
          obsoleteAborted:
            readyPreviousSignals.length > 0 &&
            readyPreviousSignals.every((signal) => signal.aborted),
          successorStarted: requests.replay > readyPreviousRequests,
          sharedCompletion:
            readyPredecessor !== undefined && readyPredecessor === readyCurrent,
          previousCompletion:
            readyPredecessor === undefined
              ? `different error`
              : (completionVerdicts.get(readyPredecessor) ?? `different error`),
          currentCompletionPending:
            readyCurrent !== undefined &&
            completionVerdicts.get(readyCurrent) === `pending`,
          held: cut(),
          error: reportedError(),
        }
        readySuccessor.resolve()
        await flushPromises()
      }
      const afterReplayAnswers = cut()
      const joinedDemandHeld = requests.pendingJoined > 0
      const rootReadyWhileJoined =
        requests.replay > 0 &&
        joinedDemandHeld &&
        rootSubscription?.status === `ready` &&
        !Array.from(pendingRefillSignals).some(
          (signal) => signal?.aborted === false,
        )

      joined.resolve()
      await flushPromises()
      const waitingForRefill = cut()
      // An aborted provider transport may stay pending. It owes neither
      // publication nor readiness; only current requests establish this hold.
      const heldRefill = Array.from(pendingRefillSignals).some(
        (signal) => signal?.aborted === false,
      )

      let settled: Cut
      let laterReplayTrace: JoinedReplayTrace[`laterReplay`]
      if (history.laterReplay) {
        requests.phase = `later replay`
        await truncateTo(history.laterReplay.rows)
        await flushPromises()
        const held = cut()
        const started = requests.laterReplay > 0
        const obsoleteAborted = refillSignal?.aborted === true
        laterReplay.resolve()
        await flushPromises()
        settled = cut()
        const settledError = reportedError()
        const obsoleteStillPending = requests.pendingRefill > 0
        refill.resolve()
        await flushPromises()
        laterReplayTrace = {
          held,
          started,
          obsoleteAborted,
          obsoleteStillPending,
          settledError,
          afterObsoleteSettlement: cut(),
        }
        // A subsequent valid ordering write exposes repair debt that a late
        // aborted rejection could have silently left behind.
        const write = history.laterReplay.subsequentWrite
        if (write) {
          requests.phase = `after replay`
          if (write.type === `delete`) {
            providerRows = providerRows.filter(({ id }) => id !== write.key)
            installed.delete(write.key)
          } else {
            providerRows = providerRows.map((row) =>
              row.id === write.value.id ? write.value : row,
            )
            installed.set(write.value.id, write.value)
          }
          rootSync.begin()
          rootSync.write(write)
          await rootSync.commit()
          await flushPromises()
          laterReplayTrace.nextRepair = {
            rows: visible(),
            requests: nextRepairRequests,
          }
        }
      } else {
        refill.resolve()
        await flushPromises()
        settled = cut()
      }
      if (readyReplay)
        readyReplay.successorSettled =
          readyCurrent !== undefined &&
          completionVerdicts.get(readyCurrent) === `fulfilled`
      if (history.nextUse && readyReplay) {
        requests.phase = `after replay`
        providerRows = providerRows.map((row) =>
          row.id === history.nextUse!.value.id ? history.nextUse!.value : row,
        )
        installed.set(history.nextUse.value.id, history.nextUse.value)
        rootSync.begin()
        rootSync.write(history.nextUse)
        await rootSync.commit()
        await flushPromises()
        readyReplay.nextRepair = {
          rows: visible(),
          requests: nextRepairRequests,
          publications: [...publications],
        }
      }
      return {
        initial,
        initialInstalled,
        initialRequestShapes,
        waitingForReplay,
        afterReplayAnswers,
        waitingForRefill,
        settled,
        repairStarted: requests.repairStarted,
        replayRequests: requests.replay,
        replayRequestShapes,
        appliedReplayRequests,
        joinedDemandHeld,
        rootReadyWhileJoined,
        heldRefill,
        postReplayRequests,
        firstRefillReturnedTrue: requests.firstRefillReturnedTrue,
        repeatedReplay,
        readyReplay,
        retirementDelete,
        rowsAtMoveFulfillment: move.rowsAtFulfillment,
        windowAtMoveFulfillment: move.windowAtFulfillment,
        laterReplay: laterReplayTrace,
        reportedError: reportedError(),
      }
    },
    () => {
      repair.resolve()
      replay.resolve()
      readySuccessor.resolve()
      laterReplay.resolve()
      joined.resolve()
      refill.resolve()
      return [
        ...readyUnsubscribers,
        () => subscription?.unsubscribe(),
        () => effect?.dispose(),
        () => live?.cleanup(),
        () => markerSource.cleanup(),
        () => source.cleanup(),
      ]
    },
  )
}
