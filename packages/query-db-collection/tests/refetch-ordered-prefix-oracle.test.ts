/**
 * # Does an on-demand refetch leave a gap between served ordered pages?
 *
 * This oracle owns an on-demand Query Collection's promise that an ordered
 * live query's window over it equals the window over the current backend rows
 * once a refetch settles, checked on the public window and the source prefix.
 * It owns `src/query.ts#queryCollectionOptions`, `src/query-sync.ts`,
 * `src/query-extensions.ts` and, for nullish startup, `src/manual-sync.ts`.
 *
 * ```ts
 * await collection.utils.refetch()            // → the window over the current backend rows, once the ordered loader settles
 *                                             // → every backend row through the window's last row is in the source Collection, current
 *                                             // → starts no new full-source request
 *                                             // → reports no loaded-subset invalidation, when the backend is unchanged
 * queryClient.invalidateQueries({ queryKey }) // → the same window and source prefix, once its page refetches settle
 * ```
 *
 * ## Contract
 *
 * The ordered loader pages a window through `loadSubset`: a first page
 * (`orderBy`, `limit`), tie requests (`where` equal to a boundary value), and
 * continuation pages that carry both a `cursor` and an `offset`. A provider may
 * honor either encoding (`LoadSubsetOptions`). A finite page fulfills its
 * exact requested order and limit; it does not alone certify the graph's
 * stable-key prefix inside a leading tie. The loader acquires the complete
 * supported leading-value tie before strict continuation. The graph applies
 * later order terms and stable key ordering to those acquired rows
 * (ARCHITECTURE.md, "Ordered requests, continuation, and recovery"). The
 * continuation offset counts every source row through that settled leading
 * boundary, including ties beyond the visible window width.
 *
 * If a sync adapter refetches each page alone, a row that now sorts between
 * two served pages is in neither result, and the loader sees no change that
 * would start another load (issue #2136). The LoadSubset contract therefore
 * requires a sync adapter that refetches loaded subsets on its own either to
 * keep each served prefix whole, or to call `invalidateLoadedSubsets()` after
 * the refetched writes are accepted. Application may remain held by an
 * optimistic transaction. The report supplies no visible rows and settles no
 * subset load. Query DB reports; each ordered loader
 * then re-establishes its window with a bounded repair from the start.
 *
 * Law: after preload, and after a refetch settles and the loader reaches its
 * fixed point, the public window equals the window over the current backend
 * rows. A refetch is either `utils.refetch()` or a Query refetch of the
 * collection's pages, such as `invalidateQueries`. Between those checkpoints
 * the provider may lag the backend, so no backend-current window is owed. While an
 * optimistic transaction persists, core holds accepted sync rows back, so
 * the checkpoint for a refetch during it moves to the transaction's release.
 *
 * Ordinary marker changes may reacquire a fully released exact Query from
 * its retained Infinity cache (Query Collection guide1219–1224). The baseline
 * companion independently interprets authored backend snapshots for those exact
 * demands, checks every owed source value and excludes unowned source rows.
 * It retains full-backend window/prefix checks at every settled refresh cut;
 * individually current pages cannot waive a fresh inter-page gap. Its cached
 * extent argument is bounded to this fixture's complete cursor+offset key
 * identity, including offset transport. Valid custom keys that omit unused
 * cursor hints remain outside that argument and retain their documented cache
 * behavior. Static applied full Queries may serve narrower demand; existing
 * pins survive later held revalidation, while new demand may use its own exact
 * baseline or wait for full application. Refetch:true remains exact.
 *
 * Coverage law, at the same checkpoints: every backend row from the start of
 * the order through the window's last row is in the source Collection with
 * its current values, and every backend row is when the window is short.
 * The loader treats those rows as loaded, so a missing one would never be
 * requested. The window law sees such a row only once it joins the window;
 * the coverage law sees it while it is latent.
 *
 * Neighboring laws bound how the refetch does its work:
 * - A refetch or invalidation never starts a new full-source request.
 *   Full-source reads can be very expensive, and the repair always has a
 *   bounded read available. Re-running a full-source request that already
 *   existed is allowed.
 * - When the read that repairs a window fails, the window shows its last
 *   result or the right one, never another, and the refetch starts no
 *   full-source request. The loader's automatic retry then restores the
 *   window once the provider recovers.
 *   That retry still reads the full source today; bounded failure recovery
 *   is tracked separately in the coverage map.
 * - Repeating a refetch with an unchanged backend serves no more rows than the
 *   refetch before it, so a refetch's work does not grow with each read.
 * - A refetch or invalidation of an unchanged backend starts one first-page
 *   request for the window's predicate and order, not one per served page.
 * - A provider that honors neither `cursor` nor `offset` breaks the request
 *   contract. Refetch must still settle, and requests must stop growing.
 *
 * Reports (`invalidateLoadedSubsets()`, seen as the Collection's
 * `loadedSubsets:invalidated` event) start a bounded repair in every paging
 * ordered live query on the source, so they must be rare:
 * - A report needs a reason: some ordered request that was answered before
 *   changed its key membership or moved its end earlier in that step. Any
 *   step can meet it. A `loadSubset` call can acquire a released page whose
 *   Query an invalidation marked stale; the call settles on the cached rows,
 *   and Query then refetches the page on its own, which is a refetch the
 *   loader must hear about.
 * - Qualifying replies received while one notification is queued coalesce
 *   into one report. A later reply after delivery may report again in the
 *   same public action. A report without a new qualifying reply repeats work
 *   and violates this cap. See ordered-pagination-contract-2026-11-30.
 * - A refetch or invalidation of an unchanged backend never reports.
 * - A page whose key membership and leading-order end stay unchanged never
 *   reports for unrelated payload edits. A full page that only loses rows
 *   and ends at or after its old end keeps its prefix. With no
 *   later page, no row can fall outside it, so the refetch does not report. A
 *   visible delete or order change already starts the loader's own repair.
 *   A short last page that loses its last row ends earlier, so it may
 *   report; that costs one repair, not a wrong window.
 * - A page whose end moves earlier reports, because a filtered window can
 *   need a row that now sorts between the page's new and old end. But a
 *   window whose rows are all in its own first page, as after an ordinary
 *   insert into a top-N list, starts no repair: rows the page left out sort
 *   after its end. Then the refetch sends only the refetched Queries. The
 *   loader can judge that only from visible rows: while a persisting
 *   optimistic transaction holds the refetched rows back, it repairs.
 * Each request also carries a Query key that matches its own request data,
 * so a `queryFn` may read either one.
 * A successful external `fetchQuery` of that same document may omit adapter
 * metadata. It still applies its complete exact-demand result without
 * introducing a source or window health problem (Query Collection guide,
 * shared Query documents and Using Query Key Builders; ARCHITECTURE law 16).
 *
 * Limits:
 * - Generated histories include offset-only transport and physical provider
 *   page caps, and compare current-provider windows after marker flips. The
 *   controlled query function drains physical pages before fulfilling demand;
 *   incomplete logical answers are outside the supported adapter contract.
 * - The report laws bound when Query DB reports, not exactly when it must.
 *   Whether a missing report leaves a gap is judged through the window law.
 *   A page whose end moves earlier reports even when every window is inside
 *   its first page; the no-repair law then bounds the cost, not the report. The oracle
 *   does not observe how a repair overlaps in-flight work; the ordered loader
 *   state oracle owns that.
 * - Query DB records a page's rows only after their sync transaction is
 *   accepted, so a later successful retry still sees the change. No public
 *   history distinguishes that from recording earlier: the failed attempt
 *   reports on its own, and the repair it starts reads the provider again.
 *   The application-failure fixed history checks only the window around a failed
 *   application.
 * - A Query refetch that joins a running `refetch: true` acquisition on the
 *   same Query hash does not report, because the guard cannot tell the two
 *   results apart. No history here reaches it.
 * - It drives one runtime. Follower tabs of a multi-tab persisted collection
 *   do not receive the report (#2174).
 * - Holds write a label change or a delete, and the backend never takes the
 *   write. Optimistic inserts are not modeled, and no window is checked
 *   during a hold, where an optimistic delete can leave a joined window short
 *   (#2148, #2169).
 * - A live query's preload waits until its rows are visible, so the harness
 *   does not await one that starts during a hold until its release.
 * - It checks refetch cost only as relations between reads of the same state.
 *   The cursor-pagination integration oracle owns the zero-call law for a
 *   fresh `createCursorPager` cache.
 * - The provider is controlled: it evaluates each request exactly. Per
 *   docs/collections/query-collection.md, "Server pagination with live queries,"
 *   and the maintainer decision of 2026-11-24, the query function drains capped
 *   endpoint pages until it fulfills the requested limit or source exhaustion.
 *   An unlimited request drains to exhaustion. Physical page boundaries never
 *   settle a still-incomplete logical subset load.
 */
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import {
  isGeneratedOracleCampaign,
  oracleProperty,
  oracleReplayRequested,
} from '../../db/tests/oracle-config.js'
import {
  observeComparison,
  recordedComparison,
} from '../../db/tests/query/ordered-comparison-oracle.js'
import {
  registerMixedLeadingHistories,
  registerRejectedLeadingTieHistories,
} from '../../db/tests/query/pagination-mixed-leading-oracle.js'
import { registerImplicitKeyHistories } from '../../db/tests/query/pagination-implicit-key-oracle.js'
import { registerSecondaryMutationHistories } from '../../db/tests/query/pagination-secondary-mutation-oracle.js'
import { registerNullishStartupHistories } from '../../db/tests/query/ordered-nullish-startup-oracle.js'
import {
  registerFullSourceServingBaselines,
  registerHeldFullBindingBaselines,
  registerRetainedCacheBaselines,
} from './refetch-cache-baseline-histories-oracle'
import { createImplicitKeyQuerySource } from './pagination-implicit-key-receiving'
import { createMixedLeadingQuerySource } from './pagination-mixed-leading-receiving'
import { createSecondaryMutationNativeSource } from './pagination-secondary-mutation-receiving'
import { settle } from './refetch-ordered-prefix-support'
import {
  createPrefixCompletion,
  recordPrefixFacts,
} from './refetch-prefix-completion'
import { registerRefetchSelectPermutationOracle } from './refetch-select-permutation-oracle'
import { registerRetainedPrefixHistories } from './refetch-retained-prefix-oracle'
import { registerRefetchReadScopeOracle } from './refetch-read-scope-oracle'
import { registerRetiredSyncHistories } from './refetch-retired-sync-oracle'
import { registerRefetchEndpointDomainOracle } from './refetch-endpoint-domain-oracle'
import { registerRefetchImplicitEndpointOracle } from './refetch-implicit-endpoint-oracle'
import { registerReportBoundaryHistories } from './refetch-report-boundaries-oracle'
import { registerPrefixRetirementHistories } from './refetch-prefix-retirement-oracle'
import { registerSharedEagerProjectionHistories } from './refetch-shared-eager-projection-oracle'
import { registerNativeDateAccessorHistories } from './ordered-date-accessor-receiving-oracle.js'
import { registerNativeDateReportHistories } from './ordered-date-report-receiving-oracle.js'
import { registerNativeDateMoveHistories } from './ordered-date-move-receiving-oracle.js'
import { receiveNativeNullishStartup } from './nullish-startup-query-receiving'
import {
  boundaryHistory,
  boundaryHistoryFor,
  emptyPageReceivingRoutes,
  emptyPageRouteState,
  markerRouteState,
  pageEndStructuralHistories,
  pageEndStructuralStates,
  refetchPremiseHistory,
  resolveBoundaryHistory,
  resolveRefetchPremise,
  resolveSharedQueryHistory,
  sharedQueryHistory,
} from './refetch-ordered-prefix-grammar-oracle'
import {
  checkCase,
  checkWindow,
  expectedWindow,
  startRun,
  withDeadline,
} from './refetch-ordered-prefix-driver-oracle'
import type {
  Case,
  Command,
  Observation,
  Run,
  Scenario,
} from './refetch-ordered-prefix-driver-oracle'
import type {
  BoundaryHistory,
  RefetchPremiseHistory,
  SharedQueryHistory,
} from './refetch-ordered-prefix-grammar-oracle'
import type {
  Observation as OracleObservation,
  Verdict,
} from '../../db/tests/oracle-config.js'

