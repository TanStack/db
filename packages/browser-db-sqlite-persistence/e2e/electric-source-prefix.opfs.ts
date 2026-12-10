/** Real SDK/OPFS receiving driver for the shared source-head convergence law.
 * HTTP responses are acquired from Electric before delivery is held. The gate
 * never synthesizes messages or positions; it only delays a tab's next response.
 */
import { createCollection } from '@tanstack/db'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import {
  BrowserCollectionCoordinator,
  createBrowserWASQLitePersistence,
  openBrowserWASQLiteOPFSDatabase,
  persistedCollectionOptions,
} from '../src/index'
import { recordSourcePublications } from '../tests/electric-convergence-oracle'
import {
  releaseHeldElectricResponses,
  takeCompletingElectricResponse,
} from './electric-held-responses'
import type { ElectricCollectionConfig } from '../../electric-db-collection/src/electric'

type Offset = NonNullable<
  ElectricCollectionConfig<Item>[`shapeOptions`][`offset`]
>

type Item = { id: string; label: string; extra?: string }
const invalidTxid = 226799
const parameters = new URL(location.href).searchParams
const includeExtra = parameters.get(`includeExtra`) === `true`
const databaseId = parameters.get(`databaseId`)!
const collectionId = parameters.get(`collectionId`)!
const table = parameters.get(`table`)!
if (!databaseId || !collectionId || !table)
  throw new Error(`Missing prefix driver parameters`)
let hold = parameters.get(`holdInitial`) === `true`
let releaseFetch: (() => void) | undefined
const firstFetch =
  parameters.get(`holdFetch`) === `true`
    ? new Promise<void>((resolve) => (releaseFetch = resolve))
    : undefined
let refresh = false
type HeldChange = { operation: string; values: Record<string, unknown> }
const pending: Array<{
  release: (withUnknownRow?: boolean) => void
  changes: Array<HeldChange>
  request: (typeof requests)[number]
  endOffset: string | null
  handle: string | null
  complete: boolean
}> = []
const requests: Array<{ offset: string | null; handle: string | null }> = []
let observeRequest: ((request: (typeof requests)[number]) => void) | undefined
let commits = 0
let emptyCommits = 0
let openWrites = 0
const applying = new Set<Promise<unknown>>()
const database = await openBrowserWASQLiteOPFSDatabase({
  databaseName: `${databaseId}.sqlite`,
})
const coordinator = new BrowserCollectionCoordinator({ dbName: databaseId })
const pullSince = coordinator.pullSince.bind(coordinator)
const pulledJournalDeltas: Array<number | undefined> = []
coordinator.pullSince = async (...args) => {
  const result = await pullSince(...args)
  pulledJournalDeltas.push(
    result.ok && !result.requiresFullReload ? result.deltas?.length : undefined,
  )
  return result
}
const subscribe = coordinator.subscribe.bind(coordinator)
let heldNotices: Array<{ receive: () => void; rowVersion: number }> | undefined
coordinator.subscribe = (id, receive) =>
  subscribe(id, (message) => {
    const payload = message.payload as {
      type: string
      latestRowVersion: number
    }
    if (heldNotices && payload.type === `tx:committed`) {
      heldNotices.push({
        receive: () => receive(message),
        rowVersion: payload.latestRowVersion,
      })
    } else receive(message)
  })

