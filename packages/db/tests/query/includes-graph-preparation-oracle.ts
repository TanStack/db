import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { CollectionConfigurationError } from '../../src/errors.js'
import { BaseIndex } from '../../src/indexes/base-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Collection } from '../../src/collection/index.js'

export type GraphPreparationCase =
  | `Collection comparison returns`
  | `Collection comparison throws`
  | `an arrow index method prepares privately`
  | `complete graph snapshot waits for root persistence`
  | `complete graph snapshot waits while a peer optimistic edit rolls back`
  | keyof typeof registrationCases

const registrationCases = {
  'root rejects index registration without preparation': [`root`, false],
  'facade rejects index registration without preparation': [`facade`, false],
  'source permits index registration without preparation': [`source`, false],
  'root permits index registration with custom preparation': [`root`, true],
  'facade permits index registration with custom preparation': [`facade`, true],
} as const

function indexRegistration(scenario: GraphPreparationCase) {
  if (Object.hasOwn(registrationCases, scenario))
    return registrationCases[scenario as keyof typeof registrationCases]
  return undefined
}

export const graphPreparationCases: ReadonlyArray<GraphPreparationCase> = [
  `Collection comparison returns`,
  `Collection comparison throws`,
  `an arrow index method prepares privately`,
  `complete graph snapshot waits for root persistence`,
  `complete graph snapshot waits while a peer optimistic edit rolls back`,
  ...(Object.keys(registrationCases) as Array<keyof typeof registrationCases>),
]

/**
 * Coherent publication includes user-supplied Collection ordering and
 * index methods. An affected optimistic transaction holds graph application,
 * including a complete graph result forwarded as a snapshot transaction.
 * The four numbers stand for two authored root values and their child values.
 */
export function modelGraphPreparation(
  scenario: GraphPreparationCase,
  value: number,
) {
  const prior = [0, 0, 0, 0]
  const applied = [value, value, value, value]
  const registration = indexRegistration(scenario)
  if (registration) {
    // The maintainer chose registration as the eligibility boundary for
    // graph-owned indexes. A rejected attempt publishes no index metadata.
    const [owner, prepares] = registration
    const allowed = owner === `source` || prepares
    return {
      [`custom index registration`]: {
        owner,
        prepares,
        outcome: allowed ? `registered` : `configuration error`,
        builds: Number(allowed),
        metadata: Number(allowed),
        added: Number(allowed),
      },
      [`publication after index registration`]: {
        base: applied,
        keys: !allowed
          ? null
          : owner === `source`
            ? [1, 2, 3, 4]
            : owner === `root`
              ? [1, 3]
              : [2],
      },
    }
  }
  const fails = scenario === `Collection comparison throws`
  const index = scenario === `an arrow index method prepares privately`
  const peerRollback =
    scenario ===
    `complete graph snapshot waits while a peer optimistic edit rolls back`
  const snapshot =
    peerRollback ||
    scenario === `complete graph snapshot waits for root persistence`
  return {
    ...(snapshot
      ? {
          [`graph snapshot waits`]: {
            base: prior,
            receipt: [`fulfilled`, `pending`],
          },
        }
      : index
        ? {
            [`first graph preparation read`]: {
              base: prior,
              indexKeys: [[2], []],
            },
          }
        : { [`comparison-time graph reads`]: [prior] }),
    ...(peerRollback && {
      [`optimistic rollback while the graph waits`]: {
        row: 0,
        base: prior,
        callbacks: [prior],
        receipt: [`fulfilled`, `pending`],
      },
    }),
    [`graph preparation settles`]: {
      base: fails ? prior : applied,
      status: fails ? `crashed` : `ready`,
      receipt: [`fulfilled`, fails ? `comparison fault` : `fulfilled`],
      callbacks: fails ? [] : [applied],
    },
  }
}

type SourceRow = { id: number; group: number; kind: string; value: number }
type ChildRow = { id: number; value: number }
type RootRow = ChildRow & { children: Collection<ChildRow> }
type SyncMethods = Parameters<SyncConfig<SourceRow>[`sync`]>[0]

