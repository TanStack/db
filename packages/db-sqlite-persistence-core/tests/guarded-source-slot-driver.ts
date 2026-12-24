/**
 * SQLite/Collection receiving path for guarded-source-slot-oracle.ts. The host
 * supplies a real serialized SQLite driver; this module supplies source input,
 * captures receipts/publications and durable cuts, and computes no verdict.
 */
import { createCollection } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
  persistedCollectionOptions,
} from '../src'
import { guardCollisionState } from './guarded-source-slot-oracle'
import type { SyncConfig } from '@tanstack/db'
import type { PersistedTx, SQLiteDriver } from '../src'
import type {
  GuardCollisionHistory,
  GuardCollisionResult,
  GuardRow,
} from './guarded-source-slot-oracle'

type GuardControls = Parameters<SyncConfig<GuardRow, string>[`sync`]>[0]
export async function recordGuardedSourceSlot(
  history: GuardCollisionHistory,
  driver: SQLiteDriver,
): Promise<GuardCollisionResult> {
  if (history.coordinatorFault)
    return recordMalformedGuardedSourceSlot(history, driver)
  const cleanups: Array<() => unknown> = []
  return retainOracleCleanupObservation<GuardCollisionResult>(async () => {
    const collectionId = `guarded-slot`
    const progressKey = `oracle:guarded-source`
    const leftSent: Array<PersistedTx> = []
    const rightSent: Array<PersistedTx> = []
    const adapterFor = (sent: Array<PersistedTx>) => {
      const adapter = new SQLiteCorePersistenceAdapter({
        driver,
      })
      const apply = adapter.applyCommittedTx.bind(adapter)
      adapter.applyCommittedTx = async (target, tx) => {
        sent.push(structuredClone(tx))
        await apply(target, tx)
      }
      return adapter
    }
    const leftAdapter = adapterFor(leftSent)
    const rightAdapter = adapterFor(rightSent)
    const leftCoordinator = new SingleProcessCoordinator(`guard-left`)
    const rightCoordinator = new SingleProcessCoordinator(`guard-right`)
    let leftControls: GuardControls | undefined
    let rightControls: GuardControls | undefined
    const open = (
      adapter: SQLiteCorePersistenceAdapter,
      coordinator: SingleProcessCoordinator,
      retain?: (controls: GuardControls) => void,
    ) => {
      const collection = createCollection(
        persistedCollectionOptions<GuardRow, string>({
          id: collectionId,
          getKey: (row) => row.id,
          persistence: { adapter, coordinator },
          sync: {
            sync: (controls) => {
              retain?.(controls)
              controls.markReady()
            },
          },
        }),
      )
      cleanups.unshift(() => collection.cleanup())
      return collection
    }
    const left = open(leftAdapter, leftCoordinator, (controls) => {
      leftControls = controls
    })
    await left.preload()
    const right = open(rightAdapter, rightCoordinator, (controls) => {
      rightControls = controls
    })
    await right.preload()
    const conflictingPublications: Array<Array<GuardRow>> = []
    const subscription = right.subscribeChanges(
      () => {
        conflictingPublications.push(
          Array.from(right.values(), ({ id, value }) => ({ id, value })),
        )
      },
      { includeInitialState: false },
    )
    cleanups.unshift(() => subscription.unsubscribe())
    const write = async (
      controls: GuardControls | undefined,
      rows: ReadonlyArray<GuardRow>,
      next: string,
      previous?: string,
    ) => {
      if (!controls) throw new Error(`The guarded source did not start`)
      const progress =
        controls.metadata?.persistence?.resumeSnapshot.expectSourceProgress
      if (!progress)
        throw new Error(`Native guarded source admission is absent`)
      controls.begin()
      progress({ key: progressKey, previous, guard: true })
      controls.metadata!.collection.set(progressKey, next)
      for (const row of rows) controls.write({ type: `insert`, value: row })
      await controls.commit()
    }
    const first = { id: `first`, value: history.value }
    const conflict = history.sameEndpoint
      ? first
      : { id: history.sameKey ? `first` : `second`, value: history.value + 1 }
    await write(leftControls, [first], `head`)
    const target = { kind: `eager` as const, collectionId }
    const beforeReplay = await leftAdapter.loadResumeSnapshot(target)
    const exact = leftSent[0]
    if (!exact)
      throw new Error(`No first guarded durable transaction was observed`)
    await leftCoordinator.requestApplyCommittedTx(collectionId, exact)
    const afterReplay = await leftAdapter.loadResumeSnapshot(target)
    let receipt: GuardCollisionResult[`receipt`] = `fulfilled`
    let refusalCode: string | undefined
    try {
      // A new-key successor includes the prior insert too: this callback
      // runs from P through R and therefore contains P→Q as well as Q→R.
      await write(
        rightControls,
        history.sameEndpoint || history.sameKey
          ? [conflict]
          : [first, conflict],
        history.sameEndpoint ? `head` : `other-head`,
      )
    } catch (error) {
      receipt = `rejected`
      if (error && typeof error === `object` && `code` in error)
        refusalCode = String(error.code)
    }
    const sent = rightSent[0]
    const durable = await leftAdapter.loadResumeSnapshot(target)
    const rows = (values: Iterable<GuardRow>) =>
      Array.from(values, ({ id, value }) => ({ id, value })).sort((a, b) =>
        a.id.localeCompare(b.id),
      )
    const firstRows = rows(left.values())
    const conflictingRows = rows(right.values())
    const publicationsAtConflict = [...conflictingPublications]
    const later = { id: `later`, value: history.value + 2 }
    let laterReceipt = true
    try {
      await write(rightControls, [later], `later-head`, `head`)
    } catch {
      laterReceipt = false
    }
    const reopened = open(
      leftAdapter,
      new SingleProcessCoordinator(`guard-reopened`),
    )
    await reopened.preload()
    return {
      firstRows,
      conflictingRows,
      conflictingPublications: publicationsAtConflict,
      durableAtConflict: durable.rows.map(({ value }) => value as GuardRow),
      durableToken: durable.collectionMetadata.find(
        ({ key }) => key === progressKey,
      )?.value,
      receipt,
      refusalCode,
      sameSlot: sent?.term === exact.term && sent.seq === exact.seq,
      differentId: sent !== undefined && sent.txId !== exact.txId,
      exactReplay:
        beforeReplay.latestRowVersion === afterReplay.latestRowVersion &&
        JSON.stringify(beforeReplay.rows) === JSON.stringify(afterReplay.rows),
      laterReceipt,
      reopenedRows: rows(reopened.values()),
      ...(!history.sameEndpoint
        ? {
            successorDiagnostic: {
              receipt,
              publicRows: conflictingRows,
              durableRows: durable.rows.map(({ value }) => value as GuardRow),
            },
          }
        : {}),
      reached: guardCollisionState(history),
    } satisfies GuardCollisionResult
  }, cleanups)
}

