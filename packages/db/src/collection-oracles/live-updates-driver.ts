/**
 * The production driver of `liveUpdatesOracle`. It keeps the adapter's eager
 * Users observed, builds the history's filtered live query over the eager or
 * on-demand Users with the public query API, awaits `preload()`, and
 * subscribes to its changes with the initial state, recording every callback:
 * its events and the query's rows when it ran. It then performs each write
 * through the consumer's `mutations` and records the settled rows: it polls
 * until the rows are the model's rows and the callbacks so far rebuild them,
 * or a timeout passes, since no public receipt shows that a remote write has
 * reached the collection. Finally it unsubscribes, deletes the owned Users
 * that remain, and writes a probe: a copy, under a new id, of a row the
 * query holds, which the filters therefore select. It inserts the probe,
 * waits until the query holds it, deletes it, and records how many callbacks
 * ran after `unsubscribe()`, so law (c) always meets a write it could report.
 * Every owned row is deleted before the driver returns, and a removal that
 * the eager or the on-demand collection never shows is recorded as
 * `cleanup error`: the on-demand collection reads its own stream, and the
 * next history may read it through a subset that an earlier load already
 * covers (owned-delivery.ts). Such a
 * row stays in the consumer's backend, so every later history of that
 * consumer records an `error` that names it and writes nothing, instead of
 * running on a fixture that is no longer the captured one. A production
 * error is recorded as `error`. Both live queries that the driver owns are
 * kept from garbage collection until it cleans them up, since a history's
 * waits can outlast the default `gcTime`. The driver imports nothing from
 * the oracle framework, so the WebView witness runs it too.
 */
import { createLiveQueryCollection, eq } from '../index.js'
import { encodeRow, expressionOf } from './predicates-driver.js'
import {
  expectedPredicateRows,
  tableFields,
} from './predicates-model-oracle.js'
import {
  liveRowsAt,
  ownedUser,
  replayCallbacks,
  resolveWrites,
  settledCheckpoint,
  sortedRows,
  updatedUser,
} from './live-updates-model-oracle.js'
import { ownedId } from './owned-ids.js'
import { untilDropped } from './owned-delivery.js'
import { sameValue } from './pagination-model-oracle.js'
import type { Collection } from '../collection/index.js'
import type { Row } from './predicates-driver.js'
import type {
  LiveCallback,
  LiveUpdatesHistory,
} from './live-updates-model-oracle.js'
import type { EncodedRow } from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

export const encodeUser = (row: object): EncodedRow => encodeRow(`users`, row)

async function until(
  condition: () => boolean,
  timeoutMs = 10_000,
): Promise<boolean> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

/**
 * Delete an owned User and wait until the eager and the on-demand collection
 * drop it: the on-demand one reads its own stream, and the next history may
 * read it through a subset that an earlier load already covers.
 */
async function removeOwned(
  config: Awaited<ReturnType<GetCollectionOracleConfig>>,
  id: string,
): Promise<void> {
  await config.mutations.deleteUser(id)
  if (!(await until(() => !config.collections.eager.users.has(id))))
    throw new Error(`an owned User was never removed from the eager collection`)
  const onDemand = config.collections.onDemand.users as unknown as Collection<
    Record<string, unknown>
  >
  if (!(await untilDropped(onDemand, [id])))
    throw new Error(
      `an owned User was never removed from the on-demand collection`,
    )
}

/** The schema fields of a public row, as a User the driver can insert. */
function userFields(row: object, id: string): Record<string, unknown> {
  const source = row as Record<string, unknown>
  return {
    ...Object.fromEntries(
      tableFields.users.map((field) => [field, structuredClone(source[field])]),
    ),
    id,
  }
}

/** A driver seam for the oracle's own calibration: never unsubscribe. */
export interface LiveUpdatesDriverOptions {
  keepSubscription?: boolean
}

/** The ids of the history's inserts, derived from the history. */
export const liveOwnedIds = (history: LiveUpdatesHistory) =>
  resolveWrites(history).flatMap((write) =>
    write.kind === `insert` ? [ownedId(history, `user ${write.owned}`)] : [],
  )

/** The owned User ids that a failed cleanup left in each consumer's backend. */
const residualUsers = new WeakMap<GetCollectionOracleConfig, Set<string>>()

