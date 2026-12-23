/**
 * This oracle owns an on-demand Query Collection's refetch work after an
 * ordered repair grew several prefixes, checked on the provider reads of the
 * first unchanged refetch and on the public window and source prefix. It owns
 * `src/query.ts#queryCollectionOptions`, `src/query-sync.ts` and
 * `src/query-extensions.ts`.
 *
 * ```ts
 * await collection.utils.refetch()            // → reads at most one first page, after an applied growing-prefix repair and with an unchanged backend
 *                                             // → the window and source prefix over the current backend rows
 * queryClient.invalidateQueries({ queryKey }) // → the same, as the first unchanged refresh
 * ```
 *
 * A larger applied ordered prefix retires settled smaller prefix acquisitions
 * from the same source plan (ARCHITECTURE.md, Ordered requests, continuation,
 * and recovery). A later unchanged refetch therefore reads at most one first
 * page. The existing ordered-prefix owner already checks this work law beside
 * its independent window and source-prefix model. Its former eager-index-only
 * production driver never made a repair grow several whole prefixes.
 *
 * These histories place a marked row after several unmarked numeric ranks,
 * then move the old head behind it at the provider and refetch. Unindexed
 * acquisition must grow finite prefixes both initially and during repair.
 * Indexed neighbors continue with suffixes instead. Provider mode, Query key
 * mode, and refetch versus invalidation as the first unchanged refresh vary on
 * the same real QueryClient/Query Collection receiving path.
 * The model, public checkpoints and work comparisons remain checkCase's; this
 * module adds history reach, not a second answer for rows or provider work.
 *
 * Width one, unique numeric ranks and complete controlled-provider answers
 * bound this extension. It does not establish real server plans, arbitrary
 * overlapping repairs, ownership by other subscriptions, or latency.
 */
import fc from 'fast-check'
import { getLoadSubsetDemandKey } from '@tanstack/db'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import {
  observeComparison,
  recordedComparison,
} from '../../db/tests/query/ordered-comparison-oracle.js'
import {
  checkCase,
  checkUnchangedRefreshWork,
} from './refetch-ordered-prefix-driver-oracle'
import type { Case, Run } from './refetch-ordered-prefix-driver-oracle'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

const retirementHistory = fc.record({
  firstId: fc.integer({ min: 0, max: 30 }),
  firstRank: fc.integer({ min: 20, max: 50 }),
  spacing: fc.integer({ min: 1, max: 3 }),
  skipped: fc.integer({ min: 2, max: 16 }),
  loadingMode: fc.constantFrom(`indexed` as const, `unindexed` as const),
  encoding: fc.constantFrom(`cursor` as const, `offset` as const),
  functionKey: fc.boolean(),
  refresh: fc.constantFrom(`refetch` as const, `invalidate` as const),
})
type RetirementHistory =
  typeof retirementHistory extends fc.Arbitrary<infer History> ? History : never

const routes = ([`indexed`, `unindexed`] as const).flatMap((loadingMode) =>
  ([`cursor`, `offset`] as const).flatMap((encoding) =>
    [false, true].flatMap((functionKey) =>
      ([`refetch`, `invalidate`] as const).map((refresh) => ({
        loadingMode,
        encoding,
        functionKey,
        refresh,
      })),
    ),
  ),
)
type Route = (typeof routes)[number]
const routeState = (route: Route) =>
  `${route.loadingMode} repair ${route.loadingMode === `unindexed` ? `grew prefixes` : `continued a suffix`} with ${route.encoding} provider and ${route.functionKey ? `function` : `static`} key before first ${route.refresh}`
// The resolved actions preserve this route without an object-identity tag.
// Reconstructing a generated case therefore preserves its reach obligation.
function receivingRoute(history: Case): Route {
  const { loadingMode, encoding, functionKey } = history.scenario
  if (loadingMode === undefined || encoding === `ignore`)
    throw new Error(`A prefix-retirement history needs a supported root route.`)
  return {
    loadingMode,
    encoding,
    functionKey,
    refresh: history.history.some(({ type }) => type === `invalidate`)
      ? `invalidate`
      : `refetch`,
  }
}

