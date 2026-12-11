// The structural page-end histories of refetch-ordered-prefix-oracle.test.ts.
// Each history names the page width and offset, the hold regime (a delete or
// an update of the boundary row, a delete of another row, or no hold), and
// whether the boundary moves earlier or later. The oracle builds each with
// `pageEndCase` and runs it through its shared driver and comparison. This
// module registers no tests; the grammar-size check is in
// refetch-ordered-prefix.test.ts.
// These additions reconstruct the offset, capped-transport repair, empty-page
// refetch and held-release histories with fresh keys, ranks and Query key
// forms. The resolver emits actions, never expected rows. The existing
// independent window/source-prefix functions still decide every observation.
// Removing the family choice loses a distinct acquisition boundary; removing
// refresh or key form loses a real Query receiving path. A positive cap limits
// physical endpoint pages; the controlled query function drains them before
// fulfilling the requested subset (query-collection.md, Server pagination with
// live queries; maintainer decision, 2026-11-24). Skipped rows vary continuation.
import fc from 'fast-check'
import type { Case } from './refetch-ordered-prefix-driver-oracle'

export type PageEndStructuralHistory = {
  limit: 1 | 2 | 3
  offset: 0 | 1
  hold: `delete` | `update` | `other-delete` | `none`
  direction: `earlier` | `later`
}

export const pageEndStructuralHistories: Array<PageEndStructuralHistory> = (
  [1, 2, 3] as const
).flatMap((limit) =>
  ([0, 1] as const).flatMap((offset) =>
    ([`delete`, `update`, `other-delete`, `none`] as const).flatMap((hold) =>
      ([`earlier`, `later`] as const).map((direction) => ({
        limit,
        offset,
        hold,
        direction,
      })),
    ),
  ),
)

// A delete hold whose boundary moves earlier must report and repair its gap
// at every width and offset.
export const pageEndStructuralStates = [1, 2, 3].flatMap((limit) =>
  [0, 1].map((offset) => `delete-held gap width ${limit} offset ${offset}`),
)

// Keep each acquisition family in its own shrink branch. Crossing families
// could replace a capped-transport repair failure with an offset preload bug.
export function boundaryHistoryFor<
  Family extends `offset` | `cap` | `empty-page` | `held`,
>(family: Family) {
  return fc.record({
    family: fc.constant(family),
    firstId: fc.integer({ min: 0, max: 16 }),
    firstRank: fc.integer({ min: 0, max: 3 }),
    functionKey: fc.boolean(),
    refresh: fc.constantFrom(`refetch` as const, `invalidate` as const),
    skipped: fc.integer({ min: 2, max: 5 }),
  })
}
export const boundaryHistory = fc.oneof(
  { withCrossShrink: false },
  boundaryHistoryFor(`offset`),
  boundaryHistoryFor(`cap`),
  boundaryHistoryFor(`empty-page`),
  boundaryHistoryFor(`held`),
)
export type BoundaryHistory =
  typeof boundaryHistory extends fc.Arbitrary<infer History> ? History : never

export function resolveBoundaryHistory(history: BoundaryHistory): Case {
  const { family, firstId: id, firstRank: rank, functionKey, refresh } = history
  const scenario: Case[`scenario`] = {
    encoding: family === `offset` ? `offset` : `cursor`,
    functionKey,
    terms: family === `empty-page` ? 2 : 1,
    orderKey: `rank`,
    pageCap: family === `cap` ? 2 : undefined,
    limit: family === `cap` ? 2 : 1,
    offset: family === `cap` ? 1 : 0,
  }
  switch (family) {
    case `offset`:
      return {
        scenario,
        initial: Array.from({ length: history.skipped + 1 }, (_, i) => ({
          id: id + i,
          rank,
          marked: i === 0,
        })),
        history: [{ type: refresh }],
      }
    case `cap`:
      return {
        scenario,
        initial: [
          { id, rank: rank + 1, marked: true },
          { id: id + 1, rank, marked: false },
        ],
        history: [
          { type: `flip`, id: id + 7 },
          { type: `upsert`, id: id + 2, rank: rank + 1 },
          { type: `upsert`, id: id + 7, rank },
          { type: refresh },
          { type: `delete`, id: id + 3 },
          { type: `invalidate` },
          { type: `upsert`, id: id + 3, rank: rank + 1 },
          { type: `upsert`, id, rank },
        ],
      }
    case `empty-page`:
      return {
        scenario,
        initial: [
          { id: id + 1, rank, marked: false },
          { id, rank, marked: false },
        ],
        history: [
          { type: `delete`, id: id + 1 },
          { type: `upsert`, id, rank: rank + 1 },
          { type: `invalidate` },
          { type: `upsert`, id: id + 2, rank },
          { type: `upsert`, id: id + 1, rank },
          { type: refresh },
          { type: `flip`, id: id + 2 },
        ],
      }
    case `held`:
      return {
        scenario,
        initial: [
          { id, rank, marked: false },
          { id: id + 1, rank, marked: false },
        ],
        history: [
          { type: `hold`, kind: `delete`, id: id + 1 },
          { type: `upsert`, id: id + 2, rank },
          { type: `upsert`, id: id + 1, rank: rank + 1 },
          { type: refresh },
          { type: `release` },
        ],
      }
  }
}

