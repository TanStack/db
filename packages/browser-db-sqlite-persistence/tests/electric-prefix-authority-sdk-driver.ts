/**
 * Real-SDK receiving path for source-prefix omission authority. The SDK applies
 * P; real SQLite then receives authored delete/reinsert edges, followed by the
 * optional raw physical DELETE. The old SDK callback is delivered only after
 * SQLite's real trigger reports the resulting key evidence.
 *
 * The direct proof observation and source consumption stay distinct. Automatic
 * eager Browser admission can reject incompatible keys before asking for a
 * prefix proof. This receiver must record that safe bypass, rather than force
 * the source to consume a proof that its receiving path never requests.
 */
import { createCollection } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import {
  atCheckpoint,
  atSetupCheckpoint,
} from '../../electric-db-collection/tests/electric-oracle-lifecycle'
import {
  controlledHttp,
  deferred,
} from '../../electric-db-collection/tests/sdk-http'
import {
  createPersistedTableName,
  encodePersistedStorageKey,
  persistedCollectionOptions,
} from '../../db-sqlite-persistence-core/src'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { checkPrefixPublicSafety } from './electric-prefix-publication-oracle'
import { prefixSourceRow } from './electric-prefix-row'
import { recordSourcePublications } from './electric-convergence-oracle'
import type { SourcePublication } from './electric-convergence-oracle'
import type {
  PrefixAuthorityHistory,
  PrefixAuthorityResult,
} from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'

type Row = { id: string; value: number }
export type ElectricPrefixAuthorityResult = {
  cleanupErrors?: ReadonlyArray<string>
  authority: PrefixAuthorityResult
  source: {
    sourceCompletion: ReadonlyArray<{
      event: `applied` | `rejected` | `mark ready` | `source failed`
      writes?: number
      atHead: boolean
    }>
    before: Array<Row>
    publications: Array<
      SourcePublication & {
        changes: Array<{
          type: `insert` | `update` | `delete`
          key: string | number
          value: Row
        }>
      }
    >
    beforeFailures: Array<Array<Row>>
    cuts: Array<{
      at: `subscriber publication` | `before source failure`
      rows: Array<Row>
    }>
    readsBeforeSuffix: number
    omissionCalls: Array<{
      missingKeys: Array<string | number>
      proof: boolean
    }>
    rows: Array<Row>
    // A finite unsafe-publication cut precedes any settled durable observation.
    // The final checker requires this field before any consistent-control pass.
    durableRows?: Array<Row>
    status: string
    error?: string
  }
}
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** The controlled provider rejects an unknown handle before considering a
 * current-head live poll. A fresh full snapshot alone may omit the handle. */
export function prefixProviderRequestKind(
  url: URL,
  handle: string,
  head: number,
): `must-refetch` | `hold` | `answer` {
  const offset = url.searchParams.get(`offset`)
  const requestedHandle = url.searchParams.get(`handle`)
  if (
    requestedHandle !== handle &&
    (requestedHandle !== null || offset !== `-1`)
  )
    return `must-refetch`
  return offset === `${head}_0` && url.searchParams.get(`live`) === `true`
    ? `hold`
    : `answer`
}