// Distinct numeric ranks make every leading tie a single row. The eligible
// marker lies beyond the first two prefixes, so removing index availability
// changes acquisition work without changing the window's independent answer.
function resolveRetirementHistory(history: RetirementHistory): Case {
  const testCase: Case = {
    scenario: {
      loadingMode: history.loadingMode,
      encoding: history.encoding,
      functionKey: history.functionKey,
      terms: 1,
      orderKey: `rank`,
      pageCap: undefined,
      limit: 1,
      offset: 0,
    },
    initial: Array.from({ length: history.skipped + 3 }, (_, index) => ({
      id: history.firstId + index,
      rank: history.firstRank - index * history.spacing,
      marked: index === history.skipped,
    })),
    history: [
      {
        type: `upsert`,
        id: history.firstId,
        rank: history.firstRank - (history.skipped + 4) * history.spacing,
      },
      { type: `refetch` },
      ...(history.refresh === `invalidate`
        ? [{ type: `invalidate` as const }]
        : []),
    ],
  }
  return testCase
}

// Actual fresh adapter acquisitions distinguish a growing-prefix repair from
// an indexed suffix repair. Labels on generated inputs supply no reach. Query
// key mode comes from observed builder calls; provider mode comes from answers.
function observeRetirementRoute(
  run: Run,
  history: Case,
  refresh: Route[`refresh`],
  repairCut: { acquisitions: number; answers: number },
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const route = receivingRoute(history)
  if (route.refresh !== refresh) return
  const repairs = run.acquisitions
    .slice(0, repairCut.acquisitions)
    .flatMap((request, index) =>
      request.refetch === true &&
      request.orderBy !== undefined &&
      request.limit !== undefined
        ? [{ request, ordinal: index + 1 }]
        : [],
    )
  // Query metadata omits refetch because it is operation control, not demand
  // identity. Match answered demand keys to fresh adapter acquisitions instead.
  // This production identity helper establishes reach only; no expected row or
  // work answer depends on it.
  const answered = run.providerAnswers
    .slice(0, repairCut.answers)
    .filter(({ encoding }) => encoding === history.scenario.encoding)
    .map(({ options, actualEncoding, acquisitionCountAtAnswer }) => ({
      key: getLoadSubsetDemandKey(options),
      actualEncoding,
      acquisitionCountAtAnswer,
    }))
  const answeredRepairs = repairs
    .filter(({ request, ordinal }) => {
      const key = getLoadSubsetDemandKey(request)
      // A prefix uses offset in either provider mode. Only a real answered
      // cursor suffix establishes the indexed cursor receiving path. An older
      // answer to the same demand cannot credit this fresh acquisition.
      const actualEncoding =
        history.scenario.encoding === `cursor` && request.cursor !== undefined
          ? `cursor`
          : `offset`
      return (
        key !== undefined &&
        answered.some(
          (answer) =>
            answer.key === key &&
            answer.actualEncoding === actualEncoding &&
            answer.acquisitionCountAtAnswer >= ordinal,
        )
      )
    })
    .map(({ request }) => request)
  const prefixes = answeredRepairs.filter(
    ({ cursor, offset }) => cursor === undefined && (offset ?? 0) === 0,
  )
  const grewPrefixes = new Set(prefixes.map(({ limit }) => limit)).size > 1
  const continuedSuffix = answeredRepairs.some(
    ({ cursor, offset }) => cursor !== undefined && (offset ?? 0) > 0,
  )
  const actualFunctionKey = run.queryKeyBuilderCalls() > 0
  const encoding = history.scenario.encoding
  observe(`repair acquisitions`, {
    requests: answeredRepairs.map(({ limit, offset, cursor }) => ({
      limit,
      offset,
      cursor: cursor !== undefined,
    })),
    queryKeyBuilderCalls: run.queryKeyBuilderCalls(),
  })
  if (
    encoding === `ignore` ||
    answeredRepairs.length === 0 ||
    actualFunctionKey !== history.scenario.functionKey ||
    (history.scenario.loadingMode === `unindexed`
      ? !grewPrefixes || continuedSuffix
      : !continuedSuffix)
  )
    return
  observe(
    `reach`,
    routeState({
      ...route,
      loadingMode: history.scenario.loadingMode ?? `indexed`,
      encoding,
      functionKey: actualFunctionKey,
    }),
  )
}

