/**
 * This oracle owns the check that callers of one reusable DbClient live-query
 * result declare the same local `getKey` and `schema`, at every public
 * admission path, checked on the call's throw or rejection, dehydration, the
 * observer's rows, and the source's subscribers. It owns
 * `prepareLiveQueryValue` and `resolveLiveQueryValue`.
 *
 * ```ts
 * client.preloadLiveQuery({ query, getKey: otherKey })     // → throws naming getKey or schema, when a caller of the same query and queryKey declared another reference
 * observer.preload()                                       // → rejects for that conflict, before a held source delivers
 * observer.subscribe(listener)                             // → throws for that conflict, and the source gains no subscriber
 * observer.getServerSnapshot()                             // → throws for that conflict
 * client.preloadLiveQuery({ query, getKey, queryKey: k2 }) // → accepted: a distinct queryKey permits other declarations
 * ```
 *
 * Reusable local declarations must be checked at every public admission path,
 * before a result is returned and before a rejected caller retains resources.
 * The shared declaration model judges two attempts, then a compatible original
 * caller and a later source update. Transport replacement must preserve local
 * claims. It cannot serialize or invent server function references.
 *
 * The finite grammar crosses independent reference/presence pairs, query keys,
 * held/settled first delivery, first registration by explicit preload, observer
 * preload or server read, and preload, observer preload, subscribe, SSR read,
 * and hydration replacement. The held driver withholds writes, not just a
 * returned Promise; request start and unresolved preload are checked explicitly.
 * Public admission, dehydration rows, observer delivery, and subscriber ownership
 * are the observation cuts. React supplies client/server receiving paths using
 * the same judgment. Failure/consumption retirement is a separate lifecycle grammar.
 */
import { afterAll, expect, vi } from 'vitest'
import {
  DbClient,
  Query,
  collectionOptions,
  createLiveQueryObserver,
  getLiveQueryHash,
  resolveLiveQueryValue,
} from '../src'
import { oracleProperty } from './oracle-property'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter'
import { withOracleCleanup } from './utils'
import {
  cacheOptionDeclarations,
  cacheOptionHistories,
  cacheOptionReach,
  cacheOptionReachStates,
  checkCacheOptionAdmission,
  checkCacheOptionPromise,
  checkCacheOptionPublications,
  checkCacheOptionRows,
  conflictingCacheOptions,
} from './live-query-cache-options-oracle'
import type { Verdict } from './oracle-property'
import type { CacheRow } from './live-query-cache-options-oracle'

const claimants = [`preload`, `observer-preload`, `server-read`] as const
const paths = [
  `preload`,
  `observer-preload`,
  `subscribe`,
  `server-read`,
  `hydrate-preload`,
] as const
const reaches = Object.fromEntries(
  claimants.flatMap((claimant) =>
    paths.map((path) => [
      `${claimant}/${path}`,
      new Map<string, number>(
        [
          `first-registration`,
          `admission`,
          `retry`,
          `original-reuse`,
          `source-update`,
          `held-delivery`,
          ...cacheOptionReachStates,
        ].map((state) => [state, 0] as const),
      ),
    ]),
  ),
)
const executedRoutes = new Set<string>()
afterAll(() => {
  // A calibration-only selector runs no history grammar. Every selected route
  // still owes all of its declared states, including those it failed to reach.
  for (const [route, reach] of Object.entries(reaches))
    if (executedRoutes.has(route))
      for (const [state, count] of reach)
        if (count === 0)
          throw new Error(`${route}: enumeration did not reach ${state}`)
  if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
    console.info(
      `cache option reach`,
      Object.fromEntries(
        Object.entries(reaches).map(([path, reach]) => [
          path,
          Object.fromEntries(reach),
        ]),
      ),
    )
})