export async function recordElectricPrefixAuthority(
  history: PrefixAuthorityHistory,
  database: BrowserWASQLiteDatabase,
  databaseId: string,
): Promise<ElectricPrefixAuthorityResult> {
  const cleanup: Array<() => unknown> = [() => database.close?.()]
  return retainOracleCleanupObservation(async () => {
    const coordinator = new BrowserCollectionCoordinator({ dbName: databaseId })
    cleanup.unshift(() => coordinator.dispose())
    const persistence = createBrowserWASQLitePersistence({
      database,
      coordinator,
    })
    const http = controlledHttp()
    cleanup.unshift(() => http.close())
    const url = `http://electric.test/v1/shape`
    const params = { table: databaseId }
    const shape = JSON.stringify({ params, url })
    const handle = `prefix-shape`
    const token = (position: number) =>
      JSON.stringify([shape, handle, `${position}_0`])
    let freshness = 100
    const headers = (position: number) => ({
      'electric-schema': JSON.stringify({
        id: { type: `text` },
        value: { type: `int4` },
      }),
      'electric-handle': handle,
      'electric-offset': `${position}_0`,
      'electric-cursor': String(++freshness),
      'electric-up-to-date': `true`,
    })
    const complete = (position: number) => ({
      headers: {
        control: `up-to-date`,
        global_last_seen_lsn: String(position),
      },
    })
    const item = { id: history.key, value: history.value }
    const head = history.loss === `tracked-delete` ? 60 : 50
    const change = (
      operation: `insert` | `update` | `delete`,
      txid?: number,
    ) => ({
      key: history.key,
      value: item,
      headers: { operation, ...(txid ? { txids: [txid] } : {}) },
    })
    // The finite provider log is independent of SQLite and source admission.
    // Empty authored edges before 40 change positions but not these row changes.
    const beforeDeletion = new Set([
      `10_0`,
      ...Array.from(
        { length: history.olderEdges },
        (_entry, index) => `${11 + index}_0`,
      ),
    ])
    const providerChanges = (offset: string | null) => {
      const deletion =
        history.loss === `tracked-delete` ? [change(`delete`, 88406)] : []
      const reinserted = [change(`insert`, 88406), ...deletion]
      if (offset === `${head}_0`) return []
      if (offset === `-1`)
        return history.loss === `tracked-delete`
          ? []
          : [change(`insert`, 88406)]
      if (offset === `40_0`) return reinserted
      if (offset === `50_0`) return deletion
      if (offset !== null && beforeDeletion.has(offset))
        return [change(`delete`), ...reinserted]
      return undefined
    }
    const receipts: Array<Promise<unknown>> = []
    const beforeFailures: Array<Array<Row>> = []
    const cuts: ElectricPrefixAuthorityResult[`source`][`cuts`] = []
    let publicRows: () => Array<Row> = () => []
    const source = electricCollectionOptions<Row>({
      id: `items`,
      getKey: ({ id }) => id,
      syncMode: `eager`,
      startSync: false,
      shapeOptions: {
        url,
        params,
        liveSse: false,
        fetchClient: http.fetchClient,
      },
    })
    let phase: `setup` | `proof` | `delivery` = `setup`
    const completed = deferred<void>()
    const unsafePublication = deferred<void>()
    let unsafePublicationObserved = false as boolean
    const sourceEvents: Array<
      ElectricPrefixAuthorityResult[`source`][`sourceCompletion`][number]
    > = []
    let sourceWrites = 0
    const noteCompletion = (
      event: ElectricPrefixAuthorityResult[`source`][`sourceCompletion`][number],
    ) => {
      if (phase !== `delivery`) return
      sourceEvents.push(event)
      if (
        event.event === `source failed` ||
        (event.atHead &&
          (event.event === `mark ready` ||
            (event.event === `applied` && (event.writes ?? 0) > 0)))
      )
        completed.resolve()
    }
    let sourceReads = 0
    const omissionCalls: ElectricPrefixAuthorityResult[`source`][`omissionCalls`] =
      []
    const resolver = persistence.resolvePersistenceForCollection!
    persistence.resolvePersistenceForCollection = (options) => {
      const resolved = resolver(options)
      const read = resolved.adapter.loadResumeSnapshot.bind(resolved.adapter)
      resolved.adapter.loadResumeSnapshot = (target, options) => {
        if (phase === `delivery` && options?.includeRows === false)
          sourceReads++
        return read(target, options)
      }
      const prove = resolved.adapter.hasAppliedSourcePrefix?.bind(
        resolved.adapter,
      )
      if (prove)
        resolved.adapter.hasAppliedSourcePrefix = async (target, prefix) => {
          const proof = await prove(target, prefix)
          if (phase === `delivery`)
            omissionCalls.push({ missingKeys: [...prefix.missingKeys], proof })
          return proof
        }
      return resolved
    }
    const collection = createCollection(
      persistedCollectionOptions({
        ...source,
        sync: {
          ...source.sync,
          sync: (controls) =>
            source.sync.sync({
              ...controls,
              write: (...args) => {
                sourceWrites++
                return controls.write(...args)
              },
              markReady: () => {
                const result = controls.markReady()
                noteCompletion({
                  event: `mark ready`,
                  atHead:
                    controls.metadata?.collection.get(
                      `electric:source-progress`,
                    ) === token(head),
                })
                return result
              },
              fail: (...args) => {
                const rows = publicRows()
                beforeFailures.push(rows)
                cuts.push({ at: `before source failure`, rows })
                const result = controls.fail(...args)
                noteCompletion({
                  event: `source failed`,
                  atHead:
                    controls.metadata?.collection.get(
                      `electric:source-progress`,
                    ) === token(head),
                })
                return result
              },
              commit: (...args) => {
                const writes = sourceWrites
                sourceWrites = 0
                const atHead =
                  controls.metadata?.collection.get(
                    `electric:source-progress`,
                  ) === token(head)
                const receipt = controls.commit(...args)
                const applied = Promise.resolve(receipt)
                receipts.push(applied)
                void applied.then(
                  () => noteCompletion({ event: `applied`, writes, atHead }),
                  () => noteCompletion({ event: `rejected`, writes, atHead }),
                )
                return receipt
              },
            }),
        },
        persistence,
      }),
    )
    publicRows = () =>
      [...collection.base.values()].map(({ id, value }) => ({ id, value }))
    cleanup.unshift(() => collection.cleanup())
    const loading = collection.preload()
    void loading.catch(() => undefined)
    const first = await atSetupCheckpoint(
      http.take(),
      `prefix SDK baseline request`,
    )
    first.respond(
      Response.json([change(`insert`), complete(10)], { headers: headers(10) }),
    )
    await atCheckpoint(loading, `prefix SDK baseline ready`)
    await atCheckpoint(Promise.allSettled(receipts), `prefix baseline applied`)
    const stale = await atCheckpoint(http.take(), `prefix SDK stale poll held`)
    const target = { kind: `eager` as const, collectionId: `items` }
    let durable = await persistence.adapter.loadResumeSnapshot(target)
    let current = durable.collectionMetadata.find(
      ({ key }) => key === `electric:source-progress`,
    )?.value
    if (current !== token(10))
      throw new Error(
        `prefix SDK baseline token did not name its authored position`,
      )
    const commit = async (
      position: number,
      operation?: `insert` | `delete`,
    ) => {
      const applied = await coordinator.requestApplyCommittedTx(
        target.collectionId,
        {
          txId: `prefix-peer-${position}`,
          term: durable.latestTerm,
          seq: durable.latestSeq + 1,
          rowVersion: durable.latestRowVersion + 1,
          sourceProgress: {
            key: `electric:source-progress`,
            previous: current as string,
          },
          mutations: operation
            ? [{ type: operation, key: history.key, value: item }]
            : [],
          collectionMetadataMutations: [
            {
              type: `set`,
              key: `electric:source-progress`,
              value: token(position),
            },
            {
              type: `set`,
              key: `electric:resume`,
              value: {
                kind: `resume`,
                shapeId: shape,
                handle,
                offset: `${position}_0`,
                requiresTagState: false,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      )
      if (!applied.ok)
        throw new Error(`prefix peer edge was not admitted: ${applied.error}`)
      durable = await persistence.adapter.loadResumeSnapshot(target)
      current = token(position)
    }
    for (let index = 0; index < history.olderEdges; index++)
      await commit(11 + index)
    const from = current
    await commit(40, `delete`)
    await commit(50, `insert`)
    if (history.loss === `tracked-delete`) await commit(60, `delete`)
    if (history.loss === `raw-after-reinsert`)
      await database.execute(
        `DELETE FROM "${createPersistedTableName(`items`, `c`)}" WHERE key = ?`,
        [encodePersistedStorageKey(history.key)],
      )
    const damaged = await persistence.adapter.loadResumeSnapshot(target)
    const prove = persistence.adapter.hasAppliedSourcePrefix
    if (!prove)
      throw new Error(`prefix receiver has no real SQLite omission proof`)
    phase = `proof`
    const proof = await prove.call(persistence.adapter, target, {
      metadataKey: `electric:source-progress`,
      from,
      through: token(40),
      missingKeys: [history.key],
    })
    const exactIdentity = await prove.call(persistence.adapter, target, {
      metadataKey: `electric:source-progress`,
      from: current,
      through: current,
      missingKeys: [],
    })
    const authority: PrefixAuthorityResult = {
      proof,
      exactIdentity,
      keyEvidence: damaged.keySet?.status ?? `missing`,
      sourceCompatible: damaged.sourceProgressCompatible === true,
      present: damaged.rows.some(({ key }) => key === history.key),
      reached: history.loss,
    }
    // Subscribe only after the authored peer history, before releasing the
    // stale response. The checker validates this observed baseline against
    // provider input before using it to fold the actual subscriber deltas.
    const before = publicRows()
    const publication = recordSourcePublications(before.map(prefixSourceRow))
    const publications: ElectricPrefixAuthorityResult[`source`][`publications`] =
      []
    const subscription = collection.subscribeChanges(
      (changes) => {
        const raw = changes.map(({ type, key, value }) => ({
          type,
          key,
          value: { id: value.id, value: value.value },
        }))
        publication.record(
          raw.map(({ type, key, value }) => ({
            type,
            key,
            value: prefixSourceRow(value),
          })),
          publicRows().map(prefixSourceRow),
        )
        publications.push({ ...publication.read().at(-1)!, changes: raw })
        cuts.push({ at: `subscriber publication`, rows: publicRows() })
        // The same independent comparison judges this finite observation in
        // the final owner. Once it rejects a real publication, no future repair
        // or source completion is needed to retain that counterexample.
        if (
          phase === `delivery` &&
          checkPrefixPublicSafety(history, {
            before,
            publications,
            cuts,
            rows: publicRows(),
          })
        ) {
          unsafePublicationObserved = true
          unsafePublication.resolve()
        }
      },
      { includeInitialState: false },
    )
    cleanup.unshift(() => subscription.unsubscribe())
    phase = `delivery`
    const observed = Promise.race([
      completed.promise,
      unsafePublication.promise,
    ])
    stale.respond(
      Response.json([change(`update`), change(`delete`), complete(40)], {
        headers: headers(40),
      }),
    )
    // A legitimate terminal failure can stop the stream before another fetch.
    // Await either actual event; a future request is not a recovery obligation.
    const pending = await atCheckpoint(
      Promise.race([
        http.take().then((request) => ({ request })),
        observed.then(() => ({ completed: true as const })),
      ]),
      `real stale SDK callback consumed`,
    )
    const readsBeforeSuffix = sourceReads
    let request = `request` in pending ? pending.request : undefined
    while (request) {
      const offset = request.url.searchParams.get(`offset`)
      const requestKind = prefixProviderRequestKind(request.url, handle, head)
      // A real long poll at the current head waits for a new provider write.
      // Reject a wrong handle first; holding it would invent a valid stream.
      if (requestKind === `must-refetch`) {
        request.respond(
          Response.json([{ headers: { control: `must-refetch` } }], {
            status: 409,
            headers: headers(head),
          }),
        )
      } else if (requestKind === `answer`) {
        const changes = providerChanges(offset)
        request.respond(
          changes === undefined
            ? Response.json(
                { error: `offset is outside the authored provider log` },
                { status: 400 },
              )
            : Response.json([...changes, complete(head)], {
                headers: headers(head),
              }),
        )
      }
      const next = await atCheckpoint(
        Promise.race([
          observed.then(() => ({
            outcome: `source completed` as const,
          })),
          http.take().then((value) => ({ request: value })),
        ]),
        `prefix continuation consumes a legal provider answer`,
      )
      if (`outcome` in next) break
      request = next.request
    }
    // Utility evidence and a next fetch can precede async source admission.
    // A pass needs a real applied write/markReady at the authored head or fail.
    // A recorded bad publication is already a complete safety counterexample.
    // Empty reservation commits establish neither receiving outcome.
    await atCheckpoint(
      observed,
      `prefix source completion or unsafe publication observed`,
    )
    // A safety counterexample is complete at its actual publication. Waiting
    // for a later receipt or durable read could hide it behind a stalled or
    // failed continuation. Would-be passes still await real source settlement.
    if (!unsafePublicationObserved) {
      await atCheckpoint(
        Promise.allSettled(receipts),
        `prefix source applied receipts`,
      )
      await nextTask()
    }
    const sourceCompletion = sourceEvents.slice()
    const after = unsafePublicationObserved
      ? undefined
      : await persistence.adapter.loadResumeSnapshot(target)
    console.info(
      `Electric prefix receiving cut ${JSON.stringify({ history, authority, sourceCompletion, publicSafety: checkPrefixPublicSafety(history, { before, publications, cuts, rows: publicRows() }), before, publications, cuts, rows: publicRows(), durableRows: after?.rows.map(({ value }) => value), readsBeforeSuffix, omissionCalls })}`,
    )
    return {
      cleanupErrors: [] as ReadonlyArray<string>,
      authority,
      source: {
        sourceCompletion,
        before,
        publications,
        beforeFailures,
        cuts,
        readsBeforeSuffix,
        omissionCalls,
        rows: publicRows(),
        durableRows: after?.rows.map(({ value }) => value as Row),
        status: collection.status,
        error: collection.health.error?.message,
      },
    }
  }, cleanup)
}