registerRetainedCacheBaselines()
registerFullSourceServingBaselines()
registerHeldFullBindingBaselines()
registerRefetchSelectPermutationOracle()
registerRetainedPrefixHistories()
registerRefetchReadScopeOracle()
registerRetiredSyncHistories()
registerRefetchEndpointDomainOracle()
registerRefetchImplicitEndpointOracle()
registerReportBoundaryHistories()
registerPrefixRetirementHistories()
registerSharedEagerProjectionHistories()
registerNativeDateAccessorHistories({
  owns: ['src/query.ts', 'src/query-extensions.ts'],
})
registerNativeDateReportHistories({
  owns: ['src/query.ts', 'src/query-extensions.ts'],
})
registerNativeDateMoveHistories({
  owns: ['src/query.ts', 'src/query-extensions.ts'],
})
registerNullishStartupHistories({
  id: `query-db.nullish-startup-window.static`,
  replyForms: [`literal`],
  receivingLimits: `Real native QueryClient and static Query keys, an exact genuinely fetched/applied limited warm demand retained by a direct subscription, actual literal main acquisition, synchronous eager-sibling public writeInsert, numeric/nullish source, both authored sort-term forms and one completed widening move. No injected cache truth, full-source warm owner, cold Promise receiving, count/Work quota, Date, framework or remote-network claim.`,
  owns: [
    `src/query.ts`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
    `src/manual-sync.ts`,
  ],
  run: (plan, observe, judge) =>
    receiveNativeNullishStartup(`static`, plan, observe, judge),
})

registerNullishStartupHistories({
  id: `query-db.nullish-startup-window.function`,
  replyForms: [`literal`],
  receivingLimits: `Real native QueryClient and function Query keys, an exact genuinely fetched/applied limited warm demand retained by a direct subscription, actual literal main acquisition, synchronous eager-sibling public writeInsert, numeric/nullish source, both authored sort-term forms and one completed widening move. No injected cache truth, full-source warm owner, cold Promise receiving, count/Work quota, Date, framework or remote-network claim.`,
  owns: [
    `src/query.ts`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
    `src/manual-sync.ts`,
  ],
  run: (plan, observe, judge) =>
    receiveNativeNullishStartup(`function`, plan, observe, judge),
})

registerImplicitKeyHistories({
  id: `query-db.pagination-implicit-key-ties`,
  receiver: `query`,
  factory: createImplicitKeyQuerySource,
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
})
registerSecondaryMutationHistories({
  id: `query-db.pagination-secondary-mutation-publication`,
  receivers: [`native-core`, `native-query-static`, `native-query-function`],
  factory: createSecondaryMutationNativeSource,
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
})
registerMixedLeadingHistories({
  id: `query-db.pagination-mixed-leading`,
  receiver: `query`,
  factory: createMixedLeadingQuerySource,
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
})
registerRejectedLeadingTieHistories({
  id: `query-db.pagination-rejected-leading-tie`,
  receiver: `query`,
  factory: createMixedLeadingQuerySource,
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
})

// ## History grammar
//
// - `label` changes only a backend label. Under numeric order it is a
//   payload edit, so the report-work comparison must reject a report caused
//   only by that edit. Source coverage still compares its complete value.
// - `upsert` and `delete` change only the backend. The provider sends nothing
//   until the next refetch, like a Query cache that is not refetched.
// - `flip` adds or removes one local marker. Removing a window row's marker
//   makes the loader request another page from the current backend.
// - `invalidate` invalidates the Query cache, which refetches each active page
//   through Query Core rather than `utils.refetch()`. Each page must still read
//   its whole served prefix, and a later `refetch` must still cover the
//   boundary the loader proved at serve time.
// - `refetch` calls `utils.refetch()`, which makes the provider current.
// - `hold` starts an optimistic update (a label change) or delete of a loaded
//   row whose handler waits until `release`. The backend never takes the
//   write, so after release the row shows its synced values again. While the
//   transaction persists, core holds every accepted sync transaction back,
//   so a refetch's rows and its report arrive before they are visible. No
//   window is owed during a hold; the checkpoint moves to its release.
//
// - `observe` starts a second live query, `where id = n`, on the same source.
//   Its own demand can load a row before a refetch does, so a page's result can
//   change while no Collection row changes.
//
// A generated history is one to three rounds. Each round flips markers, which
// makes the loader serve continuation pages, then changes the backend while
// the provider lags, may flip or observe, may invalidate and change the
// backend again, and ends with a refetch. A round may hold an optimistic
// write from its start, or from just before its refetch, and releases it
// after the refetch. Ids come from a small space, so
// inserts often land between served pages and upserts often move a served
// row. Named fixed histories use the same commands in other orders. With one order
// term, the fixture maps a generated rank to `rank * 100 + id`, so ranks stay
// unique.
const ids = fc.integer({ min: 0, max: 7 })
const ranks = fc.integer({ min: 0, max: 5 })

const flip: fc.Arbitrary<Command> = fc.record({
  type: fc.constant(`flip` as const),
  id: ids,
})

const flipOrObserve: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: flip },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant(`observe` as const), id: ids }),
  },
)
const backendChange: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant(`upsert` as const),
      id: ids,
      rank: ranks,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant(`delete` as const), id: ids }),
  },
)

const caseArbitrary: fc.Arbitrary<Case> = fc.record({
  scenario: fc.record({
    encoding: fc.constantFrom(`cursor` as const, `offset` as const),
    functionKey: fc.boolean(),
    terms: fc.constantFrom(1 as const, 2 as const),
    orderKey: fc.constantFrom(`rank` as const, `label` as const),
    pageCap: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
    limit: fc.integer({ min: 1, max: 3 }),
    offset: fc.integer({ min: 0, max: 1 }),
  }),
  initial: fc.uniqueArray(
    fc.record({ id: ids, rank: ranks, marked: fc.boolean() }),
    { selector: (row) => row.id, minLength: 2, maxLength: 8 },
  ),
  history: fc
    .array(
      fc.tuple(
        fc.array(flip, { maxLength: 3 }),
        fc.array(backendChange, { minLength: 1, maxLength: 4 }),
        fc.array(flipOrObserve, { maxLength: 2 }),
        fc.option(fc.array(backendChange, { minLength: 1, maxLength: 3 })),
        fc.option(
          fc.record({
            command: fc.record({
              type: fc.constant(`hold` as const),
              kind: fc.constantFrom(`update` as const, `delete` as const),
              id: ids,
            }),
            from: fc.constantFrom(`start` as const, `refetch` as const),
          }),
          { freq: 3 },
        ),
      ),
      { minLength: 1, maxLength: 3 },
    )
    .map((rounds) =>
      rounds.flatMap(([before, changes, after, afterInvalidate, hold]) => [
        ...(hold?.from === `start` ? [hold.command] : []),
        ...before,
        ...changes,
        ...after,
        // An invalidation, then backend changes that a later refetch must
        // cover through the boundary proved before the invalidation.
        ...(afterInvalidate
          ? [{ type: `invalidate` as const }, ...afterInvalidate]
          : []),
        ...(hold?.from === `refetch` ? [hold.command] : []),
        { type: `refetch` as const },
        ...(hold ? [{ type: `release` as const }] : []),
      ]),
    ),
})

