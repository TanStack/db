/**
 * # A failed unordered first load cannot become a ready publication
 *
 * ARCHITECTURE laws 10 and 16 give an on-demand root's exact load authority
 * over initial-query readiness. Its source Collection can already be ready;
 * that does not settle the query's held request. Applied partial rows, including
 * an empty result, do not settle it either. Success establishes the complete
 * result. Rejection fails preload and admits no ready publication on the way.
 *
 * This receiver extends the source-health owner at its unordered root boundary.
 * It uses real public preload and ready notifications, not a promise-reaction
 * count. The controlled adapter returns a native held Promise. No subclass,
 * framework, provider, replay, or error-object identity claim follows.
 * Rows retained after an initial error are outside this judgment.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { eq } from '../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../src/query/live-query-collection.js'
import { pass, violation } from './oracle-property.js'
import { captureHostRejections } from './source-health-host-support.js'
import { flushPromises } from './utils.js'
import type { Observation } from './oracle-property.js'
import type { SyncConfig } from '../src/types.js'

type RootRow = { id: number; selected: boolean; tag: string }
type RootHistory = {
  filtered: boolean
  sourceReady: boolean
  rowCount: number
  outcome: `success` | `reject`
  tags: Array<string>
  selected: Array<boolean>
  message: string
}
type RootPlan = RootHistory & {
  requiredState: string
  sourceRows: Array<RootRow>
}
type PreloadOutcome =
  | { state: `pending` | `fulfilled` }
  | { state: `rejected`; message: string | { type: string } }
type RootCut = {
  status: string
  preload: PreloadOutcome
  readyPublications: Array<Array<RootRow>>
  // An error cut intentionally makes no row-retention prediction.
  rows: Array<RootRow> | null
  hostErrors: number
}

const statement = `An unordered on-demand root remains loading until its exact initial load settles; rejection rejects preload without any ready publication, while success publishes the complete filtered result.`
const reachLaw = `Each initial-root construction reaches its configured filter, source readiness, applied-row count, and adapter settlement boundary.`
const cells = [false, true].flatMap((filtered) =>
  [false, true].flatMap((sourceReady) =>
    [0, 1, 2, 3].flatMap((rowCount) =>
      ([`success`, `reject`] as const).map((outcome) => ({
        filtered,
        sourceReady,
        rowCount,
        outcome,
      })),
    ),
  ),
)
const state = ({
  filtered,
  sourceReady,
  rowCount,
  outcome,
}: Pick<RootHistory, `filtered` | `sourceReady` | `rowCount` | `outcome`>) =>
  `unordered root configured ${filtered ? `with filter` : `without filter`}, source ${sourceReady ? `ready` : `loading`}, ${rowCount} applied rows, ${outcome}`
const required = new WeakMap<RootHistory, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state(cell)}/${index}`,
    enters: [state(cell)],
    build(sample: RootHistory): RootHistory {
      const history = {
        ...sample,
        ...cell,
        tags: [...sample.tags],
        // A constructed filtered nonempty source contains a rejected row.
        // Two or three rows additionally contain a selected row. Random
        // histories retain the full independent selection dimension.
        selected: sample.selected.map((selected, at) =>
          cell.filtered && at < 2 ? at === 1 : selected,
        ),
      }
      required.set(history, state(cell))
      return history
    },
  })),
)
const projectRow = ({ id, selected, tag }: RootRow): RootRow => ({
  id,
  selected,
  tag,
})
const copyRows = (rows: ReadonlyArray<RootRow>) => rows.map(projectRow)

/**
 * A history first starts preload, applies its authored rows while the root
 * Promise stays held, then fulfills or rejects that Promise. The source's own
 * ready call is an independent input. Removing any structural axis loses its
 * named cell; 0/1/2/3 rows include empty and mixed filter results. No history
 * marks the held load settled before applying its rows, and no history retries
 * a failed first load. Tags and error messages vary in both campaigns.
 */
