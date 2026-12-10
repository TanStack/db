/**
 * An autonomous refetch must keep its served ordered prefix whole or invalidate
 * loaded subsets (LoadSubsetFn, types.ts). A complete new head answer can exclude
 * a former head while a retained equality-tie Query still owns its old row.
 * That old row must not subsequently win the public ordered window.
 *
 * ```ts
 * queryClient.refetchQueries({ queryKey, exact: true }) // → a complete current prefix or an invalidation
 * markers.insert({ id: deletedHead }) // → the obsolete head stays outside the ordered window
 * ```
 *
 * These histories change only that head: they delete it above the freshly read
 * first-prefix endpoint. Every other provider row stays unchanged. The new
 * prefix therefore supplies the facts needed for this window judgment without
 * assuming that arbitrary stale peer Queries became globally fresh. The oracle
 * requires neither a particular report nor deletion of independent source rows.
 *
 * The receiving path is a real QueryClient.refetchQueries of one retained Query,
 * with cursor/offset transport, static/function keys, an optional optimistic
 * hold, and a marker admitted before or after revalidation. Numeric ranks stay
 * unique. Provider failures, rank changes, arbitrary partial-refetch schedules
 * and real server conformance remain outside this bounded owner extension.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import {
  expectedCoverage,
  expectedWindow,
  startRun,
} from './refetch-ordered-prefix-driver-oracle'
import { settle } from './refetch-ordered-prefix-support'
import type { Case, Item } from './refetch-ordered-prefix-driver-oracle'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

const retainedPrefixHistory = fc.record({
  firstId: fc.integer({ min: 0, max: 40 }),
  firstRank: fc.integer({ min: -5, max: 5 }),
  spacing: fc.integer({ min: 1, max: 4 }),
  skipped: fc.integer({ min: 2, max: 4 }),
  encoding: fc.constantFrom(`cursor` as const, `offset` as const),
  functionKey: fc.boolean(),
  held: fc.boolean(),
  markerTiming: fc.constantFrom(
    `before-refetch` as const,
    `after-refetch` as const,
  ),
})
type RetainedPrefixHistory =
  typeof retainedPrefixHistory extends fc.Arbitrary<infer History>
    ? History
    : never

const receivingRoutes = ([`cursor`, `offset`] as const).flatMap((encoding) =>
  [false, true].map((functionKey) => ({ encoding, functionKey })),
)
const routeState = (route: { encoding: string; functionKey: boolean }) =>
  `retained tie and complete fresh head via ${route.encoding} with ${route.functionKey ? `function` : `static`} key`
const requirements = new WeakMap<object, ReadonlyArray<string>>()

// The grammar supplies source inputs, not expected rows. Two or more unmarked
// heads force real continuation and tie acquisitions before the marked row.
// A positive spacing prevents another row sharing the deleted head's rank.
function retainedPrefixCase(history: RetainedPrefixHistory): Case {
  return {
    scenario: {
      encoding: history.encoding,
      functionKey: history.functionKey,
      terms: 1,
      orderKey: `rank`,
      pageCap: undefined,
      limit: 1,
      offset: 0,
    },
    initial: Array.from({ length: history.skipped + 2 }, (_, index) => ({
      id: history.firstId + index,
      rank: history.firstRank - index * history.spacing,
      marked: index === history.skipped,
    })),
    history: [],
  }
}

type PublicPrefixObservation = {
  windowIds: Array<number>
  sourceRows: Array<Item>
}
const windowCuts = [
  `after initial-prefix revalidation`,
  `after marker recheck`,
] as const
const refetchOutcomeCut = `initial-prefix public refetch outcome`

type ExpectedPrefix = {
  windowIds: Array<number>
  sourceRows: Array<Item>
}

// The environment observation contains controlled provider inputs, never
// production output. Delete just the authored head from those independent
// rows, then use the primary owner's filter/sort/window and coverage model.
// The marker's later admission cannot restore a row absent from that prefix.
function expectedRetainedPrefix(
  history: RetainedPrefixHistory,
  observations: ReadonlyArray<Observation>,
) {
  // These plans inject no provider or application failures. The controlled
  // complete-demand refetch must therefore fulfill, even if it rejects before
  // the driver can record either later public window.
  const publicRefetch = { outcome: `fulfilled` as const, error: null }
  const environment = observations.find(
    ({ checkpoint }) => checkpoint === `provider environment`,
  )?.value as Array<Item> | undefined
  if (environment === undefined)
    return { publicRefetch, windows: new Map<string, ExpectedPrefix>() }
  const backend = new Map(
    environment
      .filter(({ id }) => id !== history.firstId)
      .map((row) => [row.id, row]),
  )
  const markers = new Set([history.firstId + history.skipped])
  if (history.markerTiming === `before-refetch`) markers.add(history.firstId)
  const scenario = retainedPrefixCase(history).scenario
  const expected = () => ({
    windowIds: expectedWindow(backend, markers, scenario),
    sourceRows: expectedCoverage(backend, markers, scenario),
  })
  const result = new Map<string, ExpectedPrefix>([[windowCuts[0], expected()]])
  markers.add(history.firstId)
  result.set(windowCuts[1], expected())
  return { publicRefetch, windows: result }
}

async function driveRetainedPrefix(
  history: RetainedPrefixHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const testCase = retainedPrefixCase(history)
  const run = await startRun(testCase)
  let primary: { error: unknown } | undefined
  const snapshot = (): PublicPrefixObservation => ({
    windowIds: run.windowIds(),
    sourceRows: [...run.loadedRows().values()],
  })
  try {
    observe(
      `provider environment`,
      [...run.backend.values()].map((row) => ({ ...row })),
    )
    if (history.markerTiming === `before-refetch`)
      await run.apply({ type: `flip`, id: history.firstId })
    if (history.held)
      await run.apply({ type: `hold`, kind: `update`, id: history.firstId })
    await run.apply({ type: `delete`, id: history.firstId })

    // Revalidate only the actual retained initial Query. An optimistic hold
    // can park its source writes; release it before awaiting applied results.
    const refreshing = run.refetchInitialPrefix((outcome) =>
      observe(refetchOutcomeCut, outcome),
    )
    // A public rejection can arrive while the companion releases a hold. Keep
    // its original promise observed now, then await and rethrow it below.
    void refreshing.catch(() => undefined)
    await settle()
    if (run.holding()) await run.apply({ type: `release` })
    const refreshed = await refreshing
    await settle()
    observe(`complete initial-prefix answer`, refreshed)
    const oldHead = refreshed.previousRows.find(
      ({ id }) => id === history.firstId,
    )
    const newHead = refreshed.rows[0]
    if (
      oldHead !== undefined &&
      newHead !== undefined &&
      oldHead.rank > newHead.rank &&
      refreshed.held === history.held &&
      refreshed.limit > 0 &&
      refreshed.rows.length === refreshed.limit &&
      refreshed.rows.every(({ id }) => id !== oldHead.id) &&
      refreshed.retainedTieRows.some(
        ({ id, rank }) => id === oldHead.id && rank === oldHead.rank,
      )
    )
      observe(`reach`, routeState(refreshed))
    observe(windowCuts[0], snapshot())

    if (history.markerTiming === `after-refetch`)
      await run.apply({ type: `flip`, id: history.firstId })
    observe(windowCuts[1], snapshot())
    observe(`retained-prefix history completed`, true)
  } catch (error) {
    primary = { error }
  }
  const cleanupFailures = await run.cleanup().catch((error: unknown) => [error])
  if (primary !== undefined) {
    if (cleanupFailures.length)
      throw new AggregateError(
        [primary.error, ...cleanupFailures],
        `retained-prefix history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (cleanupFailures.length)
    throw new AggregateError(cleanupFailures, `retained-prefix cleanup failed`)
}

function checkRetainedPrefix(
  history: RetainedPrefixHistory,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof expectedRetainedPrefix>,
): Verdict {
  const publicRefetch = observations.find(
    ({ checkpoint }) => checkpoint === refetchOutcomeCut,
  )
  if (
    publicRefetch !== undefined &&
    !isDeepStrictEqual(publicRefetch.value, expected.publicRefetch)
  )
    return {
      kind: `violation`,
      law: `retained prefix refetch fulfillment`,
      checkpoint: publicRefetch.checkpoint,
      difference: `A complete controlled-provider revalidation must fulfill.`,
      values: { actual: publicRefetch.value, expected: expected.publicRefetch },
    }
  for (const checkpoint of windowCuts) {
    const actual = observations.find((entry) => entry.checkpoint === checkpoint)
      ?.value as PublicPrefixObservation | undefined
    const wanted = expected.windows.get(checkpoint)
    if (actual === undefined || wanted === undefined) continue
    if (!isDeepStrictEqual(actual.windowIds, wanted.windowIds))
      return {
        kind: `violation`,
        law: `retained prefix window at ${checkpoint}`,
        checkpoint,
        difference: `An obsolete retained head won the revalidated prefix window.`,
        values: { actual: actual.windowIds, expected: wanted.windowIds },
      }
    const loaded = new Map(actual.sourceRows.map((row) => [row.id, row]))
    const missing = wanted.sourceRows.filter(
      (row) => !isDeepStrictEqual(loaded.get(row.id), row),
    )
    if (missing.length)
      return {
        kind: `violation`,
        law: `retained source prefix at ${checkpoint}`,
        checkpoint,
        difference: `The revalidated window lacks current source-prefix rows.`,
        values: { actual: actual.sourceRows, expected: wanted.sourceRows },
      }
  }
  // An incomplete trace leaves its original driver/runtime error in charge.
  // Once the driver finishes, missing cuts or construction states are errors.
  const completed = observations.find(
    ({ checkpoint }) => checkpoint === `retained-prefix history completed`,
  )
  if (completed === undefined) return { kind: `pass` }
  if (
    publicRefetch === undefined ||
    !observations.some((o) => o.checkpoint === `provider environment`) ||
    windowCuts.some((cut) => !observations.some((o) => o.checkpoint === cut))
  )
    return {
      kind: `violation`,
      law: `retained prefix observation completeness`,
      checkpoint: completed.checkpoint,
      difference: `A completed retained-prefix history is missing its provider input, public refetch or window cut.`,
    }
  const reached = new Set(
    observations.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  const missing = (requirements.get(history) ?? []).filter(
    (state) => !reached.has(state),
  )
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: completed.checkpoint,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : { kind: `pass` }
}

export function registerRetainedPrefixHistories(): void {
  oracleProperty({
    id: `query-db.refetch-retained-prefix`,
    law: {
      statement: `For every complete autonomous first-prefix revalidation that excludes its deleted former head, retained peer ownership cannot make that obsolete head win the public ordered window, including after a later marker admission.`,
      authority: `LoadSubsetFn in packages/db/src/types.ts: an autonomous refetch keeps each served ordered prefix whole or invalidates loaded subsets; query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; atomic window publication.`,
      limits: `Controlled complete-demand provider; deletion of one former head only, with all other rows unchanged; unique numeric ranks, width one, two to four skipped marker rows, cursor/offset transport, static/function keys, optional update hold and marker admission before/after revalidation. No arbitrary stale-peer global freshness, provider failure, rank mutation or real-server claim.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: retainedPrefixHistory,
      runs: 32,
      fixedSeeds: [20261124],
      states: receivingRoutes.map(routeState),
      constructed: receivingRoutes.map((route) => ({
        name: routeState(route),
        enters: [routeState(route)],
        build: (history: RetainedPrefixHistory): RetainedPrefixHistory => {
          const built = { ...history, ...route }
          requirements.set(built, [routeState(route)])
          return built
        },
      })),
      fixed: receivingRoutes.flatMap((route) =>
        [false, true].flatMap((held) =>
          ([`before-refetch`, `after-refetch`] as const).map(
            (markerTiming) => ({
              name: `${routeState(route)}, ${held ? `held` : `unheld`}, marker ${markerTiming}`,
              history: {
                ...route,
                firstId: 0,
                firstRank: 4,
                spacing: 1,
                skipped: 2,
                held,
                markerTiming,
              },
            }),
          ),
        ),
      ),
    },
    model: expectedRetainedPrefix,
    driver: driveRetainedPrefix,
    check: checkRetainedPrefix,
    calibrations: [
      {
        name: `rejects a completed history without its independent provider input`,
        history: { constructed: routeState(receivingRoutes[0]!) },
        law: `retained prefix observation completeness`,
        corrupt: (observations) =>
          observations.filter(
            ({ checkpoint }) => checkpoint !== `provider environment`,
          ),
      },
      {
        name: `rejects a failed public refetch before later window cuts`,
        history: { constructed: routeState(receivingRoutes[0]!) },
        law: `retained prefix refetch fulfillment`,
        corrupt: (observations) => {
          const cut = observations.findIndex(
            ({ checkpoint }) => checkpoint === refetchOutcomeCut,
          )
          return observations.slice(0, cut + 1).map((observation) =>
            observation.checkpoint === refetchOutcomeCut
              ? {
                  ...observation,
                  value: { outcome: `rejected`, error: `refetch failed` },
                }
              : observation,
          )
        },
      },
      {
        name: `rejects the obsolete head after revalidation`,
        history: { constructed: routeState(receivingRoutes[0]!) },
        law: `retained prefix window at after marker recheck`,
        corrupt: (observations, history) =>
          observations.map((observation) =>
            observation.checkpoint === windowCuts[1]
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as PublicPrefixObservation),
                    windowIds: [history.firstId],
                  },
                }
              : observation,
          ),
      },
      ...receivingRoutes.map((route) => ({
        name: `rejects missing ${routeState(route)}`,
        history: { constructed: routeState(route) },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
}
