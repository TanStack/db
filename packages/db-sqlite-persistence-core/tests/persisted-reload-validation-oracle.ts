/**
 * Four history families for properties of `persisted-oracle.test.ts`. Each
 * strengthens an adopted persisted-wrapper law with histories, observations
 * and a model that its host property lacked; the host registers it under its
 * own id and dispatches on the family's label. They judge `src/persisted.ts`.
 *
 * ```ts
 * client.hydrate(seed); coordinator.emit({ requiresFullReload: true }) // → the seed stays public, unchanged
 * unloadSubset(demand); coordinator.emit({ requiresFullReload: true }) // → public rows match storage; no new key
 * loadSubset({ limit: 0 }) // → rows outside the empty page stay
 * metadata.collection.get(stored) after truncate() // → the stored collection metadata
 * coordinator.emit(collection:reset) then a later notice // → a row committed during the reset is public
 * ```
 *
 * Why does a full reload that reads an older stored row leave a seed alone?
 * A `DbClient` seed this tab holds is older than every source write, and a
 * stored row it did not write is a previous run's cache, also a seed. The
 * reload cannot tell which source wrote what, so a seed this tab holds stays
 * (decision 13), while every other previously public row takes its stored
 * value, loses its row when storage lacks it, and carries the stored row's
 * metadata (decisions 15 and 23). A retired demand admits no key: only
 * demand may make an unseen stored row public, and a bounded page proves
 * nothing about keys outside it.
 *
 * The moving parts are the held seed, the previously public keys, and the
 * storage read itself. Which reads production makes, and in what order, is
 * an implementation choice (maintainer decision of 2026-12-17); each read
 * law below states a bound instead of a sequence: a notice reads rows at most
 * once, and not at all when no row is public, and a later demand reads its
 * own rows once without a further validation read.
 *
 * Each family's model predicts public rows, source metadata reads, change
 * batches and the read bound from its dimensions alone. Drivers run the real
 * `persistedCollectionOptions` over the recording adapter and coordinator
 * harness, with storage edits standing for a peer's committed writes. A
 * notice is settled when its hydration scope returns and an empty source
 * commit, queued behind the notice on the wrapper's apply lock, is accepted.
 *
 * Limits: one controlled adapter and coordinator; no native host or real
 * peer tab; full row values without partial updates; two candidate rows in
 * the retired-demand family. Change batches are compared as sets of
 * `type:key`, because their order inside one publication is not promised.
 */