// Retain the complete command grammar and add a primitive recipe branch for
// the three original reach premises. Three fresh constructions enforce the
// original minimum of three histories for every premise, even if widening
// the provider dimensions makes incidental random reach less frequent.
const generalStates = [
  `reachedLaggingRefetchAfterContinuation`,
  `reachedLaggingRefetchDuringHold`,
  `reachedReportOverFullWindow`,
] as const
const generalRequirements = new WeakMap<Case, ReadonlyArray<string>>()
const generalHistory = fc.oneof(
  { withCrossShrink: false },
  { weight: 9, arbitrary: caseArbitrary },
  { weight: 1, arbitrary: refetchPremiseHistory },
)
type GeneralHistory = Case | RefetchPremiseHistory
function resolveGeneralHistory(history: GeneralHistory): Case {
  if (!(`kind` in history)) return history
  const plan = resolveRefetchPremise(history)
  generalRequirements.set(plan, generalStates)
  return plan
}
const generalConstructions = Array.from({ length: 3 }, (_, index) => ({
  name: `lagging continuation and held full-window report ${index + 1}`,
  enters: generalStates,
  build: (history: GeneralHistory): RefetchPremiseHistory => ({
    kind: `refetch-premise`,
    firstId: (`kind` in history ? history.firstId : history.initial[0]!.id) % 6,
    firstRank:
      (`kind` in history ? history.firstRank : history.initial[0]!.rank) % 2,
    functionKey:
      `kind` in history ? history.functionKey : history.scenario.functionKey,
  }),
}))

// A premise-directed grammar for the first-page skip under a hold. The skip
// reads the local rows past the window's first page, and only another live
// query keeps such rows loaded, so each round observes rows first. Every
// initial row is marked, so the window starts inside its first page. Backend
// changes then move rows ahead of the page's end, a hold starts just before
// the refetch, and its release is the checkpoint. The general grammar rarely
// draws several observations together with a hold.
const heldCaseArbitrary: fc.Arbitrary<Case> = fc
  .record({
    scenario: fc.record({
      encoding: fc.constant(`cursor` as const),
      functionKey: fc.constant(false),
      terms: fc.constantFrom(1 as const, 2 as const),
      orderKey: fc.constant(`rank` as const),
      pageCap: fc.constant(undefined),
      limit: fc.constantFrom(1, 1, 2),
      offset: fc.constant(0),
    }),
    initial: fc.uniqueArray(
      fc.record({
        id: ids,
        rank: fc.integer({ min: 0, max: 2 }),
        marked: fc.constant(true),
      }),
      { selector: (row) => row.id, minLength: 3, maxLength: 5 },
    ),
  })
  .chain(({ scenario, initial }) => {
    // Each round moves one row that no other query keeps loaded (the mover)
    // ahead of the page's end, and puts a new, unmarked row further ahead.
    // The other rows are observed, so they stay loaded past the page. That
    // is the premise under which the skip, reading rows from before the
    // refetch, would keep a window that misses the mover. The hold writes to
    // the observed row that sorts last: the skip leaves rows with pending
    // writes out of its read, so a write near the window ends the read
    // short and hides the premise.
    const initialIds = initial.map((row) => row.id)
    const fixtureOrder = (id: number) => {
      const rank = initial.find((row) => row.id === id)!.rank
      return scenario.terms === 1 ? rank * 100 + id : rank * 100 - id
    }
    const sortsLast = (observed: Array<number>) =>
      observed.reduce((last, id) =>
        fixtureOrder(id) < fixtureOrder(last) ? id : last,
      )
    const newIds = [0, 1, 2, 3, 4, 5, 6, 7].filter(
      (id) => !initialIds.includes(id),
    )
    const round = fc
      .record({
        mover: fc.constantFrom(...initialIds),
        moverRank: fc.integer({ min: 3, max: 4 }),
        arrival: fc.constantFrom(...newIds),
        arrivalRank: fc.integer({ min: 4, max: 5 }),
        flips: fc.array(flip, { maxLength: 1 }),
      })
      .chain((choice) =>
        fc
          .subarray(
            initialIds.filter((id) => id !== choice.mover),
            { minLength: 1 },
          )
          .map((observed): Array<Command> => [
            ...observed.map((id) => ({ type: `observe` as const, id })),
            { type: `upsert`, id: choice.mover, rank: choice.moverRank },
            { type: `upsert`, id: choice.arrival, rank: choice.arrivalRank },
            ...choice.flips,
            { type: `hold`, kind: `update`, id: sortsLast(observed) },
            { type: `refetch` },
            { type: `release` },
          ]),
      )
    return fc.record({
      scenario: fc.constant(scenario),
      initial: fc.constant(initial),
      history: fc
        .array(round, { minLength: 1, maxLength: 2 })
        .map((rounds) => rounds.flat()),
    })
  })

// Construct two finite pages with an unmarked source, so the joined window
// reads past both. The last row of the second page moves earlier without
// changing that page's keys. A fresh row strictly between its old and new end
// is in neither autonomous answer. A delete hold on that boundary row hides
// its visible order update. The shared source-coverage law must see the gap
// after release. Width, offset, key form, order arity, refresh path, row IDs,
// and the gap vary; label-only edits are negative controls for report rarity.
// Numeric order admits finite continuation. The general grammar keeps locale
// order, which instead takes the documented full-source path.
type PageEndInput = {
  terms: 1 | 2
  functionKey: boolean
  refresh: `refetch` | `invalidate`
  gapRank: number
  limit: number
  offset: number
  firstId: number
}

function pageEndCase(
  input: PageEndInput,
  hold: `delete` | `update` | `other-delete` | undefined,
  direction: `earlier` | `later` = `earlier`,
): Case {
  const { terms, functionKey, refresh, gapRank, limit, offset, firstId } = input
  const size = 2 * limit + offset
  const boundary = firstId
  const gap = firstId + size
  return {
    scenario: {
      encoding: `cursor`,
      functionKey,
      terms,
      orderKey: `rank`,
      pageCap: undefined,
      limit,
      offset,
    },
    initial: Array.from({ length: size }, (_, index) => ({
      id: firstId + index,
      rank: index === 0 ? 0 : index < limit ? 6 + index : 20 + index,
      marked: false,
    })),
    history: [
      // A non-order field can change without moving a page or its boundary.
      { type: `label`, id: boundary, label: `payload before hold` },
      { type: refresh },
      ...(hold === undefined
        ? []
        : [
            {
              type: `hold` as const,
              kind: hold === `other-delete` ? (`delete` as const) : hold,
              id: hold === `other-delete` ? firstId + limit : boundary,
            },
          ]),
      { type: `invalidate` },
      { type: `upsert`, id: boundary, rank: direction === `earlier` ? 4 : -1 },
      ...(direction === `earlier`
        ? [{ type: `upsert` as const, id: gap, rank: gapRank }]
        : []),
      { type: refresh },
      { type: `release` },
      { type: `label`, id: gap, label: `payload after release` },
      { type: refresh },
    ],
  }
}

const sameKeyEndInputArbitrary: fc.Arbitrary<PageEndInput> = fc.record({
  terms: fc.constantFrom(1 as const, 2 as const),
  functionKey: fc.boolean(),
  refresh: fc.constantFrom(`refetch` as const, `invalidate` as const),
  gapRank: fc.integer({ min: 1, max: 3 }),
  limit: fc.integer({ min: 1, max: 3 }),
  offset: fc.integer({ min: 0, max: 1 }),
  firstId: fc.integer({ min: 0, max: 16 }),
})
const sameKeyEndCaseArbitrary = sameKeyEndInputArbitrary.map((input) =>
  pageEndCase(input, `delete`),
)

// ## Named fixed histories
//
// Each history below is a regression or a contract example. It runs through
// the generated campaigns' driver and comparison (`checkCase`), and the model
// computes every expected window and source prefix. The round grammar does
// not produce every history here: its ids stay below 8, it fixes action order
// within each round, and its flattened map has no inverse. A history may also
// name a premise that it must
// reach (`laggingRefetchAfterContinuation`), or the report count that its
// contract comment fixes (`reports`).
type FixedHistory = {
  name: string
  testCase: Case
  laggingRefetchAfterContinuation?: true
  reports?: number
}

const encodings = [`cursor`, `offset`] as const

