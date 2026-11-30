import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

/**
 * Coherent publication delivers readiness over the complete graph result.
 * Once two new facades have applied, a throwing ready callback on one must
 * leave both ready and let the other callback run. The source or releasing
 * mutation reports the original callback error, and an accepted root's
 * applied receipt still fulfills. A source snapshot also produces ordinary
 * facade writes, whose readiness belongs to the graph publication.
 */
export const facadeReadinessPlans = (
  [
    'root output from a source delta',
    'root output from a source snapshot',
    'child-only output',
    'child-only output with empty nested facades',
  ] as const
).flatMap((output) =>
  (['throw first', 'throw last', 'throw alone', 'no throw'] as const).map(
    (readiness) => ({
      scenario: `new facade readiness after ${output}: ${readiness}` as const,
      output,
      readiness,
    }),
  ),
)

export type FacadeReadinessPlan = (typeof facadeReadinessPlans)[number]
export type FacadeReadinessHistory = { keyOffset: number; value: number }

const waiting = 'before facade readiness'
const delivered = 'after facade readiness'
const registered = 'new facade readiness registered during preparation'

type SourceRow = {
  id: number
  parent: number
  kind: 'parent' | 'child' | 'leaf'
  value: number
}
type CallbackReceipt = { acceptance: string; application: string }
type PublicationRows = Array<[number, number, Array<[number, number]>] | null>
type ReadyRead = { id: number; rows: PublicationRows }
type ChildRow = { id: number; value: number }
type Facade = {
  status: string
  readonly toArray: ReadonlyArray<ChildRow>
  onFirstReady: (callback: () => void) => () => void
}

function input(
  { keyOffset, value }: FacadeReadinessHistory,
  { output, readiness }: FacadeReadinessPlan,
) {
  const rootOutput =
    output === 'root output from a source delta' ||
    output === 'root output from a source snapshot'
  const hasLeafRows = output !== 'child-only output with empty nested facades'
  const parent: SourceRow = {
    id: keyOffset + 1,
    parent: 0,
    kind: 'parent',
    value: 0,
  }
  const child: SourceRow = {
    id: keyOffset + 101,
    parent: parent.id,
    kind: 'child',
    value: 0,
  }
  const leaf: SourceRow = {
    id: keyOffset + 1001,
    parent: child.id,
    kind: 'leaf',
    value: 0,
  }
  const entries = Array.from(
    { length: readiness === 'throw alone' ? 1 : 2 },
    (_, index) => {
      const nextParent: SourceRow = {
        ...parent,
        id: parent.id + index + 1,
        value: value + index,
      }
      const nextChild: SourceRow = {
        ...child,
        id: child.id + index + 1,
        parent: rootOutput ? nextParent.id : parent.id,
        value: value * 2 + index,
      }
      const nextLeaf: SourceRow = {
        ...leaf,
        id: leaf.id + index + 1,
        parent: nextChild.id,
        value: value * 3 + index,
      }
      return { parent: nextParent, child: nextChild, leaf: nextLeaf }
    },
  )
  const targets = entries.map((entry) =>
    rootOutput ? entry.parent.id : entry.child.id,
  )
  const faultId =
    readiness === 'no throw'
      ? undefined
      : readiness === 'throw last'
        ? targets.at(-1)
        : targets[0]
  return {
    baseline: [parent, child, leaf],
    entries,
    faultId,
    hasLeafRows,
    rootOutput,
    targets,
  }
}

// Source facts determine every exposed parent-child pair independently of
// how the adapter prepares row storage or invokes readiness callbacks.
export function modelFacadeReadiness(
  history: FacadeReadinessHistory,
  plan: FacadeReadinessPlan,
) {
  const { entries, faultId, hasLeafRows, rootOutput, targets } = input(
    history,
    plan,
  )
  const rows: PublicationRows = entries.map(({ parent, child, leaf }) =>
    rootOutput
      ? [parent.id, parent.value, [[child.id, child.value]]]
      : [child.id, child.value, hasLeafRows ? [[leaf.id, leaf.value]] : []],
  )
  const receipts = (application: string) =>
    rootOutput ? [{ acceptance: 'fulfilled', application }] : []
  return [
    {
      checkpoint: waiting,
      value: {
        receipts: receipts('pending'),
        rows: targets.map(() => null),
        readyCalls: [],
        publications: [],
      },
    },
    {
      checkpoint: delivered,
      value: {
        receipts: receipts('fulfilled'),
        rootStatus: 'ready',
        statuses: targets.map(() => 'ready'),
        readyCalls: targets.map((id) => ({ id, rows })),
        publications: [rows],
        reportedFailure: faultId === undefined ? null : 'original cause',
      },
    },
  ]
}

export function reachedFacadeReadiness(
  history: FacadeReadinessHistory,
  plan: FacadeReadinessPlan,
  trace: ReadonlyArray<Observation>,
): boolean {
  const { faultId, rootOutput, targets } = input(history, plan)
  const registeredIds = trace.find(
    ({ checkpoint }) => checkpoint === registered,
  )?.value as ReadonlyArray<number> | undefined
  const before = trace.find(({ checkpoint }) => checkpoint === waiting)
    ?.value as { receipts: ReadonlyArray<CallbackReceipt> } | undefined
  const after = trace.find(({ checkpoint }) => checkpoint === delivered)
    ?.value as { readyCalls: ReadonlyArray<ReadyRead> } | undefined
  return (
    registeredIds?.length === targets.length &&
    targets.every((id) => registeredIds.includes(id)) &&
    before?.receipts.length === Number(rootOutput) &&
    before.receipts.every(
      ({ acceptance, application }) =>
        acceptance === 'fulfilled' && application === 'pending',
    ) &&
    (faultId === undefined ||
      after?.readyCalls.some(({ id }) => id === faultId) === true)
  )
}