import { fc } from '@fast-check/vitest'
import {
  DbClient,
  IR,
  collectionOptions,
  createCollection,
  whenSyncAccepted,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { differs, pass, violation } from '../../db/tests/oracle-property'
import {
  atPersistedOracleCheckpoint,
  createCoordinatorHarness,
  createEventGate,
  createRecordingAdapter,
  stripVirtualProps,
} from './persisted-support'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type {
  RecordingAdapter,
  Todo,
  TodoSyncParams,
} from './persisted-support'

type Observe = (checkpoint: string, value: unknown) => void
type Trace = ReadonlyArray<Observation>

let run = 0

const byId = (left: Todo, right: Todo) => left.id.localeCompare(right.id)

function publicRows(collection: { values: () => Iterable<Todo> }) {
  return Array.from(collection.values(), (row) => stripVirtualProps(row)).sort(
    byId,
  )
}

/** Row reads since this call: subset reads and snapshots that include rows. */
function readCounter(adapter: RecordingAdapter) {
  const subsets = adapter.loadSubsetCalls.length
  const snapshots = adapter.loadResumeSnapshotCalls.length
  return () =>
    adapter.loadSubsetCalls.length -
    subsets +
    adapter.loadResumeSnapshotCalls
      .slice(snapshots)
      .filter((call) => call.includeRows !== false).length
}

/**
 * Delivers a notice and waits until its hydration scope returns, then until
 * an empty source commit queued behind it is accepted.
 */
async function settleNotice(
  adapter: RecordingAdapter,
  source: TodoSyncParams,
  label: string,
  emit: () => void,
) {
  const settled = createEventGate()
  const scope = adapter.runInHydrationScope
  adapter.runInHydrationScope = async <T>(
    task: Parameters<NonNullable<typeof scope>>[0],
  ): Promise<T> => {
    try {
      return (await (scope
        ? scope.call(adapter, task)
        : task(adapter as never))) as T
    } finally {
      settled.resolve()
    }
  }
  try {
    emit()
    await atPersistedOracleCheckpoint(settled.promise, label)
  } finally {
    adapter.runInHydrationScope = scope
  }
  source.begin()
  await atPersistedOracleCheckpoint(
    Promise.resolve(whenSyncAccepted(source.commit())),
    `${label}: following source commit`,
  )
}

const fullReload = (seq: number) => ({
  type: `tx:committed` as const,
  term: 1,
  seq,
  txId: `full-reload-${seq}`,
  latestRowVersion: seq,
  requiresFullReload: true as const,
})

const at = (trace: Trace, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

/** A read count that passes its bound, or the violation that it breaks. */
function readBound(
  trace: Trace,
  checkpoint: string,
  bound: number,
  law: string,
) {
  const reads = at(trace, checkpoint)
  return typeof reads === `number` && reads <= bound
    ? undefined
    : violation(
        checkpoint,
        `${String(reads)} row reads exceed the bound of ${bound}`,
        law,
      )
}

const replace = (trace: Trace, checkpoint: string, value: unknown) =>
  trace.map((entry) =>
    entry.checkpoint === checkpoint ? { ...entry, value } : entry,
  )

const reachedStates = (trace: Trace) =>
  (at(trace, `family reached`) as Array<string> | undefined) ?? []

// ## A held seed across storage reads
//
// Host: `persistence.validation-seed-authority`. Four paths read storage
// while a `DbClient` seed of row `seed` is public: a complete demand, a
// full-reload notice with no demand, one with an active empty page
// (`limit: 0`), and one with an active bounded demand. Storage holds no seed
// row, an older one, or an equal one. Before the first read a peer replaces
// `ordinary`, deletes `removed` and adds `added`; before the second it stores
// a stale seed row. The model keeps the seed whole in both rounds (D4, D13)
// and publishes the siblings only where demand covers them: a complete or
// bounded demand reads them, and a notice without such a demand admits none
// of them. No change batch names the seed.
const seedPaths = [
  `complete demand`,
  `zero-demand notice`,
  `bounded notice`,
  `active notice`,
] as const
const durableSeeds = [`absent`, `older`, `equal`] as const
export type HeldSeed = {
  path: (typeof seedPaths)[number]
  durable: (typeof durableSeeds)[number]
}
const heldSeedLaw = `a full reload keeps a held seed and publishes only demanded durable rows`
const heldSeedReadLaw = `a full reload reads rows at most once`
const durableSeedState = (durable: HeldSeed[`durable`]) =>
  `held seed with ${durable} durable data`
const seedPathState = (path: HeldSeed[`path`]) => `held seed across ${path}`

export const heldSeedFamily = {
  label: `held seed across storage reads` as const,
  states: [
    ...seedPaths.map(seedPathState),
    ...durableSeeds.map(durableSeedState),
  ],
  dimensions: fc.record({
    path: fc.constantFrom(...seedPaths),
    durable: fc.constantFrom(...durableSeeds),
  }),
  enter: (state: string, dims: HeldSeed): HeldSeed => ({
    path: seedPaths.find((path) => seedPathState(path) === state) ?? dims.path,
    durable:
      durableSeeds.find((durable) => durableSeedState(durable) === state) ??
      dims.durable,
  }),
  model: ({ path }: HeldSeed, rank: number) => {
    const demanded = path === `complete demand` || path === `active notice`
    const rows = [
      { id: `seed`, title: `Hydrated ${rank}` },
      ...(demanded
        ? [
            { id: `added`, title: `Added ${rank}` },
            { id: `ordinary`, title: `Fresh ${rank}` },
          ]
        : []),
    ].sort(byId)
    return { rounds: [rows, rows] }
  },
  driver: async (
    { path, durable }: HeldSeed,
    rank: number,
    observe: Observe,
  ) => {
    const seed = { id: `seed`, title: `Hydrated ${rank}` }
    const adapter = createRecordingAdapter([
      { id: `ordinary`, title: `Old ${rank}`, detail: `obsolete` },
      { id: `removed`, title: `Removed ${rank}` },
      ...(durable === `absent`
        ? []
        : [
            {
              id: seed.id,
              title: durable === `equal` ? seed.title : `Old seed ${rank}`,
            },
          ]),
    ])
    if (path === `bounded notice`) {
      const loadSubset = adapter.loadSubset.bind(adapter)
      adapter.loadSubset = async (...args) => {
        const rows = await loadSubset(...args)
        return args[1].limit === 0 ? [] : rows
      }
    }
    const coordinator = createCoordinatorHarness()
    const collectionId = `held-seed-full-reload-${run++}`
    let source!: TodoSyncParams
    const client = new DbClient()
    client.hydrate({
      collections: [{ collectionId, rows: [{ key: seed.id, value: seed }] }],
    })
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Todo, string>({
          id: collectionId,
          syncMode: `on-demand`,
          getKey: (row) => row.id,
          sync: {
            sync: (params) => {
              source = params
              params.markReady()
              return { loadSubset: () => true }
            },
          },
          persistence: { adapter, coordinator },
        }),
      ),
    )
    const seedChanges: Array<string> = []
    const subscription = collection.subscribeChanges((batch) => {
      for (const change of batch)
        if (change.key === seed.id) seedChanges.push(change.type)
    })
    const demand =
      path === `bounded notice`
        ? { limit: 0 }
        : path === `active notice`
          ? { limit: 10 }
          : undefined
    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(
        collection.stateWhenReady(),
        `held seed ready`,
      )
      if (demand) await collection._sync.loadSubset(demand)
      for (const round of [1, 2]) {
        if (round === 1) {
          adapter.rows.set(`ordinary`, {
            id: `ordinary`,
            title: `Fresh ${rank}`,
          })
          adapter.rows.delete(`removed`)
          adapter.rows.set(`added`, { id: `added`, title: `Added ${rank}` })
        } else
          adapter.rows.set(seed.id, { id: seed.id, title: `Stale ${rank}` })
        const reads = readCounter(adapter)
        if (path === `complete demand`) {
          const complete = {}
          await collection._sync.loadSubset(complete)
          collection._sync.unloadSubset(complete)
        } else
          await settleNotice(adapter, source, `held seed round ${round}`, () =>
            coordinator.emit(fullReload(round), undefined, collectionId),
          )
        observe(`round ${round} row reads`, reads())
        observe(`round ${round}`, publicRows(collection))
      }
      observe(`seed changes`, seedChanges)
      observe(`family reached`, [
        seedPathState(path),
        durableSeedState(durable),
      ])
    } finally {
      subscription.unsubscribe()
      if (demand) collection._sync.unloadSubset(demand)
      await client.cleanup()
    }
  },
  reached: (_: HeldSeed, trace: Trace) => reachedStates(trace),
  check: (
    _: HeldSeed,
    trace: Trace,
    expected: { rounds: Array<Array<Todo>> },
  ): Verdict => {
    for (const round of [1, 2]) {
      const verdict =
        readBound(trace, `round ${round} row reads`, 1, heldSeedReadLaw) ??
        differs(
          `round ${round}`,
          heldSeedLaw,
          at(trace, `round ${round}`),
          expected.rounds[round - 1],
        )
      if (verdict) return verdict
    }
    return (
      differs(`seed changes`, heldSeedLaw, at(trace, `seed changes`), []) ??
      pass
    )
  },
  calibrations: [
    {
      name: `a stale stored seed cannot replace the held seed`,
      law: heldSeedLaw,
      state: durableSeedState(`older`),
      corrupt: (trace: Trace) =>
        replace(
          trace,
          `round 2`,
          (at(trace, `round 2`) as Array<Todo>).map((row) =>
            row.id === `seed` ? { ...row, title: `Stale` } : row,
          ),
        ),
    },
    {
      name: `a notice without demand cannot admit a stored row`,
      law: heldSeedLaw,
      state: seedPathState(`zero-demand notice`),
      corrupt: (trace: Trace) =>
        replace(trace, `round 1`, [
          { id: `added`, title: `Added` },
          ...(at(trace, `round 1`) as Array<Todo>),
        ]),
    },
    {
      name: `a bounded notice cannot read rows twice`,
      law: heldSeedReadLaw,
      state: seedPathState(`bounded notice`),
      corrupt: (trace: Trace) => replace(trace, `round 1 row reads`, 2),
    },
  ],
}

