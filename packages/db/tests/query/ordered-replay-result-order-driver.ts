import { vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { OrderedSourceLoader } from '../../src/query/live/ordered-source-loader.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { captureMicrotaskErrors, flushPromises } from '../utils.js'
import {
  createDeferred,
  createOrderByInfo,
} from './ordered-source-loader-support.js'
import type { SyncConfig } from '../../src/types.js'
import type {
  NativeReplayListenerHistory,
  NativeReplayListenerObservation,
} from './ordered-source-loader-state-model-oracle.js'

type Row = { id: number; rank: number }
type Sync = Parameters<SyncConfig<Row, number>[`sync`]>[0]

// Controls omit a receiving premise or reject one actual provider result.
// They never write private state, replace replay success, or supply a product
// verdict directly. The rejected result challenges admission/error precedence.
export type NativeReplayListenerOmission =
  | `truncate`
  | `original promise`
  | `settlement order`
  | `current request fulfillment`

/**
 * Drive the primary owner's component boundary through a real Subscription.
 * The provider is empty, so every finite request is fulfilled by the empty
 * source without writes or inferred coverage. A retained request keeps replay
 * pending while a post-reset component retry starts another request.
 *
 * The retry is the loader entry already admitted by request-authority while
 * replay is pending. It is not public setWindow: that API waits for replay.
 * Native Subscription owns replay registration, participant counting, aborts,
 * releases and its success callback. Passive method observers delegate the
 * original arguments/results and never choose callback order.
 */
export async function receiveNativeReplayListenerOrder(
  history: NativeReplayListenerHistory,
  omission?: NativeReplayListenerOmission,
): Promise<NativeReplayListenerObservation> {
  const replayGate = createDeferred()
  const originalResult = createDeferred()
  const providerFailure = new Error(`Controlled current provider rejection`)
  const uncaught = captureMicrotaskErrors()
  const participants: Array<Promise<void>> = []
  const participantErrors: Array<unknown> = []
  const events: NativeReplayListenerObservation[`events`] = []
  let sync!: Sync
  let phase: `initial` | `replay` | `request` = `initial`
  let observingCompletion = false
  let receivedOriginalPromise = false
  let observedResult = false
  let providerReturnedOriginalPromise = false
  let requestStartedDuringReplay = false
  let replayPendingAfterFirstSettlement = false
  let replaySuccesses = 0
  let fulfilledParticipants = 0
  let targetParticipants = 0
  let currentRequests = 0
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `off`,
    gcTime: 0,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: () => {
            if (phase === `replay`) return replayGate.promise
            if (phase === `request`) {
              // Hold the first post-reset answer. Any refill still fulfills
              // its own exact finite request from the same empty provider.
              if (currentRequests++ > 0) return true
              const result =
                omission === `original promise`
                  ? originalResult.promise.then(() => undefined)
                  : originalResult.promise
              providerReturnedOriginalPromise =
                result === originalResult.promise
              return result
            }
            return true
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
        events.push({ kind: `native replay success`, at: events.length })
        // The native receiving callback uses the same public loader entry as
        // CollectionSubscriber. No test calls a private completion helper.
        loader.settleFullSourceReplay()
      },
    },
  })
  const snapshot = subscription.requestSnapshot.bind(subscription)
  const read = subscription.readOrderedSnapshot.bind(subscription)
  const snapshotObserver = vi
    .spyOn(subscription, `requestSnapshot`)
    .mockImplementation((options) => {
      if (options === undefined) return snapshot(options)
      return snapshot({
        ...options,
        onLoadSubsetResult: (result, acquisition, release) => {
          if (phase === `request` && !observedResult) {
            observedResult = true
            receivedOriginalPromise = result === originalResult.promise
            requestStartedDuringReplay =
              subscription.hasPendingTruncateReplacement
          }
          options.onLoadSubsetResult?.(result, acquisition, release)
        },
      })
    })
  const readObserver = vi
    .spyOn(subscription, `readOrderedSnapshot`)
    .mockImplementation((options) => {
      if (observingCompletion)
        events.push({ kind: `loader boundary read`, at: events.length })
      return read(options)
    })
  const loader = new OrderedSourceLoader(
    createOrderByInfo({
      index: undefined,
      limit: history.width,
      // The empty window lacks its entire width. The ordinary unindexed
      // prefix rule stops growth when another read adds no source rows.
      // This need is independent of phase, Promise order and test progress.
      dataNeeded: () => history.width,
    }),
    subscription,
    `row`,
    (result) => {
      if (phase !== `request` || !(result instanceof Promise)) return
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
  const stopTruncate = source.on(`truncate`, () => loader.resetCursor())

  return withHistoryCleanup(
    async () => {
      loader.start()
      phase = `replay`
      if (omission !== `truncate`) {
        sync.begin()
        sync.truncate()
        sync.commit()
        // Native queued replay setup must actually acquire its held request.
        await flushPromises()
      }
      loader.invalidateSourceOrdering()
      phase = `request`
      loader.loadMore(1)

      const replayFirst =
        (history.first === `replay gate`) !== (omission === `settlement order`)
      const settleCurrent = () => {
        if (omission === `current request fulfillment`)
          originalResult.reject(providerFailure)
        else originalResult.resolve()
      }
      observingCompletion = true
      if (replayFirst) replayGate.resolve()
      else settleCurrent()
      await flushPromises()
      replayPendingAfterFirstSettlement =
        subscription.hasPendingTruncateReplacement
      if (replayFirst) settleCurrent()
      else replayGate.resolve()
      await Promise.all(participants)
      await flushPromises()

      // Capture before disposal and unsubscribe can alter resources or rows.
      return {
        events: [...events],
        receivedOriginalPromise,
        providerReturnedOriginalPromise,
        requestStartedDuringReplay,
        replayPendingAfterFirstSettlement,
        replaySuccesses,
        targetParticipants,
        fulfilledParticipants,
        participantErrors: [...participantErrors],
        uncaughtErrors: [...uncaught.errors],
      }
    },
    () => [
      () => loader.dispose(),
      () => replayGate.resolve(),
      () => originalResult.resolve(),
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
