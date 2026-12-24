/**
 * Receiving driver for the shared seed-continuation law. A real Electric SDK
 * first persists the complete provider baseline, then a fresh Collection
 * resumes it. DbClient supplies the provisional seed. The real persisted sync
 * capability restores one atomic predecessor before the SDK delivers either
 * the partial successor or an authoritative replacement.
 *
 * The provider controls HTTP content, not the expected merge. The shared
 * source-progress-seed-continuation-oracle computes that judgment. Opaque
 * Electric positions are alpha-renamed only when they exactly match the
 * independently authored shape, handle and offset; unknown tokens stay unknown.
 */
import { DbClient, collectionOptions } from '@tanstack/db'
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
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { persistedCollectionOptions } from '../src/index'
import type { SyncConfig } from '@tanstack/db'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'
import type {
  SeedContinuationCompletionEvent,
  SeedContinuationHistory,
  SeedContinuationObservedRow,
  SeedContinuationResult,
  seedContinuationModel,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
type SourceControls = Parameters<
  SyncConfig<SeedContinuationObservedRow>[`sync`]
>[0]
const row = (value: SeedContinuationObservedRow | undefined) =>
  value && {
    id: value.id,
    ...(value.a === undefined ? {} : { a: value.a }),
    b: value.b,
  }

export async function recordElectricSeedContinuation(
  history: SeedContinuationHistory,
  authored: ReturnType<typeof seedContinuationModel>,
  openDatabase: () => Promise<BrowserWASQLiteDatabase>,
  databaseId: string,
): Promise<
  SeedContinuationResult & {
    receiving: {
      predecessor?: string
      successor?: string
      authoredPredecessor: string
      authoredSuccessor: string
      resumedRequest: string
      baselineEvents: Array<string>
      events: Array<string>
    }
  }
> {
  const cleanup: Array<() => unknown> = []
  return retainOracleCleanupObservation(async () => {
    const url = `http://electric.test/v1/shape`
    const params = { table: databaseId }
    // Stable shape identity is a wire-boundary mapping for this fixture only.
    // It is not used to compute the expected provider row or seed merge.
    const shape = JSON.stringify({ params, url })
    const token = (handle: string, position: number) =>
      JSON.stringify([shape, handle, `${position}_0`])
    const normalize = (actual: string | undefined, replacement = false) => {
      if (actual === token(`seed-shape`, 10)) return authored.previous
      if (actual === token(replacement ? `seed-replacement` : `seed-shape`, 20))
        return authored.next
      return actual
    }
    // HTTP freshness is independent of the source offset. A fresh resumed
    // response must not reuse the SDK's cached replay cursor from the opener.
    let freshness = 100
    const headers = (handle: string, position: number) => ({
      'electric-schema': JSON.stringify({
        id: { type: `int4` },
        a: { type: `int4` },
        b: { type: `int4` },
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
    const message = (
      operation: `insert` | `update`,
      value: SeedContinuationObservedRow,
    ) => ({
      key: String(value.id),
      value,
      headers: { operation },
    })
    const open = async (seedBeforeRestore: boolean) => {
      const database = await openDatabase()
      let databaseClosed = false
      const closeDatabase = async () => {
        if (databaseClosed) return
        databaseClosed = true
        await database.close?.()
      }
      cleanup.unshift(closeDatabase)
      const coordinator = new BrowserCollectionCoordinator({
        dbName: databaseId,
      })
      let coordinatorClosed = false
      const closeCoordinator = async () => {
        if (coordinatorClosed) return
        coordinatorClosed = true
        await coordinator.dispose()
      }
      cleanup.unshift(closeCoordinator)
      const persistence = createBrowserWASQLitePersistence({
        database,
        coordinator,
      })
      const http = controlledHttp()
      let httpClosed = false
      const closeHttp = () => {
        if (httpClosed) return
        httpClosed = true
        http.close()
      }
      cleanup.unshift(closeHttp)
      const client = new DbClient()
      const events: Array<string> = []
      const completions: Array<SeedContinuationCompletionEvent> = []
      let controls: SourceControls | undefined
      const receipts: Array<Promise<unknown>> = []
      const providerReady = deferred<
        { kind: `ready` } | { kind: `failed`; error: unknown }
      >()
      let commitSequence = 0
      let sourceWrites = 0
      type SourceOutcome = `applied` | `rejected` | `ready` | `failed`
      const deliveryWaiters = new Set<
        (outcome: SourceOutcome, commit?: number) => void
      >()
      const noteDelivery = (outcome: SourceOutcome, commit?: number) => {
        for (const done of deliveryWaiters) done(outcome, commit)
      }
      // Arm before replying. A next HTTP poll can precede the first OPFS read
      // and commit. Recovery can first commit an empty reservation, which is
      // not the completed response. Require a source-write receipt or the
      // provider's final markReady/fail, then settle every invoked receipt.
      const nextDelivery = (label: string) => {
        const before = commitSequence
        const completed = deferred<void>()
        const done = (outcome: SourceOutcome, commit?: number) => {
          if (
            outcome === `failed` ||
            ((outcome === `applied` || outcome === `rejected`) &&
              commit !== undefined &&
              commit > before) ||
            outcome === `ready`
          )
            completed.resolve()
        }
        deliveryWaiters.add(done)
        const waiting = atCheckpoint(completed.promise, label).finally(() => {
          deliveryWaiters.delete(done)
        })
        // A provider/bootstrap failure can end recording before this wait is
        // joined. Preserve its rejection for the join without an unhandled one.
        void waiting.catch(() => undefined)
        return waiting
      }
      const source = electricCollectionOptions<SeedContinuationObservedRow>({
        id: `items`,
        syncMode: `eager`,
        startSync: false,
        getKey: ({ id }) => id,
        shapeOptions: {
          url,
          params,
          liveSse: false,
          fetchClient: http.fetchClient,
        },
      })
      const collection = client.collection(
        collectionOptions(
          persistedCollectionOptions({
            ...source,
            sync: {
              ...source.sync,
              sync: (incoming) => {
                controls = incoming
                return source.sync.sync({
                  ...incoming,
                  write: (...args) => {
                    sourceWrites++
                    return incoming.write(...args)
                  },
                  markReady: () => {
                    const result = incoming.markReady()
                    events.push(`provider markReady`)
                    completions.push({ event: `mark ready` })
                    providerReady.resolve({ kind: `ready` })
                    noteDelivery(`ready`)
                    return result
                  },
                  fail: (...args) => {
                    events.push(`provider failed: ${String(args[0])}`)
                    completions.push({ event: `source failed` })
                    providerReady.resolve({ kind: `failed`, error: args[0] })
                    noteDelivery(`failed`)
                    return incoming.fail(...args)
                  },
                  commit: (...args) => {
                    const sequence = ++commitSequence
                    const writes = sourceWrites
                    sourceWrites = 0
                    events.push(`source commit ${sequence} invoked`)
                    events.push(`source commit ${sequence} writes ${writes}`)
                    const receipt = incoming.commit(...args)
                    const applied = Promise.resolve(receipt)
                    receipts.push(applied)
                    void applied.then(
                      () => {
                        events.push(`source commit ${sequence} applied`)
                        completions.push({ event: `applied`, writes })
                        if (writes > 0) noteDelivery(`applied`, sequence)
                      },
                      (error: unknown) => {
                        events.push(
                          `source commit ${sequence} rejected: ${String(error)}`,
                        )
                        completions.push({ event: `rejected`, writes })
                        if (writes > 0) noteDelivery(`rejected`, sequence)
                      },
                    )
                    return receipt
                  },
                })
              },
            },
            persistence,
          }),
        ),
      )
      let collectionClosed = false
      const closeCollection = async () => {
        if (collectionClosed) return
        collectionClosed = true
        await collection.cleanup()
      }
      cleanup.unshift(closeCollection)
      const hydrate = () => {
        if (history.seed !== `none`) {
          client.hydrate({
            collections: [
              {
                collectionId: `items`,
                rows: [{ key: 1, value: authored.seed }],
              },
            ],
          })
          events.push(`seed supplied`)
        }
      }
      if (seedBeforeRestore) hydrate()
      const loading = collection.preload()
      void loading.catch(() => undefined)
      const settled = async () => {
        await atCheckpoint(
          Promise.allSettled(receipts),
          `seed continuation source receipts`,
        )
        await nextTask()
      }
      const close = async () => {
        await closeCollection()
        closeHttp()
        await closeCoordinator()
        await closeDatabase()
      }
      return {
        collection,
        http,
        loading,
        settled,
        nextDelivery,
        ready: async () => {
          const outcome = await atCheckpoint(
            providerReady.promise,
            `actual seed provider markReady or failure`,
          )
          if (outcome.kind === `failed`) throw outcome.error
        },
        persistence,
        hydrate,
        close,
        source: () => {
          if (!controls)
            throw new Error(`seed continuation source did not start`)
          return controls
        },
        events,
        completions,
      }
    }
    const baseline = await open(false)
    const initialRequest = await atSetupCheckpoint(
      baseline.http.take(),
      `seed baseline SDK request`,
    )
    const baselineDelivered = baseline.nextDelivery(
      `seed baseline source applied or failed`,
    )
    initialRequest.respond(
      Response.json([message(`insert`, authored.initial), complete(10)], {
        headers: headers(`seed-shape`, 10),
      }),
    )
    await baseline.ready()
    await baselineDelivered
    await atCheckpoint(baseline.loading, `seed baseline Collection ready`)
    await baseline.settled()
    await baseline.close()

    const current = await open(history.timing === `before-restore`)
    const resumed = await atCheckpoint(
      current.http.take(),
      `seed resumed SDK request`,
    )
    if (
      resumed.url.searchParams.get(`offset`) !== `10_0` ||
      resumed.url.searchParams.get(`handle`) !== `seed-shape`
    )
      throw new Error(
        `seed receiver did not resume its real baseline: ${resumed.url.href}`,
      )
    const resumedDelivered = current.nextDelivery(
      `seed resumed source applied or failed`,
    )
    resumed.respond(
      Response.json([complete(10)], { headers: headers(`seed-shape`, 10) }),
    )
    await current.ready()
    await resumedDelivered
    await atCheckpoint(current.loading, `seed resumed Collection ready`)
    current.events.push(`SDK startup ready`)
    await current.settled()
    const pending = await atCheckpoint(
      current.http.take(),
      `seed continuation HTTP poll`,
    )
    const restore =
      current.source().metadata?.persistence?.resumeSnapshot.readSourceProgress
    if (!restore)
      throw new Error(`seed receiver has no real source-progress restore`)
    current.events.push(`restore started`)
    const predecessor = await restore(`electric:source-progress`, true)
    current.events.push(`restore completed`)
    if (history.timing === `after-startup`) current.hydrate()
    const before = {
      ...predecessor,
      token: normalize(predecessor.token),
      row: row(current.collection.get(1)),
    }
    const continuation = predecessor.compatible
      ? (`partial` as const)
      : (`replacement` as const)
    const successorDelivered = current.nextDelivery(
      `seed successor source applied or failed`,
    )
    const completionStart = current.completions.length
    current.events.push(`authored successor response supplied`)
    if (continuation === `partial`) {
      pending.respond(
        Response.json(
          [message(`update`, { id: 1, b: authored.complete.b }), complete(20)],
          { headers: headers(`seed-shape`, 20) },
        ),
      )
    } else {
      pending.respond(
        Response.json([{ headers: { control: `must-refetch` } }], {
          status: 409,
          headers: { 'electric-handle': `seed-replacement` },
        }),
      )
      const replacement = await atCheckpoint(
        current.http.take(),
        `seed authoritative replacement request`,
      )
      replacement.respond(
        Response.json([message(`insert`, authored.complete), complete(20)], {
          headers: headers(`seed-replacement`, 20),
        }),
      )
    }
    await successorDelivered
    await current.settled()
    const sourceCompletion = current.completions.slice(completionStart)
    const durable = await current.persistence.adapter.loadResumeSnapshot({
      kind: `eager`,
      collectionId: `items`,
    })
    const rawToken = durable.collectionMetadata.find(
      ({ key }) => key === `electric:source-progress`,
    )?.value
    // Keep exact wire identities as diagnostics. Determinism compares authored
    // relations, so alpha-rename only exact fixture tokens and its table name.
    // A different or unknown token/table is preserved and remains observable.
    console.info(
      `Electric seed raw receiving boundary ${JSON.stringify({
        rawPredecessor: predecessor.token,
        rawSuccessor: rawToken,
        authoredPredecessor: token(`seed-shape`, 10),
        authoredSuccessor: token(
          continuation === `replacement` ? `seed-replacement` : `seed-shape`,
          20,
        ),
        resumedRequest: resumed.url.href,
      })}`,
    )
    const request = new URL(resumed.url)
    if (
      request.searchParams.getAll(`table`).length === 1 &&
      request.searchParams.get(`table`) === databaseId
    )
      request.searchParams.set(`table`, `authored-table`)
    return {
      cleanupErrors: [] as ReadonlyArray<string>,
      sourceCompletion,
      continuation,
      before,
      after: {
        token: normalize(
          typeof rawToken === `string` ? rawToken : undefined,
          continuation === `replacement`,
        ),
        compatible: durable.sourceProgressCompatible,
        rows: durable.rows.map(({ value }) =>
          row(value as SeedContinuationObservedRow)!,
        ),
        publicRow: row(current.collection.get(1)),
      },
      receiving: {
        predecessor: normalize(predecessor.token),
        successor: normalize(
          typeof rawToken === `string` ? rawToken : undefined,
          continuation === `replacement`,
        ),
        authoredPredecessor: authored.previous,
        authoredSuccessor: authored.next,
        resumedRequest: request.href,
        baselineEvents: baseline.events,
        events: current.events,
      },
    }
  }, cleanup)
}
