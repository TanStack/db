import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import {
  DbClient,
  DuplicateKeySyncError,
  InvalidKeyError,
  SyncRowReusedWithoutPreviousValueError,
  collectionOptions,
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
  newKey,
  referenceRows,
  target,
} from './db-client-hydration-authority-model-oracle.js'
import type { Collection, SyncConfig } from '../src'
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

/**
 * # Can a hydration seed supersede applied adapter work?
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

/**
 * A source truncate closes keys to later seeds only while it survives. A
 * public `truncate` listener can clean up the Collection, which ends the sync
 * run with its rows, its source writes and that truncate, and then hydrate in
 * the same callback. The glossary judges a seed when it arrives, against the
 * surviving source writes: after cleanup none survives, so the seed supplies
 * every object, exactly as the same chunk does after the commit returns. A
 * truncate that applies and survives still closes every key, whether its own
 * listener or a later caller delivers the seed.
 */
const retiredTruncateEndings = [`applied`, `cleanup`] as const
const retiredTruncateSeedCuts = [`truncate callback`, `after commit`] as const
type RetiredTruncate = {
  ending: (typeof retiredTruncateEndings)[number]
  seedAt: (typeof retiredTruncateSeedCuts)[number]
  value: number
}
const retiredTruncateState = ({
  ending,
  seedAt,
}: Omit<RetiredTruncate, `value`>) => `${ending} truncate, seed at ${seedAt}`
const retiredTruncateCases = retiredTruncateEndings.flatMap((ending) =>
  retiredTruncateSeedCuts.map((seedAt) => ({ ending, seedAt })),
)
const retiredTruncateLaw = `only a surviving source truncate closes keys to a seed`

oracleProperty<
  RetiredTruncate,
  ReadonlyArray<ObservedRow>,
  { history: RetiredTruncate; seeds: ReadonlyArray<SeedRow> }
>({
  id: `db-client-hydration.retired-truncate-authority`,
  law: {
    statement: `A seed that arrives after cleanup has retired a source truncate supplies every object, whether it arrives inside that truncate's public callback or after the commit returns. A surviving truncate still closes every key at both cuts.`,
    authority: `The glossary's hydration seed entry (judged when it arrives, against surviving source writes), sync metadata session decision D5, and the glossary's cleanup law: cleanup ends the current sync run.`,
    limits: `One source-written key and one unseen key, one source truncate, cleanup from its public truncate listener or none, and one seed chunk inside that listener or after the commit returns. No persisted wrapper, schema reset or kept seed keys.`,
  },
  owns: [
    `src/client.ts#createAdapterAuthorityLookups`,
    `src/collection/state.ts#CollectionStateManager.cleanup`,
  ],
  histories: {
    arbitrary: fc.record({
      ending: fc.constantFrom(...retiredTruncateEndings),
      seedAt: fc.constantFrom(...retiredTruncateSeedCuts),
      value: fc.integer({ min: -20, max: 20 }),
    }),
    fixedSeeds: [2_220_053],
    runs: 8,
    states: retiredTruncateCases.map(retiredTruncateState),
    constructed: retiredTruncateCases.map((entry) => ({
      name: retiredTruncateState(entry),
      enters: [retiredTruncateState(entry)],
      build: ({ value }) => ({ ...entry, value }),
    })),
  },
  resolve: (history) => ({
    history,
    seeds: [target, newKey].map((id) => ({
      value: { id, name: `seed-${history.value}` },
      metadata: { source: `seed-${history.value}` },
    })),
  }),
  // Cleanup ends the sync run: neither its source write nor its truncate
  // survives, so the fold starts from the seed alone.
  model: ({ history, seeds }) =>
    referenceRows(
      [],
      history.ending === `cleanup`
        ? [{ kind: `hydrate`, rows: seeds }]
        : [
            adapterAction(`insert`),
            { kind: `adapter`, op: `truncate` },
            { kind: `hydrate`, rows: seeds },
          ],
      `partial`,
    ).map((entry) => ({ ...entry, row: rowData(entry.row) })),
  driver: async ({ history, seeds }, observe) => {
    let sync!: SyncActions
    const client = new DbClient()
    const descriptor = collectionOptions<Row, string>({
      id: `retired-truncate-authority`,
      getKey: (row) => row.id,
      sync: {
        sync: (actions) => {
          sync = actions
          actions.markReady()
        },
      },
    })
    const collection = client.collection(descriptor, {})
    const seed = () =>
      client.applyCollectionChunk({
        collectionId: descriptor.id,
        rows: seeds.map(({ value, metadata }) => ({
          key: value.id,
          value,
          metadata,
        })),
      })
    let cleanup: Promise<void> | undefined
    // Set by the truncate listener, which control-flow narrowing does not see.
    let entered = false as boolean
    try {
      await collection.preload()
      await applyAdapterAction(sync, adapterAction(`insert`))
      const stop = collection.on(`truncate`, () => {
        if (entered) return
        entered = true
        if (history.ending === `cleanup`) cleanup = collection.cleanup()
        if (history.seedAt === `truncate callback`) seed()
      })
      let receipt: ReturnType<SyncActions[`commit`]> | undefined
      try {
        receipt = applyAdapterAction(sync, {
          kind: `adapter`,
          op: `truncate`,
        })
      } finally {
        stop()
      }
      if (history.seedAt === `after commit`) seed()
      // Cleanup may reject the retired truncate's receipt.
      await Promise.resolve(receipt).catch(() => undefined)
      await cleanup
      // A cleaned-up Collection restarts on demand; a new run writes nothing.
      await collection.preload()
      if (entered) observe(`reached history`, retiredTruncateState(history))
      observe(`settled rows`, dehydratedRows(client, descriptor.id))
    } finally {
      await client.cleanup()
    }
  },
  check: (_plan, trace, expected) => {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `settled rows`,
    )?.value
    if (actual === undefined)
      return violation(
        `settled rows`,
        `the truncate never entered its public callback`,
        retiredTruncateLaw,
      )
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `settled rows`,
          `a seed was judged against a truncate that did not survive`,
          retiredTruncateLaw,
          { actual, expected },
        )
  },
  reached: (_plan, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reached history` ? [value as string] : [],
    ),
  calibrations: [
    {
      name: `rejects a surviving truncate that lets a seed through`,
      law: retiredTruncateLaw,
      history: { constructed: `applied truncate, seed at after commit` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled rows`
            ? {
                ...entry,
                value: [
                  {
                    id: newKey,
                    row: { id: newKey, name: `seed-0`, seeded: undefined },
                    metadata: { source: `seed-0` },
                  },
                ],
              }
            : entry,
        ),
    },
  ],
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