export async function observeLiveUpdates(
  getConfig: GetCollectionOracleConfig,
  history: LiveUpdatesHistory,
  observe: (checkpoint: string, value: unknown) => void,
  { keepSubscription = false }: LiveUpdatesDriverOptions = {},
): Promise<void> {
  const residual = residualUsers.get(getConfig)
  if (residual !== undefined) {
    observe(
      `error`,
      `an earlier history could not delete the owned Users ${[...residual].join(`, `)}, so the backend no longer holds the captured fixture`,
    )
    return
  }
  const config = await getConfig()
  const fixtureUsers = config.fixture().users.map(encodeUser)
  observe(`fixture`, fixtureUsers)
  const ids = liveOwnedIds(history)
  observe(`owned ids`, ids)
  const { eager } = config.collections
  const source = config.collections[history.mode]
    .users as unknown as Collection<Record<string, unknown>>
  const callbacks: Array<LiveCallback> = []
  // Owned rows the backend may hold, kept until their deletion succeeds.
  const live = new Map<number | `probe`, { id: string }>()
  const releases: Array<() => Promise<void> | void> = []
  try {
    // Eager mode can pause at zero subscribers: keep it observed while the
    // owned rows arrive and leave. `backing` never has a subscriber, and the
    // filtered query has none after unsubscribe(), so GC must not end
    // either one: only its release below does.
    const backing = createLiveQueryCollection({
      query: (q) => q.from({ user: eager.users }),
      gcTime: Infinity,
    })
    releases.push(() => backing.cleanup())
    await backing.preload()
    const query = createLiveQueryCollection({
      query: (q) => {
        let builder = q.from({ user: source })
        for (const predicate of history.wheres)
          builder = builder.where(({ user }) =>
            expressionOf(predicate, user as unknown as Row, fixtureUsers),
          )
        return builder
      },
      gcTime: Infinity,
    })
    releases.push(() => query.cleanup())
    await query.preload()
    const rows = () =>
      [...query.values()].map((row) => encodeUser(row as object))
    const subscription = query.subscribeChanges(
      (changes) => {
        callbacks.push({
          events: changes.map((change) => ({
            type: change.type,
            key: change.key,
            value: encodeUser(change.value as object),
            ...(change.previousValue === undefined
              ? {}
              : { previousValue: encodeUser(change.previousValue as object) }),
          })),
          rows: rows(),
        })
      },
      { includeInitialState: true },
    )
    let subscribed = true
    releases.push(() => {
      if (subscribed) subscription.unsubscribe()
    })
    const settle = async (step: number) => {
      const owed = sortedRows(
        liveRowsAt(history, fixtureUsers, ids, step, encodeUser),
      )
      await until(() => {
        const replayed = replayCallbacks(callbacks, sameValue)
        return (
          sameValue(sortedRows(rows()), owed) &&
          `rows` in replayed &&
          sameValue(sortedRows(replayed.rows), owed)
        )
      })
      observe(settledCheckpoint(step), {
        rows: rows(),
        callbacks: callbacks.length,
      })
    }
    await settle(0)
    for (const [index, write] of resolveWrites(history).entries()) {
      if (write.kind === `insert`) {
        const row = ownedUser(ids[write.owned]!, write.values)
        live.set(write.owned, row)
        await config.mutations.insertUser(structuredClone(row))
      } else if (write.kind === `update`) {
        const row = live.get(write.owned) as ReturnType<typeof ownedUser>
        const changes = updatedUser(row, write.values)
        live.set(write.owned, { ...row, ...changes })
        // An update that names no field changes nothing, so no backend write
        // stands for it (a SQL backend has no UPDATE with an empty SET).
        if (Object.keys(changes).length > 0)
          await config.mutations.updateUser(row.id, structuredClone(changes))
      } else if (write.kind === `delete`) {
        const row = live.get(write.owned)!
        await config.mutations.deleteUser(row.id)
        live.delete(write.owned)
      }
      const written = history.writes[index]!
      if (
        (write.kind === `update` || write.kind === `delete`) &&
        written.kind !== `insert` &&
        written.loadAfter === true
      ) {
        // Once the eager collection shows the write, the backend's change
        // feed carries it, and the other collections may not have it yet.
        // Then, in the same turn, load another subset of the same
        // collection: on demand, a load that no earlier load covers. No row
        // has this id.
        const id = ids[write.owned]!
        const shown = live.get(write.owned)
        const shows = () => {
          const row = eager.users.get(id as never) as object | undefined
          return shown === undefined
            ? row === undefined
            : row !== undefined && sameValue(encodeUser(row), encodeUser(shown))
        }
        const load = () => {
          const other = createLiveQueryCollection({
            query: (q) =>
              q
                .from({ user: source })
                .where(({ user }) =>
                  eq(
                    (user as unknown as Row).id!,
                    ownedId(history, `load ${index}`),
                  ),
                ),
            gcTime: Infinity,
          })
          releases.push(() => other.cleanup())
          return other.preload()
        }
        await new Promise<void>((resolve, reject) => {
          const start = () => {
            watch.unsubscribe()
            clearTimeout(timer)
            load().then(resolve, reject)
          }
          // A write the eager collection never shows is judged at settle.
          const timer = setTimeout(start, 10_000)
          const watch = eager.users.subscribeChanges(() => {
            if (shows()) start()
          })
          if (shows()) start()
        })
      }
      await settle(index + 1)
    }
    subscribed = keepSubscription
    if (!keepSubscription) subscription.unsubscribe()
    const unsubscribedAt = callbacks.length
    // Writes after unsubscribe(): the owned Users that remain leave, then a
    // probe that the filters select arrives and leaves.
    for (const [owned, row] of [...live]) {
      await removeOwned(config, row.id)
      live.delete(owned)
    }
    const template = [...query.values()][0] as object | undefined
    let probe: EncodedRow | null = null
    if (template !== undefined) {
      const row = userFields(template, ownedId(history, `probe`))
      const selected =
        expectedPredicateRows(
          { table: `users`, wheres: history.wheres, order: null },
          [encodeUser(row)],
        ).length === 1
      if (selected) {
        live.set(`probe`, { id: row.id as string })
        await config.mutations.insertUser(structuredClone(row) as never)
        const reached = await until(() => query.has(row.id as never))
        await removeOwned(config, row.id as string)
        live.delete(`probe`)
        await until(() => !query.has(row.id as never))
        if (reached) probe = encodeUser(row)
      }
    }
    observe(`probe after unsubscribe`, probe)
    observe(`callbacks after unsubscribe`, callbacks.length - unsubscribedAt)
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  } finally {
    // Owned Users still in the backend leave while the query observes them.
    for (const row of live.values()) {
      try {
        await removeOwned(config, row.id)
      } catch (error) {
        residualUsers.set(
          getConfig,
          (residualUsers.get(getConfig) ?? new Set()).add(row.id),
        )
        observe(
          `cleanup error`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    observe(`callbacks`, callbacks)
    for (const release of releases.reverse()) {
      try {
        await release()
      } catch (error) {
        observe(
          `cleanup error`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
}
