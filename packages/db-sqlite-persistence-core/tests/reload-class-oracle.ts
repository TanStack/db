/**
 * # Is a reload free of avoidable work ahead of its reads?
 *
 * Law and source: reloads must stay fast. This is an accepted, permanent
 * persistence goal, first reported in issues #2204 (per-Collection setup on
 * every load) and #2205 (election term writes ahead of startup reads). A
 * reload is a fresh persistence and coordinator over a database that an
 * earlier session filled. At the checkpoint after the history's last action
 * settles, a reload owes:
 *
 * - (a) Setup. A Collection whose setup is complete issues no setup
 *   statement. One whose setup is partial ends with every setup fact present.
 *   Stored rows survive, unless a schema change resets them.
 * - (b) Order. A term write does not run ahead of work that was queued on its
 *   tab's shared scheduler when its leader lock was granted, unless a leader
 *   need is live in that election: one that is still waiting at the grant,
 *   or one that arises before the term. A need that an earlier election
 *   served, in this tab or another, exempts no later election. Every
 *   Collection is preloaded in one task, and a lock manager grants on a later
 *   task, so at every grant each eager Collection's startup row read and each
 *   managed Collection's cache claim are queued. A managed Collection
 *   requests its lock only after its claim, so its own startup metadata read
 *   is queued at its grant too.
 * - (c) Need. A live need ends that wait. A local write during another
 *   startup read gets its Collection's term and settles, whether it began
 *   before or after the grant. A follower's or another tab's write settles
 *   through the leader. A takeover's queued work never waits on the departed
 *   leader: a source commit that a follower's queued read flushes after the
 *   grant settles in less than one RPC timeout, and one that the departed
 *   leader received but never answered settles within one RPC timeout and its
 *   retry.
 * - (e) Budget. Each adapter reads each Collection's registry row once (a
 *   Browser tab has its own; Electron renderers share their main process's),
 *   and each tab reads an eager Collection's rows once. An eager Collection takes two startup snapshots: its metadata
 *   before its source starts, then its rows at the baseline hydrate. The
 *   second is required, not avoidable: the source has started by then, and
 *   the hydrate must bind its rows and key-set evidence to durable state at
 *   that moment (the Electric law "rejects row loss between resume metadata
 *   and baseline hydration"). A managed Collection takes one, for its
 *   metadata; it has no baseline. A commit the tab already knows,
 *   including its own write, never makes it reread rows. Database setup
 *   issues no statement when it is complete, and checks it once per driver.
 *   Each election reserves one term; a reload that is disposed while its
 *   terms wait reserves none.
 *
 * K=1 fairness under the election barrier (law d) belongs to the
 * shared-driver fairness oracle; it needs a scheduler-level history.
 *
 * Model: `expectedReload` computes every expectation from the history alone.
 * It knows each Collection's kind, which setup facts the history removed,
 * which tabs open, and which actions run. It reads no scheduler, coordinator,
 * or adapter state.
 *
 * History grammar: a database whose setup is complete, lacks a column an
 * older release did not add, or lacks a database index; 1 to 4 Collections,
 * each eager (local rows) or managed
 * (an on-demand source with a cache generation claim), each with complete
 * setup or any subset of its seven derived setup facts removed, and an eager
 * one optionally reopened with a new schema version. A lock grant 1, 2, or 5
 * tasks after the request; each SQL statement immediate or one task late
 * (where the host controls latency). At most one need: a local write while
 * another startup read is held, issued after its Collection's grant or
 * before it (the grant waits until the write is issued), a local write held
 * in flight when a second Collection's lock is granted (that write is queued
 * work at the grant, so the second term follows it), a follower tab's write
 * to the last eager Collection, or a write from a third tab that opens,
 * writes the last eager Collection, and closes while the first tab leads.
 * Both later writes reach every tab, so a follower sees another tab's need
 * long before its own election. At most one lifecycle event: a follower tab
 * takes over after the leader tab closes, optionally while its restarted
 * first eager Collection's read is held, so every takeover grant meets a
 * queued read; a follower that knows its leader's route takes over while
 * its live query's subset read on
 * a managed Collection is held with a source commit queued behind it, which
 * that read flushes after the grant; the same, but the read flushes the
 * commit to the leader, which receives it and closes without an answer; a
 * managed source starts a scoped recovery that rotates its cache
 * generation; the first Collection restarts; or the tab closes while its
 * terms still wait. The writer-wait companion completes eager startup, then
 * closes the tab while its actual writer requests wait. A managed schema change resets its generation in place;
 * it does not rotate it.
 * A second tab opens after the first is ready, so the first tab's reload is
 * observed alone. Excluded: dropped row tables.
 *
 * Production drivers: each host supplies a real persistence, coordinator,
 * and database, a statement recorder, and latency control. The Node Browser
 * driver, the Electron renderer driver, and the Chromium OPFS page all run
 * this loop and this comparison. The recorder keeps every statement in order
 * with its parameters, so a missing, repeated, or reordered statement stays
 * visible.
 *
 * Not owned here: whether the barrier waits for regular work that is queued
 * but not yet running. Regular work that is running is already ordered
 * before a term by the driver's transaction order and the writer lock, so no
 * reload history separates that case deterministically; the shared logical
 * scheduling oracle owns it at the scheduler.
 *
 * Timing helpers are premises. `delayLeaderGrants` records, at each leader
 * grant, whether every preload had already been called; the comparison
 * rejects a history where one had not. The held read records that it is held
 * when the writer's term is observed. A write issued before its grant
 * records, at the grant, that it was issued. A queued source commit records
 * that a takeover grant arrived while its read was held; an unanswered one
 * records that the departed leader held it when that leader closed.
 */
import fc from 'fast-check'
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import {
  SQLiteCorePersistenceAdapter,
  createPersistedTableName,
  persistedCollectionOptions,
  resolvePersistedStorageTarget,
} from '../src'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type { Collection, SyncConfig } from '@tanstack/db'
import type { PersistedCollectionPersistence } from '../src'

export type Fact =
  | `rowIndex`
  | `tombstoneIndex`
  | `versionRow`
  | `epochRow`
  | `insertTrigger`
  | `deleteTrigger`
  | `updateTrigger`

export const derivedFacts: ReadonlyArray<Fact> = [
  `rowIndex`,
  `tombstoneIndex`,
  `versionRow`,
  `epochRow`,
  `insertTrigger`,
  `deleteTrigger`,
  `updateTrigger`,
]

export type CollectionHistory = {
  kind: `eager` | `managed`
  missing: ReadonlyArray<Fact>
  schemaChange: boolean
}

/** Database setup an older release or an outside tool left incomplete. */
export type DatabaseDamage = `none` | `migrated-column` | `database-index`

export type ReloadHistory = {
  collections: ReadonlyArray<CollectionHistory>
  databaseDamage: DatabaseDamage
  grantTasks: 1 | 2 | 5
  statementLatency: 0 | 1
  need:
    | `none`
    | `local-write`
    | `local-write-before-grant`
    | `write-queued-at-grant`
    | `follower-write`
    | `bystander-write`
  lifecycle:
    | `none`
    | `takeover`
    | `takeover-while-read-held`
    | `takeover-with-commit-queued`
    | `takeover-with-commit-unanswered`
    | `rotate`
    | `restart`
    | `dispose-while-waiting`
  /** Finish startup, then dispose (or keep live) while the real writer lock waits. */
  writerWait?: true
  /** Recorder calibration: corrupt the captured term, then fail its later diagnostic. */
  writerWaitDiagnosticFault?:
    | `term`
    | `contents`
    | `partial-term`
    | `partial-contents`
    | `diagnostic`
    | `fill`
  /** A peer's named notice is withheld until the reconciliation cut is read. */
  reconciliation?: {
    /** The earlier case writes a different key before the own source commit. */
    peer: `none` | `same-key` | `different-key` | `earlier-different-key`
    value: number
  }
}

// ---------------------------------------------------------------------------
// Production driver boundary
// ---------------------------------------------------------------------------

/**
 * One tab: a persistence and coordinator over the shared database. Its
 * persistence resets a Collection on a schema mismatch, so a schema change is
 * a legal reload for a local-only Collection.
 */
export type ReloadTab = {
  persistence: PersistedCollectionPersistence
  isLeader: (storageId: string) => boolean
  /** End election participation without closing its database or IPC handler. */
  disposeCoordinator: () => void
  close: () => Promise<void>
}

/** A held adapter call: held at its first call, before any SQL. */
export type HeldCall = {
  isHeld: () => boolean
  release: () => void
  uninstall: () => void
}

/**
 * Hold seams at the adapter boundary. They must patch the adapter in the
 * process that runs it: in process for Browser tabs, in the main process for
 * a real Electron app.
 */
export type ReloadSeams = {
  holdFirstRowSnapshot: (storageId: string) => HeldCall
  holdFirstWrite: (storageId: string) => HeldCall
  holdFirstSubsetLoad: (storageId: string) => HeldCall
}

/** What a production driver supplies. Everything else is shared. */
export type ReloadHost = {
  seams: ReloadSeams
  /** Whether `statementLatency` reaches the database. */
  controlsLatency: boolean
  /** Recorder-control observation, after a filler Collection is acquired. */
  onFillerCollection?: (collection: Collection<Row, string>) => void
  /**
   * Whether each tab has its own adapter. Electron renderers share their
   * main process's adapter, so a second renderer reuses its setup reads.
   */
  adapterPerTab: boolean
  openTab: (dbName: string) => Promise<ReloadTab>
  /** Record every statement in order; stop drains through its acknowledged cut. */
  record: (
    recorder: ((sql: string, params: ReadonlyArray<unknown>) => void) | null,
  ) => void | Promise<void>
  /** Flush asynchronous host notifications into their original execution order. */
  flushRecord?: () => Promise<void>
  setStatementLatency: (latency: 0 | 1) => void
  rawQuery: (
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Promise<Array<Record<string, unknown>>>
  rawExec: (sql: string) => Promise<void>
  /** Hosts that retain their raw reader close it here; others open one per query. */
  reopenReadConnection?: () => Promise<void>
}

export type Logged = { sql: string; params: ReadonlyArray<unknown> }

export type ReloadObservation = {
  adapterPerTab: boolean
  ids: ReadonlyArray<string>
  storageIds: Record<string, string>
  /** Statements while the first tab reloads, before a second tab opens. */
  reloadLog: ReadonlyArray<Logged>
  /** Every statement after the fill. */
  log: ReadonlyArray<Logged>
  /** Half-open SQL cuts closed by each actual preload, before later actions. */
  startupCuts: ReadonlyArray<{ name: string; start: number; end: number }>
  reconciliation?: ReloadReconciliationObservation
  writerWait?: ReloadWriterWaitObservation
  writerWaitDiagnostics?: ReadonlyArray<{
    checkpoint: string
    error: MetadataDiagnosticError
  }>
  cleanupErrors?: ReadonlyArray<string>
  preloadsCalledAtEveryGrant: boolean
  termDuringHold: boolean | undefined
  needSettled: boolean | undefined
  followerLeadsAll: boolean | undefined
  /** Takeover grants, and follower terms, while the follower's read waits. */
  grantsWhileFollowerReadHeld: number
  termsWhileFollowerReadHeld: number
  /** The rotated Collection's new physical ID. */
  rotatedStorageId: string | undefined
  /** Whether the gated grant arrived while the queued write was held. */
  grantedWhileWriteHeld: boolean | undefined
  /** Whether the local write was issued when its gated grant arrived. */
  writeIssuedAtGrant: boolean | undefined
  /** Whether the departed leader held the source commit when it closed. */
  leaderHeldCommitAtClose: boolean | undefined
  /**
   * Milliseconds from the release of the follower's held read until the
   * follower led every Collection and the source commit was durable, or
   * undefined if that did not happen within the bound.
   */
  sourceCommitSettledMs: number | undefined
  factsPresent: Record<string, boolean>
  storedRow: Record<string, boolean>
  databaseFactsPresent: boolean
  inspectionComplete?: boolean
}

/** A lower-boundary observation; it maps no private coordinator state. */
export type ReloadWriterWaitObservation = {
  startupComplete: boolean
  seededEvidence: boolean
  pendingWriters: number
  reservationsBeforeRelease: number
  disposedBeforeRelease: boolean
  drained: boolean
  baselineTerms: ReadonlyArray<number>
  finalTerms: ReadonlyArray<number>
  reopenedTerms: ReadonlyArray<number>
  contents: {
    before: ReadonlyArray<ReloadWriterContents>
    after?: ReadonlyArray<ReloadWriterContents>
    reopened?: ReadonlyArray<ReloadWriterContents>
  }
}

export type ReloadWriterContents = Partial<
  Record<
    `rows` | `metadata` | `version` | `expectedKeys` | `epoch`,
    ReadonlyArray<Record<string, unknown>>
  >
>
export const reloadWriterContentFields = [
  `rows`,
  `metadata`,
  `version`,
  `expectedKeys`,
  `epoch`,
] as const

type Row = { id: string; title: string }

export type ReloadReconciliationObservation = {
  entered: boolean
  alreadyApplied: boolean
  /** Whether the public source row has storage's plain shape at its cut. */
  sourceRowPlain: boolean
  sourceDurableAtClose: boolean
  peerCommitted: boolean
  peerNoticeHeld: boolean
  peerCommittedBeforeSource: boolean
  sourceNoticeHeld: boolean
  beforeSourceRows: ReadonlyArray<Row>
  knownRows: ReadonlyArray<Row>
  rows: ReadonlyArray<Row>
  /** Raw public query rows, including enumerable virtual fields, for diagnosis. */
  queryRows: ReadonlyArray<Row>
  queryIsLoadingSubset: boolean
  queryReplaysSettled: boolean
  queryReplaysFulfilled: boolean
  /** Scheduling diagnostics before the query's existing replay completes. */
  queryAtSourceCut?: {
    rows: ReadonlyArray<Row>
    isLoadingSubset: boolean
    sourceStatuses: ReadonlyArray<string>
  }
  durableRows: ReadonlyArray<Row>
  receipt: `pending` | `fulfilled` | `rejected`
  receiptError?: { name: string; message: string; code?: unknown }
  status: string
  hasErrors: boolean
  queryStatus: string
  queryHasErrors: boolean
  queryLoad: `pending` | `fulfilled` | `rejected`
  /** Real row SELECTs from reconciliation entry through its applied cut. */
  rowReads: ReadonlyArray<Logged>
}

/**
 * Settlement bounds for a takeover's source commit. One RPC timeout is 10 s
 * and a request makes three attempts 200 and 400 ms apart. A commit flushed
 * after the grant has a live route, so it owes less than one timeout. A
 * commit the departed leader received owes one timeout and a retry, about
 * 10.2 s; a design whose retry also goes to the departed leader needs at
 * least 20.4 s.
 */
const COMMIT_QUEUED_BOUND_MS = 5_000
const COMMIT_UNANSWERED_BOUND_MS = 15_000

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// Premise helper with a 15 s bound. Its condition is the premise.
async function waitFor(condition: () => boolean, label: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (condition()) return
    await nextTask()
  }
  throw new Error(`timed out waiting for ${label}`)
}

