import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { eq, toArray } from '../../src/query/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createDeferred } from './ordered-source-loader-support.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A deferred window belongs to the live query run that accepted it. A
 * successful source replay can publish the settled window before the
 * deferred move resumes. If that publication leads to the live query's own
 * cleanup or reload, the retired run cannot accept the move into stale or
 * new graph state. Cleanup clears the rows and reload keeps the settled
 * window. Once the admitting run has published the requested window and its
 * operation receipt has fulfilled, a request in a restarted run cannot decide
 * the earlier move. See ARCHITECTURE.md, "Atomic window publication" and law 16.
 */
export const replayRunLaw = 'A deferred window applies in its admitting run'

export const replayRunCases = [
  { end: 'continue', ticks: 0 },
  { end: 'cleanup', ticks: 0 },
  { end: 'cleanup', ticks: 1 },
  { end: 'reload', ticks: 0 },
  { end: 'restart', ticks: 0 },
  { end: 'restart', ticks: 1 },
  { end: 'handoff', ticks: 0 },
] as const

type ReplayRunCase = (typeof replayRunCases)[number]
export type ReplayRunHistory = {
  id: number
  limit: number
  scenario: ReplayRunCase
}

export function replayRunCaseName({ end, ticks }: ReplayRunCase): string {
  if (end === 'continue') return 'completed replay without retirement'
  if (end === 'handoff')
    return 'published old window independent of restarted request'
  return `completed replay before ${end} ${ticks ? 'in one microtask' : 'in the publication callback'}`
}

export function replayRunArbitrary() {
  return fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    limit: fc.integer({ min: 2, max: 4 }),
    scenario: fc.constantFrom(...replayRunCases),
  })
}

export function modelReplayRun({ id, limit, scenario }: ReplayRunHistory) {
  const replacement = Array.from(
    { length: limit },
    (_, index) => id + 20 + index,
  )
  const originalWindow = replacement.slice(0, 1)
  const pending = { verdict: 'pending', limit: 1, rows: originalWindow }
  const { end } = scenario
  if (end === 'handoff') {
    const nextRows = Array.from(
      { length: limit + 1 },
      (_, index) => id + 40 + index,
    )
    return [
      {
        checkpoint: 'admission',
        value: { deferred: true, liveReplay: true, limit: 1, rows: [id] },
      },
      {
        checkpoint: 'old output held',
        value: { accepted: true, verdict: 'pending', limit: 1, rows: [id] },
      },
      {
        checkpoint: 'old operation receipt fulfilled',
        value: { verdict: 'pending', limit: 1, rows: replacement },
      },
      {
        checkpoint: 'new replay held',
        value: {
          retiredRun: true,
          activeNewReplay: true,
          priorMove: 'fulfilled',
          nextMove: 'pending',
          limit: 1,
        },
      },
      {
        checkpoint: 'settlement',
        value: {
          priorMove: 'fulfilled',
          nextMove: 'fulfilled',
          limit: limit + 1,
          rows: nextRows,
        },
      },
    ]
  }
  return [
    {
      checkpoint: 'admission',
      value: { deferred: true, liveReplay: true, limit: 1, rows: [id] },
    },
    ...(end !== 'continue'
      ? [
          {
            checkpoint: 'retirement',
            value: {
              replayFulfilled: true,
              reloadRequestedWithOwnError: end === 'reload',
              ...pending,
            },
          },
        ]
      : []),
    ...(end === 'restart'
      ? [
          {
            checkpoint: 'new replay held',
            value: {
              activeNewReplay: true,
              priorMove: 'rejected with core abort',
              limit: 1,
            },
          },
        ]
      : []),
    {
      checkpoint: 'settlement',
      value:
        end === 'continue'
          ? {
              verdict: 'fulfilled',
              limit,
              rows: replacement,
              status: 'ready',
              retiredRun: false,
              reloaded: false,
            }
          : {
              verdict: 'rejected with core abort',
              limit: 1,
              rows:
                end === 'cleanup'
                  ? []
                  : end === 'restart'
                    ? [id + 40]
                    : originalWindow,
              status: end === 'cleanup' ? 'cleaned-up' : 'ready',
              retiredRun: true,
              reloaded: end === 'reload',
            },
    },
  ]
}