export const initialRootSettlement = {
  law: {
    statement,
    authority: `Live-query ARCHITECTURE.md, Mutation boundaries and initial readiness, and normative laws 10 and 16.`,
    limits: `One unordered on-demand root, with or without a boolean filter; its source Collection stays loading or marks ready early. Zero through three rows apply while a native Promise stays held. The comparison checks the held and settled cuts, every ready publication, rejection message, and passive Node host reports. It does not judge rows retained after an initial error, arbitrary Promise implementations, or framework/provider timing.`,
  },
  histories: {
    arbitrary: fc.record({
      filtered: fc.boolean(),
      sourceReady: fc.boolean(),
      rowCount: fc.integer({ min: 0, max: 3 }),
      outcome: fc.constantFrom(`success` as const, `reject` as const),
      tags: fc.array(fc.string({ maxLength: 16 }), {
        minLength: 3,
        maxLength: 3,
      }),
      selected: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
      message: fc.string({ maxLength: 24 }),
    }),
    runs: 40,
    fixedSeeds: [2326],
    states: cells.map(state),
    constructed: constructions,
  },
  resolve(history: RootHistory): RootPlan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
      sourceRows: history.tags.slice(0, history.rowCount).map((tag, index) => ({
        id: index + 1,
        selected: history.selected[index]!,
        tag,
      })),
    }
  },
  model(plan: RootPlan): { held: RootCut; settled: RootCut } {
    // Query membership is a plain filter over immutable authored facts.
    // The initial gate is the exact root's settlement, not source readiness
    // or the number of rows that happened to arrive before it.
    const rows = plan.sourceRows
      .filter((row) => !plan.filtered || row.selected)
      .map(projectRow)
    return {
      held: {
        status: `loading`,
        preload: { state: `pending` },
        readyPublications: [],
        rows: null,
        hostErrors: 0,
      },
      settled:
        plan.outcome === `success`
          ? {
              status: `ready`,
              preload: { state: `fulfilled` },
              readyPublications: [rows],
              rows,
              hostErrors: 0,
            }
          : {
              status: `error`,
              preload: { state: `rejected`, message: plan.message },
              readyPublications: [],
              rows: null,
              hostErrors: 0,
            },
    }
  },
  async driver(
    plan: RootPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const held = createDeferred<void>()
    const sourceRun: {
      params?: Parameters<SyncConfig<RootRow, number>[`sync`]>[0]
    } = {}
    let requests = 0
    const source = createCollection<RootRow, number>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync(params) {
          sourceRun.params = params
          if (plan.sourceReady) params.markReady()
          return {
            loadSubset() {
              requests++
              return held.promise
            },
          }
        },
      },
    })
    const query = createLiveQueryCollection((q) => {
      const root = q.from({ row: source })
      return plan.filtered
        ? root.where(({ row }) => eq(row.selected, true))
        : root
    })
    const readRows = () =>
      query.toArray.map(projectRow).sort((a, b) => a.id - b.id)
    const readyPublications: Array<Array<RootRow>> = []
    const stopReady = query.on(`status:ready`, () =>
      readyPublications.push(readRows()),
    )
    const preload: { outcome: PreloadOutcome } = {
      outcome: { state: `pending` },
    }
    const host = captureHostRejections()
    const cut = (settled: boolean): RootCut => ({
      status: query.status,
      preload: { ...preload.outcome },
      readyPublications: readyPublications.map(copyRows),
      rows: settled && query.status === `ready` ? readRows() : null,
      hostErrors: host.errors.length,
    })
    try {
      // Only the valid public call is captured. Source construction, writes,
      // premise evaluation and teardown retain their own driver failures.
      try {
        void query.preload().then(
          () => {
            preload.outcome = { state: `fulfilled` }
          },
          (error: unknown) => {
            preload.outcome = {
              state: `rejected`,
              message:
                error instanceof Error ? error.message : { type: typeof error },
            }
          },
        )
      } catch (error) {
        observe(`held`, {
          admissionFailure:
            error instanceof Error ? error.message : typeof error,
        })
        return
      }
      await flushPromises()
      const params = sourceRun.params
      if (!params)
        throw new Error(`The initial-root fixture has no source sync run`)
      params.begin()
      for (const row of plan.sourceRows)
        params.write({ type: `insert`, value: { ...row } })
      await params.commit()
      await flushPromises()
      const reached =
        requests > 0 &&
        held.isPending() &&
        source.status === (plan.sourceReady ? `ready` : `loading`) &&
        JSON.stringify(
          source.toArray.map(projectRow).sort((a, b) => a.id - b.id),
        ) === JSON.stringify(plan.sourceRows)
      observe(`held`, cut(false))
      if (plan.outcome === `success`) held.resolve()
      else held.reject(new Error(plan.message))
      await flushPromises()
      if (reached && !held.isPending()) observe(`reach`, state(plan))
      observe(`settled`, cut(true))
    } finally {
      host.restore()
      stopReady()
      held.resolve()
      await query.cleanup()
      await source.cleanup()
    }
  },
  check(
    plan: RootPlan,
    trace: ReadonlyArray<Observation>,
    expected: { held: RootCut; settled: RootCut },
  ) {
    for (const checkpoint of [`held`, `settled`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The unordered root's readiness, preload, or ready publication disagrees with its exact load.`,
          statement,
          { actual, expected: expected[checkpoint] },
        )
    }
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === plan.requiredState,
      )
    )
      return violation(
        `initial root reach`,
        `The required adapter, source-status, and applied-row boundary was not reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual root reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...cells.map((cell) => ({
      name: `${state(cell)}: ready before settlement`,
      law: statement,
      history: { constructed: `${state(cell)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `held`
            ? {
                ...entry,
                value: { ...(entry.value as RootCut), readyPublications: [[]] },
              }
            : entry,
        ),
    })),
    ...cells
      .filter(({ outcome }) => outcome === `reject`)
      .map((cell) => ({
        name: `${state(cell)}: ready publication before error`,
        law: statement,
        history: { constructed: `${state(cell)}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `settled`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as RootCut),
                    readyPublications: [[]],
                  },
                }
              : entry,
          ),
      })),
  ],
}