const fixedHistories: Array<FixedHistory> = [
  // The issue's trace (rank desc, limit 2). Removing rank 10's marker makes
  // the loader serve a continuation after rank 4. The backend then gains
  // rank 5 (marked) and rank 6 (unmarked). The refetched first page ends at
  // 6, the continuation still starts after 4, and rank 5 is in neither.
  ...encodings.map((encoding): FixedHistory => ({
    name: `shows a row that moved between two served pages after a refetch (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      // With one order term the fixture rank is `rank * 100 + id`, so
      // rank 0 orders these rows by id: 10, 4, 1, 0.
      initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
      history: [
        { type: `flip`, id: 10 },
        { type: `upsert`, id: 5, rank: 0 },
        { type: `flip`, id: 5 },
        { type: `upsert`, id: 6, rank: 0 },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // The issue's trace with rank 5 left unmarked. The window over the backend
  // is still [4, 1], so the window law passes even when rank 5 is in no
  // served page. The loader still treats rank 5 as loaded, because it sorts
  // before the window's end; marking it later would never load it. Only the
  // coverage law sees this gap while it is latent.
  ...encodings.map((encoding): FixedHistory => ({
    name: `loads a row that moved between two served pages before it joins the window (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
      history: [
        { type: `flip`, id: 10 },
        { type: `upsert`, id: 5, rank: 0 },
        { type: `upsert`, id: 6, rank: 0 },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // The issue's action trace over a one-row physical endpoint page. The query
  // function drains enough endpoint pages before each logical reply settles.
  ...encodings.map((encoding): FixedHistory => ({
    name: `shows a moved row after refetch drains capped provider pages (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: 1,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
      history: [
        { type: `flip`, id: 10 },
        { type: `upsert`, id: 5, rank: 0 },
        { type: `flip`, id: 5 },
        { type: `upsert`, id: 6, rank: 0 },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // Fracture scan witness. A second live query loads row 6 before the
  // refetch, so the refetched first page changes while no Collection row
  // does. A design that waits for a changed Collection row misses the gap.
  ...encodings.map((encoding): FixedHistory => ({
    name: `shows a moved row when another live query loaded the page's new row first (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
      history: [
        { type: `flip`, id: 10 },
        { type: `upsert`, id: 6, rank: 0 },
        { type: `upsert`, id: 5, rank: 0 },
        { type: `flip`, id: 5 },
        { type: `observe`, id: 6 },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // Without a hold, a page that keeps its keys also reaches the loader as
  // an order-change update. The held histories below distinguish that path:
  // accepted rows remain private, so the adapter must report the earlier end
  // even while a deleted row hides its own order change.
  ...encodings.map((encoding): FixedHistory => ({
    name: `repairs when a page keeps its keys but its last row moves (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 2,
        limit: 2,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 6, marked: true },
        { id: 1, rank: 4, marked: true },
        { id: 2, rank: 1, marked: true },
        { id: 3, rank: 0, marked: true },
      ],
      history: [
        { type: `flip`, id: 0 },
        { type: `upsert`, id: 1, rank: 2 },
        { type: `refetch` },
        { type: `upsert`, id: 7, rank: 3 },
        { type: `flip`, id: 7 },
      ],
    },
  })),

  // A page with no later page whose end moves earlier in the order. Rows that
  // arrive ahead of the page push its old last row out, but a tie request
  // still holds that row, so the loader sees no delete and still treats rows
  // through the old boundary as loaded. A new row that ties at the page's new
  // end sorts before that boundary and is in neither result. (Found by the
  // ordered-work oracle's refetch-then-signal provider.)
  ...encodings.map((encoding): FixedHistory => ({
    name: `shows a row that ties at a page's new, earlier end (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 2,
        limit: 3,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 5, marked: true },
        { id: 1, rank: 5, marked: true },
        { id: 2, rank: 4, marked: true },
        { id: 5, rank: 0, marked: false },
      ],
      history: [
        { type: `upsert`, id: 10, rank: 5 },
        { type: `upsert`, id: 11, rank: 5 },
        { type: `flip`, id: 11 },
      ],
    },
  })),

  // A filtered one-page window whose page end moves earlier, with unique
  // order values. Row 4 arrives ahead of the page without a marker, so the
  // window needs a row past the page; row 3 now sorts between the page's
  // new end and the loader's old boundary and is in neither result.
  // (Found by the random campaign.)
  {
    name: `shows a row that lands between a filtered page's new and old end`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 1, marked: true },
        { id: 3, rank: 0, marked: true },
      ],
      history: [
        { type: `upsert`, id: 3, rank: 1 },
        { type: `upsert`, id: 4, rank: 1 },
      ],
    },
  },

  // A changed first page whose only later page is empty. The empty
  // continuation still starts where the first page used to end, so a row
  // that now sorts between them is in neither result.
  {
    name: `shows a row that moved before an empty later page`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 0, marked: false },
        { id: 1, rank: 0, marked: false },
      ],
      history: [
        { type: `upsert`, id: 0, rank: 0 },
        { type: `flip`, id: 5 },
        { type: `refetch` },
        { type: `delete`, id: 0 },
        { type: `invalidate` },
        { type: `upsert`, id: 0, rank: 1 },
        { type: `upsert`, id: 5, rank: 0 },
      ],
    },
  },

  // The issue's trace again, but the pages refetch through a Query
  // invalidation instead of `utils.refetch()`. Each page refetches alone, so
  // each must read its own served prefix.
  ...encodings.map((encoding): FixedHistory => ({
    name: `shows a row that moved between two served pages after a Query invalidation (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
      history: [
        { type: `flip`, id: 10 },
        { type: `upsert`, id: 5, rank: 0 },
        { type: `flip`, id: 5 },
        { type: `upsert`, id: 6, rank: 0 },
        { type: `invalidate` },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // A second refetch must still cover the first served boundary. The first
  // refetch inserts rows ahead of it; the backend then gains a row between
  // the new and old ends, which the second refetch must deliver.
  ...encodings.map((encoding): FixedHistory => ({
    name: `a second refetch still covers the first served boundary (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: true,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 2,
        limit: 2,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 6, marked: true },
        { id: 1, rank: 4, marked: true },
        { id: 2, rank: 1, marked: true },
        { id: 3, rank: 0, marked: true },
      ],
      history: [
        { type: `flip`, id: 0 },
        { type: `upsert`, id: 7, rank: 5 },
        { type: `refetch` },
        { type: `upsert`, id: 8, rank: 3 },
        { type: `flip`, id: 8 },
      ],
    },
    laggingRefetchAfterContinuation: true,
  })),

  // A provider that honors neither encoding returns the same page for every
  // continuation. That breaks the request contract, but a refetch must still
  // settle, and the loader must not keep requesting.
  // Pages that keep their start and end at or after their old end, with no
  // later page: no row can fall outside them, so no refetch reports. The
  // delete is visible, so the loader repairs through its own path.
  ...[
    {
      name: `a one-page window loses a row`,
      initial: [3, 2, 1, 1].map((rank, id) => ({ id, rank, marked: true })),
      history: [{ type: `delete` as const, id: 1 }],
    },
    {
      // Row 1 is unmarked, so the window pages past it; the delete is in
      // the last page.
      name: `the last page of a two-page window loses a row`,
      initial: [
        { id: 0, rank: 4, marked: true },
        { id: 1, rank: 3, marked: false },
        { id: 2, rank: 2, marked: true },
        { id: 3, rank: 1, marked: true },
      ],
      history: [{ type: `delete` as const, id: 2 }],
    },
  ].map(({ name, initial, history }): FixedHistory => ({
    name: `a refetch does not report when ${name}`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial,
      history,
    },
    reports: 0,
  })),

  // Found by the random campaign. A peer query loads row 0's new rank, which
  // starts the loader's own repair. Finishing that repair releases the old
  // tie request, and Query DB removes row 2, which only that request held.
  // The repair still holds every row through its boundary, so that removal
  // must not discard the boundary. When it did, the next marker flip read a
  // new, smaller first page that could not retire the repair's prefix, and
  // every later refetch of an unchanged backend read both.
  {
    name: `a repair that releases another request's row keeps one first page`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        terms: 1,
        orderKey: `rank`,
        pageCap: undefined,
        limit: 2,
        offset: 0,
      },
      initial: [
        { id: 1, rank: 0, marked: true },
        { id: 0, rank: 1, marked: true },
        { id: 2, rank: 0, marked: false },
      ],
      history: [
        { type: `upsert`, id: 0, rank: 2 },
        { type: `upsert`, id: 1, rank: 1 },
        { type: `observe`, id: 0 },
        { type: `invalidate` },
        { type: `delete`, id: 2 },
        { type: `upsert`, id: 3, rank: 0 },
        { type: `refetch` },
        { type: `flip`, id: 0 },
        { type: `delete`, id: 4 },
      ],
    },
  },

  // Found by the random campaign at four times the run count. A report's
  // repair at step 10 releases the old tie and continuation Queries, so rows
  // 0, 1 and 2 leave the Collection. Removing 7's marker then leaves a short
  // window. Its continuation pages reacquire those Queries, which Query DB
  // answers synchronously from its cache. The loader must keep paging after
  // each such answer: if it stops, row 0 is never loaded, although a short
  // window treats every row as read. Only the coverage law sees that.
  {
    name: `a short window keeps paging through Queries answered from the cache`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        terms: 1,
        orderKey: `rank`,
        pageCap: undefined,
        limit: 2,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 0, marked: false },
        { id: 1, rank: 0, marked: true },
      ],
      history: [
        { type: `upsert`, id: 0, rank: 0 },
        { type: `flip`, id: 7 },
        { type: `invalidate` },
        { type: `upsert`, id: 2, rank: 0 },
        { type: `refetch` },
        { type: `flip`, id: 1 },
        { type: `flip`, id: 3 },
        { type: `upsert`, id: 7, rank: 0 },
        { type: `invalidate` },
        { type: `upsert`, id: 3, rank: 3 },
        { type: `refetch` },
        { type: `flip`, id: 7 },
        { type: `upsert`, id: 3, rank: 3 },
        { type: `refetch` },
      ],
    },
  },

  // A refetch while an optimistic delete persists. The delete is visible, so
  // the loader repairs; that repair's rows and the refetch's rows are held
  // back behind the delete. After the release, removing row 1's marker must
  // page past rows the repair released. Query DB answers those pages from
  // its cache synchronously, and the loader used to stop after one: it
  // treated rows 2 and 7 as loaded, and the window showed [3, 0] instead of
  // [3, 2]. That reproduced with this oracle's report and overlap changes
  // reverted; the fix that resumes a continuation after a synchronous answer
  // closed it. The generated grammar now holds deletes too.
  {
    name: `a refetch during a held optimistic delete keeps the window right after release`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 2,
        offset: 0,
      },
      initial: [
        { id: 1, rank: 2, marked: true },
        { id: 7, rank: 1, marked: true },
        { id: 0, rank: 0, marked: true },
        { id: 2, rank: 1, marked: true },
        { id: 3, rank: 1, marked: true },
      ],
      history: [
        { type: `observe`, id: 0 },
        { type: `upsert`, id: 7, rank: 0 },
        { type: `hold`, kind: `delete`, id: 0 },
        { type: `refetch` },
        { type: `release` },
        { type: `flip`, id: 1 },
        { type: `hold`, kind: `update`, id: 0 },
        { type: `release` },
      ],
    },
  },

  // Found by the random campaign. A Query invalidation lets another consumer
  // observe row 1 before the backend deletes it, and the final refetch applies
  // while an optimistic update holds source publication back. The public law
  // is unchanged: after release, the ordered window equals the pure backend
  // window, regardless of which consumer previously observed a deleted row.
  {
    name: `a held refetch removes a deleted row owned by an observed query`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        terms: 1,
        orderKey: `rank`,
        pageCap: undefined,
        limit: 1,
        offset: 1,
      },
      initial: [
        { id: 1, rank: 0, marked: true },
        { id: 0, rank: 0, marked: false },
      ],
      history: [
        { type: `hold`, kind: `update`, id: 0 },
        { type: `upsert`, id: 2, rank: 0 },
        { type: `refetch` },
        { type: `release` },
        { type: `flip`, id: 0 },
        { type: `upsert`, id: 0, rank: 1 },
        { type: `observe`, id: 1 },
        { type: `invalidate` },
        { type: `delete`, id: 1 },
        { type: `hold`, kind: `update`, id: 0 },
        { type: `refetch` },
        { type: `release` },
      ],
    },
  },

  // This is the exact reduced CI history. It has no separate expected
  // answer: both the window and latent coverage use the shared model.
  {
    name: `keeps coverage when a held page keeps its key and moves earlier`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        terms: 1,
        orderKey: `rank`,
        pageCap: undefined,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: 1, rank: 5, marked: false },
        { id: 0, rank: 0, marked: false },
      ],
      history: [
        { type: `hold`, kind: `delete`, id: 0 },
        { type: `upsert`, id: 0, rank: 0 },
        { type: `invalidate` },
        { type: `upsert`, id: 0, rank: 1 },
        { type: `upsert`, id: 2, rank: 0 },
        { type: `refetch` },
        { type: `release` },
        { type: `upsert`, id: 0, rank: 0 },
        { type: `refetch` },
      ],
    },
  },

  // An offset-only provider must fill a joined window at preload: the
  // offset regression that the loader's prefix count fixed.
  {
    name: `an offset-only provider fills a joined window at preload`,
    testCase: {
      scenario: {
        encoding: `offset`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: undefined,
        terms: 1,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: 0, rank: 0, marked: true },
        { id: 1, rank: 0, marked: false },
        { id: 2, rank: 0, marked: false },
      ],
      history: [],
    },
  },

  // A query function that drains physical provider pages before fulfilling
  // demand keeps a moved row in the window after a refetch.
  {
    name: `draining capped provider pages keeps a moved row in the window after refetch`,
    testCase: {
      scenario: {
        encoding: `cursor`,
        functionKey: false,
        orderKey: `rank`,
        pageCap: 2,
        terms: 1,
        limit: 2,
        offset: 1,
      },
      initial: [
        { id: 0, rank: 1, marked: true },
        { id: 1, rank: 0, marked: false },
      ],
      history: [
        { type: `flip`, id: 7 },
        { type: `upsert`, id: 2, rank: 1 },
        { type: `upsert`, id: 7, rank: 0 },
        { type: `refetch` },
        { type: `delete`, id: 3 },
        { type: `invalidate` },
        { type: `upsert`, id: 3, rank: 1 },
        { type: `upsert`, id: 0, rank: 0 },
      ],
    },
  },

  // Found by the random campaign (seed -1082006397). When an ordered repair
  // with offset > 0 reads an empty backend, its continuation used to issue a
  // second, smaller from-start page (`limit` instead of `offset + limit`),
  // overwriting the repair's larger prefix record and leaving both first-page
  // leases held for every later unchanged refetch.
  // Source: https://github.com/TanStack/db/issues/2648
  ...encodings.map((encoding): FixedHistory => ({
    name: `an empty ordered repair with a positive offset keeps one first page (${encoding} encoding)`,
    testCase: {
      scenario: {
        encoding,
        functionKey: false,
        terms: 1,
        orderKey: `rank`,
        pageCap: undefined,
        limit: 1,
        offset: 1,
      },
      initial: [
        { id: 6, rank: 0, marked: false },
        { id: 2, rank: 0, marked: false },
      ],
      history: [
        { type: `delete`, id: 2 },
        { type: `invalidate` },
        { type: `delete`, id: 6 },
        { type: `refetch` },
      ],
    },
  })),
]

