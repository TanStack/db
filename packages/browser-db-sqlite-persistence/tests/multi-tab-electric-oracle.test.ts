// @vitest-environment node
/**
 * # Do Electric tabs that share one persisted database agree with the server?
 *
 * This oracle owns the multi-tab persisted Electric promises on the Browser
 * coordinator, checked on each tab's Collection status and public rows and
 * the durable rows after the host is quiet, with one such Collection per tab
 * over one database. It owns `src/browser-coordinator.ts` and
 * `src/browser-persistence.ts`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions(electricOptions)) // → every tab's refetch commits, none enters 'error', all show the new snapshot, when a deploy sends must-refetch
 *                                                              // → every open tab shows the server head, once every stream catches up
 *                                                              // → shows the durable rows its peers commit, when its own source failed
 *                                                              // → changes status only through its own source, never through a peer's commit
 * ```
 *
 * Several Browser tabs open the same persisted Electric Collection. Each tab
 * runs its own Electric stream, and all of them store through one SQLite
 * database and one elected leader. Tabs coordinate only through durable
 * commits and the notices those commits broadcast. This file is the Browser
 * host owner for five laws about that arrangement.
 *
 * Law 1, reserved commits survive a refetch storm. Authority:
 * SyncPersistenceCapabilityV1 `reserveCommitTurn` (packages/db/src/types.ts),
 * widened by maintainer decision on issue #2226 to every persisted
 * hydration. Electric reserves every stream transaction. After a deploy, each
 * tab's stream sends must-refetch; the tab commits a reset resume marker at
 * once, then holds a reserved refetch transaction open until up-to-date. A
 * peer's marker or refetch commit reaches the other tabs while their
 * refetches are open. The law: every tab's refetch commits, no Collection
 * enters `error`, and once every stream has delivered the new snapshot every
 * tab shows it. The controlled-history owner for the same law is the
 * persisted-reads grammar in
 * packages/db-sqlite-persistence-core/tests/persisted-oracle.test.ts; this
 * file is its receiving witness on the real Browser coordinator.
 *
 * Law 2, an open tab converges to the server head. For a certified shared
 * eager source position, a stale provider callback cannot replace the
 * established result. The interleaved source publication property compares
 * raw and durable publications before and after a lagging tab closes, and
 * also exercises a forward overlap and its durable continuation. Authority:
 * docs/contributing/oracle-reviews/issue-2209-investigation.md.
 *
 * Model: the server is a log of snapshots. A history names which snapshot
 * each tab's stream has delivered; the expected public rows of a tab whose
 * stream reached the head are the head snapshot. This file states no
 * contract for which stream rows an on-demand Collection without subset
 * demand exposes, so on-demand histories judge only commit acceptance and
 * Collection status (a partial oracle). The model reads nothing from the
 * coordinator, adapter, or Collection.
 *
 * Driver: each tab is a better-sqlite3 connection to one shared file, a
 * `BrowserCollectionCoordinator` (BroadcastChannel and Web Locks in Node,
 * with test-only exclusive-lock polyfilling on Node 22), and
 * `createBrowserWASQLitePersistence`. A recording `ShapeStream` stands in for
 * the Electric SDK; the test plays the server and delivers each tab's
 * messages. Checkpoints wait for observed SQL and coordinator calls to settle,
 * then require no SQL statement or coordinator message for several tasks.
 * They never wait for the Collection status that the model judges. Observations are each tab's
 * Collection status and public rows, and the position from which a
 * recovered tab's new stream starts.
 *
 * Law 3, a Collection whose source failed keeps showing durable rows.
 * Authority: maintainer decision on PR #2265. A persisted Collection whose
 * source failed still applies its peers' durable commits, so its public rows
 * match the durable rows. A failure before the first load completes puts it
 * in `error`; a later one leaves it `ready` with an error on its health node
 * (#2168: after readiness, sync failures never change Collection status).
 * This file judges it after resume invalidation, after a failed initial
 * sync, and after a reset abandoned the source's transaction; the source
 * must end its reserved transaction for the peers' commits to apply.
 *
 * Law 4, a Collection status changes only through its own source. Authority:
 * maintainer decision on PR #2265. A peer's durable commit reloads a tab's
 * rows but never moves its status: a tab whose own stream has not reached
 * up-to-date stays `loading`, and a tab whose initial sync failed stays in
 * `error` until it restarts.
 *
 * Law 5, a peer reset abandons an older reservation, and Electric fails
 * loudly. Authority: maintainer decisions on PR #2265. A peer
 * `collection:reset` abandons every reserved transaction that began before
 * it. Electric still holds that transaction, so its next commit rejects and
 * the source fails: a ready Collection keeps `ready` with an error on its
 * health node, one that is still loading goes to `error`. The app recovers by
 * restarting the tab.
 * No shipped host sends `collection:reset` yet, so the histories post it on
 * the tabs' coordinator channel as a peer would (a controlled premise).
 *
 * The generated histories below judge Laws 1, 3, 4, and 5 over interleaved
 * server changes, deploys, deliveries, stops, and recoveries, against a
 * model of the durable rows. The broad generator leaves #2267 to a dedicated
 * source-evidence campaign. The original trace also runs as a fixed input.
 * A resumed stream can still owe a partial update after a peer deleted that
 * row from the durable cache. The maintainer's #2267 decision is to continue
 * in the same stream when peer source history proves supersession. Unknown
 * partial rows still follow the published failure and reset rule.
 *
 * Electric's own cleanup abandon is redundant behind the persisted wrapper,
 * which ends its transactions on cleanup, so that mutant survives here; the
 * Electric descriptor-isolation oracle judges it without persistence.
 *
 * Limits: the stream is controlled, not the installed SDK over HTTP; one
 * process hosts every tab; one Collection; no subset demand in on-demand
 * Collections; no optimistic mutations; work amplification across tabs is
 * not judged.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  createCollection,
  createTransaction,
  whenSyncAccepted,
} from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { persistedCollectionOptions } from '../../db-sqlite-persistence-core/src'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import { registerElectricGuardedAdmission } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import { registerElectricCausalOutage } from '../../electric-db-collection/tests/electric-causal-outage-oracle'
import { atCheckpoint } from '../../electric-db-collection/tests/electric-oracle-lifecycle'
import { deferred } from '../../electric-db-collection/tests/sdk-http'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { requiredBrowserObservations } from './browser-required-observations'
import { registerBrowserProperty } from './browser-property-registration-oracle'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import { createHostQuiescence } from './host-quiescence'
import { recordElectricErrorFrame } from './electric-guarded-admission-observations'
import { createCausalOutageObservations } from './electric-causal-outage-observations'
import {
  causalOutageFaultHooks,
  recordCausalOutageBody,
} from './electric-causal-outage-recording'
import {
  recordSourcePublications,
  sourceHeadViolation,
  sourcePublicationViolation,
  sourceSubscriberViolation,
} from './electric-convergence-oracle'
import type { RecordedSourceCause } from './electric-guarded-admission-observations'
import type {
  SourcePublication,
  SourceRow,
} from './electric-convergence-oracle'
import type {
  Message,
  Row,
} from '../../electric-db-collection/node_modules/@electric-sql/client'
import type { ElectricCollectionUtils } from '../../electric-db-collection/src/electric'
import type {
  ElectricAdmissionCompletionEvent,
  ElectricGuardedAdmissionCut,
  ElectricGuardedAdmissionTrace,
} from '../../electric-db-collection/tests/electric-guarded-admission-oracle'

type Item = Row & { id: number; label: string; extra?: string }
type CallerCursor = `none` | `initial-offset` | `handle` | `resume` | `now`
type ExplicitPosition = {
  handle?: string
  offset?: `${number}_${number}` | `-1` | `now`
}
type DurableSource = {
  durableRows: Array<Item>
  resume: unknown
  progress: unknown
  compatible: boolean
}
function providerPosition(value: unknown) {
  if (!value || typeof value !== `object` || !(`kind` in value)) return null
  if (value.kind === `reset`) return { kind: `reset` }
  if (value.kind !== `resume` || !(`handle` in value) || !(`offset` in value))
    return null
  return { kind: `resume`, handle: value.handle, offset: value.offset }
}

// ---------------------------------------------------------------------------
// Controlled Electric SDK boundary. Each stream records the position Electric
// started it at and exposes the subscriber, so the test can play the server.
// ---------------------------------------------------------------------------

type ControlledStream = {
  tab: string
  // The position Electric asked the server to start from.
  startedAt: { handle: string | undefined; offset: string }
  shapeHandle: string | undefined
  lastOffset: string
  fetchClient?: typeof fetch
  signal?: AbortSignal
  replica?: string
  // Set when Electric releases the stream; a stopped stream gets no messages.
  stopped: boolean
  send: (messages: Array<Message<Item>>) => void
  // Electric's stream-error handler, which the test calls to fail the stream.
  onError: (error: unknown) => unknown
  // The subscriber's error callback, which the SDK calls when it stops
  // retrying.
  giveUp: (error: unknown) => void
}

const streams: Array<ControlledStream> = []

// The module the Electric collection imports, found through the client's
// `import` export from the electric package, which is where the collection
// resolves it. Vite's module id is the file this resolves to.
const electricClientModule = await vi.hoisted(async () => {
  const { readFileSync } = await import(`node:fs`)
  const { dirname, join: joinPath } = await import(`node:path`)
  const { fileURLToPath } = await import(`node:url`)
  const manifestPath = fileURLToPath(
    new URL(
      `../../electric-db-collection/node_modules/@electric-sql/client/package.json`,
      import.meta.url,
    ),
  )
  const manifest = JSON.parse(readFileSync(manifestPath, `utf8`))
  // The `import` condition, as the collection's ESM import resolves it. A
  // string export and a condition object with `default` are both accepted.
  const importExport = manifest.exports[`.`].import
  const entry =
    typeof importExport === `string` ? importExport : importExport.default
  return joinPath(dirname(manifestPath), entry)
})

vi.mock(electricClientModule, async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ShapeStream: vi.fn(function (options: {
      headers?: Record<string, string>
      offset?: string
      handle?: string
      fetchClient?: typeof fetch
      signal?: AbortSignal
      params?: { replica?: string }
      onError?: (error: unknown) => unknown
    }) {
      const stream: ControlledStream = {
        tab: options.headers?.[`x-tab`] ?? `unknown`,
        startedAt: {
          handle: options.handle,
          offset: options.offset ?? `-1`,
        },
        stopped: false,
        shapeHandle: options.handle,
        lastOffset: options.offset ?? `-1`,
        fetchClient: options.fetchClient,
        signal: options.signal,
        replica: options.params?.replica,
        send: () => {
          throw new Error(`stream for tab ${stream.tab} is not subscribed`)
        },
        onError: (error) => options.onError?.(error),
        giveUp: () => {
          throw new Error(`stream for tab ${stream.tab} is not subscribed`)
        },
      }
      streams.push(stream)
      return {
        subscribe: (
          send: ControlledStream[`send`],
          giveUp: ControlledStream[`giveUp`],
        ) => {
          stream.send = send
          stream.giveUp = giveUp
          return () => undefined
        },
        unsubscribeAll: () => {
          stream.stopped = true
        },
        requestSnapshot: vi.fn().mockResolvedValue(undefined),
        fetchSnapshot: vi.fn().mockResolvedValue({ metadata: {}, data: [] }),
        forceDisconnectAndRefresh: vi.fn().mockResolvedValue(undefined),
        isUpToDate: false,
        get shapeHandle() {
          return stream.shapeHandle
        },
        get lastOffset() {
          return stream.lastOffset
        },
      }
    }),
  }
})

const upToDate: Message<Item> = { headers: { control: `up-to-date` } }
const mustRefetch: Message<Item> = { headers: { control: `must-refetch` } }
const insert = (row: Item): Message<Item> => ({
  key: String(row.id),
  value: row,
  headers: { operation: `insert` },
})
const update = (row: Item): Message<Item> => ({
  key: String(row.id),
  value: row,
  headers: { operation: `update` },
})

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// Attempt every cleanup, preserving failures after all resources are released.
async function closeAll(actions: Array<() => unknown>) {
  const failures: Array<unknown> = []
  for (const action of actions) {
    try {
      await action()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, `host cleanup failed`)
}

// ---------------------------------------------------------------------------
// Browser host: one database file, one coordinator and persistence per tab.
// ---------------------------------------------------------------------------

type SyncMode = `eager` | `on-demand`
type StreamStop =
  | `error without retry`
  | `SDK gives up`
  | `signal aborted`
  | `cleanup`
  | `resume invalidated`

function openHost({ overrideDeprecatedSse = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), `tsdb-multi-tab-`))
  const filename = join(directory, `shared.sqlite`)
  const dbName = `multi-tab-${Math.random()}`
  const closers: Array<() => Promise<void>> = []
  let observer: ReturnType<typeof createWASQLiteTestDatabase> | undefined
  // Host activity for the quiescence checkpoint, and the number of commit
  // notices, read from the coordinator's own channel.
  const activity = createHostQuiescence()
  let commitNotices = 0
  let storageCollectionId: string | undefined
  let resetEpoch = 0
  let captureAfterCommit: (() => Promise<DurableSource>) | undefined
  const durablePublications: Array<DurableSource> = []
  const channel = new BroadcastChannel(`tsdb:coord:${dbName}`)
  channel.onmessage = (event: MessageEvent) => {
    activity.note()
    const envelope = event.data as {
      senderId?: string
      collectionId?: string
      payload?: { type?: string }
    }
    if (envelope.payload?.type === `tx:committed` && envelope.senderId) {
      commitNotices++
      storageCollectionId ??= envelope.collectionId
    }
  }

  const openTab = (
    tab: string,
    syncMode: SyncMode,
    callerPosition: ExplicitPosition = {},
    onError?: () => Promise<never>,
    onInsertMetadata?: (metadata: unknown) => void,
    replica?: `full`,
    recordSourceCompletion?: (event: ElectricAdmissionCompletionEvent) => void,
    recordSourceCause?: (
      kind: `report` | `fail` | `acceptance`,
      value: unknown,
    ) => void,
    recordSourceReceipt?: (
      receipt: Parameters<typeof whenSyncAccepted>[0],
      written: ReadonlyArray<Item>,
    ) => void,
  ) => {
    const database = createWASQLiteTestDatabase({ filename, timeout: 0 })
    const execute = database.execute.bind(database)
    let afterRowsRead: (() => Promise<void>) | undefined
    let sourceReadFault: Error | undefined
    let readRowsInTransaction = false
    let afterSourcePositionRead:
      | ((
          position: Pick<DurableSource, `resume` | `compatible`>,
        ) => Promise<void>)
      | undefined
    database.execute = async <TRow>(
      sql: string,
      params: ReadonlyArray<unknown> = [],
    ) => {
      activity.note()
      for (;;) {
        try {
          if (
            sourceReadFault &&
            sql.startsWith(
              `SELECT key, value\n         FROM collection_metadata`,
            )
          ) {
            const error = sourceReadFault
            sourceReadFault = undefined
            throw error
          }
          const rows = await activity.track(execute<TRow>(sql, params))
          if (afterRowsRead) {
            if (
              sql.startsWith(`SELECT key, value, metadata, row_version FROM `)
            )
              readRowsInTransaction = true
            if (sql === `COMMIT` && readRowsInTransaction) {
              const advance = afterRowsRead
              afterRowsRead = undefined
              readRowsInTransaction = false
              await advance()
            }
          }
          if (captureAfterCommit && sql === `COMMIT`) {
            const point = await captureAfterCommit()
            if (
              JSON.stringify(point) !==
              JSON.stringify(durablePublications.at(-1))
            )
              durablePublications.push(point)
          }
          return rows
        } catch (error) {
          if ((error as { code?: string }).code !== `SQLITE_BUSY`) throw error
          await nextTask()
        }
      }
    }
    const coordinator = new BrowserCollectionCoordinator({ dbName })
    const trackCall =
      <TArgs extends Array<unknown>, TResult>(
        call: (...args: TArgs) => Promise<TResult>,
      ) =>
      (...args: TArgs) =>
        activity.track(call(...args))
    let guardedWrite:
      | {
          entered: () => void
          released: Promise<void>
          result: (code: string) => void
          matches?: (
            transaction: Parameters<
              BrowserCollectionCoordinator[`requestApplyCommittedTx`]
            >[1],
          ) => boolean
        }
      | undefined
    const applyCommitted = coordinator.requestApplyCommittedTx.bind(coordinator)
    coordinator.requestApplyCommittedTx = trackCall(
      (...args: Parameters<typeof applyCommitted>) => {
        const held =
          args[1].sourceProgress?.guard &&
          (!guardedWrite?.matches || guardedWrite.matches(args[1]))
            ? guardedWrite
            : undefined
        if (!held) return applyCommitted(...args)
        guardedWrite = undefined
        held.entered()
        return (async () => {
          await held.released
          const result = await applyCommitted(...args)
          held.result(
            result.ok
              ? `accepted`
              : String(
                  (`sourceCode` in result ? result.sourceCode : undefined) ??
                    result.code,
                ),
          )
          return result
        })()
      },
    )
    coordinator.reconcileCommittedTx = trackCall(
      coordinator.reconcileCommittedTx.bind(coordinator),
    )
    coordinator.pullSince = trackCall(coordinator.pullSince.bind(coordinator))
    coordinator.requestEnsurePersistedIndex = trackCall(
      coordinator.requestEnsurePersistedIndex.bind(coordinator),
    )
    const subscribe = coordinator.subscribe.bind(coordinator)
    let heldNotices: Array<() => void> | undefined
    coordinator.subscribe = (id, receive) =>
      subscribe(id, (message) => {
        if (
          heldNotices &&
          (message.payload as { type?: string }).type === `tx:committed`
        ) {
          heldNotices.push(() => receive(message))
        } else receive(message)
      })
    const persistence = createBrowserWASQLitePersistence({
      database,
      coordinator,
      schemaMismatchPolicy: `reset`,
    })
    const resolvePersistence = persistence.resolvePersistenceForCollection!
    persistence.resolvePersistenceForCollection = (options) => {
      const resolved = resolvePersistence(options)
      const read = resolved.adapter.loadResumeSnapshot.bind(resolved.adapter)
      resolved.adapter.loadResumeSnapshot = async (target, readOptions) => {
        const snapshot = await read(target, readOptions)
        if (afterSourcePositionRead && readOptions?.includeRows === false) {
          const advance = afterSourcePositionRead
          afterSourcePositionRead = undefined
          await advance({
            resume: providerPosition(
              snapshot.collectionMetadata.find(
                ({ key }) => key === `electric:resume`,
              )?.value,
            ),
            compatible: snapshot.sourceProgressCompatible === true,
          })
        }
        return snapshot
      }
      return resolved
    }
    // The application's signal, which can stop the stream from outside.
    let external = new AbortController()
    let response: Promise<Response> | undefined
    const shapeOptions = {
      ...callerPosition,
      ...(overrideDeprecatedSse
        ? { liveSse: false, experimentalLiveSse: true }
        : {}),
      url: `http://electric.test/v1/shape`,
      params: { table: `items`, ...(replica ? { replica } : {}) },
      headers: { 'x-tab': tab },
      signal: external.signal,
      fetchClient: (input: RequestInfo | URL, init?: RequestInit) =>
        response ?? fetch(input, init),
      ...(onError ? { onError } : {}),
    }
    const source = electricCollectionOptions<Item>({
      id: `items`,
      shapeOptions,
      ...(onInsertMetadata
        ? {
            onInsert: async ({ transaction }) =>
              onInsertMetadata(transaction.mutations.at(0)?.syncMetadata),
          }
        : {}),
      syncMode,
      getKey: (row) => row.id,
      startSync: true,
    })
    let transientHealth: ((error: unknown) => void) | undefined
    const collection = createCollection(
      persistedCollectionOptions<
        Item,
        string | number,
        never,
        ElectricCollectionUtils<Item>
      >({
        ...source,
        ...(recordSourceCompletion
          ? {
              sync: {
                ...source.sync,
                sync: (controls) => {
                  transientHealth = (error) => {
                    controls.reportHealthy(error)
                    recordSourceCause?.(`report`, error)
                    controls.reportError(error)
                  }
                  let writes = 0
                  let written: Array<Item> = []
                  return source.sync.sync({
                    ...controls,
                    write: (...args) => {
                      writes++
                      if (recordSourceReceipt && args[0].type !== `delete`)
                        written.push(args[0].value)
                      return controls.write(...args)
                    },
                    commit: (...args) => {
                      const committedWrites = writes
                      writes = 0
                      const receipt = controls.commit(...args)
                      if (recordSourceReceipt) {
                        const committed = written
                        written = []
                        recordSourceReceipt(receipt, committed)
                      }
                      if (committedWrites > 0)
                        void Promise.resolve(whenSyncAccepted(receipt)).catch(
                          (error: unknown) =>
                            recordSourceCause?.(`acceptance`, error),
                        )
                      void Promise.resolve(receipt).then(
                        () =>
                          recordSourceCompletion({
                            event: `applied`,
                            writes: committedWrites,
                          }),
                        () =>
                          recordSourceCompletion({
                            event: `rejected`,
                            writes: committedWrites,
                          }),
                      )
                      return receipt
                    },
                    markReady: () => {
                      const result = controls.markReady()
                      recordSourceCompletion({ event: `mark ready` })
                      return result
                    },
                    fail: (...args) => {
                      recordSourceCause?.(`fail`, args[0])
                      const result = controls.fail(...args)
                      recordSourceCompletion({ event: `source failed` })
                      return result
                    },
                    reportError: (...args) => {
                      recordSourceCause?.(`report`, args[0])
                      return controls.reportError(...args)
                    },
                  })
                },
              },
            }
          : {}),
        persistence,
      }),
    )
    let open = true
    const close = async () => {
      if (!open) return
      open = false
      await closeAll([
        () => collection.cleanup(),
        () => coordinator.dispose(),
        () => database.close?.(),
      ])
    }
    closers.push(close)
    const stream = () => {
      const own = streams.filter((candidate) => candidate.tab === tab)
      const latest = own[own.length - 1]
      if (!latest) throw new Error(`tab ${tab} has no stream`)
      return latest
    }
    return {
      tab,
      collection,
      transientHealth: (error: unknown) => {
        if (!transientHealth)
          throw new Error(`The actual source controls were not captured`)
        transientHealth(error)
      },
      close,
      hasStream: () => streams.some((candidate) => candidate.tab === tab),
      streamCount: () =>
        streams.filter((candidate) => candidate.tab === tab).length,
      streamStopped: () => stream().stopped,
      replica: () => stream().replica,
      // Hold before the real coordinator admits the transaction. Unlike a
      // delayed return after SQL application, this can lose the writer guard.
      holdNextGuardedWrite: (
        matches?: (
          transaction: Parameters<
            BrowserCollectionCoordinator[`requestApplyCommittedTx`]
          >[1],
        ) => boolean,
      ) => {
        let entered!: () => void
        let release!: () => void
        let result!: (code: string) => void
        const admission = {
          entered: new Promise<void>((resolve) => (entered = resolve)),
          result: new Promise<string>((resolve) => (result = resolve)),
          release: () => release(),
        }
        guardedWrite = {
          entered,
          released: new Promise<void>((resolve) => (release = resolve)),
          result,
          matches,
        }
        return admission
      },
      startErrorDecision: (error: Error) => {
        const provider = stream()
        return {
          done: Promise.resolve(provider.onError(error)),
          signal: provider.signal,
        }
      },
      startFetch: (reply: Promise<Response>) => {
        const provider = stream()
        response = reply
        try {
          return {
            done: provider.fetchClient!(shapeOptions.url, {
              signal: provider.signal,
            }),
            signal: provider.signal,
          }
        } finally {
          response = undefined
        }
      },
      startedAt: () => stream().startedAt,
      deliveredAt: () => ({
        handle: stream().shapeHandle,
        offset: stream().lastOffset,
      }),
      elect: () => coordinator.ensureLeadership(`items`),
      isLeader: () => coordinator.isLeader(`items`),
      afterNextSourcePositionRead: (
        advance: NonNullable<typeof afterSourcePositionRead>,
      ) => {
        afterSourcePositionRead = advance
      },
      afterNextDurableRowsRead: (advance: () => Promise<void>) => {
        afterRowsRead = advance
      },
      failNextSourceRead: (error: Error) => {
        sourceReadFault = error
        return () => sourceReadFault === undefined
      },
      holdCommitNotices: () => {
        heldNotices = []
        return {
          count: () => heldNotices?.length ?? 0,
          releaseOldest: () => heldNotices?.shift()?.(),
          releaseLatest: () => heldNotices?.pop()?.(),
          release: () => {
            const notices = heldNotices ?? []
            heldNotices = undefined
            for (const receive of notices) receive()
          },
        }
      },
      deleteLocally: async (row: Item) => {
        const mutationId = crypto.randomUUID()
        const result = await coordinator.requestApplyLocalMutations(`items`, [
          { type: `delete`, key: row.id, value: row, mutationId },
        ])
        if (!result.ok || !result.acceptedMutationIds.includes(mutationId))
          throw new Error(`The coordinator did not accept the local deletion`)
      },
      seedIncompatible: async (type: `insert` | `delete`, row: Item) => {
        const target = { kind: `eager`, collectionId: `items` } as const
        const current = await persistence.adapter.loadResumeSnapshot(target)
        const written = await coordinator.requestApplyCommittedTx(
          target.collectionId,
          {
            txId: crypto.randomUUID(),
            term: current.latestTerm,
            seq: current.latestSeq + 1,
            rowVersion: current.latestRowVersion + 1,
            sourceProgress: {
              key: `electric:source-progress`,
              previous: `unrelated source prefix`,
            },
            mutations: [{ type, key: row.id, value: row }],
          },
        )
        if (!written.ok)
          throw new Error(
            `source recovery fixture did not persist: ${written.error}`,
          )
      },
      deliver: (
        messages: Array<Message<Item>>,
        position: { handle: string; offset: string },
      ) => {
        const current = stream()
        if (current.stopped) {
          throw new Error(`tab ${tab} delivered to a stopped stream`)
        }
        current.shapeHandle = position.handle
        current.lastOffset = position.offset
        current.send(messages)
      },
      // Each way a source stops for good: an error that `onError` does not
      // retry, the SDK giving up its own retries, the application's signal
      // aborting the stream, the application cleaning up the Collection, or
      // a resumed stream sending an update for a row it never sent, which
      // invalidates the persisted resume position.
      stopStream: (how: StreamStop) => {
        const error = new Error(`stream failed`)
        if (how === `error without retry`) return stream().onError(error)
        if (how === `SDK gives up`) return stream().giveUp(error)
        if (how === `signal aborted`) return external.abort()
        if (how === `cleanup`) return collection.cleanup()
        const current = stream()
        return current.send([update({ id: 99, label: `never sent` }), upToDate])
      },
      // The application's recovery: clean up and start the Collection again.
      // A signal that already aborted would stop the new stream too, so the
      // restarted session gets a fresh signal.
      restart: async (nextPosition: ExplicitPosition = {}) => {
        await collection.cleanup()
        external = new AbortController()
        shapeOptions.signal = external.signal
        Object.assign(shapeOptions, nextPosition)
        void collection.preload().catch(() => undefined)
      },
      publicRows: () =>
        Array.from(collection.values(), ({ id, label }) => ({
          id,
          label,
        })).sort((left, right) => left.id - right.id),
      baseRows: () =>
        Array.from(collection.base.values(), ({ id, label }) => ({
          id,
          label,
        })).sort((left, right) => left.id - right.id),
    }
  }

  // A coordinator can retry a retired route after ten otherwise silent seconds.
  // Drain its observed calls before the existing five-task quiet check. Peer
  // notices still have no completion API: declared reach and the abandon and
  // readiness mutants calibrate their receiving premise. Collection status is
  // always an observation, never a condition that releases this checkpoint.
  const quiesce = activity.wait

  const durableMetadata = async (key: string): Promise<unknown> => {
    observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
    const records = await observer.execute<{ value: string }>(
      `SELECT value FROM collection_metadata WHERE collection_id = ? AND key = ?`,
      [`items`, key],
    )
    return JSON.parse(records[0]?.value ?? `null`)
  }
  const durableResume = () => durableMetadata(`electric:resume`)
  return {
    openTab,
    quiesce,
    holdWriter: async () => {
      const name = `tsdb:writer:${dbName}`
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => (enter = resolve))
      const hold = new Promise<void>((resolve) => (release = resolve))
      const released = navigator.locks.request(name, async () => {
        enter()
        await hold
      })
      await entered
      return {
        queued: async () => {
          for (let attempt = 0; attempt < 400; attempt++) {
            const state = await navigator.locks.query()
            if (state.pending?.some((lock) => lock.name === name)) return true
            await nextTask()
          }
          return false
        },
        release: async () => {
          release()
          await released
        },
      }
    },
    commitNotices: () => commitNotices,
    durableResume,
    durableSourceProgress: () => durableMetadata(`electric:source-progress`),
    watchDurableSource: async (includeExtra = false) => {
      const reader = (observer ??= createWASQLiteTestDatabase({
        filename,
        timeout: 1000,
      }))
      const [registry] = await reader.execute<{ table_name: string }>(
        `SELECT table_name FROM collection_registry WHERE collection_id = 'items'`,
      )
      if (!registry) throw new Error(`no durable source table to observe`)
      const read = async (): Promise<DurableSource> => {
        const [head] = await reader.execute<{
          rows: string
          resume: string | null
          progress: string | null
          incompatible: number
        }>(`SELECT
          (SELECT json_group_array(json(value)) FROM "${registry.table_name}") AS rows,
          (SELECT value FROM collection_metadata WHERE collection_id = 'items' AND key = 'electric:resume') AS resume,
          (SELECT value FROM collection_metadata WHERE collection_id = 'items' AND key = 'electric:source-progress') AS progress,
          source_progress_incompatible AS incompatible
          FROM collection_version WHERE collection_id = 'items'`)
        if (!head) throw new Error(`no durable source version to observe`)
        return {
          durableRows: (JSON.parse(head.rows) as Array<Item>)
            .map(({ id, label, extra }) => ({
              id,
              label,
              ...(includeExtra ? { extra } : {}),
            }))
            .sort((left, right) => left.id - right.id),
          resume: providerPosition(JSON.parse(head.resume ?? `null`)),
          progress: JSON.parse(head.progress ?? `null`),
          compatible: head.incompatible === 0,
        }
      }
      captureAfterCommit = read
      return { read, take: () => durablePublications.splice(0) }
    },
    journalContainsSourcePosition: async (handle: string, offset: string) => {
      observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
      const records = await observer.execute(
        `SELECT 1 FROM applied_tx AS tx, json_each(tx.replay_json, '$.collectionMetadataMutations') AS metadata
         WHERE tx.collection_id = ?
           AND json_extract(metadata.value, '$.key') = 'electric:resume'
           AND json_extract(metadata.value, '$.value.handle') = ?
           AND json_extract(metadata.value, '$.value.offset') = ? LIMIT 1`,
        [`items`, handle, offset],
      )
      return records.length > 0
    },
    sourceProgressCompatible: async () => {
      observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
      const [row] = await observer.execute<{
        source_progress_incompatible: number
      }>(
        `SELECT source_progress_incompatible FROM collection_version WHERE collection_id = ?`,
        [`items`],
      )
      return row?.source_progress_incompatible === 0
    },
    pruneSourceHistory: async () => {
      observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
      await observer.execute(
        `DELETE FROM applied_tx WHERE collection_id = ? AND row_version <
          (SELECT latest_row_version FROM collection_version WHERE collection_id = ?)`,
        [`items`, `items`],
      )
    },
    hasResetMarker: async () => {
      const value = await durableResume()
      return (
        value !== null &&
        typeof value === `object` &&
        `kind` in value &&
        value.kind === `reset`
      )
    },
    // A pre-protocol cache or mismatched provenance record still has rows
    // and an Electric cursor. Reopen must not trust that cursor blindly.
    rewriteSourceProgress: async (format: `missing` | `foreign`) => {
      observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
      // The old format's key ledger followed arrival-order row writes and
      // therefore certified these wrong rows. Reconstruct that baseline;
      // merely deleting a token from an already incompatible cache would
      // not distinguish the startup provenance check.
      await observer.execute(
        `UPDATE collection_version SET source_progress_incompatible = 0 WHERE collection_id = ?`,
        [`items`],
      )
      if (format === `missing`) {
        await observer.execute(
          `DELETE FROM collection_metadata WHERE collection_id = ? AND key = ?`,
          [`items`, `electric:source-progress`],
        )
      } else {
        await observer.execute(
          `UPDATE collection_metadata SET value = ? WHERE collection_id = ? AND key = ?`,
          [
            JSON.stringify(`foreign-position`),
            `items`,
            `electric:source-progress`,
          ],
        )
      }
    },
    // A peer tab's collection reset, posted on the tabs' coordinator channel
    // as a peer would post it. No shipped host sends this notice yet, so
    // the premise is controlled; the tabs, their coordinators, and Electric
    // receive it through production.
    broadcastPeerReset: () => {
      if (!storageCollectionId) {
        throw new Error(`no commit notice named the storage collection yet`)
      }
      channel.postMessage({
        v: 1,
        dbName,
        collectionId: storageCollectionId,
        senderId: `peer-reset-tab`,
        ts: Date.now(),
        payload: {
          type: `collection:reset`,
          schemaVersion: 1,
          resetEpoch: ++resetEpoch,
        },
      })
    },
    // The durable rows of the shared Collection, read through a connection of
    // its own so the read counts as no host activity.
    durableRows: async (): Promise<Array<Item>> => {
      observer ??= createWASQLiteTestDatabase({ filename, timeout: 1000 })
      const registry = await observer.execute<{ table_name: string }>(
        `SELECT table_name FROM collection_registry WHERE collection_id = ?`,
        [`items`],
      )
      const table = registry[0]?.table_name
      if (!table) return []
      const rows = await observer.execute<{ value: string }>(
        `SELECT value FROM "${table}"`,
      )
      return rows
        .map((row) => JSON.parse(row.value) as Item)
        .map(({ id, label }) => ({ id, label }))
        .sort((left, right) => left.id - right.id)
    },
    close: async () => {
      captureAfterCommit = undefined
      await closeAll([
        () => observer?.close?.(),
        ...closers.reverse(),
        () => channel.close(),
        () => rmSync(directory, { recursive: true, force: true }),
      ])
    },
  }
}

type Host = ReturnType<typeof openHost>
type Tab = ReturnType<Host[`openTab`]>

async function openWarmTabs(host: Host, count: number, syncMode: SyncMode) {
  const tabs: Array<Tab> = []
  for (let index = 0; index < count; index++) {
    const tab = host.openTab(String.fromCharCode(65 + index), syncMode)
    for (let task = 0; task < 400 && !tab.hasStream(); task++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    oracleAssertion('openWarmTabs', () => expect(tab.hasStream()).toBe(true))
    tabs.push(tab)
  }
  return tabs
}

// Generated-history campaigns (ORC-007): a fixed seed and a random seed
// with the same property and budget. Copy the complete printed Replay:
// coordinates, including TANSTACK_DB_ORACLE_UNIT. TANSTACK_DB_ORACLE_SEED with
// TANSTACK_DB_ORACLE_PATH and TANSTACK_DB_ORACLE_PROPERTY=
// browser.multi-tab-reserved-history replays one recorded counterexample;
// TANSTACK_DB_ORACLE_RUNS_MULTIPLIER scales the budget.
const GENERATED_PROPERTY = `browser.multi-tab-reserved-history`
const GENERATED_FIXED_SEED = 952051961
const GENERATED_RUNS = 80

async function waitForStream(tab: Tab, count: number) {
  for (let task = 0; task < 400 && tab.streamCount() < count; task++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  oracleAssertion('waitForStream', () => expect(tab.streamCount()).toBe(count))
}

// The server after the deploy, answering a new stream from where it starts:
// the head handle is up to date, a full-snapshot request gets the head
// snapshot, and the old handle must refetch.
async function serveHead(
  host: Host,
  tab: Tab,
  startedAt: { handle: string | undefined; offset: string },
) {
  const head = { handle: `h2`, offset: `20_0` }
  if (startedAt.handle === `h2`) tab.deliver([upToDate], head)
  else if (startedAt.handle === undefined || startedAt.offset === `-1`) {
    tab.deliver([...afterDeploy.map(insert), upToDate], head)
  } else {
    tab.deliver([mustRefetch], {
      handle: startedAt.handle,
      offset: startedAt.offset,
    })
    await host.quiesce(`tab ${tab.tab} restart refetch open`)
    tab.deliver([...afterDeploy.map(insert), upToDate], head)
  }
  await host.quiesce(`tab ${tab.tab} restarted`)
}

// ---------------------------------------------------------------------------
// The server log. Snapshot 1 is the state before a deploy, snapshot 2 after:
// row 1 changes, row 2 is deleted, row 3 is new.
// ---------------------------------------------------------------------------

const beforeDeploy: Array<Item> = [
  { id: 1, label: `one` },
  { id: 2, label: `two` },
]
const afterDeploy: Array<Item> = [
  { id: 1, label: `one, refetched` },
  { id: 3, label: `three` },
]

describe(`multi-tab Electric over one persisted database`, () => {
  let host: Host | undefined
  // Shrinking must retain the violated law even when releasing the host fails.
  // AggregateError keeps the primary mismatch as cause and cleanup separately.
  const finishHistory = async (primary?: { error: unknown }) => {
    const failures: Array<unknown> = []
    if (primary) failures.push(primary.error)
    try {
      await host?.close()
    } catch (error) {
      failures.push(error)
    } finally {
      host = undefined
      streams.length = 0
    }
    if (primary && failures.length > 1)
      throw new AggregateError(
        failures,
        `${String(primary.error)}; secondary host cleanup failure`,
        { cause: primary.error },
      )
    if (failures.length) throw failures[0]
  }
  afterEach(() => finishHistory())

  // Law 1 grammar. Dimensions: two or three tabs; eager or on-demand
  // Collections; which tab finishes its refetch first; whether every tab's
  // must-refetch arrives before any refetch finishes (a storm) or each tab
  // finishes before the next receives must-refetch (staggered, the
  // neighbouring control); and whether the last tab's source stops for good
  // while it holds an open reserved transaction, through each terminal path
  // Electric has. That transaction is either its refetch or an ordinary batch
  // of a stream that resumed from the persisted position, with no up-to-date
  // yet. Resume invalidation needs the resumed batch: a refetch already
  // replaces the snapshot, and on-demand Collections never validate resume.
  //
  // A source that stops for good abandons its reserved transaction
  // (maintainer decision on #2226). So a stopped tab that is still open
  // applies its peers' refetch from durable rows, as it did before
  // reservations deferred hydrations. Electric then fails no further, except
  // that resume invalidation fails the source, as Electric documents: the
  // ready tab keeps `ready` with an error on its health node and still shows
  // durable rows (Law 3). The
  // application's recovery, cleanup and a restart, then brings
  // the tab to the head. After resume invalidation the restart must request a
  // full snapshot (electric.ts: "a full snapshot is required").
  type StormHistory = {
    tabCount: number
    syncMode: SyncMode
    finisher: `first` | `last`
    arrival: `storm` | `staggered`
    open: `refetch` | `resumed batch`
    stop: `none` | StreamStop
    recovery: `none` | `restart` | `reload`
  }
  const stormHistories: Array<StormHistory> = [2, 3].flatMap((tabCount) =>
    ([`eager`, `on-demand`] as const).flatMap((syncMode) =>
      ([`first`, `last`] as const).flatMap((finisher) =>
        ([`storm`, `staggered`] as const).flatMap((arrival) =>
          ([`refetch`, `resumed batch`] as const).flatMap((open) =>
            (
              [
                ...(open === `refetch` ? ([`none`] as const) : []),
                `error without retry`,
                `SDK gives up`,
                `signal aborted`,
                `cleanup`,
                ...(open === `resumed batch` && syncMode === `eager`
                  ? ([`resume invalidated`] as const)
                  : []),
              ] as const
            ).flatMap((stop) =>
              (stop === `none`
                ? ([`none`] as const)
                : ([`restart`, `reload`] as const)
              ).map((recovery) => ({
                tabCount,
                syncMode,
                finisher,
                arrival,
                open,
                stop,
                recovery,
              })),
            ),
          ),
        ),
      ),
    ),
  )
  // The storm driver: it runs one cell on real tabs and checks every tab's
  // rows and status against the law at each checkpoint.
  const runStormHistory = async ({
    tabCount,
    syncMode,
    finisher,
    arrival,
    open,
    stop,
    recovery,
  }: (typeof stormHistories)[number]) => {
    host = openHost()
    const tabs = await openWarmTabs(host, tabCount, syncMode)
    for (const tab of tabs) {
      tab.deliver([...beforeDeploy.map(insert), upToDate], {
        handle: `h1`,
        offset: `10_0`,
      })
      await host.quiesce(`tab ${tab.tab} warm`)
    }
    type RefetchReach =
      | `peer commit announced during an open refetch`
      | `stopped tab resumed from the persisted position`
      | `peer commit announced during the stopped tab's open transaction`
      | `a source stopped while its transaction was open`
      | `restarted tab opened a new stream`
    const reach = requiredBrowserObservations<RefetchReach>(
      `browser.multi-tab-reserved-refetch`,
      [
        ...(arrival === `storm`
          ? ([`peer commit announced during an open refetch`] as const)
          : []),
        ...(open === `resumed batch`
          ? ([`stopped tab resumed from the persisted position`] as const)
          : []),
        ...(stop === `none`
          ? []
          : ([
              `peer commit announced during the stopped tab's open transaction`,
              `a source stopped while its transaction was open`,
              `restarted tab opened a new stream`,
            ] as const)),
      ],
    )
    reach.beginHistory()

    // The last tab to finish is the one whose source may stop.
    const finishOrder = finisher === `first` ? tabs : [...tabs].reverse()
    const stoppedIndex =
      stop === `none` ? undefined : tabs.indexOf(finishOrder.at(-1)!)
    if (open === `resumed batch`) {
      // A page reload: the tab closes and reopens over the same database,
      // resuming from its persisted position. Its first batch after the
      // resume stays open, as a batch with no up-to-date does.
      const closing = tabs[stoppedIndex!]!
      const streamsBefore = closing.streamCount()
      await closing.close()
      await host.quiesce(`stopped tab closed`)
      const reopened = host.openTab(closing.tab, syncMode)
      await waitForStream(reopened, streamsBefore + 1)
      tabs[stoppedIndex!] = reopened
      if (reopened.startedAt().handle === `h1`) {
        reach.reach(`stopped tab resumed from the persisted position`)
      }
      reopened.deliver([upToDate], { handle: `h1`, offset: `10_0` })
      await host.quiesce(`stopped tab resumed`)
      reopened.deliver([update({ id: 1, label: `one, unfinished` })], {
        handle: `h1`,
        offset: `11_0`,
      })
      await host.quiesce(`resumed batch open`)
    }
    const stoppedTab =
      stoppedIndex === undefined ? undefined : tabs[stoppedIndex]
    const refetchingTabs = (
      finisher === `first` ? tabs : [...tabs].reverse()
    ).filter((tab) => open === `refetch` || tab !== stoppedTab)
    const noticesBefore = host.commitNotices()
    const stopSource = async () => {
      if (!stoppedTab || stop === `none`) return
      if (host!.commitNotices() > noticesBefore) {
        reach.reach(
          `peer commit announced during the stopped tab's open transaction`,
        )
      }
      void Promise.resolve(stoppedTab.stopStream(stop)).catch(() => undefined)
      await host!.quiesce(`tab ${stoppedTab.tab} source stopped`)
      reach.reach(`a source stopped while its transaction was open`)
    }
    const refetch = (tab: Tab) =>
      tab.deliver([...afterDeploy.map(insert), upToDate], {
        handle: `h2`,
        offset: `20_0`,
      })
    if (arrival === `storm`) {
      for (const tab of refetchingTabs)
        tab.deliver([mustRefetch], { handle: `h1`, offset: `10_0` })
      const noticesBeforeRefetch = host.commitNotices()
      await host.quiesce(`every refetch open`)
      // Each tab's reset marker is a peer notice for every other tab while
      // its own reserved refetch is open.
      if (host.commitNotices() > noticesBeforeRefetch) {
        reach.reach(`peer commit announced during an open refetch`)
      }
      for (const tab of refetchingTabs) {
        if (tab === stoppedTab) continue
        refetch(tab)
        await host.quiesce(`tab ${tab.tab} refetched`)
      }
      await stopSource()
    } else {
      for (const tab of refetchingTabs) {
        tab.deliver([mustRefetch], { handle: `h1`, offset: `10_0` })
        await host.quiesce(`tab ${tab.tab} refetch open`)
        if (tab === stoppedTab) continue
        refetch(tab)
        await host.quiesce(`tab ${tab.tab} refetched`)
      }
      await stopSource()
    }

    // Checkpoint 1, every source has delivered or stopped. A rejected
    // reserved commit would fail its source. A stopped tab that is still
    // open shows its peers' refetch, including one whose source failed on
    // resume invalidation (Law 3); a cleaned-up tab has no rows. Eager rows
    // must equal the head snapshot; on-demand rows are not judged (above).
    // Resume invalidation comes after the tab was ready, so the tab stays
    // `ready` and its health node records the source's error (#2168: after
    // readiness, sync failures never change Collection status).
    const stoppedStatus = stop === `cleanup` ? `cleaned-up` : `ready`
    const judgesRowsBeforeRestart = (tab: Tab) =>
      syncMode === `eager` && (tab !== stoppedTab || stop !== `cleanup`)
    const judgesSourceError = (tab: Tab) =>
      tab === stoppedTab && stop === `resume invalidated`
    const observe = (judgesRows: (tab: Tab) => boolean) =>
      tabs.map((tab) => ({
        tab: tab.tab,
        status: tab.collection.status,
        ...(judgesRows(tab) ? { rows: tab.publicRows() } : {}),
        ...(judgesSourceError(tab)
          ? { sourceError: tab.collection.health.error !== null }
          : {}),
      }))
    oracleAssertion('runStormHistory', () =>
      expect(observe(judgesRowsBeforeRestart)).toEqual(
        tabs.map((tab) => ({
          tab: tab.tab,
          status: tab === stoppedTab ? stoppedStatus : `ready`,
          ...(judgesRowsBeforeRestart(tab) ? { rows: afterDeploy } : {}),
          ...(judgesSourceError(tab) ? { sourceError: true } : {}),
        })),
      ),
    )

    // Checkpoint 2, after the application recovers the stopped tab and the
    // server answers its new stream from where it starts. A restart cleans
    // up and starts the same Collection again; a reload closes the tab and
    // opens it again over the same database, so it reads only durable
    // state.
    if (stoppedTab) {
      const streamsBefore = stoppedTab.streamCount()
      let recovered = stoppedTab
      if (recovery === `restart`) await stoppedTab.restart()
      else {
        await stoppedTab.close()
        await host.quiesce(`tab ${stoppedTab.tab} closed`)
        recovered = host.openTab(stoppedTab.tab, syncMode)
        tabs[stoppedIndex!] = recovered
      }
      await waitForStream(recovered, streamsBefore + 1)
      reach.reach(`restarted tab opened a new stream`)
      const restartedAt = recovered.startedAt()
      await serveHead(host, recovered, restartedAt)
      if (stop === `resume invalidated`) {
        oracleAssertion('runStormHistory', () =>
          expect(restartedAt).toEqual({ handle: undefined, offset: `-1` }),
        )
      }
      // The new sync run starts without the retired run's problems.
      oracleAssertion('runStormHistory', () =>
        expect(observe(() => syncMode === `eager`)).toEqual(
          tabs.map((tab) => ({
            tab: tab.tab,
            status: `ready`,
            ...(syncMode === `eager` ? { rows: afterDeploy } : {}),
            ...(judgesSourceError(tab) ? { sourceError: false } : {}),
          })),
        ),
      )
    }
    reach.assertReached()
  }
  oracleProperty({
    id: `browser.multi-tab-refetch-storm`,
    law: {
      statement: `Every tab's reserved refetch commits across a refetch storm, no Collection enters error, and once every stream has delivered the new snapshot every tab shows it (Law 1); a stopped tab's recovery brings it to the head.`,
      authority: `SyncPersistenceCapabilityV1 reserveCommitTurn (packages/db/src/types.ts), widened by maintainer decision on issue #2226 to every persisted hydration.`,
      limits: `The enumerated storm cells: two or three tabs, eager or on-demand, each finisher, arrival, open, stop, and recovery; a controlled stream in one process.`,
    },
    owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
    histories: stormHistories,
    label: ({ tabCount, syncMode, finisher, arrival, open, stop, recovery }) =>
      `commits every reserved refetch across tabs (${tabCount} tabs, ${syncMode}, ${finisher} finishes first, ${arrival}, open ${open}, stop: ${stop}, recovery: ${recovery})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`multi-tab refetch storm`, plan, observe, () =>
        runStormHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
    timeout: 30_000,
  })

  // Law 1 and Law 3, generated histories. The enumerated grammar above fixes
  // one refetch storm and one stopped tab. These histories interleave, in any
  // legal order:
  //
  // - server changes (insert, update, or delete of one of four rows);
  // - deploys, after which every stream must refetch;
  // - a peer reset, which abandons every open reserved transaction (Law 5);
  // - deliveries to one tab: part of what its stream still owes, with no
  //   up-to-date, which leaves a reserved transaction open, or everything it
  //   owes and up-to-date, which commits it;
  // - a tab's source stopping for good (each terminal path except resume
  //   invalidation, which the enumerated grammar owns);
  // - recovery of a stopped tab, and a reload of a running tab.
  //
  // Model. The server is a log per shape handle. Only a completed source
  // batch can establish a result. The expected durable rows are the fold of
  // the greatest completed prefix for that handle. A provider refetch
  // establishes the next handle. A peer reset abandons open transactions
  // without applying their rows.
  //
  // Checkpoint after every step, at host quiescence:
  // - every status is the one the model owes: `error` only for a failed
  //   first load, `cleaned-up` only for a tab stopped by cleanup; a
  //   reset-abandoned commit fails the source, which keeps a ready tab
  //   `ready` with an error on its health node (Law 5);
  // - the durable rows equal the fold;
  // - every open tab with no open transaction shows the durable rows. That
  //   includes a tab whose source stopped: it abandoned its transaction, so
  //   its peers' commits apply to it (Law 1, Law 3).
  // After the history, every tab recovers and catches up. Then every tab must
  // show the durable rows, and the durable rows must be the server head when
  // the fold says so.
  //
  // The model reads one production fact: the position a new stream asks the
  // server to start from. The simulated server answers that request; the
  // model does not judge it, except that a full-snapshot request must get a
  // full snapshot.
  type HistoryStep =
    | { kind: `server change`; key: number; pick: number }
    | { kind: `deploy` }
    | { kind: `peer reset` }
    | { kind: `advance`; tab: number; pick: number }
    | { kind: `catch up`; tab: number; pick: number }
    // Other fixed histories may also close a tab for good.
    | { kind: `close`; tab: number }
    | { kind: `stop`; tab: number; pick: number }
    | {
        kind: `recover`
        tab: number
        pick: number
        callerCursor?: CallerCursor
      }
  const historyStep: fc.Arbitrary<HistoryStep> = fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`server change` as const),
        key: fc.integer({ min: 1, max: 4 }),
        pick: fc.nat(5),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant(`deploy` as const) }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant(`peer reset` as const) }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`advance` as const),
        tab: fc.nat(2),
        pick: fc.nat(5),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`catch up` as const),
        tab: fc.nat(2),
        // 0 delivers everything owed; n commits only the next n changes, as
        // a server answering at an earlier moment does.
        pick: fc.nat(3),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`stop` as const),
        tab: fc.nat(2),
        pick: fc.nat(3),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant(`recover` as const),
        tab: fc.nat(2),
        pick: fc.nat(1),
      }),
    },
  )
  // Construct stop/peer boundaries before the arbitrary interleavings. A
  // partial delivery opens the source's reservation; its stop must abandon
  // that reservation so the peer's next commit can apply (Laws 1 and 3).
  // Every stop kind occurs in a generated order, with a distinct running
  // peer. Recovery and catch-up separate the blocks. Four membership toggles
  // of an initially absent key restore the original rows before the tail.
  // The prefix adds 24 steps to the unchanged 8–24-step arbitrary tail. An
  // ending dimension either leaves that final state untouched or adds a
  // reset/stop suffix of 4 + 2*tabCount steps (8 or 10), or a lagging-commit
  // suffix of 6 + 3*tabCount steps (12 or 15). Removing
  // the open delivery, stop, or peer commit loses the law's premise; recovering
  // before the peer commit would test a different boundary. Existing fixed
  // histories still use the same driver without this prefix.
  const generatedHistory = fc
    .record({
      tabCount: fc.integer({ min: 2, max: 3 }),
      source: fc.nat(2),
      key: fc.constantFrom(3, 4),
      recovery: fc.nat(1),
      ending: fc.constantFrom(
        `arbitrary` as const,
        `reset` as const,
        `stop` as const,
        `lagging` as const,
      ),
      stopOrder: fc.shuffledSubarray([0, 1, 2, 3], {
        minLength: 4,
        maxLength: 4,
      }),
      steps: fc.array(historyStep, { minLength: 8, maxLength: 24 }),
    })
    .map(
      ({
        tabCount,
        source,
        key,
        recovery,
        ending,
        stopOrder,
        steps,
      }): GeneratedHistory => {
        const tab = source % tabCount
        const peer = (tab + 1) % tabCount
        return {
          tabCount,
          steps: [
            ...stopOrder.flatMap((pick): Array<HistoryStep> => [
              { kind: `server change`, key, pick: 0 },
              { kind: `advance`, tab, pick: 0 },
              { kind: `stop`, tab, pick },
              { kind: `catch up`, tab: peer, pick: 0 },
              { kind: `recover`, tab, pick: recovery },
              { kind: `catch up`, tab, pick: 0 },
            ]),
            ...steps,
            // Preserve arbitrary final states as well as constructing the rare
            // final-reset and stopped-tab boundaries. The constructive endings
            // start a fresh handle, recover every tab, then deliver one change
            // without committing it. Reset abandons that reservation, so final
            // delivery judges its failure before recovery (Laws 2/5). Stop
            // instead leaves final catch-up to restart the stopped source.
            // The lagging ending first establishes the key, then a peer commits
            // two updates and the selected tab commits only the older one. It
            // leaves that actual overwrite for final catch-up to repair. A
            // server change alone establishes only durable/server divergence.
            // Tab roles, key and two/three-tab host vary with this grammar.
            // Removing either update or the partial commit loses the overwrite;
            // removing advance or reset loses that premise; catching up here
            // would move the failure out of the final observation cut.
            ...(ending === `arbitrary`
              ? []
              : [
                  { kind: `deploy` as const },
                  ...Array.from(
                    { length: tabCount },
                    (_, index): Array<HistoryStep> => [
                      { kind: `recover`, tab: index, pick: recovery },
                      { kind: `catch up`, tab: index, pick: 0 },
                    ],
                  ).flat(),
                  ...(ending === `lagging`
                    ? [
                        { kind: `server change` as const, key, pick: 1 },
                        ...Array.from({ length: tabCount }, (_, index) => ({
                          kind: `catch up` as const,
                          tab: index,
                          pick: 0,
                        })),
                        { kind: `server change` as const, key, pick: 1 },
                        { kind: `server change` as const, key, pick: 1 },
                        { kind: `catch up` as const, tab: peer, pick: 0 },
                        { kind: `catch up` as const, tab, pick: 1 },
                      ]
                    : [
                        { kind: `server change` as const, key, pick: 0 },
                        { kind: `advance` as const, tab, pick: 0 },
                        ending === `reset`
                          ? { kind: `peer reset` as const }
                          : { kind: `stop` as const, tab, pick: stopOrder[0]! },
                      ]),
                ]),
          ],
        }
      },
    )
  type GeneratedHistory = { tabCount: number; steps: Array<HistoryStep> }

  type ServerLog = {
    handle: number
    // Versions under the current handle; version 0 is the snapshot.
    snapshot: Map<number, string>
    changes: Array<{ version: number; message: Message<Item> }>
    rows: Map<number, string>
  }
  type TabModel = {
    stopped: StreamStop | undefined
    // The position the stream has delivered: a handle and a version. An
    // undefined handle means the stream owes a full snapshot.
    handle: number | undefined
    version: number
    // Messages of the open transaction, and whether it truncates first.
    open: Array<Message<Item>> | undefined
    truncates: boolean
    // Collection readiness: a new sync run is `loading` until its own
    // stream's first up-to-date. A stop before then is the final initial
    // failure, which puts the Collection in `error` (Electric's initial-sync
    // law). A Collection status changes only through its own source: a
    // peer's durable commit reloads the rows but leaves the status alone
    // (maintainer decision on PR #2265, Law 4).
    ready: boolean
    // A sync run that resumed from a persisted position, so Electric checks
    // that each update names a row it holds.
    resumed: boolean
    failedInitialSync: boolean
    // The stop that ended an open transaction, until the tab recovers. A
    // peer commit in that interval is the premise of the abandon law.
    stoppedMidTransaction: StreamStop | undefined
    closed: boolean
    // A peer reset abandoned this tab's open transaction. Electric still
    // holds it, so its next commit rejects and the source fails (maintainer
    // decision on PR #2265, Law 5); the app then restarts it.
    abandonedByReset: boolean
    failedByReset: boolean
  }
  const stops: ReadonlyArray<StreamStop> = [
    `error without retry`,
    `SDK gives up`,
    `signal aborted`,
    `cleanup`,
  ]
  const rowsOf = (rows: Map<number, string>): Array<Item> =>
    [...rows]
      .map(([id, label]) => ({ id, label }))
      .sort((left, right) => left.id - right.id)
  const position = (log: ServerLog, version: number) => ({
    handle: `h${log.handle}`,
    offset: `${version}_0`,
  })
  // The request a new stream made, read as a model position.
  const requestedPosition = (
    startedAt: { handle: string | undefined; offset: string },
    log: ServerLog,
  ): Pick<TabModel, `handle` | `version`> => {
    // Electric's legal `now` request begins at the current source head and
    // supplies no baseline rows, even when no handle was specified.
    if (startedAt.offset === `now`) {
      return { handle: log.handle, version: log.changes.at(-1)?.version ?? 0 }
    }
    if (startedAt.handle === undefined || startedAt.offset === `-1`) {
      return { handle: undefined, version: -1 }
    }
    const handle = Number(startedAt.handle.slice(1))
    const version = Number(startedAt.offset.split(`_`)[0])
    return handle === log.handle
      ? { handle, version }
      : { handle, version: Number.NaN }
  }

  const runGeneratedHistory = async (
    { tabCount, steps }: GeneratedHistory,
    onPeerDeletedPartial: (
      tabIndex: number,
      start: { handle: string | undefined; offset: string },
    ) => void,
  ) => {
    host = openHost()
    const activeHost = host
    const tabs = await openWarmTabs(activeHost, tabCount, `eager`)
    const log: ServerLog = {
      handle: 1,
      snapshot: new Map(beforeDeploy.map((row) => [row.id, row.label])),
      changes: [],
      rows: new Map(beforeDeploy.map((row) => [row.id, row.label])),
    }
    const durable = new Map<number, string>()
    const resumedAfterPeerDelete = new Map<number, number>()
    const models: Array<TabModel> = tabs.map(() => ({
      stopped: undefined,
      handle: undefined,
      version: -1,
      open: undefined,
      truncates: false,
      ready: false,
      failedInitialSync: false,
      resumed: false,
      stoppedMidTransaction: undefined,
      closed: false,
      abandonedByReset: false,
      failedByReset: false,
    }))
    let serverVersion = 0
    generatedReach.beginHistory()

    let established: { handle: number; version: number } | undefined
    const commit = (model: TabModel) => {
      if (
        established?.handle !== log.handle ||
        model.version > established.version
      ) {
        established = { handle: log.handle, version: model.version }
        durable.clear()
        for (const [key, label] of log.snapshot) durable.set(key, label)
        for (const { version, message } of log.changes) {
          if (version > established.version) break
          if (!(`key` in message)) continue
          if (message.headers.operation === `delete`)
            durable.delete(message.value.id)
          else durable.set(message.value.id, message.value.label)
        }
      } else if (model.version < established.version && model.open?.length) {
        generatedReach.reach(`older complete delivery after a peer advanced`)
      }
      model.open = undefined
      model.truncates = false
    }
    const abandon = (model: TabModel) => {
      model.open = undefined
      model.truncates = false
    }
    // What the server sends one tab next: must-refetch for a stale handle,
    // the snapshot for a full-snapshot request, or the changes it owes.
    const deliver = async (
      index: number,
      upTo: number | `all`,
      commits: boolean,
      replacement = false,
    ) => {
      const tab = tabs[index]!
      const model = models[index]!
      if (model.handle !== undefined && model.handle !== log.handle) {
        tab.deliver([mustRefetch], {
          handle: `h${model.handle}`,
          offset: `${Math.max(model.version, 0)}_0`,
        })
        generatedReach.reach(`must-refetch delivered`)
        abandon(model)
        model.open = []
        model.truncates = true
        model.handle = undefined
        model.version = -1
        await activeHost.quiesce(`tab ${tab.tab} must-refetch`)
        if (!commits) return
      }
      const messages: Array<Message<Item>> = []
      if (model.handle === undefined) {
        model.open ??= []
        model.truncates = true
        messages.push(
          ...rowsOf(log.snapshot).map(insert),
          ...log.changes.map((change) => change.message),
        )
        model.handle = log.handle
        model.version = serverVersion
      } else {
        const owed = log.changes.filter(
          (change) => change.version > model.version,
        )
        const count = upTo === `all` ? owed.length : Math.min(upTo, owed.length)
        messages.push(...owed.slice(0, count).map((change) => change.message))
        model.version = count > 0 ? owed[count - 1]!.version : model.version
        if (messages.length > 0) model.open ??= []
      }
      // Electric's updates carry only changed columns (the shape's default
      // replica), so an update cannot create a row the tab does not hold,
      // and Electric drops it. The tab holds the durable rows, or, inside a
      // refetch, the snapshot it has received. The broad generated campaign
      // leaves resumed missing rows to the dedicated source-evidence property.
      // The fixed #2267 replay supplies a complete callback at the exact peer
      // endpoint and checks that the resumed source stays healthy.
      const held = new Set<number>(model.truncates ? [] : durable.keys())
      const track = (message: Message<Item>) => {
        if (!(`key` in message)) return
        if (message.headers.operation === `delete`)
          held.delete(message.value.id)
        else held.add(message.value.id)
      }
      for (const message of model.open ?? []) track(message)
      const applied = messages.filter((message) => {
        if (
          `key` in message &&
          message.headers.operation === `update` &&
          !held.has(message.value.id)
        ) {
          if (model.resumed && !model.truncates) {
            onPeerDeletedPartial(index, tab.startedAt())
            if (!resumedAfterPeerDelete.has(index))
              resumedAfterPeerDelete.set(index, tab.streamCount())
          }
          return false
        }
        track(message)
        return true
      })
      model.open?.push(...applied)
      const complete = commits
      if (messages.length === 0 && !complete) return
      const streamCount = tab.streamCount()
      const beforeDelivery = established
      tab.deliver(
        complete ? [...messages, upToDate] : messages,
        position(log, model.version),
      )
      if (complete && model.abandonedByReset) {
        generatedReach.reach(
          `reset-abandoned commit put the Collection in error`,
        )
        abandon(model)
        model.abandonedByReset = false
        model.failedByReset = true
      } else if (complete) {
        commit(model)
        model.ready = true
      }
      await activeHost.quiesce(`tab ${tab.tab} delivered`)
      if (tab.streamCount() > streamCount && !model.failedByReset) {
        const start = requestedPosition(tab.startedAt(), log)
        oracleAssertion('source replacement position', () => {
          expect(replacement).toBe(false)
          expect(
            start.handle === undefined ||
              (beforeDelivery !== undefined &&
                start.handle === beforeDelivery.handle &&
                start.version === beforeDelivery.version),
          ).toBe(true)
        })
        abandon(model)
        Object.assign(model, start)
        model.resumed = start.handle !== undefined
        await deliver(index, `all`, true, true)
      }
    }
    const recover = async (
      index: number,
      how: `restart` | `reload`,
      cursor: CallerCursor = `none`,
    ) => {
      const stopped = tabs[index]!
      const streamsBefore = stopped.streamCount()
      // A caller can repeat the current source position, but that position
      // supplies no missing rows. Initial-offset and handle-only requests
      // are legal full-snapshot neighbors of the explicit resumed request.
      const head = position(log, serverVersion)
      const callerPosition: ExplicitPosition =
        cursor === `resume`
          ? {
              handle: head.handle,
              offset: head.offset as `${number}_${number}`,
            }
          : cursor === `handle`
            ? { handle: head.handle }
            : cursor === `initial-offset`
              ? { offset: `-1` }
              : cursor === `now`
                ? { offset: `now` }
                : {}
      let recovered = stopped
      if (how === `restart`) await stopped.restart(callerPosition)
      else {
        await stopped.close()
        await activeHost.quiesce(`tab ${stopped.tab} closed`)
        recovered = activeHost.openTab(stopped.tab, `eager`, callerPosition)
        tabs[index] = recovered
      }
      abandon(models[index]!)
      await waitForStream(recovered, streamsBefore + 1)
      generatedReach.reach(`tab recovered`)
      const requested = requestedPosition(recovered.startedAt(), log)
      Object.assign(models[index]!, {
        stopped: undefined,
        ready: false,
        failedInitialSync: false,
        resumed: requested.handle !== undefined,
        stoppedMidTransaction: undefined,
        abandonedByReset: false,
        failedByReset: false,
        ...requested,
      })
      await activeHost.quiesce(`tab ${recovered.tab} recovered`)
    }

    const check = async (label: string, head?: Array<Item>) => {
      const expectedDurable = head ?? rowsOf(durable)
      // A tab closed for good is a cleaned-up Collection with no rows.
      const judgesRows = (index: number) =>
        models[index]!.open === undefined &&
        models[index]!.stopped !== `cleanup` &&
        !models[index]!.closed
      const expectedStatus = (index: number) =>
        models[index]!.stopped === `cleanup` || models[index]!.closed
          ? `cleaned-up`
          : models[index]!.failedInitialSync ||
              (models[index]!.failedByReset && !models[index]!.ready)
            ? `error`
            : models[index]!.ready
              ? `ready`
              : `loading`
      const expected = {
        durableRows: expectedDurable,
        tabs: tabs.map((tab, index) => ({
          tab: tab.tab,
          status: expectedStatus(index),
          ...(judgesRows(index) ? { rows: expectedDurable } : {}),
          // The reset-abandoned source failed (Law 5).
          ...(models[index]!.failedByReset || resumedAfterPeerDelete.has(index)
            ? { sourceError: models[index]!.failedByReset }
            : {}),
          ...(resumedAfterPeerDelete.has(index)
            ? {
                sourceStreams: resumedAfterPeerDelete.get(index),
                sourceStopped: false,
              }
            : {}),
        })),
      }
      const actual = {
        durableRows: await activeHost.durableRows(),
        tabs: tabs.map((tab, index) => ({
          tab: tab.tab,
          status: tab.collection.status,
          ...(judgesRows(index) ? { rows: tab.publicRows() } : {}),
          ...(models[index]!.failedByReset || resumedAfterPeerDelete.has(index)
            ? { sourceError: tab.collection.health.error !== null }
            : {}),
          ...(resumedAfterPeerDelete.has(index)
            ? {
                sourceStreams: tab.streamCount(),
                sourceStopped: tab.streamStopped(),
              }
            : {}),
        })),
      }
      // fast-check reports only the message, so it carries both sides, plus
      // each errored Collection's reason, which `preload()` rejects with.
      const errors = tabs.flatMap(({ collection, tab }) =>
        collection.health.error
          ? [`${tab}: ${collection.health.error.message}`]
          : [],
      )
      oracleAssertion('runGeneratedHistory', () =>
        expect(
          actual,
          `${label}\nactual   ${JSON.stringify(actual)}\nexpected ${JSON.stringify(expected)}\nerrors   ${JSON.stringify(errors.filter(Boolean))}`,
        ).toEqual(expected),
      )
    }

    // Warm start: every tab delivers the snapshot and commits it.
    for (const index of tabs.keys()) await deliver(index, `all`, true)
    await check(`warm`)

    for (const [stepIndex, step] of steps.entries()) {
      const openBefore = models.some((model) => model.open !== undefined)
      const unreadyBefore = models.some(
        (model) =>
          model.stopped !== `cleanup` &&
          (!model.ready || model.failedInitialSync),
      )
      const noticesBefore = activeHost.commitNotices()
      if (step.kind === `server change`) {
        serverVersion++
        const present = log.rows.has(step.key)
        const operation = !present
          ? `insert`
          : step.pick % 3 === 0
            ? `delete`
            : `update`
        const row = { id: step.key, label: `v${serverVersion}` }
        if (operation === `delete`) log.rows.delete(step.key)
        else log.rows.set(step.key, row.label)
        log.changes.push({
          version: serverVersion,
          message: {
            key: String(row.id),
            value: row,
            headers: { operation },
          },
        })
      } else if (step.kind === `close`) {
        const index = step.tab % tabs.length
        await tabs[index]!.close()
        abandon(models[index]!)
        models[index]!.closed = true
        await activeHost.quiesce(`tab ${tabs[index]!.tab} closed for good`)
      } else if (step.kind === `peer reset`) {
        // A peer reset abandons every open reserved transaction that began
        // before it (maintainer decision on PR #2265). It changes no durable
        // row, so every tab reloads the same durable rows.
        if (models.some((model) => model.open !== undefined)) {
          generatedReach.reach(`peer reset abandoned an open transaction`)
        }
        for (const model of models) {
          if (model.open !== undefined && model.stopped === undefined) {
            model.abandonedByReset = true
          }
          abandon(model)
        }
        activeHost.broadcastPeerReset()
        await activeHost.quiesce(`peer reset applied`)
      } else if (step.kind === `deploy`) {
        log.handle++
        serverVersion = 0
        log.snapshot = new Map(log.rows)
        log.changes = []
      } else {
        // A stop goes to a tab with an open transaction when there is one,
        // so the generator reaches the state the abandon law is about.
        const openTabs = models.flatMap((model, index) =>
          model.open !== undefined && model.stopped === undefined
            ? [index]
            : [],
        )
        // Only `recover` recovers a stopped tab. Another step aimed at a
        // stopped tab goes to a running one, so a stopped tab stays stopped
        // while its peers commit.
        const runningTabs = models.flatMap((model, index) =>
          model.stopped === undefined && !model.failedByReset ? [index] : [],
        )
        const index =
          step.kind === `stop` && openTabs.length > 0
            ? openTabs[step.tab % openTabs.length]!
            : step.kind !== `recover` &&
                (models[step.tab % tabs.length]!.stopped !== undefined ||
                  models[step.tab % tabs.length]!.failedByReset) &&
                runningTabs.length > 0
              ? runningTabs[step.tab % runningTabs.length]!
              : step.tab % tabs.length
        const model = models[index]!
        if (
          model.stopped !== undefined ||
          model.failedByReset ||
          step.kind === `recover`
        ) {
          // A running tab can only reload; a stopped tab restarts or reloads.
          const how =
            (model.stopped === undefined && !model.failedByReset) ||
            (step.kind === `recover` && step.pick === 1)
              ? `reload`
              : `restart`
          await recover(
            index,
            how,
            step.kind === `recover` ? step.callerCursor : undefined,
          )
        } else if (step.kind === `stop`) {
          const how = stops[step.pick % stops.length]!
          if (model.open !== undefined) {
            generatedReach.reach(`source stopped with an open transaction`)
            model.stoppedMidTransaction = how
          }
          void Promise.resolve(tabs[index]!.stopStream(how)).catch(
            () => undefined,
          )
          model.stopped = how
          // Electric abandons the dead transaction itself, so nothing errors.
          model.abandonedByReset = false
          abandon(model)
          model.failedInitialSync = how !== `cleanup` && !model.ready
          await activeHost.quiesce(`tab ${tabs[index]!.tab} stopped`)
        } else {
          await deliver(
            index,
            step.kind === `catch up`
              ? step.pick === 0
                ? `all`
                : step.pick
              : step.pick + 1,
            step.kind === `catch up`,
          )
        }
      }
      if (activeHost.commitNotices() > noticesBefore) {
        for (const model of models) {
          const stop = model.stoppedMidTransaction
          if (
            stop === `error without retry` ||
            stop === `SDK gives up` ||
            stop === `signal aborted`
          ) {
            generatedReach.reach(`peer commit after ${stop} mid-transaction`)
          }
        }
      }
      if (unreadyBefore && activeHost.commitNotices() > noticesBefore) {
        generatedReach.reach(`peer commit while a tab was not ready`)
      }
      if (openBefore && activeHost.commitNotices() > noticesBefore) {
        const stillOpen = models.some((model) => model.open !== undefined)
        if (stillOpen) {
          generatedReach.reach(
            `peer commit during an open reserved transaction`,
          )
        }
      }
      if (rowsOf(durable).some(({ id, label }) => log.rows.get(id) !== label)) {
        generatedReach.reach(`durable rows behind the server`)
      }
      await check(`after step ${stepIndex}: ${JSON.stringify(step)}`)
    }

    // Law 2: every open tab recovers and catches up. The completed
    // durable source prefix then equals the provider head.
    for (const index of tabs.keys()) {
      if (models[index]!.closed) continue
      if (
        models[index]!.stopped !== undefined ||
        models[index]!.failedByReset
      ) {
        generatedReach.reach(`stopped source restarted during final catch-up`)
        await recover(index, `restart`)
      }
      const divergentBeforeFinal =
        rowsOf(durable).some(({ id, label }) => log.rows.get(id) !== label) ||
        rowsOf(log.rows).some(({ id, label }) => durable.get(id) !== label)
      await deliver(index, `all`, true)
      // A reset-abandoned transaction fails only when delivery tries to
      // commit it. Judge Law 5 at that cut before the restart establishes
      // Law 2's successful catch-up premise.
      await check(`after final delivery to tab ${tabs[index]!.tab}`)
      if (
        divergentBeforeFinal &&
        !models[index]!.failedByReset &&
        JSON.stringify(rowsOf(durable)) === JSON.stringify(rowsOf(log.rows))
      )
        generatedReach.reach(
          `durable divergence repaired during final catch-up`,
        )
      if (models[index]!.failedByReset) {
        await recover(index, `restart`)
        await deliver(index, `all`, true)
        await check(`after reset recovery of tab ${tabs[index]!.tab}`)
        generatedReach.reach(
          `reset-abandoned source recovered during final catch-up`,
        )
      }
    }
    await check(`after every tab caught up`, rowsOf(log.rows))
    if (models.every((model) => !model.closed)) {
      const sourceHeadComparison = sourceHeadViolation(rowsOf(log.rows), {
        durableRows: await activeHost.durableRows(),
        tabs: tabs.map((tab) => ({
          status: tab.collection.status,
          rows: tab.publicRows(),
        })),
      })
      oracleAssertion('runGeneratedHistory', () =>
        expect(sourceHeadComparison).toBeUndefined(),
      )
    }
  }

  // #2281 checks startup from a prior incompatible cache. The model folds
  // its authored source writes, then the driver initializes a durable cache
  // with opposite membership at that source position. The #2209 property
  // separately judges whether a live peer can introduce such divergence.
  const sourcePrefixHistory = fc.record({
    key: fc.constantFrom(1, 3),
    pairs: fc.integer({ min: 1, max: 3 }),
    fastTab: fc.integer({ min: 0, max: 1 }),
    advancingBatch: fc.constantFrom(`empty` as const, `disjoint` as const),
    drain: fc.boolean(),
    recovery: fc.integer({ min: 0, max: 1 }),
    progressFormat: fc.constantFrom(
      `current` as const,
      `missing` as const,
      `foreign` as const,
    ),
    callerCursor: fc.constantFrom<CallerCursor>(
      `none`,
      `initial-offset`,
      `handle`,
      `resume`,
      `now`,
    ),
  })
  const states = [
    `present/empty`,
    `present/disjoint`,
    `absent/empty`,
    `absent/disjoint`,
    `drained before recovery`,
    `missing progress at recovery`,
    `foreign progress at recovery`,
    `divergent source restart`,
    `divergent source reload`,
    `explicit resume at divergent recovery`,
    `explicit now at divergent recovery`,
    `explicit initial offset at recovery`,
    `explicit handle at recovery`,
    `interrupted reset before explicit resume recovery`,
    `interrupted reset before explicit now recovery`,
  ] as const
  let sourcePrefixReach = requiredBrowserObservations(
    'browser.electric-source-prefix',
    states,
  )
  const judgeSourcePrefix = async (
    history: typeof sourcePrefixHistory extends fc.Arbitrary<infer T>
      ? T
      : never,
  ) => {
    const source = new Map(beforeDeploy.map(({ id, label }) => [id, label]))
    const change: Array<Message<Item>> = []
    for (let step = 0; step < history.pairs * 2; step++) {
      const key = history.key
      const value = { id: key, label: `v${step + 1}` }
      if (source.delete(key)) {
        change.push({
          key: String(key),
          value,
          headers: { operation: `delete` },
        })
      } else {
        source.set(key, value.label)
        change.push(insert(value))
      }
    }
    const opening = { handle: `h1`, offset: `0_0` }
    const checkpoint = (version: number) => ({
      handle: opening.handle,
      offset: `${version}_0` as const,
    })
    const advanced =
      history.advancingBatch === `disjoint`
        ? [{ id: 2, label: `advanced` }]
        : []
    for (const row of advanced) source.set(row.id, row.label)
    const finalPosition = checkpoint(change.length + advanced.length)
    const head = rowsOf(source)
    const callerPosition: ExplicitPosition =
      history.callerCursor === `resume`
        ? finalPosition
        : history.callerCursor === `handle`
          ? { handle: finalPosition.handle }
          : history.callerCursor === `initial-offset`
            ? { offset: `-1` }
            : history.callerCursor === `now`
              ? { offset: `now` }
              : {}
    const present = source.has(history.key)
    for (const interrupted of [false, true]) {
      sourcePrefixReach.beginHistory()
      const active = (host = openHost())
      let primary: { error: unknown } | undefined
      try {
        const [a, b] = await openWarmTabs(active, 2, `eager`)
        const [fast, slow] = history.fastTab === 0 ? [a!, b!] : [b!, a!]
        for (const tab of [a!, b!]) {
          tab.deliver([...beforeDeploy.map(insert), upToDate], opening)
          await active.quiesce(`initial source snapshot`)
        }
        fast.deliver([...change, upToDate], checkpoint(change.length))
        await active.quiesce(`source membership established`)
        fast.deliver([...advanced.map(update), upToDate], finalPosition)
        await active.quiesce(`source advancement established`)
        if (history.drain) {
          slow.deliver(
            [...change, ...advanced.map(update), upToDate],
            finalPosition,
          )
          await active.quiesce(`peer drained to the source head`)
          const durableRows = await active.durableRows()
          oracleAssertion('judgeSourcePrefix', () =>
            expect(
              sourceHeadViolation(head, {
                durableRows,
                tabs: [fast, slow].map((tab) => ({
                  status: tab.collection.status,
                  rows: tab.baseRows(),
                  error: tab.collection.health.error?.message,
                })),
              }),
            ).toBeUndefined(),
          )
          sourcePrefixReach.reach(`drained before recovery`)
        } else {
          await fast.seedIncompatible(present ? `delete` : `insert`, {
            id: history.key,
            label: `prior`,
          })
          const durable = await active.durableRows()
          oracleAssertion('judgeSourcePrefix', () => {
            expect(durable.some(({ id }) => id === history.key)).toBe(!present)
          })
          const compatible = await active.sourceProgressCompatible()
          oracleAssertion('judgeSourcePrefix', () =>
            expect(compatible).toBe(false),
          )
          sourcePrefixReach.reach(
            `${present ? `present` : `absent`}/${history.advancingBatch}`,
          )
          sourcePrefixReach.reach(
            `divergent source ${history.recovery === 0 ? `restart` : `reload`}`,
          )
        }
        if (history.progressFormat !== `current`) {
          await active.rewriteSourceProgress(history.progressFormat)
          sourcePrefixReach.reach(
            `${history.progressFormat} progress at recovery`,
          )
        }
        const rotate = async (tab: Tab, next: ExplicitPosition) => {
          if (history.recovery === 0) {
            const count = tab.streamCount()
            await tab.restart(next)
            await waitForStream(tab, count + 1)
            return tab
          }
          await tab.close()
          const reopened = active.openTab(`recovered-${tab.tab}`, `eager`, next)
          await waitForStream(reopened, 1)
          return reopened
        }
        let recovering = slow
        if (interrupted) {
          const cached = await active.durableRows()
          recovering = await rotate(slow, {})
          await active.quiesce(`startup paused before any provider delivery`)
          if (!history.drain) {
            const reset = await active.hasResetMarker()
            oracleAssertion('judgeSourcePrefix', () => {
              expect(reset).toBe(true)
              expect(recovering.startedAt().offset).toBe(`-1`)
              expect(recovering.collection.status).toBe(`loading`)
              expect(recovering.baseRows()).toEqual(cached)
            })
            if (
              history.callerCursor === `resume` ||
              history.callerCursor === `now`
            )
              sourcePrefixReach.reach(
                `interrupted reset before explicit ${history.callerCursor} recovery`,
              )
          }
        }
        const reopened = await rotate(recovering, callerPosition)
        if (!history.drain) {
          oracleAssertion('judgeSourcePrefix', () =>
            expect(reopened.startedAt().offset).toBe(`-1`),
          )
          if (
            history.callerCursor === `resume` ||
            history.callerCursor === `now`
          )
            sourcePrefixReach.reach(
              `explicit ${history.callerCursor} at divergent recovery`,
            )
        }
        if (history.callerCursor === `initial-offset`)
          sourcePrefixReach.reach(`explicit initial offset at recovery`)
        if (history.callerCursor === `handle`)
          sourcePrefixReach.reach(`explicit handle at recovery`)
        reopened.deliver(
          reopened.startedAt().offset === `-1`
            ? [...head.map(insert), upToDate]
            : [upToDate],
          finalPosition,
        )
        await active.quiesce(`source completed recovery`)
        const comparison = sourceHeadViolation(head, {
          durableRows: await active.durableRows(),
          tabs: [fast, reopened].map((tab) => ({
            status: tab.collection.status,
            rows: tab.baseRows(),
            error: tab.collection.health.error ?? undefined,
          })),
        })
        oracleAssertion('judgeSourcePrefix', () =>
          expect(comparison).toBeUndefined(),
        )
      } catch (error) {
        primary = { error }
      } finally {
        await finishHistory(primary)
      }
    }
  }
  registerBrowserProperty(
    sourcePrefixHistory,
    {
      id: 'browser.electric-source-prefix',
      owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
      runs: 80,
      fixedSeed: 2281,
      beforeCampaign: () => {
        sourcePrefixReach = requiredBrowserObservations(
          'browser.electric-source-prefix',
          states,
        )
      },
      afterCampaign: () => {
        console.info(
          'source prefix reach',
          Object.fromEntries(sourcePrefixReach.counts()),
        )
        sourcePrefixReach.assertReached()
      },
    },
    'converges after interleaved source prefixes',
    judgeSourcePrefix,
    600_000,
  )

  type GeneratedReach =
    | `stopped source restarted during final catch-up`
    | `durable divergence repaired during final catch-up`
    | `older complete delivery after a peer advanced`
    | `must-refetch delivered`
    | `peer commit during an open reserved transaction`
    | `source stopped with an open transaction`
    | `tab recovered`
    | `durable rows behind the server`
    | `peer commit while a tab was not ready`
    | `peer commit after error without retry mid-transaction`
    | `peer commit after SDK gives up mid-transaction`
    | `peer commit after signal aborted mid-transaction`
    | `peer reset abandoned an open transaction`
    | `reset-abandoned commit put the Collection in error`
    | `reset-abandoned source recovered during final catch-up`
  // The storm driver and the generated-history driver are the checks; the
  // generated driver folds committed batches into its own model of durable
  // rows. The storm cells and the generated-history arbitrary are the grammar.

  const createGeneratedReach = () =>
    requiredBrowserObservations<GeneratedReach>(
      `browser.multi-tab-reserved-history`,
      [
        `stopped source restarted during final catch-up`,
        `durable divergence repaired during final catch-up`,
        `older complete delivery after a peer advanced`,
        `must-refetch delivered`,
        `peer commit during an open reserved transaction`,
        `source stopped with an open transaction`,
        `tab recovered`,
        `durable rows behind the server`,
        `peer commit while a tab was not ready`,
        `peer commit after error without retry mid-transaction`,
        `peer commit after SDK gives up mid-transaction`,
        `peer commit after signal aborted mid-transaction`,
        `peer reset abandoned an open transaction`,
        `reset-abandoned commit put the Collection in error`,
        `reset-abandoned source recovered during final catch-up`,
      ],
    )
  let generatedReach = createGeneratedReach()

  registerBrowserProperty(
    generatedHistory,
    {
      id: GENERATED_PROPERTY,
      owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
      runs: GENERATED_RUNS,
      fixedSeed: GENERATED_FIXED_SEED,
      beforeCampaign: () => {
        generatedReach = createGeneratedReach()
      },
      afterCampaign: () => {
        console.info(
          'multi-tab generated reach',
          Object.fromEntries(generatedReach.counts()),
        )
        generatedReach.assertReached()
      },
    },
    'keeps reserved commits lawful across generated multi-tab histories',
    async (history) => {
      let primary: { error: unknown } | undefined
      try {
        // fc.pre discards a history that reaches the known limit.
        await runGeneratedHistory(history, () => fc.pre(false))
      } catch (error) {
        primary = { error }
      } finally {
        await finishHistory(primary)
      }
    },
    600_000,
  )

  // Fixed histories replay through the same generated-history driver and
  // checks, with the known-limit detector off. Each names the behavior it
  // proves, and one enumerated property below runs them all.
  const multiTabFixedHistories: Array<{
    name: string
    history: GeneratedHistory
    requiresPeerDeletedPartial?: boolean
  }> = []

  // CI reached a silent coordinator retry after both Collections cleaned up.
  // Replay the complete shrunk history through the unchanged product model.
  multiTabFixedHistories.push({
    name: `waits for a restarted tab commit after its previous leader cleaned up`,
    history: {
      tabCount: 2,
      steps: [
        {
          kind: 'server change',
          key: 3,
          pick: 0,
        },
        {
          kind: 'advance',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 3,
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'recover',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 3,
          pick: 0,
        },
        {
          kind: 'advance',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 2,
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'recover',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 3,
          pick: 0,
        },
        {
          kind: 'advance',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 1,
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'recover',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 3,
          pick: 0,
        },
        {
          kind: 'advance',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'recover',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 1,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 1,
          pick: 0,
        },
        {
          kind: 'advance',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'deploy',
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 3,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 3,
        },
        {
          kind: 'peer reset',
        },
        {
          kind: 'catch up',
          tab: 1,
          pick: 0,
        },
        {
          kind: 'catch up',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'stop',
          tab: 0,
          pick: 0,
        },
        {
          kind: 'server change',
          key: 1,
          pick: 0,
        },
      ],
    },
  })

  // The provider log orders the update before the delete. Positions are
  // compared by identity. The model predicts which callback endpoint exists
  // in the peer's applied prefix from the authored partitions alone.
  const prefixCases = [
    `split`,
    `split with surviving row`,
    `whole`,
    `unmatched`,
    `unknown`,
    `mixed unknown`,
    `unknown after overlap`,
    `new handle`,
    `local deletion`,
    `pruned journal`,
  ] as const
  type PrefixCase = (typeof prefixCases)[number]
  type PrefixInput = { laggingTab: 0 | 1; missingKey: 1 | 2; cell: PrefixCase }
  const resumePosition = (offset: string) => ({ handle: `same-shape`, offset })
  const baselinePosition = resumePosition(`0_0`)
  const updatePosition = resumePosition(`140_0`)
  const deletePosition = resumePosition(`892_0`)
  const laterPosition = resumePosition(`1420_0`)
  const replacementPosition = { handle: `replacement-shape`, offset: `0_0` }
  const sourcePrefixPlan = ({ laggingTab, missingKey, cell }: PrefixInput) => {
    const anchor = { id: 3 - missingKey, label: `anchor`, extra: `retained` }
    const target = { id: missingKey, label: `old`, extra: `retained` }
    const changesSurvivingRow = cell === `split with surviving row`
    const head = {
      id: anchor.id,
      label: changesSurvivingRow ? `newer` : anchor.label,
    }
    const partial: Message<Item> = {
      key: String(target.id),
      value: { id: target.id, label: `older` },
      headers: {
        operation: `update`,
        // The unmatched and unknown controls carry no independent txid
        // evidence that could establish the callback's source position.
        ...(cell === `split` || cell === `whole` || changesSurvivingRow
          ? { txids: [2267] }
          : {}),
      },
    }
    const removal: Message<Item> = {
      key: String(target.id),
      value: { id: target.id, label: `old` },
      headers: { operation: `delete` },
    }
    const olderBatch = {
      changes: [
        partial,
        ...(changesSurvivingRow
          ? [update({ id: anchor.id, label: `older surviving row` })]
          : []),
      ],
      position: updatePosition,
    }
    const deletionBatch = {
      changes: [removal, ...(changesSurvivingRow ? [update(head)] : [])],
      position: deletePosition,
    }
    const sourceLog = [olderBatch, deletionBatch]
    const peerBatches =
      cell === `split` ||
      cell === `new handle` ||
      cell === `pruned journal` ||
      changesSurvivingRow
        ? sourceLog
        : cell === `local deletion`
          ? [{ changes: [partial], position: updatePosition }]
          : [{ changes: [partial, removal], position: deletePosition }]
    const invalidAtSource = cell === `unknown` || cell === `mixed unknown`
    const invalidOverlap = cell === `unknown after overlap`
    const fault: Array<Message<Item>> = [
      ...(cell !== `unknown`
        ? [update({ id: anchor.id, label: `must not apply` })]
        : []),
      {
        key: `99`,
        value: { id: 99, label: `never sent` },
        headers: { operation: `update`, txids: [226799] },
      },
    ]
    const laggingBatch =
      cell === `whole`
        ? { changes: [partial, removal], position: deletePosition }
        : invalidAtSource || invalidOverlap
          ? {
              changes: invalidOverlap
                ? [...sourceLog.flatMap(({ changes }) => changes), ...fault]
                : fault,
              position: laterPosition,
            }
          : olderBatch
    const hasSameSource = cell !== `new handle` && cell !== `local deletion`
    return {
      laggingTab,
      cell,
      anchor,
      target,
      sourceLog,
      peerBatches,
      laggingBatch,
      head,
      invalidAtSource,
      invalidOverlap,
      fault,
      shouldContinue: hasSameSource && !invalidAtSource && !invalidOverlap,
    }
  }
  type PrefixPlan = ReturnType<typeof sourcePrefixPlan>

  // Equal endpoints identify the same position in one provider log. An
  // authored deletion must also be at or after that endpoint in the applied
  // peer prefix, for the particular row omitted from the durable snapshot.
  // The unmatched history makes the same row absent but hides the update's
  // intermediate endpoint inside a single peer commit.
  const resumeCovered = ({
    cell,
    peerBatches,
    laggingBatch,
    anchor,
  }: PrefixPlan) => {
    if (cell === `new handle` || cell === `pruned journal`) return false
    const endpoint = peerBatches.findIndex(
      ({ position }) =>
        position.offset === laggingBatch.position.offset &&
        position.handle === laggingBatch.position.handle,
    )
    if (endpoint < 0) return false
    const absentKeys = laggingBatch.changes.flatMap((message) =>
      `key` in message &&
      message.headers.operation === `update` &&
      message.key !== String(anchor.id)
        ? [message.key]
        : [],
    )
    const removals = peerBatches
      .slice(endpoint)
      .flatMap(({ changes }) =>
        changes.flatMap((message) =>
          `key` in message && message.headers.operation === `delete`
            ? [message.key]
            : [],
        ),
      )
    return (
      absentKeys.length > 0 && absentKeys.every((key) => removals.includes(key))
    )
  }
  const drivePrefix = async (
    plan: PrefixPlan,
    reached: (state: string) => void,
  ) => {
    host = openHost()
    const activeHost = host
    const {
      laggingTab,
      cell,
      anchor,
      target,
      peerBatches,
      laggingBatch,
      head,
    } = plan
    const seed = activeHost.openTab(`seed`, `eager`)
    await waitForStream(seed, 1)
    seed.deliver([insert(anchor), insert(target), upToDate], baselinePosition)
    await activeHost.quiesce(`seed stream certified the snapshot`)
    await seed.close()
    await activeHost.quiesce(`seed stream left the election`)
    const leader = activeHost.openTab(`A`, `eager`)
    await waitForStream(leader, 1)
    await leader.elect()
    const follower = activeHost.openTab(`B`, `eager`)
    await waitForStream(follower, 1)
    for (const tab of [leader, follower]) {
      oracleAssertion(`tab starts at the certified baseline`, () =>
        expect(tab.startedAt()).toEqual(baselinePosition),
      )
      tab.deliver([upToDate], baselinePosition)
      await activeHost.quiesce(`tab completed its initial resume`)
    }
    const [lagging, peer] =
      laggingTab === 0 ? [leader, follower] : [follower, leader]
    oracleAssertion(`one tab owns the shared collection election`, () => {
      expect(lagging.isLeader()).toBe(laggingTab === 0)
      expect(peer.isLeader()).toBe(laggingTab !== 0)
    })

    for (const { changes, position: checkpoint } of peerBatches) {
      peer.deliver([...changes, upToDate], checkpoint)
      await activeHost.quiesce(`peer applied ${checkpoint.offset}`)
      const resume = await activeHost.durableResume()
      oracleAssertion(`peer source endpoint is durable`, () =>
        expect(resume).toMatchObject({ kind: `resume`, ...checkpoint }),
      )
      if (checkpoint === updatePosition)
        oracleAssertion(
          `lagging collection applied the peer's older update`,
          () => expect(lagging.collection.get(target.id)?.label).toBe(`older`),
        )
    }
    if (cell === `new handle`) {
      // The peer's authoritative replacement has the same rows as the
      // deleted head, but the old continuation proof no longer applies.
      peer.deliver([mustRefetch], deletePosition)
      await activeHost.quiesce(`peer abandoned the old provider handle`)
      peer.deliver([insert(anchor), upToDate], replacementPosition)
      await activeHost.quiesce(`peer applied a replacement handle`)
      const resume = await activeHost.durableResume()
      oracleAssertion(`replacement provider handle is durable`, () =>
        expect(resume).toMatchObject({
          kind: `resume`,
          ...replacementPosition,
        }),
      )
    }
    if (cell === `local deletion`) {
      await peer.deleteLocally(target)
      await activeHost.quiesce(`same key deleted without provider provenance`)
      const resume = await activeHost.durableResume()
      oracleAssertion(
        `local deletion leaves a superficially matching cursor`,
        () =>
          expect(resume).toMatchObject({ kind: `resume`, ...updatePosition }),
      )
    }
    if (cell === `pruned journal`) await activeHost.pruneSourceHistory()
    const rowsBefore = await activeHost.durableRows()
    oracleAssertion(`peer deletion is visible before lagging delivery`, () => {
      expect(rowsBefore).toEqual([head])
      expect(lagging.publicRows()).toEqual(rowsBefore)
    })

    if (plan.invalidAtSource) {
      // The bad callback is offered at the very position that established
      // the missing row. The outcome cannot be explained by interleaving.
      const count = lagging.streamCount()
      await lagging.restart()
      await waitForStream(lagging, count + 1)
      oracleAssertion(`invalid update starts from the certified deletion`, () =>
        expect(lagging.startedAt()).toEqual(deletePosition),
      )
      lagging.deliver([upToDate], deletePosition)
      await activeHost.quiesce(`fault receiver resumed from the deletion`)
      reached(`invalid update at its established source position`)
    }
    const covered = resumeCovered(plan)
    const originalStream = lagging.streamCount()
    const txid = covered
      ? lagging.collection.utils.awaitTxId(2267, 1_000).then(
          () => true,
          () => false,
        )
      : undefined
    const waitForInvalidUpdate = () =>
      Promise.all(
        [
          lagging.collection.utils.awaitMatch(
            (message) =>
              `key` in message &&
              (message.value.id === 99 ||
                message.value.label === `must not apply`),
            1_000,
          ),
          lagging.collection.utils.awaitTxId(226799, 1_000),
        ].map((wait) =>
          wait.then(
            () => undefined,
            (error: unknown) => (error as Error).message,
          ),
        ),
      )
    const rejectedUpdate =
      plan.invalidAtSource || plan.invalidOverlap
        ? waitForInvalidUpdate()
        : undefined
    const tabs = [lagging, peer]
    const errors: Array<string> = []
    const stopHealthListeners = tabs.map((tab) =>
      tab.collection.on(`health:change`, () => {
        if (tab.collection.health.error)
          errors.push(tab.collection.health.error.message)
      }),
    )
    const durable = await activeHost.watchDurableSource()
    const recorders = tabs.map((tab) =>
      recordSourcePublications(tab.baseRows()),
    )
    const subscriptions = tabs.map((tab, index) =>
      tab.collection.subscribeChanges(
        (changes) => recorders[index]!.record(changes, tab.baseRows()),
        { includeInitialState: false },
      ),
    )
    const checkRows = async (
      allowed: Array<Array<Item>>,
      settled: Array<Item>,
    ) => {
      const durableRows = await activeHost.durableRows()
      oracleAssertion(
        `durable and exposed rows agree with the applied source result`,
        () => {
          expect(
            sourcePublicationViolation(
              [settled],
              [durableRows, ...tabs.map((tab) => tab.baseRows())],
            ),
          ).toBeUndefined()
          expect(
            sourcePublicationViolation(
              allowed,
              durable.take().map((point) => point.durableRows),
            ),
          ).toBeUndefined()
          for (const recorder of recorders) {
            expect(
              sourceSubscriberViolation(allowed, recorder.take()),
            ).toBeUndefined()
            expect(
              sourcePublicationViolation([settled], [recorder.rows()]),
            ).toBeUndefined()
          }
        },
      )
    }
    try {
      lagging.deliver(
        [...laggingBatch.changes, upToDate],
        laggingBatch.position,
      )
      await activeHost.quiesce(
        `lagging callback at ${laggingBatch.position.offset}`,
      )
      if (plan.invalidOverlap) {
        let answered = originalStream
        for (
          let replies = 0;
          replies < 8 &&
          lagging.streamCount() > answered &&
          !lagging.streamStopped();
          replies++
        ) {
          answered = lagging.streamCount()
          const start = lagging.startedAt()
          if (start.offset === `-1`) {
            lagging.deliver(
              [insert({ ...anchor, ...head }), upToDate],
              deletePosition,
            )
            await activeHost.quiesce(
              `provider established the deletion by snapshot`,
            )
          }
          if (lagging.streamCount() !== answered || lagging.streamStopped())
            continue
          const from = [
            baselinePosition,
            updatePosition,
            deletePosition,
          ].findIndex(
            ({ handle, offset }) =>
              handle === start.handle && offset === start.offset,
          )
          if (start.offset !== `-1` && from < 0)
            throw new Error(`provider did not author requested fault origin`)
          lagging.deliver(
            [
              ...(from < 0
                ? []
                : plan.sourceLog.slice(from).flatMap(({ changes }) => changes)),
              ...plan.fault,
              upToDate,
            ],
            laterPosition,
          )
          await activeHost.quiesce(`provider offered the invalid successor`)
        }
      }
      reached(cell)
      await checkRows([rowsBefore], rowsBefore)
      const resumeAfter = await activeHost.durableResume()
      if (!plan.shouldContinue) {
        const pendingErrors = await rejectedUpdate
        const subsequentErrors = rejectedUpdate
          ? await waitForInvalidUpdate()
          : undefined
        oracleAssertion(
          `an invalid partial update rejects the entire callback`,
          () => {
            expect(lagging.collection.status).toBe(`ready`)
            expect(lagging.collection.health.error?.message).toMatch(
              /unseen row/,
            )
            if (pendingErrors && subsequentErrors) {
              const reason = lagging.collection.health.error?.message
              expect([...pendingErrors, ...subsequentErrors]).toEqual([
                reason,
                reason,
                reason,
                reason,
              ])
            }
            expect(resumeAfter).toMatchObject({ kind: `reset` })
          },
        )
        return
      }
      oracleAssertion(
        `a valid overlap preserves the established result and source health`,
        () => {
          expect(lagging.collection.health.error).toBeNull()
          expect(errors).toEqual([])
          expect(resumeAfter).toMatchObject({
            kind: `resume`,
            ...deletePosition,
          })
        },
      )
      if (txid) {
        const acknowledged = await txid
        oracleAssertion(
          `a covered callback still acknowledges its transaction`,
          () => expect(acknowledged).toBe(true),
        )
      }

      const advanced = { id: anchor.id, label: `later` }
      // The provider can finish the original delivery, supply its suffix at
      // a newly requested position, or answer an authoritative snapshot.
      if (lagging.streamCount() === originalStream) {
        if (laggingBatch.position.offset !== deletePosition.offset) {
          lagging.deliver(
            [...plan.sourceLog[1]!.changes, upToDate],
            deletePosition,
          )
          await activeHost.quiesce(`lagging stream caught up to the deletion`)
        }
        if (lagging.streamCount() === originalStream)
          lagging.deliver([update(advanced), upToDate], laterPosition)
      }
      // Provider positions survive callback coalescing and journal pruning.
      const sourceLog = [
        ...plan.sourceLog,
        { changes: [update(advanced)], position: laterPosition },
      ]
      let answered = originalStream
      await activeHost.quiesce(`new write offered to the lagging Collection`)
      for (
        let replies = 0;
        replies < 8 && lagging.streamCount() > answered;
        replies++
      ) {
        answered = lagging.streamCount()
        const request = lagging.startedAt()
        if (request.offset === `-1`) {
          lagging.deliver(
            [insert({ ...anchor, ...advanced }), upToDate],
            laterPosition,
          )
        } else {
          const checkpoints = [
            baselinePosition,
            ...sourceLog.map(({ position }) => position),
          ]
          const from = checkpoints.findIndex(
            ({ handle, offset }) =>
              handle === request.handle && offset === request.offset,
          )
          if (from < 0)
            throw new Error(`the provider received an unknown source position`)
          lagging.deliver(
            [
              ...sourceLog.slice(from).flatMap(({ changes }) => changes),
              upToDate,
            ],
            laterPosition,
          )
        }
        await activeHost.quiesce(
          `provider completed the requested continuation`,
        )
      }
      await activeHost.quiesce(
        `new write delivered only to the lagging Collection`,
      )
      await checkRows([rowsBefore, [advanced]], [advanced])
      const resume = await activeHost.durableResume()
      oracleAssertion(
        `a later source write advances the healthy Collection`,
        () => {
          expect(lagging.collection.get(anchor.id)?.extra).toBe(anchor.extra)
          expect(lagging.collection.health.error).toBeNull()
          expect(errors).toEqual([])
          expect(resume).toMatchObject({ kind: `resume`, ...laterPosition })
        },
      )
      reached(`later write through the lagging Collection`)
    } finally {
      for (const subscription of subscriptions) subscription.unsubscribe()
      for (const stop of stopHealthListeners) stop()
    }
    const reopened = activeHost.openTab(`C`, `eager`)
    await waitForStream(reopened, 1)
    oracleAssertion(`the later durable checkpoint remains certified`, () =>
      expect(reopened.startedAt()).toEqual(laterPosition),
    )
    reached(`reopen resumes from the later write`)
  }

  oracleProperty({
    id: `browser.electric-resumed-partial-after-peer-delete`,
    law: {
      statement: `An eager Collection preserves its applied source result and continues to new writes after a valid overlapping partial update. A partial update to an unknown row at its established source position fails the entire callback and invalidates its resume evidence.`,
      authority: `November 25 maintainer decision in issue-2209-investigation.md and the Electric unknown-row contract.`,
      limits: `Real SQLite and Browser coordinators in Node, eager Collections and controlled Electric callbacks. The two active tabs start from the same certified snapshot. The histories include a replacement handle and an invalid mixed provider callback.`,
    },
    owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
    histories: {
      arbitrary: fc.record({
        laggingTab: fc.constantFrom<0 | 1>(0, 1),
        missingKey: fc.constantFrom<1 | 2>(1, 2),
        cell: fc.constantFrom(...prefixCases),
      }),
      fixedSeeds: [2267],
      runs: 12,
      states: [
        ...prefixCases,
        `later write through the lagging Collection`,
        `reopen resumes from the later write`,
        `invalid update at its established source position`,
      ],
      constructed: prefixCases.map((cell) => ({
        name: `resume with ${cell} source evidence`,
        enters:
          cell === `unknown` || cell === `mixed unknown`
            ? [cell, `invalid update at its established source position`]
            : cell !== `new handle` &&
                cell !== `local deletion` &&
                cell !== `unknown after overlap`
              ? [
                  cell,
                  `later write through the lagging Collection`,
                  `reopen resumes from the later write`,
                ]
              : [cell],
        build: (input: PrefixInput) => ({ ...input, cell }),
      })),
      fixed: [
        {
          name: `reduced peer-deletion replay with row two`,
          history: { laggingTab: 1, missingKey: 2, cell: `whole` },
        },
      ],
    },
    resolve: sourcePrefixPlan,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `resumed stream source evidence`,
        plan,
        observe,
        async () => {
          let primary: { error: unknown } | undefined
          try {
            const reached = new Set<string>()
            await drivePrefix(plan, (state) => {
              observe(state, true)
              reached.add(state)
            })
            if (
              !reached.has(plan.cell) ||
              (plan.shouldContinue &&
                (!reached.has(`later write through the lagging Collection`) ||
                  !reached.has(`reopen resumes from the later write`)))
            )
              throw new Error(`Missing constructed source-prefix history`)
          } catch (error) {
            primary = { error }
          } finally {
            await finishHistory(primary)
          }
        },
      ),
    check: forwardAssertionJudgment,
    reached: (_plan, observations) =>
      observations
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    timeout: 90_000,
  })

  multiTabFixedHistories.push({
    name: `continues a resumed stream after the peer applied the same callback`,
    requiresPeerDeletedPartial: true,
    history: {
      tabCount: 2,
      steps: [
        { kind: `recover`, tab: 1, pick: 0 },
        { kind: `server change`, key: 2, pick: 1 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `server change`, key: 2, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
      ],
    },
  })

  // The final delivery can be the first attempt to commit a transaction
  // abandoned by the reset. The driver must observe its failure, recover,
  // and only then judge convergence. This replays the original issue trace.
  multiTabFixedHistories.push({
    name: `recovers a reset-abandoned source that fails during final catch-up`,
    history: {
      tabCount: 2,
      steps: [
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `peer reset` },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `deploy` },
        { kind: `deploy` },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
      ],
    },
  })

  // The later no-deploy reset trace reaches the same final-delivery failure
  // from a reloaded tab. Recovery must happen after that failed commit too.
  // Seed -1371495859, path 75:0:0:0:0:0:0:1:1:0:0.
  multiTabFixedHistories.push({
    name: `recovers a reloaded source whose final commit was abandoned by a peer reset`,
    history: {
      tabCount: 2,
      steps: [
        { kind: `recover`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `peer reset` },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
      ],
    },
  })

  // A discontinuous source prefix does not corrupt the cached key set. Keep
  // durable rows visible during reload while a fresh source snapshot repairs
  // continuation. This is a reduced random history, replayed by the same law.
  multiTabFixedHistories.push({
    name: `keeps cached rows visible while recovering a discontinuous source`,
    history: {
      tabCount: 2,
      steps: [
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 1 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `recover`, tab: 0, pick: 0 },
        { kind: `recover`, tab: 0, pick: 0 },
        { kind: `stop`, tab: 0, pick: 0 },
        { kind: `peer reset` },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
      ],
    },
  })

  // One provider authors both tabs' changes. Each callback consumes a slice of
  // that log. A split peer delivery records the older endpoint; a coalesced
  // delivery can cover it without recording it as a separate endpoint. The
  // reference fold uses authored order and never sorts provider positions.
  const deliveryModes = [`split`, `coalesced`] as const
  const endings = [`close`, `drain`, `overlap`] as const
  const publications = [
    `value`,
    `delete then insert`,
    `insert then delete`,
    `update then delete`,
  ] as const
  const httpConfigurations = [
    `default`,
    `without AbortSignal.any`,
    `explicit HTTP overrides deprecated SSE`,
  ] as const
  type OrderingHistory = {
    delivery: (typeof deliveryModes)[number]
    ending: (typeof endings)[number]
    publication: (typeof publications)[number]
    startup: `snapshot` | `resume` | `held snapshot`
    paged: boolean
    writerQueued: boolean
    forwardSameKey: boolean
    laggingIsOwner: boolean
    httpConfiguration: (typeof httpConfigurations)[number]
    key: 1 | 2
  }
  const orderingDimensions = {
    delivery: fc.constantFrom(...deliveryModes),
    publication: fc.constantFrom(...publications),
    paged: fc.boolean(),
    forwardSameKey: fc.boolean(),
    laggingIsOwner: fc.boolean(),
    httpConfiguration: fc.noShrink(fc.constantFrom(...httpConfigurations)),
    key: fc.constantFrom<1 | 2>(1, 2),
  }
  const orderingHistory: fc.Arbitrary<OrderingHistory> = fc.oneof(
    fc.record({
      ...orderingDimensions,
      ending: fc.constantFrom(...endings),
      startup: fc.constantFrom(`snapshot`, `resume`),
      writerQueued: fc.constant(false),
    }),
    fc.record({
      ...orderingDimensions,
      ending: fc.constantFrom(`close`, `overlap`),
      startup: fc.constant(`held snapshot`),
      writerQueued: fc.constant(false),
    }),
    fc.record({
      ...orderingDimensions,
      ending: fc.constant(`close`),
      startup: fc.constantFrom(`snapshot`, `resume`),
      writerQueued: fc.constant(true),
    }),
  )
  const orderingState = (
    history: Pick<
      OrderingHistory,
      | `startup`
      | `delivery`
      | `ending`
      | `paged`
      | `writerQueued`
      | `httpConfiguration`
    >,
  ) =>
    `${history.startup}: ${history.delivery} then ${history.ending}${history.paged ? ` across Electric pages` : ``}${history.writerQueued ? ` with a queued writer` : ``}${history.httpConfiguration === `default` ? `` : ` (${history.httpConfiguration})`}`
  const orderingConstructions: Array<{
    name: string
    enters: Array<string>
    build: (input: OrderingHistory) => OrderingHistory
  }> = ([`snapshot`, `resume`, `held snapshot`] as const).flatMap((startup) =>
    deliveryModes.flatMap((delivery) =>
      (startup === `held snapshot`
        ? ([`close`, `overlap`] as const)
        : endings
      ).flatMap((ending) =>
        [false, true].map((paged) => {
          const cut = {
            startup,
            delivery,
            ending,
            paged,
            writerQueued: false,
            httpConfiguration: `default` as const,
          }
          const name = orderingState(cut)
          return {
            name,
            enters: [name],
            build: (input: OrderingHistory) => ({ ...input, ...cut }),
          }
        }),
      ),
    ),
  )
  for (const startup of [`snapshot`, `resume`] as const) {
    for (const delivery of deliveryModes) {
      for (const paged of [false, true]) {
        const cut = {
          startup,
          delivery,
          ending: `close`,
          paged,
          writerQueued: true,
          httpConfiguration: `default`,
        } as const
        const name = orderingState(cut)
        orderingConstructions.push({
          name,
          enters: [name],
          build: (input) => ({ ...input, ...cut }),
        })
      }
    }
  }
  for (const httpConfiguration of httpConfigurations.slice(1)) {
    const cut = {
      startup: `resume`,
      delivery: `coalesced`,
      ending: `close`,
      paged: false,
      writerQueued: false,
      httpConfiguration,
    } as const
    const name = orderingState(cut)
    orderingConstructions.push({
      name,
      enters: [name],
      build: (input: OrderingHistory) => ({ ...input, ...cut }),
    })
  }
  const orderingReach = (history: OrderingHistory) => {
    const names = [orderingState({ ...history, httpConfiguration: `default` })]
    const configured = orderingState(history)
    if (
      configured !== names[0] &&
      orderingConstructions.some(({ name }) => name === configured)
    )
      names.push(configured)
    return names
  }
  const orderPositions = [
    baselinePosition,
    updatePosition,
    deletePosition,
    laterPosition,
  ]
  const orderingPlan = (history: OrderingHistory) => {
    const key = history.key
    const anchor = { id: 3 - key, label: `anchor` }
    const initial = { id: key, label: `initial` }
    const older = { id: key, label: `v1` }
    const newer = { id: key, label: `v2` }
    const remove = (row: Item): Message<Item> => ({
      key: String(row.id),
      value: row,
      headers: { operation: `delete` },
    })
    const warm =
      history.publication === `insert then delete`
        ? [anchor]
        : [initial, anchor]
    const [first, second] =
      history.publication === `value`
        ? [update(older), update(newer)]
        : history.publication === `delete then insert`
          ? [remove(initial), insert(newer)]
          : [
              history.publication === `insert then delete`
                ? insert(older)
                : update(older),
              remove(older),
            ]
    return {
      history,
      warm,
      log: [
        first,
        second,
        history.forwardSameKey
          ? (history.publication.endsWith(`then delete`) ? insert : update)({
              id: key,
              label: `forward`,
            })
          : update({ id: anchor.id, label: `forward` }),
      ],
    }
  }
  type OrderingPlan = ReturnType<typeof orderingPlan>
  const orderingModel = ({ warm, log, history }: OrderingPlan) => {
    const sourceRows = (through: number) => {
      const rows = new Map(warm.map((row) => [row.id, row]))
      for (const change of log.slice(0, through)) {
        if (!(`key` in change)) continue
        if (change.headers.operation === `delete`) rows.delete(change.value.id)
        else
          rows.set(change.value.id, {
            id: change.value.id,
            label: change.value.label,
          })
      }
      return [...rows.values()]
    }
    return {
      initial: sourceRows(0),
      afterOlder: sourceRows(1),
      beforeFast: sourceRows(history.delivery === `split` ? 1 : 0),
      afterFast: sourceRows(2),
      afterForward: sourceRows(3),
      covered:
        history.startup !== `held snapshot` &&
        history.delivery === `split` &&
        history.ending !== `overlap`,
    }
  }
  type SourceOrderObservation = DurableSource & {
    tabs: Array<{
      status: string
      rows: Array<Item>
      subscriberRows: Array<SourceRow>
      error?: unknown
      publications: Array<SourcePublication>
    }>
  }
  const driveOrdering = async (
    plan: OrderingPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    host = openHost({
      overrideDeprecatedSse:
        plan.history.httpConfiguration ===
        `explicit HTTP overrides deprecated SSE`,
    })
    const active = host
    const heldSnapshot = plan.history.startup === `held snapshot`
    if (plan.history.startup === `resume`) {
      const seed = active.openTab(`seed`, `eager`)
      await waitForStream(seed, 1)
      seed.deliver([...plan.warm.map(insert), upToDate], baselinePosition)
      await active.quiesce(`persisted baseline`)
      await seed.close()
    }
    const elected = active.openTab(`A`, `eager`)
    await waitForStream(elected, 1)
    await elected.elect()
    const other = active.openTab(`B`, `eager`)
    await waitForStream(other, 1)
    const [lagging, fast] = plan.history.laggingIsOwner
      ? [elected, other]
      : [other, elected]
    for (const tab of heldSnapshot ? [fast] : [elected, other]) {
      if (tab.startedAt().offset === `-1`) {
        // Compare fields below in the trace. The server can safely answer an
        // initial request with the same authoritative snapshot.
        tab.deliver([...plan.warm.map(insert), upToDate], baselinePosition)
      } else tab.deliver([upToDate], baselinePosition)
      await active.quiesce(`resumed tab ${tab.tab}`)
    }
    observe(`delivery premises`, {
      fast: fast.startedAt(),
      lagging: lagging.startedAt(),
      elected: elected.isLeader() && !other.isLeader(),
      abortAnyAbsent: !(`any` in AbortSignal),
    })
    const changes = (from: number, to: number) =>
      plan.log.slice(from, to).map((message, index) =>
        `key` in message
          ? {
              ...message,
              headers: { ...message.headers, txids: [220901 + from + index] },
            }
          : message,
      )
    const emit = (tab: Tab, from: number, to: number) =>
      tab.deliver([...changes(from, to), upToDate], orderPositions[to]!)
    const split = plan.history.delivery === `split`
    if (split) {
      emit(fast, 0, 1)
      await active.quiesce(`fast tab established the older provider position`)
      observe(
        `first complete position`,
        providerPosition(await active.durableResume()),
      )
    }
    const finishFast = () => emit(fast, split ? 1 : 0, 2)
    if (!plan.history.writerQueued) {
      finishFast()
      await active.quiesce(`fast tab established the newer provider position`)
    }
    const durable = await active.watchDurableSource()
    observe(
      `older endpoint in journal`,
      await active.journalContainsSourcePosition(
        updatePosition.handle,
        updatePosition.offset,
      ),
    )

    const recorders = [fast, lagging].map((tab) =>
      recordSourcePublications(tab.baseRows()),
    )
    const subscriptions = [fast, lagging].map((tab, index) =>
      tab.collection.subscribeChanges(
        (changes) => recorders[index]!.record(changes, tab.baseRows()),
        { includeInitialState: false },
      ),
    )
    const errors: Array<string> = []
    const stopHealth = [fast, lagging].map((tab) =>
      tab.collection.on(`health:change`, () => {
        if (tab.collection.health.error)
          errors.push(tab.collection.health.error.message)
      }),
    )
    const snapshot = async (
      includeLagging = true,
    ): Promise<SourceOrderObservation> => ({
      tabs: (includeLagging ? [fast, lagging] : [fast]).map((tab, index) => ({
        status: tab.collection.status,
        rows: tab.baseRows(),
        subscriberRows: recorders[index]!.rows(),
        error: tab.collection.health.error?.message,
        publications: recorders[index]!.take(),
      })),
      ...(await durable.read()),
    })
    // If the adapter asks the provider to re-establish its position, the
    // controlled server answers that request from the same authored log.
    const answerReplacement = async (through: number) => {
      let answered = 1
      for (
        let replies = 0;
        replies < 8 &&
        lagging.streamCount() > answered &&
        !lagging.streamStopped();
        replies++
      ) {
        answered = lagging.streamCount()
        const start = lagging.startedAt()
        if (start.offset === `-1`) {
          const rows =
            through === 2
              ? orderingModel(plan).afterFast
              : orderingModel(plan).afterForward
          lagging.deliver(
            [...rows.map(insert), upToDate],
            orderPositions[through]!,
          )
        } else {
          const from = orderPositions.findIndex(
            ({ offset, handle }) =>
              offset === start.offset && handle === start.handle,
          )
          if (from < 0 || from > through)
            throw new Error(`provider received an unknown continuation`)
          emit(lagging, from, through)
        }
        await active.quiesce(`provider answered replacement at ${through}`)
      }
    }
    let writer: Awaited<ReturnType<Host[`holdWriter`]>> | undefined
    const letQueuedDeliveryRun = async () => {
      // The fast writer is intentionally pending. Let provider callbacks and
      // their admission reads run without trying to drain that writer.
      for (let turn = 0; turn < 5; turn++) await nextTask()
    }
    try {
      observe(`established`, await snapshot())
      const firstEnd =
        plan.history.ending === `overlap` ? 3 : heldSnapshot ? 0 : 1
      const acknowledgement =
        plan.history.delivery === `split` && firstEnd === 1
          ? lagging.collection.utils.awaitTxId(220901, 600).catch(() => false)
          : undefined
      if (plan.history.writerQueued) {
        writer = await active.holdWriter()
        finishFast()
        observe(`fast writer queued`, await writer.queued())
      }
      if (heldSnapshot) {
        const initial = plan.warm.map(insert)
        if (plan.history.paged) {
          lagging.deliver(initial, baselinePosition)
          await active.quiesce(
            `held snapshot received a page without up-to-date`,
          )
          observe(`partial provider page`, await snapshot())
        }
        if (!lagging.streamStopped() && lagging.streamCount() === 1)
          lagging.deliver(
            [
              ...(plan.history.paged ? [] : initial),
              ...changes(0, firstEnd),
              upToDate,
            ],
            orderPositions[firstEnd]!,
          )
      } else if (plan.history.paged) {
        lagging.deliver(changes(0, 1), orderPositions[1]!)
        if (writer) await letQueuedDeliveryRun()
        else
          await active.quiesce(
            `lagging stream received a page without up-to-date`,
          )
        observe(`partial provider page`, await snapshot())
        if (writer) {
          observe(`before durable writer turn`, await durable.read())
          await writer.release()
          writer = undefined
          await active.quiesce(
            `fast writer completes while the lagging provider page is open`,
          )
        }
        if (!lagging.streamStopped() && lagging.streamCount() === 1)
          emit(lagging, 1, firstEnd)
      } else emit(lagging, 0, firstEnd)
      const delivered = lagging.deliveredAt()
      if (writer) {
        await letQueuedDeliveryRun()
        observe(`before durable writer turn`, await durable.read())
        await writer.release()
        writer = undefined
      }
      await active.quiesce(`lagging callback completed its local work`)
      if (acknowledgement) observe(`acknowledged`, await acknowledgement)
      observe(`delivered`, await snapshot())
      if (plan.history.ending === `close`) {
        subscriptions[1]!.unsubscribe()
        await lagging.close()
        await active.quiesce(`lagging tab closed`)
      } else if (plan.history.ending === `drain`) {
        const repeated = split
          ? lagging.collection.utils.awaitTxId(220902, 600).catch(() => false)
          : undefined
        if (lagging.streamCount() === 1 && !lagging.streamStopped()) {
          emit(lagging, 1, 2)
          await active.quiesce(`renewed delivery finished the provider log`)
        }
        await answerReplacement(2)
        if (repeated) observe(`head acknowledged`, await repeated)
      } else await answerReplacement(3)
      observe(`settled`, await snapshot(plan.history.ending !== `close`))
      observe(`durable publications`, durable.take())
      if (plan.history.ending !== `overlap`) {
        const next = plan.history.ending === `close` ? fast : lagging
        if (!next.streamStopped()) {
          emit(next, 2, 3)
          await active.quiesce(
            `one stream delivers a genuinely new provider write`,
          )
        }
        observe(`continued`, await snapshot(plan.history.ending !== `close`))
        observe(`continued durable publications`, durable.take())
      }
      const reopened = active.openTab(`reopened`, `eager`)
      await waitForStream(reopened, 1)
      const request = reopened.startedAt()
      if (request.offset === `-1`) {
        reopened.deliver(
          [...orderingModel(plan).afterForward.map(insert), upToDate],
          laterPosition,
        )
      } else {
        const from = orderPositions.findIndex(
          ({ handle, offset }) =>
            handle === request.handle && offset === request.offset,
        )
        if (from >= 0) emit(reopened, from, 3)
      }
      await active.quiesce(`reopened Collection reaches the source head`)
      observe(`reopened`, {
        ...(await durable.read()),
        tabs: [
          {
            rows: reopened.baseRows(),
            status: reopened.collection.status,
            error: reopened.collection.health.error?.message,
          },
        ],
      })
      observe(`ending`, {
        closed: lagging.collection.status === `cleaned-up`,
        delivered,
        retiredDuringPage: plan.history.paged && lagging.streamCount() > 1,
      })
      observe(`source errors`, errors)
      for (const name of orderingReach(plan.history)) observe(`reach`, name)
    } finally {
      await writer?.release()
      for (const subscription of subscriptions) subscription.unsubscribe()
      for (const stop of stopHealth) stop()
    }
  }
  const closedAfterOlderValue: OrderingHistory = {
    delivery: `split`,
    ending: `close`,
    publication: `value`,
    startup: `snapshot`,
    paged: false,
    writerQueued: false,
    forwardSameKey: false,
    laggingIsOwner: false,
    httpConfiguration: `default`,
    key: 1,
  }
  oracleProperty({
    id: `browser.electric-interleaved-source-publication`,
    law: {
      statement: `An eager Collection sharing a certified Electric source position through SQLite preserves newer applied rows when a peer re-delivers an older position. Equivalent split and coalesced delivery converge, including a callback that overlaps the applied prefix and advances onto a new row value.`,
      authority: `Source progress token in the project glossary, batch partition in live-query ARCHITECTURE.md law 3, and the maintainer-approved #2209 oracle plan on November 25, 2026.`,
      limits: `Two real Browser coordinators and one native SQLite database. One eager untagged shape, one provider handle, complete up-to-date callbacks, and no optimistic mutations. A real SDK receiving witness shares the publication and source-head comparisons.`,
    },
    owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
    histories: {
      arbitrary: orderingHistory,
      fixedSeeds: [2209],
      runs: 16,
      states: orderingConstructions.map(({ name }) => name),
      constructed: orderingConstructions,
      fixed: [
        {
          name: `the older value is delivered before the lagging tab closes`,
          history: closedAfterOlderValue,
        },
        {
          name: `a follower delivers the older response while a newer writer waits`,
          history: {
            ...closedAfterOlderValue,
            writerQueued: true,
            startup: `resume`,
            delivery: `coalesced`,
          },
        },
        {
          name: `a partial page crosses the newer writer before its completion`,
          history: {
            ...closedAfterOlderValue,
            paged: true,
            writerQueued: true,
            startup: `resume`,
          },
        },
        {
          name: `a covered older partial update arrives on its own page after deletion`,
          history: {
            ...closedAfterOlderValue,
            publication: `update then delete`,
            paged: true,
            startup: `resume`,
          },
        },
        {
          name: `an overlap carries a new write after a partial update to a row the peer deleted`,
          history: {
            ...closedAfterOlderValue,
            publication: `update then delete`,
            ending: `overlap`,
            startup: `resume`,
            forwardSameKey: true,
          },
        },
        {
          name: `a forward overlap leaves a continuation usable by a new tab`,
          history: {
            ...closedAfterOlderValue,
            ending: `overlap`,
            startup: `resume`,
          },
        },
        {
          name: `a held initial snapshot completes after the peer advances`,
          history: { ...closedAfterOlderValue, startup: `held snapshot` },
        },
      ],
    },
    resolve: orderingPlan,
    model: orderingModel,
    driver: async (plan, observe) => {
      const abortAny = Object.getOwnPropertyDescriptor(AbortSignal, `any`)
      const withoutAbortAny =
        plan.history.httpConfiguration === `without AbortSignal.any`
      if (withoutAbortAny) Reflect.deleteProperty(AbortSignal, `any`)
      let primary: { error: unknown } | undefined
      try {
        await driveOrdering(plan, observe)
      } catch (error) {
        primary = { error }
      } finally {
        try {
          await finishHistory(primary)
        } finally {
          if (withoutAbortAny && abortAny)
            Object.defineProperty(AbortSignal, `any`, abortAny)
        }
      }
    },
    check: ({ history }, observations, expected) => {
      const entries = new Map(
        observations.map(({ checkpoint, value }) => [checkpoint, value]),
      )
      const heldSnapshot = history.startup === `held snapshot`
      const premises = entries.get(`delivery premises`) as
        | {
            fast: typeof baselinePosition
            lagging: typeof baselinePosition
            elected: boolean
            abortAnyAbsent: boolean
          }
        | undefined
      const position =
        history.startup !== `resume`
          ? { handle: undefined, offset: `-1` }
          : baselinePosition
      if (
        !premises?.elected ||
        (history.httpConfiguration === `without AbortSignal.any` &&
          !premises.abortAnyAbsent) ||
        [premises.fast, premises.lagging].some(
          ({ handle, offset }) =>
            handle !== position.handle || offset !== position.offset,
        )
      )
        return violation(
          `delivery premises`,
          `both actual streams must request the authored initial position under one elected owner`,
          `source publication reach`,
        )
      const first = entries.get(`first complete position`) as
        { offset?: string } | undefined
      if (
        entries.get(`older endpoint in journal`) !==
          (history.delivery === `split`) ||
        (history.delivery === `split` &&
          first?.offset !== updatePosition.offset)
      )
        return violation(
          `first complete position`,
          `the peer journal did not distinguish split from coalesced application`,
          `source publication reach`,
        )
      const established = entries.get(`established`) as
        SourceOrderObservation | undefined
      const partial = entries.get(`partial provider page`) as
        SourceOrderObservation | undefined
      const delivered = entries.get(`delivered`) as
        SourceOrderObservation | undefined
      const settled = entries.get(`settled`) as
        SourceOrderObservation | undefined
      if (partial?.tabs[1]?.error)
        return violation(
          `partial provider page`,
          `the stream stopped before the provider completed the callback: ${String(partial.tabs[1].error)}`,
          `interleaved source publication`,
        )
      const ending = entries.get(`ending`) as
        | {
            closed: boolean
            delivered: typeof baselinePosition
            retiredDuringPage: boolean
          }
        | undefined
      if (
        !established ||
        !delivered ||
        !settled ||
        (history.paged && !partial) ||
        !ending ||
        ending.closed !== (history.ending === `close`) ||
        (!ending.retiredDuringPage &&
          ending.delivered.offset !==
            (history.ending === `overlap`
              ? laterPosition
              : heldSnapshot
                ? baselinePosition
                : updatePosition
            ).offset) ||
        entries.get(`reach`) !== orderingReach(history).at(-1)
      )
        return violation(
          `reach`,
          `missing an actual source publication checkpoint`,
          `source publication reach`,
        )
      const errors = entries.get(`source errors`) as Array<string> | undefined
      if (errors?.length)
        return violation(
          `source errors`,
          `valid delivery raised a source error: ${errors.join(`, `)}`,
          `interleaved source publication`,
        )
      const establishedTabs = (observation: SourceOrderObservation) =>
        heldSnapshot ? observation.tabs.slice(0, 1) : observation.tabs
      const at = (value: unknown, position: typeof baselinePosition) => {
        const resume = value as { handle?: string; offset?: string } | undefined
        return (
          resume?.handle === position.handle &&
          resume.offset === position.offset
        )
      }
      const writerTrace = entries.get(`durable publications`) as
        Array<DurableSource> | undefined
      const firstFastWrite =
        writerTrace?.findIndex(
          (point) => point.compatible && at(point.resume, deletePosition),
        ) ?? -1
      const fastEvidence = history.writerQueued
        ? writerTrace?.[firstFastWrite]
        : established
      const start = history.writerQueued
        ? sourcePublicationViolation(
            [expected.afterFast],
            fastEvidence ? [fastEvidence.durableRows] : [],
          )
        : sourceHeadViolation(expected.afterFast, {
            ...established,
            tabs: establishedTabs(established),
          })
      if (history.writerQueued) {
        const queued = entries.get(`before durable writer turn`) as
          DurableSource | undefined
        if (
          entries.get(`fast writer queued`) !== true ||
          !queued ||
          !at(
            queued.resume,
            history.delivery === `split` ? updatePosition : baselinePosition,
          ) ||
          sourcePublicationViolation(
            [expected.beforeFast],
            [queued.durableRows],
          )
        )
          return violation(
            `before durable writer turn`,
            `both callbacks must enter before the fast writer advances the shared position`,
            `source publication reach`,
          )
      }
      if (
        start ||
        !fastEvidence ||
        !at(fastEvidence.resume, deletePosition) ||
        typeof fastEvidence.progress !== `string` ||
        !fastEvidence.compatible
      )
        return violation(
          `established`,
          start ?? `newer provider position was not certified`,
          `source publication reach`,
        )
      const overlap = history.ending === `overlap`
      const head = overlap ? expected.afterForward : expected.afterFast
      const allowed = overlap ? [expected.afterFast, head] : [head]
      if (partial) {
        const pageHead = history.writerQueued
          ? expected.beforeFast
          : expected.afterFast
        const pageTabs = history.writerQueued
          ? partial.tabs.slice(1)
          : establishedTabs(partial)
        const premature =
          sourceHeadViolation(pageHead, {
            ...partial,
            tabs: pageTabs,
          }) ??
          pageTabs
            .map((tab) =>
              sourceSubscriberViolation([pageHead], tab.publications),
            )
            .find((result) => result !== undefined)
        if (
          premature ||
          !partial.compatible ||
          partial.progress !== established.progress ||
          !at(
            partial.resume,
            history.writerQueued
              ? history.delivery === `split`
                ? updatePosition
                : baselinePosition
              : deletePosition,
          )
        )
          return violation(
            `partial provider page`,
            premature ??
              `an incomplete page changed the durable source position`,
            `interleaved source publication`,
          )
      }
      const durableOrder = (
        trace: Array<DurableSource>,
        allowForward: boolean,
      ) => {
        const positions = allowForward
          ? [deletePosition, laterPosition]
          : [deletePosition]
        const heads = [expected.afterFast, expected.afterForward]
        let previous = 0
        let token = fastEvidence.progress
        for (const point of trace) {
          const next = positions.findIndex((position) =>
            at(point.resume, position),
          )
          if (
            next < previous ||
            !point.compatible ||
            typeof point.progress !== `string` ||
            (next === previous) !== (point.progress === token)
          )
            return `durable source position or certificate regressed: ${JSON.stringify(point)}`
          const rows = sourcePublicationViolation(
            [heads[next]!],
            [point.durableRows],
          )
          if (rows) return rows
          previous = next
          token = point.progress
        }
        return undefined
      }
      const stale =
        durableOrder(
          (writerTrace ?? []).slice(history.writerQueued ? firstFastWrite : 0),
          overlap,
        ) ?? durableOrder([delivered, settled], overlap)
      if (stale)
        return violation(
          `delivered`,
          `SQLite: ${stale}`,
          `interleaved source publication`,
        )
      for (const [index, tab] of delivered.tabs.entries()) {
        const after = settled.tabs[index]
        const cold =
          heldSnapshot &&
          index === 1 &&
          sourcePublicationViolation(
            [expected.afterFast],
            [established.tabs[1]!.rows],
          ) !== undefined
        const results =
          history.writerQueued || cold
            ? [[], expected.initial, expected.afterOlder, ...allowed]
            : allowed
        const publications = [
          ...tab.publications,
          ...(after?.publications ?? []),
        ]
        const difference =
          sourceSubscriberViolation(results, publications) ??
          sourcePublicationViolation(results, [
            ...tab.publications.map(({ exposed }) => exposed),
            tab.rows,
            ...(after
              ? [
                  ...after.publications.map(({ exposed }) => exposed),
                  after.rows,
                ]
              : []),
          ]) ??
          sourcePublicationViolation([tab.rows], [tab.subscriberRows]) ??
          (after &&
            sourcePublicationViolation([after.rows], [after.subscriberRows]))
        if (difference)
          return violation(
            `delivered`,
            `tab ${index}: ${difference}`,
            `interleaved source publication`,
          )
      }
      if (
        expected.covered &&
        (delivered.progress !== fastEvidence.progress ||
          !delivered.compatible ||
          !at(delivered.resume, deletePosition) ||
          entries.get(`acknowledged`) !== true ||
          delivered.tabs[1]?.error !== undefined ||
          (history.ending === `drain` &&
            (entries.get(`head acknowledged`) !== true ||
              settled.progress !== established.progress ||
              !settled.compatible)))
      )
        return violation(
          `delivered`,
          `proven re-delivery changed the certified result or failed to acknowledge its transactions`,
          `interleaved source publication`,
        )
      const completed = sourceHeadViolation(head, settled)
      if (completed)
        return violation(`settled`, completed, `interleaved source publication`)
      if (
        !at(settled.resume, overlap ? laterPosition : deletePosition) ||
        !settled.compatible ||
        typeof settled.progress !== `string`
      )
        return violation(
          `settled`,
          `durable position did not match the applied provider result`,
          `interleaved source publication`,
        )
      const reopened = entries.get(`reopened`) as SourceOrderObservation
      const reopenDifference = sourceHeadViolation(
        expected.afterForward,
        reopened,
      )
      if (reopenDifference)
        return violation(
          `reopened`,
          reopenDifference,
          `interleaved source publication`,
        )
      if (!overlap) {
        const continued = entries.get(`continued`) as
          SourceOrderObservation | undefined
        if (!continued)
          return violation(
            `continued`,
            `missing the new write checkpoint`,
            `source publication reach`,
          )
        const final =
          sourceHeadViolation(expected.afterForward, continued) ??
          durableOrder(
            (entries.get(`continued durable publications`) as
              Array<DurableSource> | undefined) ?? [],
            true,
          ) ??
          durableOrder([continued], true) ??
          continued.tabs
            .map(
              (tab) =>
                sourceSubscriberViolation(
                  [head, expected.afterForward],
                  tab.publications,
                ) ??
                sourcePublicationViolation(
                  [expected.afterForward],
                  [tab.subscriberRows],
                ),
            )
            .find((result) => result !== undefined)
        if (
          final ||
          !at(continued.resume, laterPosition) ||
          !continued.compatible
        )
          return violation(
            `continued`,
            final ?? `durable position did not certify the new provider write`,
            `interleaved source publication`,
          )
      }
      return pass
    },
    reached: (_plan, trace) =>
      trace.flatMap(({ checkpoint, value }) =>
        checkpoint === `reach` ? [value as string] : [],
      ),
    calibrations: [
      {
        name: `a subscriber publishes an older value before repair`,
        law: `interleaved source publication`,
        history: { constructed: `held snapshot: coalesced then overlap` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `delivered`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SourceOrderObservation),
                    tabs: (entry.value as SourceOrderObservation).tabs.map(
                      (tab) => ({
                        ...tab,
                        publications: [
                          {
                            exposed: tab.rows,
                            subscriber: [{ id: 1, label: `older` }],
                          },
                        ],
                      }),
                    ),
                  },
                }
              : entry,
          ),
      },
      {
        name: `a subscriber goes forward and then back between matching cuts`,
        law: `interleaved source publication`,
        history: { constructed: `held snapshot: coalesced then overlap` },
        corrupt: (trace) => {
          const before = trace.find(
            ({ checkpoint }) => checkpoint === `established`,
          )?.value as SourceOrderObservation
          const after = trace.find(({ checkpoint }) => checkpoint === `settled`)
            ?.value as SourceOrderObservation
          return trace.map((entry) =>
            entry.checkpoint === `settled`
              ? {
                  ...entry,
                  value: {
                    ...after,
                    tabs: after.tabs.map((tab, index) => ({
                      ...tab,
                      publications: [
                        tab.rows,
                        before.tabs[index]!.rows,
                        tab.rows,
                      ].map((rows) => ({ exposed: rows, subscriber: rows })),
                    })),
                  },
                }
              : entry,
          )
        },
      },
      {
        name: `a subscriber names the wrong key for a row`,
        law: `interleaved source publication`,
        history: { constructed: `held snapshot: coalesced then overlap` },
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `settled`) return entry
            const after = entry.value as SourceOrderObservation
            return {
              ...entry,
              value: {
                ...after,
                tabs: after.tabs.map((tab) => ({
                  ...tab,
                  publications: [
                    ...tab.publications,
                    {
                      exposed: tab.rows,
                      subscriber: tab.rows,
                      wrongKey: { key: 99, id: tab.rows[0]!.id },
                    },
                  ],
                })),
              },
            }
          }),
      },
      {
        name: `SQLite rewinds only the continuation between two correct observations`,
        law: `interleaved source publication`,
        history: { constructed: `held snapshot: coalesced then overlap` },
        corrupt: (trace) => {
          const head = trace.find(
            ({ checkpoint }) => checkpoint === `established`,
          )?.value as DurableSource
          return trace.map((entry) =>
            entry.checkpoint === `durable publications`
              ? {
                  ...entry,
                  value: [
                    {
                      durableRows: head.durableRows,
                      resume: { kind: `resume`, ...updatePosition },
                      progress: head.progress,
                      compatible: true,
                    },
                    ...(entry.value as Array<DurableSource>),
                  ],
                }
              : entry,
          )
        },
      },
      {
        name: `a generated history omits its observed delivery cut`,
        law: `source publication reach`,
        history: { constructed: `held snapshot: coalesced then overlap` },
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      },
    ],
    timeout: 90_000,
  })

  // A peer can advance SQLite while another tab is recovering from overlap.
  // A subsequent partial update then needs the inserted row at that newer
  // position. Delay the peer's notice until after the comparison so it
  // cannot supply the row or conceal a premature source failure.
  const recoveryStraddlesPeer = `peer inserts before the partial update with its notice held`
  const coveredPeerInsert = `a covered insert arrives before its held peer notice`
  const coveredPeerUpdate = `a covered update arrives before its held peer notice`
  const sourceReadOvertaken = `an older partial update overlaps a newer peer deletion`
  const coveredSchema = `a covered callback supplies metadata to a later mutation`
  const overlapRecoveryRaces = [
    recoveryStraddlesPeer,
    coveredPeerInsert,
    coveredPeerUpdate,
    sourceReadOvertaken,
    coveredSchema,
  ] as const
  const recoveryPositions = [...orderPositions, resumePosition(`1920_0`)]
  type OverlapRecoveryInput = {
    race: (typeof overlapRecoveryRaces)[number]
    changingKey: number
    insertedKey: number
    label: string
  }
  const recoveryInputs: fc.Arbitrary<OverlapRecoveryInput> = fc.record({
    race: fc.noShrink(fc.constantFrom(...overlapRecoveryRaces)),
    changingKey: fc.constantFrom(1, 2),
    insertedKey: fc.integer({ min: 3, max: 10 }),
    label: fc.string({ minLength: 1, maxLength: 10 }),
  })
  oracleProperty({
    id: `browser.electric-overlap-recovery-baseline`,
    law: {
      statement: `During overlapping Electric delivery, a durable peer write must supply its rows and fields to a later valid partial callback without exposing an older result or a source error.`,
      authority: `The November 25 #2209 source publication decision and the Electric cleanup and resume safety contract.`,
      limits: `One eager untagged source, the controlled Electric stream, native SQLite, and two Browser coordinators. The peer's notice is delayed while the overlapping stream receives the later update.`,
    },
    owns: [
      `src/browser-coordinator.ts`,
      `src/browser-persistence.ts`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
    histories: {
      arbitrary: recoveryInputs,
      runs: 8,
      fixedSeeds: [2209],
      states: [...overlapRecoveryRaces],
      constructed: overlapRecoveryRaces.map((race) => ({
        name: race,
        enters: [race],
        build: (input: OverlapRecoveryInput) => ({ ...input, race }),
      })),
    },
    resolve: ({ race, changingKey, insertedKey, label }) => {
      const row = { id: changingKey, label: `initial` }
      const inserted = {
        id: insertedKey,
        label: `inserted:${label}`,
        extra: `retained:${label}`,
      }
      const prior =
        race === coveredPeerUpdate || race === sourceReadOvertaken
          ? { id: insertedKey, label: inserted.label, extra: `before:${label}` }
          : undefined
      const schema =
        race === coveredSchema ? `tenant_${changingKey}` : undefined
      const peer: Message<Item> = prior
        ? update(inserted)
        : {
            key: String(inserted.id),
            value: inserted,
            headers: {
              operation: `insert`,
              ...(schema ? { schema } : {}),
            },
          }
      const patch = { id: insertedKey, label: `patched:${label}` }
      return {
        race,
        schema,
        row,
        prior,
        inserted,
        patched: { ...inserted, ...patch },
        head: { ...row, label: `head` },
        log: [
          update({ ...row, label: `older` }),
          update({ ...row, label: `head` }),
          peer,
          update(patch),
        ],
      }
    },
    // The provider's ordered changes determine the lawful publications.
    // Either tab can skip directly to the full result.
    model: ({ race, schema, head, prior, inserted, patched }) => ({
      relation: schema ? [schema, `items`] : undefined,
      established: prior ? [head, prior] : [head],
      updatedBeforeDelete: [head, inserted],
      peer: race === sourceReadOvertaken ? [head] : [head, inserted],
      final: race === sourceReadOvertaken ? [head] : [head, patched],
    }),
    driver: async (plan, observe) => {
      let failure: { error: unknown } | undefined
      const deletion: Message<Item> = {
        key: String(plan.inserted.id),
        value: plan.inserted,
        headers: { operation: `delete` },
      }
      host = openHost()
      const active = host
      const ordinaryMetadata: Array<unknown> = []
      const fast = active.openTab(
        `A`,
        `eager`,
        {},
        undefined,
        plan.schema ? (metadata) => ordinaryMetadata.push(metadata) : undefined,
      )
      let cleanup = () => {}
      try {
        await waitForStream(fast, 1)
        await fast.elect()
        fast.deliver(
          [
            insert(plan.row),
            ...(plan.prior ? [insert(plan.prior)] : []),
            upToDate,
          ],
          baselinePosition,
        )
        await active.quiesce(`provider baseline persisted`)
        const mutationMetadata: Array<unknown> = []
        const lagging = active.openTab(
          `B`,
          `eager`,
          {},
          undefined,
          plan.schema
            ? (metadata) => mutationMetadata.push(metadata)
            : undefined,
        )
        await waitForStream(lagging, 1)
        observe(`initial request`, lagging.startedAt())
        lagging.deliver([upToDate], baselinePosition)
        await active.quiesce(`lagging source ready`)
        fast.deliver([...plan.log.slice(0, 2), upToDate], deletePosition)
        await active.quiesce(`coalesced head reached both tabs`)
        if (plan.race === sourceReadOvertaken) {
          lagging.deliver([...plan.log.slice(0, 2), upToDate], deletePosition)
          await active.quiesce(
            `lagging stream acknowledges the two preceding writes`,
          )
        }
        const durable = await active.watchDurableSource(true)
        const rows = () =>
          Array.from(
            lagging.collection.base.values(),
            ({ id, label, extra }) => ({
              id,
              label,
              extra,
            }),
          )
        const publication = recordSourcePublications(rows(), true)
        const sample = async () => ({
          rows: rows(),
          status: lagging.collection.status,
          error: lagging.collection.health.error?.message,
          ...(await durable.read()),
        })
        observe(`established`, await sample())
        const subscription = lagging.collection.subscribeChanges(
          (changes) => publication.record(changes, rows()),
          { includeInitialState: false },
        )
        const notices =
          plan.race === sourceReadOvertaken || plan.race === coveredSchema
            ? undefined
            : lagging.holdCommitNotices()
        const errors: Array<string> = []
        const stopHealth = lagging.collection.on(`health:change`, () => {
          if (lagging.collection.health.error)
            errors.push(lagging.collection.health.error.message)
        })
        cleanup = () => {
          subscription.unsubscribe()
          stopHealth()
          notices?.release()
        }
        const advancePeer = async (readFence: boolean) => {
          fast.deliver([plan.log[2]!, upToDate], laterPosition)
          await active.quiesce(`peer insert durable with notice held`)
          if (plan.race === coveredSchema) {
            const deadline = Date.now() + 5_000
            while (
              !rows().some(({ id }) => id === plan.inserted.id) &&
              Date.now() < deadline
            )
              await nextTask()
          }
          observe(`peer insert`, {
            ...(await sample()),
            notices: notices?.count() ?? 0,
            readFence,
          })
        }
        if (plan.race === sourceReadOvertaken) {
          let advance: Promise<void> | undefined
          const advanceDeletion = async () => {
            fast.deliver(
              [plan.log[2]!, deletion, upToDate],
              recoveryPositions[4]!,
            )
            await active.quiesce(`newer peer deletion is durable and visible`)
            const deadline = Date.now() + 5_000
            while (
              rows().some(({ id }) => id === plan.inserted.id) &&
              Date.now() < deadline
            )
              await nextTask()
            observe(`peer deletion`, await sample())
          }
          lagging.afterNextSourcePositionRead(async (prior) => {
            if (!advance) {
              observe(`position read before the peer delete`, prior)
              advance = advanceDeletion()
              await advance
            }
          })
          lagging.deliver([plan.log[2]!, upToDate], laterPosition)
          await active.quiesce(`the older update has an application turn`)
          await (advance ??= advanceDeletion())
        } else if (plan.race === recoveryStraddlesPeer) {
          // Release the peer at the SQLite recovery read, or before answering
          // a replacement provider request when recovery uses a different path.
          let advance: Promise<void> | undefined
          lagging.afterNextDurableRowsRead(
            () => (advance ??= advancePeer(true)),
          )
          lagging.deliver([plan.log[0]!, upToDate], updatePosition)
          await active.quiesce(
            `old delivery or its recovery reaches the peer race`,
          )
          await (advance ??= advancePeer(false))
        } else {
          // The same provider event is durable through A and still unapplied
          // through B. Hold A's notice while B receives that event and its
          // unique partial successor.
          await advancePeer(false)
          lagging.deliver([plan.log[2]!, upToDate], laterPosition)
          await active.quiesce(`covered callback settles with its notice held`)
          observe(`covered callback`, {
            ...(await sample()),
            delivered: lagging.deliveredAt(),
            notices: notices?.count() ?? 0,
          })
        }
        await active.quiesce(
          `lagging stream can request the remaining source log`,
        )
        for (
          let replies = 0;
          replies < 8 && !lagging.streamStopped();
          replies++
        ) {
          const requested = lagging.deliveredAt()
          const from = recoveryPositions.findIndex(
            ({ offset, handle }) =>
              offset === requested.offset && handle === requested.handle,
          )
          if (from === 4) break
          const remaining =
            plan.race === sourceReadOvertaken
              ? requested.offset === `-1`
                ? [insert(plan.head)]
                : [...plan.log.slice(0, 3), deletion].slice(from)
              : requested.offset === `-1`
                ? [insert(plan.head), insert(plan.patched)]
                : plan.log.slice(from)
          if (from < 0 && requested.offset !== `-1`)
            throw new Error(`provider received an unknown source position`)
          lagging.deliver([...remaining, upToDate], recoveryPositions[4]!)
          observe(`successor delivered`, lagging.deliveredAt())
          await active.quiesce(`provider supplied the remaining source log`)
        }
        observe(`settled`, await sample())
        observe(`source errors`, errors)
        observe(`subscriber`, {
          trace: publication.take(),
          rows: publication.rows(),
        })
        observe(`durable publications`, durable.take())
        if (plan.schema) {
          await fast.collection
            .insert({ id: 200, label: `client` })
            .when(`settled`)
          await lagging.collection
            .insert({ id: 201, label: `client` })
            .when(`settled`)
          observe(`mutation metadata`, [
            ordinaryMetadata[0],
            mutationMetadata[0],
          ])
        }
      } catch (error) {
        failure = { error }
      } finally {
        try {
          cleanup()
        } catch (error) {
          failure = failure
            ? {
                error: new AggregateError(
                  [error],
                  `overlap receiver cleanup failed`,
                  { cause: failure.error },
                ),
              }
            : { error }
        }
        await finishHistory(failure)
      }
    },
    reached: (plan, trace) => {
      if (plan.race === sourceReadOvertaken) {
        const read = trace.findIndex(
          ({ checkpoint }) =>
            checkpoint === `position read before the peer delete`,
        )
        const deletion = trace.findIndex(
          ({ checkpoint }) => checkpoint === `peer deletion`,
        )
        const settled = trace.findIndex(
          ({ checkpoint }) => checkpoint === `settled`,
        )
        const prior =
          read < 0
            ? undefined
            : (trace[read]!.value as Pick<
                DurableSource,
                `resume` | `compatible`
              >)
        const position = providerPosition(prior?.resume)
        return read >= 0 &&
          read < deletion &&
          deletion < settled &&
          prior?.compatible === true &&
          position?.kind === `resume` &&
          position.handle === deletePosition.handle &&
          position.offset === deletePosition.offset
          ? [plan.race]
          : []
      }
      return trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `peer insert` &&
          (plan.race === coveredSchema ||
            (value as { notices: number }).notices > 0),
      )
        ? [plan.race]
        : []
    },
    check: (plan, observations, expected) => {
      const at = (checkpoint: string) =>
        observations.find((entry) => entry.checkpoint === checkpoint)?.value
      type TabObservation = DurableSource & {
        rows: Array<Item>
        error?: string
        status: string
      }
      const established = at(`established`) as TabObservation
      const peer = at(
        plan.race === sourceReadOvertaken ? `peer deletion` : `peer insert`,
      ) as
        | (TabObservation & {
            notices: number
            readFence: boolean
          })
        | undefined
      const covered = at(`covered callback`) as
        | (TabObservation & {
            delivered: typeof laterPosition
            notices: number
          })
        | undefined
      const readBeforeDelete = at(`position read before the peer delete`) as
        Pick<DurableSource, `resume` | `compatible`> | undefined
      const successor = at(`successor delivered`) as
        typeof laterPosition | undefined
      const owesCoveredDelivery =
        plan.race !== recoveryStraddlesPeer && plan.race !== sourceReadOvertaken
      const final = at(`settled`) as TabObservation
      const finalPosition = final.resume as
        { kind?: string; handle?: string; offset?: string } | undefined
      const subscriber = at(`subscriber`) as {
        trace: Array<SourcePublication>
        rows: Array<SourceRow>
      }
      const writes = at(`durable publications`) as Array<DurableSource>
      const requested = at(`initial request`) as
        typeof baselinePosition | undefined
      if (
        !requested ||
        requested.handle !== baselinePosition.handle ||
        requested.offset !== baselinePosition.offset ||
        !peer ||
        (plan.race !== sourceReadOvertaken &&
          plan.race !== coveredSchema &&
          !peer.notices)
      )
        return violation(
          `peer insert`,
          `a certified resume and a held peer commit are required`,
          `overlap recovery reach`,
        )
      const premise =
        sourceHeadViolation(expected.established, {
          ...established,
          tabs: [established],
        }) ??
        sourcePublicationViolation([expected.peer], [peer.durableRows]) ??
        (plan.race === recoveryStraddlesPeer
          ? undefined
          : sourcePublicationViolation(
              [
                plan.race === sourceReadOvertaken || plan.race === coveredSchema
                  ? expected.peer
                  : expected.established,
              ],
              [peer.rows],
            ))
      if (premise)
        return violation(`peer insert`, premise, `overlap recovery reach`)
      const readIndex = observations.findIndex(
        ({ checkpoint }) =>
          checkpoint === `position read before the peer delete`,
      )
      const deletionIndex = observations.findIndex(
        ({ checkpoint }) => checkpoint === `peer deletion`,
      )
      const settledIndex = observations.findIndex(
        ({ checkpoint }) => checkpoint === `settled`,
      )
      if (
        plan.race === sourceReadOvertaken &&
        (!readBeforeDelete ||
          readIndex < 0 ||
          readIndex >= deletionIndex ||
          deletionIndex >= settledIndex)
      )
        return violation(
          `position read before the peer delete`,
          `the actual source-position read must precede peer deletion and settlement`,
          `overlap recovery reach`,
        )
      const beforeDeletePosition = providerPosition(readBeforeDelete?.resume)
      if (
        readBeforeDelete &&
        (!readBeforeDelete.compatible ||
          beforeDeletePosition?.kind !== `resume` ||
          beforeDeletePosition.handle !== deletePosition.handle ||
          beforeDeletePosition.offset !== deletePosition.offset)
      )
        return violation(
          `position read before the peer delete`,
          `the held read must have returned the older certified position`,
          `overlap recovery reach`,
        )
      if (
        owesCoveredDelivery &&
        (!covered ||
          covered.delivered.handle !== laterPosition.handle ||
          covered.delivered.offset !== laterPosition.offset ||
          (plan.race !== coveredSchema && !covered.notices))
      )
        return violation(
          `covered callback`,
          `the exact peer callback must be delivered`,
          `covered callback reach`,
        )
      const allowed = [expected.established, expected.peer, expected.final]
      const errors = at(`source errors`) as Array<string>
      const mutations = at(`mutation metadata`) as
        Array<{ relation?: ReadonlyArray<string> } | undefined> | undefined
      const difference =
        (expected.relation &&
        (mutations?.length !== 2 ||
          mutations.some(
            (mutation) =>
              JSON.stringify(mutation?.relation) !==
              JSON.stringify(expected.relation),
          ))
          ? `expected relation ${JSON.stringify(expected.relation)} after ordinary and covered delivery, received ${JSON.stringify(mutations)}`
          : undefined) ??
        (errors.length
          ? `valid partial update failed after peer notice was held: ${errors.join(`, `)} (peer advanced at read fence: ${peer.readFence})`
          : undefined) ??
        sourceHeadViolation(expected.final, { ...final, tabs: [final] }) ??
        (!final.compatible ||
        finalPosition?.kind !== `resume` ||
        finalPosition.handle !== recoveryPositions[4]!.handle ||
        finalPosition.offset !== recoveryPositions[4]!.offset
          ? `the durable rows have no certified continuation at the delivered head`
          : undefined) ??
        (owesCoveredDelivery &&
        (successor?.offset !== recoveryPositions[4]!.offset ||
          successor.handle !== recoveryPositions[4]!.handle)
          ? `the later partial callback must be delivered`
          : undefined) ??
        sourceSubscriberViolation(allowed, subscriber.trace) ??
        sourcePublicationViolation(
          allowed,
          writes.map(({ durableRows }) => durableRows),
        ) ??
        sourcePublicationViolation([expected.final], [subscriber.rows])
      return difference
        ? violation(`settled`, difference, `overlap recovery baseline`)
        : pass
    },
    calibrations: [
      {
        name: `both replicas agree after losing the field omitted by the partial update`,
        law: `overlap recovery baseline`,
        history: { constructed: recoveryStraddlesPeer },
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `settled`) return entry
            const final = entry.value as DurableSource & { rows: Array<Item> }
            const withoutRetainedField = ({ id, label }: Item) => ({
              id,
              label,
            })
            return {
              ...entry,
              value: {
                ...final,
                rows: final.rows.map(withoutRetainedField),
                durableRows: final.durableRows.map(withoutRetainedField),
              },
            }
          }),
      },
      {
        name: `a generated overlap never holds the peer commit`,
        law: `overlap recovery reach`,
        history: { constructed: recoveryStraddlesPeer },
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== `peer insert`),
      },
      // Diagnostic first: the old comparison treats this read as optional.
      // These bound corruptions must expose that false green before the
      // comparison or the fallback receiver is repaired.
      {
        name: `the peer deletion has no preceding source-position read`,
        law: `overlap recovery reach`,
        history: { constructed: sourceReadOvertaken },
        corrupt: (trace) =>
          trace.filter(
            ({ checkpoint }) =>
              checkpoint !== `position read before the peer delete`,
          ),
      },
      {
        name: `the source-position read arrives after the peer deletion`,
        law: `overlap recovery reach`,
        history: { constructed: sourceReadOvertaken },
        corrupt: (trace) => {
          const read = trace.find(
            ({ checkpoint }) =>
              checkpoint === `position read before the peer delete`,
          )
          const withoutRead = trace.filter(
            ({ checkpoint }) =>
              checkpoint !== `position read before the peer delete`,
          )
          const deletion = withoutRead.findIndex(
            ({ checkpoint }) => checkpoint === `peer deletion`,
          )
          return read
            ? [
                ...withoutRead.slice(0, deletion + 1),
                read,
                ...withoutRead.slice(deletion + 1),
              ]
            : withoutRead
        },
      },
    ],
    timeout: 30_000,
  })

  // A persisted read can fail after a noncompleting source page. The
  // Collection must still receive its peer's durable writes. A successful
  // recovery instead owes monotone publication across older peer notices.
  const recoveryRaces = [
    `failed completing read before a later peer gap`,
    `older peer notice arrives after overlap recovery`,
  ] as const
  const recoveryRaceInput = fc.record({
    race: fc.constantFrom(...recoveryRaces),
    key: fc.constantFrom(1, 2),
    label: fc.string({ maxLength: 8 }),
  })
  type RecoveryRaceInput =
    typeof recoveryRaceInput extends fc.Arbitrary<infer Input> ? Input : never
  oracleProperty({
    id: `browser.electric-recovery-notices`,
    law: {
      statement: `A source read failure reports its cause and ends the incomplete batch without preventing peer hydration. A successfully restored source result survives older peer notifications.`,
      authority: `#2226 and #2265 reserved-commit and peer-publication decisions, and the November 25 #2209 source ordering decision.`,
      limits: `Eager untagged Browser persistence on native SQLite, two real coordinators, controlled provider pages, a single SQLite read fault, and delayed real commit messages.`,
    },
    owns: [`src/browser-persistence.ts`, `src/browser-coordinator.ts`],
    histories: {
      arbitrary: recoveryRaceInput,
      fixedSeeds: [2226],
      runs: 5,
      states: recoveryRaces,
      constructed: recoveryRaces.map((race) => ({
        name: race,
        enters: [race],
        build: (input: RecoveryRaceInput) => ({ ...input, race }),
      })),
    },
    resolve: (history) => {
      const labels = [`initial`, `first`, `middle`, `head`]
      const rows = labels.map((label) => ({
        id: history.key,
        label: `${label}:${history.label}`,
      }))
      const transient = { id: 3 - history.key, label: `transient` }
      const updated = { ...transient, label: `updated` }
      const readFails = history.race === recoveryRaces[0]
      return {
        history,
        ordered: readFails
          ? rows.map((row) => [row])
          : [
              [rows[0]!],
              [rows[0]!, transient],
              [rows[0]!, updated],
              [rows[3]!],
            ],
        changes: readFails
          ? rows.slice(1).map((row) => [update(row)])
          : [
              [insert(transient)],
              [update(updated)],
              [
                {
                  key: String(updated.id),
                  value: updated,
                  headers: { operation: `delete` as const },
                },
                update(rows[3]!),
              ],
            ],
      }
    },
    // The provider authors these complete results in this order. If the
    // subscriber saw the head before notice delivery, it cannot see an
    // earlier result afterward. The comparison allows a skipped prefix.
    model: ({ history, ordered }) => ({
      initial: ordered[0]!,
      ordered,
      final: ordered[3]!,
      error:
        history.race === recoveryRaces[0]
          ? `read failed:${history.label}`
          : undefined,
    }),
    driver: async ({ history, ordered, changes }, observe) => {
      let primary: { error: unknown } | undefined
      host = openHost()
      const active = host
      const fast = active.openTab(`A`, `eager`)
      try {
        await waitForStream(fast, 1)
        await fast.elect()
        fast.deliver([...ordered[0]!.map(insert), upToDate], baselinePosition)
        await active.quiesce(`initial source applied`)
        const lagging = active.openTab(`B`, `eager`)
        await waitForStream(lagging, 1)
        const start = lagging.startedAt()
        lagging.deliver(
          start.offset === `-1`
            ? [...ordered[0]!.map(insert), upToDate]
            : [upToDate],
          baselinePosition,
        )
        await active.quiesce(`lagging stream has established rows`)
        const watch = recordSourcePublications(lagging.baseRows())
        const subscription = lagging.collection.subscribeChanges(
          (changes) => watch.record(changes, lagging.baseRows()),
          { includeInitialState: false },
        )
        const at = async () => ({
          rows: lagging.baseRows(),
          status: lagging.collection.status,
          error: lagging.collection.health.error?.message,
          durableRows: await active.durableRows(),
        })
        try {
          observe(`initial`, await at())
          const notices = lagging.holdCommitNotices()
          const readFails = history.race === recoveryRaces[0]
          // Send a legal partial page, then fail the read of the position
          // that would admit its completing control.
          if (readFails) {
            lagging.deliver(changes[0]!, updatePosition)
            await active.quiesce(`page has arrived without up-to-date`)
            const failure = new Error(`read failed:${history.label}`)
            const injected = lagging.failNextSourceRead(failure)
            const wait = lagging.collection.utils.awaitTxId(222699, 600).then(
              () => false,
              (error) => error === failure,
            )
            lagging.deliver([upToDate], updatePosition)
            await active.quiesce(
              `read failed before pending page could publish`,
            )
            observe(`read fault`, {
              injected: injected(),
              rejectedWithCause: await wait,
              healthCause: lagging.collection.health.error?.cause === failure,
              ...(await at()),
            })
          }
          fast.deliver([...changes[0]!, upToDate], updatePosition)
          await active.quiesce(`older peer commit reaches transport`)
          fast.deliver([...changes.slice(1).flat(), upToDate], laterPosition)
          await active.quiesce(`later peer commit reaches transport`)
          observe(`peer commits`, { held: notices.count(), ...(await at()) })
          if (readFails) {
            // The retained successor notice names a gap. The missed commit
            // is outside the journal, so the successor owes a storage reload.
            await active.pruneSourceHistory()
            notices.releaseLatest()
          } else {
            // The provider delivers a prefix with no exact peer endpoint.
            // Let recovery run before releasing the earlier notification.
            lagging.deliver(
              [...changes.slice(0, 2).flat(), upToDate],
              deletePosition,
            )
            await active.quiesce(`overlap recovery before delayed notice`)
            observe(`recovery publications`, watch.take())
            observe(`before older notice`, await at())
            notices.releaseOldest()
          }
          await active.quiesce(`released peer notice had its application turn`)
          observe(`after peer notice`, await at())
          observe(`before continuation publications`, watch.take())
          if (!readFails) {
            for (
              let replies = 0;
              replies < 8 && !lagging.streamStopped();
              replies++
            ) {
              const count = lagging.streamCount()
              const requested = lagging.deliveredAt()
              const from = orderPositions.findIndex(
                ({ handle, offset }) =>
                  handle === requested.handle && offset === requested.offset,
              )
              if (requested.offset === `-1`)
                lagging.deliver(
                  [...ordered[3]!.map(insert), upToDate],
                  laterPosition,
                )
              else if (from >= 0)
                lagging.deliver(
                  [...changes.slice(from).flat(), upToDate],
                  laterPosition,
                )
              await active.quiesce(`provider answered the requested position`)
              if (lagging.streamCount() === count) break
            }
            notices.release()
            await active.quiesce(`all remaining source evidence delivered`)
          }
          observe(`settled`, await at())
          observe(`publications`, watch.take())
          observe(`subscriber rows`, watch.rows())
        } finally {
          subscription.unsubscribe()
        }
      } catch (error) {
        primary = { error }
      } finally {
        await finishHistory(primary)
      }
    },
    reached: ({ history }, trace) =>
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `peer commits` &&
          (value as { held: number }).held >= 2,
      ) &&
      (history.race !== recoveryRaces[0] ||
        trace.some(
          ({ checkpoint, value }) =>
            checkpoint === `read fault` &&
            (value as { injected: boolean }).injected,
        ))
        ? [history.race]
        : [],
    check: ({ history }, observations, expected) => {
      type At = {
        rows: Array<Item>
        status: string
        error?: string
        durableRows: Array<Item>
      }
      const at = (checkpoint: string) =>
        observations.find((entry) => entry.checkpoint === checkpoint)?.value
      const initial = at(`initial`) as At
      const peers = at(`peer commits`) as (At & { held: number }) | undefined
      const failed = at(`read fault`) as
        | (At & {
            injected: boolean
            healthCause: boolean
            rejectedWithCause: boolean
          })
        | undefined
      const before = at(`before older notice`) as At | undefined
      const after = at(`after peer notice`) as At
      const final = at(`settled`) as At
      const restoringEvents =
        (at(`recovery publications`) as Array<SourcePublication> | undefined) ??
        []
      const firstEvents = at(
        `before continuation publications`,
      ) as Array<SourcePublication>
      const events = at(`publications`) as Array<SourcePublication>
      // Correct final rows alone do not show that recovery crossed held
      // notifications. Require that receiving fact before judging the rows.
      if (!peers || !(peers.held >= 2) || (expected.error && !failed?.injected))
        return violation(
          `receiving premise`,
          `the read or held-peer schedule did not run`,
          `recovery notice reach`,
        )
      const started = sourceHeadViolation(expected.initial, {
        ...initial,
        tabs: [initial],
      })
      if (started) return violation(`initial`, started, `recovery notice reach`)
      const peerHead = sourcePublicationViolation(
        [expected.final],
        [peers.durableRows],
      )
      if (peerHead)
        return violation(`peer commits`, peerHead, `recovery notice reach`)
      if (
        failed &&
        (failed.error !== expected.error ||
          !failed.healthCause ||
          !failed.rejectedWithCause ||
          failed.status !== `ready` ||
          sourcePublicationViolation(
            [expected.initial],
            [failed.rows, failed.durableRows],
          ))
      )
        return violation(
          `read fault`,
          `failure must report the read error with its previous rows intact`,
          history.race,
        )
      const values = [
        ...restoringEvents.map(({ exposed }) => exposed),
        ...(before ? [before.rows] : []),
        ...firstEvents.map(({ exposed }) => exposed),
        after.rows,
        ...events.map(({ exposed }) => exposed),
        final.rows,
      ]
      const difference =
        sourcePublicationViolation(expected.ordered, values) ??
        sourceSubscriberViolation(expected.ordered, [
          ...restoringEvents,
          ...firstEvents,
          ...events,
        ]) ??
        sourcePublicationViolation(
          [expected.final],
          [
            final.rows,
            final.durableRows,
            at(`subscriber rows`) as Array<SourceRow>,
          ],
        )
      if (difference)
        return violation(`after peer notice`, difference, history.race)
      if (final.status !== `ready` || final.error !== expected.error)
        return violation(
          `settled`,
          `peer hydration changed the Collection's readiness or source error`,
          history.race,
        )
      return pass
    },
    calibrations: recoveryRaces.map((race) => ({
      name: `missing held peer commits during ${race}`,
      law: `recovery notice reach`,
      history: { constructed: race },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `peer commits`),
    })),
    timeout: 30_000,
  })

  registerElectricGuardedAdmission(
    async (plan) => {
      const trace: ElectricGuardedAdmissionTrace = []
      let held: ReturnType<Tab[`holdNextGuardedWrite`]> | undefined
      let subscription: { unsubscribe: () => void } | undefined
      return retainOracleCleanupObservation(async () => {
        host = openHost()
        const active = host
        const peer = active.openTab(
          `A`,
          `eager`,
          {},
          undefined,
          undefined,
          plan.full ? `full` : undefined,
        )
        await waitForStream(peer, 1)
        await peer.elect()
        peer.deliver([insert(plan.initial), upToDate], baselinePosition)
        await active.quiesce(`guard oracle baseline applied`)
        const completionEvents: Array<ElectricAdmissionCompletionEvent> = []
        let reportedCause: RecordedSourceCause | undefined
        let failedCause: RecordedSourceCause | undefined
        let acceptanceFailure: RecordedSourceCause | undefined
        let preloadRejection: RecordedSourceCause | undefined
        let sourceCompletionStart = 0
        const candidate = active.openTab(
          `B`,
          `eager`,
          {},
          undefined,
          undefined,
          plan.full ? `full` : undefined,
          (event) => completionEvents.push(event),
          (kind, value) => {
            if (kind === `report`) reportedCause ??= { value }
            if (kind === `fail`) failedCause ??= { value }
            if (kind === `acceptance`) acceptanceFailure = { value }
          },
        )
        let preload: ElectricGuardedAdmissionCut[`preload`] = `pending`
        let preloadCode: string | undefined
        void candidate.collection.preload().then(
          () => {
            preload = `fulfilled`
          },
          (error: unknown) => {
            preloadRejection = { value: error }
            preload = `rejected`
            preloadCode =
              typeof error === `object` && error !== null && `code` in error
                ? String(error.code)
                : undefined
          },
        )
        await waitForStream(candidate, 1)
        if (!plan.first) {
          candidate.deliver([upToDate], baselinePosition)
          await active.quiesce(
            `candidate own source ready before live delivery`,
          )
        }
        const durable = await active.watchDurableSource(true)
        const rows = () =>
          Array.from(candidate.collection.base.values(), (row) => ({
            id: row.id,
            label: row.label,
            ...(row.extra === undefined ? {} : { extra: row.extra }),
          })).sort((a, b) => a.id - b.id)
        let publications: ElectricGuardedAdmissionCut[`publications`] = []
        subscription = candidate.collection.subscribeChanges(
          () => publications.push(rows()),
          { includeInitialState: false },
        )
        let txid: ElectricGuardedAdmissionCut[`txid`] = `pending`
        let match: ElectricGuardedAdmissionCut[`match`] = `pending`
        let pages = 0
        const attempts: Array<number> = []
        const deliverPage = (
          messages: Array<Message<Item>>,
          position: { handle: string; offset: string },
        ) => {
          pages++
          candidate.deliver(messages, position)
        }
        void candidate.collection.utils.awaitTxId(plan.txid, 10_000).then(
          () => {
            txid = `fulfilled`
          },
          () => {
            txid = `rejected`
          },
        )
        void candidate.collection.utils
          .awaitMatch(
            (message) =>
              `value` in message &&
              message.value.label === plan.candidate.label,
            10_000,
          )
          .then(
            () => {
              match = `fulfilled`
            },
            () => {
              match = `rejected`
            },
          )
        const sample = async (
          checkpoint: ElectricGuardedAdmissionCut[`checkpoint`],
          guardResult?: string,
        ) => {
          const sourceCompletion =
            checkpoint === `settled`
              ? completionEvents.slice(sourceCompletionStart)
              : []
          const durableRows = (await durable.read()).durableRows
          const health = candidate.collection.health
          trace.push({
            checkpoint,
            rows: rows(),
            durableRows,
            status: candidate.collection.status,
            preload,
            preloadCode,
            errorName: health.error?.name,
            errorMessage: health.error?.message,
            errorFrame: recordElectricErrorFrame(health.error, failedCause),
            outageFrame: recordElectricErrorFrame(
              health.failureReason,
              reportedCause,
            ),
            preloadMatchesAcceptance:
              acceptanceFailure !== undefined &&
              preloadRejection !== undefined &&
              preloadRejection.value === acceptanceFailure.value,
            healthErrorMatchesPreload:
              preloadRejection !== undefined &&
              health.error != null &&
              health.error.cause === preloadRejection.value,
            failureStatus: (
              health.failureReason?.cause as { status?: number } | undefined
            )?.status,
            replica: candidate.replica() === `full` ? `full` : `default`,
            sourceAborted:
              streams.filter(({ tab }) => tab === `B`).at(-1)?.signal
                ?.aborted === true,
            guardResult,
            pages,
            attempts: [...attempts],
            txid,
            match,
            publications,
            sourceCompletion,
          })
          publications = []
        }
        await sample(`initial`)
        for (const status of plan.attemptStatuses) {
          const response = await candidate.startFetch(
            Promise.resolve(
              new Response(null, {
                status,
                headers: {
                  'x-oracle-attempt': `attempt:${plan.history.key}:${attempts.length + 1}`,
                },
              }),
            ),
          ).done
          attempts.push(response.status)
        }
        if (plan.failures) {
          await active.quiesce(`outage attempts reach public health`)
          await sample(`outage`)
        }
        const candidateUpdate: Message<Item> = {
          key: String(plan.candidate.id),
          value: plan.candidate,
          headers: { operation: `update`, txids: [plan.txid] },
        }
        sourceCompletionStart = completionEvents.length
        if (plan.unseen) {
          // Both modes have the same valid earlier write in their callback.
          // Partial rejection must discard it as well as the unseen update.
          if (plan.history.paged) {
            deliverPage([update(plan.peer)], updatePosition)
            await active.quiesce(`first page has no completing control`)
            deliverPage([candidateUpdate, upToDate], deletePosition)
          } else {
            deliverPage(
              [update(plan.peer), candidateUpdate, upToDate],
              deletePosition,
            )
          }
          await active.quiesce(`full or partial unseen delivery judged`)
        } else {
          held = candidate.holdNextGuardedWrite()
          if (plan.history.paged) {
            deliverPage([update(plan.peer)], updatePosition)
            await active.quiesce(`candidate prefix awaits completing control`)
            deliverPage([candidateUpdate, upToDate], deletePosition)
          } else {
            deliverPage(
              [update(plan.peer), candidateUpdate, upToDate],
              deletePosition,
            )
          }
          // The premise is entry to a held coordinator call, not Collection
          // status or the expected product result. A missing entry is setup.
          const admission = { entered: false }
          void held.entered.then(() => {
            admission.entered = true
          })
          for (let task = 0; task < 400 && !admission.entered; task++)
            await nextTask()
          if (!admission.entered)
            throw new Error(`guarded writer did not enter the held admission`)
          await nextTask()
          if (plan.aborted) candidate.stopStream(`signal aborted`)
          await sample(`held`, `pending`)
          if (plan.conflict) {
            // This earlier provider prefix does not include candidate's new
            // change. It wins only after candidate read the old predecessor.
            peer.deliver([update(plan.peer), upToDate], updatePosition)
            let peerApplied = false
            for (let task = 0; task < 400 && !peerApplied; task++) {
              peerApplied =
                JSON.stringify(await active.durableRows()) ===
                JSON.stringify([plan.peer])
              if (!peerApplied) await nextTask()
            }
            if (!peerApplied)
              throw new Error(
                `peer prefix did not become durable while guard waited`,
              )
          }
          held.release()
          const result = await held.result
          await active.quiesce(`actual guarded acceptance or refusal settles`)
          await sample(`admission`, result)
          if (plan.conflict && !plan.aborted) {
            const requested = candidate.startedAt()
            const suffix =
              requested.offset === `-1`
                ? insert(plan.candidate)
                : candidateUpdate
            sourceCompletionStart = completionEvents.length
            candidate.deliver([suffix, upToDate], deletePosition)
            await active.quiesce(
              `replacement provider applies the missing suffix`,
            )
          }
        }
        await sample(`settled`)
        return { trace, cleanupErrors: [] as Array<string> }
      }, [
        () => held?.release(),
        () => subscription?.unsubscribe(),
        () => finishHistory(),
      ])
    },
    {
      id: `browser.electric-guarded-admission`,
      host: `native SQLite with real Browser coordinators and controlled ShapeStream delivery`,
      owns: [
        `src/browser-persistence.ts`,
        `src/browser-coordinator.ts`,
        `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
      ],
    },
  )

  registerElectricCausalOutage(
    async (history, fault) => {
      let held: ReturnType<Tab[`holdNextGuardedWrite`]> | undefined
      const release = deferred<void>()
      let restoreClock: (() => void) | undefined
      let optimistic: ReturnType<typeof createTransaction> | undefined
      return retainOracleCleanupObservation(async () => {
        host = openHost()
        const active = host
        const observed = createCausalOutageObservations(history, fault)
        const candidate = active.openTab(
          `causal`,
          `eager`,
          {},
          undefined,
          undefined,
          undefined,
          () => undefined,
          (kind, value) => {
            if (kind === `report`) observed.report(value)
          },
          (receipt, written) => observed.receipt(receipt, written),
        )
        const loading = candidate.collection.preload()
        void loading.catch(() => undefined)
        await waitForStream(candidate, 1)
        await candidate.elect()
        candidate.deliver(
          [insert(observed.initial), upToDate],
          baselinePosition,
        )
        await atCheckpoint(loading, `controlled causal outage baseline ready`)
        await atCheckpoint(
          observed.registered(`baseline`),
          `controlled causal outage baseline receipt`,
        )
        await atCheckpoint(
          observed.applied(`baseline`),
          `controlled causal outage baseline applied`,
        )
        let holdEntered = false
        let laterFailuresProcessed = 0
        const faults = causalOutageFaultHooks(fault, () =>
          candidate.transientHealth(observed.failure(`A`)),
        )
        restoreClock = faults.restoreClock
        return recordCausalOutageBody(
          faults.host({
            publicSnapshot: () => ({
              rows: Array.from(
                candidate.collection.base.values(),
                ({ id, label }) => ({ id, label }),
              ).sort((a, b) => a.id - b.id),
              status: candidate.collection.status,
              terminalError: candidate.collection.health.error != null,
              ...observed.snapshot(candidate.collection.health.failureReason),
              laterFailuresProcessed,
              holdEntered,
              optimisticPersisting: optimistic?.state === `persisting`,
            }),
            healthSnapshot: () => observed.healthEvent(candidate.collection),
            subscribeHealth: (record) =>
              candidate.collection.on(`health:change`, record),
            readDurable: async () =>
              (await active.durableRows())
                .map(({ id, label }) => ({ id, label }))
                .sort((a, b) => a.id - b.id),
          }),
          async (sample) => {
            const failRequests = async (outage: `A` | `B`, count: number) => {
              for (let attempt = 0; attempt < count; attempt++) {
                let rejected = false
                try {
                  const reply = Promise.reject(observed.failure(outage)).catch(
                    (error: unknown) => {
                      observed.fetchFailure(outage, error)
                      throw error
                    },
                  )
                  await candidate.startFetch(reply).done
                } catch {
                  rejected = true
                }
                if (!rejected)
                  throw new Error(
                    `The authored failed fetch unexpectedly fulfilled`,
                  )
                if (outage === `B`) laterFailuresProcessed++
              }
              await nextTask()
            }
            const received = async (
              messages: Array<Message<Item>>,
              position: { handle: string; offset: string },
              response: `U1 partial` | `U1` | `U2`,
            ) => {
              const accepted = await candidate.startFetch(
                Promise.resolve(
                  Response.json(messages, {
                    headers:
                      response === `U1 partial`
                        ? {}
                        : { 'electric-up-to-date': `true` },
                  }),
                ),
              ).done
              if (response === `U2`) observed.received(response)
              else
                observed.u1Response(
                  accepted.headers.get(`electric-up-to-date`) === `true`,
                )
              candidate.deliver(messages, position)
            }
            await failRequests(`A`, 5)
            await sample(`outage A`)
            faults.afterOutage()
            if (history.hold === `application`) {
              optimistic = createTransaction({
                mutationFn: () => release.promise,
              })
              optimistic.mutate(() =>
                candidate.collection.insert({
                  id: history.key + 1000,
                  label: `optimistic hold`,
                }),
              )
            } else {
              // A reservation from an earlier incomplete page is not the hold.
              // Match the actual guarded transaction establishing the U1 row.
              held = candidate.holdNextGuardedWrite((transaction) =>
                transaction.mutations.some(
                  (mutation) =>
                    mutation.type !== `delete` &&
                    mutation.value.label === observed.older.label,
                ),
              )
            }
            if (history.paged)
              await received(
                [update(observed.initial)],
                updatePosition,
                `U1 partial`,
              )
            await received(
              [update(observed.older), upToDate],
              deletePosition,
              `U1`,
            )
            await atCheckpoint(
              observed.registered(`U1`),
              `controlled causal outage U1 positive-write receipt`,
            )
            if (held)
              await atCheckpoint(
                held.entered,
                `controlled causal outage real guarded hold`,
              )
            else
              await atCheckpoint(
                observed.accepted(`U1`),
                `controlled causal outage U1 actually accepted`,
              )
            holdEntered = true
            await sample(`U1 held`)
            await failRequests(`B`, history.laterFailures)
            await sample(`later failures`)
            held?.release()
            release.resolve()
            if (optimistic)
              await atCheckpoint(
                optimistic.when(`settled`),
                `controlled causal outage optimistic hold settled`,
              )
            await atCheckpoint(
              observed.applied(`U1`),
              `controlled causal outage U1 original receipt applied`,
            )
            await nextTask()
            await sample(`U1 applied`)
            await received(
              [update(observed.recovery), upToDate],
              resumePosition(`990_0`),
              `U2`,
            )
            await atCheckpoint(
              observed.registered(`U2`),
              `controlled causal outage U2 positive-write receipt`,
            )
            await atCheckpoint(
              observed.applied(`U2`),
              `controlled causal outage U2 original receipt applied`,
            )
            await nextTask()
            await sample(`U2 applied`)
          },
        )
      }, [
        () => restoreClock?.(),
        () => held?.release(),
        async () => {
          release.resolve()
          await optimistic?.when(`settled`)
        },
        () => finishHistory(),
      ])
    },
    {
      id: `browser.electric-causal-outage`,
      host: `controlled ShapeStream with native SQLite and a real Browser coordinator`,
      owns: [
        `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
        `../db-sqlite-persistence-core/src/persisted.ts#createWrappedSyncConfig`,
        `src/browser-coordinator.ts#BrowserCollectionCoordinator.requestApplyCommittedTx`,
      ],
    },
  )

  // Application-supplied fetch can finish after its signal aborts. Source
  // health counts the new stream's requests, even if an older promise settles
  // while failures are accumulating.
  const retiredOutcomes = [200, 503, `handler rejects`] as const
  const lateFetchCut = (outcome: (typeof retiredOutcomes)[number]) =>
    outcome === `handler rejects`
      ? `retired stream's error handler rejects during current failures`
      : `aborted fetch returns ${outcome} before the current fifth failure`
  const lateFetchInputs = fc.record({
    retiredOutcome: fc.constantFrom(...retiredOutcomes),
    currentStatus: fc.constantFrom(502, 503, 504, 507),
  })
  type LateFetchInput =
    typeof lateFetchInputs extends fc.Arbitrary<infer Input> ? Input : never
  oracleProperty({
    id: `browser.electric-retired-fetch-health`,
    law: {
      statement: `An aborted request or error-handler decision from an old Electric stream does not change public health or decide when its replacement's fifth consecutive failure is reported. External cancellation also stops the request of the active stream and rejects its outstanding acknowledgements.`,
      authority: `Electric collection cleanup and resume safety, and RETRY-1 and HEALTH-2 for source health.`,
      limits: `Controlled SDK request delivery to the actual configured fetch wrapper over the native SQLite Browser path. HTTP response outcomes and abort timing are supplied by the driver.`,
    },
    owns: [`src/browser-persistence.ts`],
    histories: {
      arbitrary: lateFetchInputs,
      fixedSeeds: [2209],
      runs: 4,
      states: retiredOutcomes.map(lateFetchCut),
      constructed: retiredOutcomes.map((retiredOutcome) => ({
        name: lateFetchCut(retiredOutcome),
        enters: [lateFetchCut(retiredOutcome)],
        build: (input: LateFetchInput) => ({ ...input, retiredOutcome }),
      })),
      fixed: retiredOutcomes.map((retiredOutcome) => ({
        name: lateFetchCut(retiredOutcome),
        history: { retiredOutcome, currentStatus: 504 as const },
      })),
    },
    model: ({ currentStatus }) =>
      [undefined, undefined, currentStatus] as const,
    driver: async (history, observe) => {
      let primary: { error: unknown } | undefined
      host = openHost()
      const active = host
      const fast = active.openTab(`A`, `eager`)
      try {
        await waitForStream(fast, 1)
        await fast.elect()
        fast.deliver(
          [insert({ id: 1, label: `initial` }), upToDate],
          baselinePosition,
        )
        await active.quiesce(`initial provider result established`)
        let rejectDecision!: (error: Error) => void
        const decision = new Promise<never>((_, reject) => {
          rejectDecision = reject
        })
        void decision.catch(() => undefined)
        const lagging = active.openTab(`B`, `eager`, {}, () => decision)
        await waitForStream(lagging, 1)
        lagging.deliver([upToDate], baselinePosition)
        await active.quiesce(`lagging stream ready`)
        let respond!: (reply: Response) => void
        const lateResponse = new Promise<Response>((resolve) => {
          respond = resolve
        })
        const outcome = history.retiredOutcome
        const oldError = new Error(`old stream error handler rejected`)
        const held =
          outcome === `handler rejects`
            ? lagging.startErrorDecision(new Error(`old provider failed`))
            : lagging.startFetch(lateResponse)
        try {
          const older = update({ id: 1, label: `older` })
          fast.deliver(
            [older, update({ id: 1, label: `head` }), upToDate],
            deletePosition,
          )
          await active.quiesce(
            `peer advanced through the coalesced source prefix`,
          )
          lagging.deliver([older, upToDate], updatePosition)
          await active.quiesce(
            `provider can continue from the established result`,
          )
          const checkpoint = () => ({
            status: lagging.collection.status,
            error: lagging.collection.health.error?.message,
            failed: lagging.collection.health.failureReason != null,
            cause: (
              lagging.collection.health.failureReason?.cause as
                { status?: number } | undefined
            )?.status,
          })
          const fail = (status: number) =>
            lagging.startFetch(Promise.resolve(new Response(null, { status })))
              .done
          for (let index = 0; index < 4; index++) await fail(500)
          await active.quiesce(`four current failures settle`)
          observe(`before obsolete response`, checkpoint())
          observe(`aborted request`, held.signal?.aborted === true)
          if (outcome === `handler rejects`) rejectDecision(oldError)
          else respond(new Response(null, { status: outcome }))
          await held.done
          await active.quiesce(`obsolete response settled`)
          observe(`after obsolete response`, checkpoint())
          await fail(history.currentStatus)
          await active.quiesce(`fifth current failure can report health`)
          observe(`after current threshold`, checkpoint())
          let resolveCurrent!: (response: Response) => void
          const pending = lagging.startFetch(
            new Promise<Response>((resolve) => {
              resolveCurrent = resolve
            }),
          )
          const wait = lagging.collection.utils.awaitTxId(220999, 600).then(
            () => `fulfilled`,
            (error: unknown) => (error as Error).name,
          )
          const liveBeforeAbort = pending.signal?.aborted === false
          lagging.stopStream(`signal aborted`)
          resolveCurrent(new Response(null, { status: 200 }))
          const waitError = await wait
          await pending.done
          await active.quiesce(`external abort reaches public health`)
          observe(`current request cancelled`, {
            liveBeforeAbort,
            aborted: pending.signal?.aborted === true,
            wait: waitError,
            status: lagging.collection.status,
            healthError: lagging.collection.health.error?.name,
          })
        } finally {
          respond(new Response(null, { status: 200 }))
          rejectDecision(oldError)
        }
      } catch (error) {
        primary = { error }
      } finally {
        await finishHistory(primary)
      }
    },
    reached: (history, trace) =>
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `aborted request` && value === true,
      )
        ? [lateFetchCut(history.retiredOutcome)]
        : [],
    check: (_plan, observations, expected) => {
      const checkpoints = [
        `before obsolete response`,
        `after obsolete response`,
        `after current threshold`,
      ]
      for (const [index, checkpoint] of checkpoints.entries()) {
        const value = observations.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value as
          | { status: string; error?: string; cause?: number; failed: boolean }
          | undefined
        if (
          value?.status !== `ready` ||
          value.error !== undefined ||
          value.failed !== (expected[index] !== undefined) ||
          value.cause !== expected[index]
        )
          return violation(
            checkpoint,
            `expected ready with HTTP cause ${String(expected[index])}, received ${JSON.stringify(value)}`,
            `current request health`,
          )
      }
      const cancelled = observations.find(
        ({ checkpoint }) => checkpoint === `current request cancelled`,
      )?.value as
        | {
            liveBeforeAbort: boolean
            aborted: boolean
            wait: string
            status: string
            healthError: string | undefined
          }
        | undefined
      if (
        !observations.some(
          ({ checkpoint, value }) =>
            checkpoint === `aborted request` && value === true,
        ) ||
        !cancelled?.liveBeforeAbort ||
        !cancelled.aborted ||
        cancelled.wait !== `StreamAbortedError` ||
        cancelled.status !== `ready` ||
        cancelled.healthError !== `StreamAbortedError`
      )
        return violation(
          `current request cancelled`,
          `external cancellation must stop the current provider and reject its pending acknowledgement: ${JSON.stringify(cancelled)}`,
          `provider cancellation`,
        )
      return pass
    },
    timeout: 30_000,
  })

  // Seed 1686992907 ended a paged callback after a peer reset and a
  // certified peer advance. Replay the complete authored history.
  multiTabFixedHistories.push({
    name: `reports a reset-abandoned page even when the source could reanchor`,
    history: {
      tabCount: 3,
      steps: [
        { kind: `server change`, key: 3, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `stop`, tab: 1, pick: 2 },
        { kind: `catch up`, tab: 2, pick: 0 },
        { kind: `recover`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 0 },
        { kind: `server change`, key: 3, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `stop`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 2, pick: 0 },
        { kind: `recover`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 0 },
        { kind: `server change`, key: 3, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `stop`, tab: 1, pick: 1 },
        { kind: `catch up`, tab: 2, pick: 0 },
        { kind: `recover`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 0 },
        { kind: `server change`, key: 3, pick: 0 },
        { kind: `advance`, tab: 1, pick: 0 },
        { kind: `stop`, tab: 1, pick: 3 },
        { kind: `catch up`, tab: 2, pick: 0 },
        { kind: `recover`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `advance`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `peer reset` },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `stop`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
      ],
    },
  })

  // Regression from the random campaign (seed -1660880085, path
  // 55:0:1:4:4:4:1:1:1:1:3:4:4:4:4): row 1 reaches v2 on the server and both
  // tabs catch up, but after tab B stops, tab A catches up, and tab A stops,
  // the durable rows lose row 1. Law 2 expects every open tab and the durable
  // rows to show the head. The source-progress repair forces a fresh snapshot.
  // It replays through the same driver and checks with the known-limit detector
  // off. The generated source-prefix campaign extends this same law.
  multiTabFixedHistories.push({
    name: `keeps a durable row after both tabs catch up to it and then stop`,
    history: {
      tabCount: 2,
      steps: [
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `server change`, key: 1, pick: 0 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `catch up`, tab: 1, pick: 1 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `stop`, tab: 1, pick: 0 },
        { kind: `catch up`, tab: 0, pick: 0 },
        { kind: `stop`, tab: 0, pick: 0 },
      ],
    },
  })

  // Issue #2281 reduces to the same six-step history for both membership
  // directions. A stores two server changes; B stores only the first. A's
  // next up-to-date stores its newer cursor without restoring the second
  // change. B then reopens from that cursor and never receives the missing
  // change. Law 2 still requires the server head at the final checkpoint.
  // These regressions replay the same model and comparison as the generated
  // source-prefix campaign above.
  for (const { key, behavior } of [
    { key: 1, behavior: `keeps a reinserted row` },
    { key: 3, behavior: `keeps a deleted row absent` },
  ]) {
    const stalePrefix: Array<HistoryStep> = [
      { kind: `server change`, key, pick: 0 },
      { kind: `server change`, key, pick: 0 },
      { kind: `catch up`, tab: 0, pick: 0 },
      { kind: `catch up`, tab: 1, pick: 1 },
    ]
    const publishCursor: HistoryStep = { kind: `catch up`, tab: 0, pick: 0 }
    const reopenPeer: HistoryStep = { kind: `recover`, tab: 1, pick: 0 }

    // Keeping only the maximum cursor does not repair these rows.
    multiTabFixedHistories.push({
      name: `${behavior} after a cursor-only commit and a lagging tab reload`,
      history: {
        tabCount: 2,
        steps: [...stalePrefix, publishCursor, reopenPeer],
      },
    })

    // A peer that drains its backlog supplies the missing change itself.
    multiTabFixedHistories.push({
      name: `${behavior} when the lagging stream drains before reloading`,
      history: {
        tabCount: 2,
        steps: [
          ...stalePrefix,
          publishCursor,
          { kind: `catch up`, tab: 1, pick: 0 },
          reopenPeer,
        ],
      },
    })

    // Without A's cursor-only commit, B resumes from its older position and
    // receives the missing change. This distinguishes cursor advancement
    // from reload or lag alone as the cause of the permanent mismatch.
    multiTabFixedHistories.push({
      name: `${behavior} when the lagging tab reloads before the cursor advances`,
      history: { tabCount: 2, steps: [...stalePrefix, reopenPeer] },
    })
  }

  oracleProperty({
    id: `browser.multi-tab-reserved-history-fixed`,
    law: {
      statement: `Every open tab and the durable rows converge to the server head once the streams catch up. A source abandoned by a peer reset recovers before convergence is judged. In the #2267 replay the already-applied callback leaves the resumed source healthy on the same stream.`,
      authority: `The coverage map's persisted multi-tab convergence law, the reserved-commit capability of issue #2226, and the maintainer's applied-peer-history decision for #2267.`,
      limits: `Named regressions of the generated campaign replayed through the same model, driver and observations. The dedicated source-evidence property covers the insufficient-evidence controls.`,
    },
    owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
    histories: multiTabFixedHistories,
    label: ({ name }) => name,
    resolve: ({ history, requiresPeerDeletedPartial }) => ({
      history,
      requiresPeerDeletedPartial,
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `multi-tab fixed history`,
        plan,
        observe,
        async () => {
          // Each history releases its host, as the afterEach hook did after
          // each fixed test and as the generated campaign does, so a
          // determinism rerun starts from a fresh host.
          let primary: { error: unknown } | undefined
          try {
            let resumedFromBaseline = false
            await runGeneratedHistory(plan.history, (tabIndex, start) => {
              resumedFromBaseline ||=
                tabIndex === 1 &&
                start.handle === `h1` &&
                start.offset === `0_0`
            })
            if (plan.requiresPeerDeletedPartial)
              oracleAssertion(
                `tab B resumed from the authored baseline and received the stale partial update`,
                () => expect(resumedFromBaseline).toBe(true),
              )
          } catch (error) {
            primary = { error }
          } finally {
            await finishHistory(primary)
          }
        },
      ),
    check: forwardAssertionJudgment,
    timeout: 60_000,
  })
})
