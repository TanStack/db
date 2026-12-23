/**
 * This is a test-only no-peek continuation experiment, not the shipped opaque
 * pagination contract. `packages/query-db-collection/tests/cursor-pagination/NO-PEEK-RESULTS.md`
 * states the candidate rule: a fact may replace the extra output row only when
 * it names the same complete publication and output prefix; otherwise the
 * candidate requests that row. The full-relation model in
 * `query-db-collection/tests/cursor-pagination/model-oracle.ts` supplies
 * expected rows and `hasNextPage`.
 *
 * Fixed histories use an immutable, unique-id ordered source. A narrow bridge
 * feeds facts to the candidate after the real live-query window settles. The
 * initial-size matrix compares candidate rows and continuation with the
 * full-relation reference and current controller. Held and filtered cases
 * check their named settlement and fallback cuts against the reference. This
 * test does not exercise a second graph publication or claim generic compiler
 * eligibility or an implemented public API.
 *
 * ```ts
 * createLiveQueryWindowController(live, { pageSize: 3 }).preload()  // → resolves once the window holds 3 rows
 * createLiveQueryWindowController(live, { pageSize: 3 }).getSnapshot().hasNextPage // → true when a fourth row exists
 * live.utils.setWindow({ offset: 0, limit: 3 })                      // → true, or a promise that settles the window
 * ```
 */
import { describe, expect } from 'vitest'
import {
  BasicIndex,
  createCollection,
  createLiveQueryCollection,
} from '../src/index.js'
import { createDeferred } from '../src/deferred.js'
import { createLiveQueryWindowController } from '../src/live-query-window-controller.js'
import { expectedWindow } from '../../query-db-collection/tests/cursor-pagination/model-oracle.js'
import { createNoPeekDemandModel } from '../../query-db-collection/tests/cursor-pagination/no-peek.js'
import { createFactTransport } from '../../query-db-collection/tests/cursor-pagination/no-peek-transport.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import { oracleProperty } from './oracle-property.js'
import type { Row } from '../../query-db-collection/tests/cursor-pagination/model-oracle.js'
import type { PrefixPublication } from '../../query-db-collection/tests/cursor-pagination/no-peek.js'

const scope = { group: undefined, descending: false }

/** Narrow bridge for one immutable source ordered by unique id. Facts are kept
 * outside production and admitted only after the real setWindow/preload gate.
 * This intentionally does not claim generic compiler eligibility or automatic
 * metadata-only notification support. */
function createGraphFixture(
  count: number,
  pageSize: number,
  hold = false,
  filtered = false,
) {
  const rows: Array<Row> = Array.from({ length: count }, (_, id) => ({
    id,
    rank: id,
    group: 0,
  }))
  const transport = createFactTransport(rows, pageSize, scope)
  const received = createDeferred<void>()
  const release = createDeferred<void>()
  let fact: PrefixPublication | undefined
  const loaded = new Set<number>()
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        markReady()
        return {
          loadSubset: async (options) => {
            let batch: Array<Row>
            if (options.where) {
              const where = options.where
              if (
                where.type !== `func` ||
                where.name !== `eq` ||
                where.args[0]?.type !== `ref` ||
                where.args[0].path[0] !== `id` ||
                where.args[1]?.type !== `val`
              ) {
                throw new Error(`Unsupported probe filter`)
              }
              const id = where.args[1].value
              batch = rows.filter((row) => row.id === id)
            } else {
              // This endpoint uses offset as permitted by the source contract;
              // cursor hints are not substituted for the offset window.
              const offset = options.offset ?? 0
              const packet = await transport.read(
                offset + (options.limit ?? rows.length + 1),
              )
              if (offset === 0) fact = packet
              batch = packet.rows.slice(offset)
              received.resolve()
              if (hold) await release.promise
            }
            begin()
            for (const row of batch) {
              if (!loaded.has(row.id)) {
                write({ type: `insert`, value: row })
                loaded.add(row.id)
              }
            }
            await commit()
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) => {
    const query = q
      .from({ row: source })
      .orderBy(({ row }) => row.id)
      .limit(1)
    return filtered ? query.fn.where(({ row }) => row.id < 3) : query
  })
  const windows: Array<number> = []
  const acquire = async (requested: number): Promise<PrefixPublication> => {
    windows.push(requested)
    const settled = live.utils.setWindow({ offset: 0, limit: requested })
    if (settled !== true) await settled
    await live.preload()
    const stamp = fact?.stamp ?? {}
    return {
      rows: live.toArray.map(({ id, rank, group }) => ({ id, rank, group })),
      requested,
      stamp,
      transparent: !filtered,
      fact: fact?.fact,
    }
  }
  return {
    rows,
    live,
    transport,
    acquire,
    windows,
    received,
    release,
    fact: () => fact,
    async cleanup() {
      release.resolve()
      await live.cleanup()
      await source.cleanup()
    },
  }
}

