/**
 * # What happens to an Effect whose graph step throws?
 *
 * This oracle owns what an Effect does when a step of its query graph throws,
 * checked on its error report, its `disposed` flag, its source's subscriber
 * count, its handler calls, and the writer's own call. It owns
 * `src/query/effect.ts`.
 *
 * ```ts
 * createEffect({ query, onBatch, onEnter, onSourceError }) // → a graph step that throws is reported once, to onSourceError or else console.error
 *                                                          // → effect.disposed is true and every source is released
 *                                                          // → no handler runs for the failed step
 * commit()                                                 // → does not throw and reports nothing uncaught, when the source write runs the throwing step
 *                                                          // → runs no handler, when it follows the failure
 * ```
 *
 * An Effect runs a D2 graph over its sources. A step of that graph can throw:
 * a `select` callback fails on one row, or a row that `hash` rejects (a
 * cyclic value) reaches an operator that hashes it. After such a throw the
 * graph's operator state is partly applied, so another run over it can emit
 * wrong rows.
 *
 * Law (crash-only programming is the rule: either we work correctly or we
 * crash; maintainer decision, 2026-12-01; the live query already fails closed
 * on the same throw, `collection-config-builder.ts`): a graph step that throws
 * ends the Effect. The error is reported once, through `onSourceError` when
 * the Effect has one and `console.error` otherwise; the Effect is disposed and
 * every source released; no handler runs for the failed step; a later source
 * change produces nothing; and the throw escapes neither to the writer that
 * triggered the run nor as an uncaught microtask error. Whether the throwing
 * row is in the initial data or arrives later, the cut is the same.
 *
 * Model: the per-scenario expectations above, written as marked comparisons
 * in `runCrashScenario`; a design that lets the Effect keep running, reports
 * twice, or lets the throw escape fails one of them. The model does not read
 * production's runner state.
 *
 * History grammar: the cause (`select`, a per-row `fn.select` that throws on
 * a marked row, which the compiler runs as a D2 map step; `cyclic`, a row that
 * holds itself and reaches `distinct`, whose hash rejects it), when the row
 * arrives (`initial` data, or a `later` write after the first batch ran), and
 * the error path (`callback` or `console`). Every history enters
 * `graph-step-throws`.
 *
 * Production path: a real `createEffect` over a mock sync Collection. The
 * observation cuts are the public ones: the error callback or console, the
 * handle's `disposed`, the source's subscriber count, handler counts, and the
 * writer's own call.
 *
 * Limits: one source and one throwing row per history; a throw inside a
 * handler is the separate `onError` contract; sources that fail on their own
 * are `onSourceError`'s existing cases.
 */

import { describe, expect, vi } from 'vitest'
import { createCollection, createEffect } from '../src/index.js'
import {
  captureMicrotaskErrors,
  flushPromises,
  mockSyncCollectionOptions,
} from './utils.js'
import { oracleProperty } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import type { Verdict } from './oracle-config.js'

type Row = { id: number; label: string; self?: unknown }
type Scenario = {
  cause: `select` | `cyclic`
  when: `initial` | `later`
  errorPath: `callback` | `console`
}

const scenarios: Array<Scenario> = ([`select`, `cyclic`] as const).flatMap(
  (cause) =>
    ([`initial`, `later`] as const).flatMap((when) =>
      ([`callback`, `console`] as const).map((errorPath) => ({
        cause,
        when,
        errorPath,
      })),
    ),
)

function poisonRow(cause: Scenario[`cause`]): Row {
  const row: Row = { id: 9, label: `poison` }
  if (cause === `cyclic`) row.self = row
  return row
}

// The expected report: the select's own error, or hash's cyclic rejection.
function expectedReport(cause: Scenario[`cause`]): RegExp {
  return cause === `select` ? /select failed/ : /cyclic/
}

