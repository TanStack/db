/**
 * Native receiving instrument for a repeated, still-pending replay identity.
 *
 * This module records resources. `effect-replay-observation-oracle.test.ts`
 * supplies the approved law and independent anchored-capacity judgment
 * (`replay-completion-observation-idempotence-2026-12-01`). Raw native ids and
 * lineage remain diagnostic; the oracle records stable relations and counts.
 *
 * Every step truncates one real on-demand source, lets obsolete acquisitions
 * abort and settle, and leaves the current acquisitions pending. The native
 * replay completion stays the same. Rows, demand request data, sync run, and
 * current acquisition count remain fixed after the first step. async_hooks
 * records native Promise lineage without replacing a Promise or its methods.
 * This is a controlled Node resource boundary, not a public diagnostics API.
 */
import { createHook } from 'node:async_hooks'
import { createCollection } from '../../src/collection/index.js'
import { CollectionSubscription } from '../../src/collection/subscription.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createEffect } from '../../src/query/effect.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { Effect } from '../../src/query/effect.js'
import type {
  ChangeListener,
  LoadSubsetOptions,
  SyncConfig,
} from '../../src/types.js'

type SourceRow = { id: number; rank: number; tag: string }
type PublicRow = { id: number; tag: string }
type RequestData = Pick<
  LoadSubsetOptions,
  | `subscription`
  | `where`
  | `orderBy`
  | `cursor`
  | `limit`
  | `offset`
  | `refetch`
>
type RequestSnapshot = RequestData & { serialized: string }
type SourceInput = {
  type: string
  key: number
  value: SourceRow
  previousValue: SourceRow | null
}
type Request = {
  options: LoadSubsetOptions
  submitted: RequestSnapshot
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `fulfilled` | `aborted` | `rejected`
  errorName?: string
}
type PromiseNode = {
  id: number
  parent: number
  createdAt: number
  settledAt?: number
  destroyedAt?: number
}
export type PromiseResourceEvent = {
  event: `created` | `settled` | `destroyed`
  id: number
  parent: number
  step: number
}
export type EffectReplayResourceHistory = {
  width: 1 | 2 | 3
  repetitions: number
  first: number
  tag: string
}
export type EffectReplayResourceSample = {
  round: number
  step: number
  sameCompletion: boolean
  completionPending: boolean
  nativeCompletionId: number | null
  completionSettled: boolean
  nodes: Array<PromiseNode>
  lineage: Array<PromiseResourceEvent>
  unresolvedChildren: Array<number>
  currentAcquisitions: number
  sameRequestData: boolean
  requestDataImmutable: boolean
  submittedRequestData: Array<string>
  retiredAcquisitions: number
  retiredSignalsAborted: boolean
  retiredOutcomes: Array<Request[`outcome`]>
  retiredErrorNames: Array<string | undefined>
  subscriptionLoading: boolean
  sourceRows: Array<PublicRow>
  callbackRows: Array<PublicRow>
  callbackEvents: Array<{ type: string; value: PublicRow }>
  sourceInputBatches: Array<Array<SourceInput>>
  sourceErrors: Array<string>
  disposed: boolean
  syncRuns: number
  gateReached: boolean
  distinctFromPriorCompletion: boolean
  additionalPurposeTracked: boolean
  additionalPurposeOutcome: `absent` | `pending` | `fulfilled` | `rejected`
  additionalPurposeDeliveries: number
}
export type EffectReplayResourceControls = {
  additionalPurposeBeforeAnchor: boolean
  rounds: 1 | 2
  finalization: `settle` | `dispose`
}

/**
 * Hold numeric lineage only. A WeakMap identifies the actual native Promise
 * received from the concrete subscription; no resource object is retained by
 * this recorder. `promiseResolve` and `destroy` retire resource observations.
 * A direct unresolved child of a pending Promise represents a still-pending
 * native continuation, not an elapsed-time or heap-byte estimate.
 */