const persistence = createBrowserWASQLitePersistence({ database, coordinator })
const source = electricCollectionOptions<Item>({
  id: collectionId,
  syncMode: `eager`,
  getKey: (row) => row.id,
  shapeOptions: {
    offset: (parameters.get(`offset`) ?? undefined) as Offset | undefined,
    handle: parameters.get(`handle`) ?? undefined,
    url: `${location.origin}/electric/v1/shape`,
    params: { table: `public.${table}` },
    liveSse: false,
    fetchClient: async (input, init) => {
      const url = new URL(
        typeof input === `string` || input instanceof URL ? input : input.url,
      )
      const request = {
        offset: url.searchParams.get(`offset`),
        handle: url.searchParams.get(`handle`),
      }
      requests.push(request)
      observeRequest?.(request)
      if (requests.length === 1) await firstFetch
      // A non-live catch-up request is answered by Electric with its actual
      // up-to-date control, including when no row changed.
      if (refresh) {
        url.searchParams.delete(`live`)
        refresh = false
      }
      const response = await fetch(
        url,
        firstFetch ? { ...init, cache: `no-store` } : init,
      )
      if (hold && response.ok) {
        const messages = (await response.clone().json()) as Array<{
          key?: string
          headers?: {
            operation?: string
            control?: string
            txids?: Array<number>
          }
          value?: Record<string, unknown>
        }>
        const unknownRow = await new Promise<boolean>((release) =>
          pending.push({
            release: (withUnknownRow = false) => release(withUnknownRow),
            request,
            endOffset: response.headers.get(`electric-offset`),
            handle: response.headers.get(`electric-handle`),
            complete: messages.some(
              ({ headers }) => headers?.control === `up-to-date`,
            ),
            changes: messages.flatMap(({ headers, value }) =>
              headers?.operation && value
                ? [{ operation: headers.operation, values: value }]
                : [],
            ),
          }),
        )
        if (unknownRow) {
          const end = messages.findIndex(
            ({ headers }) => headers?.control === `up-to-date`,
          )
          messages.splice(end, 0, {
            headers: { operation: `update`, txids: [invalidTxid] },
            value: { id: `unseen`, label: `invalid` },
            key: `unseen`,
          })
          const headers = new Headers(response.headers)
          headers.delete(`content-length`)
          return new Response(JSON.stringify(messages), {
            headers,
            status: response.status,
          })
        }
      }
      return response
    },
  },
})
const sourceSync = source.sync
let settlePeerRecovery: (() => Promise<unknown>) | undefined
const options = persistedCollectionOptions({
  ...source,
  sync: {
    ...sourceSync,
    sync: (params: Parameters<typeof sourceSync.sync>[0]) => {
      settlePeerRecovery = params.metadata?.persistence?.scanPersistedRows
      return sourceSync.sync({
        ...params,
        begin: (...args) => {
          openWrites = 0
          return params.begin(...args)
        },
        write: (...args) => {
          // A receiving calibration can omit one authored write while the
          // real SDK still delivers its completion and stream evidence.
          const omitLabel = parameters.get(`omitLabel`)
          const change = args[0]
          if (
            omitLabel !== null &&
            `value` in change &&
            change.value.label === omitLabel
          )
            return
          openWrites++
          return params.write(...args)
        },
        commit: (...args) => {
          const receipt = params.commit(...args)
          const writes = openWrites
          const applied = Promise.resolve(receipt)
          applying.add(applied)
          void applied
            .then(() => {
              commits++
              if (writes === 0) emptyCommits++
            })
            .catch(() => undefined)
            .finally(() => applying.delete(applied))
          return receipt
        },
      })
    },
  },
  persistence,
})
const collection = createCollection(options)
const rows = (values: Iterable<Item>) =>
  Array.from(values, ({ id, label, extra }) => ({
    id,
    label,
    ...(includeExtra ? { extra } : {}),
  })).sort((a, b) => a.id.localeCompare(b.id))