// Compares the candidate's rows and continuation with the full-relation
// reference and with the current peek-ahead controller.
async function matchPeekAheadOutput(count: number): Promise<void> {
  const candidate = createGraphFixture(count, 3)
  const baseline = createGraphFixture(count, 3)
  const model = createNoPeekDemandModel(candidate.acquire)
  const controller = createLiveQueryWindowController(baseline.live, {
    pageSize: 3,
  })
  const unsubscribe = controller.subscribe(() => {})
  try {
    model.retainDemand(`a`, 3)
    await model.refresh()
    await controller.preload()
    expect(model.get(`a`)).toEqual(expectedWindow(candidate.rows, scope, 3))
    expect(controller.getSnapshot().hasNextPage).toBe(
      model.get(`a`)?.hasNextPage,
    )
    expect(controller.getSnapshot().data.map(({ id }) => id)).toEqual(
      model.get(`a`)?.rows.map(({ id }) => id),
    )
    expect(candidate.transport.requests[0]).toBe(3)
    expect(baseline.transport.requests[0]).toBe(4)
    expect(candidate.transport.backend.calls).toHaveLength(1)
    expect(baseline.transport.backend.calls).toHaveLength(count > 3 ? 2 : 1)
  } finally {
    unsubscribe()
    controller.dispose()
    await candidate.cleanup()
    await baseline.cleanup()
  }
}

// The candidate must not publish or notify before the held source batch
// reaches the graph; then it publishes the reference window once.
async function holdContinuationBehindPublication(): Promise<void> {
  const fixture = createGraphFixture(9, 3, true)
  const model = createNoPeekDemandModel(fixture.acquire)
  model.retainDemand(`a`, 3)
  let notifications = 0
  model.subscribe(() => notifications++)
  const pending = model.refresh()
  const observed = pending.then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await fixture.received.promise
    expect(fixture.fact()?.fact?.hasMore).toBe(true)
    expect(fixture.live.toArray).toEqual([])
    expect(model.get(`a`)).toBeUndefined()
    expect(notifications).toBe(0)
    fixture.release.resolve()
    expect(await observed).toBeUndefined()
    expect(model.get(`a`)).toEqual(expectedWindow(fixture.rows, scope, 3))
    expect(notifications).toBe(1)
  } finally {
    fixture.release.resolve()
    await observed
    await fixture.cleanup()
  }
}

// An opaque local filter makes the candidate request the extra row through
// the full-source path; its window is the reference over the filtered rows.
async function fallBackForLocalFilter(): Promise<void> {
  const fixture = createGraphFixture(9, 3, false, true)
  const model = createNoPeekDemandModel(fixture.acquire, false)
  model.retainDemand(`a`, 3)
  try {
    const rawPrefix = await createFactTransport(fixture.rows, 3, scope).read(3)
    expect(rawPrefix.fact?.hasMore).toBe(true)
    await model.refresh()
    expect(model.get(`a`)).toEqual(
      expectedWindow(
        fixture.rows.filter((row) => row.id < 3),
        scope,
        3,
      ),
    )
    expect(fixture.windows).toEqual([4])
    expect(model.get(`a`)?.hasNextPage).toBe(false)
    // An opaque local filter requires the existing full-source loading path.
    expect(fixture.transport.requests[0]).toBe(10)
  } finally {
    await fixture.cleanup()
  }
}

type NoPeekCase =
  | { name: string; kind: `peek-ahead`; count: number }
  | { name: string; kind: `held` }
  | { name: string; kind: `filtered` }

const noPeekCases: Array<NoPeekCase> = [
  ...[0, 3, 4, 9].map((count): NoPeekCase => ({
    name: `matches peek-ahead output with ${count} remote rows`,
    kind: `peek-ahead`,
    count,
  })),
  {
    name: `holds continuation behind actual source and graph publication`,
    kind: `held`,
  },
  {
    name: `falls back for a local filter even though the order is unchanged`,
    kind: `filtered`,
  },
]

function runNoPeekCase(noPeekCase: NoPeekCase): Promise<void> {
  switch (noPeekCase.kind) {
    case `peek-ahead`:
      return matchPeekAheadOutput(noPeekCase.count)
    case `held`:
      return holdContinuationBehindPublication()
    case `filtered`:
      return fallBackForLocalFilter()
  }
}

describe(`no-peek bridge at real graph publication`, () => {
  // What this oracle owns: the gap report judges the live-query window
  // controller's factory, preload, getSnapshot (through snapshotFrom, where
  // hasNextPage is computed), and the collection's setWindow, which the
  // fixtures settle before reading rows. The candidate itself is test-only
  // (query-db-collection/tests/cursor-pagination/no-peek.ts), so it is not
  // owned here.
  oracleProperty({
    id: `cursor-pagination.no-peek-bridge`,
    law: {
      statement: `The no-peek candidate replaces the extra output row only with a fact that names the same complete publication and output prefix; its rows and hasNextPage equal the full-relation reference at each named settlement and fallback cut.`,
      authority: `query-db-collection/tests/cursor-pagination/NO-PEEK-RESULTS.md, the candidate rule; the full-relation model in query-db-collection/tests/cursor-pagination/model-oracle.ts.`,
      limits: `Fixed histories over an immutable unique-id ordered source; no second graph publication, generic compiler eligibility or public API claim.`,
    },
    owns: [
      `src/live-query-window-controller.ts#createLiveQueryWindowController`,
      `src/live-query-window-controller.ts#LiveQueryWindowControllerImpl.preload`,
      `src/live-query-window-controller.ts#LiveQueryWindowControllerImpl.getSnapshot`,
      `src/live-query-window-controller.ts#LiveQueryWindowControllerImpl.snapshotFrom`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow`,
    ],
    histories: noPeekCases,
    label: ({ name }) => name,
    resolve: (noPeekCase) => ({ noPeekCase }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`no-peek bridge`, plan, observe, () =>
        runNoPeekCase(plan.noPeekCase),
      ),
    check: forwardAssertionJudgment,
  })
})