function nativePromiseLineage() {
  const ids = new WeakMap<object, number>()
  const nodes = new Map<number, PromiseNode>()
  const events: Array<PromiseResourceEvent> = []
  let step = -1
  const hook = createHook({
    init(id, type, parent, resource: unknown) {
      if (type !== `PROMISE`) return
      if (typeof resource === `object` && resource !== null)
        ids.set(resource, id)
      nodes.set(id, { id, parent, createdAt: step })
      events.push({ event: `created`, id, parent, step })
    },
    promiseResolve(id) {
      const node = nodes.get(id)
      if (!node) return
      node.settledAt = step
      events.push({ event: `settled`, id, parent: node.parent, step })
    },
    destroy(id) {
      const node = nodes.get(id)
      if (!node) return
      node.destroyedAt = step
      events.push({ event: `destroyed`, id, parent: node.parent, step })
    },
  })
  return {
    enable: () => hook.enable(),
    disable: () => hook.disable(),
    setStep: (next: number) => {
      step = next
    },
    tracksChild(parent: Promise<void>, child: Promise<void>) {
      const parentId = ids.get(parent)
      const childId = ids.get(child)
      const node = childId === undefined ? undefined : nodes.get(childId)
      return (
        parentId !== undefined &&
        node?.parent === parentId &&
        node.settledAt === undefined &&
        node.destroyedAt === undefined
      )
    },
    sample(promise: Promise<void>) {
      const id = ids.get(promise)
      const children = [...nodes.values()].filter((node) => node.parent === id)
      const selected = new Set(children.map((node) => node.id))
      if (id !== undefined) selected.add(id)
      return {
        nativeCompletionId: id ?? null,
        completionSettled:
          id !== undefined && nodes.get(id)?.settledAt !== undefined,
        nodes: children.map((node) => ({ ...node })),
        lineage: events
          .filter((event) => selected.has(event.id))
          .map((event) => ({ ...event })),
        unresolvedChildren: children
          .filter(
            (node) =>
              node.settledAt === undefined && node.destroyedAt === undefined,
          )
          .map((node) => node.id),
      }
    },
  }
}

const publicRow = ({ id, tag }: PublicRow): PublicRow => ({ id, tag })
const sortedRows = (rows: Iterable<PublicRow>) =>
  [...rows].map(publicRow).sort((a, b) => a.id - b.id)
const pending = (requests: ReadonlyArray<Request>) =>
  requests.filter(
    (request) =>
      request.held.isPending() && request.options.signal?.aborted === false,
  )
const requestData = (options: LoadSubsetOptions): RequestData => ({
  subscription: options.subscription,
  where: options.where,
  orderBy: options.orderBy,
  cursor: options.cursor,
  limit: options.limit,
  offset: options.offset,
  refetch: options.refetch,
})
const serializedRequestData = ({
  subscription: _subscription,
  ...data
}: RequestData) => JSON.stringify(data)
const snapshotRequestData = (options: LoadSubsetOptions): RequestSnapshot => {
  const data = requestData(options)
  return { ...data, serialized: serializedRequestData(data) }
}
const sameRequestData = (
  options: LoadSubsetOptions,
  snapshot: RequestSnapshot,
) =>
  options.subscription === snapshot.subscription &&
  options.where === snapshot.where &&
  options.orderBy === snapshot.orderBy &&
  options.cursor === snapshot.cursor &&
  options.limit === snapshot.limit &&
  options.offset === snapshot.offset &&
  options.refetch === snapshot.refetch &&
  serializedRequestData(requestData(options)) === snapshot.serialized
const sourceRow = ({ id, rank, tag }: SourceRow): SourceRow => ({
  id,
  rank,
  tag,
})
const copyInputBatches = (batches: ReadonlyArray<ReadonlyArray<SourceInput>>) =>
  batches.map((batch) =>
    batch.map((input) => ({
      ...input,
      value: sourceRow(input.value),
      previousValue: input.previousValue && sourceRow(input.previousValue),
    })),
  )

/**
 * The optional redundant continuation is an instrument control. It uses the
 * actual native completion and changes no production request or outcome. Its
 * rejection callback prevents cleanup from creating an unrelated host error.
 * The resource oracle runs ordinary and control observations through its same
 * independent anchored-capacity judgment.
 */