// This recipe is another legal history in the command grammar's domain. A
// marker departure first establishes continuation; then a backend rank move
// and a held source write make the refetch report over a still-full window.
// Its primitive record also lets native constructions shrink independently
// of the older flattened-rounds arbitrary, without removing any old history.
export const refetchPremiseHistory = fc.record({
  kind: fc.constant(`refetch-premise` as const),
  firstId: fc.integer({ min: 0, max: 5 }),
  firstRank: fc.integer({ min: 0, max: 1 }),
  functionKey: fc.boolean(),
})
export type RefetchPremiseHistory =
  typeof refetchPremiseHistory extends fc.Arbitrary<infer History>
    ? History
    : never

export function resolveRefetchPremise(history: RefetchPremiseHistory): Case {
  const { firstId: id, firstRank: rank, functionKey } = history
  return {
    scenario: {
      encoding: `cursor`,
      functionKey,
      terms: 1,
      orderKey: `rank`,
      pageCap: undefined,
      limit: 1,
      offset: 0,
    },
    initial: [
      { id, rank: rank + 3, marked: true },
      { id: id + 1, rank: rank + 2, marked: true },
      { id: id + 2, rank: rank + 1, marked: true },
    ],
    history: [
      { type: `flip`, id },
      { type: `upsert`, id: id + 1, rank: rank + 4 },
      { type: `hold`, kind: `update`, id },
      { type: `refetch` },
      { type: `release` },
    ],
  }
}

export const emptyPageReceivingRoutes = (
  [`refetch`, `invalidate`] as const
).flatMap((refresh) =>
  [false, true].map((functionKey) => ({ refresh, functionKey })),
)
export function emptyPageRouteState(route: {
  refresh: `refetch` | `invalidate`
  functionKey: boolean
}): string {
  return `empty continuation reanswered via ${route.refresh} with ${route.functionKey ? `function` : `static`} key`
}
export function markerRouteState(route: {
  refresh: `refetch` | `invalidate`
  functionKey: boolean
}): string {
  return `marker change after ${route.refresh} with ${route.functionKey ? `function` : `static`} key`
}

// Shared Query callers may omit adapter metadata without changing the exact
// document they fetch. These histories change payload only: every retained
// ordered demand still has the same membership and boundary, so no page-shift
// report is needed. Width, encoding, key form, order arity and repeated label
// edits vary; preserving metadata is the neighboring successful control.
// Removing the metadata dimension loses the external Query receiving path.
// A caller that reused a key for different request data would be invalid;
// the driver instead fulfills each captured immutable request exactly.
export const sharedQueryHistory = fc.record({
  firstId: fc.integer({ min: 0, max: 16 }),
  firstRank: fc.integer({ min: 0, max: 3 }),
  functionKey: fc.boolean(),
  encoding: fc.constantFrom(`cursor` as const, `offset` as const),
  terms: fc.constantFrom(1 as const, 2 as const),
  width: fc.integer({ min: 1, max: 3 }),
  metadata: fc.constantFrom(`omitted` as const, `preserved` as const),
  labels: fc.array(fc.string({ maxLength: 12 }), {
    minLength: 1,
    maxLength: 3,
  }),
})
export type SharedQueryHistory =
  typeof sharedQueryHistory extends fc.Arbitrary<infer History>
    ? History
    : never

export function resolveSharedQueryHistory(history: SharedQueryHistory): Case {
  const { firstId, firstRank, functionKey, encoding, terms, width } = history
  return {
    scenario: {
      encoding,
      functionKey,
      terms,
      orderKey: `rank`,
      pageCap: undefined,
      limit: width,
      offset: 0,
    },
    initial: Array.from({ length: width + 2 }, (_, index) => ({
      id: firstId + index,
      rank: firstRank + index,
      marked: true,
    })),
    history: history.labels.flatMap((label) => [
      { type: `label` as const, id: firstId + width + 1, label },
      { type: `shared-refetch` as const, metadata: history.metadata },
    ]),
  }
}