// Each fixed history runs the shared driver and comparison. A premise or
// report count that the history names is checked after the comparison.
async function runFixedHistory(
  history: FixedHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let observation: Observation
  // Only these two existing no-hold cursor histories use factual completion.
  // W3 additionally observes the actual adapter-held roster; neither history's
  // input, model or original comparison changes. Held histories keep their path.
  const w3Roster =
    history.name ===
    `shows a row that ties at a page's new, earlier end (cursor encoding)`
  if (
    history.name ===
      `loads a row that moved between two served pages before it joins the window (cursor encoding)` ||
    w3Roster
  ) {
    const completion = createPrefixCompletion(observe)
    try {
      observation = await checkCase(
        history.testCase,
        (run, checkpoint, command) => {
          recordPrefixFacts(run, checkpoint, command, completion, observe)
          if (w3Roster) {
            run.recordOrderedRoster(checkpoint)
            observe(`diagnostic ordered health ${checkpoint}`, run.health())
          }
        },
        undefined,
        completion,
        w3Roster ? observe : undefined,
      )
    } finally {
      completion.restoreClock()
    }
  } else {
    observation = await checkCase(history.testCase)
  }
  if (history.laggingRefetchAfterContinuation)
    expect(observation.reachedLaggingRefetchAfterContinuation).toBe(true)
  if (history.reports !== undefined)
    expect(observation.reports).toBe(history.reports)
}

// ## Named fixed procedures
//
// These histories need steps that the command language does not name: an
// optimistic update held across specific applies, the requests that one
// refetch starts, a failed change application, a provider that breaks the
// request contract, or provider failures after a given request. Each runs the
// production driver (`startRun`) and compares the public window with the
// model (`expectedWindow`), or checks the law that its comment states.
type FixedProcedure =
  | { name: string; procedure: `held update between page ends` }
  | { name: string; procedure: `bounded reproof`; terms: 1 | 2 }
  | { name: string; procedure: `failed page application` }
  | { name: string; procedure: `provider ignores both encodings` }
  | {
      name: string
      procedure: `failed repair and retry`
      encoding: `cursor` | `offset`
    }
  | { name: string; procedure: `current provider refill` }

const fixedProcedures: Array<FixedProcedure> = [
  {
    name: `shows a row that lands between a page's new and old end while an optimistic update persists`,
    procedure: `held update between page ends`,
  },
  ...([1, 2] as const).map((terms): FixedProcedure => ({
    name: `a refetch that moves a first page's end proves the window again with bounded reads (${terms} order terms)`,
    procedure: `bounded reproof`,
    terms,
  })),
  {
    name: `a refetch whose page application fails keeps the last window until the next refetch`,
    procedure: `failed page application`,
  },
  {
    name: `a refetch settles when the provider honors neither cursor nor offset`,
    procedure: `provider ignores both encodings`,
  },
  ...encodings.map((encoding): FixedProcedure => ({
    name: `keeps the last window when the repair fails, and the retry restores it (${encoding} encoding)`,
    procedure: `failed repair and retry`,
    encoding,
  })),
  {
    name: `a current provider refills a joined window after a marker removal`,
    procedure: `current provider refill`,
  },
]

// The same shape as the filtered page-end history while an optimistic update
// persists. The Collection
// accepts the refetched rows at once but holds them back until the update
// settles, so the report arrives while the old rows are still visible.
// Other live queries hold rows 0, 1 and 2, so row 0 stays after it leaves
// the page and no delete starts the loader's own repair. Once the rows
// apply, unmarked row 4 heads the page and row 3 sorts between it and
// row 0; only a repair after the rows become visible can load row 3.
async function runHeldUpdateBetweenPageEnds(): Promise<void> {
  const scenario: Scenario = {
    encoding: `cursor`,
    functionKey: false,
    orderKey: `rank`,
    pageCap: undefined,
    terms: 1,
    limit: 1,
    offset: 0,
  }
  const run = await startRun({
    scenario,
    initial: [
      { id: 0, rank: 1, marked: true },
      { id: 1, rank: 0, marked: true },
      { id: 2, rank: 0, marked: true },
      { id: 3, rank: 0, marked: true },
    ],
    history: [],
  })
  let primary: unknown
  try {
    for (const id of [0, 1, 2]) await run.apply({ type: `observe`, id })
    await run.apply({ type: `upsert`, id: 3, rank: 1 })
    await run.apply({ type: `upsert`, id: 4, rank: 1 })
    const release = run.holdUpdate(1)
    await run.apply({ type: `refetch` })
    await release()
    expect(run.windowIds()).toEqual(
      expectedWindow(run.backend, run.markers, scenario),
    )
  } catch (error) {
    primary = error
  }
  const failures = await run.cleanup()
  if (primary !== undefined) throw primary
  expect(failures).toEqual([])
}

// The ordinary insert into a top-N list. The page's end moves earlier, so
// Query DB reports, but every window row is in the window's own first page.
// The tie the loader read belongs to the old end, so its rows prove
// nothing about rows that tie with the new end. The loader proves the
// window again with bounded reads (a repair, or the new end's tie; the
// shape is the loader's choice), reads nothing unbounded, and retires the
// requests it replaces, so the Query count stays the same.
async function runBoundedReproof(terms: 1 | 2): Promise<void> {
  const scenario: Scenario = {
    encoding: `cursor`,
    functionKey: false,
    orderKey: `rank`,
    pageCap: undefined,
    terms,
    limit: 2,
    offset: 0,
  }
  const run = await startRun({
    scenario,
    initial: [3, 2, 1, 0].map((rank, id) => ({ id, rank, marked: true })),
    history: [],
  })
  let primary: unknown
  try {
    await run.apply({ type: `upsert`, id: 5, rank: 5 })
    await run.apply({ type: `flip`, id: 5 })
    const queries = run.cachedQueries()
    const activeBefore = run.activeQueries()
    const requestsBefore = run.requests.length
    await run.apply({ type: `refetch` })
    expect(run.windowIds()).toEqual(
      expectedWindow(run.backend, run.markers, scenario),
    )
    const extra = run.requests.slice(requestsBefore + queries)
    expect(extra.length).toBeGreaterThan(0)
    // Every read is bounded: an ordered prefix with a limit, or a tie
    // that reads equal leading values. None reads the full source.
    for (const request of extra) {
      expect(request.limit !== undefined || request.where !== undefined).toBe(
        true,
      )
    }
    expect(run.activeQueries()).toBe(activeBefore)
  } catch (error) {
    primary = error
  }
  const failures = await run.cleanup()
  if (primary !== undefined) throw primary
  expect(failures).toEqual([])
}

