/**
 * A successful replay covers the retained lazy demand. A later parent update
 * that changes no join key starts no acquisition (ARCHITECTURE laws 9/10/16).
 *
 * The broad source-health owner computes this premise from its demand model.
 * Its comparison below is also the Chromium receiving comparison. The bounded
 * receiving projection starts with parents 1 and key, fails key's first load,
 * then successfully replays both. Each parent update must publish its changed
 * tag before the zero-acquisition result earns credit. It derives rows from
 * those input keys and updates, not
 * from the controller's segments. Native Promise settlement and real compiled
 * Collection queries supply the receiving path; the adapter remains controlled.
 * This projection promises no provider transport or framework hook schedule.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from './oracle-config.js'
import type { Verdict } from './oracle-config.js'
import type { CoveredDemandTrace } from './source-health-covered-demand-driver.js'

export const coveredReplayPaths = [`truncate`, `reload`] as const
export const coveredQueryPaths = [`ordinary`, `windowed`, `deferred`] as const
export const coveredConstructionPaths = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
export type CoveredDemandHistory = {
  key: 2 | 3
  replay: (typeof coveredReplayPaths)[number]
  receiver: (typeof coveredQueryPaths)[number]
  construction: (typeof coveredConstructionPaths)[number]
  failure: `reject` | `throw`
  replayAttempts: 1 | 2
  updates: number
  updateFailedParent: boolean
}

// This is the no-growth projection of the primary demand model: the held set
// did not change and its latest loads succeeded, so the uncovered set is empty.
export function checkCoveredDemandRequests(
  requests: ReadonlyArray<unknown>,
): Verdict {
  return (
    differs(
      `covered demand is not requested again`,
      `unchanged covered demand`,
      requests.length,
      0,
    ) ?? pass
  )
}

function modelCoveredDemand(history: CoveredDemandHistory) {
  return { rows: [1, history.key].map((key) => [key, key * 10, 0]) }
}

type ReceivingPath = Pick<
  CoveredDemandHistory,
  `replay` | `receiver` | `construction`
>
const path = (history: ReceivingPath) =>
  `${history.replay}:${history.receiver}:${history.construction}`
const paths = coveredReplayPaths.flatMap((replay) =>
  coveredQueryPaths.flatMap((receiver) =>
    coveredConstructionPaths.map((construction) => ({
      replay,
      receiver,
      construction,
    })),
  ),
)
const stateOf = (history: CoveredDemandHistory) =>
  `replay coverage:${path(history)}`
const states = paths.map(
  (entry) =>
    `replay coverage:${entry.replay}:${entry.receiver}:${entry.construction}`,
)
const arbitrary: fc.Arbitrary<CoveredDemandHistory> = fc.record({
  key: fc.constantFrom<2 | 3>(2, 3),
  replay: fc.constantFrom(...coveredReplayPaths),
  receiver: fc.constantFrom(...coveredQueryPaths),
  construction: fc.constantFrom(...coveredConstructionPaths),
  failure: fc.constantFrom(`reject` as const, `throw` as const),
  replayAttempts: fc.constantFrom<1 | 2>(1, 2),
  updates: fc.integer({ min: 1, max: 3 }),
  updateFailedParent: fc.boolean(),
})

// A construction adds a fresh receiving fixture before the complete sampled
// history. It does not replace the base's replay, receiver or construction path.
type ReceivingHistory = {
  base: CoveredDemandHistory
  preparations: Array<(typeof paths)[number]>
}
const receivingArbitrary: fc.Arbitrary<ReceivingHistory> = fc.record({
  base: arbitrary,
  preparations: fc.uniqueArray(
    fc.record({
      replay: fc.constantFrom(...coveredReplayPaths),
      receiver: fc.constantFrom(...coveredQueryPaths),
      construction: fc.constantFrom(...coveredConstructionPaths),
    }),
    { selector: path, maxLength: paths.length },
  ),
})
type ReceivingObservation = {
  history: CoveredDemandHistory
  trace: CoveredDemandTrace
}

export function checkCoveredDemandTrace(
  history: CoveredDemandHistory,
  trace: CoveredDemandTrace,
  expected = modelCoveredDemand(history),
): Verdict {
  const { rows } = expected
  const diagnostics = (verdict: Verdict): Verdict =>
    verdict.kind === `pass`
      ? verdict
      : {
          ...verdict,
          values: {
            actual: {
              observation: verdict.values?.actual,
              cleanupErrors: trace.cleanupErrors ?? [],
              nativeErrors: trace.nativeErrors ?? [],
            },
            expected: {
              observation: verdict.values?.expected,
              cleanupErrors: [],
              nativeErrors: [],
            },
          },
        }
  // Check the promised earlier cuts before crediting the covered-demand cut.
  // A failed setup or an error that never reached the query cannot prove it.
  const earlier =
    differs(
      `failed lazy demand`,
      `query status`,
      trace.failed.status,
      `ready`,
    ) ??
    differs(
      `failed lazy demand`,
      `request error cause`,
      trace.failed.originalCause,
      true,
    ) ??
    differs(
      `successful replay`,
      `query status`,
      trace.covered.status,
      `ready`,
    ) ??
    differs(
      `successful replay`,
      `request error`,
      trace.covered.hasError,
      false,
    ) ??
    differs(
      `successful replay`,
      `pending adapter loads`,
      trace.covered.pending,
      0,
    ) ??
    differs(`successful replay`, `rows`, trace.covered.rows, rows)
  if (earlier) return diagnostics(earlier)
  // The changed parent value must reach publication before a zero-request
  // result earns coverage credit. Otherwise a dropped update could pass.
  for (const [index, update] of trace.updates.entries()) {
    const requests = checkCoveredDemandRequests(update.requests)
    if (requests.kind !== `pass`) return diagnostics(requests)
    const changedKey = history.updateFailedParent ? history.key : 1
    const updatedRows = rows.map(([key, child]) => [
      key,
      child,
      key === changedKey ? index + 1 : 0,
    ])
    const difference =
      differs(
        `covered parent update`,
        `query status`,
        update.status,
        `ready`,
      ) ??
      differs(
        `covered parent update`,
        `request error`,
        update.hasError,
        false,
      ) ??
      differs(`covered parent update`, `rows`, update.rows, updatedRows)
    if (difference) return diagnostics(difference)
  }
  const count = differs(
    `covered parent updates`,
    `recorded cuts`,
    trace.updates.length,
    history.updates,
  )
  if (count) return diagnostics(count)
  // The registrar checks every fixture before reporting apparatus failures.
  // A clean earlier fixture's cleanup must not hide a later product violation.
  return pass
}

export function registerCoveredDemandReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: CoveredDemandHistory) => Promise<CoveredDemandTrace>
}) {
  oracleProperty<ReceivingHistory, { rows: Array<Array<number>> }>({
    id: options.id,
    law: {
      statement: `A non-join-key parent update starts no acquisition for retained lazy demand covered by successful replay.`,
      authority: `ARCHITECTURE normative laws 9, 10 and 16; the primary source-health demand model's successful-current-load projection.`,
      limits: `Controlled left join, numeric keys 1/2/3, truncate/reload after rejection or throw, ordinary/windowed/deferred startup and four public construction paths. One/two replay attempts and one/three updates. No provider or framework scheduling claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: receivingArbitrary,
      runs: 25,
      fixedSeeds: [20261215],
      states,
      constructed: paths.map((entry) => ({
        name: `${entry.replay}:${entry.receiver}:${entry.construction}`,
        enters: [
          `replay coverage:${entry.replay}:${entry.receiver}:${entry.construction}`,
        ],
        build: (base: ReceivingHistory): ReceivingHistory => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some((prior) => path(prior) === path(entry))
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: paths.map((entry) => ({
        name: `${entry.replay}:${entry.receiver}:${entry.construction}`,
        history: {
          base: {
            ...entry,
            key: 2,
            failure: `reject`,
            replayAttempts: 1,
            updates: 1,
            updateFailedParent: false,
          },
          preparations: [],
        } satisfies ReceivingHistory,
      })),
    },
    model: (history) => modelCoveredDemand(history.base),
    driver: async (history, observe) => {
      const inputs = [
        ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
        history.base,
      ]
      const reached = new Set<string>()
      for (const input of inputs) {
        const trace = await options.receive(input)
        observe(`covered demand trace`, { history: input, trace })
        const state = stateOf(input)
        if (
          !reached.has(state) &&
          trace.covered.pending === 0 &&
          !trace.covered.hasError &&
          JSON.stringify(trace.covered.rows) ===
            JSON.stringify(modelCoveredDemand(input).rows) &&
          trace.failed.originalCause
        ) {
          reached.add(state)
          observe(`reach`, state)
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (candidate) => candidate.checkpoint === `covered demand trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Covered-demand receiver omitted a receiving fixture`)
      const diagnostics = entries.flatMap((entry) => {
        const observation = entry.value as ReceivingObservation
        const { cleanupErrors = [], nativeErrors = [] } = observation.trace
        return cleanupErrors.length || nativeErrors.length
          ? [{ history: observation.history, cleanupErrors, nativeErrors }]
          : []
      })
      for (const entry of entries) {
        const observation = entry.value as ReceivingObservation
        const verdict = checkCoveredDemandTrace(
          observation.history,
          observation.trace,
          expected,
        )
        if (verdict.kind !== `pass`)
          return {
            ...verdict,
            values: {
              actual: {
                observation: verdict.values?.actual,
                receivingDiagnostics: diagnostics,
              },
              expected: verdict.values?.expected,
            },
          }
      }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Covered-demand receiving fixture failed`, { cause }),
          ),
          `Covered-demand receiving runtime or cleanup failed`,
        )
      return pass
    },
    calibrations: [
      {
        name: `earlier fixture errors do not hide a later duplicate request`,
        history: { constructed: `truncate:ordinary:standalone` },
        law: `unchanged covered demand`,
        corrupt: (observations) => {
          const entries = observations.filter(
            (entry) => entry.checkpoint === `covered demand trace`,
          )
          const first = entries[0]
          const last = entries.at(-1)
          return observations.map((entry) => {
            if (entry !== first && entry !== last) return entry
            const observation = entry.value as ReceivingObservation
            const { trace } = observation
            return {
              ...entry,
              value: {
                ...observation,
                trace:
                  entry === first
                    ? {
                        ...trace,
                        cleanupErrors: [`earlier fixture cleanup failure`],
                        nativeErrors: [`earlier fixture runtime failure`],
                      }
                    : {
                        ...trace,
                        updates: trace.updates.map((update, index) =>
                          index === 0 ? { ...update, requests: [[1]] } : update,
                        ),
                      },
              },
            }
          })
        },
      },
      {
        name: `the parent update never reaches the public row`,
        history: { fixed: `truncate:ordinary:standalone` },
        law: `rows`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  updates: observation.trace.updates.map((update) => ({
                    ...update,
                    rows: update.rows.map(([key, child]) => [key, child, 0]),
                  })),
                },
              },
            }
          }),
      },
      {
        name: `a covered request is duplicated`,
        history: { fixed: `truncate:ordinary:standalone` },
        law: `unchanged covered demand`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            const { trace } = observation
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...trace,
                  updates: trace.updates.map((update, index) =>
                    index === 0 ? { ...update, requests: [[1]] } : update,
                  ),
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}
