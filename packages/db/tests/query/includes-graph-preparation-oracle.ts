import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { CollectionConfigurationError } from '../../src/errors.js'
import { BaseIndex } from '../../src/indexes/base-index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type {
  IndexComparisonOptions,
  IndexConstructor,
} from '../../src/indexes/base-index.js'
import type { CompareOptions } from '../../src/query/builder/types.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'

export type GraphPreparationCase =
  | `Collection comparison returns`
  | `Collection comparison throws`
  | `an arrow index method prepares privately`
  | `complete graph snapshot waits for root persistence`
  | `complete graph snapshot waits while a peer optimistic edit rolls back`
  | keyof typeof registrationCases
  | keyof typeof configurationCases
  | typeof malformedPreparationCase

const registrationCases = {
  'root rejects index registration without preparation': [`root`, `none`],
  'facade rejects index registration without preparation': [`facade`, `none`],

  'source permits index registration without preparation': [`source`, `none`],
  'root permits index registration with custom preparation': [`root`, `direct`],
  'facade permits index registration with custom preparation': [
    `facade`,
    `direct`,
  ],
  'root rejects an index with a draft builder alone': [`root`, `fork`],
  'facade rejects an index with a draft builder alone': [`facade`, `fork`],
  'root rejects an index with a draft installer alone': [`root`, `install`],
  'facade rejects an index with a draft installer alone': [`facade`, `install`],
  'source permits an index with a draft builder alone': [`source`, `fork`],
  'source permits an index with a draft installer alone': [`source`, `install`],
  'root accepts an index with both draft hooks': [`root`, `paired`],
  'facade accepts an index with both draft hooks': [`facade`, `paired`],
  'cold root admits a BasicIndex subclass with private methods': [
    `root`,
    `cold basic`,
  ],
  'cold root admits a BTreeIndex subclass with private methods': [
    `root`,
    `cold btree`,
  ],
  'cold facade admits a BasicIndex subclass with private methods': [
    `facade`,
    `cold basic`,
  ],
  'cold facade admits a BTreeIndex subclass with private methods': [
    `facade`,
    `cold btree`,
  ],
  'warm root uses a BasicIndex subclass with private methods': [
    `root`,
    `warm basic`,
  ],
  'warm root uses a BTreeIndex subclass with private methods': [
    `root`,
    `warm btree`,
  ],
  'warm facade uses a BasicIndex subclass with private methods': [
    `facade`,
    `warm basic`,
  ],
  'warm facade uses a BTreeIndex subclass with private methods': [
    `facade`,
    `warm btree`,
  ],
} as const

const malformedPreparationCase =
  'facade reports a missing fork during fault-injected preparation'

function indexRegistration(scenario: GraphPreparationCase) {
  if (scenario === malformedPreparationCase)
    return ['facade', 'malformed'] as const
  if (Object.hasOwn(registrationCases, scenario))
    return registrationCases[scenario as keyof typeof registrationCases]
  return undefined
}

type IndexRegistration = NonNullable<ReturnType<typeof indexRegistration>>

const configurationCases = {
  'root BasicIndex subclass retains its comparison configuration': [
    'root',
    'basic',
  ],
  'root BTreeIndex subclass retains its comparison configuration': [
    'root',
    'btree',
  ],
  'facade BasicIndex subclass retains its comparison configuration': [
    'facade',
    'basic',
  ],
  'facade BTreeIndex subclass retains its comparison configuration': [
    'facade',
    'btree',
  ],
} as const

function indexConfiguration(scenario: GraphPreparationCase) {
  return Object.hasOwn(configurationCases, scenario)
    ? configurationCases[scenario as keyof typeof configurationCases]
    : undefined
}

function isBrandedIndex(preparation: IndexRegistration[1]): boolean {
  return preparation.startsWith(`cold`) || preparation.startsWith(`warm`)
}

export const graphPreparationCases: ReadonlyArray<GraphPreparationCase> = [
  `Collection comparison returns`,
  `Collection comparison throws`,
  `an arrow index method prepares privately`,
  `complete graph snapshot waits for root persistence`,
  `complete graph snapshot waits while a peer optimistic edit rolls back`,
  ...(Object.keys(registrationCases) as Array<keyof typeof registrationCases>),
]