// A change subscriber throws while the refetched first page commits, so
// that page's rows do not apply. The window then shows its last result or
// the right one, and the next refetch must restore it.
async function runFailedPageApplication(): Promise<void> {
  const scenario: Scenario = {
    encoding: `cursor`,
    functionKey: false,
    orderKey: `rank`,
    pageCap: undefined,
    terms: 1,
    limit: 2,
    offset: 0,
  }
  const run = await startRun({
    scenario,
    initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
    history: [],
  })
  let primary: unknown
  try {
    for (const command of [
      { type: `flip`, id: 10 },
      { type: `upsert`, id: 5, rank: 0 },
      { type: `flip`, id: 5 },
      { type: `upsert`, id: 6, rank: 0 },
    ] as const) {
      await run.apply(command)
    }
    const last = run.windowIds()
    run.failNextApplication()
    await run.refetch({ throwOnError: false })
    await settle()
    const expected = expectedWindow(run.backend, run.markers, scenario)
    expect([last, expected]).toContainEqual(run.windowIds())
    await run.apply({ type: `refetch` })
    expect(run.windowIds()).toEqual(expected)
  } catch (error) {
    primary = error
  }
  const failures = await run.cleanup()
  if (primary !== undefined) throw primary
  expect(failures).toEqual([])
}

// A provider that honors neither encoding returns the same page for every
// continuation. That breaks the request contract, but a refetch must still
// settle, and the loader must not keep requesting.
async function runProviderIgnoringBothEncodings(): Promise<void> {
  const run = await startRun({
    scenario: {
      encoding: `cursor`,
      functionKey: false,
      orderKey: `rank`,
      pageCap: undefined,
      terms: 1,
      limit: 1,
      offset: 0,
    },
    // With one order term the fixture rank is `rank * 100 + id`: 3, 2, 1, 0.
    initial: [3, 2, 1, 0].map((id) => ({ id, rank: 0, marked: id === 0 })),
    history: [],
  })
  try {
    // Both encodings continue a finite ordered request. The driver records the
    // actual provider encoding and retains the raw cursor independently.
    expect(
      run.providerAnswers.some(
        ({ options, actualEncoding }) =>
          (actualEncoding === `cursor` && options.cursor !== undefined) ||
          (actualEncoding === `offset` && (options.offset ?? 0) > 0),
      ),
    ).toBe(true)
    run.setEncoding(`ignore`)
    await run.apply({ type: `upsert`, id: 4, rank: 0 })
    await withDeadline(run.apply({ type: `refetch` }))
    const settled = run.requests.length
    await settle()
    expect(run.requests).toHaveLength(settled)
  } finally {
    await run.cleanup()
  }
}

// Fault injection. The refetch's own page requests succeed, but every later
// request, which is the read that repairs the window, fails. The window
// shows no other result than its last one or the right one, and the refetch
// starts no full-source request. Once the provider recovers, the loader's
// automatic retry restores it.
async function runFailedRepairAndRetry(
  encoding: `cursor` | `offset`,
): Promise<void> {
  const testCase: Case = {
    scenario: {
      encoding,
      functionKey: false,
      orderKey: `rank`,
      pageCap: undefined,
      terms: 1,
      limit: 2,
      offset: 0,
    },
    initial: [10, 4, 1, 0].map((id) => ({ id, rank: 0, marked: true })),
    history: [
      { type: `flip`, id: 10 },
      { type: `upsert`, id: 5, rank: 0 },
      { type: `flip`, id: 5 },
      { type: `upsert`, id: 6, rank: 0 },
    ],
  }
  const run = await startRun(testCase)
  const loggedError = vi.spyOn(console, `error`).mockImplementation(() => {})
  try {
    for (const command of testCase.history) await run.apply(command)
    const before = run.windowIds()
    const requestsBefore = run.requests.length
    // Let each tracked Query refetch once, then fail everything after.
    run.failAfter(run.cachedQueries())
    await run.apply({ type: `refetch` })
    // A failed repair publishes no other window: the result is the last
    // window, or the right one when the refetched pages alone fix it, as
    // they do for a provider that honors only the offset.
    const expected = expectedWindow(run.backend, run.markers, testCase.scenario)
    expect([before, expected]).toContainEqual(run.windowIds())
    expect(
      run.requests
        .slice(requestsBefore)
        .some(
          (options) =>
            options.where === undefined &&
            options.orderBy === undefined &&
            options.limit === undefined &&
            options.cursor === undefined,
        ),
    ).toBe(false)
    // The provider recovers; the loader's automatic retry (250 ms, then
    // 500 ms) restores the window.
    run.failAfter(undefined)
    await new Promise((resolve) => setTimeout(resolve, 900))
    await settle()
    expect(run.windowIds()).toEqual(
      expectedWindow(run.backend, run.markers, testCase.scenario),
    )
  } finally {
    loggedError.mockRestore()
    await run.cleanup()
  }
}

// This trace was a known defect: after a joined-side removal the loader
// stopped refilling. A repair's retirement removed a row the loader had
// sent, which discarded the repair's boundary, and paging restarted from
// the start of the order. It now passes.
async function runCurrentProviderRefill(): Promise<void> {
  const testCase: Case = {
    scenario: {
      encoding: `cursor`,
      functionKey: false,
      orderKey: `rank`,
      pageCap: undefined,
      terms: 1,
      limit: 2,
      offset: 0,
    },
    initial: [
      { id: 5, rank: 2, marked: true },
      { id: 1, rank: 2, marked: false },
      { id: 3, rank: 2, marked: false },
    ],
    history: [
      { type: `flip`, id: 2 },
      { type: `upsert`, id: 7, rank: 5 },
      { type: `delete`, id: 1 },
      { type: `refetch` },
      { type: `flip`, id: 1 },
      { type: `flip`, id: 7 },
      { type: `upsert`, id: 1, rank: 1 },
      { type: `upsert`, id: 2, rank: 0 },
      { type: `upsert`, id: 6, rank: 1 },
      { type: `upsert`, id: 7, rank: 3 },
      { type: `flip`, id: 2 },
      { type: `refetch` },
      // The provider is current here; removing 7's marker must refill.
      { type: `flip`, id: 7 },
    ],
  }
  const run = await startRun(testCase)
  try {
    for (const command of testCase.history) await run.apply(command)
    expect(run.windowIds()).toEqual(
      expectedWindow(run.backend, run.markers, testCase.scenario),
    )
  } finally {
    await run.cleanup()
  }
}

async function runFixedProcedure(history: FixedProcedure): Promise<void> {
  switch (history.procedure) {
    case `held update between page ends`:
      return runHeldUpdateBetweenPageEnds()
    case `bounded reproof`:
      return runBoundedReproof(history.terms)
    case `failed page application`:
      return runFailedPageApplication()
    case `provider ignores both encodings`:
      return runProviderIgnoringBothEncodings()
    case `failed repair and retry`:
      return runFailedRepairAndRetry(history.encoding)
    case `current provider refill`:
      return runCurrentProviderRefill()
  }
}

const property = `query-db.refetch-ordered-prefix`