export function checkReplayRun(
  _history: ReplayRunHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof modelReplayRun>,
): Verdict {
  for (const [index, expected] of model.entries()) {
    const actual = trace[index]
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return {
        kind: 'violation',
        law: replayRunLaw,
        checkpoint: expected.checkpoint,
        difference: `observed ${JSON.stringify(actual?.value)}, expected ${JSON.stringify(expected.value)}`,
      }
    }
  }
  return { kind: 'pass' }
}

export function reachedReplayRun(
  { id, limit, scenario }: ReplayRunHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const admission = trace.find(({ checkpoint }) => checkpoint === 'admission')
    ?.value as { deferred: boolean; liveReplay: boolean } | undefined
  const retirement = trace.find(({ checkpoint }) => checkpoint === 'retirement')
    ?.value as
    | {
        replayFulfilled: boolean
        verdict: string
        limit: number
        reloadRequestedWithOwnError: boolean
      }
    | undefined
  const settlement = trace.find(({ checkpoint }) => checkpoint === 'settlement')
    ?.value as { retiredRun: boolean; reloaded: boolean } | undefined
  const newReplay = trace.find(
    ({ checkpoint }) => checkpoint === 'new replay held',
  )?.value as { activeNewReplay: boolean } | undefined
  if (!admission?.deferred || !admission.liveReplay) return []
  if (scenario.end === 'handoff') {
    const output = trace.find(
      ({ checkpoint }) => checkpoint === 'old output held',
    )?.value as
      { accepted: boolean; verdict: string; limit: number } | undefined
    const receipt = trace.find(
      ({ checkpoint }) => checkpoint === 'old operation receipt fulfilled',
    )?.value as
      { verdict: string; rows: Array<number>; limit: number } | undefined
    const replacement = newReplay as
      | { activeNewReplay: boolean; nextMove: string; retiredRun: boolean }
      | undefined
    return output?.accepted &&
      output.verdict === 'pending' &&
      output.limit === 1 &&
      receipt?.verdict === 'pending' &&
      receipt.limit === 1 &&
      receipt.rows.length === limit &&
      receipt.rows[0] === id + 20 &&
      replacement?.retiredRun &&
      replacement.activeNewReplay &&
      replacement.nextMove === 'pending'
      ? [replayRunCaseName(scenario)]
      : []
  }
  if (
    scenario.end !== 'continue' &&
    (!retirement?.replayFulfilled ||
      retirement.verdict !== 'pending' ||
      retirement.limit !== 1 ||
      !settlement?.retiredRun ||
      (scenario.end === 'reload' &&
        (!retirement.reloadRequestedWithOwnError || !settlement.reloaded)) ||
      (scenario.end === 'restart' && !newReplay?.activeNewReplay))
  )
    return []
  return [replayRunCaseName(scenario)]
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// The provider exposes the operation receipt for observation. The public row
// subscription triggers cleanup, restart, or reload from the replacement of
// the settled window. Only the reload branch first establishes its own query
// node's request error, which is required for public live.reload() to restart.
export async function driveReplayRun(
  history: ReplayRunHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { id, limit, scenario } = history
  if (scenario.end === 'handoff')
    return driveCompletedWindowRestart(history, observe)
  const held = createDeferred()
  const newHeld = createDeferred()
  let provider: CollectionSubscription | undefined
  let newProvider: CollectionSubscription | undefined
  let signal: AbortSignal | undefined
  let newSignal: AbortSignal | undefined
  let installed = false
  let phase: 'initial' | 'replay' | 'restart' = 'initial'
  let newReplayStarted = false
  let truncateSource!: () => void
  let changeMarker!: () => void
  let markerKey = 1
  const source = createCollection<{ id: number; markerKey: number }>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, truncate, markReady }) {
        markReady()
        const replace = (firstId: number) => {
          begin()
          truncate({ markReady: false })
          for (let index = 0; index < limit; index++) {
            write({
              type: 'insert',
              value: { id: firstId + index, markerKey },
            })
          }
          commit()
        }
        truncateSource = () => {
          phase = 'replay'
          replace(id + 20)
        }
        changeMarker = () => {
          markerKey++
          begin()
          write({ type: 'update', value: { id, markerKey } })
          commit()
        }
        return {
          loadSubset(options) {
            if (!installed) {
              installed = true
              begin()
              write({ type: 'insert', value: { id, markerKey } })
              return commit()
            }
            if (phase === 'replay' && !signal && options.limit !== undefined) {
              provider = options.subscription as CollectionSubscription
              signal = options.signal
              return held.promise
            }
            if (phase === 'restart' && options.limit !== undefined) {
              if (!newReplayStarted) {
                newReplayStarted = true
                replace(id + 40)
              } else if (!newSignal) {
                newProvider = options.subscription as CollectionSubscription
                newSignal = options.signal
                return newHeld.promise
              }
            }
            return true
          },
        }
      },
    },
  })
  const markerFault = new Error('marker demand failed after query readiness')
  let failMarker = false
  const marker = createCollection<{ id: number }>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    sync: {
      sync({ markReady }) {
        markReady()
        return {
          loadSubset: () => (failMarker ? Promise.reject(markerFault) : true),
        }
      },
    },
  })
  const live = createLiveQueryCollection((query) =>
    query
      .from({ row: source })
      .orderBy(({ row }) => row.id)
      .limit(1)
      .select(({ row }) => ({
        id: row.id,
        markers: toArray(
          query
            .from({ marker })
            .where(({ marker: value }) => eq(value.id, row.markerKey))
            .select(({ marker: value }) => value.id),
        ),
      })),
  )
  const rows = () => live.toArray.map((row) => row.id)
  let verdict = 'pending'
  let close: { unsubscribe: () => void } | undefined
  let stopHealth: (() => void) | undefined
  let retirement: Promise<unknown> | undefined
  let restarted: Promise<void> | undefined
  let reloaded = false
  try {
    await live.preload()
    const { end, ticks } = scenario
    if (end === 'reload') {
      failMarker = true
      changeMarker()
      await nextTask()
      stopHealth = live.on('health:change', () => {
        if (live.health.reloading) reloaded = true
      })
    }
    truncateSource()
    await nextTask()
    const replay = provider?.pendingTruncateReplacement
    const syncRun = live._sync.getSyncRunGeneration()
    if (end !== 'continue') {
      let scheduled = false
      close = live.subscribeChanges(
        () => {
          if (scheduled || rows()[0] !== id + 20) return
          scheduled = true
          const retire = () => {
            observe('retirement', {
              replayFulfilled:
                replay !== undefined &&
                provider?.pendingTruncateReplacement === undefined,
              reloadRequestedWithOwnError:
                live.health.error?.cause === markerFault &&
                marker.health.error === null &&
                source.health.error === null,
              verdict,
              limit: live.utils.getWindow()?.limit,
              rows: rows(),
            })
            failMarker = false
            retirement = Promise.resolve(
              end === 'reload' ? live.reload() : live.cleanup(),
            )
            if (end === 'restart') {
              phase = 'restart'
              restarted = live.preload()
            }
          }
          if (ticks) queueMicrotask(retire)
          else retire()
        },
        { includeInitialState: false },
      )
    }
    const move = live.utils.setWindow({ limit })
    void Promise.resolve(move).then(
      () => {
        verdict = 'fulfilled'
      },
      (error: unknown) => {
        verdict =
          error instanceof LoadSubsetOperationAbortedError
            ? 'rejected with core abort'
            : 'rejected with unexpected error'
      },
    )
    observe('admission', {
      deferred: move !== true,
      liveReplay: replay !== undefined && signal?.aborted === false,
      limit: live.utils.getWindow()?.limit,
      rows: rows(),
    })
    held.resolve()
    await nextTask()
    await retirement
    if (end === 'restart') {
      observe('new replay held', {
        activeNewReplay:
          newSignal?.aborted === false &&
          Boolean(newProvider?.pendingTruncateReplacement),
        priorMove: verdict,
        limit: live.utils.getWindow()?.limit,
      })
      newHeld.resolve()
      await restarted
    }
    await nextTask()
    observe('settlement', {
      verdict,
      limit: live.utils.getWindow()?.limit,
      rows: rows(),
      status: live.status,
      retiredRun: live._sync.getSyncRunGeneration() !== syncRun,
      reloaded,
    })
  } finally {
    close?.unsubscribe()
    stopHealth?.()
    held.resolve()
    newHeld.resolve()
    await live.cleanup()
    await source.cleanup()
    await marker.cleanup()
  }
}