async function runCrashScenario(
  { cause, when, errorPath }: Scenario,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const uncaught = captureMicrotaskErrors()
  const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
  const poison = poisonRow(cause)
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `effect-crash-${cause}-${when}-${errorPath}`,
      getKey: (row) => row.id,
      initialData:
        when === `initial`
          ? [{ id: 1, label: `ok` }, poison]
          : [{ id: 1, label: `ok` }],
    }),
  )
  const reported: Array<Error> = []
  let batches = 0
  let entered = 0
  let escaped: unknown
  let effect: ReturnType<typeof createEffect> | undefined
  try {
    effect = createEffect({
      id: `effect-crash-${cause}-${when}-${errorPath}`,
      query: (q) => {
        // fn.select runs per row inside the graph (a D2 map step).
        const selected = q.from({ row: source }).fn.select(({ row }) => {
          if (cause === `select` && row.label === `poison`)
            throw new Error(`select failed`)
          return { id: row.id, label: row.label, self: row.self }
        })
        return cause === `cyclic` ? selected.distinct() : selected
      },
      onBatch: () => {
        batches++
      },
      onEnter: () => {
        entered++
      },
      onSourceError:
        errorPath === `callback`
          ? (error) => {
              reported.push(error)
            }
          : undefined,
    })
    await flushPromises()
    if (when === `later`) {
      oracleAssertion(`handlers ran before the throw`, () =>
        expect(entered).toBe(1),
      )
      source.utils.begin()
      source.utils.write({ type: `insert`, value: poison })
      source.utils.commit()
    }
  } catch (error) {
    escaped = error
  }
  try {
    await flushPromises()
    observe(`reach`, `graph-step-throws`)
    oracleAssertion(`the throw does not escape to the writer`, () =>
      expect(escaped).toBeUndefined(),
    )
    oracleAssertion(`the Effect handle exists`, () =>
      expect(effect).toBeDefined(),
    )
    const reports =
      errorPath === `callback`
        ? reported.map((error) => error.message)
        : consoleError.mock.calls.map((call) => call.join(` `))
    oracleAssertion(`the failure is reported once`, () =>
      expect(reports).toHaveLength(1),
    )
    oracleAssertion(`the report names the failed step`, () =>
      expect(reports[0]).toMatch(expectedReport(cause)),
    )
    oracleAssertion(`the Effect is disposed`, () =>
      expect(effect?.disposed).toBe(true),
    )
    oracleAssertion(`every source is released`, () =>
      expect(source.subscriberCount).toBe(0),
    )
    oracleAssertion(`no handler runs for the failed step`, () =>
      expect(entered).toBe(when === `later` ? 1 : 0),
    )
    const before = [batches, entered]
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: 2, label: `ok` } })
    source.utils.commit()
    await flushPromises()
    oracleAssertion(`a later change produces nothing`, () =>
      expect([batches, entered]).toEqual(before),
    )
    oracleAssertion(`nothing is reported uncaught`, () =>
      expect(uncaught.errors).toEqual([]),
    )
  } finally {
    consoleError.mockRestore()
    uncaught.restore()
    await effect?.dispose()
    await source.cleanup()
  }
}

describe(`Effect crash oracle`, () => {
  oracleProperty<Scenario, Verdict>({
    id: `effect-crash.graph-step-throws`,
    law: {
      statement: `A graph step that throws ends the Effect: the error is reported once through onSourceError or console.error, the Effect is disposed and its sources released, no handler runs for the failed step or any later change, and the throw escapes neither to the writer nor uncaught.`,
      authority: `Crash-only programming (maintainer decision, 2026-12-01); the live query's fail-closed path in collection-config-builder.ts; the onSourceError and dispose contracts in src/query/effect.ts.`,
      limits: `One source and one throwing row per history, a functional select or a cyclic row at distinct, initial or later arrival, callback or console reporting.`,
    },
    // What this oracle owns: the gap report judges the runner's graph run and
    // error routing by these histories.
    owns: [`src/query/effect.ts`],
    histories: { enumerated: scenarios, states: [`graph-step-throws`] },
    label: (scenario) => `fails closed: ${JSON.stringify(scenario)}`,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`effect fails closed`, plan, observe, () =>
        runCrashScenario(plan, observe),
      ),
    check: forwardAssertionJudgment,
  })
})