describe(`query-db on-demand refetch keeps served ordered prefixes whole`, () => {
  // The named fixed histories and procedures replay the generated
  // campaign's law through the same driver and comparison.
  oracleProperty({
    id: `query-db.refetch-ordered-prefix-fixed`,
    law: {
      statement: `After refetch and Query invalidation settle, the public window and source prefix match the current backend rows.`,
      authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
      limits: `Named regressions that the generated command grammar cannot produce; each is replayed through the same driver and comparison.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: fixedHistories,
    label: ({ name }) => name,
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, () =>
        runFixedHistory(history, observe),
      ),
    check: (_history, _observations, verdict) => verdict,
  })

  oracleProperty({
    id: `query-db.refetch-ordered-prefix-cases`,
    law: {
      statement: `After refetch and Query invalidation settle, the public window and source prefix match the current backend rows.`,
      authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
      limits: `Named procedures with a held update, request counts, a failed change application, a contract-breaking provider, or provider failures, which the command grammar cannot express; each runs the same production driver and model.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: fixedProcedures,
    label: ({ name }) => name,
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, () => runFixedProcedure(history)),
    check: (_history, _observations, verdict) => verdict,
  })

  const endProperty = `query-db.refetch-held-page-end`
  describe(`generated same-key page shifts`, () => {
    const states = [
      `earlier end during hold`,
      `delete-held gap reported and repaired`,
    ] as const
    let counts = new Map<(typeof states)[number], number>()
    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail` ||
        oracleReplayRequested()
      )
        return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(24)
      console.info(endProperty, task.name, Object.fromEntries(counts))
    })
    oracleProperty({
      id: endProperty,
      law: {
        statement: `A held page whose keys stay the same and end moves earlier preserves the refetched window and source prefix.`,
        authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
        limits: `The existing controlled Query provider, bounded histories, and public window/source-prefix checkpoints; no new generator dimensions.`,
      },
      // What this oracle owns: the on-demand Query collection's refetch and the ordered
      // prefix it serves (queryCollectionOptions and the loader it builds).
      owns: [
        `src/query.ts#queryCollectionOptions`,
        `src/query-sync.ts`,
        `src/query-extensions.ts`,
      ],
      histories: {
        arbitrary: sameKeyEndCaseArbitrary,
        runs: 24,
        fixedSeeds: [20261102],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          const observation = await withDeadline(checkCase(history))
          if (observation.reachedSameKeyEarlierEndDuringHold)
            counts.set(
              `earlier end during hold`,
              counts.get(`earlier end during hold`)! + 1,
            )
          if (observation.reachedDeleteHeldGapReportAndRepair)
            counts.set(
              `delete-held gap reported and repaired`,
              counts.get(`delete-held gap reported and repaired`)! + 1,
            )
        }),
      check: (_history, _observations, verdict) => verdict,
      timeout: 120_000,
    })
  })

  // These widths and adjacent hold regimes cannot depend on a random seed.
  // Every case still uses the shared model, provider and public comparison.
  // At every width and offset, a delete hold whose boundary moves earlier
  // must reach the reported and repaired gap.
  oracleProperty({
    id: `query-db.refetch-held-page-end-structural`,
    law: {
      statement: `A held page whose keys stay the same and end moves earlier preserves the refetched window and source prefix.`,
      authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
      limits: `The 48 structural page-end histories: widths 1 to 3, offsets 0 and 1, a delete, update, other-row delete or no hold, and an earlier or later boundary, with two order terms, a function Query key and explicit refetches.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      enumerated: pageEndStructuralHistories,
      states: pageEndStructuralStates,
    },
    label: ({ limit, offset, hold, direction }) =>
      `same-key boundary shifts preserve coverage across widths and hold regimes: limit ${limit} offset ${offset} hold ${hold} ${direction}`,
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) => {
      const { limit, offset, hold, direction } = history
      let observation: Observation | undefined
      await observeComparison(history, observe, async () => {
        observation = await checkCase(
          pageEndCase(
            {
              limit,
              offset,
              terms: 2,
              functionKey: true,
              refresh: `refetch`,
              gapRank: 2,
              firstId: 3,
            },
            hold === `none` ? undefined : hold,
            direction,
          ),
        )
      })
      if (
        hold === `delete` &&
        direction === `earlier` &&
        observation!.reachedDeleteHeldGapReportAndRepair
      )
        observe(`reach`, `delete-held gap width ${limit} offset ${offset}`)
    },
    check: (_history, _observations, verdict) => verdict,
    timeout: 120_000,
  })

  // The premise-directed campaign for the skip under a hold. Its reach
  // witness requires refetches that report while a hold is running.
  describe(`generated refetch histories under a hold`, () => {
    let reachedReport = 0
    beforeEach(() => {
      reachedReport = 0
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail` ||
        oracleReplayRequested()
      )
        return
      expect(
        reachedReport,
        `refetches that report during a hold`,
      ).toBeGreaterThan(0)
    })
    // Keep the original fixed 40-history campaign. Native registration also
    // supplies a fresh campaign over the same grammar and judgment.
    oracleProperty({
      id: `query-db.refetch-held-report`,
      law: {
        statement: `A refetch that reports while optimistic writes hold source rows preserves its source prefix after release.`,
        authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
        limits: `The existing controlled Query provider, bounded histories, and public window/source-prefix checkpoints; no new generator dimensions.`,
      },
      owns: [
        `src/query.ts#queryCollectionOptions`,
        `src/query-sync.ts`,
        `src/query-extensions.ts`,
      ],
      histories: {
        arbitrary: heldCaseArbitrary,
        runs: 40,
        fixedSeeds: [20261015],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          const observation = await withDeadline(checkCase(history))
          if (observation.reachedReportDuringHold) reachedReport++
        }),
      check: (_history, _observations, verdict) => verdict,
      timeout: 120_000,
    })
  })

  describe(`generated refetch histories`, () => {
    oracleProperty({
      id: property,
      law: {
        statement: `After refetch and Query invalidation settle, the public window and source prefix match the current backend rows.`,
        authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
        limits: `Controlled Query provider; cursor/offset encodings, absent/positive physical page caps drained before fulfillment, bounded command histories and primitive reach recipes; current-provider window/source-prefix cuts, not real-server conformance.`,
      },
      owns: [
        `src/query.ts#queryCollectionOptions`,
        `src/query-sync.ts`,
        `src/query-extensions.ts`,
      ],
      histories: {
        arbitrary: generalHistory,
        runs: 80,
        fixedSeeds: [20261013],
        states: generalStates,
        constructed: generalConstructions,
      },
      resolve: resolveGeneralHistory,
      model: (history, observations) =>
        recordedComparison(
          history,
          observations.filter((o) => o.checkpoint !== `reach`),
        ),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          await withDeadline(
            checkCase(history, (_run, _checkpoint, _command, reached) => {
              for (const state of generalStates)
                if (reached[state]) observe(`reach`, state)
            }),
          )
        }),
      check: (history, observations, verdict) =>
        checkRequiredReach(
          generalRequirements.get(history) ?? [],
          observations,
          verdict,
        ),
      timeout: 120_000,
    })
  })
})

