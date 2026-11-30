import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import {
  whenSyncAccepted,
  withAcceptedReceipt,
} from '../../src/sync-receipt.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

export type FacadeWrapperCopyPlan = {
  delayed: boolean
  copyOptions: boolean
  copyRows: boolean
  normalizeSignal: boolean
  preservePublication?: boolean
  independentBeforeForward?: boolean
  independentUsesOfferSignal?: boolean
  reuseSignal?: boolean
  abortBeforeAcceptance?: boolean
  abortDuringPreparation?: boolean
}

export const wrapperIndependentCommitCut = 'at independent core commit return'

export const wrapperPublicationCases = [false, true].flatMap((delayed) =>
  [false, true].map((independentBeforeForward) => ({
    name: `${delayed ? 'delayed' : 'immediate'} wrapper forwarding publication through copied options and equivalent abort behavior${independentBeforeForward ? ' after an equal independent root write' : ''}`,
    hold: false,
    wrapperCopy: {
      delayed,
      copyOptions: true,
      copyRows: true,
      normalizeSignal: true,
      preservePublication: true,
      independentBeforeForward,
    } satisfies FacadeWrapperCopyPlan,
  })),
)

export const wrapperSharedSignalCases = wrapperPublicationCases
  .filter(({ wrapperCopy }) => wrapperCopy.independentBeforeForward)
  .map((scenario) => ({
    ...scenario,
    name: `${scenario.wrapperCopy.delayed ? 'delayed' : 'immediate'} wrapper sharing one commit signal with an equal independent write`,
    wrapperCopy: {
      ...scenario.wrapperCopy,
      normalizeSignal: false,
      independentUsesOfferSignal: true,
    },
  }))

export const wrapperAbortedPublicationCase = {
  name: 'delayed wrapper aborts while carrying the publication identity',
  hold: false,
  wrapperCopy: {
    delayed: true,
    copyOptions: true,
    copyRows: true,
    normalizeSignal: true,
    preservePublication: true,
    abortBeforeAcceptance: true,
  } satisfies FacadeWrapperCopyPlan,
}

export const wrapperPreparationAbortCases = [false, true].map((delayed) => ({
  name: `${delayed ? 'delayed' : 'immediate'} wrapper aborts from a facade index before acceptance`,
  hold: false,
  wrapperCopy: {
    ...wrapperAbortedPublicationCase.wrapperCopy,
    delayed,
    normalizeSignal: false,
    abortBeforeAcceptance: false,
    abortDuringPreparation: true,
  } satisfies FacadeWrapperCopyPlan,
}))

const abortInIndex = 'facade index aborts the actual core commit signal'