/**
 * Polls an asynchronous condition every 20 ms. Returns the elapsed
 * milliseconds once it holds, or undefined after `boundMs`, so a comparison
 * can report a stall instead of timing out.
 */
async function settledWithin(
  condition: () => Promise<boolean>,
  boundMs: number,
): Promise<number | undefined> {
  const start = Date.now()
  while (Date.now() - start < boundMs) {
    if (await condition()) return Date.now() - start
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return undefined
}

/**
 * Keeps a hold for as long as a wrong term would need to appear: until one
 * does, or 500 ms pass. A correct barrier writes none during the hold, so it
 * always waits the full bound; the term-ahead mutants are rejected on both
 * drivers within it.
 */
async function holdUntilTermOrElapsed(
  termAppeared: () => boolean,
  boundMs = 500,
) {
  const deadline = Date.now() + boundMs
  while (Date.now() < deadline && !termAppeared()) await nextTask()
}

type RecoveryCapability = {
  startScopedRecovery?: () => Promise<void>
  scanPersistedRows?: (options?: {
    metadataOnly?: boolean
  }) => Promise<ReadonlyArray<unknown>>
}

/** A managed source's own sync controls, as a source commits a change. */
type SourceControls = Pick<
  Parameters<SyncConfig<Row, string>[`sync`]>[0],
  `begin` | `write` | `commit`
>

function openCollections(
  persistence: PersistedCollectionPersistence,
  history: ReloadHistory,
  ids: ReadonlyArray<string>,
  schemaVersionFor: (index: number) => number,
  // A managed source's persistence capability, as Electric's source uses it.
  capabilities: Map<number, RecoveryCapability> = new Map(),
  sources: Map<number, SourceControls> = new Map(),
  onCreate: (collection: Collection<Row, string>) => void = () => {},
): Array<Collection<Row, string>> {
  return history.collections.map((collection, index) => {
    if (collection.kind === `eager`) {
      const current = createCollection(
        persistedCollectionOptions<Row, string>({
          id: ids[index]!,
          getKey: (row) => row.id,
          persistence,
          schemaVersion: schemaVersionFor(index),
        }),
      )
      onCreate(current)
      return current
    }
    const source: SyncConfig<Row, string> = {
      sync: (params) => {
        const metadata = params.metadata as
          { persistence?: RecoveryCapability } | undefined
        if (metadata?.persistence) {
          capabilities.set(index, metadata.persistence)
        }
        sources.set(index, params)
        params.markReady()
        return { loadSubset: () => Promise.resolve() }
      },
    }
    const current = createCollection(
      persistedCollectionOptions<Row, string>({
        id: ids[index]!,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: source,
        persistence,
        schemaVersion: schemaVersionFor(index),
      }),
    )
    onCreate(current)
    return current
  })
}

/**
 * Premise helper. Delivers each leader grant `tasks` tasks after the lock
 * manager's grant and reports, at each one, whether every preload had been
 * called. Node grants synchronously, which no standard lock manager does.
 */
function delayLeaderGrants(
  dbName: string,
  tasks: number,
  onGrant: (storageId: string) => void,
  gateFor: (storageId: string) => Promise<void> | undefined = () => undefined,
): () => void {
  const locks = navigator.locks
  const request = locks.request.bind(locks)
  locks.request = ((
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
    maybeCallback?: LockGrantedCallback<unknown>,
  ) => {
    const callback =
      typeof optionsOrCallback === `function`
        ? optionsOrCallback
        : maybeCallback!
    const prefix = `tsdb:leader:${dbName}:`
    const granted: LockGrantedCallback<unknown> = async (lock) => {
      if (name.startsWith(prefix)) {
        const storageId = name.slice(prefix.length)
        for (let task = 0; task < tasks; task++) await nextTask()
        await gateFor(storageId)
        onGrant(storageId)
      }
      return callback(lock)
    }
    return typeof optionsOrCallback === `function`
      ? request(name, granted)
      : request(name, optionsOrCallback, granted)
  }) as typeof locks.request
  return () => {
    locks.request = request
  }
}

type StorageTarget = Parameters<typeof resolvePersistedStorageTarget>[0]
type AdapterSeam = Record<
  string,
  (this: unknown, target: StorageTarget, ...rest: Array<unknown>) => unknown
>

/**
 * Holds one adapter method's first matching call at its first adapter call,
 * before any SQL, inside whatever scheduler turn and writer lock its caller
 * holds.
 */
function holdFirstCall(
  method: string,
  matches: (storageId: string, rest: Array<unknown>) => boolean,
): HeldCall {
  const seam = SQLiteCorePersistenceAdapter.prototype as unknown as AdapterSeam
  const original = seam[method]!
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const state = { held: false, used: false }
  seam[method] = async function (target, ...rest) {
    if (
      !state.used &&
      matches(resolvePersistedStorageTarget(target).collectionId, rest)
    ) {
      state.used = true
      state.held = true
      await released
      state.held = false
    }
    return original.call(this, target, ...rest)
  }
  return {
    isHeld: () => state.held,
    release: () => release(),
    uninstall: () => {
      release()
      seam[method] = original
    },
  }
}

/** Seams for a host whose adapter runs in this JavaScript context. */
export const inProcessSeams: ReloadSeams = {
  // A Collection's first row snapshot holds that tab's shared scheduler, as
  // a long queued read does, but not the database, so an unscheduled term
  // write can still run.
  holdFirstRowSnapshot: (storageId) =>
    holdFirstCall(
      `loadResumeSnapshotUnscheduled`,
      (id, rest) =>
        id === storageId &&
        (rest[0] as { includeRows?: boolean } | undefined)?.includeRows !==
          false,
    ),
  // A Collection's first committed write, inside its writer lock.
  holdFirstWrite: (storageId) =>
    holdFirstCall(`applyCommittedTxUnscheduled`, (id) => id === storageId),
  // A Collection's first subset read, inside its tab's hydration scope.
  holdFirstSubsetLoad: (storageId) =>
    holdFirstCall(`loadSubsetUnscheduled`, (id) => id === storageId),
}

/**
 * Withhold one real commit reply after the server dispatched the request.
 * `postMessage` is outside the adapter's scheduler and writer scopes; delaying
 * an adapter return would keep those scopes and could block a legal peer write.
 * The leader closes while this reply is withheld, then we discard it. The real
 * requester still waits for its own RPC timeout and reconciles the exact ID.
 * All receiving hosts run their BroadcastChannel coordinators in this context,
 * including Electron, whose adapter itself runs in the main process.
 */
function withholdFirstCommitReply(dbName: string, storageId: string) {
  const transport = BroadcastChannel.prototype
  const postMessage = transport.postMessage
  let rpcId: string | undefined
  let held = false
  transport.postMessage = function (message: unknown) {
    if (
      message !== null &&
      typeof message === `object` &&
      `dbName` in message &&
      message.dbName === dbName &&
      `collectionId` in message &&
      message.collectionId === storageId &&
      `payload` in message &&
      message.payload !== null &&
      typeof message.payload === `object` &&
      `type` in message.payload &&
      `rpcId` in message.payload &&
      typeof message.payload.rpcId === `string`
    ) {
      const requestId = message.payload.rpcId
      const type = message.payload.type
      if (rpcId === undefined && type === `rpc:applyCommittedTx:req`)
        rpcId = requestId
      if (type === `rpc:applyCommittedTx:res` && requestId === rpcId) {
        held = true
        return
      }
    }
    postMessage.call(this, message)
  }
  return {
    isHeld: () => held,
    discard: () => {
      held = false
    },
    uninstall: () => {
      transport.postMessage = postMessage
    },
  }
}

function removeFactSql(storageId: string, fact: Fact): string {
  const row = createPersistedTableName(storageId, `c`)
  const tombstone = createPersistedTableName(storageId, `t`)
  const id = storageId.replaceAll(`'`, `''`)
  switch (fact) {
    case `rowIndex`:
      return `DROP INDEX "${row}_row_version_idx"`
    case `tombstoneIndex`:
      return `DROP INDEX "${tombstone}_row_version_idx"`
    case `versionRow`:
      return `DELETE FROM collection_version WHERE collection_id = '${id}'`
    case `epochRow`:
      return `DELETE FROM collection_reset_epoch WHERE collection_id = '${id}'`
    case `insertTrigger`:
      return `DROP TRIGGER "${row}_key_evidence_insert"`
    case `deleteTrigger`:
      return `DROP TRIGGER "${row}_key_evidence_delete"`
    case `updateTrigger`:
      return `DROP TRIGGER "${row}_key_evidence_update"`
  }
}

async function setupFactsPresent(
  host: ReloadHost,
  storageId: string,
): Promise<boolean> {
  const row = createPersistedTableName(storageId, `c`)
  const tombstone = createPersistedTableName(storageId, `t`)
  const names = [
    row,
    tombstone,
    `${row}_row_version_idx`,
    `${tombstone}_row_version_idx`,
    `${row}_key_evidence_insert`,
    `${row}_key_evidence_delete`,
    `${row}_key_evidence_update`,
  ]
  for (const name of names) {
    const found = await host.rawQuery(
      `SELECT 1 AS found FROM sqlite_master WHERE name = ?`,
      [name],
    )
    if (found.length === 0) return false
  }
  for (const table of [`collection_version`, `collection_reset_epoch`]) {
    const found = await host.rawQuery(
      `SELECT 1 AS found FROM ${table} WHERE collection_id = ?`,
      [storageId],
    )
    if (found.length === 0) return false
  }
  return true
}

async function closeTab(
  tab: ReloadTab,
  collections: ReadonlyArray<Collection<Row, string>>,
) {
  await withOracleCleanup(
    () => undefined,
    [
      ...collections.map((collection) => () => collection.cleanup()),
      () => tab.close(),
    ],
  )
}

/** The shared driver loop. A host supplies only its production boundary. */
export async function observeReload(
  host: ReloadHost,
  history: ReloadHistory,
): Promise<ReloadObservation> {
  const ids = history.collections.map((_, index) => `reload-${index}`)
  const dbName = `reload-${Math.random().toString(36).slice(2, 10)}`
  const cleanups: Array<() => unknown> = []
  return retainOracleCleanupObservation<ReloadObservation>(async () => {
    // Fill: one stored row per eager Collection and a cache generation for
    // each managed one. Then remove the chosen setup facts.
    const filler = await host.openTab(dbName)
    const filled: Array<Collection<Row, string>> = []
    let fillerClosed = false
    const closeFiller = async () => {
      if (fillerClosed) return
      fillerClosed = true
      await closeTab(filler, filled)
    }
    cleanups.push(closeFiller)
    openCollections(
      filler.persistence,
      history,
      ids,
      () => 1,
      new Map(),
      new Map(),
      (collection) => {
        filled.push(collection)
        host.onFillerCollection?.(collection)
      },
    )
    await Promise.all(filled.map((collection) => collection.preload()))
    for (const [index, collection] of filled.entries()) {
      if (history.collections[index]!.kind !== `eager`) continue
      await collection
        .insert({ id: `row`, title: collection.id })
        .when(`settled`)
    }
    if (history.writerWait) {
      // Exercise preservation with real nonempty metadata and source evidence.
      // The fill is outside the measured reload, on the actual adapter route.
      if (history.writerWaitDiagnosticFault === `fill`)
        throw new Error(`injected writer-wait seed failure`)
      for (const id of ids) {
        const persistence =
          filler.persistence.resolvePersistenceForCollection?.({
            collectionId: id,
            mode: `sync-absent`,
            schemaVersion: 1,
          }) ?? filler.persistence
        const target = { kind: `eager` as const, collectionId: id }
        const prior = await persistence.adapter.loadResumeSnapshot(target)
        await persistence.adapter.applyCommittedTx(target, {
          txId: `writer-wait-baseline-${id}`,
          term: prior.latestTerm,
          seq: prior.latestSeq + 1,
          rowVersion: prior.latestRowVersion + 1,
          truncate: true,
          mutations: [
            {
              type: `insert`,
              key: `row`,
              value: { id: `row`, title: id },
              metadata: { retained: id },
            },
          ],
          rowMetadataMutations: [
            { type: `set`, key: `row`, value: { retained: id } },
          ],
          sourceProgress: { key: `writer:token`, previous: undefined },
          collectionMetadataMutations: [
            { type: `set`, key: `writer:token`, value: `retained-${id}` },
          ],
        })
      }
    }
    await closeFiller()
    const generations = await host.rawQuery(
      `SELECT logical_id, physical_id FROM cache_generation WHERE retired = 0`,
    )
    const storageIds: Record<string, string> = {}
    for (const id of ids) {
      const generation = generations.find((row) => row.logical_id === id)
      storageIds[id] = (generation?.physical_id as string | undefined) ?? id
    }
    for (const [index, collection] of history.collections.entries()) {
      for (const fact of collection.missing) {
        await host.rawExec(removeFactSql(storageIds[ids[index]!]!, fact))
      }
    }
    if (history.databaseDamage === `migrated-column`) {
      await host.rawExec(
        `ALTER TABLE applied_tx DROP COLUMN replay_requires_full_reload`,
      )
    }
    if (history.databaseDamage === `database-index`) {
      await host.rawExec(`DROP INDEX cache_generation_head`)
    }

    // Reload: the first tab alone, with a recorder and the history's seams.
    const log: Array<Logged> = []
    const startupCuts: Array<{ name: string; start: number; end: number }> = []
    const captureStartup = async (name: string, start: number) => {
      // Real Electron sends SQL notices separately from invoke replies. Drain
      // through this acknowledged cut before recording its numeric boundary.
      await host.flushRecord?.()
      startupCuts.push({ name, start, end: log.length })
    }
    let reconciliation: ReloadReconciliationObservation | undefined
    let writerWait: ReloadWriterWaitObservation | undefined
    const writerWaitDiagnostics: Array<{
      checkpoint: string
      error: MetadataDiagnosticError
    }> = []
    let termDuringHold: boolean | undefined
    let leaderHeldCommitAtClose: boolean | undefined
    let sourceCommitSettledMs: number | undefined
    let needSettled: boolean | undefined
    let followerLeadsAll: boolean | undefined
    let rotatedStorageId: string | undefined
    await host.record((sql, params) =>
      log.push({ sql: sql.replace(/\s+/g, ` `).trim(), params }),
    )
    cleanups.push(() => host.record(null))
    if (host.controlsLatency) host.setStatementLatency(history.statementLatency)
    cleanups.push(() => host.setStatementLatency(0))
    let preloadsCalled = false
    let preloadsCalledAtEveryGrant = true
    let followerHold: HeldCall | undefined
    let grantsWhileFollowerReadHeld = 0
    let termsWhileFollowerReadHeld = 0
    // A write queued at a grant: the second eager Collection's grant waits
    // until the first one's write is held in flight.
    const queuedWrite =
      history.need === `write-queued-at-grant`
        ? {
            writer: ids[0]!,
            gated:
              ids[
                history.collections.findIndex(
                  (c, index) => index > 0 && c.kind === `eager`,
                )
              ]!,
            hold: host.seams.holdFirstWrite(ids[0]!),
          }
        : undefined
    if (queuedWrite) cleanups.push(queuedWrite.hold.uninstall)
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    cleanups.push(() => openGate())
    let grantedWhileWriteHeld: boolean | undefined
    // A local write issued before its grant: the writer's first grant waits
    // until the write is issued.
    const writeBeforeGrant = history.need === `local-write-before-grant`
    let writeIssued = false
    let writeIssuedAtGrant: boolean | undefined
    const gated = queuedWrite?.gated ?? (writeBeforeGrant ? ids[0] : undefined)
    cleanups.push(
      delayLeaderGrants(
        dbName,
        history.grantTasks,
        (storageId) => {
          preloadsCalledAtEveryGrant &&= preloadsCalled
          if (followerHold?.isHeld()) grantsWhileFollowerReadHeld++
          // Only the first tab's grant meets the gate; a later takeover
          // grant for the same Collection does not.
          if (storageId === queuedWrite?.gated) {
            grantedWhileWriteHeld ??= queuedWrite.hold.isHeld()
          }
          if (writeBeforeGrant && storageId === ids[0]) {
            writeIssuedAtGrant ??= writeIssued
          }
        },
        (storageId) => (storageId === gated ? gate : undefined),
      ),
    )
    const heldId = heldCollection(history)
    const hold =
      heldId === undefined
        ? undefined
        : host.seams.holdFirstRowSnapshot(ids[heldId]!)
    if (hold) cleanups.push(hold.uninstall)

    // A real writer Web Lock blocks election after the scheduler barrier.
    // Storage remains open until the queued callbacks have actually drained.
    const writerName = `tsdb:writer:${dbName}`
    let releaseWriter!: () => void
    const writerRelease = new Promise<void>((resolve) => {
      releaseWriter = resolve
    })
    let writerHeld!: () => void
    const writerAcquired = new Promise<void>((resolve) => {
      writerHeld = resolve
    })
    const heldWriter = history.writerWait
      ? navigator.locks.request(writerName, async () => {
          writerHeld()
          await writerRelease
        })
      : undefined
    if (heldWriter) {
      cleanups.push(async () => {
        releaseWriter()
        await heldWriter
      })
      await writerAcquired
    }
    const readTerms = async (
      output: Array<number> = [],
      phase: `baseline` | `final` | `reopened` = `baseline`,
    ) => {
      for (const [index, id] of ids.entries()) {
        if (
          phase === `final` &&
          history.writerWaitDiagnosticFault === `partial-term` &&
          index === 1
        )
          throw new Error(`injected writer-wait later term read failure`)
        const rows = await host.rawQuery(
          `SELECT latest_term FROM leader_term WHERE collection_id = ?`,
          [storageIds[id]!],
        )
        output.push(Number(rows[0]?.latest_term ?? 0))
        if (
          phase === `final` &&
          history.writerWaitDiagnosticFault === `partial-term` &&
          index === 0
        )
          output[0] = baselineTerms[0]!
      }
      return output
    }
    const readContents = async (
      output: Array<ReloadWriterContents> = [],
      phase: `before` | `after` | `reopened` = `before`,
    ) => {
      for (const [index, id] of ids.entries()) {
        const storageId = storageIds[id]!
        const cut: ReloadWriterContents = {}
        output.push(cut)
        cut.rows = structuredClone(
          await host.rawQuery(
            `SELECT key, value, metadata, row_version FROM "${createPersistedTableName(storageId, `c`)}" ORDER BY key`,
          ),
        )
        if (
          phase === `after` &&
          history.writerWaitDiagnosticFault === `partial-contents` &&
          index === 0
        ) {
          cut.rows = cut.rows.map((row, at) =>
            at === 0 ? { ...row, metadata: `wrong partial metadata` } : row,
          )
          throw new Error(`injected writer-wait later content read failure`)
        }
        cut.metadata = structuredClone(
          await host.rawQuery(
            `SELECT key, value FROM collection_metadata WHERE collection_id = ? ORDER BY key`,
            [storageId],
          ),
        )
        cut.version = structuredClone(
          await host.rawQuery(
            `SELECT latest_row_version, key_set_evidence_available, key_set_evidence_incompatible, source_progress_incompatible FROM collection_version WHERE collection_id = ?`,
            [storageId],
          ),
        )
        cut.expectedKeys = structuredClone(
          await host.rawQuery(
            `SELECT key FROM collection_expected_keys WHERE collection_id = ? ORDER BY key`,
            [storageId],
          ),
        )
        cut.epoch = structuredClone(
          await host.rawQuery(
            `SELECT reset_epoch FROM collection_reset_epoch WHERE collection_id = ?`,
            [storageId],
          ),
        )
      }
      return output
    }
    const baselineTerms = history.writerWait ? await readTerms() : []

    const leader = await host.openTab(dbName)
    const leaderCapabilities = new Map<number, RecoveryCapability>()
    const leaderCollections = openCollections(
      leader.persistence,
      history,
      ids,
      (index) => (history.collections[index]!.schemaChange ? 2 : 1),
      leaderCapabilities,
    )
    let leaderOpen = true
    cleanups.push(async () => {
      if (leaderOpen) {
        leaderOpen = false
        await closeTab(leader, leaderCollections)
      }
    })
    // Release first on a failed premise too, before closing the receiving storage.
    if (heldWriter)
      cleanups.push(async () => {
        releaseWriter()
        await heldWriter
      })
    const preloads = leaderCollections.map((collection) => collection.preload())
    preloadsCalled = true
    for (const preload of preloads) void preload.catch(() => undefined)

    if ((history.need === `local-write` || writeBeforeGrant) && hold) {
      await waitFor(hold.isHeld, `held startup read`)
      await preloads[0]
      const write = leaderCollections[0]!
        .insert({ id: `local`, title: `l` })
        .when(`settled`)
      writeIssued = true
      // The write asks for its route within a few tasks; then it is granted.
      for (let task = 0; task < 5; task++) await nextTask()
      openGate()
      const writer = storageIds[ids[0]!]!
      await holdUntilTermOrElapsed(
        () => log.some((entry) => isTermFor(entry, writer)),
        2_000,
      )
      termDuringHold =
        hold.isHeld() && log.some((entry) => isTermFor(entry, writer))
      hold.release()
      await write
      needSettled = true
    }
    if (queuedWrite) {
      await preloads[0]
      await waitFor(
        () => leader.isLeader(queuedWrite.writer),
        `writer leadership`,
      )
      const write = leaderCollections[0]!
        .insert({ id: `local`, title: `l` })
        .when(`settled`)
      await waitFor(queuedWrite.hold.isHeld, `held queued write`)
      openGate()
      await waitFor(
        () => grantedWhileWriteHeld !== undefined,
        `gated grant during the held write`,
      )
      await holdUntilTermOrElapsed(() =>
        log.some((entry) => isTermFor(entry, queuedWrite.gated)),
      )
      queuedWrite.hold.release()
      await write
      needSettled = true
    }
    if (history.lifecycle === `dispose-while-waiting` && hold) {
      // The tab closes while a startup read is still queued: its coordinator
      // and connection close first and must not wait for that read. A
      // Collection's own cleanup may wait for queued work, as any write does.
      await waitFor(hold.isHeld, `held startup read`)
      leaderOpen = false
      await Promise.race([
        leader.close(),
        waitFor(() => false, `tab close while terms wait`),
      ])
      hold.release()
      await Promise.allSettled(preloads)
      for (const collection of leaderCollections) {
        await collection.cleanup().catch(() => undefined)
      }
      return await finish()
    }
    await Promise.all(preloads)
    if (history.writerWait) {
      let pendingWriters = 0
      // A time bound here diagnoses missing setup; it is never a law kill.
      const deadline = Date.now() + 15_000
      for (;;) {
        const inventory = await navigator.locks.query()
        pendingWriters =
          inventory.pending?.filter((lock) => lock.name === writerName)
            .length ?? 0
        if (pendingWriters === ids.length) break
        if (Date.now() >= deadline)
          throw new Error(
            `unreached premise: every election waits for the real writer lock`,
          )
        await nextTask()
      }
      await host.flushRecord?.()
      const reservationsBeforeRelease = log.filter((entry) =>
        ids.some((id) => isTermFor(entry, storageIds[id]!)),
      ).length
      await captureStartup(`leader startup`, 0)
      const before = await readContents()
      const seededEvidence = before.every(
        (value) =>
          value.rows?.some(
            (row) => row.metadata !== undefined && row.metadata !== null,
          ) &&
          value.metadata?.some(
            (entry) =>
              entry.key === `writer:token` &&
              entry.value !== undefined &&
              entry.value !== null,
          ) &&
          value.expectedKeys?.some((row) => row.key === `s:row`),
      )
      const disposedBeforeRelease =
        history.lifecycle === `dispose-while-waiting`
      if (disposedBeforeRelease) {
        await Promise.all(
          leaderCollections.map((collection) => collection.cleanup()),
        )
        leader.disposeCoordinator()
      }
      releaseWriter()
      await heldWriter
      if (disposedBeforeRelease) {
        const drainDeadline = Date.now() + 15_000
        for (;;) {
          const inventory = await navigator.locks.query()
          if (
            ![...(inventory.held ?? []), ...(inventory.pending ?? [])].some(
              (lock) =>
                lock.name === writerName ||
                lock.name?.startsWith(`tsdb:leader:${dbName}:`),
            )
          )
            break
          if (Date.now() >= drainDeadline)
            throw new Error(
              `unreached checkpoint: disposed election callbacks did not drain`,
            )
          await nextTask()
        }
      } else {
        await waitFor(
          () => ids.every((id) => leader.isLeader(storageIds[id]!)),
          `live elections after writer release`,
        )
      }
      await host.flushRecord?.()
      const finalTerms: Array<number> = []
      // Freeze the deciding durable cut before any fallible close/reopen or
      // diagnostic read. An empty reopened certificate means not observed.
      writerWait = {
        startupComplete: true,
        seededEvidence,
        pendingWriters,
        reservationsBeforeRelease,
        disposedBeforeRelease,
        drained: true,
        baselineTerms,
        finalTerms,
        reopenedTerms: [],
        contents: { before },
      }
      try {
        await readTerms(finalTerms, `final`)
        if (
          history.writerWaitDiagnosticFault &&
          history.writerWaitDiagnosticFault !== `partial-term` &&
          history.writerWaitDiagnosticFault !== `partial-contents`
        ) {
          if (history.writerWaitDiagnosticFault === `term`)
            writerWait.finalTerms = [...baselineTerms]
          if (history.writerWaitDiagnosticFault === `contents`)
            writerWait.contents.after = before.map((content, index) =>
              index === 0
                ? {
                    ...content,
                    rows: content.rows?.map((row) => ({
                      ...row,
                      metadata: `wrong captured metadata`,
                    })),
                  }
                : content,
            )
          throw new Error(`injected writer-wait post-drain diagnostic failure`)
        }
        const after: Array<ReloadWriterContents> = []
        writerWait.contents.after = after
        await readContents(after, `after`)
        leaderOpen = false
        await closeTab(leader, leaderCollections)
        await host.reopenReadConnection?.()
        const reopenedTerms: Array<number> = []
        writerWait.reopenedTerms = reopenedTerms
        await readTerms(reopenedTerms, `reopened`)
        const reopened: Array<ReloadWriterContents> = []
        writerWait.contents.reopened = reopened
        await readContents(reopened, `reopened`)
        return await finish()
      } catch (error) {
        writerWaitDiagnostics.push({
          checkpoint: `after writer callbacks drained`,
          error: captureMetadataDiagnosticError(error),
        })
        return snapshotObservation([...log], {}, {}, false, false)
      }
    }
    await waitFor(
      () => ids.every((id) => leader.isLeader(storageIds[id]!)),
      `reloaded leaders`,
    )
    await captureStartup(`leader startup`, 0)
    if (history.lifecycle === `restart`) {
      const start = log.length
      await leaderCollections[0]!.cleanup()
      await leaderCollections[0]!.preload()
      await waitFor(
        () => leader.isLeader(storageIds[ids[0]!]!),
        `restarted leader`,
      )
      await captureStartup(`leader restart`, start)
    }
    // A managed source starts a scoped recovery, which rotates its cache
    // generation and subscribes again under the new physical ID.
    const rotated = rotatedCollection(history)
    if (rotated !== undefined) {
      await waitFor(
        () => leaderCapabilities.has(rotated),
        `managed persistence capability`,
      )
      await leaderCapabilities.get(rotated)!.startScopedRecovery?.()
      const heads = await host.rawQuery(
        `SELECT physical_id FROM cache_generation
         WHERE logical_id = ? AND retired = 0`,
        [ids[rotated]!],
      )
      rotatedStorageId = heads[0]?.physical_id as string | undefined
      await waitFor(
        () =>
          rotatedStorageId !== undefined && leader.isLeader(rotatedStorageId),
        `rotated generation leader`,
      ).catch(() => undefined) // the comparison reports a missing term
    }
    await host.flushRecord?.()
    const reloadLog = [...log]

    // A second tab opens after the first is ready, as a follower.
    if (followerOpens(history)) {
      const followerStartupStart = log.length
      const follower = await host.openTab(dbName)
      const followerSources = new Map<number, SourceControls>()
      const followerCapabilities = new Map<number, RecoveryCapability>()
      const heldPeerNotices: Array<() => void> = []
      const heldSourceNotices: Array<() => void> = []
      const peerTransactionIds = new Set<string>()
      const sourceTransactionIds = new Set<string>()
      let sourceReconciliationEntered = false
      const coordinator = follower.persistence.coordinator
      if (coordinator) {
        const subscribe = coordinator.subscribe.bind(coordinator)
        coordinator.subscribe = (id, listener) =>
          subscribe(id, (message) => {
            const payload = message.payload
            if (
              payload !== null &&
              typeof payload === `object` &&
              `type` in payload &&
              payload.type === `tx:committed` &&
              `txId` in payload &&
              typeof payload.txId === `string`
            ) {
              const heldNotices = peerTransactionIds.has(payload.txId)
                ? heldPeerNotices
                : sourceTransactionIds.has(payload.txId) &&
                    !sourceReconciliationEntered
                  ? heldSourceNotices
                  : undefined
              if (heldNotices) {
                heldNotices.push(() => listener(message))
                return
              }
            }
            listener(message)
          })
        cleanups.push(() => {
          coordinator.subscribe = subscribe
        })
      }
      // Delayed transport is legal. Release it after observations, even when
      // the comparison fails, so this premise never leaks a pending callback.
      cleanups.push(() => {
        for (const deliver of heldPeerNotices.splice(0)) deliver()
        for (const deliver of heldSourceNotices.splice(0)) deliver()
      })
      const followerCollections = openCollections(
        follower.persistence,
        history,
        ids,
        (index) => (history.collections[index]!.schemaChange ? 2 : 1),
        followerCapabilities,
        followerSources,
      )
      let followerOpen = true
      cleanups.push(async () => {
        if (followerOpen) await closeTab(follower, followerCollections)
        else {
          for (const collection of followerCollections) {
            await collection.cleanup().catch(() => undefined)
          }
        }
      })
      await Promise.all(
        followerCollections.map((collection) => collection.preload()),
      )
      await captureStartup(`follower startup`, followerStartupStart)
      const lastEager = history.collections
        .flatMap((collection, index) =>
          collection.kind === `eager` ? [index] : [],
        )
        .at(-1)!
      if (history.need === `follower-write`) {
        await followerCollections[lastEager]!.insert({
          id: `f`,
          title: `f`,
        }).when(`settled`)
        needSettled = true
      }
      if (history.need === `bystander-write`) {
        // A third tab comes and goes while the first tab leads. Its request
        // reaches the follower too.
        const start = log.length
        const bystander = await host.openTab(dbName)
        const bystanderCollections = openCollections(
          bystander.persistence,
          history,
          ids,
          (index) => (history.collections[index]!.schemaChange ? 2 : 1),
        )
        await Promise.all(
          bystanderCollections.map((collection) => collection.preload()),
        )
        await captureStartup(`bystander startup`, start)
        await bystanderCollections[lastEager]!.insert({
          id: `b`,
          title: `b`,
        }).when(`settled`)
        await closeTab(bystander, bystanderCollections)
        needSettled = true
      }
      const followerLeads = () =>
        ids.every((id) => follower.isLeader(storageIds[id]!))
      /**
       * Closes the leader tab while `held` keeps a follower read queued,
       * counts the follower terms written while it stays held, then releases
       * it.
       */
      const takeOverWhileHeld = async (held: HeldCall) => {
        followerHold = held
        const termsBefore = log.length
        const followerTerms = () =>
          log
            .slice(termsBefore)
            .filter((entry) =>
              ids.some((id) => isTermFor(entry, storageIds[id]!)),
            ).length
        leaderOpen = false
        await closeTab(leader, leaderCollections)
        await waitFor(
          () => grantsWhileFollowerReadHeld >= ids.length,
          `takeover grants while the follower read is held`,
        ).catch(() => undefined)
        await holdUntilTermOrElapsed(() => followerTerms() > 0)
        termsWhileFollowerReadHeld = followerTerms()
        held.release()
      }
      if (history.lifecycle === `takeover`) {
        leaderOpen = false
        await closeTab(leader, leaderCollections)
        await waitFor(followerLeads, `follower takeover`)
        followerLeadsAll = true
      }
      if (history.lifecycle === `takeover-while-read-held`) {
        // The follower restarts its first eager Collection and holds that
        // read, so every takeover grant arrives while a read is queued.
        const restarted = history.collections.findIndex(
          (c) => c.kind === `eager`,
        )
        const held = host.seams.holdFirstRowSnapshot(
          storageIds[ids[restarted]!]!,
        )
        cleanups.push(held.uninstall)
        const start = log.length
        await followerCollections[restarted]!.cleanup()
        const restart = followerCollections[restarted]!.preload()
        await waitFor(held.isHeld, `held follower read`)
        await takeOverWhileHeld(held)
        await restart
        await waitFor(followerLeads, `follower takeover`)
        followerLeadsAll = true
        await captureStartup(`follower restart`, start)
      }
      if (
        history.lifecycle === `takeover-with-commit-queued` ||
        history.lifecycle === `takeover-with-commit-unanswered`
      ) {
        // The follower's live query reads a subset of its first managed
        // Collection. Its source commits while that read is held, so the
        // commit is queued behind the read and is flushed in its scope.
        const sourced = history.collections.findIndex(
          (c) => c.kind === `managed`,
        )
        const storageId = storageIds[ids[sourced]!]!
        const earlierPeer =
          history.reconciliation?.peer === `earlier-different-key`
        const source = followerSources.get(sourced)!
        const commit = (id: string) => {
          source.begin()
          const row = {
            id,
            title:
              id === `source` && history.reconciliation
                ? `source-${history.reconciliation.value}`
                : id,
          }
          source.write({
            type: `insert`,
            // The reconciled row is written as a class instance; storage
            // holds it as a plain record with the same fields (#2088).
            value:
              id === `source` && history.reconciliation
                ? Object.assign(new ReconciledSourceRow(), row)
                : row,
          })
          return source.commit()
        }
        const durable = async (id: string) =>
          (
            await host.rawQuery(
              `SELECT 1 AS found FROM "${createPersistedTableName(storageId, `c`)}" WHERE key = ?`,
              [`s:${id}`],
            )
          ).length > 0
        // A long-lived follower knows its leader's route. Its first commit
        // through the leader teaches it, so the departed leader's route is
        // the one the follower holds when the leader closes.
        commit(`warm`)
        if (
          (await settledWithin(() => durable(`warm`), 15_000)) === undefined
        ) {
          throw new Error(`timed out waiting for the follower's first commit`)
        }
        const held = host.seams.holdFirstSubsetLoad(storageId)
        cleanups.push(held.uninstall)
        // Capture only subscriptions this query really creates. Their current
        // replay promises establish completion without requesting more data.
        const querySource = followerCollections[sourced]!
        const querySourceSubscriptions: Array<
          ReturnType<typeof querySource.subscribeChanges>
        > = []
        const subscribeToQuerySource =
          querySource.subscribeChanges.bind(querySource)
        querySource.subscribeChanges = (...args) => {
          const subscription = subscribeToQuerySource(...args)
          querySourceSubscriptions.push(subscription)
          return subscription
        }
        cleanups.push(() => {
          querySource.subscribeChanges = subscribeToQuerySource
        })
        const query = createLiveQueryCollection({
          query: (q) =>
            q
              .from({ row: followerCollections[sourced]! })
              .select(({ row }) => ({ id: row.id, title: row.title })),
        })
        cleanups.push(() => query.cleanup())
        // This models a live consumer throughout the real 10 s RPC timeout.
        // Preload owns only initial readiness; afterward an unobserved live
        // query can be collected at its default 5 s retention deadline.
        const querySubscription = query.subscribeChanges(() => {})
        cleanups.push(() => querySubscription.unsubscribe())
        let queryLoad: ReloadReconciliationObservation[`queryLoad`] = `pending`
        const loaded = query.preload().then(
          () => {
            queryLoad = `fulfilled`
          },
          () => {
            queryLoad = `rejected`
          },
        )
        await waitFor(held.isHeld, `held follower subset read`)
        let receipt: ReloadReconciliationObservation[`receipt`] = `pending`
        const sourceOutcome = (): ReloadReconciliationObservation[`receipt`] =>
          receipt
        let receiptError: ReloadReconciliationObservation[`receiptError`]
        let beforeSourceRows: Array<Row> = []
        const commitSource = () => {
          beforeSourceRows = [
            ...followerCollections[sourced]!.base.values(),
          ].map((row) => ({ ...row }))
          const sourceReceipt = commit(`source`)
          void Promise.resolve(sourceReceipt).then(
            () => {
              receipt = `fulfilled`
            },
            (error: unknown) => {
              receipt = `rejected`
              receiptError =
                error instanceof Error
                  ? {
                      name: error.name,
                      message: error.message,
                      ...(`code` in error ? { code: error.code } : {}),
                    }
                  : { name: typeof error, message: String(error) }
            },
          )
        }
        if (!earlierPeer) commitSource()
        let reconciliationStart: number | undefined
        let reconciledExistingId = false
        let sourceDurableAtClose = false
        let knownRows: Array<Row> = []
        let peerCommitted = false
        let peerCommittedBeforeSource = false
        const commitPeer = async () => {
          if (!history.reconciliation || history.reconciliation.peer === `none`)
            return
          // This is a real peer source transaction. Withhold only its
          // direct notice to the requester; the exact-ID result must not
          // imply that the requester's public prefix includes this write.
          const startupStart = log.length
          const peer = await host.openTab(dbName)
          const peerSources = new Map<number, SourceControls>()
          const peerCollections = openCollections(
            peer.persistence,
            history,
            ids,
            (index) => (history.collections[index]!.schemaChange ? 2 : 1),
            new Map(),
            peerSources,
          )
          cleanups.push(() => closeTab(peer, peerCollections))
          const peerCoordinator = peer.persistence.coordinator
          if (!peerCoordinator) throw new Error(`The peer has no coordinator`)
          const apply =
            peerCoordinator.requestApplyCommittedTx.bind(peerCoordinator)
          peerCoordinator.requestApplyCommittedTx = (...request) => {
            peerTransactionIds.add(request[1].txId)
            return apply(...request)
          }
          let peerStartupSettled = false
          const startup = Promise.all(
            peerCollections.map((collection) => collection.preload()),
          ).finally(() => {
            peerStartupSettled = true
          })
          void startup.catch(() => undefined)
          await waitFor(
            () => peerStartupSettled,
            `peer startup before source reconciliation`,
          )
          await startup
          await captureStartup(`reconciliation peer startup`, startupStart)
          const peerSource = peerSources.get(sourced)!
          peerSource.begin()
          peerSource.write({
            type: `insert`,
            value: {
              id:
                history.reconciliation.peer === `same-key` ? `source` : `peer`,
              title: `peer-${history.reconciliation.value}`,
            },
          })
          let peerSettled = false
          const peerFailure: { failed: boolean; error: unknown } = {
            failed: false,
            error: undefined,
          }
          void Promise.resolve(peerSource.commit()).then(
            () => {
              peerSettled = true
            },
            (error: unknown) => {
              peerFailure.failed = true
              peerFailure.error = error
              peerSettled = true
            },
          )
          await waitFor(
            () => peerSettled,
            `peer commit before source reconciliation`,
          )
          if (peerFailure.failed) throw peerFailure.error
          peerCommitted = true
          await waitFor(
            () => heldPeerNotices.length > 0,
            `withheld peer source notice`,
          )
        }
        if (earlierPeer) {
          // Finish the query's initial read before the peer writes. Otherwise
          // that first read would supply the missing prefix without a notice.
          held.release()
          await loaded
          await commitPeer()
          peerCommittedBeforeSource = await durable(`peer`)
          if (!coordinator)
            throw new Error(`The source has no receiving coordinator`)
          const apply = coordinator.requestApplyCommittedTx.bind(coordinator)
          coordinator.requestApplyCommittedTx = (...request) => {
            // A later own notice could backfill the earlier journal entry.
            // Withhold original delivery only until reconciliation starts;
            // a later delivery may recover rows through any correct strategy.
            sourceTransactionIds.add(request[1].txId)
            return apply(...request)
          }
          cleanups.push(() => {
            coordinator.requestApplyCommittedTx = apply
          })
        }
        if (history.lifecycle === `takeover-with-commit-unanswered`) {
          if (!coordinator?.reconcileCommittedTx)
            throw new Error(
              `The receiving coordinator cannot reconcile source commits`,
            )
          const reconcile = coordinator.reconcileCommittedTx.bind(coordinator)
          coordinator.reconcileCommittedTx = async (...args) => {
            sourceReconciliationEntered = true
            await host.flushRecord?.()
            reconciliationStart = log.length
            knownRows = [...followerCollections[sourced]!.base.values()].map(
              (row) => ({ ...row }),
            )
            const response = await reconcile(...args)
            reconciledExistingId = response.ok && response.alreadyApplied
            return response
          }
          cleanups.push(() => {
            coordinator.reconcileCommittedTx = reconcile
          })
        }
        let released: number
        if (history.lifecycle === `takeover-with-commit-queued`) {
          await takeOverWhileHeld(held)
          released = Date.now()
        } else {
          // A reconciliation history loses the actual transport reply after
          // the durable adapter and server dispatch return. A later peer can
          // therefore commit through the still-live leader before it closes.
          // The earlier-prefix case already committed its peer and completed
          // the query read; issue its own source only after installing this seam.
          // Injecting that peer inside the requester's reconciliation would
          // make it wait behind the hydration scope awaiting this receipt.
          const lostReply = history.reconciliation
            ? withholdFirstCommitReply(dbName, storageId)
            : undefined
          const leaderWrite = lostReply
            ? undefined
            : host.seams.holdFirstWrite(storageId)
          cleanups.push((lostReply ?? leaderWrite!).uninstall)
          released = Date.now()
          if (earlierPeer) commitSource()
          else held.release()
          const unanswered = lostReply ?? leaderWrite!
          await waitFor(unanswered.isHeld, `leader holding the commit reply`)
          sourceDurableAtClose = await durable(`source`)
          if (!earlierPeer) await commitPeer()
          leaderOpen = false
          await leader.close()
          leaderHeldCommitAtClose = unanswered.isHeld()
          lostReply?.discard()
          leaderWrite?.release()
          for (const collection of leaderCollections) {
            await collection.cleanup().catch(() => undefined)
          }
        }
        // A bound past a wrong design's stall, but under the RPC retry
        // budget, so a stalled run is reported, not timed out.
        const bound =
          history.lifecycle === `takeover-with-commit-queued`
            ? COMMIT_QUEUED_BOUND_MS
            : COMMIT_UNANSWERED_BOUND_MS
        const settled = await settledWithin(
          async () => followerLeads() && (await durable(`source`)),
          bound - (Date.now() - released),
        )
        followerLeadsAll = followerLeads()
        if (settled === undefined) {
          // A stalled follower is closed at once, so its pending work ends
          // and the comparison reports the stall.
          followerOpen = false
          await follower.close()
        } else {
          sourceCommitSettledMs = Date.now() - released
        }
        await loaded
        if (history.lifecycle === `takeover-with-commit-unanswered`) {
          await settledWithin(
            async () => sourceOutcome() !== `pending`,
            COMMIT_UNANSWERED_BOUND_MS,
          )
          // A metadata-only scan is an observation barrier on the source's
          // apply mutex. These histories write no row metadata, so it returns
          // no row and cannot repair the public result. Its one SQL statement
          // is excluded from the measured work; queued recovery work is kept.
          if (sourceOutcome() !== `pending`) {
            const scan = followerCapabilities.get(sourced)?.scanPersistedRows
            if (!scan)
              throw new Error(`The source has no persisted scan capability`)
            await scan({ metadataOnly: true })
          }
          await host.flushRecord?.()
          const durableRows = await host.rawQuery(
            `SELECT value FROM "${createPersistedTableName(storageId, `c`)}" ORDER BY key`,
          )
          const sourceRowPlain =
            Object.getPrototypeOf(
              followerCollections[sourced]!.base.get(`source`),
            ) === Object.prototype
          const rowsAtSourceCut = [
            ...followerCollections[sourced]!.base.values(),
          ].map((row) => ({ ...row }))
          const statusAtSourceCut = followerCollections[sourced]!.status
          const errorsAtSourceCut =
            followerCollections[sourced]!.health.hasErrors
          const queryAtSourceCut = {
            rows: query.toArray.map((row) => ({ ...row })),
            isLoadingSubset: query.isLoadingSubset,
            sourceStatuses: querySourceSubscriptions.map(
              (subscription) => subscription.status,
            ),
          }
          // A source receipt does not finish a live query's truncate replay.
          // Its prior complete snapshot is allowed while that replay loads.
          // Await only replay work already accepted by this query, keeping
          // the earlier source observation unchanged even if that work writes.
          let queryReplayDeadline: ReturnType<typeof setTimeout> | undefined
          const queryReplays = await Promise.race([
            Promise.allSettled(
              querySourceSubscriptions.flatMap((subscription) => {
                const pending = subscription.pendingTruncateReplacement
                return pending ? [pending] : []
              }),
            ),
            // A stalled receiving premise must return the earlier source
            // result, so its semantic failure survives this later deadline.
            new Promise<undefined>((resolve) => {
              queryReplayDeadline = setTimeout(() => resolve(undefined), 15_000)
            }),
          ])
          clearTimeout(queryReplayDeadline)
          await host.flushRecord?.()
          const rowReads =
            reconciliationStart === undefined
              ? []
              : log
                  .slice(reconciliationStart)
                  .filter((entry) => readsRowsFor(entry, storageId))
          const observerRead = rowReads
            .map((entry) => entry.sql.endsWith(`WHERE metadata IS NOT NULL`))
            .lastIndexOf(true)
          if (observerRead >= 0) rowReads.splice(observerRead, 1)
          reconciliation = {
            entered: reconciliationStart !== undefined,
            alreadyApplied: reconciledExistingId,
            sourceDurableAtClose,
            peerCommitted,
            peerNoticeHeld: heldPeerNotices.length > 0,
            peerCommittedBeforeSource,
            sourceNoticeHeld: heldSourceNotices.length > 0,
            beforeSourceRows,
            knownRows,
            rows: rowsAtSourceCut,
            sourceRowPlain,
            queryRows: query.toArray.map((row) => ({ ...row })),
            queryIsLoadingSubset: query.isLoadingSubset,
            queryReplaysSettled: queryReplays !== undefined,
            queryReplaysFulfilled:
              queryReplays?.every((result) => result.status === `fulfilled`) ??
              false,
            queryAtSourceCut,
            durableRows: durableRows.map(
              (row) => JSON.parse(String(row.value)) as Row,
            ),
            receipt: sourceOutcome(),
            ...(receiptError ? { receiptError } : {}),
            status: statusAtSourceCut,
            hasErrors: errorsAtSourceCut,
            queryStatus: query.status,
            queryHasErrors: query.health.hasErrors,
            queryLoad,
            rowReads,
          }
        }
      }
    }
    return await finish(reloadLog)

    async function finish(
      reloadLog?: ReadonlyArray<Logged>,
    ): Promise<ReloadObservation> {
      await host.record(null)
      const firstReload = reloadLog ?? [...log]
      const factsPresent: Record<string, boolean> = {}
      const storedRow: Record<string, boolean> = {}
      for (const [index, id] of ids.entries()) {
        const storageId = storageIds[id]!
        // A rotated Collection's setup facts belong to its new generation.
        factsPresent[id] = await setupFactsPresent(
          host,
          index === rotatedCollection(history) && rotatedStorageId
            ? rotatedStorageId
            : storageId,
        )
        if (history.collections[index]!.kind === `eager`) {
          const rows = await host.rawQuery(
            `SELECT 1 AS found FROM "${createPersistedTableName(storageId, `c`)}" WHERE key = ?`,
            [`s:row`],
          )
          storedRow[id] = rows.length > 0
        }
      }
      const migrated = await host.rawQuery(
        `SELECT 1 AS found FROM sqlite_master
         WHERE name = 'applied_tx' AND sql LIKE '%replay_requires_full_reload%'`,
      )
      const headIndex = await host.rawQuery(
        `SELECT 1 AS found FROM sqlite_master WHERE name = 'cache_generation_head'`,
      )
      return snapshotObservation(
        firstReload,
        factsPresent,
        storedRow,
        migrated.length > 0 && headIndex.length > 0,
      )
    }
    // Unknown inspection facts stay absent; a later diagnostic never fabricates
    // successful setup and cannot replace an already captured term mismatch.
    function snapshotObservation(
      firstReload: ReadonlyArray<Logged>,
      factsPresent: Record<string, boolean> = {},
      storedRow: Record<string, boolean> = {},
      databaseFactsPresent = false,
      inspectionComplete = true,
    ): ReloadObservation {
      return {
        databaseFactsPresent,
        inspectionComplete,
        adapterPerTab: host.adapterPerTab,
        ids,
        storageIds,
        reloadLog: firstReload,
        log: [...log],
        startupCuts: [...startupCuts],
        ...(reconciliation ? { reconciliation } : {}),
        ...(writerWait ? { writerWait } : {}),
        ...(writerWaitDiagnostics.length
          ? { writerWaitDiagnostics: [...writerWaitDiagnostics] }
          : {}),
        preloadsCalledAtEveryGrant,
        termDuringHold,
        needSettled,
        followerLeadsAll,
        grantsWhileFollowerReadHeld,
        termsWhileFollowerReadHeld,
        grantedWhileWriteHeld,
        writeIssuedAtGrant,
        leaderHeldCommitAtClose,
        sourceCommitSettledMs,
        rotatedStorageId,
        factsPresent,
        storedRow,
      }
    }
  }, [() => withOracleCleanup(() => undefined, [...cleanups].reverse())])
}

function isTakeover(history: ReloadHistory): boolean {
  return history.lifecycle.startsWith(`takeover`)
}

/** Whether a follower tab opens after the first tab is ready. */
function followerOpens(history: ReloadHistory): boolean {
  return (
    history.need === `follower-write` ||
    history.need === `bystander-write` ||
    isTakeover(history)
  )
}

/** The rotated Collection: the first managed one, when the history rotates. */
function rotatedCollection(history: ReloadHistory): number | undefined {
  if (history.lifecycle !== `rotate`) return undefined
  const index = history.collections.findIndex((c) => c.kind === `managed`)
  return index === -1 ? undefined : index
}

/** The held read: the last eager Collection, when the history holds one. */
function heldCollection(history: ReloadHistory): number | undefined {
  if (history.writerWait) return undefined
  if (
    history.need !== `local-write` &&
    history.need !== `local-write-before-grant` &&
    history.lifecycle !== `dispose-while-waiting`
  ) {
    return undefined
  }
  const eager = history.collections.flatMap((collection, index) =>
    collection.kind === `eager` ? [index] : [],
  )
  return eager.at(-1)
}

// ---------------------------------------------------------------------------
// Recorder classification: statement text only, no production helpers
// ---------------------------------------------------------------------------

function isTermFor(entry: Logged, storageId: string): boolean {
  // A committed write's position update also writes leader_term, with the
  // term it already holds; only a reservation adds one.
  return (
    entry.sql.startsWith(
      `INSERT INTO leader_term (collection_id, latest_term) VALUES (?, ? + 1)`,
    ) && entry.params[0] === storageId
  )
}

function isRowScanFor(entry: Logged, storageId: string): boolean {
  return entry.sql.startsWith(
    `SELECT key, value, metadata, row_version FROM "${createPersistedTableName(storageId, `c`)}"`,
  )
}

function readsRowsFor(entry: Logged, storageId: string): boolean {
  const table = `FROM "${createPersistedTableName(storageId, `c`)}"`
  return (
    entry.sql.startsWith(`SELECT key, value, metadata`) &&
    entry.sql.includes(table)
  )
}

function isRegistryReadFor(entry: Logged, storageId: string): boolean {
  return (
    entry.sql.startsWith(`SELECT table_name, tombstone_table_name`) &&
    entry.params[0] === storageId
  )
}

// A resume snapshot reads the reset epoch once, at its end. Its SQL shape
// alone says nothing about whether its caller is startup or later recovery.
function isSnapshotFor(entry: Logged, storageId: string): boolean {
  return (
    entry.sql.startsWith(`SELECT reset_epoch FROM collection_reset_epoch`) &&
    entry.params[0] === storageId
  )
}

export function reloadStartupSnapshotCounts(
  observed: ReloadObservation,
): Array<number> {
  const startupLog = observed.startupCuts.flatMap(({ start, end }) =>
    observed.log.slice(start, end),
  )
  return observed.ids.map(
    (id) =>
      startupLog.filter((entry) =>
        isSnapshotFor(entry, observed.storageIds[id]!),
      ).length,
  )
}

function isMetadataReadFor(entry: Logged, storageId: string): boolean {
  return (
    entry.sql.startsWith(`SELECT key, value FROM collection_metadata`) &&
    entry.params[0] === storageId
  )
}

function isClaimFor(entry: Logged, logicalId: string): boolean {
  return (
    entry.sql.startsWith(`INSERT INTO cache_generation_claim`) &&
    entry.params[1] === logicalId
  )
}

function isSetupStatementFor(entry: Logged, storageId: string): boolean {
  const row = createPersistedTableName(storageId, `c`)
  const tombstone = createPersistedTableName(storageId, `t`)
  if (/^CREATE (TABLE|INDEX|TRIGGER) IF NOT EXISTS/.test(entry.sql)) {
    return entry.sql.includes(`"${row}`) || entry.sql.includes(`"${tombstone}`)
  }
  return (
    /^INSERT INTO collection_(version|reset_epoch) .*DO NOTHING$/.test(
      entry.sql,
    ) && entry.params[0] === storageId
  )
}

// Database setup: DDL, writes, or schema reads on tables no Collection owns.
function isDatabaseSetupStatement(entry: Logged): boolean {
  // Connection settings such as journal_mode are per connection, not schema.
  if (/^PRAGMA table_info/.test(entry.sql)) return true
  if (/^(CREATE|ALTER) /.test(entry.sql)) {
    return !/"[ct]_[a-z0-9]+_[a-z0-9]+/.test(entry.sql)
  }
  return /^INSERT INTO schema_version /.test(entry.sql)
}

// ---------------------------------------------------------------------------
// The model and the comparison
// ---------------------------------------------------------------------------

type ExpectedCollection = {
  /** Undefined when the tab closes before the Collection's first read. */
  setupRuns: boolean | undefined
  storedRow: boolean | undefined
  registryReads: number | undefined
  rowScans: number | undefined
  snapshots: number | undefined
  terms: number
}

// Each eager tab reads its rows once, and each restart reads them once more.
// Query startup receivers share this work judgment rather than restating it.
export function expectedEagerRowScans(tabs: number, restarts: number): number {
  return tabs + restarts
}

export function expectedReload(
  history: ReloadHistory,
  topology: { adapterPerTab: boolean } = { adapterPerTab: true },
): {
  collections: Array<ExpectedCollection>
  tabs: number
  writerExemptFromOrder: number | undefined
} {
  // A bystander tab reads every Collection once, as the follower does.
  const tabs =
    1 +
    (followerOpens(history) ? 1 : 0) +
    (history.need === `bystander-write` ? 1 : 0) +
    (history.reconciliation && history.reconciliation.peer !== `none` ? 1 : 0)
  const followerRestarts =
    history.lifecycle === `takeover-while-read-held`
      ? history.collections.findIndex((c) => c.kind === `eager`)
      : -1
  const disposed = history.lifecycle === `dispose-while-waiting`
  const startupDisposed = disposed && !history.writerWait
  const held = heldCollection(history)
  return {
    tabs,
    // The first tab's own write needs its Collection's leader.
    writerExemptFromOrder:
      history.need === `local-write` ||
      history.need === `local-write-before-grant` ||
      history.need === `write-queued-at-grant`
        ? 0
        : undefined,
    collections: history.collections.map((collection, index) => {
      // A restart reads again; so does the follower's restart before takeover.
      const restarted =
        (history.lifecycle === `restart` && index === 0) ||
        index === followerRestarts
      const eager = collection.kind === `eager`
      // Setup and a schema reset happen at a Collection's first read. A tab
      // closed during the held read may never reach the reads queued behind
      // it: the held one, later eager ones, and every managed one, whose
      // read follows its claim.
      const tabsOnThisGeneration =
        index === rotatedCollection(history) ? 1 : tabs
      const neverRead =
        startupDisposed &&
        (index >= (held ?? Infinity) || collection.kind === `managed`)
      return {
        setupRuns: neverRead ? undefined : collection.missing.length > 0,
        storedRow: eager && !neverRead ? !collection.schemaChange : undefined,
        // Each tab's adapter reads the registry once; a restart reuses it.
        // A held first snapshot reads it after the hold, so a tab closed
        // during the hold may never read it.
        // A rotated generation's old ID is read only by the first tab; a
        // later tab opens on the new generation.
        registryReads: neverRead
          ? undefined
          : topology.adapterPerTab
            ? tabsOnThisGeneration
            : 1,
        // Each tab reads an eager Collection's rows once; a restart rereads.
        rowScans:
          eager && !startupDisposed
            ? expectedEagerRowScans(tabs, restarted ? 1 : 0)
            : undefined,
        // A held snapshot may or may not run after its tab closes.
        snapshots: startupDisposed
          ? undefined
          : (eager ? 2 : 1) * (tabsOnThisGeneration + (restarted ? 1 : 0)),
        // Each election reserves one term: the first tab's, a takeover's,
        // and a restart's.
        terms: disposed
          ? 0
          : 1 +
            (isTakeover(history) ? 1 : 0) +
            (history.lifecycle === `restart` && index === 0 ? 1 : 0),
      }
    }),
  }
}

/** One term per live election; none for a reservation still waiting at disposal. */
export function reloadWriterWaitTermViolations(
  history: ReloadHistory,
  cut: ReloadWriterWaitObservation | undefined,
): Array<string> {
  if (!cut) return []
  const violations: Array<string> = []
  history.collections.forEach((_collection, index) => {
    const baseline = cut.baselineTerms[index]
    const final = cut.finalTerms[index]
    const reopened = cut.reopenedTerms[index]
    if (baseline === undefined) return
    const disposed = history.lifecycle === `dispose-while-waiting`
    if (
      final !== undefined &&
      (disposed ? final !== baseline : final <= baseline)
    )
      violations.push(
        `reload-${index}: durable election term ${final}, expected ${disposed ? baseline : `greater than ${baseline}`}`,
      )
    if (reopened !== undefined && final !== undefined && reopened !== final)
      violations.push(
        `reload-${index}: reopened election term ${reopened}, expected ${final}`,
      )
  })
  return violations
}

/** Same lower-boundary judgment for the receiver and its trace calibrations. */
export function reloadWriterWaitViolations(
  history: ReloadHistory,
  actual: ReloadWriterWaitObservation | undefined,
): Array<string> {
  const violations: Array<string> = []
  if (history.writerWait) {
    const cut = actual
    if (
      !cut ||
      !cut.startupComplete ||
      !cut.seededEvidence ||
      !cut.drained ||
      cut.pendingWriters !== history.collections.length ||
      cut.reservationsBeforeRelease !== 0 ||
      cut.disposedBeforeRelease !==
        (history.lifecycle === `dispose-while-waiting`)
    ) {
      violations.push(
        `premise: missing complete startup and real writer-wait/disposal cut`,
      )
    }
    if (cut) {
      if (cut.contents.before.length !== history.collections.length)
        violations.push(`missing pre-release content certificate`)
      for (const observed of [cut.contents.after, cut.contents.reopened]) {
        observed?.forEach((content, index) => {
          for (const field of reloadWriterContentFields) {
            if (
              content[field] !== undefined &&
              JSON.stringify(content[field]) !==
                JSON.stringify(cut.contents.before[index]?.[field])
            )
              violations.push(
                `writer-wait election changed durable rows, metadata, row version or reset epoch: ${index}/${field}`,
              )
          }
        })
      }
      violations.push(...reloadWriterWaitTermViolations(history, cut))
      if (
        cut.baselineTerms.length !== history.collections.length ||
        cut.finalTerms.length > history.collections.length ||
        cut.reopenedTerms.length > history.collections.length
      )
        violations.push(`missing durable term certificate`)
    }
  }
  return violations
}

export function reloadViolations(
  history: ReloadHistory,
  observed: ReloadObservation,
  expected = expectedReload(history, observed),
  includeReconciliation = true,
): Array<string> {
  const violations: Array<string> = []
  violations.push(
    ...(observed.cleanupErrors ?? []).map(
      (error) => `receiver cleanup: ${error}`,
    ),
  )
  const { ids, storageIds, log, reloadLog } = observed
  const startupSnapshots = reloadStartupSnapshotCounts(observed)
  const count = (
    entries: ReadonlyArray<Logged>,
    test: (e: Logged) => boolean,
  ) => entries.filter(test).length
  if (!observed.preloadsCalledAtEveryGrant) {
    violations.push(`premise: a leader grant ran before every preload began`)
  }
  violations.push(...reloadWriterWaitViolations(history, observed.writerWait))
  history.collections.forEach((collection, index) => {
    const id = ids[index]!
    const storageId = storageIds[id]!
    const want = expected.collections[index]!
    // (a) setup work and repair
    const setup = count(log, (e) => isSetupStatementFor(e, storageId))
    if (want.setupRuns === false && setup !== 0) {
      violations.push(`${id}: ${setup} setup statements with complete setup`)
    }
    if (want.setupRuns === true && setup === 0) {
      violations.push(`${id}: partial setup was not repaired`)
    }
    if (
      observed.inspectionComplete !== false &&
      want.setupRuns !== undefined &&
      !observed.factsPresent[id]
    ) {
      violations.push(`${id}: setup facts missing`)
    }
    if (
      observed.inspectionComplete !== false &&
      want.storedRow !== undefined &&
      observed.storedRow[id] !== want.storedRow
    ) {
      violations.push(
        `${id}: stored row ${want.storedRow ? `lost` : `survived a reset`}`,
      )
    }
    // (e) budget
    const registry = count(log, (e) => isRegistryReadFor(e, storageId))
    if (want.registryReads !== undefined && registry !== want.registryReads) {
      violations.push(`${id}: ${registry} registry reads`)
    }
    if (want.rowScans !== undefined) {
      const scans = count(log, (e) => isRowScanFor(e, storageId))
      if (scans !== want.rowScans) violations.push(`${id}: ${scans} row scans`)
    }
    const snapshots = startupSnapshots[index]!
    if (want.snapshots !== undefined && snapshots !== want.snapshots) {
      violations.push(`${id}: ${snapshots} startup snapshots`)
    }
    const terms = count(log, (e) => isTermFor(e, storageId))
    if (terms !== want.terms) violations.push(`${id}: ${terms} term writes`)
    // A restart's term follows its own second startup read, even for a
    // Collection that needed a leader before: that need is already served.
    if (history.lifecycle === `restart` && index === 0) {
      const scans = reloadLog.flatMap((e, at) =>
        isRowScanFor(e, storageId) ? [at] : [],
      )
      const terms = reloadLog.flatMap((e, at) =>
        isTermFor(e, storageId) ? [at] : [],
      )
      if ((scans[1] ?? Infinity) > (terms[1] ?? -1)) {
        violations.push(`${id}: restart term before its startup read`)
      }
    }
    // (b) order, on the first tab's reload
    if (want.terms === 0 || expected.writerExemptFromOrder === index) return
    const term = reloadLog.findIndex((e) => isTermFor(e, storageId))
    const mustPrecede: Array<[string, (e: Logged) => boolean]> = []
    history.collections.forEach((other, otherIndex) => {
      const otherId = ids[otherIndex]!
      const otherStorage = storageIds[otherId]!
      if (other.kind === `eager`) {
        mustPrecede.push([
          `${otherId} read`,
          (e) => isRowScanFor(e, otherStorage),
        ])
      } else {
        mustPrecede.push([`${otherId} claim`, (e) => isClaimFor(e, otherId)])
      }
    })
    if (collection.kind === `managed`) {
      mustPrecede.push([
        `${id} metadata read`,
        (e) => isMetadataReadFor(e, storageId),
      ])
    }
    for (const [label, test] of mustPrecede) {
      const at = reloadLog.findIndex(test)
      if (at === -1 || at > term) violations.push(`${id} term before ${label}`)
    }
  })
  // (b) order: a write queued at a grant precedes that grant's term
  if (history.need === `write-queued-at-grant`) {
    const gatedIndex = history.collections.findIndex(
      (c, index) => index > 0 && c.kind === `eager`,
    )
    const gated = storageIds[ids[gatedIndex]!]!
    const writer = storageIds[ids[0]!]!
    if (observed.grantedWhileWriteHeld !== true) {
      violations.push(`premise: the gated grant did not meet the queued write`)
    }
    const write = log.findIndex(
      (e) =>
        e.sql.startsWith(
          `INSERT INTO "${createPersistedTableName(writer, `c`)}"`,
        ) && e.params.includes(`s:local`),
    )
    const term = log.findIndex((e) => isTermFor(e, gated))
    if (write === -1 || term === -1 || term < write) {
      violations.push(
        `${ids[gatedIndex]} term before the write queued at its grant`,
      )
    }
  }
  // A rotated generation is registered fresh and elected once, after it
  // exists; the retired generation is not elected again.
  const rotated = rotatedCollection(history)
  if (rotated !== undefined) {
    const id = ids[rotated]!
    const next = observed.rotatedStorageId
    if (next === undefined || next === storageIds[id]) {
      violations.push(`${id}: no rotated generation`)
    } else {
      const created = log.findIndex(
        (e) =>
          e.sql.startsWith(`INSERT INTO cache_generation (`) &&
          e.params.includes(next),
      )
      const terms = log.flatMap((e, at) => (isTermFor(e, next) ? [at] : []))
      if (terms.length !== 1) {
        violations.push(
          `${id}: ${terms.length} terms for the rotated generation`,
        )
      }
      if (created === -1 || terms.some((at) => at < created)) {
        violations.push(`${id}: rotated term before its generation existed`)
      }
      const registry = count(log, (e) => isRegistryReadFor(e, next))
      if (registry < 1 || registry > 2 * expected.tabs) {
        violations.push(`${id}: ${registry} rotated registry reads`)
      }
    }
  }
  // (c) need
  if (
    (history.need === `local-write` ||
      history.need === `local-write-before-grant`) &&
    observed.termDuringHold !== true
  ) {
    violations.push(`${ids[0]}: no term while another startup read was held`)
  }
  if (
    history.need === `local-write-before-grant` &&
    observed.writeIssuedAtGrant !== true
  ) {
    violations.push(`premise: the write was not issued before its grant`)
  }
  if (history.need !== `none` && observed.needSettled !== true) {
    violations.push(`the leader need did not settle`)
  }
  if (isTakeover(history) && observed.followerLeadsAll !== true) {
    violations.push(`the follower did not take over`)
  }
  // (c) a takeover's queued work does not wait on the departed leader
  if (
    history.lifecycle === `takeover-with-commit-queued` ||
    history.lifecycle === `takeover-with-commit-unanswered`
  ) {
    if (observed.sourceCommitSettledMs === undefined) {
      violations.push(
        `the follower's queued source commit did not settle within ${
          history.lifecycle === `takeover-with-commit-queued`
            ? COMMIT_QUEUED_BOUND_MS
            : COMMIT_UNANSWERED_BOUND_MS
        } ms of its takeover`,
      )
    }
  }
  if (
    history.lifecycle === `takeover-with-commit-unanswered` &&
    observed.leaderHeldCommitAtClose !== true
  ) {
    violations.push(`premise: the leader did not hold the commit at close`)
  }
  // (b) order at takeover: no follower term while its queued read waits
  if (
    history.lifecycle === `takeover-while-read-held` ||
    history.lifecycle === `takeover-with-commit-queued`
  ) {
    if (observed.grantsWhileFollowerReadHeld === 0) {
      violations.push(
        `premise: no takeover grant while the follower read waited`,
      )
    }
    if (observed.termsWhileFollowerReadHeld !== 0) {
      violations.push(
        `${observed.termsWhileFollowerReadHeld} follower terms while its queued read waited`,
      )
    }
  }
  // (a, e) database setup repairs damage and is otherwise skipped
  const databaseSetup = count(log, isDatabaseSetupStatement)
  if (history.databaseDamage === `none` && databaseSetup !== 0) {
    violations.push(`${databaseSetup} database setup statements`)
  }
  if (history.databaseDamage !== `none` && databaseSetup === 0) {
    violations.push(`damaged database setup was not repaired`)
  }
  if (observed.inspectionComplete !== false && !observed.databaseFactsPresent) {
    violations.push(`database setup facts missing`)
  }
  if (
    includeReconciliation &&
    history.lifecycle === `takeover-with-commit-unanswered`
  ) {
    violations.push(...reloadReconciliationViolations(history, observed))
  }
  return violations
}

const orderedRows = (rows: ReadonlyArray<Row>) =>
  [...rows].sort((left, right) => left.id.localeCompare(right.id))
/** This source-history law judges the authored id/title payload only. */
export const reloadAuthoredRows = (rows: ReadonlyArray<Row>): Array<Row> =>
  rows.map(({ id, title }) => ({ id, title }))
const sameRows = (left: ReadonlyArray<Row>, right: ReadonlyArray<Row>) =>
  JSON.stringify(orderedRows(reloadAuthoredRows(left))) ===
  JSON.stringify(orderedRows(reloadAuthoredRows(right)))

/**
 * An exact transaction ID proves only that transaction. It does not prove
 * that this receiver has applied the rest of the durable prefix. Fold the
 * authored source writes, including a peer whose direct notice is still held.
 * An earlier different-key peer commutes with the own source write, so both
 * remain owed even when neither ordinary notice reached this receiver.
 * With no peer, the original source result is already known to this receiver:
 * the accepted reload-work law forbids rereading its rows. With a peer, allow
 * any implementation that recovers its exact rows; no reload is prescribed.
 * Compare authored id/title values. Query virtual fields have their own laws;
 * their enumerable presence and runtime Collection IDs are not source writes.
 * The receiving observation retains them for diagnosis.
 */
/** A source row class; storage keeps only its fields. */
class ReconciledSourceRow {
  declare id: string
  declare title: string
}

export function expectedReloadReconciliationRows(
  history: ReloadHistory,
): Array<Row> {
  const rows = new Map<string, Row>([
    [`warm`, { id: `warm`, title: `warm` }],
    [
      `source`,
      {
        id: `source`,
        title: history.reconciliation
          ? `source-${history.reconciliation.value}`
          : `source`,
      },
    ],
  ])
  const peer = history.reconciliation
  if (peer && peer.peer !== `none`) {
    const id = peer.peer === `same-key` ? `source` : `peer`
    rows.set(id, { id, title: `peer-${peer.value}` })
  }
  return orderedRows([...rows.values()])
}

export function reloadReconciliationViolations(
  history: ReloadHistory,
  observation: Pick<ReloadObservation, `reconciliation`>,
): Array<string> {
  const actual = observation.reconciliation
  if (!actual) return [`source reconciliation observation is missing`]
  const failures: Array<string> = []
  if (!actual.entered)
    failures.push(`premise: exact-ID reconciliation was not entered`)
  if (
    history.reconciliation &&
    (!actual.alreadyApplied || !actual.sourceDurableAtClose)
  )
    failures.push(
      `premise: the source transaction was not durable before close and reconciled by its existing ID`,
    )
  if (actual.receipt !== `fulfilled`)
    failures.push(
      `source receipt ${actual.receipt}: ${JSON.stringify(actual.receiptError)}`,
    )
  if (actual.status !== `ready` || actual.hasErrors)
    failures.push(
      `source reconciliation did not keep a healthy ready Collection`,
    )
  const peer = history.reconciliation?.peer ?? `none`
  if (peer !== `none` && (!actual.peerCommitted || !actual.peerNoticeHeld))
    failures.push(
      `premise: the peer source write or its withheld notice is missing`,
    )
  if (
    peer === `earlier-different-key` &&
    (!actual.peerCommittedBeforeSource ||
      !actual.sourceNoticeHeld ||
      actual.beforeSourceRows.some((row) => row.id === `peer`))
  )
    failures.push(
      `premise: the earlier durable peer was not missing before the source commit with its original notice held`,
    )
  const expected = expectedReloadReconciliationRows(history)
  for (const [name, rows] of [
    [`public source`, actual.rows],
    [`durable source`, actual.durableRows],
  ] as const) {
    if (!sameRows(rows, expected))
      failures.push(
        `${name} lost the authored source result at reconciliation: ${JSON.stringify(rows)}`,
      )
  }
  if (!actual.queryReplaysSettled)
    failures.push(
      `premise: the query's existing replay did not settle within the receiving deadline`,
    )
  else if (actual.queryIsLoadingSubset)
    failures.push(
      `premise: the query still has pending acquisition after its observed replay settled`,
    )
  else {
    if (
      actual.queryStatus !== `ready` ||
      actual.queryHasErrors ||
      actual.queryLoad !== `fulfilled` ||
      !actual.queryReplaysFulfilled
    )
      failures.push(
        `source reconciliation did not keep a healthy fulfilled live query: ${actual.queryStatus}/${actual.queryLoad}`,
      )
    // Failure retains the old query snapshot by contract. A successful replay
    // owes the authored result; a receiving timeout proves no row violation.
    if (actual.queryReplaysFulfilled && !sameRows(actual.queryRows, expected))
      failures.push(
        `live query lost the authored source result at reconciliation: ${JSON.stringify(actual.queryRows)}`,
      )
  }
  // After reconciling a result storage already holds, this tab shows it as
  // storage holds it (#2088), not in the shape its source wrote.
  if (history.reconciliation && actual.alreadyApplied && !actual.sourceRowPlain)
    failures.push(
      `the reconciled source row keeps its written shape instead of storage's`,
    )
  if (peer === `none`) {
    if (!sameRows(actual.knownRows, expected))
      failures.push(
        `premise: the source result was not already public before reconciliation`,
      )
    // Law (e) bounds rereads of a result storage already holds. A commit the
    // old leader never made durable is written by the reconciliation itself,
    // and that write's own row read is write work, not a reread.
    if (actual.alreadyApplied && actual.rowReads.length > 0)
      failures.push(
        `a known source result caused ${actual.rowReads.length} row rereads during reconciliation`,
      )
  }
  return failures
}

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

export const reloadCollectionHistoryArb: fc.Arbitrary<CollectionHistory> =
  fc.record({
    kind: fc.constantFrom(`eager` as const, `managed` as const),
    missing: fc.subarray([...derivedFacts]),
    schemaChange: fc.boolean(),
  })

/** Repairs a generated history so its need and lifecycle have a target. */
function legal(history: ReloadHistory): ReloadHistory {
  const eager = history.collections.filter((c) => c.kind === `eager`).length
  const firstEager = history.collections[0]?.kind === `eager`
  let { need, lifecycle } = history
  // A local write needs an eager writer first and another eager read held.
  if (
    (need === `local-write` || need === `local-write-before-grant`) &&
    !(firstEager && eager >= 2)
  )
    need = `none`
  if ((need === `follower-write` || need === `bystander-write`) && eager === 0)
    need = `none`
  if (need === `write-queued-at-grant` && !(firstEager && eager >= 2))
    need = `none`
  if (lifecycle === `restart` && !firstEager) lifecycle = `none`
  if (lifecycle === `dispose-while-waiting` && (eager === 0 || need !== `none`))
    lifecycle = `none`
  // A takeover follows the first tab's settled reload; a local write keeps
  // one of its reads held until the write's term.
  if (
    lifecycle.startsWith(`takeover`) &&
    (need === `local-write` || need === `local-write-before-grant`)
  )
    lifecycle = `none`
  if (lifecycle === `takeover-while-read-held` && eager === 0)
    lifecycle = `none`
  const managed = history.collections.length - eager
  if (lifecycle === `rotate` && managed === 0) lifecycle = `none`
  if (lifecycle.startsWith(`takeover-with-commit`) && managed === 0)
    lifecycle = `none`
  return { ...history, need, lifecycle }
}

export const reloadHistoryArb: fc.Arbitrary<ReloadHistory> = fc
  .record({
    collections: fc.array(reloadCollectionHistoryArb, {
      minLength: 1,
      maxLength: 4,
    }),
    databaseDamage: fc.constantFrom(
      `none` as const,
      `none` as const,
      `migrated-column` as const,
      `database-index` as const,
    ),
    grantTasks: fc.constantFrom(1 as const, 2 as const, 5 as const),
    statementLatency: fc.constantFrom(0 as const, 1 as const),
    need: fc.constantFrom(
      `none` as const,
      `local-write` as const,
      `local-write-before-grant` as const,
      `write-queued-at-grant` as const,
      `follower-write` as const,
      `bystander-write` as const,
    ),
    lifecycle: fc.constantFrom(
      `none` as const,
      `takeover` as const,
      `takeover-while-read-held` as const,
      `takeover-with-commit-queued` as const,
      `takeover-with-commit-unanswered` as const,
      `rotate` as const,
      `restart` as const,
      `dispose-while-waiting` as const,
    ),
  })
  .map(legal)

const eager: CollectionHistory = {
  kind: `eager`,
  missing: [],
  schemaChange: false,
}
const managed: CollectionHistory = {
  kind: `managed`,
  missing: [],
  schemaChange: false,
}
const base = {
  databaseDamage: `none`,
  grantTasks: 1,
  statementLatency: 1,
  need: `none`,
  lifecycle: `none`,
} as const

/** Each axis and its adjacent value, against an otherwise simple history. */
export const fixedReloadHistories: ReadonlyArray<[string, ReloadHistory]> = [
  [`one complete Collection`, { ...base, collections: [eager] }],
  [
    `three complete Collections`,
    { ...base, collections: [eager, eager, eager] },
  ],
  [
    `four Collections, immediate statements`,
    { ...base, statementLatency: 0, collections: [eager, eager, eager, eager] },
  ],
  [`late grant`, { ...base, grantTasks: 5, collections: [eager, eager] }],
  [
    `every derived fact missing`,
    {
      ...base,
      collections: [{ ...eager, missing: derivedFacts }, eager],
    },
  ],
  [
    `one trigger missing`,
    {
      ...base,
      grantTasks: 2,
      collections: [eager, { ...eager, missing: [`updateTrigger`] }],
    },
  ],
  [
    `bookkeeping rows missing`,
    {
      ...base,
      statementLatency: 0,
      collections: [{ ...eager, missing: [`versionRow`, `epochRow`] }],
    },
  ],
  [
    `database from an older release`,
    { ...base, databaseDamage: `migrated-column`, collections: [eager] },
  ],
  [
    `database index missing`,
    {
      ...base,
      databaseDamage: `database-index`,
      collections: [managed, eager],
    },
  ],
  [
    `schema change`,
    { ...base, collections: [{ ...eager, schemaChange: true }, eager] },
  ],
  [`managed Collection`, { ...base, collections: [managed] }],
  [
    `eager term behind a managed claim`,
    { ...base, collections: [eager, managed, eager] },
  ],
  [
    `managed Collection with missing setup`,
    {
      ...base,
      collections: [{ ...managed, missing: [`insertTrigger`] }, eager],
    },
  ],
  [
    `local write while a read is held`,
    { ...base, need: `local-write`, collections: [eager, eager] },
  ],
  [
    `local write, four Collections`,
    {
      ...base,
      grantTasks: 2,
      statementLatency: 0,
      need: `local-write`,
      collections: [eager, managed, { ...eager, missing: [`rowIndex`] }, eager],
    },
  ],
  [
    `local write before its grant while a read is held`,
    { ...base, need: `local-write-before-grant`, collections: [eager, eager] },
  ],
  [
    `write queued at another grant`,
    {
      ...base,
      need: `write-queued-at-grant`,
      collections: [eager, managed, eager],
    },
  ],
  [
    `follower write`,
    { ...base, need: `follower-write`, collections: [eager, eager] },
  ],
  [
    `takeover`,
    { ...base, lifecycle: `takeover`, collections: [eager, managed] },
  ],
  [
    `takeover while a follower read is held`,
    {
      ...base,
      lifecycle: `takeover-while-read-held`,
      collections: [eager, managed, eager],
    },
  ],
  [
    `follower write, then takeover while a read is held`,
    {
      ...base,
      need: `follower-write`,
      lifecycle: `takeover-while-read-held`,
      collections: [eager, eager],
    },
  ],
  [
    `another tab's write, then takeover while a read is held`,
    {
      ...base,
      need: `bystander-write`,
      lifecycle: `takeover-while-read-held`,
      collections: [eager, managed, eager],
    },
  ],
  [
    `takeover with a queued source commit`,
    {
      ...base,
      lifecycle: `takeover-with-commit-queued`,
      collections: [eager, managed],
    },
  ],
  [
    `takeover with a source commit the leader never answered`,
    {
      ...base,
      lifecycle: `takeover-with-commit-unanswered`,
      collections: [managed, eager],
    },
  ],
  [
    `managed schema change`,
    { ...base, collections: [{ ...managed, schemaChange: true }, eager] },
  ],
  [
    `generation rotation`,
    { ...base, lifecycle: `rotate`, collections: [eager, managed] },
  ],
  [`restart`, { ...base, lifecycle: `restart`, collections: [eager, eager] }],
  [
    `local write, then restart`,
    {
      ...base,
      need: `local-write`,
      lifecycle: `restart`,
      collections: [eager, eager],
    },
  ],
  [
    `close while terms wait`,
    {
      ...base,
      lifecycle: `dispose-while-waiting`,
      collections: [eager, eager],
    },
  ],
]

// Owns nothing: this module holds the model and check only. The production
// path is driven by the browser and Electron reload-class tests, which declare their own owned entries, which declares the owned entry.
