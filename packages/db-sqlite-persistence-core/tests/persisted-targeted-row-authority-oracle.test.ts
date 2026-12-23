/**
 * This oracle owns what a persisted receiver publishes for a targeted peer
 * notice, checked on the Collection's rows around a local hold and on the
 * storage reads that the notice starts. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`.
 *
 * ```ts
 * peer targeted notice for a row accepted while collection.insert(other) persists, hint differs // → the complete durable row, after that insert settles
 * the same notice, hint equal to the accepted row                                               // → no new row read
 * peer targeted notice with a patch of an unseen row, while its page is loaded                  // → the row enters with every durable field
 * peer targeted notice for an unseen row, after its page was unloaded                           // → the row stays unobserved; no read starts
 * peer contiguous notice with only named deletes, the next adapter read held                    // → the deletes publish before that read
 * ```
 *
 * Two oracles follow, each with its own comment: targeted notices for held or
 * unseen rows, and delete-only notices up to the targeted capacity against a
 * full reload, which publishes its durable rows only after the held read. The
 * driver runs a real `createCollection(persistedCollectionOptions(...))` with
 * a recording adapter and a coordinator harness that emits the peer notice,
 * and observes `collection.base` and the adapter's read counts.
 */
import { fc } from '@fast-check/vitest'
import { createCollection, whenSyncAccepted } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property'
import {
  createCoordinatorHarness,
  createEventGate,
  createRecordingAdapter,
  flushAsyncWork,
} from './persisted-support'
import type { Todo, TodoSyncParams } from './persisted-support'

// Retired demand still validates accepted rows. A peer notice can identify
// one that a core hold keeps from readers. A differing hint owes a durable
// read. An equal hint needs no row read. For a row that the receiver has
// never accepted, only active demand can cause it to read the durable value.
const targetNoticeStates = [
  `different held hint`,
  `equal held hint`,
  `unseen row with demand`,
  `unseen row after retirement`,
  `complete eager insert`,
] as const
type TargetNotice = {
  state: (typeof targetNoticeStates)[number]
  value: number
}
const heldTargetLaw = `a targeted peer notice validates the accepted row behind a hold`
const heldTargetWorkLaw = `a targeted notice reads rows only where owed and does not repeat its read without a moved certificate`
// The storage read sequence is an implementation choice (maintainer
// decision 2026-12-17). The model owes a bound, not a sequence: the reads
// that the earlier law owed (a row-bearing read, a resume snapshot with rows
// or a subset page, and a collection metadata read) plus at most one extra
// metadata-only certificate read per attempt. A state that owes no rows
// reads none. No durable write lands during these reads, so no certificate
// moves and the notice has one attempt.
type TargetReads = {
  rowSnapshots: number
  metadataSnapshots: number
  pages: number
  metadata: number
}
type TargetReadBound = { rowsOwed: boolean; metadataOwed: boolean }
type TargetRow = { id: string; title: string; detail: string }
type HeldTargetExpected = {
  beforeRelease: TargetRow | undefined
  afterRelease: TargetRow | undefined
  reads: TargetReadBound
}
const targetReadBoundExcess = (
  reads: TargetReads,
  { rowsOwed, metadataOwed }: TargetReadBound,
): string | undefined => {
  const attempts = 1
  const owedPerAttempt = Number(rowsOwed) + Number(metadataOwed)
  const rowReads = reads.rowSnapshots + reads.pages
  const storageReads = rowReads + reads.metadataSnapshots + reads.metadata
  if (!rowsOwed && rowReads > 0)
    return `the notice read rows where none are owed`
  if (rowsOwed && rowReads === 0) return `the notice did not read its owed rows`
  if (
    rowReads > attempts * Number(rowsOwed) ||
    storageReads > attempts * (owedPerAttempt + 1)
  )
    return `the notice repeated its read without a moved certificate`
  return undefined
}

