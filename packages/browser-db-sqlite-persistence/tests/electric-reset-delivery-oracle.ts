/**
 * A completed subset does not certify the replacement log after a 409. The
 * same SDK schedule reaches both native Node and Chromium OPFS. The subset's
 * row and load settlement demonstrate demand completion independently of the
 * durable reset marker, which survives until live up-to-date.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import type {
  ElectricResetDelivery,
  recordElectricResetDelivery,
} from './electric-reset-delivery-driver'

type Observation = Awaited<ReturnType<typeof recordElectricResetDelivery>>

export function registerElectricResetDelivery(
  run: (history: ElectricResetDelivery) => Promise<Observation>,
  setup: { id: string; host: string; owns: Array<string> },
) {
  const cuts = [`interrupt`, `complete`] as const
  oracleProperty({
    id: setup.id,
    owns: setup.owns,
    law: {
      statement: `A successful subset does not finish an ordinary Electric log reset. A reopen before live up-to-date uses a fresh log. Live up-to-date permits a complete continuation.`,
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
    model: (history) => ({ id: 2, name: history.name }),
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
      if (result.cleanupErrors.length)
        return fail(`cleanup`, result.cleanupErrors.join(`\n`))
      return pass
    },
    calibrations: cuts.map((next) => ({
      name: `missing replacement log evidence for ${next}`,
      law: `Electric log reset completion`,
      history: { constructed: next },
      corrupt: (trace) =>
        trace.map((entry) => ({
          ...entry,
          value: {
            ...(entry.value as Observation),
            replacementRequested: false,
          },
        })),
    })),
  })
}
