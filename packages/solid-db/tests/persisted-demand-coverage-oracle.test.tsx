/**
 * # Does the Solid loading boundary release offline on a covered demand?
 *
 * This oracle owns `useLiveQuery`'s promise for a query read under a Solid
 * `<Loading>` boundary over a persisted on-demand Collection in a later,
 * offline session: the boundary holds its fallback until the demand settles
 * from storage, then shows the rows. It owns `src/useLiveQuery.ts#useLiveQuery`.
 *
 * ```ts
 * <Loading fallback={waiting}><GroupA collection={offline} /></Loading> // → the fallback, then `a1,a2` once the covered demand settles
 * <Loading fallback={waiting}> over a demand no earlier session loaded // → the fallback for as long as its upstream load is pending
 * <Loading fallback={waiting}> when the offline upstream fails at once // → `a1,a2` before the configured wait has passed
 * ```
 *
 * Why does a covered demand show its rows offline while a demand nobody
 * loaded before never leaves the fallback? Storage answers only a subset that
 * an earlier online load of the same demand recorded, in the same cache
 * generation; a first load has nothing to restore and, offline, nothing
 * arrives.
 *
 * Three parts make this necessary: the restore (the rows a persisted subset
 * publishes in the current sync run), the coverage (the record an earlier
 * online load leaves), and the wait (the configured network-first timeout, or
 * a failed upstream load, that lets a covered restore show).
 *
 * The law is the shared one, `docs/contributing/oracle-reviews/2026-10-20-on-demand-network-first-law.md`
 * (glossary: persisted demand coverage): for every demand with
 * `initialRender: { strategy: 'network-first' }` on a persisted
 * `syncMode: 'on-demand'` Collection, a later offline session settles it from
 * storage when the restore has published, the demand has coverage, and the
 * wait has passed or the upstream load has failed. A hook breaks it by
 * showing rows before the wait or a fallback after the demand settled.
 *
 * The driver runs the receiving contract's two sessions on a real
 * `node:sqlite` database: session 1 online through the source, session 2
 * offline, reading the boundary's output (the fallback or the rendered ids)
 * at the contract's two checkpoints, 450 ms after the offline load was
 * forwarded and once the query has left loading. The histories, the checkpoint
 * records and the judge (`coverageViolations`) are the contract's; this file
 * adds the Solid render path alone and states no expected result. The states
 * are read from the plan and the driver's own clock, never from the boundary's
 * output: a covered load whose first checkpoint came before its wait
 * (`covered load waits for the deadline`, the case that tells a gate from an
 * eager read), a demand nobody loaded (`uncovered demand`), and an upstream
 * that fails at once (`upstream fails at once`). A run too slow for the
 * first of these fails its reach instead of passing untested. A wrong record
 * (a demand shown settled that no session loaded) is rejected under this law
 * by the calibration.
 *
 * Limits: one filter and one Solid render path. The boundary releases at
 * query readiness, which the persisted wrapper's settlement feeds, so this
 * host judges that readiness and not the wrapper's own timing. A wait that
 * ends between the two checkpoints is not told from one that had ended before
 * the first: the judge reads whether the wait had passed at each checkpoint,
 * not when it passed. A demand nobody loaded is judged while its upstream
 * load is pending; an uncovered demand whose upstream fails is the source
 * health law's.
 */
