/**
 * # Can a hydration seed supersede applied adapter work?
 *
 * This oracle owns the authority of source writes over hydration seeds: a
 * DbClient seed supplies only the row data and metadata that no surviving
 * adapter write has written, checked on the synced store, the public rows, the
 * change messages, and `client.dehydrate()`. It also owns the promise that a
 * sync write whose row cannot be read throws and holds nothing. It owns
 * `DbClient.collection`, `DbClient.applyCollectionChunk`,
 * `createAdapterAuthorityLookups`, `CollectionStateManager.mergesOverRow`, and
 * `src/collection/sync.ts#write`.
 *
 * ```ts
 * client.applyCollectionChunk({ collectionId, rows })        // → fills only objects no surviving source write has written, in either arrival order
 *                                                            // → accepted at once while a mutation persists or a source transaction is open
 * sync.write({ type: `insert`, value })                      // → over a seed-only row, replaces it whole without a duplicate-key error
 * sync.write({ type: `delete`, key })                        // → a later seed does not restore the key
 * sync.truncate()                                            // → a later seed restores no key, even one seeded during publication
 * sync.write(write)                                          // → ignored after retirement or invalidation; an invalid key or a conflicting insert throws
 * sync.write({ type: `update`, value: rowWhoseFieldThrows }) // → throws that read's error; the commit applies the transaction's other writes
 * ```
 *
 * A hydration seed sits beneath every source (adapter) write. It supplies only
 * the objects that no surviving adapter write has written, whatever the order
 * of arrival. Decision D5 in
 * docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md and the
 * "Initial Data" contract in docs/guides/ssr.md state this law. Row data and
 * row metadata are separate objects, and each has its own written flag:
 *
 * - An adapter insert names the whole row and its metadata. Over a row that
 *   only a seed supplied, it replaces the row without a duplicate-key error,
 *   and an insert without metadata clears the seed's metadata. An insert equal
 *   to a row the source itself wrote is an equal re-insert and keeps metadata.
 * - An adapter update merges over the row before it, a seed included, under
 *   `partial` mode, and replaces the row under `full` mode. It fixes the row
 *   data, and it fixes the metadata only when it names metadata.
 * - An adapter metadata write sets a row's metadata and writes no row data. It
 *   fixes the metadata, so a later seed cannot supply it. A later seed still
 *   supplies the row data, because the source never wrote the row.
 * - An adapter delete removes its key, and an adapter truncate removes the
 *   whole snapshot. Each fixes the affected objects as absent, and a later seed
 *   does not resurrect a removed key.
 * - Clarification (b): once a surviving source write has written a row's data,
 *   a later seed is ignored for that row's data. A partial update merges over
 *   the row as it stood when the update applied, a seed included, so only a
 *   partial update's merge base depends on arrival order. Metadata follows the
 *   same rule per object: a later seed's metadata is ignored once the source has
 *   written that row's metadata, explicitly, by an insert's implicit clear, or
 *   by a delete or truncate. A seed still supplies metadata when the source
 *   wrote only the row's data, for example through an update without metadata.
 * - Among seeds of an object that no surviving source write has written, the
 *   latest seed wins whole. A later seed without metadata leaves the metadata
 *   absent. `initialData` is the first seed and carries no metadata.
 *
 * The reference folds the declared history forward, key by key. Each object
 * (row data, row metadata) has a written flag. A source write sets the flag and
 * fixes the object; a seed fills only objects whose flag is clear. The
 * reference does not use the queued projection or the hydration classifier.
 *
 * The grammar crosses seven adapter decisions in both `full` and `partial` row
 * update modes: insert and update, each with and without metadata, a
 * metadata-only write, delete, and truncate. Hydration arrives before, after,
 * or on both sides of the adapter's applied receipt. That gives a grid of 56
 * cells (2 modes times 28): 7 single decisions times 3 hydration orders, and 7
 * two-decision histories (delete/reinsert, delete/update, insert/delete,
 * truncate/reinsert) after hydration. Each chunk row carries metadata and a field that no adapter
 * write names, `seeded`. The early chunk has `seeded`; the late chunk does not,
 * so a partial merge of the late seed over the early one would keep the stale
 * field. `initialData` gives its target `seeded: 'initial'`, so an adapter
 * insert over an `initialData` row is observable in both modes.
 *
 * The driver uses DbClient initialData, a real sync transaction, and
 * applyCollectionChunk. At each completed action it compares the synced store,
 * the public rows, the change-message mirror, and the row metadata that
 * `client.dehydrate()` reports with the reference. Each callback also checks
 * mirror/public agreement. The change-message mirror carries no metadata, so
 * metadata is observed only through dehydration.
 *
 * Fixed reference cases (not run against production) cover the equal
 * re-insert, clarification (b) in both arrival orders, a metadata-less latest
 * seed, and a metadata-only write held against a later seed. The reference
 * throws on an insert that differs from a row the source wrote; the grammar
 * never produces that history.
 *
 * Limits: this owner covers one or two immediately applied adapter
 * transactions, all of them on the target key, three keys, and at most two
 * hydration chunks. A source insert over a source-written row appears only in
 * the fixed reference cases. `initialData` carries no metadata. The
 * state-retention oracle and focused DbClient tests own queued transactions and
 * cancellation. This test does not establish provider transport order or a
 * later authoritative hydration epoch.
 *
 * The reference fold `referenceRows`, its seeds and adapter actions, and the
 * bounded `cases` grammar are in db-client-hydration-authority-model-oracle.ts,
 * which the ordinary reference tests also import.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import {
  DbClient,
  DuplicateKeySyncError,
  InvalidKeyError,
  SyncRowReusedWithoutPreviousValueError,
  collectionOptions,
  createCollection,
  createTransaction,
  syncWriteNamesWholeRow,
} from '../src'
import { differs, oracleProperty, pass, violation } from './oracle-property'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import {
  adapterAction,
  cases,
  hydrationRows,
  initialRows,
  referenceRows,
  target,
} from './db-client-hydration-authority-model-oracle.js'
import type { Collection, SyncConfig, Transaction } from '../src'
import type { Observation, ReadonlyHistory, Verdict } from './oracle-property'
import type { ChangeMessage } from '../src/types'
import type {
  AdapterAction,
  AdapterDecision,
  HistoryAction,
  HydrationOrder,
  HydrationStage,
  Metadata,
  ObservedRow,
  Row,
  RowUpdateMode,
  SeedRow,
} from './db-client-hydration-authority-model-oracle.js'

type SyncActions = Parameters<SyncConfig<Row, string>[`sync`]>[0]

/** Row data fields only; collection virtual props such as `$hasPendingWrites` are not data. */
function rowData(row: Row): Row {
  return { id: row.id, name: row.name, seeded: row.seeded }
}

function observedRows(rows: Iterable<Row>): Array<Row> {
  return [...rows]
    .map(rowData)
    .sort((left, right) => left.id.localeCompare(right.id))
}