function checkRetirementReach(
  history: Case,
  observations: ReadonlyArray<Observation>,
  verdict: Verdict,
): Verdict {
  if (verdict.kind === `violation`) return verdict
  const judged = observations.some(
    ({ value }) =>
      typeof value === `object` &&
      value !== null &&
      `type` in value &&
      value.type === `ordered comparison`,
  )
  if (!judged) return verdict
  const reached = new Set(
    observations.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  const missing = [routeState(receivingRoute(history))].filter(
    (state) => !reached.has(state),
  )
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `after repair refetch`,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : verdict
}

export function registerPrefixRetirementHistories(): void {
  oracleProperty({
    id: `query-db.refetch-prefix-retirement`,
    law: {
      statement: `After an applied growing-prefix repair, the first unchanged refetch or invalidation reads at most one first page while preserving the independently recomputed window and source prefix.`,
      authority: `query/live/ARCHITECTURE.md, Ordered requests, continuation, and recovery: a successful larger prefix retires settled smaller prefix acquisitions; the ordered-prefix owner's unchanged backend first-page work law.`,
      limits: `Real QueryClient and Query Collection with complete controlled-provider answers, unique numeric ranks, width one, two to sixteen skipped markers, one head rank move and repair refetch; indexed/unindexed root paths, cursor/offset provider modes, static/function keys and refetch/invalidation as the first unchanged refresh. No real-server or arbitrary concurrent repair claim.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: retirementHistory,
      runs: 24,
      fixedSeeds: [20261130],
      states: routes.map(routeState),
      constructed: routes.map((route) => ({
        name: routeState(route),
        enters: [routeState(route)],
        build: (history: RetirementHistory): RetirementHistory => ({
          ...history,
          ...route,
        }),
      })),
      fixed: routes.map((route) => ({
        name: `${routeState(route)}, fifteen-row regression`,
        history: {
          ...route,
          firstId: 0,
          firstRank: 20,
          spacing: 1,
          skipped: 12,
        },
      })),
    },
    resolve: resolveRetirementHistory,
    model: recordedComparison,
    driver: (history, observe) => {
      let previousRefetch:
        | {
            requests: number
            reports: number
            acquisitions: number
            answers: number
          }
        | undefined
      let checkedFirstUnchanged = false
      return observeComparison(history, observe, () =>
        checkCase(history, (run, _checkpoint, command) => {
          if (command?.type === `refetch` || command?.type === `invalidate`) {
            // The first unchanged refresh is either the authored invalidation
            // or checkCase's appended refetch. Waiting for later repeats would
            // admit retirement postponed until another public refresh.
            if (previousRefetch !== undefined && !checkedFirstUnchanged) {
              observe(`first unchanged refresh after repair`, {
                type: command.type,
                requests: run.requests
                  .slice(previousRefetch.requests)
                  .map(({ orderBy, where, limit, offset, cursor }) => ({
                    ordered: orderBy !== undefined,
                    filtered: where !== undefined,
                    limit,
                    offset,
                    cursor: cursor !== undefined,
                  })),
                reports: run.reports() - previousRefetch.reports,
              })
              observeRetirementRoute(
                run,
                history,
                command.type,
                previousRefetch,
                observe,
              )
              checkUnchangedRefreshWork(
                run,
                command,
                previousRefetch.requests,
                previousRefetch.reports,
              )
              checkedFirstUnchanged = true
            }
            previousRefetch = {
              requests: run.requests.length,
              reports: run.reports(),
              acquisitions: run.acquisitions.length,
              answers: run.providerAnswers.length,
            }
          }
        }),
      )
    },
    check: checkRetirementReach,
    calibrations: routes.map((route) => ({
      name: `rejects missing ${routeState(route)}`,
      history: { constructed: routeState(route) },
      law: `constructed reach`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    timeout: 120_000,
  })
}