// ## Acquisition-boundary histories
//
// Keep the pure window and coverage model. These constructed histories reach
// offset continuation, drained capped endpoint pages, an empty cursor page that
// becomes nonempty on refetch, and a real optimistic hold across that refetch.
// Reach comes from actual provider answers and public operation state before
// the same comparison rejects a defect; a case's family name earns no reach.
const boundaryRequirements = new WeakMap<object, ReadonlyArray<string>>()
function requireBoundaryState(
  history: BoundaryHistory,
  state: string,
): BoundaryHistory {
  boundaryRequirements.set(history, [state])
  return history
}
function resolveRequiredBoundary(history: BoundaryHistory): Case {
  const plan = resolveBoundaryHistory(history)
  boundaryRequirements.set(plan, boundaryRequirements.get(history) ?? [])
  return plan
}
// Check every generated construction against actual observations, including
// outputs that the framework does not associate with a named construction unit.
function checkRequiredReach(
  required: ReadonlyArray<string>,
  observations: ReadonlyArray<OracleObservation>,
  verdict: Verdict,
): Verdict {
  // A failed public operation owes no later construction state. Preserve its
  // semantic judgment before checking reach on histories that otherwise pass.
  if (verdict.kind === `violation`) return verdict
  // Leave setup/runtime failures with no semantic judgment to the driver.
  const judgment = observations.find((o) => o.checkpoint !== `reach`)
  if (judgment === undefined) return verdict
  const reached = new Set(
    observations.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  const missing = required.filter((state) => !reached.has(state))
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: judgment.checkpoint,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : verdict
}
function checkBoundaryReach(
  history: Case,
  observations: ReadonlyArray<OracleObservation>,
  verdict: Verdict,
): Verdict {
  return checkRequiredReach(
    boundaryRequirements.get(history) ?? [],
    observations,
    verdict,
  )
}
const boundaryStates = [
  `offset continuation answered`,
  `provider cap drained before fulfillment`,
  `empty continuation reanswered`,
  `refresh during optimistic hold`,
  ...emptyPageReceivingRoutes.map(emptyPageRouteState),
] as const

function observeBoundaryState(
  run: Run,
  command: Command | undefined,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  if (
    run.providerAnswers.some(
      ({ options, actualEncoding }) =>
        actualEncoding === `offset` && (options.offset ?? 0) > 0,
    )
  ) {
    observe(`reach`, `offset continuation answered`)
  }
  observe(
    `continuation encodings`,
    run.providerAnswers
      .filter(
        ({ options }) =>
          options.cursor !== undefined || (options.offset ?? 0) > 0,
      )
      .map(({ options, encoding, actualEncoding }) => ({
        configured: encoding,
        actual: actualEncoding,
        offset: options.offset ?? 0,
      })),
  )
  if (
    run.providerAnswers.some(
      ({ options, rows, physicalPages, exhausted }) =>
        options.orderBy !== undefined &&
        options.limit !== undefined &&
        physicalPages > 1 &&
        (rows.length >= options.limit || exhausted),
    )
  ) {
    observe(`reach`, `provider cap drained before fulfillment`)
  }
  if (run.emptyContinuationReanswers() > 0) {
    observe(`reach`, `empty continuation reanswered`)
    for (const route of run.emptyContinuationRoutes())
      observe(`reach`, emptyPageRouteState(route))
  }
  if (
    (command?.type === `refetch` || command?.type === `invalidate`) &&
    run.holding()
  ) {
    observe(`reach`, `refresh during optimistic hold`)
  }
}

oracleProperty({
  id: `query-db.refetch-boundary-histories`,
  law: {
    statement: `For every settled current ordered refetch, the public window and its source prefix equal the current backend result, including offset-only transport and capped provider pages drained before demand fulfillment.`,
    authority: `LoadSubset contract and query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication. Query Collection guide: Server pagination with live queries; maintainer decision, 2026-11-24: finite ordered requests fulfill their limit or exhaust the source.`,
    limits: `Controlled real QueryClient/Query Collection receiving path, numeric ranks, one joined marker per row and four bounded acquisition histories; no native multi-tab or real-server claim.`,
  },
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
  histories: {
    arbitrary: boundaryHistory,
    runs: 40,
    fixedSeeds: [20261123],
    states: boundaryStates,
    constructed: [
      {
        name: `offset-only joined continuation`,
        enters: [`offset continuation answered`],
        build: (h: BoundaryHistory) =>
          requireBoundaryState(
            { ...h, family: `offset` },
            `offset continuation answered`,
          ),
      },
      {
        name: `drains capped provider pages for joined repair`,
        enters: [`provider cap drained before fulfillment`],
        build: (h: BoundaryHistory) =>
          requireBoundaryState(
            {
              ...h,
              family: `cap`,
              refresh: `refetch`,
            },
            `provider cap drained before fulfillment`,
          ),
      },
      {
        name: `empty cursor page gains a leading tie`,
        enters: [`empty continuation reanswered`],
        build: (h: BoundaryHistory) =>
          requireBoundaryState(
            {
              ...h,
              family: `empty-page`,
              refresh: `refetch`,
            },
            `empty continuation reanswered`,
          ),
      },
      {
        name: `delete hold across refetch`,
        enters: [`refresh during optimistic hold`],
        build: (h: BoundaryHistory) =>
          requireBoundaryState(
            { ...h, family: `held` },
            `refresh during optimistic hold`,
          ),
      },
      ...emptyPageReceivingRoutes.map((route) => ({
        name: emptyPageRouteState(route),
        enters: [`empty continuation reanswered`, emptyPageRouteState(route)],
        build: (h: BoundaryHistory) => {
          const built: BoundaryHistory = {
            ...h,
            family: `empty-page`,
            ...route,
          }
          boundaryRequirements.set(built, [
            `empty continuation reanswered`,
            emptyPageRouteState(route),
          ])
          return built
        },
      })),
    ],
    fixed: ([`offset`, `cap`, `empty-page`, `held`] as const).map((family) => ({
      name: `${family} boundary regression`,
      history: {
        family,
        firstId: 0,
        firstRank: 0,
        functionKey: false,
        refresh: `refetch` as const,
        skipped: 2,
      },
    })),
  },
  resolve: resolveRequiredBoundary,
  // Reach metadata is separate from the recorded semantic judgment. The
  // existing adapter selects the latter by its explicit observation tag.
  model: (history, observations) =>
    recordedComparison(
      history,
      observations.filter(({ checkpoint }) => checkpoint !== `reach`),
    ),
  driver: (history, observe) =>
    observeComparison(history, observe, () =>
      checkCase(history, (run, _checkpoint, command) =>
        observeBoundaryState(run, command, observe),
      ),
    ),
  check: checkBoundaryReach,
})

// The prefix comparison can fail before a following marker change. This
// property preserves the same window judgment at that later public cut,
// rather than swallowing a prefix failure to reach it. The full-prefix
// property above remains independent and still rejects the earlier omission.
oracleProperty({
  id: `query-db.refetch-marker-window`,
  law: {
    statement: `For every current-provider marker change after refetch, the public ordered window equals backend rows selected by the current markers.`,
    authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; joined-side changes recheck ordered demand.`,
    limits: `The two-term empty-page refetch history and a subsequent marker insertion through a controlled Query provider; the paired boundary property separately checks latent source coverage.`,
  },
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
  histories: {
    arbitrary: boundaryHistoryFor(`empty-page`),
    runs: 40,
    fixedSeeds: [20261123],
    states: [
      `marker change after empty-page refetch`,
      ...emptyPageReceivingRoutes.map(markerRouteState),
    ],
    constructed: [
      {
        name: `mark the tied row after its cursor page refetches`,
        enters: [`marker change after empty-page refetch`],
        build: (h: BoundaryHistory) =>
          requireBoundaryState(
            {
              ...h,
              family: `empty-page`,
              refresh: `refetch`,
            },
            `marker change after empty-page refetch`,
          ),
      },
      ...emptyPageReceivingRoutes.map((route) => ({
        name: markerRouteState(route),
        enters: [
          `marker change after empty-page refetch`,
          markerRouteState(route),
        ],
        build: (h: BoundaryHistory) => {
          const built: BoundaryHistory = {
            ...h,
            family: `empty-page`,
            ...route,
          }
          boundaryRequirements.set(built, [
            `marker change after empty-page refetch`,
            markerRouteState(route),
          ])
          return built
        },
      })),
    ],
    fixed: [
      {
        name: `empty-page refetch followed by marker insertion`,
        history: {
          family: `empty-page`,
          firstId: 0,
          firstRank: 0,
          functionKey: false,
          refresh: `refetch`,
          skipped: 2,
        },
      },
    ],
  },
  resolve: resolveRequiredBoundary,
  model: (history, observations) =>
    recordedComparison(
      history,
      observations.filter(({ checkpoint }) => checkpoint !== `reach`),
    ),
  driver: (history, observe) =>
    observeComparison(history, observe, async () => {
      const run = await startRun(history)
      let primary: unknown
      try {
        checkWindow(run, history.scenario, `after preload`)
        let current = true
        for (const [step, command] of history.history.entries()) {
          await run.apply(command)
          if (
            command.type === `upsert` ||
            command.type === `delete` ||
            command.type === `label`
          )
            current = false
          if (command.type === `refetch` || command.type === `invalidate`)
            current = true
          if (
            current &&
            command.type === `flip` &&
            run.emptyContinuationReanswers() > 0
          ) {
            observe(`reach`, `marker change after empty-page refetch`)
            for (const route of run.emptyContinuationRoutes())
              observe(`reach`, markerRouteState(route))
          }
          if (current && !run.holding())
            checkWindow(
              run,
              history.scenario,
              `after ${command.type} at step ${step}`,
            )
        }
      } catch (error) {
        primary = error
      }
      const failures = await run.cleanup()
      if (primary !== undefined) {
        if (failures.length)
          throw new AggregateError(
            [primary, ...failures],
            `window history and cleanup failed`,
            { cause: primary },
          )
        throw primary
      }
      if (failures.length)
        throw new AggregateError(failures, `window history cleanup failed`)
    }),
  check: checkBoundaryReach,
})

// ## Successful shared Query health
//
// Rows and fetch fulfillment alone cannot reveal an application failure that
// happens after those rows commit. For these entirely successful histories,
// ARCHITECTURE law 16 predicts no failureReason or error. Record public health
// after every action, so a later adapter refetch cannot erase an earlier
// spurious problem. The existing window and source-prefix judgment is reused.
const sharedQueryRequirements = new WeakMap<object, ReadonlyArray<string>>()
const sharedQueryState = (functionKey: boolean) =>
  `metadata-free shared ordered Query with ${functionKey ? `function` : `static`} key`
const sharedQueryStates = [false, true].map(sharedQueryState)
const healthCheckpoint = (checkpoint: string) =>
  checkpoint.startsWith(`shared Query health `)

oracleProperty({
  id: `query-db.refetch-shared-query-health`,
  law: {
    statement: `For every successful exact-demand fetch shared with an ordered Query Collection, the public window and source prefix stay current and no health problem is introduced.`,
    authority: `Query Collection guide: shared Query documents, Extending Meta and Using Query Key Builders; query/live/ARCHITECTURE.md normative law 16, Status and the health tree.`,
    limits: `On-demand ordered Query Collections, cursor/offset encodings, static/function keys, one or two order terms, widths 1 to 3 and repeated payload-only edits. Each external fetch supplies the complete captured exact demand, with omitted or preserved metadata. No provider failure, optimistic hold or autonomous page-order change is modeled here.`,
  },
  owns: [
    `src/query.ts#queryCollectionOptions`,
    `src/query-sync.ts`,
    `src/query-extensions.ts`,
  ],
  histories: {
    arbitrary: sharedQueryHistory,
    runs: 40,
    fixedSeeds: [20261124],
    states: sharedQueryStates,
    constructed: [false, true].map((functionKey) => ({
      name: sharedQueryState(functionKey),
      enters: [sharedQueryState(functionKey)],
      build: (history: SharedQueryHistory): SharedQueryHistory => {
        const built: SharedQueryHistory = {
          ...history,
          functionKey,
          metadata: `omitted`,
        }
        sharedQueryRequirements.set(built, [sharedQueryState(functionKey)])
        return built
      },
    })),
    fixed: [
      {
        name: `a successful shared fetch without adapter metadata`,
        history: {
          firstId: 0,
          firstRank: 0,
          functionKey: false,
          encoding: `cursor` as const,
          terms: 1 as const,
          width: 2,
          metadata: `omitted` as const,
          labels: [`updated`],
        },
      },
      {
        name: `a successful shared fetch preserves adapter metadata`,
        history: {
          firstId: 3,
          firstRank: 1,
          functionKey: true,
          encoding: `offset` as const,
          terms: 2 as const,
          width: 1,
          metadata: `preserved` as const,
          labels: [`updated`, `again`],
        },
      },
    ],
  },
  resolve: (history) => {
    const plan = resolveSharedQueryHistory(history)
    sharedQueryRequirements.set(
      plan,
      sharedQueryRequirements.get(history) ?? [],
    )
    return plan
  },
  model: (history, observations) =>
    recordedComparison(
      history,
      observations.filter(
        ({ checkpoint }) =>
          checkpoint !== `reach` && !healthCheckpoint(checkpoint),
      ),
    ),
  driver: (history, observe) =>
    observeComparison(history, observe, () =>
      checkCase(history, (run, checkpoint) => {
        observe(`shared Query health ${checkpoint}`, run.health())
        for (const fetched of run.sharedQueryFetches) {
          if (fetched.metadata === `omitted`)
            observe(`reach`, sharedQueryState(fetched.functionKey))
        }
      }),
    ),
  check: (history, observations, verdict) => {
    const reached = checkRequiredReach(
      sharedQueryRequirements.get(history) ?? [],
      observations.filter(({ checkpoint }) => !healthCheckpoint(checkpoint)),
      verdict,
    )
    if (reached.kind === `violation`) return reached
    // Without the shared judgment, preserve a setup/runtime failure rather
    // than relabeling it as a missing health observation.
    if (
      !observations.some(
        ({ checkpoint }) =>
          checkpoint !== `reach` && !healthCheckpoint(checkpoint),
      )
    )
      return verdict
    const healthObservations = observations.filter(({ checkpoint }) =>
      healthCheckpoint(checkpoint),
    )
    if (healthObservations.length !== history.history.length + 2) {
      return {
        kind: `violation`,
        law: `successful shared Query health`,
        checkpoint: `shared Query health checkpoints`,
        difference: `Expected health after preload and every action, including the final refetch; recorded ${healthObservations.length} observations for ${history.history.length} actions.`,
      }
    }
    for (const observation of healthObservations) {
      const health = observation.value as ReturnType<Run[`health`]>
      if (
        health.source.failureReason !== null ||
        health.source.error !== null ||
        health.window.failureReason !== null ||
        health.window.error !== null
      ) {
        return {
          kind: `violation`,
          law: `successful shared Query health`,
          checkpoint: observation.checkpoint,
          difference: `A successful shared Query fetch introduced a health problem: ${JSON.stringify(health)}`,
        }
      }
    }
    return verdict
  },
  calibrations: [
    {
      name: `rejects a spurious problem despite correct rows`,
      history: { constructed: sharedQueryState(false) },
      law: `successful shared Query health`,
      corrupt: (observations) =>
        observations.map((observation) =>
          healthCheckpoint(observation.checkpoint)
            ? {
                ...observation,
                value: {
                  source: { failureReason: `unexpected failure`, error: null },
                  window: { failureReason: null, error: null },
                },
              }
            : observation,
        ),
    },
    {
      name: `rejects a generated construction missing its shared fetch`,
      history: { constructed: sharedQueryState(false) },
      law: `constructed reach`,
      corrupt: (observations) =>
        observations.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
  ],
  timeout: 120_000,
})
