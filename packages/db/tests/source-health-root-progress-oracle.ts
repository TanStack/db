/**
 * # Root replay work remains visible as loading progress
 *
 * Collection.isLoadingSubset reports pending load-more work. A retained root
 * demand still belongs to its live query when truncate or reload acquires it
 * again. Keeping the last complete rows visible does not erase that work.
 * Once the work settles, success or failure ends its loading progress. A later
 * replay starts fresh progress even if the first replay failed.
 *
 * This receiver checks the public boolean and its change notifications at
 * quiet held and settled cuts. It does not require a promise-reaction count,
 * source exhaustion, a framework schedule, or a real provider's protocol.
 * Other source-health properties judge rows, request errors, and readiness.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { createLiveQueryCollection } from '../src/query/live-query-collection.js'
import { pass, violation } from './oracle-property.js'
import { rowsForLoadSubset } from './query/pagination-fixtures.js'
import { captureHostRejections } from './source-health-host-support.js'
import { flushPromises } from './utils.js'
import type { Observation } from './oracle-property.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'

type ProgressRow = { id: number; tag: string }
type ProgressHistory = {
  ordered: boolean
  trigger: `truncate` | `reload`
  firstOutcome: `success` | `reject`
  rowCount: number
  firstId: number
  tag: string
  message: string
}
type ProgressPlan = ProgressHistory & { requiredState: string }
type ProgressCut = {
  loading: boolean
  announced: boolean
  eventsAgree: boolean
  status: string
  hostErrors: number
}
type ProgressRequest = {
  phase: number
  options: LoadSubsetOptions
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `success` | `reject`
}

const statement = `A live-query Collection reports pending root replay work through isLoadingSubset and its change notifications; settlement ends that progress, and the next replay starts it again.`
const reachLaw = `Each root-progress construction reaches two current native-Promise acquisitions through its configured replay entry point, including the first acquisition's authored settlement.`
const cells = [false, true].flatMap((ordered) =>
  ([`truncate`, `reload`] as const).flatMap((trigger) =>
    ([`success`, `reject`] as const).flatMap((firstOutcome) =>
      [0, 1].map((rowCount) => ({
        ordered,
        trigger,
        firstOutcome,
        rowCount,
      })),
    ),
  ),
)
const state = ({
  ordered,
  trigger,
  firstOutcome,
  rowCount,
}: Pick<
  ProgressHistory,
  `ordered` | `trigger` | `firstOutcome` | `rowCount`
>) =>
  `${ordered ? `ordered` : `matching`} root ${trigger}, ${rowCount} source rows, ${firstOutcome} then success`
const required = new WeakMap<ProgressHistory, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state(cell)}/${index}`,
    enters: [state(cell)],
    build(sample: ProgressHistory): ProgressHistory {
      const history = { ...sample, ...cell }
      required.set(history, state(cell))
      return history
    },
  })),
)
const checkpoints = [
  `initial settlement`,
  `first replay held`,
  `first replay settled`,
  `second replay held`,
  `second replay settled`,
] as const

/**
 * Histories first establish a ready root with zero or one row. They then start
 * two replay cycles. The first succeeds or rejects; the second succeeds. A
 * missing empty-source axis would omit settlement without source deltas.
 * Removing the second cycle would hide a resolved progress token retained by
 * the subscription. Truncate replaces source rows; reload retains them. Both
 * are legal source entry points, rather than query teardown or private calls.
 */
