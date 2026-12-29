/**
 * # Live queries recover after a Query Collection's failed first load
 *
 * This oracle owns recovery after an eager Query Collection's first load
 * fails. It checks promise settlement, Collection status and each live query's
 * rows and status after preload and retry. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * first.preload() // → every live query shows 'error' and no rows when the first fetch fails
 * items.reload()  // → every live query shows 'ready' and item 1 when the retry succeeds
 * first.reload()  // → every reader recovers, including a query over the filtered peer
 * ```
 *
 * Why does retrying one live query also recover its peers? They share the
 * source Collection. For every live query that failed its first load because
 * the source failed its own, the query reloads itself when the source's
 * reload commits. The same rule applies to a query over a peer (RULES R9,
 * TLA+ NewQ, decision F1 (b), ARCHITECTURE law 16). The core model lives in
 * packages/db/tests/source-health-oracle.test.ts.
 *
 * This is the receiving path of #2482: Query Collection's eager sync run
 * fails its first load when its `queryFn` throws with `retry: false`, and
 * its reload fetches again. The core oracle drives a controlled adapter;
 * this one drives `queryCollectionOptions` over a real `QueryClient`.
 *
 * The history grammar is a finite product, run whole: who retries (the
 * Collection, or the first live query), whether a second, filtered live
 * query reads the Collection, and whether a third live query reads that
 * second one. The `queryFn` throws on its first call and returns one active
 * item after that.
 *
 * The model: once the preloads settle, the Collection and every live query
 * show `error` with no rows, after one fetch. The successful reload must
 * fulfill (R7) even if every reader already shows `ready` with item 1.
 *
 * Limits: the oracle does not judge the number of fetches after the retry.
 * A live query's own reload unsubscribes from the Collection before its new
 * run subscribes again, and with no other reader Query Collection refetches
 * when its observer mounts again. The history uses one eager Query
 * Collection with one Query. An on-demand Query Collection marks ready
 * inside `sync()` and never fails its first load; a failed fetch there is a
 * request error of the live query, which this law does not cover. The core
 * on-demand recovery grammar covers an on-demand source that does fail its
 * first load.
 */
import { describe, vi } from 'vitest'
import { QueryClient } from '@tanstack/query-core'
import { createCollection, createLiveQueryCollection, eq } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { queryCollectionOptions } from '../src/query'

type Item = { id: string; active: boolean }
type RecoveryHistory = {
  via: `collection` | `live query`
  peer: boolean
  nested: boolean
}
type RecoveryView = {
  collection: string
  queries: Array<{ status: string; rows: Array<string> }>
}
type RecoveryExpected = {
  failed: RecoveryView & { fetches: number; preloadsSettled: boolean }
  recovered: RecoveryView & { reload: `fulfilled` }
}

const histories: ReadonlyArray<RecoveryHistory> = (
  [`collection`, `live query`] as const
).flatMap((via) =>
  [false, true].flatMap((peer) =>
    [false, true]
      .filter((nested) => peer || !nested)
      .map((nested) => ({ via, peer, nested })),
  ),
)
const states = [
  `the Collection's reload recovers every live query`,
  `a live query's reload recovers its peers`,
  `a live query over a live query recovers`,
] as const

// The live queries a history reads: the first over the Collection, then
// its filtered peer, then a query over that peer.
function expectedRecovery(history: RecoveryHistory): RecoveryExpected {
  const count = 1 + Number(history.peer) + Number(history.nested)
  const each = <T>(value: T) => Array.from({ length: count }, () => value)
  return {
    failed: {
      collection: `error`,
      queries: each({ status: `error`, rows: [] }),
      fetches: 1,
      preloadsSettled: true,
    },
    recovered: {
      collection: `ready`,
      queries: each({ status: `ready`, rows: [`1`] }),
      reload: `fulfilled`,
    },
  }
}

// A Collection can reach its expected status while the caller still waits.
// Bound each wait inside the driver so even a pending step reaches cleanup.
function settlement(step: Promise<unknown>) {
  const outcome = step.then(
    () => `fulfilled` as const,
    () => `rejected` as const,
  )
  return vi
    .waitFor(() => outcome, { timeout: 250 })
    .catch(() => `pending` as const)
}