// Coherent publication (ARCHITECTURE.md) binds facade writes to the accepted
// graph transaction. When a wrapper forwards that transaction's identity, an
// equal independent root write can apply first with the prior facade rows.
// Signal reuse preserves only cancellation. An independent transaction
// publishes its own root write whether it uses the signal before or after
// core takes the graph transaction's publication identity.
// This model derives each public cut from the authored relation, without
// using the builder's offer metadata or the core queue projection.
export function modelFacadeWrapperCopy(
  value: number,
  plan: FacadeWrapperCopyPlan,
) {
  const before = [0, 0]
  const independentPrefix = [value, 0]
  const after = [value, value + 1]
  const suffix = [value, value + 2]
  const event = (
    owner: string,
    previous: number,
    value: number,
    rows: Array<number>,
  ) => ({
    owner,
    type: 'update',
    previous,
    value,
    base: rows,
    rows,
  })
  const rootEvent = event(
    'root',
    0,
    value,
    plan.independentBeforeForward ? independentPrefix : after,
  )
  const childEvent = event('child', 0, value + 1, after)
  const suffixEvents = [
    rootEvent,
    childEvent,
    event('child', value + 1, value + 2, suffix),
  ]
  const publication = (
    rows: Array<number>,
    events: Array<ReturnType<typeof event>>,
  ) => ({
    base: rows,
    rows,
    sameFacade: true,
    events,
  })
  const cut = (
    rows: Array<number>,
    stage: 'pending' | 'fulfilled' | 'abort',
    events: Array<ReturnType<typeof event>>,
  ) => ({
    ...publication(rows, events),
    acceptance: stage,
    application: stage,
  })
  // Core samples the forwarded abort at acceptance. An abandoned graph
  // offer exposes neither half. A later source change can then publish the
  // retained root write together with the newer child row, exactly once.
  if (plan.abortBeforeAcceptance || plan.abortDuringPreparation)
    return {
      'offered source rows': after,
      'at core commit return': publication(before, []),
      'before wrapper delivery': cut(
        before,
        plan.delayed ? 'pending' : 'abort',
        [],
      ),
      'after wrapper delivery': cut(before, 'abort', []),
      'wrapper forwarded publication': true,
      ...(plan.abortDuringPreparation && {
        [abortInIndex]: {
          base: before,
          rows: before,
          before: false,
          after: true,
        },
        'next graph receipt': {
          acceptance: 'fulfilled',
          application: 'fulfilled',
        },
      }),
      'after child-only next use': cut(suffix, 'abort', [
        event('root', 0, value, suffix),
        event('child', 0, value + 2, suffix),
      ]),
    }
  const independent = [value + 3, value + 2]
  return {
    'offered source rows': after,
    ...(plan.independentBeforeForward && {
      [wrapperIndependentCommitCut]: {
        ...publication(independentPrefix, [rootEvent]),
        applied: true,
      },
    }),
    'at core commit return': publication(after, [rootEvent, childEvent]),
    'before wrapper delivery': plan.delayed
      ? cut(before, 'pending', [])
      : cut(after, 'fulfilled', [rootEvent, childEvent]),
    'after wrapper delivery': cut(after, 'fulfilled', [rootEvent, childEvent]),
    'after child-only next use': cut(suffix, 'fulfilled', suffixEvents),
    ...(plan.preservePublication && { 'wrapper forwarded publication': true }),
    ...(plan.reuseSignal && {
      'after independent commit reuses the signal': cut(
        independent,
        'fulfilled',
        [...suffixEvents, event('root', value, value + 3, independent)],
      ),
    }),
  }
}

type SourceRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  value: number
}

function watchReceipt(receipt: SyncAppliedReceipt | undefined) {
  const stages = { acceptance: 'pending', application: 'pending' }
  if (receipt !== undefined) {
    for (const [stage, completion] of [
      ['acceptance', whenSyncAccepted(receipt)],
      ['application', receipt],
    ] as const) {
      void Promise.resolve(completion).then(
        () => {
          stages[stage] = 'fulfilled'
        },
        (error: unknown) => {
          stages[stage] =
            error instanceof Error && error.name === 'AbortError'
              ? 'abort'
              : 'rejected'
        },
      )
    }
  }
  return () => ({ ...stages })
}

