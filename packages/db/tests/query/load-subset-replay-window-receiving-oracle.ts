import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createDeferred } from './ordered-source-loader-support.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * An imperative window already in flight before truncate waits for the
 * replacement of its canceled load. A live replacement acquisition can fail
 * with the exact class of error that core uses to discard a replay. The
 * provider's rejection decides that window and keeps its last settled rows.
 * A source reload discards that replay and transfers the in-flight move to
 * the new run's replay. Query cleanup aborts the move, leaving no live window
 * or provider error. See ARCHITECTURE.md, "Atomic window publication" and
 * "Replay participants and failure".
 */
export const replayWindowOutcomes = [
  'provider AbortError',
  'ordinary provider Error',
  'query cleanup',
  'source reload',
  'successful replay',
] as const

export const replayWindowPages = ['first', 'cursor'] as const

export type ReplayWindowHistory = {
  id: number
  limit: number
  direction: 'asc' | 'desc'
  heldPage: (typeof replayWindowPages)[number]
  outcome: (typeof replayWindowOutcomes)[number]
}

export const replayWindowCases = replayWindowOutcomes.flatMap((outcome) =>
  replayWindowPages.map((heldPage) => ({ outcome, heldPage })),
)

export function replayWindowState({
  outcome,
  heldPage,
}: Pick<ReplayWindowHistory, 'outcome' | 'heldPage'>): string {
  return `${outcome} after holding the replayed ${heldPage} page`
}

export function replayWindowArbitrary() {
  return fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    limit: fc.integer({ min: 2, max: 4 }),
    direction: fc.constantFrom('asc' as const, 'desc' as const),
    heldPage: fc.constantFrom(...replayWindowPages),
    outcome: fc.constantFrom(...replayWindowOutcomes),
  })
}

type WindowVerdict =
  | 'pending'
  | 'fulfilled'
  | 'provider rejection'
  | 'core abort'
  | 'unexpected rejection'

type PublishedWindow = {
  verdict: WindowVerdict
  rows: Array<number>
  limit: number | undefined
  offset: number | undefined
  subsetError: 'none' | 'provider' | 'other'
  status: string
}

type ReplayHold = {
  retiredOriginalPage: boolean
  liveReplayPage: boolean
  acquiredFullSource: boolean
}

type ReplayDiscard = {
  restartedSource: boolean
  heldNewReplay: boolean
  window: PublishedWindow
}

type ReplayWindowModel = {
  pending: PublishedWindow
  hold: ReplayHold
  afterDiscard?: ReplayDiscard
  decided: { retiredReplayPage: boolean; window: PublishedWindow }
}

// Only the active provider result, successful replacement, or actual cleanup
// decides the operation. The settled result derives from the authored
// snapshots, with no dependence on the number or order of acquired demands.
export function modelReplayWindow({
  id,
  limit,
  outcome,
}: ReplayWindowHistory): ReplayWindowModel {
  const pending: PublishedWindow = {
    verdict: 'pending',
    rows: [id],
    limit: 1,
    offset: 0,
    subsetError: 'none',
    status: 'ready',
  }
  const cleanup = outcome === 'query cleanup'
  const reload = outcome === 'source reload'
  const success = outcome === 'successful replay' || reload
  const window: PublishedWindow = cleanup
    ? { ...pending, verdict: 'core abort', rows: [], status: 'cleaned-up' }
    : success
      ? {
          ...pending,
          verdict: 'fulfilled',
          rows: Array.from({ length: limit }, (_, index) => id + index + 20),
          limit,
        }
      : { ...pending, verdict: 'provider rejection', subsetError: 'provider' }
  return {
    pending,
    hold: {
      retiredOriginalPage: true,
      liveReplayPage: true,
      acquiredFullSource: true,
    },
    ...(reload && {
      afterDiscard: {
        restartedSource: true,
        heldNewReplay: true,
        window: pending,
      },
    }),
    decided: { retiredReplayPage: cleanup || reload, window },
  }
}

export function checkReplayWindow(
  _history: ReplayWindowHistory,
  trace: ReadonlyArray<Observation>,
  model: ReplayWindowModel,
): Verdict {
  for (const [checkpoint, expected] of Object.entries(model)) {
    const observed = trace.find(
      (entry) => entry.checkpoint === checkpoint,
    )?.value
    if (JSON.stringify(observed) !== JSON.stringify(expected)) {
      return {
        kind: 'violation',
        law: 'The active replacement decides an in-flight window',
        checkpoint,
        difference: `observed ${JSON.stringify(observed)}, expected ${JSON.stringify(expected)}`,
      }
    }
  }
  return { kind: 'pass' }
}