export async function driveGraphPreparation(
  scenario: GraphPreparationCase,
  value: number,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const rows: Array<SourceRow> = [
    { id: 1, group: 1, kind: `parent`, value: 0 },
    { id: 2, group: 1, kind: `child`, value: 0 },
    { id: 3, group: 2, kind: `parent`, value: 0 },
    { id: 4, group: 2, kind: `child`, value: 0 },
  ]
  let sourceSync!: SyncMethods
  const source = createCollection<SourceRow>({
    getKey: (row: SourceRow) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync: (methods) => {
        sourceSync = methods
        methods.begin()
        for (const row of rows) methods.write({ type: `insert`, value: row })
        methods.commit()
        methods.markReady()
      },
    },
  })
  const configuration = liveQueryCollectionOptions({
    getKey: (row) => row.id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, `parent`))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, `child`))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  const fails = scenario === `Collection comparison throws`
  const peerRollback =
    scenario ===
    `complete graph snapshot waits while a peer optimistic edit rolls back`
  const snapshot =
    peerRollback ||
    scenario === `complete graph snapshot waits for root persistence`
  const customCompare = scenario === `Collection comparison returns` || fails
  const fault = new Error(`graph comparison faults`)
  const gate = createDeferred<void>()
  const peerGate = createDeferred<void>()
  let armed = false
  let checkCompare: ((left: number, right: number) => void) | undefined
  let receipt = [`missing`, `missing`]
  const record = (applied: SyncAppliedReceipt) => {
    const accepted = whenSyncAccepted(applied)
    receipt = [
      accepted === true ? `fulfilled` : `pending`,
      applied === true ? `fulfilled` : `pending`,
    ]
    void Promise.resolve(applied).then(
      () => {
        receipt[1] = `fulfilled`
      },
      (error: unknown) => {
        receipt[1] = error === fault ? `comparison fault` : `unexpected`
      },
    )
  }
  const root = createCollection<RootRow>({
    ...configuration,
    ...(customCompare && {
      compare: (left: RootRow, right: RootRow) => {
        checkCompare?.(left.value, right.value)
        return left.id - right.id
      },
    }),
    sync: {
      ...configuration.sync,
      sync: (methods) =>
        configuration.sync.sync({
          ...methods,
          begin: (options) =>
            methods.begin(
              armed && snapshot ? { ...options, snapshot: true } : options,
            ),
          commit: (signal) => {
            const applied = methods.commit(signal)
            if (armed) record(applied)
            return applied
          },
        }),
    },
  })
  let stop: (() => void) | undefined
  let mutationSettles: Promise<unknown> | undefined
  let peerSettles: Promise<unknown> | undefined
  await withOracleCleanup(async () => {
    const registration = indexRegistration(scenario)
    let registered: BaseIndex | undefined
    if (registration?.[0] === `root`)
      registered = registerGraphIndex(root, registration, observe)
    try {
      await root.preload()
    } catch (error) {
      if (!registration) throw error
      observe(`publication after index registration`, { error: String(error) })
      return
    }
    const first = root.get(1)!.children
    const second = root.get(3)!.children
    const rootBase = root.base
    const firstBase = first.base
    const secondBase = second.base
    const base = () => [
      rootBase.get(1)?.value ?? null,
      rootBase.get(3)?.value ?? null,
      firstBase.get(2)?.value ?? null,
      secondBase.get(4)?.value ?? null,
    ]
    const publishSourceUpdate = () => {
      sourceSync.begin()
      for (const row of rows)
        sourceSync.write({ type: `update`, value: { ...row, value } })
      sourceSync.commit()
    }
    if (registration) {
      if (registration[0] === `facade`)
        registered = registerGraphIndex(first, registration, observe)
      if (registration[0] === `source`)
        registered = registerGraphIndex(source, registration, observe)
      try {
        publishSourceUpdate()
      } catch (error) {
        observe(`publication after index registration`, {
          error: String(error),
        })
        return
      }
      observe(`publication after index registration`, {
        base: base(),
        keys: registered ? [...registered.equalityLookup(value)].sort() : null,
      })
      return
    }
    const callbacks: Array<ReturnType<typeof base>> = []
    const compareReads = new Map<string, ReturnType<typeof base>>()
    const subscription = root.subscribeChanges((batch) => {
      if (armed && batch.length) callbacks.push(base())
    })
    stop = () => subscription.unsubscribe()

    if (customCompare) {
      checkCompare = (left, right) => {
        if (!armed || (left !== value && right !== value)) return
        const visible = base()
        compareReads.set(JSON.stringify(visible), visible)
        if (fails) throw fault
      }
    }
    if (scenario === `an arrow index method prepares privately`) {
      let calls = 0
      type Child = NonNullable<ReturnType<typeof first.get>>
      class ArrowIndex extends BTreeIndex {
        override update = (
          key: string | number,
          previous: Child,
          next: Child,
        ) => {
          super.update(key, previous, next)
          if (next.value !== value) return
          if (++calls > 1) throw new Error(`one preparation repeated`)
          observe(`first graph preparation read`, {
            base: base(),
            indexKeys: [
              [...retained.equalityLookup(0)],
              [...retained.equalityLookup(value)],
            ],
          })
        }
      }
      const retained = first.createIndex((row) => row.value, {
        indexType: ArrowIndex,
      })
    }

    if (fails || snapshot) {
      const transaction = createTransaction({
        autoCommit: false,
        mutationFn: () => gate.promise,
      })
      transaction.mutate(() =>
        root.update(1, { optimistic: peerRollback }, (draft) => {
          draft.value = -value
        }),
      )
      mutationSettles = transaction.commit().catch(() => {})
    }
    if (peerRollback) {
      const peer = createTransaction({
        autoCommit: false,
        mutationFn: () => peerGate.promise,
      })
      peer.mutate(() =>
        root.update(3, { optimistic: false }, (draft) => {
          draft.value = -value
        }),
      )
      peerSettles = peer.commit().catch(() => {})
    }
    armed = true
    try {
      publishSourceUpdate()
    } catch (error) {
      if (
        error !== fault &&
        scenario !== `an arrow index method prepares privately`
      )
        throw error
    }
    if (snapshot)
      observe(`graph snapshot waits`, { base: base(), receipt: [...receipt] })
    if (peerRollback)
      gate.reject(new Error(`independent optimistic edit failed`))
    else gate.resolve()
    await mutationSettles
    if (peerRollback) {
      observe(`optimistic rollback while the graph waits`, {
        row: root.get(1)?.value,
        base: base(),
        callbacks: callbacks.splice(0),
        receipt: [...receipt],
      })
      peerGate.resolve()
      await peerSettles
    }
    // A missing or still-pending receipt must be observable without waiting
    // forever for a broken application.
    await Promise.resolve()
    if (customCompare)
      observe(`comparison-time graph reads`, [...compareReads.values()])
    observe(`graph preparation settles`, {
      base: base(),
      status: root.status,
      receipt: [...receipt],
      callbacks,
    })
  }, [
    () => stop?.(),
    async () => {
      gate.resolve()
      peerGate.resolve()
      await mutationSettles
      await peerSettles
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}

function registerGraphIndex<TRow extends { value: number }>(
  collection: Collection<TRow>,
  [owner, prepares]: NonNullable<ReturnType<typeof indexRegistration>>,
  observe: (checkpoint: string, value: unknown) => void,
): BaseIndex | undefined {
  let builds = 0
  let added = 0
  class CustomIndex extends BaseIndex {
    protected storage = new BTreeIndex(this.id, this.expression)
    add = this.storage.add.bind(this.storage)
    update = this.storage.update.bind(this.storage)
    remove = this.storage.remove.bind(this.storage)
    clear = this.storage.clear.bind(this.storage)
    lookup = this.storage.lookup.bind(this.storage)
    take = this.storage.take.bind(this.storage)
    takeFromStart = this.storage.takeFromStart.bind(this.storage)
    takeReversed = this.storage.takeReversed.bind(this.storage)
    takeReversedFromEnd = this.storage.takeReversedFromEnd.bind(this.storage)
    equalityLookup = this.storage.equalityLookup.bind(this.storage)
    rangeQuery = this.storage.rangeQuery.bind(this.storage)
    get keyCount() {
      return this.storage.keyCount
    }
    build(entries: Parameters<BaseIndex[`build`]>[0]) {
      builds++
      this.storage.build(entries)
    }
  }
  class PreparingIndex extends CustomIndex {
    override preparePublication(
      write: Parameters<BaseIndex[`preparePublication`]>[0],
    ) {
      return this.storage.preparePublication(write)
    }
  }
  const stop = collection.on(`index:added`, () => {
    added++
  })
  let index: BaseIndex | undefined
  let outcome = `registered`
  try {
    index = collection.createIndex((row) => row.value, {
      indexType: prepares ? PreparingIndex : CustomIndex,
    })
  } catch (error) {
    if (!(error instanceof CollectionConfigurationError)) throw error
    outcome = `configuration error`
  } finally {
    stop()
  }
  observe(`custom index registration`, {
    owner,
    prepares,
    outcome,
    builds,
    metadata: collection.getIndexMetadata().length,
    added,
  })
  return index
}