// ## A retired demand's full reload
//
// Host: `persistence.accepted-row-validation`. Rows `a` and `b` start in
// storage, each with or without row metadata. A complete demand may make
// both public and then retire, or no demand ever runs. A peer then keeps,
// updates, updates while deleting the metadata of, or deletes each row, and
// stores an unrequested row. The full-reload notice must correct only the
// previously public rows: a kept row keeps its value and metadata without a
// change batch, a changed row takes its stored value and stored metadata
// with one update, a deleted row is deleted, and the unrequested row stays
// out. A source reads no metadata for a row outside its view (2026-12-10).
// A later complete demand publishes every stored row; a later constrained
// demand (`id = 'a'`) adds only `a`; an empty page retracts nothing.
const peerEdits = [`keep`, `update`, `clear`, `delete`] as const
type RowFate = { metadata: boolean; peer: (typeof peerEdits)[number] }
const laterDemands = [`none`, `complete`, `constrained`, `empty page`] as const
export type RetiredReload = {
  before: `none` | `complete`
  a: RowFate
  b: RowFate
  later: (typeof laterDemands)[number]
}
type StoredRow = { value: Todo; metadata: unknown }
const retiredReloadLaw = `a retired full reload corrects only previously public rows`
const retiredReloadReadLaw = `a full reload reads rows only for previously public keys, at most once`
const laterDemandLaw = `a later demand adds only its own rows and reads them once`
const retiredReloadStates = [
  `zero-demand full reload`,
  `retired full reload keeps an unchanged metadata-bearing row`,
  `retired full reload updates a row and clears its metadata`,
  `retired full reload retracts a deleted row`,
  `complete demand after a full reload`,
  `constrained demand after a retired full reload`,
  `empty page after a retired full reload`,
] as const
const rowFate = fc.record({
  metadata: fc.boolean(),
  peer: fc.constantFrom(...peerEdits),
})

