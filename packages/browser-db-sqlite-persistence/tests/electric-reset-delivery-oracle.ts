/**
 * This oracle owns the promise that a completed subset does not finish an
 * ordinary Electric log reset after a 409, checked on native Node and Chromium
 * OPFS rows, load settlement and the durable reset marker. Each host that
 * registers it names the production code it owns in its own `owns` list.
 *
 * ```ts
 * a subset load completes after a 409 reset // → the durable reset marker stays until live up-to-date
 * a reopen before live up-to-date           // → uses a fresh log
 * live up-to-date                           // → keeps the replacement and the applied subset rows and permits a complete continuation
 * ```
 *
 * A completed subset does not certify the replacement log after a 409. The
 * same SDK schedule reaches both native Node and Chromium OPFS. The subset's
 * row and load settlement demonstrate demand completion independently of the
 * durable reset marker, which survives until live up-to-date.
 * Completing that log supplies no deletion of the applied demanded row. Its
 * final public and durable result therefore contains both authored inserts.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import type { Observation as OracleObservation } from '../../db/tests/oracle-property'
import type {
  ElectricResetDelivery,
  recordElectricResetDelivery,
} from './electric-reset-delivery-driver'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type Observation = Awaited<ReturnType<typeof recordElectricResetDelivery>>

export function registerElectricResetDelivery(
  run: (history: ElectricResetDelivery) => Promise<Observation>,
  setup: {
    id: string
    host: string
    owns: Array<string>
    realHost?: RealHostBudget
  },
) {
  const cuts = [`interrupt`, `complete`] as const
  withRealHost(
    setup.realHost,
    oracleProperty,
  )({
    id: setup.id,
    owns: setup.owns,
    law: {
      statement: `A successful subset does not finish an ordinary Electric log reset. A reopen before live up-to-date uses a fresh log. Live up-to-date retains the replacement and applied subset rows and permits a complete continuation.`,
      authority: `Electric collection cleanup and resume safety, and the documented distinction between subset and source completion.`,
      limits: `Installed SDK with authored HTTP replies and real ${setup.host}; one managed on-demand Collection, no optimizer or SDK changes.`,
    },
    histories: {
      arbitrary: fc.record({
        name: fc.string({ minLength: 1, maxLength: 8 }),
        next: fc.noShrink(fc.constantFrom(...cuts)),
      }),
      runs: 3,
      fixedSeeds: [2209],
      states: cuts,
      constructed: cuts.map((next) => ({
        name: next,
        enters: [next],
        build: (history: ElectricResetDelivery) => ({ ...history, next }),
      })),
    },
    model: (history) => ({
      id: 2,
      name: history.name,
      replacement: { id: 1, name: history.name },
      completedRows: [
        { id: 1, name: history.name },
        { id: 2, name: history.name },
      ],
    }),
    driver: async (history, observe) =>
      observe(`reset and subset delivery`, await run(history)),
    reached: (history, trace) => {
      const result = trace[0]?.value as Observation | undefined
      return result?.ordinary &&
        result.replacementRequested &&
        !result.loadError
        ? [history.next]
        : []
    },
    check: (history, trace, expected) => {
      const result = trace[0]?.value as Observation | undefined
      const fail = (checkpoint: string, difference: string) =>
        violation(checkpoint, difference, `Electric log reset completion`)
      if (!result?.ordinary || !result.replacementRequested)
        return fail(`provider reset`, JSON.stringify(result))
      if (result.before !== `reset`)
        return fail(`409 records reset`, JSON.stringify(result))
      if (
        result.loadError ||
        result.publicSubset?.id !== expected.id ||
        result.publicSubset.name !== expected.name ||
        result.durableSubset?.id !== expected.id ||
        result.durableSubset.name !== expected.name
      )
        return fail(
          `subset applies before live up-to-date`,
          JSON.stringify(result),
        )
      if (result.during !== `reset`)
        return fail(`subset leaves reset marker`, JSON.stringify(result))
      if (
        history.next === `complete`
          ? result.completed?.kind !== `resume` ||
            result.completed.handle !== `replacement` ||
            result.completed.offset !== `30_0`
          : result.restartedAt?.offset !== `now` ||
            result.restartedAt.handle !== null
      )
        return fail(`completion or interrupted reopen`, JSON.stringify(result))
      if (
        history.next === `complete` &&
        !result.completedSourceCompletion?.some((event) =>
          `writes` in event ? event.writes > 0 : true,
        )
      )
        return fail(
          `live completion application`,
          `the completed response has no original source application evidence`,
        )
      const sorted = (rows: typeof result.completedRows) =>
        rows?.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id - b.id)
      if (
        history.next === `complete` &&
        (JSON.stringify(sorted(result.completedRows)) !==
          JSON.stringify(expected.completedRows) ||
          JSON.stringify(sorted(result.completedPublicRows)) !==
            JSON.stringify(expected.completedRows))
      )
        return fail(
          `source and subset rows at live completion`,
          JSON.stringify(result),
        )
      if (result.cleanupErrors.length)
        return fail(`cleanup`, result.cleanupErrors.join(`\n`))
      return pass
    },
    calibrations: [
      ...cuts.map((next) => ({
        name: `missing replacement log evidence for ${next}`,
        law: `Electric log reset completion`,
        history: { constructed: next },
        corrupt: (trace: ReadonlyArray<OracleObservation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as Observation),
              replacementRequested: false,
            },
          })),
      })),
      // Both authored inserts remain after the completed log. Corrupt each
      // receiving projection independently while retaining earlier subset rows.
      ...([`omitted`, `changed`] as const).map((mutation) => ({
        name: `replacement log row is ${mutation} at live completion`,
        law: `Electric log reset completion`,
        history: { constructed: `complete` },
        corrupt: (trace: ReadonlyArray<OracleObservation>) =>
          trace.map((entry) => {
            const value = entry.value as Observation
            return {
              ...entry,
              value: {
                ...value,
                completedRows: value.completedRows?.flatMap((row) =>
                  row.id !== 1
                    ? [row]
                    : mutation === `omitted`
                      ? []
                      : [{ ...row, name: `${row.name}:corrupted` }],
                ),
              },
            }
          }),
      })),
      ...([`completedRows`, `completedPublicRows`] as const).flatMap((field) =>
        ([`omitted`, `changed`] as const).map((mutation) => ({
          name: `applied subset row is ${mutation} in ${field} at live completion`,
          law: `Electric log reset completion`,
          history: { constructed: `complete` },
          corrupt: (trace: ReadonlyArray<OracleObservation>) =>
            trace.map((entry) => {
              const value = entry.value as Observation
              return {
                ...entry,
                value: {
                  ...value,
                  [field]: value[field]?.flatMap((row) =>
                    row.id !== 2
                      ? [row]
                      : mutation === `omitted`
                        ? []
                        : [{ ...row, name: `${row.name}:corrupted` }],
                  ),
                },
              }
            }),
        })),
      ),
      {
        name: `live completion has only an empty reservation receipt`,
        law: `Electric log reset completion`,
        history: { constructed: `complete` },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as Observation),
              completedSourceCompletion: [{ event: `applied`, writes: 0 }],
            },
          })),
      },
    ],
  })
}