// A real wrapper defers begin/write calls until commit. Its immediate and
// delayed paths differ only in when they call the same core callbacks.
export async function driveFacadeWrapperCopy(
  value: number,
  plan: FacadeWrapperCopyPlan,
  observe: (cut: string, value: unknown) => void,
): Promise<void> {
  const parent: SourceRow = { id: 1, group: 1, kind: 'parent', value: 0 }
  const child: SourceRow = { id: 2, group: 1, kind: 'child', value: 0 }
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        writer.write({ type: 'insert', value: parent })
        writer.write({ type: 'insert', value: child })
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  let offered: SyncAppliedReceipt | undefined
  let deliver: (() => void) | undefined
  let reuseSignal: (() => SyncAppliedReceipt) | undefined
  let observeCommitReturn: (() => void) | undefined
  let observeIndependentCommitReturn:
    ((receipt: SyncAppliedReceipt) => void) | undefined
  let configured = false
  let copiedOptions = false
  let copiedRows = 0
  let forwardedPublication = false
  let projectedAbort = false
  let reusedOfferSignal = false
  let forwardedAbortedSignal = false
  let activeCancellation: AbortController | undefined
  let nextReceipt: ReturnType<typeof watchReceipt> | undefined
  const live = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        let operations: Array<() => void> = []
        return options.sync.sync({
          ...params,
          begin: (input) => {
            const copy = configured && plan.copyOptions
            const forward = copy
              ? {
                  snapshot: input?.snapshot,
                  ...(plan.preservePublication && {
                    publication: input?.publication,
                  }),
                }
              : input
            operations.push(() => {
              if (copy) {
                copiedOptions = forward !== input
                forwardedPublication =
                  forward?.publication !== undefined &&
                  forward.publication === input?.publication
              }
              params.begin(forward)
            })
          },
          write: (change) => {
            const forward =
              configured && plan.copyRows && 'value' in change
                ? { ...change, value: { ...change.value } }
                : change
            operations.push(() => {
              if (forward !== change) copiedRows++
              params.write(forward)
            })
          },
          commit: (signal) => {
            const batch = operations
            operations = []
            const nextAfterAbort =
              (plan.abortBeforeAcceptance || plan.abortDuringPreparation) &&
              offered !== undefined
            const cancellation = new AbortController()
            const commit = () => {
              // Supply cancellation even when the builder supplies no signal.
              // On the sharing path the same object reaches both commits.
              if (configured && plan.abortBeforeAcceptance && !nextAfterAbort)
                cancellation.abort()
              const offeredSignal =
                plan.abortBeforeAcceptance || plan.abortDuringPreparation
                  ? cancellation.signal
                  : (signal ?? cancellation.signal)
              const acceptedSignal =
                configured && plan.normalizeSignal
                  ? offeredSignal.aborted
                    ? AbortSignal.abort(offeredSignal.reason)
                    : new AbortController().signal
                  : offeredSignal
              if (configured && plan.normalizeSignal) {
                projectedAbort =
                  acceptedSignal.aborted === offeredSignal.aborted &&
                  acceptedSignal !== offeredSignal
                forwardedAbortedSignal = acceptedSignal.aborted
              }
              if (configured && plan.independentBeforeForward) {
                // The upcoming graph write names this same root row. Commit
                // an independent write first while the offer remains pending.
                const { id, children } = params.collection.base.get(1)!
                params.begin({ snapshot: false })
                params.write({ type: 'update', value: { id, value, children } })
                const independentSignal = plan.independentUsesOfferSignal
                  ? offeredSignal
                  : undefined
                reusedOfferSignal =
                  independentSignal === acceptedSignal &&
                  independentSignal?.aborted === false
                observeIndependentCommitReturn?.(
                  params.commit(independentSignal),
                )
              }
              for (const operation of batch) operation()
              if (
                plan.abortDuringPreparation &&
                acceptedSignal === cancellation.signal
              )
                activeCancellation = cancellation
              let receipt: SyncAppliedReceipt
              try {
                receipt = params.commit(acceptedSignal)
              } finally {
                activeCancellation = undefined
              }
              if (nextAfterAbort) nextReceipt = watchReceipt(receipt)
              if (configured && plan.reuseSignal && acceptedSignal) {
                reuseSignal = () => {
                  const row = params.collection.base.get(1)!
                  params.begin()
                  params.write({
                    type: 'update',
                    value: { ...row, value: value + 3 },
                  })
                  return params.commit(acceptedSignal)
                }
              }
              observeCommitReturn?.()
              return receipt
            }
            if (!configured || nextAfterAbort) return commit()
            if (!plan.delayed) return (offered = commit())
            const accepted = createDeferred<void>()
            const applied = createDeferred<void>()
            deliver = () => {
              deliver = undefined
              try {
                const receipt = commit()
                void Promise.resolve(whenSyncAccepted(receipt)).then(
                  () => accepted.resolve(),
                  accepted.reject,
                )
                void Promise.resolve(receipt).then(
                  () => applied.resolve(),
                  applied.reject,
                )
              } catch (error) {
                accepted.reject(error)
                applied.reject(error)
              }
            }
            return (offered = withAcceptedReceipt(
              applied.promise,
              accepted.promise,
            ))
          },
        })
      },
    },
  })
  const stops: Array<() => void> = []
  const turn = () => new Promise<void>((done) => setTimeout(done, 0))
  return withOracleCleanup(async () => {
    await live.preload()
    const facade: Collection<{ id: number; value: number }> =
      live.get(1)!.children
    const base = () => [live.base.get(1)?.value, facade.base.get(2)?.value]
    const rows = () => [live.get(1)?.value, facade.get(2)?.value]
    if (plan.abortDuringPreparation) {
      class AbortingIndex extends BTreeIndex {
        override update(
          key: string | number,
          previous: { value: number },
          next: { value: number },
        ) {
          const cancellation = activeCancellation
          if (cancellation && next.value === value + 1) {
            const before = cancellation.signal.aborted
            const snapshot = { base: base(), rows: rows() }
            cancellation.abort()
            observe(abortInIndex, {
              ...snapshot,
              before,
              after: cancellation.signal.aborted,
            })
          }
          super.update(key, previous, next)
        }
      }
      facade.createIndex((row) => row.value, { indexType: AbortingIndex })
    }
    const events: Array<unknown> = []
    const record = (
      owner: string,
      changes: ReadonlyArray<{
        type: string
        previousValue?: { value: number }
        value: { value: number }
      }>,
    ) => {
      for (const change of changes)
        events.push({
          owner,
          type: change.type,
          previous: change.previousValue?.value,
          value: change.value.value,
          base: base(),
          rows: rows(),
        })
    }
    const rootSub = live.subscribeChanges(
      (changes) => record('root', changes),
      { includeInitialState: false },
    )
    const facadeSub = facade.subscribeChanges(
      (changes) => record('child', changes),
      { includeInitialState: false },
    )
    stops.push(
      () => rootSub.unsubscribe(),
      () => facadeSub.unsubscribe(),
    )
    const publication = () => ({
      base: base(),
      rows: rows(),
      sameFacade: live.get(1)?.children === facade,
      events: [...events],
    })
    observeCommitReturn = () => observe('at core commit return', publication())
    observeIndependentCommitReturn = (receipt) =>
      observe(wrapperIndependentCommitCut, {
        ...publication(),
        applied: receipt === true,
      })
    configured = true
    writer.begin()
    writer.write({ type: 'update', value: { ...parent, value } })
    writer.write({ type: 'update', value: { ...child, value: value + 1 } })
    writer.commit()
    observe('offered source rows', [source.get(1)?.value, source.get(2)?.value])
    const receipt = offered as SyncAppliedReceipt | undefined
    observe(
      'wrapper received a root offer',
      receipt !== undefined && (!plan.delayed || deliver !== undefined),
    )
    const graphReceipt = watchReceipt(receipt)
    const cut = () => ({
      ...publication(),
      ...graphReceipt(),
    })
    await turn()
    observe('before wrapper delivery', cut())
    deliver?.()
    await turn()
    observe('after wrapper delivery', cut())
    observe('wrapper transformations ran', {
      copiedOptions,
      copiedRows,
      projectedAbort,
      reusedOfferSignal,
      forwardedAbortedSignal,
    })
    if (plan.preservePublication)
      observe('wrapper forwarded publication', forwardedPublication)
    writer.begin()
    writer.write({ type: 'update', value: { ...child, value: value + 2 } })
    writer.commit()
    observe('source child-only write ran', source.get(2)?.value === value + 2)
    await turn()
    if (plan.abortDuringPreparation)
      observe('next graph receipt', nextReceipt?.())
    observe('after child-only next use', cut())
    if (plan.reuseSignal && reuseSignal) {
      const independent = watchReceipt(reuseSignal())
      const received = publication()
      await turn()
      observe('after independent commit reuses the signal', {
        ...received,
        ...independent(),
      })
    }
  }, [
    () => {
      for (const stop of stops) stop()
    },
    () => live.cleanup(),
    () => source.cleanup(),
  ])
}