async function runRecovery(
  history: RecoveryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let fetches = 0
  const items = createCollection(
    queryCollectionOptions({
      id: `recovery-${Math.random().toString(36).slice(2)}`,
      queryKey: [`recovery`, Math.random()],
      queryClient: new QueryClient(),
      retry: false,
      getKey: (item: Item) => item.id,
      queryFn: (): Promise<Array<Item>> => {
        fetches++
        if (fetches === 1) return Promise.reject(new Error(`network error`))
        return Promise.resolve([{ id: `1`, active: true }])
      },
    }),
  )
  const first = createLiveQueryCollection((q) => q.from({ item: items }))
  const queries: Array<typeof first> = [first]
  if (history.peer) {
    const peer = createLiveQueryCollection((q) =>
      q.from({ item: items }).where(({ item }) => eq(item.active, true)),
    )
    queries.push(peer)
    if (history.nested)
      queries.push(createLiveQueryCollection((q) => q.from({ item: peer })))
  }
  const view = (): RecoveryView => ({
    collection: items.status,
    queries: queries.map((query) => ({
      status: query.status,
      rows: query.toArray.map((row) => (row as Item).id),
    })),
  })
  // A checkpoint waits until every live query shows the status the law owes
  // there, or a quarter second, and then observes whatever production shows.
  const waitForStatus = (status: string) =>
    vi
      .waitFor(
        () => {
          if (queries.some((query) => query.status !== status))
            throw new Error(`not settled`)
        },
        { timeout: 250, interval: 5 },
      )
      .catch(() => {})
  const consoleError = console.error
  console.error = () => {}
  try {
    for (const query of queries) query.subscribeChanges(() => {})
    const preloads = await settlement(
      Promise.allSettled(queries.map((query) => query.preload())),
    )
    await waitForStatus(`error`)
    const preloadsSettled = preloads === `fulfilled`
    observe(`failed`, { ...view(), fetches, preloadsSettled })
    if (!preloadsSettled) return
    const reload = await settlement(
      history.via === `collection` ? items.reload() : first.reload(),
    )
    await waitForStatus(`ready`)
    const recovered = view()
    if (
      reload === `fulfilled` &&
      recovered.queries.every(({ status }) => status === `ready`)
    ) {
      if (history.via === `collection`)
        observe(`reach`, `the Collection's reload recovers every live query`)
      else if (history.peer)
        observe(`reach`, `a live query's reload recovers its peers`)
      if (history.nested)
        observe(`reach`, `a live query over a live query recovers`)
    }
    observe(`recovered`, { ...recovered, reload })
  } finally {
    console.error = consoleError
    for (const query of queries.reverse()) await query.cleanup()
    await items.cleanup()
  }
}

describe(`Query Collection live query recovery oracle`, () => {
  oracleProperty<RecoveryHistory, RecoveryExpected>({
    id: `query-db.live-query-source-recovery`,
    law: {
      statement: `Every live query over a Query Collection whose first load failed recovers when the Collection's reload or one live query's reload succeeds, also through a nested live query.`,
      authority: `RULES R7, R9 and the TLA+ model's NewQ (decision F1 (b)), stated in packages/db/tests/source-health-oracle.test.ts and ARCHITECTURE law 16.`,
      limits: `An eager Query Collection with one Query and up to three live queries; the retry succeeds; fetch counts after the retry are not judged.`,
    },
    owns: [`src/query.ts#queryCollectionOptions`],
    histories: { enumerated: histories, states },
    label: ({ via, peer, nested }) =>
      `${via} retries${peer ? `, with a peer` : ``}${nested ? ` and a nested query` : ``}`,
    model: (history) => expectedRecovery(history),
    driver: (history, observe) => runRecovery(history, observe),
    check: (_history, observations, expected) => {
      const at = (checkpoint: string) =>
        observations.find((entry) => entry.checkpoint === checkpoint)?.value
      return (
        differs(
          `failed`,
          `a failed first load fails every live query over the Collection`,
          at(`failed`),
          expected.failed,
        ) ??
        differs(
          `recovered`,
          `every live query recovers with the Collection`,
          at(`recovered`),
          expected.recovered,
        ) ??
        pass
      )
    },
    calibrations: [
      {
        name: `ready rows cannot stand in for the caller's reload promise`,
        history: { enumerated: 3 },
        law: `every live query recovers with the Collection`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `recovered`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as RecoveryView),
                    reload: `pending`,
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