export const rootReplayProgress = {
  law: {
    statement,
    authority: `Collection.isLoadingSubset public API (docs/reference/interfaces/Collection.md, isLoadingSubset); Live-query ARCHITECTURE.md, Replay participants and failure, and normative laws 7, 9, and 16.`,
    limits: `One matching root or unindexed ordered one-row window over one ready on-demand source. Zero or one source row; two source truncates or reloads; native held Promise acquisition followed by success or rejection, then successful reacquisition. It checks public progress and event/read agreement at quiet held and settled cuts. It does not judge intermediate microtask timing, arbitrary Promise subclasses, request-error identity, provider protocols, or framework rendering.`,
  },
  histories: {
    arbitrary: fc.record({
      ordered: fc.boolean(),
      trigger: fc.constantFrom(`truncate` as const, `reload` as const),
      firstOutcome: fc.constantFrom(`success` as const, `reject` as const),
      rowCount: fc.integer({ min: 0, max: 1 }),
      firstId: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
      message: fc.string({ maxLength: 24 }),
    }),
    runs: 40,
    fixedSeeds: [2326],
    states: cells.map(state),
    constructed: constructions,
  },
  resolve(history: ProgressHistory): ProgressPlan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model(): Record<(typeof checkpoints)[number], ProgressCut> {
    // Pending current acquisition work determines progress. Whether the first
    // result succeeded changes health, but cannot keep completed work loading
    // or prevent the next replay from reporting its own held work.
    return Object.fromEntries(
      checkpoints.map((checkpoint) => {
        const loading = checkpoint.endsWith(`held`)
        return [
          checkpoint,
          {
            loading,
            announced: loading,
            eventsAgree: true,
            status: `ready`,
            hostErrors: 0,
          },
        ]
      }),
    ) as Record<(typeof checkpoints)[number], ProgressCut>
  },
  async driver(
    plan: ProgressPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const truth: Array<ProgressRow> = Array.from(
      { length: plan.rowCount },
      () => ({ id: plan.firstId, tag: plan.tag }),
    )
    let current!: Parameters<SyncConfig<ProgressRow, number>[`sync`]>[0]
    let syncRuns = 0
    let phase = 0
    let released: `success` | `reject` | undefined
    const requests: Array<ProgressRequest> = []
    const allRequests: Array<LoadSubsetOptions> = []
    const failure = new Error(plan.message)
    const source = createCollection<ProgressRow, number>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      autoIndex: `off`,
      sync: {
        sync(params) {
          current = params
          syncRuns++
          params.markReady()
          const apply = (options: LoadSubsetOptions) => {
            if (options.signal?.aborted)
              throw new DOMException(`acquisition aborted`, `AbortError`)
            const rows = rowsForLoadSubset(truth, options)
            params.begin()
            for (const row of rows)
              params.write({
                type: source.has(row.id) ? `update` : `insert`,
                value: { ...row },
              })
            return params.commit(options.signal)
          }
          return {
            loadSubset(options) {
              allRequests.push(options)
              if (phase === 0 || released === `success`) return apply(options)
              if (released === `reject`) return Promise.reject(failure)
              const held = createDeferred<void>()
              const request: ProgressRequest = {
                phase,
                options,
                held,
                outcome: `pending`,
              }
              requests.push(request)
              const abort = () =>
                held.reject(
                  new DOMException(`acquisition aborted`, `AbortError`),
                )
              options.signal?.addEventListener(`abort`, abort, { once: true })
              return held.promise
                .then(async () => {
                  await apply(options)
                })
                .then(
                  () => {
                    request.outcome = `success`
                    options.signal?.removeEventListener(`abort`, abort)
                  },
                  (error: unknown) => {
                    request.outcome = `reject`
                    options.signal?.removeEventListener(`abort`, abort)
                    throw error
                  },
                )
            },
          }
        },
      },
    })
    const query = createLiveQueryCollection((q) => {
      const root = q.from({ row: source })
      return plan.ordered ? root.orderBy(({ row }) => row.id).limit(1) : root
    })
    let announced = query.isLoadingSubset
    const events: Array<{ value: boolean; read: boolean }> = []
    const stopProgress = query.on(`loadingSubset:change`, (event) => {
      announced = event.isLoadingSubset
      events.push({ value: announced, read: query.isLoadingSubset })
    })
    const host = captureHostRejections()
    const cut = (): ProgressCut => ({
      loading: query.isLoadingSubset,
      announced,
      eventsAgree: events.every(({ value, read }) => value === read),
      status: query.status,
      hostErrors: host.errors.length,
    })
    try {
      try {
        await query.preload()
      } catch (error) {
        observe(`initial settlement`, {
          failure: error instanceof Error ? error.message : typeof error,
        })
        return
      }
      await flushPromises()
      observe(`initial settlement`, cut())
      const entryReached =
        query.status === `ready` &&
        allRequests.some((options) =>
          plan.ordered
            ? options.orderBy !== undefined
            : options.orderBy === undefined,
        )
      let heldCycles = 0
      let settledCycles = 0
      for (const cycle of [1, 2]) {
        phase = cycle
        released = undefined
        const runsBefore = syncRuns
        let reload: Promise<void> | undefined
        try {
          if (plan.trigger === `reload`) {
            reload = source.reload()
            void reload.catch(() => {})
          } else {
            current.begin()
            current.truncate()
            await current.commit()
          }
        } catch (error) {
          observe(cycle === 1 ? `first replay held` : `second replay held`, {
            failure: error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        const heldRequests = requests.filter(
          (request) =>
            request.phase === cycle &&
            request.held.isPending() &&
            !request.options.signal?.aborted,
        )
        if (
          heldRequests.length > 0 &&
          (plan.trigger === `truncate`
            ? syncRuns === runsBefore
            : syncRuns > runsBefore)
        )
          heldCycles++
        observe(cycle === 1 ? `first replay held` : `second replay held`, cut())
        released = cycle === 1 ? plan.firstOutcome : `success`
        for (const request of heldRequests) {
          if (released === `success`) request.held.resolve()
          else request.held.reject(failure)
        }
        await flushPromises()
        await reload
        await flushPromises()
        // Ending progress alone cannot prove that the second acquisition
        // succeeded. Both cycles must settle as their histories require.
        if (
          heldRequests.length > 0 &&
          heldRequests.every((request) => request.outcome === released)
        )
          settledCycles++
        observe(
          cycle === 1 ? `first replay settled` : `second replay settled`,
          cut(),
        )
      }
      if (entryReached && heldCycles === 2 && settledCycles === 2)
        observe(`reach`, state(plan))
    } finally {
      host.restore()
      stopProgress()
      released = `success`
      for (const request of requests) request.held.resolve()
      await query.cleanup()
      await source.cleanup()
    }
  },
  check(
    plan: ProgressPlan,
    trace: ReadonlyArray<Observation>,
    expected: Record<(typeof checkpoints)[number], ProgressCut>,
  ) {
    for (const checkpoint of checkpoints) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The root's pending acquisition work and public loading progress disagree.`,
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
        `root progress reach`,
        `The configured replay entry and both current held acquisitions were not reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual replay reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...cells.flatMap((cell) =>
      ([`first replay held`, `second replay held`] as const).map(
        (checkpoint) => ({
          name: `${state(cell)}: missing progress at ${checkpoint}`,
          law: statement,
          history: { constructed: `${state(cell)}/0` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === checkpoint
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as ProgressCut),
                      loading: false,
                      announced: false,
                    },
                  }
                : entry,
            ),
        }),
      ),
    ),
  ],
}