/** Row data and metadata as `client.dehydrate()` reports them. */
function dehydratedRows(
  client: DbClient,
  collectionId: string,
): Array<ObservedRow> {
  const chunk = client
    .dehydrate()
    .collections.find((item) => item.collectionId === collectionId)
  return (chunk?.rows ?? [])
    .map((row) => ({
      id: String(row.key),
      row: rowData(row.value as Row),
      metadata: row.metadata as Metadata | undefined,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

function applyAdapterAction(
  sync: SyncActions,
  action: AdapterAction,
): ReturnType<SyncActions[`commit`]> {
  sync.begin()
  switch (action.op) {
    case `insert`:
    case `update`:
      sync.write({
        type: action.op,
        value: action.row,
        ...(action.metadata === undefined ? {} : { metadata: action.metadata }),
      })
      break
    case `metadata`:
      if (!sync.metadata) throw new Error(`sync metadata API is unavailable`)
      sync.metadata.row.set(target, action.metadata)
      break
    case `delete`:
      sync.write({ type: `delete`, key: target })
      break
    case `truncate`:
      sync.truncate()
      break
  }
  return sync.commit()
}

async function runHistory(
  decisions: ReadonlyArray<AdapterDecision>,
  order: HydrationOrder,
  rowUpdateMode: RowUpdateMode,
  seedRows: (stage: HydrationStage) => ReadonlyArray<SeedRow> = hydrationRows,
): Promise<void> {
  let sync!: SyncActions
  const client = new DbClient()
  const descriptor = collectionOptions<Row, string>({
    id: `hydration-authority-${rowUpdateMode}-${decisions.join(`-`)}-${order}`,
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode,
      sync: (actions) => {
        sync = actions
        actions.markReady()
      },
    },
  })
  const collection = client.collection(descriptor, {
    initialData: initialRows.map((seed) => seed.value),
  })
  const history: Array<HistoryAction> = []
  const mirror = new Map(initialRows.map((seed) => [seed.value.id, seed.value]))
  const callbackSnapshots: Array<{
    mirror: Array<Row>
    publicRows: Array<Row>
  }> = []
  let subscription:
    ReturnType<Collection<Row, string>[`subscribeChanges`]> | undefined
  let primaryFailure: unknown
  let hasPrimaryFailure = false

  try {
    await collection.preload()
    subscription = collection.subscribeChanges(
      (changes: Array<ChangeMessage<Row, string>>) => {
        for (const change of changes) {
          if (change.type === `delete`) mirror.delete(change.key)
          else mirror.set(change.key, rowData(change.value))
        }
        callbackSnapshots.push({
          mirror: observedRows(mirror.values()),
          publicRows: observedRows(collection.values()),
        })
      },
      { includeInitialState: false },
    )

    const check = () => {
      const expected = referenceRows(initialRows, history, rowUpdateMode)
      const expectedRows = expected.map((entry) => entry.row)
      expect(observedRows(collection._state.syncedData.values())).toEqual(
        expectedRows,
      )
      expect(observedRows(collection.values())).toEqual(expectedRows)
      expect(observedRows(mirror.values())).toEqual(expectedRows)
      expect(dehydratedRows(client, descriptor.id)).toEqual(expected)
    }
    check()

    const hydrate = (stage: HydrationStage) => {
      const rows = seedRows(stage)
      client.applyCollectionChunk({
        collectionId: descriptor.id,
        rows: rows.map(({ value, metadata }) => ({
          key: value.id,
          value,
          metadata,
        })),
      })
      history.push({ kind: `hydrate`, rows })
      check()
    }

    if (order !== `after`) hydrate(`before`)
    for (const decision of decisions) {
      const action = adapterAction(decision)
      await applyAdapterAction(sync, action)
      history.push(action)
      check()
    }
    if (order !== `before`) hydrate(`after`)

    for (const snapshot of callbackSnapshots)
      expect(snapshot.mirror).toEqual(snapshot.publicRows)
  } catch (error) {
    primaryFailure = error
    hasPrimaryFailure = true
  }

  const cleanupFailures: Array<unknown> = []
  try {
    subscription?.unsubscribe()
  } catch (error) {
    cleanupFailures.push(error)
  }
  try {
    await client.cleanup()
  } catch (error) {
    cleanupFailures.push(error)
  }
  if (hasPrimaryFailure && cleanupFailures.length > 0)
    throw new AggregateError(
      [primaryFailure, ...cleanupFailures],
      `Hydration authority and cleanup both failed`,
      { cause: primaryFailure },
    )
  if (hasPrimaryFailure) throw primaryFailure
  if (cleanupFailures.length > 0)
    throw new AggregateError(cleanupFailures, `Hydration cleanup failed`, {
      cause: cleanupFailures[0],
    })
}

// Both seeds carry the same row fields, so the row check cannot tell a whole
// replacement from a merge; only the metadata distinguishes them.
function runAbsentLatestSeedMetadataHistory(): Promise<void> {
  const row = { id: target, name: `seed`, seeded: `initial` }
  return runHistory([], `both`, `partial`, (stage) =>
    stage === `before`
      ? [{ value: row, metadata: { source: `early-seed` } }]
      : [{ value: row }],
  )
}

describe(`DbClient hydration authority oracle`, () => {
  // What this oracle owns: the gap report judges DbClient.collection and
  // DbClient.applyCollectionChunk by this file's hydration histories.
  oracleProperty({
    id: `db-client-hydration.authority`,
    law: {
      statement: `An adapter write is authoritative over hydration in either arrival order: at each completed action the synced store, the public rows, the change-message mirror, and the dehydrated row metadata equal the reference fold.`,
      authority: `The D5 hydration authority rules stated above`,
      limits: `One or two immediately applied adapter transactions on the target key, three keys, and at most two hydration chunks, in full and partial row-update modes.`,
    },
    owns: [
      `src/client.ts#DbClient.collection`,
      `src/client.ts#DbClient.applyCollectionChunk`,
    ],
    histories: cases,
    label: ({ label, order, rowUpdateMode }) =>
      `keeps ${label} authoritative with hydration ${order} its receipt in ${rowUpdateMode} mode`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`hydration authority`, plan, observe, () =>
        runHistory(
          plan.history.decisions,
          plan.history.order,
          plan.history.rowUpdateMode,
        ),
      ),
    check: forwardAssertionJudgment,
  })

  const absentLatestSeedMetadataHistories = [
    {
      name: `keeps metadata absent when the latest seed names none, in production`,
    },
  ]
  oracleProperty({
    id: `db-client-hydration.absent-seed-metadata`,
    law: {
      statement: `When the latest seed names no metadata, the row keeps no metadata, so a whole replacement is distinguished from a merge.`,
      authority: `The D5 hydration authority rules stated above`,
      limits: `One fixed history with two seeds of the same row fields and no adapter write; the generated grammar's hydration chunks always carry metadata.`,
    },
    owns: [
      `src/client.ts#DbClient.collection`,
      `src/client.ts#DbClient.applyCollectionChunk`,
    ],
    histories: absentLatestSeedMetadataHistories,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`absent seed metadata`, plan, observe, () =>
        runAbsentLatestSeedMetadataHistory(),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # Is a hydration chunk accepted while other work is pending?
 *
 * A hydration chunk is a sync transaction the client accepts at once. While a
 * mutation persists, its rows are accepted but held: readers of accepted
 * rows, such as Query Collection direct writes, see them at once, and they
 * publish when the mutation settles. A chunk never becomes the target of a
 * source's still-open transaction: that source's `commit()` commits its own
 * writes. The reference is the union of seed and source rows, in the order
 * their transactions were accepted. The bounded grammar crosses an optional
 * persisting mutation with a source transaction that is absent, opened before
 * the chunk, or begun after it, and a source write that names the seeded key
 * or another key. The three review probes are cases of this grammar:
 * persisting with no source, persisting with a source insert of the seeded
 * key after the chunk, and persisting with a source transaction open before
 * the chunk.
 */
type Interleaving = {
  persisting: boolean
  source: `none` | `open-before-chunk` | `after-chunk`
  sourceKey: `seed` | `other`
}

// Reference: the seed row, then the source row; a later write to the same
// key wins.
function expectedInterleavedRows({
  source,
  sourceKey,
}: Interleaving): Array<Row> {
  const rows = new Map<string, Row>([[`seed`, { id: `seed`, name: `seed` }]])
  if (source !== `none`) rows.set(sourceKey, { id: sourceKey, name: `source` })
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id))
}

// The model: an accepted reader sees the source's staged write for the seed
// key only when that transaction was opened before the chunk and names it.
function expectedAcceptedSeedRow(history: Interleaving): Row {
  return history.source === `open-before-chunk` && history.sourceKey === `seed`
    ? { id: `seed`, name: `source` }
    : { id: `seed`, name: `seed` }
}

// The check: accepted readers and the settled publication match the model.
function expectAcceptedSeedRow(accepted: unknown, history: Interleaving): void {
  expect(accepted, `accepted readers see the chunk`).toEqual(
    expectedAcceptedSeedRow(history),
  )
}

function expectInterleavedRows(
  rows: ReadonlyArray<Row>,
  history: Interleaving,
): void {
  expect(rows).toEqual(expectedInterleavedRows(history))
}

async function runInterleavingCase(history: Interleaving): Promise<void> {
  let sync!: SyncActions
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const descriptor = collectionOptions<Row, string>({
    id: `db-client-interleaving-${history.persisting}-${history.source}-${history.sourceKey}`,
    getKey: (row) => row.id,
    sync: {
      sync: (params) => {
        sync = params
        params.markReady()
      },
    },
    onInsert: () => held,
  })
  const client = new DbClient()
  const collection = client.collection(descriptor) as Collection<Row, string>
  try {
    await collection.preload()
    const mutation = history.persisting
      ? collection.insert({ id: `local`, name: `local` })
      : undefined
    const sourceRow = {
      id: history.sourceKey,
      name: `source`,
    }
    if (history.source === `open-before-chunk`) {
      sync.begin()
      sync.write({ type: `insert`, value: sourceRow })
    }
    client.applyCollectionChunk({
      collectionId: collection.id,
      rows: [{ key: `seed`, value: { id: `seed`, name: `seed` } }],
    })
    // The accepted-row view also includes an open transaction's staged
    // writes, which follow the chunk in commit order.
    expectAcceptedSeedRow(
      collection._state.getAcceptedSyncedRow(`seed`),
      history,
    )
    if (history.source === `after-chunk`) {
      sync.begin()
      sync.write({ type: `insert`, value: sourceRow })
    }
    if (history.source !== `none`) {
      const receipt = sync.commit()
      void Promise.resolve(receipt).catch(() => undefined)
    }
    release()
    await mutation?.when('settled').catch(() => undefined)
    expectInterleavedRows(
      observedRows(collection.values()).filter((row) => row.id !== `local`),
      history,
    )
  } finally {
    release()
    await collection.cleanup()
  }
}

describe(`DbClient hydration interleaving oracle`, () => {
  const interleavings: Array<Interleaving> = [false, true].flatMap(
    (persisting) =>
      ([`none`, `open-before-chunk`, `after-chunk`] as const).flatMap(
        (source) =>
          ([`seed`, `other`] as const).map((sourceKey) => ({
            persisting,
            source,
            sourceKey,
          })),
      ),
  )

  oracleProperty({
    id: `db-client-hydration.interleaving`,
    law: {
      statement: `A hydration chunk is accepted at once while other work is pending: accepted readers see the seed row or an earlier open source transaction's staged write, and the settled rows are the union of seed and source rows in acceptance order.`,
      authority: `The hydration chunk acceptance contract stated above`,
      limits: `The bounded grammar of an optional persisting mutation crossed with a source transaction that is absent, opened before the chunk, or begun after it, writing the seeded key or another key.`,
    },
    owns: [
      `src/client.ts#DbClient.collection`,
      `src/client.ts#DbClient.applyCollectionChunk`,
    ],
    histories: interleavings,
    label: ({ persisting, source, sourceKey }) =>
      `accepts a chunk with persisting=${persisting} and source ${source} writing ${sourceKey}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`hydration interleaving`, plan, observe, () =>
        runInterleavingCase(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A held sync transaction still counts as accepted work (glossary). D5 lets
 * the next seed replace earlier seed metadata while keeping a source's
 * accepted metadata. The source getter sees the accepted write before
 * `dehydrate()` sees the settled publication.
 */
type HeldMetadataHistory = {
  first: `seed` | `source`
  latest: `with metadata` | `bare`
  value: number
}
const heldMetadataState = ({
  first,
  latest,
}: Omit<HeldMetadataHistory, `value`>) =>
  `held ${first} before ${latest === `bare` ? `a bare seed` : `a seed with metadata`}`
const heldMetadataCases = ([`seed`, `source`] as const).flatMap((first) =>
  ([`with metadata`, `bare`] as const).map((latest) => ({ first, latest })),
)
const heldMetadataLaw = `held source and seed metadata keep their separate authority`

function expectedTarget(history: ReadonlyArray<HistoryAction>) {
  const expected = referenceRows(initialRows, history, `partial`).find(
    (row) => row.id === target,
  )
  return expected && { ...expected, row: rowData(expected.row) }
}

oracleProperty<
  HeldMetadataHistory,
  ReadonlyArray<unknown>,
  {
    history: HeldMetadataHistory
    actions: readonly [
      HistoryAction,
      Extract<HistoryAction, { kind: `hydrate` }>,
    ]
  }
>({
  id: `db-client-hydration.held-metadata-authority`,
  law: {
    statement: `A hydration chunk respects a source metadata write accepted behind a hold. Earlier seed metadata remains replaceable, including by a bare seed.`,
    authority: `Decision D5 in the sync metadata session record and the glossary's accepted sync transaction contract.`,
    limits: `One observed preloaded row, one optimistic insert on another key, a held source metadata write or hydration seed, and a later hydration seed.`,
  },
  owns: [`src/client.ts#createAdapterAuthorityLookups`],
  histories: {
    arbitrary: fc.record({
      first: fc.constantFrom(`seed` as const, `source` as const),
      latest: fc.constantFrom(`with metadata` as const, `bare` as const),
      value: fc.integer({ min: -20, max: 20 }),
    }),
    fixedSeeds: [2_220_051],
    runs: 8,
    states: heldMetadataCases.map(heldMetadataState),
    constructed: heldMetadataCases.map((entry) => ({
      name: heldMetadataState(entry),
      enters: [heldMetadataState(entry)],
      build: ({ value }) => ({ ...entry, value }),
    })),
  },
  resolve: (history) => {
    const metadata = { source: `first-${history.value}` }
    return {
      history,
      actions: [
        history.first === `source`
          ? { kind: `adapter`, op: `metadata`, metadata }
          : {
              kind: `hydrate`,
              rows: [{ value: { id: target, name: `first` }, metadata }],
            },
        {
          kind: `hydrate`,
          rows: [
            {
              value: { id: target, name: `latest` },
              ...(history.latest === `with metadata`
                ? { metadata: { source: `latest-${history.value}` } }
                : {}),
            },
          ],
        },
      ],
    }
  },
  model: ({ actions }) => [
    {
      applied: expectedTarget([]),
      acceptedMetadata: expectedTarget([actions[0]])?.metadata,
    },
    undefined,
    expectedTarget(actions),
  ],
  driver: async ({ history, actions: [first, latest] }, observe) => {
    let sync!: SyncActions
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const client = new DbClient()
    const descriptor = collectionOptions<Row, string>({
      id: `held-metadata-authority`,
      getKey: (row) => row.id,
      sync: {
        sync: (actions) => {
          sync = actions
          actions.markReady()
        },
      },
      onInsert: () => held,
    })
    const collection = client.collection(descriptor, {
      initialData: initialRows.map(({ value }) => value),
    })
    const hydrate = (chunk: Extract<HistoryAction, { kind: `hydrate` }>) =>
      client.applyCollectionChunk({
        collectionId: descriptor.id,
        rows: chunk.rows.map(({ value, metadata }) => ({
          key: value.id,
          value,
          metadata,
        })),
      })
    const appliedTarget = () =>
      dehydratedRows(client, descriptor.id).find((row) => row.id === target)

    try {
      await collection.preload()
      const mutation = collection.insert({
        id: `local`,
        name: `hold publication`,
      })
      const receipt =
        first.kind === `adapter`
          ? applyAdapterAction(sync, first)
          : hydrate(first)
      observe(`while the first write is held`, {
        applied: appliedTarget(),
        acceptedMetadata: sync.metadata?.row.get(target),
      })
      let hydrationError: string | undefined
      try {
        hydrate(latest)
      } catch (error) {
        hydrationError = error instanceof Error ? error.name : String(error)
      }
      observe(`latest seed result`, hydrationError)
      release()
      await mutation.when(`settled`)
      await receipt
      observe(`settled target`, appliedTarget())
      observe(`reached history`, heldMetadataState(history))
    } finally {
      release()
      await client.cleanup()
    }
  },
  check: (_plan, trace, expected) => {
    const actual = trace
      .filter(({ checkpoint }) => checkpoint !== `reached history`)
      .map(({ value }) => value)
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `held and settled metadata`,
          `hydration changed accepted metadata authority`,
          heldMetadataLaw,
          { actual, expected },
        )
  },
  reached: (_plan, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached history` ? [value as string] : [],
    ),
  calibrations: [
    {
      name: `rejects a seed overriding held source metadata`,
      law: heldMetadataLaw,
      history: { constructed: `held source before a seed with metadata` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled target`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ObservedRow),
                  metadata: { source: `unexpected seed` },
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * A subscriber can accept a source truncate and then hydrate before the
 * publication callback returns. Under D5 the truncate already fixes the
 * existing and unseen rows as absent. Later seeds cannot restore either.
 */
const queuedTruncateStates = [`existing key`, `unseen key`] as const
type QueuedTruncate = {
  key: (typeof queuedTruncateStates)[number]
  value: number
}
const queuedTruncateLaw = `a source truncate closes keys to later seeds`

oracleProperty<
  QueuedTruncate,
  ReadonlyArray<ObservedRow>,
  { key: QueuedTruncate[`key`]; seed: SeedRow }
>({
  id: `db-client-hydration.queued-truncate-authority`,
  law: {
    statement: `A source truncate accepted during publication prevents a later hydration seed from restoring a key.`,
    authority: `Sync metadata session decision D5 and the glossary's accepted sync transaction contract.`,
    limits: `One source truncate and seed from a Collection change callback. The seed names one existing or one unseen key.`,
  },
  owns: [`src/client.ts#createAdapterAuthorityLookups`],
  histories: {
    arbitrary: fc.record({
      key: fc.constantFrom(...queuedTruncateStates),
      value: fc.integer({ min: -20, max: 20 }),
    }),
    fixedSeeds: [2_220_052],
    runs: 8,
    states: queuedTruncateStates,
    constructed: queuedTruncateStates.map((key) => ({
      name: key,
      enters: [key],
      build: ({ value }) => ({ value, key }),
    })),
  },
  resolve: ({ key, value }) => ({
    key,
    seed: {
      value: {
        id: key === `existing key` ? target : `unseen`,
        name: `seed-${value}`,
      },
      metadata: { source: `seed-${value}` },
    },
  }),
  model: ({ seed }) =>
    referenceRows(
      initialRows,
      [
        { kind: `adapter`, op: `truncate` },
        { kind: `hydrate`, rows: [seed] },
      ],
      `partial`,
    ),
  driver: async ({ key, seed }, observe) => {
    let sync!: SyncActions
    const client = new DbClient()
    const descriptor = collectionOptions<Row, string>({
      id: `queued-truncate-authority`,
      getKey: (row) => row.id,
      sync: {
        sync: (actions) => {
          sync = actions
          actions.markReady()
        },
      },
    })
    const collection = client.collection(descriptor, {
      initialData: initialRows.map((row) => row.value),
    })
    let truncate: ReturnType<SyncActions[`commit`]> | undefined
    try {
      await collection.preload()
      const subscription = collection.subscribeChanges(
        (changes) => {
          if (
            !changes.some(
              (change) => change.key === `trigger` && change.type === `insert`,
            )
          )
            return
          truncate = applyAdapterAction(sync, {
            kind: `adapter`,
            op: `truncate`,
          })
          client.applyCollectionChunk({
            collectionId: descriptor.id,
            rows: [{ key: seed.value.id, ...seed }],
          })
          observe(`seed after truncate acceptance`, key)
        },
        { includeInitialState: false },
      )
      try {
        await applyAdapterAction(sync, {
          kind: `adapter`,
          op: `insert`,
          row: { id: `trigger`, name: `begin publication` },
        })
        await truncate
        observe(`settled rows`, dehydratedRows(client, descriptor.id))
      } finally {
        subscription.unsubscribe()
      }
    } finally {
      await client.cleanup()
    }
  },
  check: ({ key }, trace, expected) => {
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `seed after truncate acceptance` &&
          entry.value === key,
      )
    )
      return violation(
        `seed after truncate acceptance`,
        `the callback did not submit a seed`,
        queuedTruncateLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `settled rows`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `settled rows`,
          `a seed survived the accepted truncate`,
          queuedTruncateLaw,
          { actual, expected },
        )
  },
  reached: (_plan, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `seed after truncate acceptance` ? [value as string] : [],
    ),
})

// Replaying an open transaction must preserve an already judged whole-row
// update. A partial update instead merges. A real open insert still checks
// for a duplicate when a nested source transaction supplies its key.
const openWriteIntents = [
  `whole-row update`,
  `partial update`,
  `source insert`,
] as const
type OpenWriteIntent = {
  intent: (typeof openWriteIntents)[number]
  rank: number
}
type IntentRow = { id: string; rank: number; detail?: string }
const intentRebaseLaw = `projection rebase preserves each pending write's intent`

oracleProperty<OpenWriteIntent, unknown>({
  id: `db-client-hydration.open-write-intent`,
  law: {
    statement: `A queued rebase preserves whole-row and partial updates. A real source insert still rejects if an accepted nested transaction has written a different value for its key.`,
    authority: `Sync metadata D5 and D18, and the Collection contract on duplicate source inserts and accepted sync transactions.`,
    limits: `One Collection, one open transaction, and one unrelated DbClient seed or nested source update.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.mergesOverRow`,
    `src/collection/sync.ts#write`,
  ],
  histories: {
    arbitrary: fc.record({
      intent: fc.constantFrom(...openWriteIntents),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_086],
    runs: 8,
    states: openWriteIntents,
    constructed: openWriteIntents.map((intent) => ({
      name: intent,
      enters: [intent],
      build: (history) => ({ ...history, intent }),
    })),
  },
  model: ({ intent, rank }) => ({
    receipt: intent === `source insert` ? `duplicate key` : `applied`,
    row:
      intent === `source insert`
        ? { id: `inserted`, rank: rank + 1 }
        : {
            id: `target`,
            rank,
            ...(intent === `partial update` ? { detail: `before` } : {}),
          },
    seed: intent === `source insert` ? undefined : { id: `seed`, rank },
  }),
  driver: async ({ intent, rank }, observe) => {
    const client = new DbClient()
    const id = `open-write-intent-${rank}`
    let source!: Parameters<SyncConfig<IntentRow, string>[`sync`]>[0]
    const collection = client.collection(
      collectionOptions({
        id,
        getKey: (row: IntentRow) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
      }),
    )
    try {
      await collection.preload()
      source.begin()
      source.write({
        type: `insert`,
        value: { id: `target`, rank: 0, detail: `before` },
      })
      await source.commit()

      source.begin()
      if (intent === `source insert`) {
        source.write({ type: `insert`, value: { id: `inserted`, rank } })
        source.begin()
        source.write({
          type: `update`,
          value: { id: `inserted`, rank: rank + 1 },
        })
        await source.commit()
      } else {
        const write: ChangeMessage<IntentRow, string> & {
          [syncWriteNamesWholeRow]?: true
        } = {
          type: `update`,
          key: `target`,
          value: { id: `target`, rank },
          ...(intent === `whole-row update`
            ? { [syncWriteNamesWholeRow]: true }
            : {}),
        }
        source.write(write)
        client.hydrate({
          collections: [
            {
              collectionId: id,
              rows: [{ key: `seed`, value: { id: `seed`, rank } }],
            },
          ],
        })
      }
      let receipt = `applied`
      try {
        await source.commit()
      } catch (error) {
        receipt =
          error instanceof DuplicateKeySyncError
            ? `duplicate key`
            : error instanceof Error
              ? error.name
              : String(error)
      }
      observe(`write intent reached`, intent)
      observe(`rebased write`, {
        receipt,
        row: collection.base.get(
          intent === `source insert` ? `inserted` : `target`,
        ),
        seed: collection.base.get(`seed`),
      })
    } finally {
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `write intent reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `rebased write`,
      intentRebaseLaw,
      trace.find(({ checkpoint }) => checkpoint === `rebased write`)?.value,
      expected,
    ) ?? pass,
})

// Sync controls reject an invalid write before they stage it. A retired
// control or an invalidated transaction cannot read the row's key or capture
// a write for the active transaction.
const writeAdmissionCuts = [
  `duplicate source key`,
  `invalid key from the source`,
  `write after source retirement`,
  `write after transaction invalidation`,
  `equal source re-insert`,
  `update after explicit metadata`,
  `reuse a changed row in development`,
  `reuse a changed row in production`,
] as const
type WriteAdmission = {
  cut: (typeof writeAdmissionCuts)[number]
  rank: number
}

const syncWriteAdmissionLaw = `only the active valid sync transaction admits the row`

oracleProperty<WriteAdmission, unknown>({
  id: `db-client-hydration.sync-write-admission`,
  law: {
    statement: `Retired controls and invalidated transactions ignore writes. An active source rejects an invalid key or a conflicting insert, but an equal re-insert retains the row metadata. A metadata-free update preserves an explicit set in the same transaction. Only development diagnoses a changed row object reused without a previous value. The next valid source write can still commit.`,
    authority: `The Collection sync API, the documented string or number key type, and sync metadata decisions D5 and D18.`,
    limits: `One eager Collection, one attempted source write, and a valid sibling write. The retired case starts a new source and the invalidated case uses one nested source update.`,
  },
  owns: [`src/collection/sync.ts#write`],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...writeAdmissionCuts),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_087],
    runs: 8,
    states: writeAdmissionCuts,
    constructed: writeAdmissionCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, rank }) => {
    const invalidated = cut === `write after transaction invalidation`
    const retired = cut === `write after source retirement`
    const writesMetadata = cut === `update after explicit metadata`
    const metadata = writesMetadata ? `pending` : { source: `first open` }
    return {
      attemptedKeyReads: invalidated || retired ? 0 : 1,
      attemptedWrite:
        cut === `duplicate source key`
          ? `duplicate key`
          : cut === `invalid key from the source`
            ? `invalid key`
            : cut === `reuse a changed row in development`
              ? `undeclared reuse`
              : `returned`,
      openReceipt: invalidated ? `duplicate key` : `applied`,
      rows: [
        { id: `sibling`, rank },
        ...(invalidated ? [{ id: `taken`, rank: rank + 1 }] : []),
        {
          id: `target`,
          rank:
            writesMetadata || cut === `reuse a changed row in production`
              ? rank
              : 0,
        },
      ],
      openMetadata: metadata,
      metadata,
    }
  },
  driver: async ({ cut, rank }, observe) => {
    const usesSameRow =
      cut === `reuse a changed row in development` ||
      cut === `reuse a changed row in production`
    const writesMetadata = cut === `update after explicit metadata`
    const client = new DbClient()
    const baseline: IntentRow = { id: `target`, rank: 0 }
    let source!: Parameters<SyncConfig<IntentRow, string>[`sync`]>[0]
    let attemptedKeyReads = 0
    let attemptedRow: IntentRow | undefined
    const collection = client.collection(
      collectionOptions({
        id: `sync-write-admission-${rank}`,
        getKey: (row: IntentRow) => {
          if (row === attemptedRow) attemptedKeyReads++
          return row.id
        },
        sync: {
          rowUpdateMode: `full`,
          sync: (controls) => {
            source = controls
            controls.markReady()
          },
        },
      }),
    )
    const outcome = (error: unknown) =>
      error instanceof DuplicateKeySyncError
        ? `duplicate key`
        : error instanceof InvalidKeyError
          ? `invalid key`
          : error instanceof SyncRowReusedWithoutPreviousValueError
            ? `undeclared reuse`
            : String(error)
    try {
      if (usesSameRow) {
        vi.stubEnv(
          `NODE_ENV`,
          cut === `reuse a changed row in development`
            ? `development`
            : `production`,
        )
      }
      await collection.preload()
      const retired = source
      if (cut === `write after source retirement`) {
        await collection.cleanup()
        await collection.preload()
      }
      source.begin()
      source.write({
        type: `insert`,
        value: baseline,
        metadata: { source: `first open` },
      })
      await source.commit()

      source.begin()
      if (cut === `write after transaction invalidation`) {
        source.write({
          type: `insert`,
          value: { id: `taken`, rank },
        })
        source.begin()
        source.write({
          type: `update`,
          value: { id: `taken`, rank: rank + 1 },
        })
        await source.commit()
      }
      attemptedRow = {
        id:
          cut === `duplicate source key` ||
          cut === `equal source re-insert` ||
          writesMetadata
            ? `target`
            : cut === `invalid key from the source`
              ? (null as unknown as string)
              : `discarded`,
        rank: cut === `equal source re-insert` ? 0 : rank,
      }
      if (usesSameRow) {
        baseline.rank = rank
        attemptedRow = baseline
      }
      if (writesMetadata) source.metadata?.row.set(`target`, `pending`)
      const controls =
        cut === `write after source retirement` ? retired : source
      let attemptedWrite = `returned`
      try {
        controls.write({
          type: usesSameRow || writesMetadata ? `update` : `insert`,
          value: attemptedRow,
        })
      } catch (error) {
        attemptedWrite = outcome(error)
        if (usesSameRow) baseline.rank = 0
      }
      const openMetadata = source.metadata?.row.get(`target`)
      let openReceipt = `applied`
      try {
        await source.commit()
      } catch (error) {
        openReceipt = outcome(error)
      }
      source.begin()
      source.write({
        type: `insert`,
        value: { id: `sibling`, rank },
      })
      await source.commit()
      observe(`sync write attempt reached`, cut)
      observe(`settled sync write attempt`, {
        attemptedKeyReads,
        attemptedWrite,
        openReceipt,
        openMetadata,
        rows: [...collection.base.values()].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ),
        metadata: source.metadata?.row.get(`target`),
      })
    } catch (error) {
      observe(`settled sync write attempt`, { failure: outcome(error) })
    } finally {
      if (usesSameRow) vi.unstubAllEnvs()
      await client.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `sync write attempt reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `settled sync write attempt`,
      syncWriteAdmissionLaw,
      trace.find(
        ({ checkpoint }) => checkpoint === `settled sync write attempt`,
      )?.value,
      expected,
    ) ?? pass,
})

/**
 * # Does a sync write that throws leave anything behind?
 *
 * This property owns what a sync source's `write` does with a row that it
 * cannot read: the write throws and holds nothing. It is checked after each
 * call of the source and of an optimistic transaction. It owns
 * `src/collection/sync.ts#write`.
 *
 * ```ts
 * begin()
 * write({ type: 'update', value: { id: 1, rank: 7 } }) // → returns
 * write({ type: 'update', value: rowWhoseRankThrows }) // → throws that read's error
 * commit() // → true: row 1 has rank 7, and subscribers receive it
 * optimisticTransaction.rollback() // → the optimistic row goes back to the synced row
 * ```
 *
 * Why can a write's throw outlive the call? A partial update merges over the
 * row before it, so `write` reads each top-level field of the new value, and
 * a field whose getter throws makes `write` throw. If the open transaction
 * keeps the operation anyway, its commit reads the value again. That commit
 * throws after the rows before it have changed but before any event
 * publishes. The Collection then stops recomputing optimistic state, so a
 * later `rollback()` leaves its optimistic row in view. A persisting
 * optimistic transaction that holds the commit rejects with the sync
 * source's error.
 *
 * Three parts decide the result. **The open transaction** holds the
 * source's writes until `commit()`. **The refused write** is a write whose
 * row the write cannot read. **The hold** is a persisting optimistic
 * transaction: it keeps each committed sync transaction until it settles.
 *
 * For every history of readable sync writes, refused writes, commits and
 * optimistic transactions on one row, each refused write throws its read's
 * error. Every other call then behaves as if the refused write never
 * happened. A write returns, and a commit returns `true`, or a receipt
 * that resolves once the hold settles. The optimistic transaction's
 * calls return, and a persisted one resolves. The rows, and a subscriber's
 * view built from the change events it receives, equal the readable
 * writes folded in commit order under the optimistic row. The source reads
 * the metadata of the readable writes only, and the Collection stays
 * `ready`. The earlier writes of the open transaction stay in it, as they
 * do after a duplicate-key insert. Decision by Kyle Mathews (GitHub
 * KyleAMathews), 2026-12-11: a bug in a sync source that is cheap to
 * detect throws, and a top-level field that throws in `write` is cheap to
 * detect, so the write throws and holds nothing. A caller that sees the
 * law break gets a commit that throws, a row that changed with no event,
 * or an optimistic row that a rollback does not remove.
 *
 * The model folds the plan. Rows and metadata are key maps. A commit
 * applies the open transaction's readable writes, or queues them behind
 * the hold, and a refused write changes nothing. An insert or update sets
 * the row and the metadata it carries, and a delete removes both. The
 * optimistic row of key 0 shows over the synced row until a rollback, or
 * until the hold settles. The driver uses the public Collection and a
 * manual optimistic transaction whose mutation function waits on a promise
 * that the history releases. After each step it records the call's
 * outcome, the rows, a subscriber's view, the status, and what the
 * source's `metadata.row.get` returns for each key.
 *
 * Limits: one Collection in the default partial row update mode, keys 0 to
 * 4, at most twelve steps and one optimistic transaction at a time, on key
 * 0, which no sync write deletes. Synced ranks are 0 to 9 and optimistic
 * ranks 10 to 19, so each optimistic update holds a mutation. The refused
 * value is an update whose top-level `rank` getter throws. A full-mode update or an insert reads no
 * field in `write`; a nested field that throws is not read by `write`,
 * whose merge copies top-level fields, and throws only where an index, the
 * row comparison or a subscriber reads it, at commit or later; and a value
 * that changes after `write` returns. Each is outside this law,
 * by the same decision: core does nothing for them, and the adapter
 * conformance law that every written row can be read in full judges the
 * source instead. A truncate, a nested `begin()`, a reload and a hydration
 * seed are not generated.
 */
type RefusalStep =
  | {
      kind: `write`
      op: `insert` | `update` | `delete`
      key: number
      rank: number
    }
  | { kind: `refuse`; key: number; metadata: boolean }
  | { kind: `commit` }
  | { kind: `mutate`; rank: number }
  | { kind: `rollback` | `persist` | `release` }
type RefusalHistory = {
  // Key 0 always holds a row; keys 1 to 4 may start empty.
  initial: [number, number | null, number | null, number | null, number | null]
  steps: Array<RefusalStep>
}
type RefusalPlan = {
  initial: Array<[number, number]>
  steps: Array<RefusalStep>
}
type RefusalWrite = {
  op: `insert` | `update` | `delete`
  key: number
  rank: number
  step: number
}
type RefusalObservation = {
  outcome: unknown
  rows: Array<[number, number]>
  view: Array<[number, number]>
  status: string
  metadata: Array<[number, unknown]>
}

const refusalStates = {
  earlier: `a refused write's transaction commits an earlier readable write`,
  retried: `a refused write is retried readable in its open transaction`,
  rollback: `an optimistic rollback follows a refused write's commit`,
  held: `a persisting optimistic transaction holds a refused write's commit`,
  absent: `a refused write names a key that no row holds`,
  metadata: `a refused write carries metadata`,
} as const
const refusalLaw = `a refused sync write holds nothing`
const refusedError = (key: number) => `row ${key} cannot be read`

/** Apply readable writes to rows and metadata, in order. */
function foldRefusalWrites(
  rows: Map<number, number>,
  metadata: Map<number, unknown>,
  writes: ReadonlyArray<RefusalWrite>,
): void {
  for (const { op, key, rank, step } of writes) {
    if (op === `delete`) {
      rows.delete(key)
      metadata.delete(key)
    } else {
      rows.set(key, rank)
      metadata.set(key, { step })
    }
  }
}

/**
 * Legality, folded over the session the source sees: the applied rows, the
 * held commits and the open transaction. An insert of a key that the session
 * holds becomes an update, and an update of a key it does not hold an
 * insert, so no write is a duplicate. A delete needs a row, and key 0 is
 * never deleted. Each optimistic step needs the phase before it, and a
 * commit an open transaction. The plan then settles the hold, rolls back an
 * open optimistic transaction and commits an open sync transaction, so the
 * last step's rows are the whole fold.
 */
function resolveRefusal(history: ReadonlyHistory<RefusalHistory>): RefusalPlan {
  const initial = history.initial.flatMap(
    (rank, key): Array<[number, number]> =>
      rank === null ? [] : [[key, rank]],
  )
  const session = new Set(initial.map(([key]) => key))
  let open = false
  let phase: `none` | `open` | `persisting` = `none`
  const steps: Array<RefusalStep> = []
  for (const step of history.steps) {
    if (step.kind === `write`) {
      if (step.op === `delete` && (step.key === 0 || !session.has(step.key)))
        continue
      const op =
        step.op === `delete`
          ? `delete`
          : session.has(step.key)
            ? `update`
            : `insert`
      if (op === `delete`) session.delete(step.key)
      else session.add(step.key)
      open = true
      steps.push({ ...step, op })
    } else if (step.kind === `refuse`) {
      open = true
      steps.push({ ...step })
    } else if (step.kind === `commit`) {
      if (!open) continue
      open = false
      steps.push({ ...step })
    } else if (step.kind === `mutate`) {
      if (phase !== `none`) continue
      phase = `open`
      steps.push({ ...step })
    } else if (step.kind === `release`) {
      if (phase !== `persisting`) continue
      phase = `none`
      steps.push({ ...step })
    } else {
      if (phase !== `open`) continue
      phase = step.kind === `persist` ? `persisting` : `none`
      steps.push({ ...step })
    }
  }
  if (phase === `persisting`) steps.push({ kind: `release` })
  if (phase === `open`) steps.push({ kind: `rollback` })
  if (open) steps.push({ kind: `commit` })
  return { initial, steps }
}

/** What each step owes: its outcome and the rows, view and metadata after it. */
function owedRefusal(plan: RefusalPlan) {
  const rows = new Map(plan.initial)
  const metadata = new Map<number, unknown>()
  const held: Array<Array<RefusalWrite>> = []
  let open: Array<RefusalWrite> = []
  // Each refused write since the open transaction began, by key.
  let refusedInOpen = new Set<number>()
  let optimistic: { phase: `open` | `persisting`; rank: number } | undefined
  const states = new Set<string>()
  let committedRefusal = false
  const steps = plan.steps.map((step, at): RefusalObservation => {
    let outcome: unknown = `returned`
    // The session: applied rows, then the held commits, then the open writes.
    const sessionRows = () => {
      const view = new Map(rows)
      for (const writes of held) foldRefusalWrites(view, new Map(), writes)
      foldRefusalWrites(view, new Map(), open)
      return view
    }
    if (step.kind === `write`) {
      if (refusedInOpen.has(step.key)) states.add(refusalStates.retried)
      open.push({ ...step, step: at })
    } else if (step.kind === `refuse`) {
      outcome = `threw ${refusedError(step.key)}`
      if (!sessionRows().has(step.key)) states.add(refusalStates.absent)
      if (step.metadata) states.add(refusalStates.metadata)
      if (open.length > 0) states.add(refusalStates.earlier)
      refusedInOpen.add(step.key)
    } else if (step.kind === `commit`) {
      if (refusedInOpen.size > 0) committedRefusal = true
      if (optimistic?.phase === `persisting`) {
        if (refusedInOpen.size > 0) states.add(refusalStates.held)
        held.push(open)
        outcome = `held`
      } else {
        foldRefusalWrites(rows, metadata, open)
        outcome = `true`
      }
      open = []
      refusedInOpen = new Set()
    } else if (step.kind === `mutate`) {
      optimistic = { phase: `open`, rank: step.rank }
    } else if (step.kind === `rollback`) {
      if (committedRefusal) states.add(refusalStates.rollback)
      optimistic = undefined
    } else if (step.kind === `persist`) {
      optimistic = { phase: `persisting`, rank: optimistic!.rank }
    } else {
      outcome = {
        transaction: `persisted`,
        // SyncAppliedReceipt is `true | Promise<void>`: a held receipt
        // resolves, with no value, once its writes are visible.
        receipts: held.map(() => `resolved`),
      }
      for (const writes of held) foldRefusalWrites(rows, metadata, writes)
      held.length = 0
      optimistic = undefined
    }
    // A step's earlier states hold only while their refused writes stay
    // refused: the earlier-write state needs a commit, so it is checked at
    // the end.
    const visible = new Map(rows)
    if (optimistic) visible.set(0, optimistic.rank)
    const sessionMetadata = new Map(metadata)
    for (const writes of [...held, open])
      foldRefusalWrites(new Map(), sessionMetadata, writes)
    const sorted = [...visible].sort(([left], [right]) => left - right)
    return {
      outcome,
      rows: sorted,
      view: sorted,
      status: `ready`,
      metadata: [...sessionMetadata].sort(([left], [right]) => left - right),
    }
  })
  return { steps, states: [...states] }
}

/**
 * The production path is the public Collection after preload fulfills, with
 * a subscriber that includes the initial state. Each write or refused write
 * begins a sync transaction when none is open. A refused value is a plain
 * object whose own enumerable `rank` getter throws that key's error.
 */
async function driveRefusal(
  plan: RefusalPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type RefusalRow = { id: number; rank: number }
  let source!: Parameters<SyncConfig<RefusalRow, number>[`sync`]>[0]
  const collection = createCollection<RefusalRow, number>({
    getKey: (row) => row.id,
    sync: {
      sync: (controls) => {
        source = controls
        controls.begin()
        for (const [id, rank] of plan.initial)
          controls.write({ type: `insert`, value: { id, rank } })
        controls.commit()
        controls.markReady()
      },
    },
  })
  await collection.preload()
  const view = new Map<number, number>()
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) view.delete(change.key)
        else view.set(change.key, change.value.rank)
      }
    },
    { includeInitialState: true },
  )
  let open = false
  let optimistic: Transaction | undefined
  let release: (() => void) | undefined
  let persisted: Promise<string> | undefined
  // Each held receipt's settlement, recorded as it arrives.
  let receipts: Array<string> = []
  // The error object that the current refused write's getter throws. A
  // refused write owes that object; a copy with the same message is recorded
  // apart from it.
  let refusal: Error | undefined
  const begin = () => {
    if (!open) source.begin()
    open = true
  }
  const message = (error: unknown) =>
    error instanceof Error ? error.message : String(error)
  const perform = async (step: RefusalStep, at: number): Promise<unknown> => {
    switch (step.kind) {
      case `write`:
        begin()
        if (step.op === `delete`)
          source.write({ type: `delete`, key: step.key })
        else
          source.write({
            type: step.op,
            value: { id: step.key, rank: step.rank },
            metadata: { step: at },
          })
        return `returned`
      case `refuse`: {
        begin()
        const error = new Error(refusedError(step.key))
        refusal = error
        const value = Object.defineProperty({ id: step.key }, `rank`, {
          enumerable: true,
          get(): number {
            throw error
          },
        }) as RefusalRow
        source.write({
          type: `update`,
          value,
          ...(step.metadata ? { metadata: { refused: at } } : {}),
        })
        return `returned`
      }
      case `commit`: {
        open = false
        const receipt = source.commit()
        if (receipt === true) return `true`
        if (!(receipt instanceof Promise)) return String(receipt)
        const slot = receipts.length
        receipts.push(`pending`)
        void receipt.then(
          () => (receipts[slot] = `resolved`),
          (error: unknown) => (receipts[slot] = `rejected ${message(error)}`),
        )
        return `held`
      }
      case `mutate`:
        optimistic = createTransaction({
          autoCommit: false,
          mutationFn: () =>
            new Promise<void>((resolve) => {
              release = resolve
            }),
        })
        optimistic.mutate(() =>
          collection.update(0, (draft) => {
            draft.rank = step.rank
          }),
        )
        return `returned`
      case `rollback`:
        optimistic!.rollback()
        optimistic = undefined
        return `returned`
      case `persist`:
        persisted = optimistic!.commit().then(
          () => `persisted`,
          (error: unknown) => `rejected ${message(error)}`,
        )
        return `returned`
      case `release`: {
        // The mutation function starts once commit runs it, after the
        // current turn. A transaction whose update changed nothing holds no
        // mutation, runs none and is already complete.
        await new Promise((resolve) => setTimeout(resolve, 0))
        release?.()
        const transaction = await persisted!
        // Held receipts settle as the held commits apply, in the same turn.
        await new Promise((resolve) => setTimeout(resolve, 0))
        const settled = { transaction, receipts }
        optimistic = undefined
        release = undefined
        receipts = []
        return settled
      }
    }
  }
  try {
    for (const [at, step] of plan.steps.entries()) {
      let outcome: unknown
      try {
        outcome = await perform(step, at)
      } catch (error) {
        outcome =
          step.kind === `refuse` && error !== refusal
            ? `threw a copy of ${message(error)}`
            : `threw ${message(error)}`
      }
      const sorted = (entries: Iterable<[number, number]>) =>
        [...entries].sort(([left], [right]) => left - right)
      observe(`step ${at}`, {
        outcome,
        rows: sorted(
          [...collection.state].map(([key, row]): [number, number] => [
            key,
            row.rank,
          ]),
        ),
        view: sorted(view),
        status: collection.status,
        metadata: [0, 1, 2, 3, 4].flatMap((key): Array<[number, unknown]> => {
          const value = source.metadata?.row.get(key)
          return value === undefined ? [] : [[key, value]]
        }),
      } satisfies RefusalObservation)
    }
  } finally {
    subscription.unsubscribe()
    if (optimistic?.state === `pending`) optimistic.rollback()
    release?.()
    await collection.cleanup()
  }
}

function checkRefusal(
  plan: RefusalPlan,
  trace: ReadonlyArray<Observation>,
  owed: ReturnType<typeof owedRefusal>,
): Verdict {
  for (const [at, expected] of owed.steps.entries()) {
    const checkpoint = `step ${at}`
    const verdict = differs(
      checkpoint,
      refusalLaw,
      trace.find((entry) => entry.checkpoint === checkpoint)?.value,
      expected,
      `after ${plan.steps[at]!.kind}`,
    )
    if (verdict) return verdict
  }
  return pass
}

const refusalRank = fc.integer({ min: 0, max: 9 })
const refusalKey = fc.integer({ min: 0, max: 4 })
const refusalStep: fc.Arbitrary<RefusalStep> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant(`write` as const),
      op: fc.constantFrom(
        `insert` as const,
        `update` as const,
        `delete` as const,
      ),
      key: refusalKey,
      rank: refusalRank,
    }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`refuse` as const),
      key: refusalKey,
      metadata: fc.boolean(),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ kind: fc.constant(`commit` as const) }), weight: 3 },
  {
    // Above every synced rank, so the optimistic update always changes the
    // row and holds a mutation.
    arbitrary: fc.record({
      kind: fc.constant(`mutate` as const),
      rank: fc.integer({ min: 10, max: 19 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constantFrom(
        `rollback` as const,
        `persist` as const,
        `release` as const,
      ),
    }),
    weight: 2,
  },
)
const refusalHistory: fc.Arbitrary<RefusalHistory> = fc.record({
  initial: fc.tuple(
    refusalRank,
    fc.option(refusalRank),
    fc.option(refusalRank),
    fc.option(refusalRank),
    fc.option(refusalRank),
  ),
  steps: fc.array(refusalStep, { maxLength: 12 }),
})

// Each construction puts its prefix before the generated steps, where no
// transaction is open, and keeps the steps within the arbitrary's twelve.
const refusalPrefix =
  (prefix: ReadonlyArray<RefusalStep>, absent?: number) =>
  (base: RefusalHistory): RefusalHistory => ({
    initial:
      absent === undefined
        ? base.initial
        : (base.initial.map((rank, key) =>
            key === absent ? null : rank,
          ) as RefusalHistory[`initial`]),
    steps: [...prefix, ...base.steps].slice(0, 12),
  })

oracleProperty<RefusalHistory, ReturnType<typeof owedRefusal>, RefusalPlan>({
  id: `db-client-hydration.refused-sync-write`,
  law: {
    statement: `For every history of readable sync writes, refused writes (a partial update whose top-level field throws), commits and optimistic transactions, each refused write throws its read's error and every other call behaves as if it never happened: each write returns, each commit returns true or a receipt that resolves once a persisting optimistic transaction settles, the optimistic calls return and a persisted one resolves, the rows and a subscriber's view equal the readable writes folded in commit order under the optimistic row, the source reads the metadata of the readable writes only, and the Collection stays ready.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-11: "for weird errors that are bugs in sync sources we should either do nothing in core & just enforce proper behavior using the adapter conformance oracles or if it's cheap to detect, throw errors"; a top-level field that throws in write is cheap to detect, so write throws and holds nothing, and the open transaction's earlier writes stay, as after a duplicate-key insert. SyncAppliedReceipt in src/types.ts (true | Promise<void>; the commit's JSDoc: true when its writes are visible, or a receipt that resolves when they become visible, while an optimistic transaction is persisting once that transaction settles). Transaction.rollback() and a persisting transaction's hold of sync commits in src/transactions.ts.`,
    limits: `One Collection in partial row update mode, keys 0 to 4, at most twelve generated steps and one optimistic transaction at a time, on key 0, which no sync write deletes; synced ranks 0 to 9 and optimistic ranks 10 to 19, so each optimistic update holds a mutation. The refused value is an update whose top-level rank getter throws. A full-mode update or an insert whose field throws, a nested field that throws, a value that changes after write returns, a truncate, a nested begin, a reload and a hydration seed are not generated.`,
  },
  owns: [`src/collection/sync.ts#write`],
  histories: {
    arbitrary: refusalHistory,
    runs: 50,
    fixedSeeds: [24910003],
    states: Object.values(refusalStates),
    constructed: [
      {
        name: `a refused write commits with an earlier readable write`,
        enters: [refusalStates.earlier],
        build: refusalPrefix([
          { kind: `write`, op: `update`, key: 1, rank: 7 },
          { kind: `refuse`, key: 1, metadata: false },
          { kind: `commit` },
        ]),
      },
      {
        name: `a refused write is retried in its open transaction`,
        enters: [refusalStates.retried],
        build: refusalPrefix([
          { kind: `refuse`, key: 2, metadata: false },
          { kind: `write`, op: `update`, key: 2, rank: 5 },
          { kind: `commit` },
        ]),
      },
      {
        name: `an optimistic rollback follows a refused write's commit`,
        enters: [refusalStates.earlier, refusalStates.rollback],
        build: refusalPrefix([
          { kind: `mutate`, rank: 18 },
          { kind: `write`, op: `update`, key: 0, rank: 3 },
          { kind: `refuse`, key: 0, metadata: false },
          { kind: `commit` },
          { kind: `rollback` },
        ]),
      },
      {
        name: `a persisting optimistic transaction holds a refused write's commit`,
        enters: [refusalStates.earlier, refusalStates.held],
        build: refusalPrefix([
          { kind: `mutate`, rank: 18 },
          { kind: `persist` },
          { kind: `write`, op: `update`, key: 1, rank: 6 },
          { kind: `refuse`, key: 1, metadata: false },
          { kind: `commit` },
          { kind: `release` },
        ]),
      },
      {
        name: `a refused write of an absent key carries metadata`,
        enters: [refusalStates.absent, refusalStates.metadata],
        build: refusalPrefix(
          [{ kind: `refuse`, key: 4, metadata: true }, { kind: `commit` }],
          4,
        ),
      },
    ],
  },
  resolve: resolveRefusal,
  model: owedRefusal,
  // A state counts only when each refused write did throw.
  reached: (plan, trace, owed) =>
    plan.steps.every(
      (step, at) =>
        step.kind !== `refuse` ||
        String(
          (
            trace.find(({ checkpoint }) => checkpoint === `step ${at}`)
              ?.value as RefusalObservation | undefined
          )?.outcome,
        ).startsWith(`threw`),
    )
      ? owed.states
      : [],
  driver: driveRefusal,
  check: checkRefusal,
  calibrations: [
    {
      // The same message from a new Error: the source loses its own error.
      name: `a refused write throws a copy of its read's error`,
      law: refusalLaw,
      history: {
        constructed: `a refused write commits with an earlier readable write`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `step 1`
            ? {
                ...entry,
                value: {
                  ...(entry.value as RefusalObservation),
                  outcome: `threw a copy of ${refusedError(1)}`,
                },
              }
            : entry,
        ),
    },
    {
      name: `the commit of a refused write's transaction throws`,
      law: refusalLaw,
      history: {
        constructed: `a refused write commits with an earlier readable write`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `step 2`
            ? {
                ...entry,
                value: {
                  ...(entry.value as RefusalObservation),
                  outcome: `threw ${refusedError(1)}`,
                },
              }
            : entry,
        ),
    },
    {
      name: `the earlier readable write changes the row without an event`,
      law: refusalLaw,
      history: {
        constructed: `a refused write commits with an earlier readable write`,
      },
      corrupt: (trace, plan) =>
        trace.map((entry) =>
          entry.checkpoint === `step 2`
            ? {
                ...entry,
                value: {
                  ...(entry.value as RefusalObservation),
                  view: (entry.value as RefusalObservation).view.map(
                    ([key, rank]): [number, number] =>
                      key === 1
                        ? [key, plan.initial.find(([k]) => k === 1)?.[1] ?? 0]
                        : [key, rank],
                  ),
                },
              }
            : entry,
        ),
    },
    {
      name: `the open transaction holds the refused write as a readable one`,
      law: refusalLaw,
      history: {
        constructed: `a refused write of an absent key carries metadata`,
      },
      driver: (plan, observe) =>
        driveRefusal(
          {
            ...plan,
            steps: plan.steps.map((step) =>
              step.kind === `refuse`
                ? { kind: `write`, op: `insert`, key: step.key, rank: 9 }
                : step,
            ),
          },
          observe,
        ),
    },
  ],
})