// Park the root transaction so the resumed window obtains an asynchronous
// operation receipt. Observe its fulfillment before the builder resumes the
// public move. The observer schedules real cleanup and restart at that cut.
// The next provider gate does not participate in the old operation.
async function driveCompletedWindowRestart(
  { id, limit }: ReplayRunHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const outputHold = createDeferred()
  const firstHold = createDeferred()
  const secondHold = createDeferred()
  let held: { gate: typeof firstHold; options?: LoadSubsetOptions } | undefined
  let replace!: (first: number, count: number) => void
  const source = createCollection<{ id: number; rank: number }>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, truncate, markReady }) {
        replace = (first, count) => {
          begin()
          truncate({ markReady: false })
          for (let index = 0; index < count; index++)
            write({ type: 'insert', value: { id: first + index, rank: index } })
          commit()
        }
        begin()
        write({ type: 'insert', value: { id, rank: 0 } })
        commit()
        markReady()
        return {
          loadSubset(options) {
            if (!held) return true
            held.options = options
            return held.gate.promise
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection({
    getKey: (row) => row.id,
    onUpdate: () => outputHold.promise,
    query: (query) =>
      query
        .from({ row: source })
        .orderBy(({ row }) => row.id)
        .limit(1)
        .select(({ row }) => ({ id: row.id, rank: row.rank })),
  })
  const rows = () => live.toArray.map((row) => row.id)
  const activeReplay = (options: LoadSubsetOptions | undefined) =>
    options?.signal?.aborted === false &&
    Boolean(
      (options.subscription as CollectionSubscription)
        .pendingTruncateReplacement,
    )
  let priorMove = 'pending'
  let nextMove = 'unstarted'
  let retired: Promise<void> | undefined
  let restarted: Promise<void> | undefined
  let stopRestart: (() => void) | undefined
  const firstReplay = {
    gate: firstHold,
    options: undefined as LoadSubsetOptions | undefined,
  }
  const secondReplay = {
    gate: secondHold,
    options: undefined as LoadSubsetOptions | undefined,
  }
  try {
    await live.preload()
    const oldRun = live._sync.getSyncRunGeneration()
    const mutation = live.update(id, { optimistic: false }, (draft) => {
      draft.rank++
    })
    held = firstReplay
    replace(id + 20, limit)
    await nextTask()

    stopRestart = live.on('status:change', ({ status }) => {
      if (status !== 'cleaned-up' || restarted) return
      restarted = live.preload()
      void restarted.catch(() => {})
      held = secondReplay
      replace(id + 40, limit + 1)
      const move = live.utils.setWindow({ limit: limit + 1 })
      nextMove = 'pending'
      void Promise.resolve(move).then(
        () => {
          nextMove = 'fulfilled'
        },
        () => {
          nextMove = 'rejected'
        },
      )
    })
    const startOperation = live._sync.beginLoadSubsetOperation.bind(live._sync)
    live._sync.beginLoadSubsetOperation = () => {
      const operation = startOperation()
      return {
        ...operation,
        wait() {
          const receipt = operation.wait()
          if (receipt !== true && !retired) {
            void receipt.then(
              () => {
                observe('old operation receipt fulfilled', {
                  verdict: priorMove,
                  limit: live.utils.getWindow()?.limit,
                  rows: rows(),
                })
                retired = live.cleanup()
              },
              () => {},
            )
          }
          return receipt
        },
      }
    }
    const move = live.utils.setWindow({ limit })
    void Promise.resolve(move).then(
      () => {
        priorMove = 'fulfilled'
      },
      (error: unknown) => {
        priorMove =
          error instanceof LoadSubsetOperationAbortedError
            ? 'rejected with core abort'
            : 'rejected with unexpected error'
      },
    )
    observe('admission', {
      deferred: move !== true,
      liveReplay: activeReplay(firstReplay.options),
      limit: live.utils.getWindow()?.limit,
      rows: rows(),
    })
    held = undefined
    firstHold.resolve()
    await nextTask()
    observe('old output held', {
      accepted:
        live._state.getAcceptedSyncedRow(id + 20 + limit - 1) !== undefined,
      verdict: priorMove,
      limit: live.utils.getWindow()?.limit,
      rows: rows(),
    })
    outputHold.resolve()
    await mutation.when('settled')
    await nextTask()
    await retired
    observe('new replay held', {
      retiredRun: live._sync.getSyncRunGeneration() !== oldRun,
      activeNewReplay: activeReplay(secondReplay.options),
      priorMove,
      nextMove,
      limit: live.utils.getWindow()?.limit,
    })
    held = undefined
    secondHold.resolve()
    await restarted
    await nextTask()
    observe('settlement', {
      priorMove,
      nextMove,
      limit: live.utils.getWindow()?.limit,
      rows: rows(),
    })
  } finally {
    stopRestart?.()
    outputHold.resolve()
    firstHold.resolve()
    secondHold.resolve()
    await live.cleanup()
    await source.cleanup()
  }
}