function retiredReloadModel(
  { before, a, b, later }: RetiredReload,
  rank: number,
) {
  const initial = (id: string, fate: RowFate): StoredRow => ({
    value: { id, title: `${id} ${rank}` },
    metadata: fate.metadata ? { owner: `${id} ${rank}` } : undefined,
  })
  const stored = (id: string, fate: RowFate): StoredRow | undefined =>
    fate.peer === `delete`
      ? undefined
      : {
          value:
            fate.peer === `keep`
              ? initial(id, fate).value
              : { id, title: `${id} changed ${rank}` },
          metadata:
            fate.peer === `clear` ? undefined : initial(id, fate).metadata,
        }
  const rows = [[`a`, a] as const, [`b`, b] as const]
  const previouslyPublic = before === `complete` ? rows : []
  const afterNotice = previouslyPublic.flatMap(([id, fate]) => {
    const row = stored(id, fate)
    return row ? [row.value] : []
  })
  const visible = new Set(afterNotice.map(({ id }) => id))
  const storedRows = [
    ...rows.flatMap(([id, fate]) => {
      const row = stored(id, fate)
      return row ? [row.value] : []
    }),
    { id: `unrequested`, title: `unrequested ${rank}` },
  ]
  const storedA = stored(`a`, a)?.value
  return {
    beforeNotice: {
      rows: previouslyPublic.map(([id, fate]) => initial(id, fate).value),
      metadata: Object.fromEntries(
        rows.map(([id, fate]) => [
          id,
          before === `complete` ? initial(id, fate).metadata : undefined,
        ]),
      ),
    },
    afterNotice: {
      rows: afterNotice,
      metadata: Object.fromEntries(
        rows.map(([id, fate]) => [
          id,
          visible.has(id) ? stored(id, fate)?.metadata : undefined,
        ]),
      ),
      changes: previouslyPublic
        .flatMap(([id, fate]) =>
          fate.peer === `delete`
            ? [`delete:${id}`]
            : fate.peer === `keep`
              ? []
              : [`update:${id}`],
        )
        .sort(),
    },
    noticeReadBound: previouslyPublic.length > 0 ? 1 : 0,
    afterLater:
      later === `complete`
        ? storedRows.sort(byId)
        : later === `constrained`
          ? [
              ...afterNotice.filter(({ id }) => id !== `a`),
              ...(storedA ? [storedA] : []),
            ].sort(byId)
          : later === `empty page`
            ? afterNotice
            : undefined,
  }
}
type RetiredReloadExpected = ReturnType<typeof retiredReloadModel>

/** The states a history enters, from its dimensions alone. */
function retiredReloadEntered(history: RetiredReload) {
  const retired = history.before === `complete`
  return retiredReloadStates.filter((state) => {
    switch (state) {
      case `zero-demand full reload`:
        return !retired
      case `retired full reload keeps an unchanged metadata-bearing row`:
        return retired && history.a.metadata && history.a.peer === `keep`
      case `retired full reload updates a row and clears its metadata`:
        return retired && history.a.metadata && history.a.peer === `clear`
      case `retired full reload retracts a deleted row`:
        return retired && history.a.peer === `delete`
      case `complete demand after a full reload`:
        return history.later === `complete`
      case `constrained demand after a retired full reload`:
        return retired && history.later === `constrained`
      case `empty page after a retired full reload`:
        return retired && history.later === `empty page`
    }
  })
}

const retiredReloadEntries: Record<
  (typeof retiredReloadStates)[number],
  Partial<RetiredReload>
> = {
  'zero-demand full reload': { before: `none` },
  'retired full reload keeps an unchanged metadata-bearing row': {
    before: `complete`,
    a: { metadata: true, peer: `keep` },
  },
  'retired full reload updates a row and clears its metadata': {
    before: `complete`,
    a: { metadata: true, peer: `clear` },
  },
  'retired full reload retracts a deleted row': {
    before: `complete`,
    a: { metadata: false, peer: `delete` },
  },
  'complete demand after a full reload': { later: `complete` },
  'constrained demand after a retired full reload': {
    before: `complete`,
    later: `constrained`,
  },
  'empty page after a retired full reload': {
    before: `complete`,
    later: `empty page`,
  },
}

