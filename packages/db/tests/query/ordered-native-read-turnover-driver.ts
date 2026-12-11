import { vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { eq } from '../../src/query/builder/functions.js'
import { PropRef, Value } from '../../src/query/ir.js'
import { OrderedSourceLoader } from '../../src/query/live/ordered-source-loader.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { captureMicrotaskErrors, flushPromises } from '../utils.js'
import {
  createDeferred,
  createOrderByInfo,
} from './ordered-source-loader-support.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type {
  NativeReadTurnoverHistory,
  NativeReadTurnoverObservation,
} from './ordered-source-loader-state-model-oracle.js'

export type NativeReadTurnoverOmission =
  'gate hold' | 'gate release' | 'ordinary retry' | 'original promise'
type Row = { id: number; rank: number }
type Sync = Parameters<SyncConfig<Row, number>['sync']>[0]

/**
 * Real Subscription ownership supplies replay completion. G is a separate
 * caller-owned logical demand, with its own retained release callback. The
 * empty source answers every request truthfully; only G's replay transport and
 * R's provider answer are held. No test invokes a private completion method.
 *
 * A one-shot native boundary-read wrapper controls component reentry: it
 * retires G, then calls the ordinary public loader entry without flags. It
 * delegates the actual snapshot read unchanged. This is a component-boundary
 * witness, not evidence of public setWindow or a real index getter schedule.
 */