export function reachedReplayWindow(
  history: ReplayWindowHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const hold = trace.find(({ checkpoint }) => checkpoint === 'hold')?.value as
    ReplayHold | undefined
  const decided = trace.find(({ checkpoint }) => checkpoint === 'decided')
    ?.value as ReplayWindowModel['decided'] | undefined
  const discard = trace.find(({ checkpoint }) => checkpoint === 'afterDiscard')
    ?.value as ReplayDiscard | undefined
  const reload = history.outcome === 'source reload'
  if (
    !hold?.liveReplayPage ||
    !hold.retiredOriginalPage ||
    !hold.acquiredFullSource ||
    !decided ||
    decided.retiredReplayPage !==
      (history.outcome === 'query cleanup' || reload) ||
    (reload && (!discard?.restartedSource || !discard.heldNewReplay))
  )
    return []
  return [replayWindowState(history)]
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// The real Collection accepts an authoritative replacement snapshot. Every
// request except the chosen finite replay page then succeeds. That page is
// held under its real AbortSignal. The original window's retired cursor
// answers without writing. Compare the promise, settled window and rows at
// the held cut and after the chosen terminal event, in Node and Chromium.
export async function driveReplayWindow(
  { id, limit, direction, heldPage, outcome }: ReplayWindowHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const originalPage = createDeferred()
  const replayPage = createDeferred()
  const reloadedPage = createDeferred()
  const failure =
    outcome === 'ordinary provider Error'
      ? new Error('The active provider rejected a replay page')
      : new LoadSubsetOperationAbortedError()
  const rank = direction === 'asc' ? 1 : -1
  let phase: 'initial' | 'move' | 'replay' | 'reload' = 'initial'
  let replace!: () => void
  let originalSignal: AbortSignal | undefined
  let replaySignal: AbortSignal | undefined
  let reloadSignal: AbortSignal | undefined
  let acquiredFullSource = false
  let sourceRuns = 0
  const source = createCollection<{ id: number; rank: number }>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, truncate, markReady }) {
        sourceRuns++
        markReady()
        let installed = false
        replace = () => {
          begin()
          truncate({ markReady: false })
          for (let index = 0; index < limit; index++) {
            write({
              type: 'insert',
              value: { id: id + index + 20, rank: rank * (index + 1) },
            })
          }
          commit()
        }
        return {
          loadSubset(options) {
            if (phase === 'initial' && !installed) {
              installed = true
              begin()
              write({ type: 'insert', value: { id, rank } })
              return commit()
            }
            if (phase === 'move' && options.limit !== undefined) {
              originalSignal = options.signal
              return originalPage.promise
            }
            if (phase === 'replay') {
              if (options.limit === undefined && !options.where) {
                acquiredFullSource = true
              }
              if (
                !replaySignal &&
                options.limit !== undefined &&
                (options.cursor ? 'cursor' : 'first') === heldPage
              ) {
                replaySignal = options.signal
                return replayPage.promise
              }
            }
            if (
              phase === 'reload' &&
              !reloadSignal &&
              options.limit !== undefined
            ) {
              reloadSignal = options.signal
              return reloadedPage.promise
            }
            return true
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank, direction)
      .limit(1),
  )
  let verdict: WindowVerdict = 'pending'
  const readWindow = (): PublishedWindow => {
    const settled = live.utils.getWindow()
    const error = live.utils.lastSubsetError
    return {
      verdict,
      rows: live.toArray.map((row) => row.id),
      limit: settled?.limit,
      offset: settled?.offset,
      subsetError:
        error === failure ? 'provider' : error === undefined ? 'none' : 'other',
      status: live.status,
    }
  }
  try {
    await live.preload()
    phase = 'move'
    const move = live.utils.setWindow({ limit })
    void Promise.resolve(move).then(
      () => {
        verdict = 'fulfilled'
      },
      (reason: unknown) => {
        verdict =
          reason === failure
            ? 'provider rejection'
            : reason instanceof LoadSubsetOperationAbortedError
              ? 'core abort'
              : 'unexpected rejection'
      },
    )
    phase = 'replay'
    replace()
    originalPage.resolve()
    await nextTask()
    observe('pending', readWindow())
    observe('hold', {
      retiredOriginalPage: originalSignal?.aborted === true,
      liveReplayPage: replaySignal?.aborted === false,
      acquiredFullSource,
    } satisfies ReplayHold)

    // Reload and cleanup retire this provider request before it answers.
    // Reload then starts and holds a distinct replacement in the new run.
    let reload: ReturnType<typeof source.reload> | undefined
    if (outcome === 'source reload') {
      phase = 'reload'
      reload = source.reload()
      await nextTask()
    }
    if (outcome === 'query cleanup') await live.cleanup()
    const retiredReplayPage = replaySignal?.aborted === true
    if (outcome === 'successful replay') replayPage.resolve()
    else replayPage.reject(failure)
    if (reload !== undefined) {
      await nextTask()
      observe('afterDiscard', {
        restartedSource: sourceRuns === 2,
        heldNewReplay: reloadSignal?.aborted === false,
        window: readWindow(),
      } satisfies ReplayDiscard)
      reloadedPage.resolve()
      await reload
    }
    await nextTask()
    observe('decided', {
      retiredReplayPage,
      window: readWindow(),
    })
  } finally {
    originalPage.resolve()
    replayPage.resolve()
    reloadedPage.resolve()
    await live.cleanup()
    await source.cleanup()
  }
}