export const retiredReloadFamily = {
  label: `retired full reload` as const,
  states: retiredReloadStates,
  dimensions: fc.record({
    before: fc.constantFrom(`none` as const, `complete` as const),
    a: rowFate,
    b: rowFate,
    later: fc.constantFrom(...laterDemands),
  }),
  enter: (state: string, dims: RetiredReload): RetiredReload => ({
    ...dims,
    ...retiredReloadEntries[state as (typeof retiredReloadStates)[number]],
  }),
  model: retiredReloadModel,
  driver: async (history: RetiredReload, rank: number, observe: Observe) => {
    const { before, a, b, later } = history
    const adapter = createRecordingAdapter([
      { id: `a`, title: `a ${rank}` },
      { id: `b`, title: `b ${rank}` },
    ])
    for (const [id, fate] of [[`a`, a] as const, [`b`, b] as const])
      if (fate.metadata) adapter.rowMetadata.set(id, { owner: `${id} ${rank}` })
    // The recording adapter ignores predicates. This one honours the only
    // two shapes the family uses: `id = 'a'` and an empty page.
    const loadSubset = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = async (...args) => {
      const rows = await loadSubset(...args)
      if (args[1].limit === 0) return []
      return args[1].where ? rows.filter((row) => row.key === `a`) : rows
    }
    const coordinator = createCoordinatorHarness()
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `retired-full-reload-${run++}`,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
            return { loadSubset: () => true }
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const metadata = () => ({
      a: source.metadata?.row.get(`a`),
      b: source.metadata?.row.get(`b`),
    })
    const changes: Array<string> = []
    let subscription: { unsubscribe: () => void } | undefined
    try {
      collection.startSyncImmediate()
      await atPersistedOracleCheckpoint(
        collection.stateWhenReady(),
        `retired reload ready`,
      )
      // Subscribe before any demand: a subscription reports a later change
      // only for keys it has already delivered, so it must see the rows
      // arrive. The log restarts before the peer writes.
      subscription = collection.subscribeChanges((batch) => {
        changes.push(...batch.map((change) => `${change.type}:${change.key}`))
      })
      if (before === `complete`) {
        const complete = {}
        await collection._sync.loadSubset(complete)
        collection._sync.unloadSubset(complete)
      }
      observe(`before notice`, {
        rows: publicRows(collection),
        metadata: metadata(),
      })
      changes.length = 0
      for (const [id, fate] of [[`a`, a] as const, [`b`, b] as const]) {
        if (fate.peer === `delete`) {
          adapter.rows.delete(id)
          adapter.rowMetadata.delete(id)
        } else if (fate.peer !== `keep`) {
          adapter.rows.set(id, { id, title: `${id} changed ${rank}` })
          if (fate.peer === `clear`) adapter.rowMetadata.delete(id)
        }
      }
      adapter.rows.set(`unrequested`, {
        id: `unrequested`,
        title: `unrequested ${rank}`,
      })
      const noticeReads = readCounter(adapter)
      await settleNotice(adapter, source, `retired full reload`, () =>
        coordinator.emit(fullReload(1), undefined, collection.id),
      )
      observe(`notice row reads`, noticeReads())
      observe(`after notice`, {
        rows: publicRows(collection),
        metadata: metadata(),
        changes: [...changes].sort(),
      })
      if (later !== `none`) {
        const demand =
          later === `complete`
            ? {}
            : later === `constrained`
              ? {
                  where: new IR.Func(`eq`, [
                    new IR.PropRef([`id`]),
                    new IR.Value(`a`),
                  ]),
                }
              : { limit: 0 }
        const laterReads = readCounter(adapter)
        await collection._sync.loadSubset(demand)
        observe(`later row reads`, laterReads())
        observe(`after later demand`, publicRows(collection))
        collection._sync.unloadSubset(demand)
      }
      observe(`family reached`, retiredReloadEntered(history))
    } finally {
      subscription?.unsubscribe()
      await collection.cleanup()
    }
  },
  reached: (_: RetiredReload, trace: Trace) => reachedStates(trace),
  check: (
    history: RetiredReload,
    trace: Trace,
    expected: RetiredReloadExpected,
  ): Verdict =>
    differs(
      `before notice`,
      retiredReloadLaw,
      at(trace, `before notice`),
      expected.beforeNotice,
    ) ??
    readBound(
      trace,
      `notice row reads`,
      expected.noticeReadBound,
      retiredReloadReadLaw,
    ) ??
    differs(
      `after notice`,
      retiredReloadLaw,
      at(trace, `after notice`),
      expected.afterNotice,
    ) ??
    (history.later === `none`
      ? undefined
      : (readBound(trace, `later row reads`, 1, laterDemandLaw) ??
        differs(
          `after later demand`,
          laterDemandLaw,
          at(trace, `after later demand`),
          expected.afterLater,
        ))) ??
    pass,
  calibrations: [
    {
      name: `an unchanged metadata-bearing row cannot republish`,
      law: retiredReloadLaw,
      state: `retired full reload keeps an unchanged metadata-bearing row`,
      corrupt: (trace: Trace) => {
        const value = at(trace, `after notice`) as { changes: Array<string> }
        return replace(trace, `after notice`, {
          ...value,
          changes: [...value.changes, `update:a`].sort(),
        })
      },
    },
    {
      name: `a notice with no public row cannot read rows`,
      law: retiredReloadReadLaw,
      state: `zero-demand full reload`,
      corrupt: (trace: Trace) => replace(trace, `notice row reads`, 1),
    },
    {
      name: `a constrained demand cannot admit an unrequested row`,
      law: laterDemandLaw,
      state: `constrained demand after a retired full reload`,
      corrupt: (trace: Trace) =>
        replace(trace, `after later demand`, [
          ...(at(trace, `after later demand`) as Array<Todo>),
          { id: `unrequested`, title: `unrequested` },
        ]),
    },
  ],
}