export const graphIndexConfigurationCases: ReadonlyArray<GraphPreparationCase> =
  [
    ...(Object.keys(configurationCases) as Array<
      keyof typeof configurationCases
    >),
    malformedPreparationCase,
  ]

/**
 * Coherent publication includes user-supplied Collection ordering and
 * index methods. An affected optimistic transaction holds graph application,
 * including a complete graph result forwarded as a snapshot transaction.
 * The four numbers stand for two authored root values and their child values.
 * Collection comparison also reads a third, unchanged root row so it can
 * compare a proposed row against the prior value of another row.
 */
export function modelGraphPreparation(
  scenario: GraphPreparationCase,
  value: number,
) {
  const fails = scenario === `Collection comparison throws`
  const compares = scenario === `Collection comparison returns` || fails
  const prior = compares ? [0, 0, 0, 0, 0] : [0, 0, 0, 0]
  const applied = compares
    ? [value + 1, value, value, value, 0]
    : [value, value, value, value]
  const configured = indexConfiguration(scenario)
  if (configured) {
    // The authored target has ranks 1 and 3. The grouped source update
    // inserts rank 2 between them. The subclass's configured reader reverses
    // that authored order independently from the comparison compatibility.
    const leading = configured[0] === 'root' ? 1 : 2
    const trailing = configured[0] === 'root' ? 3 : 5
    const before = [leading, trailing]
    const after = [leading, 6, trailing]
    return {
      ['custom index registration']: {
        before,
        configured: [trailing, leading],
      },
      ['first graph preparation read']: {
        retained: before,
        configured: [trailing, leading],
        compatibility: true,
        direction: true,
        rangeEligible: true,
        orderEligible: true,
      },
      ['publication after index registration']: {
        ordered: after,
        configured: [trailing, 6, leading],
        applied: 'fulfilled',
      },
    }
  }
  const registration = indexRegistration(scenario)
  if (registration) {
    // The maintainer chose registration as the eligibility boundary for
    // graph-owned indexes. A rejected attempt publishes no index metadata.
    const [owner, preparation] = registration
    // Inheriting the base plan requires both halves of the protocol. Built-in
    // subclasses here add only a private write method and use built-in storage.
    const allowed =
      owner === `source` ||
      preparation === `direct` ||
      preparation === `malformed` ||
      preparation === `paired` ||
      isBrandedIndex(preparation)
    return {
      [`custom index registration`]: {
        owner,
        preparation,
        outcome: allowed ? `registered` : `configuration error`,
        builds: Number(allowed),
        metadata: Number(allowed),
        added: Number(allowed),
      },
      [`publication after index registration`]:
        preparation === 'malformed'
          ? {
              base: prior,
              priorKeys: [2],
              outcome: 'configuration error',
              callbacks: 0,
            }
          : {
              base: applied,
              priorKeys: allowed ? [] : null,
              nextKeys: !allowed
                ? null
                : owner === `source`
                  ? [1, 2, 3, 4]
                  : owner === `root`
                    ? [1, 3]
                    : [2],
            },
    }
  }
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
    ...(compares && {
      [`graph comparison order`]: {
        final: fails ? [0, 1, 3] : [0, 3, 1],
        callbacks: fails ? [] : [[0, 3, 1]],
      },
    }),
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
  const fails = scenario === `Collection comparison throws`
  const customCompare = scenario === `Collection comparison returns` || fails
  const rows: Array<SourceRow> = [
    { id: 1, group: 1, kind: `parent`, value: 0 },
    { id: 2, group: 1, kind: `child`, value: 0 },
    { id: 3, group: 2, kind: `parent`, value: 0 },
    { id: 4, group: 2, kind: `child`, value: 0 },
  ]
  const registration = indexRegistration(scenario)
  const configured = indexConfiguration(scenario)
  if (configured?.[0] === 'root') {
    rows[0]!.value = value
    rows[2]!.value = 3 * value
  } else if (configured) {
    rows[1]!.value = value
    rows.push({ id: 5, group: 1, kind: 'child', value: 3 * value })
  }
  const coldFacade =
    registration?.[0] === `facade` && registration[1].startsWith(`cold`)
  const stableRoot = { id: 0, group: 0, kind: `parent`, value: 0 }
  let sourceSync!: SyncMethods
  const source = createCollection<SourceRow>({
    getKey: (row: SourceRow) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync: (methods) => {
        sourceSync = methods
        methods.begin()
        if (customCompare) methods.write({ type: `insert`, value: stableRoot })
        for (const row of rows)
          if (!coldFacade || row.id !== 2)
            methods.write({ type: `insert`, value: row })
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
  const peerRollback =
    scenario ===
    `complete graph snapshot waits while a peer optimistic edit rolls back`
  const snapshot =
    peerRollback ||
    scenario === `complete graph snapshot waits for root persistence`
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
        return left.value - right.value || left.id - right.id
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
    let registered: BaseIndex | undefined
    if (registration?.[0] === `root` && !registration[1].startsWith(`warm`))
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
    const base = () => {
      const values = [
        rootBase.get(1)?.value ?? null,
        rootBase.get(3)?.value ?? null,
        firstBase.get(2)?.value ?? null,
        secondBase.get(4)?.value ?? null,
      ]
      if (customCompare) values.push(rootBase.get(stableRoot.id)?.value ?? null)
      return values
    }
    const publishSourceUpdate = () => {
      sourceSync.begin()
      for (const row of rows)
        sourceSync.write({
          type: coldFacade && row.id === 2 ? `insert` : `update`,
          value: {
            ...row,
            value: customCompare && row.id === 1 ? value + 1 : value,
          },
        })
      return sourceSync.commit()
    }
    if (configured) {
      const [owner, type] = configured
      const publish = () => {
        sourceSync.begin()
        const changed = rows[owner === 'root' ? 1 : 0]!
        sourceSync.write({
          type: 'update',
          value: { ...changed, value: 4 * value },
        })
        sourceSync.write({
          type: 'insert',
          value: {
            id: 6,
            group: owner === 'root' ? 3 : 1,
            kind: owner === 'root' ? 'parent' : 'child',
            value: 2 * value,
          },
        })
        return sourceSync.commit()
      }
      if (owner === 'root')
        await driveConfiguredGraphIndex(root, type, publish, observe)
      else await driveConfiguredGraphIndex(first, type, publish, observe)
      return
    }
    if (registration) {
      if (registration[0] === `root` && registration[1].startsWith(`warm`))
        registered = registerGraphIndex(root, registration, observe)
      if (registration[0] === `facade`)
        registered = registerGraphIndex(
          first,
          registration,
          observe,
          () => armed,
        )
      if (registration[1] === 'malformed') {
        // The override works at admission. Inject the contradictory
        // collaborator behavior only on the later grouped application.
        let callbacks = 0
        const rootSubscription = root.subscribeChanges(() => callbacks++, {
          includeInitialState: false,
        })
        const facadeSubscription = first.subscribeChanges(() => callbacks++, {
          includeInitialState: false,
        })
        stop = () => {
          rootSubscription.unsubscribe()
          facadeSubscription.unsubscribe()
        }
        armed = true
        let outcome = 'returned'
        try {
          await publishSourceUpdate()
        } catch (error) {
          outcome = graphPreparationError(error)
        }
        observe('publication after index registration', {
          base: base(),
          priorKeys: registered ? [...registered.equalityLookup(0)] : null,
          outcome,
          callbacks,
        })
        return
      }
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
        priorKeys: registered ? [...registered.equalityLookup(0)].sort() : null,
        nextKeys: registered
          ? [...registered.equalityLookup(value)].sort()
          : null,
      })
      return
    }
    const callbacks: Array<ReturnType<typeof base>> = []
    const callbackOrders: Array<Array<string | number>> = []
    const compareReads = new Map<string, ReturnType<typeof base>>()
    let firstProposalCompared = false
    const subscription = root.subscribeChanges((batch) => {
      if (armed && batch.length) {
        callbacks.push(base())
        if (customCompare) callbackOrders.push([...root.keys()])
      }
    })
    stop = () => subscription.unsubscribe()

    if (customCompare) {
      checkCompare = (left, right) => {
        if (!armed) return
        if (
          (left === value + 1 && right === 0) ||
          (right === value + 1 && left === 0)
        )
          firstProposalCompared = true
        const visible = base()
        compareReads.set(JSON.stringify(visible), visible)
        if (fails && (left === value || right === value)) throw fault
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
    if (snapshot) {
      await Promise.resolve()
      observe(`graph snapshot waits`, { base: base(), receipt: [...receipt] })
    }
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
    if (customCompare) {
      observe(`comparison-time graph reads`, [...compareReads.values()])
      if (!fails)
        observe(
          `the first proposed root value is compared separately`,
          firstProposalCompared,
        )
    }
    observe(`graph preparation settles`, {
      base: base(),
      status: root.status,
      receipt: [...receipt],
      callbacks,
    })
    if (customCompare)
      observe(`graph comparison order`, {
        final: [...root.keys()],
        callbacks: callbackOrders,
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

function graphPreparationError(error: unknown): string {
  if (error instanceof CollectionConfigurationError)
    return 'configuration error'
  return error === undefined ? 'threw undefined' : 'threw an unexpected value'
}

async function driveConfiguredGraphIndex<TRow extends ChildRow>(
  collection: Collection<TRow>,
  type: 'basic' | 'btree',
  publish: () => SyncAppliedReceipt,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const Index = (
    type === 'basic' ? BasicIndex : BTreeIndex
  ) as typeof BasicIndex
  const registeredSettings: CompareOptions = {
    direction: 'asc',
    nulls: 'first',
    stringSort: 'lexical',
  }
  const options: IndexComparisonOptions & { reverseRead: boolean } = {
    compareOptions: registeredSettings,
    reverseRead: true,
  }
  let observing = false
  class ConfiguredIndex extends Index {
    declare private reverseRead: boolean | undefined

    protected override initialize(config?: { reverseRead?: boolean }) {
      this.reverseRead = config?.reverseRead
    }

    configuredKeys() {
      const keys = this.takeFromStart(3)
      return this.reverseRead ? keys.reverse() : keys
    }

    override add(key: string | number, row: TRow) {
      if (observing && this !== retained) {
        observing = false
        observe('first graph preparation read', {
          retained: retained.takeFromStart(3),
          configured: this.configuredKeys(),
          compatibility: this.matchesCompareOptions(registeredSettings),
          direction: this.matchesDirection('asc'),
          rangeEligible: this.supportsRangeOptimization,
          orderEligible: this.supportsOrderOptimization,
        })
      }
      super.add(key, row)
    }
  }
  const retained = collection.createIndex((row) => row.value, {
    indexType: ConfiguredIndex,
    options,
  }) as ConfiguredIndex
  observe('custom index registration', {
    before: retained.takeFromStart(3),
    configured: retained.configuredKeys(),
  })
  // The same options object may author a different comparator later,
  // which must not reclassify or reorder the already registered index.
  options.compareOptions = { direction: 'desc', nulls: 'last' }
  options.compareFn = (left: number, right: number) => right - left
  observing = true
  let applied = 'fulfilled'
  try {
    await publish()
  } catch (error) {
    applied = graphPreparationError(error)
  }
  observe('publication after index registration', {
    ordered: retained.takeFromStart(3),
    configured: retained.configuredKeys(),
    applied,
  })
}

function registerGraphIndex<TRow extends { value: number }>(
  collection: Collection<TRow>,
  [owner, preparation]: IndexRegistration,
  observe: (checkpoint: string, value: unknown) => void,
  injectMalformedPreparation: () => boolean = () => false,
): BaseIndex | undefined {
  let builds = 0
  let added = 0
  class Storage extends BTreeIndex {
    fork() {
      return this.forkForPublication()
    }

    install(draft: this) {
      this.installPublicationDraft(draft)
    }
  }
  class CustomIndex extends BaseIndex {
    protected storage = new Storage(this.id, this.expression)
    add = (...args: Parameters<Storage[`add`]>) => this.storage.add(...args)
    update = (...args: Parameters<Storage[`update`]>) =>
      this.storage.update(...args)
    remove = (...args: Parameters<Storage[`remove`]>) =>
      this.storage.remove(...args)
    clear = () => this.storage.clear()
    lookup = (...args: Parameters<Storage[`lookup`]>) =>
      this.storage.lookup(...args)
    take = (...args: Parameters<Storage[`take`]>) => this.storage.take(...args)
    takeFromStart = (...args: Parameters<Storage[`takeFromStart`]>) =>
      this.storage.takeFromStart(...args)
    takeReversed = (...args: Parameters<Storage[`takeReversed`]>) =>
      this.storage.takeReversed(...args)
    takeReversedFromEnd = (
      ...args: Parameters<Storage[`takeReversedFromEnd`]>
    ) => this.storage.takeReversedFromEnd(...args)
    equalityLookup = (...args: Parameters<Storage[`equalityLookup`]>) =>
      this.storage.equalityLookup(...args)
    rangeQuery = (...args: Parameters<Storage[`rangeQuery`]>) =>
      this.storage.rangeQuery(...args)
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
  class MalformedPreparationIndex extends CustomIndex {
    override preparePublication(
      write: Parameters<BaseIndex['preparePublication']>[0],
    ) {
      return injectMalformedPreparation()
        ? super.preparePublication(write)
        : this.storage.preparePublication(write)
    }
  }
  class ForkOnlyIndex extends CustomIndex {
    protected override forkForPublication(): this {
      const Constructor = this.constructor as IndexConstructor
      const draft = new Constructor(this.id, this.expression) as this
      draft.storage = this.storage.fork()
      return draft
    }
  }
  class InstallOnlyIndex extends CustomIndex {
    protected override installPublicationDraft(draft: this) {
      this.storage.install(draft.storage)
      super.installPublicationDraft(draft)
    }
  }
  class PairedIndex extends ForkOnlyIndex {
    protected override installPublicationDraft(draft: this) {
      this.storage.install(draft.storage)
      super.installPublicationDraft(draft)
    }
  }
  // The subclass uses only the concrete write methods shared by both types.
  const OrderedIndex = (
    preparation.endsWith(`basic`) ? BasicIndex : BTreeIndex
  ) as typeof BasicIndex
  class BrandedIndex extends OrderedIndex {
    // Methods on the prototype still require an instance initialized by the
    // constructor, even though the extra state never changes.
    #insert(key: string | number, row: TRow) {
      super.add(key, row)
    }

    #replace(key: string | number, prior: TRow, next: TRow) {
      super.update(key, prior, next)
    }

    override add(key: string | number, row: TRow) {
      this.#insert(key, row)
    }

    override update(key: string | number, prior: TRow, next: TRow) {
      this.#replace(key, prior, next)
    }

    override build(entries: Parameters<BaseIndex[`build`]>[0]) {
      builds++
      super.build(entries)
    }
  }
  const constructors = {
    none: CustomIndex,
    direct: PreparingIndex,
    malformed: MalformedPreparationIndex,
    fork: ForkOnlyIndex,
    install: InstallOnlyIndex,
    paired: PairedIndex,
  }
  const stop = collection.on(`index:added`, () => {
    added++
  })
  let index: BaseIndex | undefined
  let outcome = `registered`
  try {
    index = collection.createIndex((row) => row.value, {
      indexType:
        preparation in constructors
          ? constructors[preparation as keyof typeof constructors]
          : BrandedIndex,
    })
  } catch (error) {
    outcome = graphPreparationError(error)
  } finally {
    stop()
  }
  observe(`custom index registration`, {
    owner,
    preparation,
    outcome,
    builds,
    metadata: collection.getIndexMetadata().length,
    added,
  })
  return index
}