/**
 * The source history is ordinary Q→R. Only its allocated (term, seq) is a
 * malformed collaborator input. One Collection establishes Q and then authors
 * R, so no second supported allocator is presumed. Receipts select the legal
 * next source input; SQLite rows never determine an expected value.
 */
async function recordMalformedGuardedSourceSlot(
  history: GuardCollisionHistory,
  driver: SQLiteDriver,
): Promise<GuardCollisionResult> {
  const fault = history.coordinatorFault
  if (!fault) throw new Error(`The malformed allocation dimension is missing`)
  const cleanup: Array<() => unknown> = []
  return retainOracleCleanupObservation<GuardCollisionResult>(async () => {
    const collectionId = `guarded-slot`
    const target = { kind: `eager` as const, collectionId }
    const progressKey = `oracle:guarded-source`
    const adapter = new SQLiteCorePersistenceAdapter({ driver })
    const sent: Array<PersistedTx> = []
    const applyAdapter = adapter.applyCommittedTx.bind(adapter)
    adapter.applyCommittedTx = async (storage, tx) => {
      sent.push(structuredClone(tx))
      await applyAdapter(storage, tx)
    }
    const coordinator = new SingleProcessCoordinator(`guard-fault`)
    const applyCoordinator =
      coordinator.requestApplyCommittedTx.bind(coordinator)
    let armed = false
    let injected = false
    let inputHadFreshPosition = false
    coordinator.requestApplyCommittedTx = (id, tx, scoped) => {
      // The guard arms after the first transaction reaches SQLite.
      const guarded = sent[0]
      if (armed && guarded && tx.txId !== guarded.txId) {
        armed = false
        injected = true
        inputHadFreshPosition =
          tx.term !== guarded.term || tx.seq !== guarded.seq
        // Preserve the immutable source payload and ID. Inject only the bad
        // position a contradictory coordinator supplied for that payload.
        tx = { ...tx, term: guarded.term, seq: guarded.seq }
      }
      return applyCoordinator(id, tx, scoped)
    }
    let source: GuardControls | undefined
    const open = (owner: SingleProcessCoordinator, retain = false) => {
      const collection = createCollection(
        persistedCollectionOptions<GuardRow, string>({
          id: collectionId,
          getKey: (row) => row.id,
          persistence: { adapter, coordinator: owner },
          sync: {
            sync: (controls) => {
              if (retain) source = controls
              controls.markReady()
            },
          },
        }),
      )
      cleanup.unshift(() => collection.cleanup())
      return collection
    }
    const write = async (
      next: string,
      previous: string | undefined,
      changes: ReadonlyArray<{ type: `insert` | `update`; value: GuardRow }>,
    ) => {
      if (!source) throw new Error(`The guarded source did not start`)
      const progress =
        source.metadata?.persistence?.resumeSnapshot.expectSourceProgress
      if (!progress)
        throw new Error(`Native guarded source admission is absent`)
      source.begin()
      progress({ key: progressKey, previous, guard: true })
      source.metadata!.collection.set(progressKey, next)
      for (const change of changes) source.write(change)
      await source.commit()
    }
    const rows = (values: Iterable<GuardRow>) =>
      Array.from(values, ({ id, value }) => ({ id, value })).sort((a, b) =>
        a.id.localeCompare(b.id),
      )
    const journalCount = async () =>
      Number(
        (
          await driver.query<{ count: number }>(
            `SELECT COUNT(*) AS count FROM applied_tx WHERE collection_id = ?`,
            [collectionId],
          )
        )[0]!.count,
      )
    const hasId = async (id: string) =>
      (
        await driver.query(
          `SELECT 1 FROM applied_tx WHERE collection_id = ? AND tx_id = ?`,
          [collectionId, id],
        )
      ).length === 1
    const first = { id: `first`, value: history.value }
    const collection = open(coordinator, true)
    await collection.preload()
    await write(`head`, undefined, [{ type: `insert`, value: first }])
    const firstTx = sent[0]
    if (!firstTx) throw new Error(`No first guarded transaction reached SQLite`)
    const firstRows = rows(collection.values())
    const beforeReplay = await adapter.loadResumeSnapshot(target)
    await coordinator.requestApplyCommittedTx(collectionId, firstTx)
    const afterReplay = await adapter.loadResumeSnapshot(target)
    const journalCountBefore = await journalCount()
    const publications: Array<Array<GuardRow>> = []
    const subscription = collection.subscribeChanges(
      () => {
        publications.push(rows(collection.values()))
      },
      { includeInitialState: false },
    )
    cleanup.unshift(() => subscription.unsubscribe())
    const next = history.sameEndpoint ? `head` : `other-head`
    const changes = fault.metadataOnly
      ? []
      : [
          {
            type:
              history.sameKey || history.sameEndpoint
                ? (`update` as const)
                : (`insert` as const),
            value: {
              id: history.sameKey || history.sameEndpoint ? `first` : `second`,
              value: history.sameEndpoint ? history.value : history.value + 1,
            },
          },
        ]
    let receipt: GuardCollisionResult[`receipt`] = `fulfilled`
    let refusalCode: string | undefined
    armed = true
    try {
      await write(
        next,
        fault.predecessor === `matching` ? `head` : undefined,
        changes,
      )
    } catch (error) {
      receipt = `rejected`
      if (error && typeof error === `object` && `code` in error)
        refusalCode = String(error.code)
    }
    const candidate = sent.find((tx) => tx.txId !== firstTx.txId)
    const durable = await adapter.loadResumeSnapshot(target)
    const conflictingRows = rows(collection.values())
    const conflictingPublications = [...publications]
    subscription.unsubscribe()
    const journalCountAfter = await journalCount()
    const candidateIdPresent = candidate ? await hasId(candidate.txId) : false
    const firstIdPresent = await hasId(firstTx.txId)
    // An invariant rejection may stop this sync run. Continued use is proved
    // through a fresh restore with a truthful owner, never by requiring the
    // malformed owner to invent an allocation or recover in place.
    await collection.cleanup()
    const continuation = open(
      new SingleProcessCoordinator(`guard-continuation`),
      true,
    )
    await continuation.preload()
    let laterReceipt = true
    try {
      await write(`later-head`, receipt === `fulfilled` ? next : `head`, [
        { type: `insert`, value: { id: `later`, value: history.value + 2 } },
      ])
    } catch {
      laterReceipt = false
    }
    await continuation.cleanup()
    const reopened = open(new SingleProcessCoordinator(`guard-reopened`))
    await reopened.preload()
    const final = await adapter.loadResumeSnapshot(target)
    return {
      firstRows,
      conflictingRows,
      conflictingPublications,
      durableAtConflict: rows(
        durable.rows.map(({ value }) => value as GuardRow),
      ),
      durableToken: durable.collectionMetadata.find(
        ({ key }) => key === progressKey,
      )?.value,
      receipt,
      ...(refusalCode === undefined ? {} : { refusalCode }),
      sameSlot:
        candidate?.term === firstTx.term && candidate.seq === firstTx.seq,
      differentId: candidate !== undefined && candidate.txId !== firstTx.txId,
      exactReplay:
        beforeReplay.latestRowVersion === afterReplay.latestRowVersion &&
        JSON.stringify(beforeReplay.rows) === JSON.stringify(afterReplay.rows),
      laterReceipt,
      reopenedRows: rows(reopened.values()),
      allocationFault: {
        injected,
        inputHadFreshPosition,
        durableVersionBefore: afterReplay.latestRowVersion,
        durableVersionAfter: durable.latestRowVersion,
        journalCountBefore,
        journalCountAfter,
        candidateIdPresent,
        firstIdPresent,
        laterToken: final.collectionMetadata.find(
          ({ key }) => key === progressKey,
        )?.value,
      },
      reached: guardCollisionState(history),
    }
  }, cleanup)
}