// ## Staged metadata while startup hydration is held
//
// Host: `persistence.retired-startup-metadata-keeps-live-cursor`, whose law
// gives a current startup its own snapshot. An eager Collection's startup
// row read is held. Storage holds row `cached-1` with row metadata, and
// possibly the startup collection metadata `startup:key`. Inside one open
// source transaction the source inserts the row, sets its row metadata and
// sets `runtime:key`, and may then truncate. Reads include the transaction's
// own writes (D3, D12). A truncate discards the transaction's earlier row
// data and row metadata but not collection metadata, so the startup's
// `startup:key` and the staged `runtime:key` both survive it ("core truncate
// keeps collection metadata", oracle-reviews/2026-12-07-metadata-claim-lineage.md).
export type StartupStaged = { truncate: boolean; storedCollection: boolean }
const startupStagedLaw = `a current startup's source reads its staged metadata and keeps its startup snapshot`
const startupStagedStates = [
  `truncate during a held startup row read`,
  `writes during a held startup row read`,
  `startup collection metadata during a held row read`,
] as const

export const startupStagedFamily = {
  label: `current startup with staged writes` as const,
  states: startupStagedStates,
  dimensions: fc.record({
    truncate: fc.boolean(),
    storedCollection: fc.boolean(),
  }),
  enter: (state: string, dims: StartupStaged): StartupStaged =>
    state === `truncate during a held startup row read`
      ? { truncate: true, storedCollection: true }
      : state === `writes during a held startup row read`
        ? { ...dims, truncate: false }
        : { ...dims, storedCollection: true },
  model: ({ truncate, storedCollection }: StartupStaged, rank: number) => {
    const staged = { source: `staged ${rank}` }
    const startup = storedCollection ? { ready: rank } : undefined
    return {
      staged: {
        row: staged,
        runtime: rank,
        list: [
          { key: `runtime:key`, value: rank },
          ...(startup ? [{ key: `startup:key`, value: startup }] : []),
        ],
      },
      beforeCommit: {
        row: truncate ? undefined : staged,
        startup,
        runtime: rank,
      },
      status: `ready`,
    }
  },
  driver: async (
    { truncate, storedCollection }: StartupStaged,
    rank: number,
    observe: Observe,
  ) => {
    const cached = { id: `cached-1`, title: `Cached ${rank}` }
    const adapter = createRecordingAdapter([cached])
    adapter.rowMetadata.set(cached.id, { source: `persisted` })
    if (storedCollection)
      adapter.collectionMetadata.set(`startup:key`, { ready: rank })
    const held = createEventGate()
    const release = createEventGate()
    let holding = true
    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      if (holding && args[1]?.includeRows === true) {
        holding = false
        held.resolve()
        await release.promise
      }
      return loadResumeSnapshot(...args)
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `startup-staged-metadata-${run++}`,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
            return {}
          },
        },
        persistence: { adapter },
      }),
    )
    try {
      const ready = collection.stateWhenReady()
      void ready.catch(() => {})
      await atPersistedOracleCheckpoint(held.promise, `startup row read held`)
      const metadata = source.metadata!
      source.begin()
      source.write({ type: `insert`, value: cached })
      metadata.row.set(cached.id, { source: `staged ${rank}` })
      metadata.collection.set(`runtime:key`, rank)
      observe(`staged reads`, {
        row: metadata.row.get(cached.id),
        runtime: metadata.collection.get(`runtime:key`),
        list: [...metadata.collection.list()].sort((left, right) =>
          left.key.localeCompare(right.key),
        ),
      })
      if (truncate) source.truncate()
      observe(`before commit`, {
        row: metadata.row.get(cached.id),
        startup: metadata.collection.get(`startup:key`),
        runtime: metadata.collection.get(`runtime:key`),
      })
      const receipt = source.commit()
      release.resolve()
      await atPersistedOracleCheckpoint(ready, `startup ready`)
      await atPersistedOracleCheckpoint(
        Promise.resolve(whenSyncAccepted(receipt)),
        `startup transaction accepted`,
      )
      observe(`status`, collection.status)
      observe(`family reached`, [
        truncate
          ? `truncate during a held startup row read`
          : `writes during a held startup row read`,
        ...(storedCollection
          ? [`startup collection metadata during a held row read`]
          : []),
      ])
    } finally {
      release.resolve()
      await collection.cleanup()
    }
  },
  reached: (_: StartupStaged, trace: Trace) => reachedStates(trace),
  check: (
    _: StartupStaged,
    trace: Trace,
    expected: { staged: unknown; beforeCommit: unknown; status: string },
  ): Verdict =>
    differs(
      `staged reads`,
      startupStagedLaw,
      at(trace, `staged reads`),
      expected.staged,
    ) ??
    differs(
      `before commit`,
      startupStagedLaw,
      at(trace, `before commit`),
      expected.beforeCommit,
    ) ??
    differs(`status`, startupStagedLaw, at(trace, `status`), expected.status) ??
    pass,
  calibrations: [
    {
      name: `a source truncate cannot clear the startup collection metadata`,
      law: startupStagedLaw,
      state: `truncate during a held startup row read`,
      corrupt: (trace: Trace) =>
        replace(trace, `before commit`, {
          ...(at(trace, `before commit`) as object),
          startup: undefined,
        }),
    },
  ],
}