export function reachedFacadeWrapperCopy(
  plan: FacadeWrapperCopyPlan,
  trace: ReadonlyArray<Observation>,
): boolean {
  const at = (cut: string) =>
    trace.find(({ checkpoint }) => checkpoint === cut)?.value
  const copies = at('wrapper transformations ran') as
    | {
        copiedOptions: boolean
        copiedRows: number
        projectedAbort: boolean
        reusedOfferSignal: boolean
        forwardedAbortedSignal: boolean
      }
    | undefined
  return (
    at('wrapper received a root offer') === true &&
    at('at core commit return') !== undefined &&
    at('source child-only write ran') === true &&
    (!plan.preservePublication ||
      at('wrapper forwarded publication') === true) &&
    (!plan.independentBeforeForward ||
      at(wrapperIndependentCommitCut) !== undefined) &&
    (!plan.reuseSignal ||
      at('after independent commit reuses the signal') !== undefined) &&
    (!plan.abortDuringPreparation ||
      ((at(abortInIndex) as { before?: boolean; after?: boolean } | undefined)
        ?.before === false &&
        (at(abortInIndex) as { after?: boolean } | undefined)?.after ===
          true)) &&
    copies?.copiedOptions === plan.copyOptions &&
    copies.copiedRows === (plan.copyRows ? 1 : 0) &&
    copies.projectedAbort === plan.normalizeSignal &&
    copies.reusedOfferSignal === Boolean(plan.independentUsesOfferSignal) &&
    copies.forwardedAbortedSignal === Boolean(plan.abortBeforeAcceptance)
  )
}