let recorder: ReturnType<typeof recordSourcePublications> | undefined
let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
let stopHealth: (() => void) | undefined
const sourceErrors: Array<string> = []
let cleaned = false
const probe = {
  holdCommitNotices: () => {
    heldNotices = []
  },
  releaseCommitNotices: () => {
    const notices = heldNotices ?? []
    heldNotices = undefined
    for (const { receive } of notices) receive()
    return notices.length
  },
  deliverLatestCommitNotice: () => {
    const latest = heldNotices?.at(-1)
    heldNotices = undefined
    if (!latest) throw new Error(`Missing peer notice after journal gap`)
    latest.receive()
  },
  settlePeerRecovery: async () => {
    if (!settlePeerRecovery)
      throw new Error(`The receiving Collection has no persisted scan`)
    await settlePeerRecovery()
  },
  arm: () => {
    hold = true
  },
  refresh: () => {
    refresh = true
  },
  releaseFetch: () => releaseFetch?.(),
  releaseAndContinue: () => {
    hold = false
    releaseHeldElectricResponses(pending)
  },
  drainMembership: async (present: boolean) => {
    const matched = collection.utils.awaitMatch(
      (message) =>
        `key` in message &&
        message.value.id === `target` &&
        message.headers.operation === (present ? `insert` : `delete`),
      10_000,
    )
    probe.releaseAndContinue()
    await matched
    await Promise.all([...applying])
  },
  recordPublications: () => {
    recorder = recordSourcePublications(
      rows(collection.base.values()),
      includeExtra,
    )
    sourceErrors.length = 0
    stopHealth ??= collection.on(`health:change`, () => {
      if (collection.health.error)
        sourceErrors.push(collection.health.error.message)
    })
    subscription ??= collection.subscribeChanges(
      (changes) => recorder?.record(changes, rows(collection.base.values())),
      { includeInitialState: false },
    )
  },
  releaseInvalidUpdate: async () => {
    const held = takeCompletingElectricResponse(pending, true)
    const waitForRejectedBatch = () =>
      Promise.all(
        [
          collection.utils.awaitMatch(
            (message) =>
              `key` in message && message.value.label === `must not publish`,
            8_000,
          ),
          collection.utils.awaitTxId(invalidTxid, 8_000),
        ].map((wait) =>
          wait.then(
            () => undefined,
            (error: unknown) => (error as Error).message,
          ),
        ),
      )
    const pendingWaits = waitForRejectedBatch()
    held.release(true)
    const before = await pendingWaits
    return [...before, ...(await waitForRejectedBatch())]
  },
  releaseMatchingWrite: async (
    expected: string | { id: string; operation: `delete` },
    recoverFrom?: { handle: string; offset: string },
  ) => {
    const held = takeCompletingElectricResponse(pending)
    const matched = collection.utils.awaitMatch(
      (message) =>
        `key` in message &&
        (typeof expected === `string`
          ? message.value.label === expected
          : message.value.id === expected.id &&
            message.headers.operation === expected.operation),
      10_000,
    )
    const recovery =
      recoverFrom &&
      new Promise<void>((resolve) => {
        observeRequest = ({ offset, handle }) => {
          if (
            offset === `-1` ||
            (offset === recoverFrom.offset && handle === recoverFrom.handle)
          )
            resolve()
        }
      })
    const applied = matched.then(async () => {
      await Promise.all([...applying])
    })
    held.release()
    if (!recovery) return applied
    let deadline: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(
        () =>
          reject(
            new Error(
              `neither the released callback nor an authoritative replacement settled`,
            ),
          ),
        12_000,
      )
    })
    try {
      // The old matcher can reject when the provider session retires. A
      // request anchored at the established peer position is also a witness.
      await Promise.race([applied.catch(() => recovery), recovery, timeout])
    } finally {
      clearTimeout(deadline)
      observeRequest = undefined
    }
  },
  seedIncompatible: async (targetPresentAtSource: boolean) => {
    const target = { kind: `eager`, collectionId } as const
    const current = await options.persistence.adapter.loadResumeSnapshot(target)
    const row = { id: `target`, label: `old` }
    const written = await coordinator.requestApplyCommittedTx(collectionId, {
      txId: crypto.randomUUID(),
      term: current.latestTerm,
      seq: current.latestSeq + 1,
      rowVersion: current.latestRowVersion + 1,
      sourceProgress: {
        key: `electric:source-progress`,
        previous: `unrelated source prefix`,
      },
      mutations: [
        {
          type: targetPresentAtSource ? `delete` : `insert`,
          key: row.id,
          value: row,
        },
      ],
    })
    if (!written.ok)
      throw new Error(
        `source recovery fixture did not persist: ${written.error}`,
      )
  },
  resumeJournal: async () => {
    const entries = await database.execute<{ replay_json: string | null }>(
      `SELECT replay_json FROM applied_tx WHERE collection_id = ? ORDER BY row_version`,
      [collectionId],
    )
    return entries.flatMap(({ replay_json }) => {
      if (!replay_json) return []
      const replay = JSON.parse(replay_json) as {
        collectionMetadataMutations: Array<{
          key: string
          type: string
          value?: { handle?: string; offset?: string }
        }>
      }
      return replay.collectionMetadataMutations.flatMap(
        ({ key, type, value }) =>
          key === `electric:resume` && type === `set` && value?.offset
            ? [{ handle: value.handle, offset: value.offset }]
            : [],
      )
    })
  },
  legacy: async () => {
    // The old format's key ledger followed arrival-order writes even when
    // its rows no longer matched the prefix named by the resume position.
    await database.execute(
      `DELETE FROM collection_metadata WHERE collection_id = ? AND key = ?`,
      [collectionId, `electric:source-progress`],
    )
    await database.execute(
      `UPDATE collection_version SET source_progress_incompatible = 0 WHERE collection_id = ?`,
      [collectionId],
    )
  },
  releaseOne: () => {
    const next = pending.shift()
    if (!next) throw new Error(`No held response`)
    next.release()
  },
  observe: async () => {
    const snapshot = await options.persistence.adapter.loadResumeSnapshot({
      kind: `eager`,
      collectionId,
    })
    return {
      status: collection.status,
      rows: rows(collection.values()),
      baseRows: rows(collection.base.values()),
      durableRows: rows(snapshot.rows.map(({ value }) => value as Item)),
      resume: snapshot.collectionMetadata.find(
        ({ key }) => key === `electric:resume`,
      )?.value,
      progress: snapshot.collectionMetadata.find(
        ({ key }) => key === `electric:source-progress`,
      )?.value,
      compatible: snapshot.sourceProgressCompatible,
      publications: recorder?.read() ?? [],
      subscriberRows: recorder?.rows(),
      sourceErrors: [...sourceErrors],
      heldNotices: heldNotices?.length ?? 0,
      pulledJournalDeltas: [...pulledJournalDeltas],
      holdsCurrentDurableNotice:
        heldNotices?.some(
          ({ rowVersion }) => rowVersion === snapshot.latestRowVersion,
        ) ?? false,
      commits,
      emptyCommits,
      pending: pending.map(({ changes }) => changes.length),
      pendingChanges: pending.map(({ changes }) => changes),
      pendingOffsets: pending.map(({ endOffset }) => endOffset),
      pendingHandles: pending.map(({ handle }) => handle),
      pendingRequests: pending.map(({ request }) => request),
      pendingComplete: pending.map(({ complete }) => complete),
      requests: [...requests],
      error: collection.health.error?.message,
    }
  },
  cleanup: async () => {
    if (cleaned) return []
    cleaned = true
    heldNotices = undefined
    hold = false
    subscription?.unsubscribe()
    stopHealth?.()
    releaseFetch?.()
    const cleanup = collection.cleanup()
    releaseHeldElectricResponses(pending)
    const failures: Array<string> = []
    for (const action of [
      () => cleanup,
      () => coordinator.dispose(),
      () => database.close?.(),
    ]) {
      try {
        await action()
      } catch (error) {
        failures.push(String(error))
      }
    }
    return failures
  },
}
declare global {
  interface Window {
    __electricSourcePrefix?: typeof probe
    __electricSourcePrefixFailure?: string
  }
}
window.__electricSourcePrefix = probe
void collection.preload().catch(() => undefined)