import { render } from '@solidjs/testing-library'
import { Loading } from 'solid-js'
import { vi } from 'vitest'
import { eq } from '@tanstack/db'
import { SQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { useLiveQuery } from '../src/useLiveQuery'
import { createSerializedNodeSqliteDriver as createDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import {
  A1,
  A2,
  FRAMEWORK_HISTORY_IDS,
  coverageRecords,
  createReceivingSource,
  receivingHistory,
  recordCheckpoints,
  session2SourceOptions,
} from '../../db-sqlite-persistence-core/tests/contracts/persisted-demand-coverage-receiving-contract'
import { coverageViolations } from '../../db-sqlite-persistence-core/tests/persisted-demand-coverage-model-oracle'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import type { CoverageRecord } from '../../db-sqlite-persistence-core/tests/persisted-demand-coverage-model-oracle'
import type {
  ReceivingHistory,
  SourceEvent,
} from '../../db-sqlite-persistence-core/tests/contracts/persisted-demand-coverage-receiving-contract'
import type { LoadSubsetOptions } from '@tanstack/db'

// Node 22 omits node:sqlite from builtinModules, which Vitest uses to
// externalize imports in jsdom. Load the real built-in directly.
const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

const LAW = `persisted demand coverage`
const ASKED = `session 2 asked the offline source for its demand`
const BEFORE = `before the deadline`
const AFTER = `after the deadline`
const WAITING = `covered load waits for the deadline`
const ANSWERED = `covered load answered before the wait`
const UNCOVERED = `uncovered demand`
const FAILED = `upstream fails at once`

function GroupA(props: {
  collection: ReturnType<typeof createReceivingSource>[`collection`]
}) {
  const query = useLiveQuery((q) =>
    q.from({ row: props.collection }).where(({ row }) => eq(row.group, `a`)),
  )
  // The gate waits for query readiness, which the persisted wrapper's
  // settlement feeds. That readiness is the observation this host checks.
  return (
    <div data-testid="rows">
      {query
        .loaded()
        .map((row) => row.id)
        .sort()
        .join(`,`) || `empty`}
    </div>
  )
}

// Reads the boundary's output: the fallback while the query is loading, or
// the rendered rows once it is ready. Anything else is the host's error, not
// an observation.
function renderedOutcome(view: ReturnType<typeof render>) {
  const waiting = view.queryByTestId(`waiting`)
  const rows = view.queryByTestId(`rows`)
  if (waiting !== null && rows === null) return { status: `loading` as const }
  if (waiting === null && rows !== null) {
    const text = rows.textContent
    return {
      status: `ready` as const,
      rows: text === `empty` ? [] : text.split(`,`),
    }
  }
  throw new Error(
    `the boundary shows ${waiting && rows ? `both` : `neither`} the fallback and the rows`,
  )
}

/**
 * A record as plain data. The loads a source received carry the live
 * subscription they came from; the judge reads a load's demand (its where,
 * order, window and cursor) and tells loads apart by identity, so each load
 * becomes one plain object that keeps its fields and its identity. The one
 * exception is a cursor, kept as its `whereFrom` alone: these three filter
 * histories carry no cursor, and a window history would need the whole of
 * it, functions removed, for the judge's demand key.
 */
function recordData(record: CoverageRecord): CoverageRecord {
  const loads = new Map<object, LoadSubsetOptions>()
  const load = (options: LoadSubsetOptions): LoadSubsetOptions => {
    let data = loads.get(options)
    if (data === undefined) {
      data = {
        where: options.where,
        orderBy: options.orderBy,
        limit: options.limit,
        offset: options.offset,
        cursor:
          options.cursor === undefined
            ? undefined
            : { whereFrom: options.cursor.whereFrom },
        refetch: options.refetch,
      } as LoadSubsetOptions
      loads.set(options, data)
    }
    return data
  }
  return {
    events: record.events.map((event) =>
      `load` in event ? { ...event, load: load(event.load) } : event,
    ),
    queries: Object.fromEntries(
      Object.entries(record.queries).map(([name, query]) => [
        name,
        { ...query, sent: query.sent.map(load) },
      ]),
    ),
    collection: record.collection,
    upstream: record.upstream,
    waitPassed: record.waitPassed,
  }
}

/** Both sessions of one history, as the receiving contract records them. */
async function drive(
  history: ReceivingHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const driver = createDriver(new DatabaseSync(`:memory:`))
  const persistence = () => ({
    adapter: new SQLiteCorePersistenceAdapter({ driver }),
  })
  const session1Events: Array<SourceEvent> = []
  const views: Array<ReturnType<typeof render>> = []
  const sources: Array<ReturnType<typeof createReceivingSource>> = []
  const boundary = (
    collection: ReturnType<typeof createReceivingSource>[`collection`],
  ) => (
    <Loading fallback={<div data-testid="waiting">Loading</div>}>
      <GroupA collection={collection} />
    </Loading>
  )
  try {
    if (history.session1.length > 0) {
      const first = createReceivingSource({
        persistence: persistence(),
        waitMs: 0,
        behavior: `answer-at-once`,
        events: session1Events,
        answerRows: [A1, A2],
      })
      sources.push(first)
      const view = render(() => boundary(first.collection))
      views.push(view)
      const content = await view.findByTestId(`rows`)
      await vi.waitFor(() => {
        if (content.textContent !== `a1,a2`)
          throw new Error(
            `session 1 rendered ${JSON.stringify(content.textContent)}`,
          )
      })
      // The read goes before its Collection, and the release lands first.
      view.unmount()
      await new Promise((resolve) => setTimeout(resolve, 50))
      await first.collection.cleanup()
      sources.length = 0
    }
    const second = createReceivingSource({
      persistence: persistence(),
      ...session2SourceOptions(history),
      events: [],
    })
    sources.push(second)
    const loadStartedAt = Date.now()
    const view = render(() => boundary(second.collection))
    views.push(view)
    const checkpoints = await recordCheckpoints(
      () => renderedOutcome(view),
      () => second.received.length,
      loadStartedAt,
    )
    const records = coverageRecords(
      history,
      { events: session1Events },
      {
        sent: [...second.received],
        ...checkpoints,
      },
    )
    // Positive witness: session 2 asked the offline source for its demand.
    observe(ASKED, second.received.length)
    observe(BEFORE, recordData(records.beforeDeadline))
    observe(AFTER, recordData(records.afterDeadline))
    // The states the two checkpoints rest on: from the plan, and from when
    // the first checkpoint came against the history's wait.
    if (history.session1.length > 0) {
      observe(
        `reach`,
        checkpoints.beforeDeadline.sinceLoadStartMs < history.session2.waitMs
          ? WAITING
          : ANSWERED,
      )
    } else observe(`reach`, UNCOVERED)
    if (history.session2.upstream === `fails-at-once`) observe(`reach`, FAILED)
  } finally {
    for (const view of views) view.unmount()
    if (sources.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      await Promise.all(sources.map((source) => source.collection.cleanup()))
    }
  }
}

oracleProperty({
  id: `framework.solid.persisted-demand-coverage`,
  law: {
    statement: `With initialRender network-first on a persisted on-demand Collection, a demand that an earlier online session loaded settles from storage in a later offline session, so a query under <Loading> reading loaded() shows its rows once the configured wait has passed or the upstream load has failed; a demand nobody loaded stays behind the fallback while its upstream load is pending.`,
    authority: `docs/contributing/oracle-reviews/2026-10-20-on-demand-network-first-law.md (glossary: persisted demand coverage); the judge is packages/db-sqlite-persistence-core/tests/persisted-demand-coverage-model-oracle.ts.`,
    limits: `The receiving contract's three filter histories through one Solid render path under <Loading>. The boundary releases at query readiness, so this host judges that readiness, not the persisted wrapper's own timing; one filter, no ordered window, no join. A wait that ends between the two checkpoints is not told from one that had ended before the first. A demand nobody loaded is judged while its upstream load is pending; an uncovered demand whose upstream fails is the source health law's.`,
  },
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
  histories: {
    enumerated: FRAMEWORK_HISTORY_IDS.map(receivingHistory),
    states: [WAITING, UNCOVERED, FAILED],
    measured: [ANSWERED],
  },
  label: (history) => history.description,
  // The plan is the expectation: the shared judge states, for each history,
  // what its two checkpoints must show. Nothing here recomputes it.
  model: (history: ReceivingHistory) => ({ id: history.id }),
  driver: (history, observe) => drive(history, observe),
  check: (_plan, observations) => {
    for (const checkpoint of [BEFORE, AFTER]) {
      const observation = observations.find(
        (candidate) => candidate.checkpoint === checkpoint,
      )
      if (observation === undefined)
        return violation(
          checkpoint,
          `the driver recorded no such checkpoint`,
          LAW,
        )
      const violations = coverageViolations(observation.value as CoverageRecord)
      if (violations.length > 0)
        return violation(checkpoint, violations.join(`; `), LAW, {
          actual: observation.value,
          expected: `a record the shared judge accepts`,
        })
    }
    return pass
  },
  calibrations: [
    {
      name: `a demand nobody loaded, shown settled after the deadline`,
      law: LAW,
      difference: `expected {"status":"loading"}`,
      history: { enumerated: `never-loaded demand stays loading offline` },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === AFTER
            ? {
                checkpoint: observation.checkpoint,
                value: {
                  ...(observation.value as CoverageRecord),
                  queries: {
                    demand: {
                      ...(observation.value as CoverageRecord).queries.demand!,
                      observed: { status: `ready`, rows: [`a1`, `a2`] },
                    },
                  },
                },
              }
            : observation,
        ),
    },
  ],
})