oracleProperty<TargetNotice, HeldTargetExpected>({
  id: `persistence.targeted-notice-for-held-row`,
  law: {
    statement: `A targeted notice whose row differs from a held accepted row must publish the complete durable row after the hold ends, after at least one durable row read. An equal hint reads no rows. An unseen row can enter active demand with every durable field even if its notice names only a patch. Retired demand leaves unseen rows unobserved and reads no rows for them. An eager receiver with a complete baseline can apply a contiguous, complete insert without a row read. A read attempt makes at most the reads it owes plus one metadata-only certificate read, and without a moved certificate the notice does not repeat its read.`,
    authority: `Sync metadata session decisions D11, D15, and D18. The persisted row is the authority for the complete effect of a targeted hint. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: the storage read sequence is an implementation choice and read counts are not a public guarantee; the oracle checks only that no rows are read where none are owed and that a reload repeats at most once per moved certificate.`,
    limits: `One eager or on-demand receiver with an unbounded request and one contiguous peer notice. The held cases queue one source insert behind a local edit. The unseen row cases exercise active or retired demand and a sparse update hint. No durable write lands during a read, so no history moves a certificate. The read bound does not distinguish which kind of row-bearing or metadata-only read the receiver uses.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...targetNoticeStates),
      value: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2_220_075],
    states: targetNoticeStates,
    constructed: targetNoticeStates.map((state) => ({
      name: state,
      enters: [state],
      build: (history) => ({ ...history, state }),
    })),
  },
  model: ({ state, value }) => {
    const admitted = state === `unseen row with demand`
    const row =
      state === `unseen row after retirement`
        ? undefined
        : {
            id: `target`,
            title:
              state === `equal held hint` ? `Source ${value}` : `Peer ${value}`,
            detail: `Detail ${value}`,
          }
    return {
      beforeRelease:
        admitted || state === `complete eager insert` ? row : undefined,
      afterRelease: row,
      // A differing held hint owes a durable row read, and active demand
      // owes a page read of the unseen row and its collection metadata. No
      // other state owes a read.
      reads: {
        rowsOwed: state === `different held hint` || admitted,
        metadataOwed: admitted,
      },
    }
  },
  driver: async ({ state, value }, observe) => {
    const eager = state === `complete eager insert`
    const id = `held-target-${value}`
    const row = {
      id: `target`,
      title: `Source ${value}`,
      detail: `Detail ${value}`,
    }
    const held = state === `equal held hint` || state === `different held hint`
    const adapter = createRecordingAdapter()
    const coordinator = createCoordinatorHarness()
    const persist = coordinator.requestApplyCommittedTx
    coordinator.requestApplyCommittedTx = async (id, tx, scoped) => {
      await (scoped ?? adapter).applyCommittedTx(
        { kind: `eager`, collectionId: id },
        tx,
      )
      return persist(id, tx, scoped)
    }
    const release = createEventGate()
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        syncMode: eager ? `eager` : `on-demand`,
        sync: {
          sync: (controls) => {
            source = controls
            source.markReady()
          },
        },
        onInsert: () => release.promise,
        persistence: { adapter, coordinator },
      }),
    )
    try {
      const demand = {}
      collection.startSyncImmediate()
      if (eager) {
        await collection.stateWhenReady()
      } else {
        await collection._sync.loadSubset(demand)
        if (state !== `unseen row with demand`)
          collection._sync.unloadSubset(demand)
      }

      const hold = held
        ? collection.insert({ id: `hold`, title: `Unrelated edit` })
        : undefined
      if (hold) {
        source.begin()
        source.write({ type: `insert`, value: row })
        await whenSyncAccepted(source.commit())
      }
      const wasUnpublished =
        adapter.rows.has(row.id) === held && !collection.base.has(row.id)
      const counts = () => ({
        rowSnapshots: adapter.loadResumeSnapshotCalls.filter(
          ({ includeRows }) => includeRows !== false,
        ).length,
        metadataSnapshots: adapter.loadResumeSnapshotCalls.filter(
          ({ includeRows }) => includeRows === false,
        ).length,
        pages: adapter.loadSubsetCalls.length,
        metadata: adapter.loadCollectionMetadataCalls.length,
      })
      const before = counts()
      const durable =
        state === `equal held hint` ? row : { ...row, title: `Peer ${value}` }
      const hinted =
        held || eager ? durable : { id: durable.id, title: durable.title }
      adapter.rows.set(row.id, durable)
      const last = adapter.applyCommittedTxCalls.at(-1)?.tx
      coordinator.emit(
        {
          type: `tx:committed`,
          term: last?.term ?? 1,
          seq: (last?.seq ?? 0) + 1,
          latestRowVersion: (last?.rowVersion ?? 0) + 1,
          txId: `peer-held-target`,
          requiresFullReload: false,
          changedRows: [{ key: row.id, value: hinted }],
          deletedKeys: [],
          rowMetadataMutations: [],
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      const beforeRelease = collection.base.get(row.id)
      const after = counts()
      release.resolve()
      await hold?.when(`settled`)
      observe(`held target result`, {
        beforeRelease,
        afterRelease: collection.base.get(row.id),
      })
      observe(`held target reads`, {
        rowSnapshots: after.rowSnapshots - before.rowSnapshots,
        metadataSnapshots: after.metadataSnapshots - before.metadataSnapshots,
        pages: after.pages - before.pages,
        metadata: after.metadata - before.metadata,
      })
      if (wasUnpublished) observe(`held target route`, state)
    } finally {
      release.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `held target route` ? [value as string] : [],
    ),
  check: (_, trace, { reads: bound, ...rows }) => {
    const reads = trace.find(
      ({ checkpoint }) => checkpoint === `held target reads`,
    )?.value as TargetReads | undefined
    const excess = reads
      ? targetReadBoundExcess(reads, bound)
      : `the notice reads were not observed`
    return (
      differs(
        `held target result`,
        heldTargetLaw,
        trace.find(({ checkpoint }) => checkpoint === `held target result`)
          ?.value,
        rows,
      ) ??
      (excess === undefined
        ? undefined
        : violation(`held target reads`, excess, heldTargetWorkLaw, {
            actual: reads,
            expected: bound,
          })) ??
      pass
    )
  },
})

// A complete list of deletes can publish while SQLite's next read is held.
// A full-reload notice carries no such evidence, so it waits for that read.
const deletionEnvelopes = [
  `below the targeted capacity`,
  `at the targeted capacity`,
  `full reload`,
] as const
type DeletionEnvelope = {
  envelope: (typeof deletionEnvelopes)[number]
  rank: number
}
const deletionPublicationLaw = `named deletes do not wait for a redundant read`

oracleProperty<DeletionEnvelope, unknown>({
  id: `persistence.targeted-deletes-at-capacity`,
  law: {
    statement: `An eager receiver publishes a contiguous notice with only named deletes while its next provider read is held. A full reload publishes its durable rows after that read.`,
    authority: `The exact targeted envelope and bounded reload work contracts. The sender uses a targeted envelope for up to 128 deleted keys.`,
    limits: `Eager Collection, one contiguous delete-only or full-reload notice, and controlled storage. All deleted keys were public. The unrelated row stays visible.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromTargetedTxUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      envelope: fc.constantFrom(...deletionEnvelopes),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_081],
    runs: 8,
    states: deletionEnvelopes,
    constructed: deletionEnvelopes.map((envelope) => ({
      name: envelope,
      enters: [envelope],
      build: (history) => ({ ...history, envelope }),
    })),
  },
  model: ({ envelope, rank }) => ({
    beforeRead: {
      namedRow: envelope === `full reload` ? `Row ${rank}` : undefined,
      enteredRead: envelope === `full reload`,
    },
    afterRead: [`Kept ${rank}`],
  }),
  driver: async ({ envelope, rank }, observe) => {
    const id = `targeted-capacity-${rank}`
    const count =
      envelope === `below the targeted capacity`
        ? 127
        : envelope === `at the targeted capacity`
          ? 128
          : 129
    const rows = Array.from({ length: count }, (_, index) => ({
      id: `row-${index}`,
      title: `Row ${rank}`,
    }))
    const adapter = createRecordingAdapter([
      ...rows,
      { id: `kept`, title: `Kept ${rank}` },
    ])
    const coordinator = createCoordinatorHarness()
    const releaseRead = createEventGate()
    let holdRead = false
    let enteredRead = false
    // A full reload reads collection metadata inside its resume snapshot; the
    // standalone loadCollectionMetadata read is no longer called.
    const readSnapshot = adapter.loadResumeSnapshot.bind(adapter)
    adapter.loadResumeSnapshot = async (...args) => {
      if (holdRead) {
        enteredRead = true
        await releaseRead.promise
      }
      return readSnapshot(...args)
    }
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id,
        getKey: (row) => row.id,
        persistence: { adapter, coordinator },
        sync: { sync: ({ markReady }) => markReady() },
      }),
    )
    try {
      await collection.preload()
      for (const row of rows) adapter.rows.delete(row.id)
      holdRead = true
      coordinator.emit(
        {
          type: `tx:committed`,
          term: 1,
          seq: 1,
          latestRowVersion: 1,
          txId: `deletion-envelope`,
          ...(envelope === `full reload`
            ? { requiresFullReload: true }
            : {
                requiresFullReload: false,
                changedRows: [],
                deletedKeys: rows.map(({ id }) => id),
                rowMetadataMutations: [],
              }),
        },
        undefined,
        id,
      )
      await flushAsyncWork()
      const beforeRead = {
        namedRow: collection.base.get(`row-0`)?.title,
        enteredRead,
      }
      holdRead = false
      releaseRead.resolve()
      await flushAsyncWork()
      observe(`delete envelope reached`, envelope)
      observe(`delete envelope result`, {
        beforeRead,
        afterRead: [...collection.base.values()].map(({ title }) => title),
      })
    } finally {
      releaseRead.resolve()
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `delete envelope reached` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `delete envelope result`,
      deletionPublicationLaw,
      trace.find(({ checkpoint }) => checkpoint === `delete envelope result`)
        ?.value,
      expected,
    ) ?? pass,
})