export async function receiveNativeReadTurnover(
  history: NativeReadTurnoverHistory,
  omission?: NativeReadTurnoverOmission,
): Promise<NativeReadTurnoverObservation> {
  const gate = createDeferred()
  const answer = createDeferred()
  const uncaught = captureMicrotaskErrors()
  const gateWhere = eq(new PropRef(['rank']), new Value(-1))
  const participantErrors: Array<unknown> = []
  const participants: Array<Promise<void>> = []
  const events: NativeReadTurnoverObservation['events'] = []
  const turnover: NativeReadTurnoverObservation['turnover'] = {
    gateReleaseCaptured: false,
    repairRequestUnfiltered: false,
    gateReplayReturnedHeldPromise: false,
    replayHeldAtRead: false,
  }
  let sync!: Sync
  let phase: 'initial' | 'replay' | 'repair' = 'initial'
  let releaseGate: (() => void) | undefined
  let gateReplayOptions: LoadSubsetOptions | undefined
  let repairOptions: LoadSubsetOptions | undefined
  let clock = 0
  let armRead = false
  let insideRead = false
  let receivedOriginalPromise = false
  let providerReturnedOriginalPromise = false
  let requestStartedDuringReplay = false
  let replaySuccesses = 0
  let targetParticipants = 0
  let fulfilledParticipants = 0
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'off',
    gcTime: 0,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            if (phase === 'replay' && options.where === gateWhere) {
              gateReplayOptions = options
              turnover.gateReplayReturnedHeldPromise = omission !== 'gate hold'
              return omission === 'gate hold' ? true : gate.promise
            }
            if (phase === 'repair' && options.refetch && !repairOptions) {
              repairOptions = options
              turnover.repairRequestUnfiltered = options.where === undefined
              const result =
                omission === 'original promise'
                  ? answer.promise.then(() => undefined)
                  : answer.promise
              providerReturnedOriginalPromise = result === answer.promise
              return result
            }
            if (insideRead) {
              turnover.ordinaryRequestAt = ++clock
              turnover.ordinaryLimit = options.limit
              turnover.ordinaryHasCursor = options.cursor !== undefined
              turnover.ordinaryHasPredicate = options.where !== undefined
              turnover.ordinaryRefetch = options.refetch === true
              // This exact native adapter invocation returns literal true.
              turnover.ordinaryLiteralAt = ++clock
            }
            return true
          },
          unloadSubset: (options) => {
            if (options === gateReplayOptions) turnover.gateUnloadAt = ++clock
            if (options === repairOptions) turnover.repairUnloadAt = ++clock
          },
        }
      },
    },
  })
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
    truncateReplayPublication: {
      start: () => {},
      siblingReplays: () => undefined,
      succeed: () => {
        replaySuccesses++
        turnover.replaySucceededAt = ++clock
        events.push({ kind: 'native replay success', at: events.length })
        loader.settleFullSourceReplay()
      },
    },
  })
  const snapshot = subscription.requestSnapshot.bind(subscription)
  const read = subscription.readOrderedSnapshot.bind(subscription)
  const snapshotObserver = vi
    .spyOn(subscription, 'requestSnapshot')
    .mockImplementation((options) => {
      if (options === undefined) return snapshot(options)
      return snapshot({
        ...options,
        onLoadSubsetResult: (result, acquisition, release) => {
          if (acquisition === repairOptions) {
            receivedOriginalPromise = result === answer.promise
            requestStartedDuringReplay =
              subscription.hasPendingTruncateReplacement
          }
          options.onLoadSubsetResult?.(result, acquisition, release)
        },
      })
    })
  const readObserver = vi
    .spyOn(subscription, 'readOrderedSnapshot')
    .mockImplementation((options) => {
      if (
        armRead &&
        options.refetch &&
        options.orderBy &&
        options.limit === history.width
      ) {
        armRead = false
        turnover.readEnteredAt = ++clock
        turnover.replayHeldAtRead = subscription.hasPendingTruncateReplacement
        events.push({ kind: 'loader boundary read', at: events.length })
        insideRead = true
        try {
          if (omission !== 'gate release' && releaseGate) {
            turnover.gateReleaseAt = ++clock
            releaseGate()
          }
          if (omission !== 'ordinary retry') loader.loadMore()
        } finally {
          insideRead = false
        }
        const result = read(options)
        turnover.readExitedAt = ++clock
        return result
      }
      return read(options)
    })
  const loader = new OrderedSourceLoader(
    createOrderByInfo({
      index: undefined,
      limit: history.width,
      dataNeeded: () => history.width,
    }),
    subscription,
    'row',
    (result, _hold, _async, options) => {
      if (!(result instanceof Promise) || options !== repairOptions) return
      targetParticipants++
      participants.push(
        result.then(
          () => {
            fulfilledParticipants++
          },
          (error: unknown) => {
            participantErrors.push(error)
          },
        ),
      )
    },
    () => false,
    () => 0,
  )
  const stopTruncate = source.on('truncate', () => loader.resetCursor())
  return withHistoryCleanup(
    async () => {
      subscription.requestSnapshot({
        where: gateWhere,
        trackLoadSubsetPromise: false,
        onLoadSubsetResult: (_result, _options, release) => {
          releaseGate = release
          turnover.gateReleaseCaptured = true
        },
      })
      loader.start()
      phase = 'replay'
      sync.begin()
      sync.truncate()
      sync.commit()
      await flushPromises()
      loader.invalidateSourceOrdering()
      phase = 'repair'
      loader.loadMore(1)
      armRead = true
      answer.resolve()
      await Promise.all(participants)
      await flushPromises()
      // Copy all premises before cleanup. The late M474 error is already an
      // exact participant rejection, not a reason to discard these facts.
      return {
        events: [...events],
        receivedOriginalPromise,
        providerReturnedOriginalPromise,
        requestStartedDuringReplay,
        replayPendingAfterFirstSettlement:
          subscription.hasPendingTruncateReplacement,
        replaySuccesses,
        targetParticipants,
        fulfilledParticipants,
        participantErrors: [...participantErrors],
        uncaughtErrors: [...uncaught.errors],
        turnover: { ...turnover },
      }
    },
    () => [
      () => loader.dispose(),
      () => gate.resolve(),
      () => answer.resolve(),
      () => Promise.allSettled(participants),
      () => snapshotObserver.mockRestore(),
      () => readObserver.mockRestore(),
      stopTruncate,
      () => subscription.unsubscribe(),
      () => source.cleanup(),
      uncaught.restore,
    ],
  )
}