export async function receiveEffectReplayResources(
  history: EffectReplayResourceHistory,
  observe: (checkpoint: string, value: unknown) => void,
  redundantObserverPerAnnouncement = false,
  controls?: EffectReplayResourceControls,
): Promise<void> {
  if (!Number.isInteger(history.repetitions) || history.repetitions < 2)
    throw new Error(`Resource histories need at least two replay steps`)
  const authored = Array.from({ length: history.width }, (_, rank) => ({
    id: history.first + rank,
    rank,
    tag: `${history.tag}:${rank}`,
  }))
  const requests: Array<Request> = []
  const callbackRows = new Map<number, PublicRow>()
  const callbackEvents: Array<{ type: string; value: PublicRow }> = []
  const sourceErrors: Array<string> = []
  const sourceInputBatches: Array<Array<SourceInput>> = []
  let params: Parameters<SyncConfig<SourceRow, number>[`sync`]>[0] | undefined
  let syncRuns = 0
  let healthNotices = 0
  let holding = false
  let effect: Effect | undefined
  const source = createCollection<SourceRow, number>({
    getKey: (row) => row.id,
    gcTime: 0,
    syncMode: `on-demand`,
    sync: {
      sync(next) {
        params = next
        syncRuns++
        next.markReady()
        return {
          loadSubset(options) {
            if (!holding) {
              next.begin()
              for (const value of rowsForLoadSubset(authored, options))
                next.write({
                  type: source.has(value.id) ? `update` : `insert`,
                  value: { ...value },
                })
              return next.commit(options.signal)
            }
            const held = createDeferred<void>()
            const request: Request = {
              options,
              submitted: snapshotRequestData(options),
              held,
              outcome: `pending`,
            }
            const abort = () =>
              held.reject(new DOMException(`retired replay`, `AbortError`))
            options.signal?.addEventListener(`abort`, abort, { once: true })
            void held.promise.then(
              () => {
                request.outcome = `fulfilled`
                options.signal?.removeEventListener(`abort`, abort)
              },
              (error: unknown) => {
                if (
                  typeof error === `object` &&
                  error !== null &&
                  `name` in error &&
                  typeof error.name === `string`
                )
                  request.errorName = error.name
                request.outcome =
                  error instanceof Error && error.name === `AbortError`
                    ? `aborted`
                    : `rejected`
                options.signal?.removeEventListener(`abort`, abort)
              },
            )
            requests.push(request)
            return held.promise
          },
        }
      },
    },
  })
  source.createIndex((value) => value.rank, { indexType: BTreeIndex })
  const originalSubscribeChanges = source.subscribeChanges
  const subscribeChanges = source.subscribeChanges.bind(source)
  source.subscribeChanges = (callback, options) =>
    subscribeChanges(
      (changes: Parameters<ChangeListener<SourceRow, number>>[0]) => {
        sourceInputBatches.push(
          changes.map((change) => ({
            type: change.type,
            key: change.key,
            value: sourceRow(change.value),
            previousValue: change.previousValue
              ? sourceRow(change.previousValue)
              : null,
          })),
        )
        callback(changes)
      },
      options,
    )
  const resources = nativePromiseLineage()
  resources.enable()
  try {
    await withHistoryCleanup(
      async () => {
        effect = createEffect<PublicRow>({
          query: (q) =>
            q
              .from({ root: source })
              .orderBy(({ root }) => root.rank)
              .limit(history.width)
              .select(({ root }) => ({ id: root.id, tag: root.tag })),
          onBatch(events) {
            for (const event of events) {
              callbackEvents.push({
                type: event.type,
                value: publicRow(event.value),
              })
              if (event.type === `exit`) callbackRows.delete(event.value.id)
              else callbackRows.set(event.value.id, publicRow(event.value))
            }
          },
          onError: (error) => sourceErrors.push(error.message),
          onSourceError: (error) => sourceErrors.push(error.message),
          onHealthChange: () => healthNotices++,
        })
        await flushPromises()
        await flushPromises()
        const sync = params
        if (!sync) throw new Error(`Resource receiver has no source sync run`)
        const notices = healthNotices
        sync.reportError(new Error(`resource gate witness`))
        sync.reportHealthy()
        const gateReached = healthNotices > notices && !source.health.hasErrors
        observe(`initial`, {
          rows: sortedRows(callbackRows.values()),
          events: callbackEvents.map((event) => ({
            ...event,
            value: publicRow(event.value),
          })),
          sourceErrors: [...sourceErrors],
          disposed: effect.disposed,
          gateReached,
          sourceInputBatches: copyInputBatches(sourceInputBatches),
        })
        holding = true
        let priorCompletion: Promise<void> | undefined
        const rounds = controls?.rounds ?? 1
        for (let round = 0; round < rounds; round++) {
          const sourceInputOffset = sourceInputBatches.length
          let completion: Promise<void> | undefined
          let extraPurpose: Promise<void> | undefined
          let additionalPurposeOutcome: EffectReplayResourceSample[`additionalPurposeOutcome`] = `absent`
          let additionalPurposeDeliveries = 0
          let concreteSubscription: CollectionSubscription | undefined
          let firstRequests: Array<Request> = []
          for (let step = 0; step < history.repetitions; step++) {
            resources.setStep(round * history.repetitions + step)
            const previous = pending(requests)
            sync.begin()
            sync.truncate()
            await sync.commit()
            await flushPromises()
            await flushPromises()
            const current = pending(requests)
            const subscription = current[0]?.options.subscription
            if (!(subscription instanceof CollectionSubscription)) {
              observe(`receiving failure`, `Missing concrete subscription`)
              return
            }
            concreteSubscription = subscription
            const currentCompletion = subscription.pendingTruncateReplacement
            if (!currentCompletion) {
              observe(`receiving failure`, `Missing pending native completion`)
              return
            }
            completion ??= currentCompletion
            if (step === 0) firstRequests = current
            if (step === 0 && controls?.additionalPurposeBeforeAnchor) {
              // A separate diagnostic purpose consumes the actual verdict.
              // It is established before C and remains meaningful at the end.
              additionalPurposeOutcome = `pending`
              extraPurpose = currentCompletion.then(
                () => {
                  additionalPurposeDeliveries++
                  additionalPurposeOutcome = `fulfilled`
                },
                () => {
                  additionalPurposeDeliveries++
                  additionalPurposeOutcome = `rejected`
                },
              )
            }
            if (redundantObserverPerAnnouncement)
              void currentCompletion.then(
                () => {},
                () => {},
              )
            const sample: EffectReplayResourceSample = {
              round,
              step,
              sameCompletion: currentCompletion === completion,
              completionPending:
                subscription.pendingTruncateReplacement === completion,
              ...resources.sample(completion),
              currentAcquisitions: current.length,
              sameRequestData: (() => {
                const remaining = firstRequests.map(
                  (request) => request.submitted,
                )
                for (const request of current) {
                  const index = remaining.findIndex((first) =>
                    sameRequestData(request.options, first),
                  )
                  if (index < 0) return false
                  remaining.splice(index, 1)
                }
                return remaining.length === 0
              })(),
              requestDataImmutable: requests.every((request) =>
                sameRequestData(request.options, request.submitted),
              ),
              submittedRequestData: current.map(
                (request) => request.submitted.serialized,
              ),
              retiredAcquisitions: previous.length,
              retiredSignalsAborted: previous.every(
                (request) => request.options.signal?.aborted === true,
              ),
              retiredOutcomes: previous.map((request) => request.outcome),
              retiredErrorNames: previous.map((request) => request.errorName),
              subscriptionLoading: subscription.status === `loadingSubset`,
              sourceRows: sortedRows(source.values()),
              callbackRows: sortedRows(callbackRows.values()),
              callbackEvents: callbackEvents.map((event) => ({
                ...event,
                value: publicRow(event.value),
              })),
              sourceInputBatches: copyInputBatches(
                sourceInputBatches.slice(sourceInputOffset),
              ),
              sourceErrors: [...sourceErrors],
              disposed: effect.disposed,
              syncRuns,
              gateReached,
              distinctFromPriorCompletion:
                priorCompletion === undefined || completion !== priorCompletion,
              additionalPurposeTracked:
                extraPurpose !== undefined &&
                resources.tracksChild(completion, extraPurpose),
              additionalPurposeOutcome,
              additionalPurposeDeliveries,
            }
            observe(`replay resources`, sample)
          }
          if (!completion || !concreteSubscription) return
          if (controls) {
            const dispose =
              round + 1 === rounds && controls.finalization === `dispose`
            if (dispose) {
              await effect.dispose()
            } else {
              // Applied receipts precede provider fulfillment. Answer only live
              // requests, including any continuation the current replay owes.
              for (
                let attempt = 0;
                attempt < authored.length * 3 + 5;
                attempt++
              ) {
                const current = pending(requests)
                if (current.length === 0) break
                sync.begin()
                const rows = new Map<number, SourceRow>()
                for (const request of current)
                  for (const row of rowsForLoadSubset(
                    authored,
                    request.options,
                  ))
                    rows.set(row.id, row)
                for (const row of rows.values())
                  sync.write({
                    type: source.has(row.id) ? `update` : `insert`,
                    value: { ...row },
                  })
                await sync.commit()
                for (const request of current) request.held.resolve()
                await flushPromises()
                await flushPromises()
              }
            }
            await flushPromises()
            await flushPromises()
            observe(`replay resources ended`, {
              round,
              finalization: dispose ? `dispose` : `settle`,
              ...resources.sample(completion),
              completionStillCurrent:
                concreteSubscription.pendingTruncateReplacement === completion,
              currentAcquisitions: pending(requests).length,
              disposed: effect.disposed,
              callbackRows: sortedRows(callbackRows.values()),
              sourceErrors: [...sourceErrors],
              additionalPurposeOutcome,
              additionalPurposeDeliveries,
            })
          }
          priorCompletion = completion
        }
      },
      () => [
        () => effect?.dispose(),
        () => {
          holding = false
          for (const request of requests) request.held.resolve()
        },
        () => source.cleanup(),
      ],
    )
  } finally {
    resources.disable()
    source.subscribeChanges = originalSubscribeChanges
  }
}