// A custom index preparing the receiving Collection is handed each proposed
// row, including its real new facade. Register onFirstReady there so the
// callback belongs to the facade's first real publication.
export async function driveFacadeReadiness(
  history: FacadeReadinessHistory,
  plan: FacadeReadinessPlan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { baseline, entries, faultId, hasLeafRows, rootOutput, targets } =
    input(history, plan)
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of baseline) writer.write({ type: 'insert', value: row })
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
          nested: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.parent, parent.id))
              .select(({ child }) => ({
                id: child.id,
                value: child.value,
                nested: include(
                  q
                    .from({ leaf: source })
                    .where(({ leaf }) => eq(leaf.kind, 'leaf'))
                    .where(({ leaf }) => eq(leaf.parent, child.id))
                    .select(({ leaf }) => ({ id: leaf.id, value: leaf.value })),
                ),
              })),
          ),
        })),
  })
  const fault = new Error('facade ready callback failed')
  const receipts: Array<CallbackReceipt> = []
  let observeReceipts = false
  const trackReceipt = (receipt: SyncAppliedReceipt) => {
    const accepted = whenSyncAccepted(receipt)
    const state = {
      acceptance: accepted === true ? 'fulfilled' : 'pending',
      application: receipt === true ? 'fulfilled' : 'pending',
    }
    receipts.push(state)
    if (accepted !== true)
      void accepted.then(
        () => {
          state.acceptance = 'fulfilled'
        },
        () => {
          state.acceptance = 'rejected'
        },
      )
    if (receipt !== true)
      void receipt.then(
        () => {
          state.application = 'fulfilled'
        },
        () => {
          state.application = 'rejected'
        },
      )
  }
  const root = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        return options.sync.sync({
          ...params,
          commit(signal) {
            const receipt = params.commit(signal)
            if (observeReceipts) trackReceipt(receipt)
            return receipt
          },
        })
      },
    },
  })
  const gate = createDeferred<void>()
  let mutationSettlement: Promise<string | null> | undefined
  const cleanup: Array<() => void> = []
  const failureOf = (error: unknown) =>
    error === fault ? 'original cause' : 'unexpected failure'
  return withOracleCleanup(async () => {
    await root.preload()
    const receiver = rootOutput ? root : root.get(baseline[0]!.id)!.nested
    const facades = new Map<number, Facade>()
    const readyCalls: Array<ReadyRead> = []
    const publications: Array<PublicationRows> = []
    const rows = (): PublicationRows =>
      targets.map((id) => {
        const row = rootOutput
          ? root.base.get(id)
          : root.get(baseline[0]!.id)!.nested.base.get(id)
        return row
          ? [
              id,
              row.value,
              row.nested.toArray.map((child: ChildRow) => [
                child.id,
                child.value,
              ]),
            ]
          : null
      })
    const subscription = receiver.subscribeChanges(
      () => publications.push(rows()),
      { includeInitialState: false },
    )
    cleanup.push(() => subscription.unsubscribe())
    class ObserveFacadeReadiness extends BasicIndex {
      override add(key: string | number, row: ChildRow & { nested: Facade }) {
        if (targets.includes(row.id) && !facades.has(row.id)) {
          facades.set(row.id, row.nested)
          cleanup.push(
            row.nested.onFirstReady(() => {
              readyCalls.push({ id: row.id, rows: rows() })
              if (row.id === faultId) throw fault
            }),
          )
        }
        super.add(key, row)
      }
    }
    receiver.createIndex((row: ChildRow) => row.id, {
      indexType: ObserveFacadeReadiness,
    })
    const recordWaiting = () =>
      observe(waiting, {
        receipts: receipts.map((receipt) => ({ ...receipt })),
        rows: rows(),
        readyCalls: [...readyCalls],
        publications: [...publications],
      })
    if (rootOutput) {
      const transaction = createTransaction({
        autoCommit: false,
        mutationFn: () => gate.promise,
      })
      transaction.mutate(() =>
        root.update(baseline[0]!.id, { optimistic: false }, (draft) => {
          draft.value = -1
        }),
      )
      mutationSettlement = transaction.commit().then(() => null, failureOf)
    } else recordWaiting()
    observeReceipts = true
    const sourceSnapshot = plan.output === 'root output from a source snapshot'
    writer.begin(sourceSnapshot ? { snapshot: true } : undefined)
    if (sourceSnapshot)
      for (const row of baseline) writer.write({ type: 'insert', value: row })
    for (const { parent, child, leaf } of entries) {
      if (rootOutput) writer.write({ type: 'insert', value: parent })
      writer.write({ type: 'insert', value: child })
      if (hasLeafRows) writer.write({ type: 'insert', value: leaf })
    }
    let reportedFailure: string | null = null
    try {
      await writer.commit()
    } catch (error) {
      reportedFailure = failureOf(error)
    }
    if (rootOutput) {
      recordWaiting()
      gate.resolve()
      reportedFailure ??= (await mutationSettlement) ?? null
    }
    await Promise.resolve()
    observe(delivered, {
      receipts: receipts.map((receipt) => ({ ...receipt })),
      rootStatus: root.status,
      statuses: targets.map((id) => facades.get(id)?.status),
      readyCalls: [...readyCalls].sort((left, right) => left.id - right.id),
      publications: [...publications],
      reportedFailure,
    })
    observe(registered, [...facades.keys()])
  }, [
    async () => {
      gate.resolve()
      await mutationSettlement
    },
    () => {
      for (const stop of cleanup) stop()
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}