// ## A commit during a reset's position read
//
// Host: `persistence.eager-reset-during-startup-metadata`, whose law has a
// reset after startup publish its own rows. An eager Collection receives
// `collection:reset` over empty storage. The reset's scope reads positions
// without rows around its row read; the history holds its first, second or
// third position-only read, and a peer may commit row `missed` during that
// hold. Whether the reset itself publishes `missed` depends on where the
// commit lands, so the model allows both. A later targeted notice for row
// `received` in a new term must leave both rows public: a notice that
// follows unseen commits recovers them (the persisted wrapper's gap
// recovery). Recovery pulls at most once for the notice. If the scope makes
// fewer position reads than the history names, the peer commits after the
// reset settles; the law is the same, and the reach probe records it.
const heldPositionReads = [1, 2, 3] as const
export type ResetRace = {
  missed: boolean
  heldRead: (typeof heldPositionReads)[number]
}
const resetRaceLaw = `a row committed during a reset's position read is public by the next notice`
const resetRaceStates = [
  `commit before the reset's row read`,
  `commit after the reset's row read`,
  `no commit during the reset`,
] as const

export const resetRaceFamily = {
  label: `reset position race` as const,
  states: resetRaceStates,
  dimensions: fc.record({
    missed: fc.boolean(),
    heldRead: fc.constantFrom(...heldPositionReads),
  }),
  enter: (state: string, dims: ResetRace): ResetRace =>
    state === `commit before the reset's row read`
      ? { missed: true, heldRead: 1 }
      : state === `commit after the reset's row read`
        ? { missed: true, heldRead: 3 }
        : { ...dims, missed: false },
  model: ({ missed }: ResetRace, rank: number) => {
    const missedRow = { id: `missed`, title: `Missed ${rank}` }
    return {
      held: [],
      settled: missed ? [[], [missedRow]] : [[]],
      final: [
        ...(missed ? [missedRow] : []),
        { id: `received`, title: `Received ${rank}` },
      ],
    }
  },
  driver: async (
    { missed, heldRead }: ResetRace,
    rank: number,
    observe: Observe,
  ) => {
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const collectionId = `reset-position-race-${run++}`
    let position = { term: 1, seq: 0, rowVersion: 0, resetEpoch: 0 }
    let positionReads: number | undefined
    let rowReadBeforeHold = false
    const positionRead = createEventGate()
    const releasePositionRead = createEventGate()
    const loadSubset = adapter.loadSubset.bind(adapter)
    adapter.loadSubset = (...args) => {
      if (positionReads !== undefined) rowReadBeforeHold = true
      return loadSubset(...args)
    }
    const loadResumeSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      if (positionReads !== undefined && args[1]?.includeRows === false) {
        if (++positionReads === heldRead) {
          positionRead.resolve()
          await releasePositionRead.promise
        }
      } else if (positionReads !== undefined) rowReadBeforeHold = true
      return {
        ...(await loadResumeSnapshot(...args)),
        latestTerm: position.term,
        latestSeq: position.seq,
        latestRowVersion: position.rowVersion,
        resetEpoch: position.resetEpoch,
      }
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: collectionId,
        getKey: (row) => row.id,
        sync: {
          sync: (params) => {
            source = params
            params.markReady()
          },
        },
        persistence: { adapter, coordinator },
      }),
    )
    const received = createEventGate()
    const subscription = collection.subscribeChanges((batch) => {
      if (batch.some((change) => change.key === `received`)) received.resolve()
    })
    let committed = false
    const commitMissed = () => {
      if (!missed || committed) return
      committed = true
      adapter.rows.set(`missed`, { id: `missed`, title: `Missed ${rank}` })
      position = { term: 2, seq: 1, rowVersion: 1, resetEpoch: 1 }
    }
    let cut = `no commit during the reset`
    try {
      await atPersistedOracleCheckpoint(collection.preload(), `race ready`)
      position = { ...position, resetEpoch: 1 }
      positionReads = 0
      void positionRead.promise.then(() => {
        observe(`position read held`, publicRows(collection))
        if (missed)
          cut = rowReadBeforeHold
            ? `commit after the reset's row read`
            : `commit before the reset's row read`
        commitMissed()
        releasePositionRead.resolve()
      })
      await settleNotice(adapter, source, `reset settled`, () =>
        coordinator.emit(
          { type: `collection:reset`, schemaVersion: 2, resetEpoch: 1 },
          `replacement`,
          collectionId,
        ),
      )
      observe(`reset settled`, publicRows(collection))
      // The scope made fewer position reads than the history names.
      commitMissed()
      const pulls = coordinator.pullSinceCalls
      const row = { id: `received`, title: `Received ${rank}` }
      adapter.rows.set(row.id, row)
      position = { term: 3, seq: 1, rowVersion: missed ? 2 : 1, resetEpoch: 1 }
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 3,
          seq: 1,
          txId: `received`,
          latestRowVersion: position.rowVersion,
          requiresFullReload: false,
          changedRows: [{ key: row.id, value: row }],
          deletedKeys: [],
        },
        `replacement`,
        collectionId,
      )
      await atPersistedOracleCheckpoint(received.promise, `notice row public`)
      source.begin()
      await atPersistedOracleCheckpoint(
        Promise.resolve(whenSyncAccepted(source.commit())),
        `notice drained`,
      )
      observe(`final rows`, publicRows(collection))
      observe(`pulls`, coordinator.pullSinceCalls - pulls)
      observe(`family reached`, [cut])
    } finally {
      releasePositionRead.resolve()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  reached: (_: ResetRace, trace: Trace) => reachedStates(trace),
  check: (
    _: ResetRace,
    trace: Trace,
    expected: {
      held: Array<Todo>
      settled: Array<Array<Todo>>
      final: Array<Todo>
    },
  ): Verdict => {
    const held = at(trace, `position read held`)
    const settled = at(trace, `reset settled`)
    return (
      (held === undefined
        ? undefined
        : differs(`position read held`, resetRaceLaw, held, expected.held)) ??
      (expected.settled.some(
        (allowed) =>
          differs(`reset settled`, resetRaceLaw, settled, allowed) ===
          undefined,
      )
        ? undefined
        : violation(
            `reset settled`,
            `the reset published rows outside the allowed set`,
            resetRaceLaw,
            { actual: settled, expected: expected.settled },
          )) ??
      differs(
        `final rows`,
        resetRaceLaw,
        at(trace, `final rows`),
        expected.final,
      ) ??
      readBound(trace, `pulls`, 1, resetRaceLaw) ??
      pass
    )
  },
  calibrations: [
    {
      name: `a later notice cannot leave the missed row unpublished`,
      law: resetRaceLaw,
      state: `commit after the reset's row read`,
      corrupt: (trace: Trace) =>
        replace(
          trace,
          `final rows`,
          (at(trace, `final rows`) as Array<Todo>).filter(
            (row) => row.id !== `missed`,
          ),
        ),
    },
  ],
}