// This is the same exhaustive finite language. Native registration owns
// execution and judgment transport; the existing per-route reach gate below
// still counts actual entries across the complete enumeration.
const cacheOptionsHistories = cacheOptionHistories.flatMap((history) =>
  [false, true].flatMap((held) =>
    claimants.flatMap((claimant) =>
      paths.map((path) => ({ history, held, path, claimant })),
    ),
  ),
)
type CacheOptionsCase = (typeof cacheOptionsHistories)[number]
async function runCacheOptionsHistory(
  scenario: CacheOptionsCase,
  reach: { reach: (state: string) => void },
): Promise<void> {
  const { history, held, path, claimant } = scenario

  const client = new DbClient()
  let starts = 0
  let delivered = false
  let publish: ((rows: Array<CacheRow>) => void) | undefined
  let deliver = () => {}
  const initialRows = [
    { id: `one`, label: `before` },
    { id: `two`, label: `peer` },
  ]
  const source = client.collection(
    collectionOptions(`cache-option-source`, () => ({
      getKey: (row: CacheRow) => row.id,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          starts++
          publish = (rows) => {
            begin()
            for (const value of rows)
              write({
                type: source.has(value.id) ? `update` : `insert`,
                value: { ...value },
              })
            commit()
          }
          deliver = () => {
            if (delivered) return
            delivered = true
            publish!(initialRows)
            markReady()
          }
          if (!held) deliver()
        },
      },
    })),
  )
  const query = new Query().from({ row: source })
  const [firstOptions, secondOptions] = cacheOptionDeclarations(history)
  // Schema refs test the JavaScript configuration boundary. Public schema
  // declarations are checked separately; this identity schema claims no transform.
  const first = {
    query,
    getKey: firstOptions!.getKey,
    queryKey: firstOptions!.queryKey,
  }
  const second = {
    query,
    getKey: secondOptions!.getKey,
    queryKey: secondOptions!.queryKey,
  }
  Object.assign(first, { schema: firstOptions!.schema })
  Object.assign(second, { schema: secondOptions!.schema })

  const views: Array<NonNullable<ReturnType<typeof resolveLiveQueryValue>>> = []
  const observers: Array<ReturnType<typeof createLiveQueryObserver>> = []
  const subscriptions: Array<() => void> = []
  const pending: Array<Promise<void>> = []
  const accepted: Array<Promise<void>> = []
  const track = (promise: Promise<void>, compatible = true) => {
    pending.push(promise)
    if (compatible) accepted.push(promise)
    void promise.catch(() => {})
    return promise
  }
  const stream = () =>
    client
      .dehydrate({ shouldDehydrateLiveQuery: () => true })
      .liveQueries!.find(
        (entry) => entry.queryHash === getLiveQueryHash(first, first.queryKey),
      )!
  await withOracleCleanup(async () => {
    oracleAssertion(`runCacheOptionsHistory:197`, () =>
      expect(
        client.dehydrate().liveQueries ?? [],
        `no prior query result`,
      ).toEqual([]),
    )
    let settled = false
    let initial: Promise<void>
    if (claimant === `preload`) initial = track(client.preloadLiveQuery(first))
    else {
      // Source-only preload supplies SSR's permitted local rows/readiness,
      // without registering a reusable live-query result. No transport seed
      // or explicit query preload is allowed to make the claim for this path.
      if (claimant === `server-read`) {
        const sourceLoad = track(source.preload())
        if (!held) await sourceLoad
      } else client._setSsrStreamingEnabled(true)
      const view = resolveLiveQueryValue(first)!
      views.push(view)
      const firstObserver = createLiveQueryObserver(view, {
        client,
        queryHash: getLiveQueryHash(first, first.queryKey),
      })
      observers.push(firstObserver)
      if (claimant === `server-read`) {
        vi.stubGlobal(`window`, undefined)
        const snapshot = firstObserver.getServerSnapshot()
        oracleAssertion(`checkCacheOptionRows:222`, () =>
          checkCacheOptionRows(
            Array.from(snapshot.state ?? [], ([key, value]) => ({
              key,
              value,
            })),
            held ? [] : initialRows,
            history.getKey[0],
          ),
        )
        vi.unstubAllGlobals()
        initial = track(view.preload())
      } else initial = track(firstObserver.preload())
    }
    oracleAssertion(`runCacheOptionsHistory:231`, () =>
      expect(
        stream(),
        `first caller registered without borrowed transport`,
      ).toBeDefined(),
    )
    reach.reach(`first-registration`)
    void initial.then(() => {
      settled = true
    })
    oracleAssertion(`runCacheOptionsHistory:239`, () => expect(starts).toBe(1))
    if (held) {
      await Promise.resolve()
      oracleAssertion(`runCacheOptionsHistory:242`, () =>
        expect(delivered).toBe(false),
      )
      oracleAssertion(`runCacheOptionsHistory:243`, () =>
        expect(settled).toBe(false),
      )
      reach.reach(`held-delivery`)
    } else await initial
    if (path === `hydrate-preload`) {
      const prior = stream()
      client.hydrate({
        collections: [],
        liveQueries: [{ ...prior, dehydratedAt: prior.dehydratedAt + 1 }],
      })
      oracleAssertion(`runCacheOptionsHistory:252`, () =>
        expect(stream().dehydratedAt).toBe(prior.dehydratedAt + 1),
      )
    }
    const subscriberCount = source.subscriberCount
    let observer: ReturnType<typeof createLiveQueryObserver> | undefined
    if (path !== `preload` && path !== `hydrate-preload`) {
      const view = resolveLiveQueryValue(second)!
      views.push(view)
      observer = createLiveQueryObserver(view, {
        client,
        queryHash: getLiveQueryHash(second, second.queryKey),
      })
      observers.push(observer)
    }
    let rejectedCallbacks = 0
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const state of cacheOptionReach(history)) reach.reach(state)
      if (path === `observer-preload`) {
        const result = track(
          observer!.preload(),
          !conflictingCacheOptions(history),
        )
        if (conflictingCacheOptions(history))
          await oracleAssertion(`checkCacheOptionPromise:274`, () =>
            checkCacheOptionPromise(result, history, { deliveryHeld: held }),
          )
      } else {
        oracleAssertion(`checkCacheOptionAdmission:276`, () =>
          checkCacheOptionAdmission(() => {
            if (path === `preload` || path === `hydrate-preload`)
              track(client.preloadLiveQuery(second))
            else if (path === `subscribe`)
              subscriptions.push(
                observer!.subscribe(() => {
                  if (conflictingCacheOptions(history)) rejectedCallbacks++
                }),
              )
            else {
              vi.stubGlobal(`window`, undefined)
              const snapshot = observer!.getServerSnapshot()
              // SSR captures its initial view. Held writes are absent at this
              // read; later delivery must not rewrite the captured server view.
              if (!conflictingCacheOptions(history))
                checkCacheOptionRows(
                  Array.from(snapshot.state ?? [], ([key, value]) => ({
                    key,
                    value,
                  })),
                  held ? [] : initialRows,
                  history.getKey[1],
                )
            }
          }, history),
        )
      }
      reach.reach(attempt === 0 ? `admission` : `retry`)
    }
    if (conflictingCacheOptions(history))
      oracleAssertion(`runCacheOptionsHistory:305`, () =>
        expect(source.subscriberCount).toBe(subscriberCount),
      )
    track(client.preloadLiveQuery(first))
    reach.reach(`original-reuse`)
    deliver()
    await initial
    for (const promise of accepted) await promise
    if (!conflictingCacheOptions(history) && path !== `server-read`) {
      if (observer) {
        await observer.preload()
        // SSR's earlier loading capture remains this observer's initial view
        // until attachment (SSR guide: Prepare every server snapshot). The row
        // comparison is a live-handoff cut, so commit that receiving demand.
        subscriptions.push(observer.subscribe(() => {}))
        await Promise.resolve() // committed hydration handoff
        oracleAssertion(`checkCacheOptionRows:319`, () =>
          checkCacheOptionRows(
            Array.from(observer.getSnapshot().state!, ([key, value]) => ({
              key,
              value,
            })),
            initialRows,
            history.getKey[1],
          ),
        )
      } else {
        const result = client
          .dehydrate()
          .liveQueries!.find(
            (entry) =>
              entry.queryHash === getLiveQueryHash(second, second.queryKey),
          )!
        oracleAssertion(`checkCacheOptionRows:334`, () =>
          checkCacheOptionRows(
            result.snapshot!.rows,
            initialRows,
            history.getKey[1],
          ),
        )
      }
    }
    // A compatible observer reads the original declaration after rejection.
    // Compare its next public delivery as well as a later synchronous read.
    vi.unstubAllGlobals()
    const originalView = resolveLiveQueryValue(first)!
    views.push(originalView)
    const originalObserver = createLiveQueryObserver(originalView, {
      client,
      queryHash: getLiveQueryHash(first, first.queryKey),
    })
    observers.push(originalObserver)
    const deliveries: Array<Array<{ key: unknown; value: unknown }>> = []
    subscriptions.push(
      originalObserver.subscribe(() => {
        deliveries.push(
          Array.from(originalObserver.getSnapshot().state!, ([key, value]) => ({
            key,
            value,
          })),
        )
      }),
    )
    await originalObserver.preload()
    oracleAssertion(`checkCacheOptionRows:363`, () =>
      checkCacheOptionRows(
        Array.from(originalObserver.getSnapshot().state!, ([key, value]) => ({
          key,
          value,
        })),
        initialRows,
        history.getKey[0],
      ),
    )
    const updated = [{ id: `one`, label: `after` }, initialRows[1]!]
    deliveries.length = 0
    publish!(updated)
    const snapshot = originalObserver.getSnapshot()
    oracleAssertion(`checkCacheOptionRows:375`, () =>
      checkCacheOptionRows(
        Array.from(snapshot.state!, ([key, value]) => ({ key, value })),
        updated,
        history.getKey[0],
      ),
    )
    oracleAssertion(`checkCacheOptionPublications:380`, () =>
      checkCacheOptionPublications(deliveries, updated, history.getKey[0]),
    )
    oracleAssertion(`runCacheOptionsHistory:381`, () =>
      expect(
        rejectedCallbacks,
        `refused listeners receive no publication`,
      ).toBe(0),
    )
    reach.reach(`source-update`)
  }, [
    () => {
      vi.unstubAllGlobals()
      deliver()
    },
    () => Promise.allSettled(pending),
    () =>
      withOracleCleanup(() => {}, [
        ...subscriptions.map((unsubscribe) => () => unsubscribe()),
        ...observers.map((observer) => () => observer.dispose()),
        ...views.map((view) => () => view.cleanup({ dependents: true })),
        () => client.cleanup(),
      ]),
  ])
}
oracleProperty<CacheOptionsCase, Verdict>({
  id: `live-query.cache-option-admission`,
  law: {
    statement: `Independent callers must agree on reusable local getKey and schema declarations at every admission path, including retries and later original reuse.`,
    authority: `The maintainer same-identity conflict decision and shared cache-option declaration model.`,
    limits: `The unchanged finite reference/presence, key, held-delivery, claimant, and admission-path matrix; no schema transformation or arbitrary transport schedules.`,
  },
  // What this oracle owns: the gap report judges prepareLiveQueryValue and
  // resolveLiveQueryValue by this file's admission histories.
  owns: [
    `src/live-query-options.ts#prepareLiveQueryValue`,
    `src/live-query-options.ts#resolveLiveQueryValue`,
  ],
  histories: cacheOptionsHistories,
  model: recordedAssertionJudgment,
  driver: (scenario, observe) => {
    const route = `${scenario.claimant}/${scenario.path}`
    executedRoutes.add(route)
    const counts = reaches[route]!
    const entered = new Set<string>()
    return recordAssertionJudgment(
      `CacheOptions declarations`,
      scenario,
      observe,
      () =>
        runCacheOptionsHistory(scenario, {
          reach: (state) => {
            const count = counts.get(state)
            if (count === undefined)
              throw new Error(`undeclared ${route} reach ${state}`)
            if (entered.has(state)) return
            entered.add(state)
            counts.set(state, count + 1)
            observe(`reach`, state)
          },
        }),
    )
  },
  check: forwardAssertionJudgment,
})
