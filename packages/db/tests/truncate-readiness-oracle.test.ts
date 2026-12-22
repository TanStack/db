/**
 * This oracle owns the status a sync truncate's replacement gives a
 * Collection, checked at every status publication and after the commit. It
 * owns `src/collection/sync.ts`, and the `markReady()` and `fail()` of
 * `src/collection/lifecycle.ts`.
 *
 * ```ts
 * begin(); truncate(); commit()                                 // → collection.status 'ready', when the sync run has not failed
 * begin(); truncate({ markReady: false }); commit()             // → collection.status unchanged
 * begin(); truncate({ markReady: false }); truncate(); commit() // → 'ready': the transaction's last truncate decides, when the sync run has not failed
 * fail(error); begin(); truncate(); commit()                    // → status stays 'error' at every publication, the commit returns, and the replacement rows apply, when fail() came before the first ready
 * begin(); truncate(); commit()                                 // → queues behind the current publication, and the final replacement's intent decides the next status, when called inside a change subscriber
 * ```
 *
 * Replacement rows and readiness are independent sync observations. A truncate
 * promises readiness by default; markReady:false preserves the current status.
 * This owner supplies the core boundary required by the IndexedDB retirement
 * model. It does not change the optimistic history model's row/settlement laws.
 *
 * The reference fold is a sequence of authored replacements and status signals.
 * Every last truncate in one source transaction supplies that replacement's
 * readiness intent. Repeated transactions compose in publication order. We
 * cross initial loading/ready/error, all two-truncate intent pairs, and a held
 * optimistic transaction. Checks run inside public notifications as well as
 * after commit, so transient false readiness cannot hide behind a later status.
 *
 * A loading error is final for its sync run: after a `fail()` before the first
 * ready, the run's `markReady()` does nothing, so a replacement that promises
 * readiness still applies its rows, its commit returns, and the Collection
 * stays at `error`, at every publication of that replacement and of a later
 * one. Only `reload()` starts a new sync run. Authority: the glossary's
 * "loading error" ("It is final for its sync run: `markReady()` afterward does
 * nothing"), and `fail(error)` in the collection options guide's sync
 * lifecycle ("a later `markReady()` or `fail()` does nothing, and a write you
 * still make applies to the Collection. Only `reload()` starts a new run").
 */
import { expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { oracleProperty } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter.js'
import type { Verdict } from './oracle-config.js'
import type { SyncConfig } from '../src/types.js'

type Row = { id: number; value: string }
type Sync = Parameters<SyncConfig<Row, number>['sync']>[0]
type Intent = undefined | boolean
const intents: Array<Intent> = [undefined, true, false]
// The initial status before the replacement: `error` is a first load that the
// sync run ended with `fail()`.
const cells = (['loading', 'ready', 'error'] as const).flatMap((status) =>
  [false, true].flatMap((held) =>
    intents.flatMap((first) =>
      intents.map((last) => ({ status, held, first, last })),
    ),
  ),
)
type Cell = (typeof cells)[number]

// The model: after the initial error the run's markReady() does nothing, so
// every replacement keeps `error` (the decision in the opening comment).
// Otherwise an authored replacement with `markReady: false` keeps the current
// status, and every other final intent makes the collection ready.
function expectedReplacementStatus(status: Cell[`status`], last: Intent) {
  if (status === `error`) return `error`
  return last === false ? status : `ready`
}

// A later ordinary replacement promises readiness, which the failed run
// still cannot give.
function expectedLaterStatus(status: Cell[`status`]) {
  return status === `error` ? `error` : `ready`
}

// The check: every publication of one replacement, and the status after its
// commit, follow the model. `checkpoint` names the replacement.
function expectReplacementStatus(
  checkpoint: string,
  committed: string,
  observed: ReadonlyArray<string>,
  expectedStatus: string,
): void {
  oracleAssertion(checkpoint, () => {
    expect(committed).toBe(expectedStatus)
    expect(
      observed.filter((value) => value !== expectedStatus),
      'status at publication',
    ).toEqual([])
  })
}

// The model for reentrant batches: the final intent alone decides the status.
// A `false` intent leaves the Collection loading; any other ends ready.
function expectReentrantStatuses(
  committed: string,
  statuses: ReadonlyArray<string>,
  last: Intent,
): void {
  oracleAssertion(`reentrant batch status`, () => {
    expect(committed).toBe(last === false ? 'loading' : 'ready')
    expect(statuses).toEqual(last === false ? [] : ['ready'])
  })
}

// A calibration's wrong answer: a `fail` that does not end the sync run, or a
// corrupted reading of the later publications or of the replacement rows.
// Production supplies every value when a field is absent.
type Wrong = {
  fail?: (sync: Sync, error: Error) => void
  laterPublications?: (statuses: Array<string>) => Array<string>
  replacementRows?: (rows: Array<Row>) => Array<Row>
}

// The replacement-readiness case: it drives production and compares each cut
// with the model above. `fail` ends the sync run for an `error` cell. The
// driver reports `initial-error` only when production shows that status
// before the replacement.
async function runReplacementCell(
  { status, held, first, last }: Cell,
  observe: (checkpoint: string, value: unknown) => void,
  wrong: Wrong = {},
): Promise<void> {
  const fail = wrong.fail ?? ((sync: Sync, error: Error) => sync.fail(error))
  let sync!: Sync
  const finish = createDeferred<void>()
  const c = createCollection<Row, number>({
    getKey: (row) => row.id,
    startSync: true,
    gcTime: Infinity,
    sync: {
      sync: (params) => {
        sync = params
      },
    },
    onInsert: () => finish.promise,
  })
  const observed: Array<string> = []
  const stop = c.subscribeChanges(() => {
    observed.push(c.status)
  })
  c.on('status:change', ({ status: next }) => {
    observed.push(next)
  })
  try {
    sync.begin()
    sync.write({ type: 'insert', value: { id: 1, value: 'initial' } })
    sync.commit()
    if (status === 'ready') sync.markReady()
    // Loading admits edits after sync entry; an error cell authors its edit
    // before the run fails.
    const optimistic = held
      ? c.insert({ id: 9, value: 'optimistic' })
      : undefined
    if (status === `error`) fail(sync, new Error(`initial sync failed`))
    if (c.status === `error`) observe(`reach`, `initial-error`)
    observed.length = 0
    // Structural callable widening makes the pre-fix run reach assertions:
    // an ignored option is a semantic failure, never a compiler-error witness.
    const truncate: (options?: { markReady?: boolean }) => void = sync.truncate
    sync.begin()
    truncate(first === undefined ? undefined : { markReady: first })
    sync.write({ type: 'insert', value: { id: 2, value: 'discarded' } })
    truncate(last === undefined ? undefined : { markReady: last })
    sync.write({ type: 'insert', value: { id: 3, value: 'replacement' } })
    // The law promises that the commit returns, after an initial error too, so
    // a throw here is a violation at this cut, not a setup failure.
    let receipt: ReturnType<Sync['commit']>
    try {
      receipt = sync.commit()
    } catch (error) {
      rejectAt(
        `replacement commit returns`,
        error instanceof Error ? error : new Error(String(error)),
      )
    }
    const expectedStatus = expectedReplacementStatus(status, last)
    expectReplacementStatus(
      `replacement status`,
      c.status,
      observed,
      expectedStatus,
    )
    // The replacement's rows apply in every cell, after a loading error too.
    const rows = (wrong.replacementRows ?? ((value) => value))(
      [...c.base.values()].map((row) => ({ id: row.id, value: row.value })),
    )
    oracleAssertion(`replacement rows`, () =>
      expect(rows).toEqual([{ id: 3, value: 'replacement' }]),
    )
    await receipt
    const optimisticValue = c.get(9)?.value
    if (held)
      oracleAssertion(`held optimistic row`, () =>
        expect(optimisticValue).toBe('optimistic'),
      )
    finish.resolve()
    await optimistic?.when(`settled`)
    const settled = c.status
    oracleAssertion(`settled status`, () =>
      expect(settled).toBe(expectedStatus),
    )
    // A later independent ordinary replacement is ready, unless the run failed.
    observed.length = 0
    sync.begin()
    sync.truncate()
    sync.commit()
    const laterPublications = (wrong.laterPublications ?? ((value) => value))([
      ...observed,
    ])
    expectReplacementStatus(
      `later replacement status`,
      c.status,
      laterPublications,
      expectedLaterStatus(status),
    )
    const laterSize = c.size
    oracleAssertion(`later replacement rows`, () => expect(laterSize).toBe(0))
  } finally {
    finish.resolve()
    stop.unsubscribe()
    await c.cleanup()
  }
}

// One judged run of a cell, with an optional wrong answer for a calibration.
function replacementJudgment(
  plan: Cell,
  observe: (checkpoint: string, value: unknown) => void,
  wrong?: Wrong,
): Promise<void> {
  return recordAssertionJudgment(
    `truncate-readiness.replacement-intent`,
    plan,
    observe,
    () => runReplacementCell(plan, observe, wrong),
  )
}

// The failed run with default intents and no held write: each calibration
// corrupts one reading of it.
const failedRunCell = cells.findIndex(
  (cell) =>
    cell.status === `error` &&
    !cell.held &&
    cell.first === undefined &&
    cell.last === undefined,
)

// What this oracle owns: the gap report judges how a truncate's replacement
// rows set the Collection's readiness, in the sync path of sync.ts, and the
// lifecycle guards that make a loading error final, by this file's tests.
oracleProperty<Cell, Verdict>({
  id: `truncate-readiness.replacement-intent`,
  law: {
    statement: `A truncate's replacement makes the Collection ready unless its final authored intent is markReady:false, which keeps the current status, at every publication and after commit. After a fail() before the first ready, every replacement still applies its rows, its commit returns, and the Collection stays at error at every publication of that replacement and of a later one.`,
    authority: `Sync truncate readiness contract stated above, the core boundary required by the IndexedDB retirement model; the glossary's loading error ("markReady() afterward does nothing") and fail(error) in the collection options guide's sync lifecycle.`,
    limits: `Initial loading, ready, or failed (error) status, every pair of two truncate intents in one transaction, an optional held optimistic transaction, and one later ordinary replacement. No reload after the failure, and no fail() after the first ready.`,
  },
  owns: [
    `src/collection/sync.ts`,
    `src/collection/lifecycle.ts#CollectionLifecycleManager.markReady`,
    `src/collection/lifecycle.ts#CollectionLifecycleManager.fail`,
  ],
  histories: { enumerated: cells, states: [`initial-error`] },
  label: (cell) =>
    `replacement readiness follows the final authored intent: ${JSON.stringify(cell)}`,
  model: recordedAssertionJudgment,
  driver: (plan, observe) => replacementJudgment(plan, observe),
  check: forwardAssertionJudgment,
  calibrations: [
    {
      // A wrong observation: the error cell's run never fails, so the
      // replacement reads `ready` where the model owes `error`.
      name: `an error cell whose run never failed reads ready`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        replacementJudgment(plan, observe, { fail: () => {} }),
    },
    {
      // After a genuine fail(), a later replacement publishes `ready` once.
      name: `a failed run's later replacement publishes ready`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        replacementJudgment(plan, observe, {
          laterPublications: (statuses) => [...statuses, `ready`],
        }),
    },
    {
      // After a genuine fail(), the replacement keeps the rows it replaced.
      name: `a failed run's replacement keeps the old rows`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        replacementJudgment(plan, observe, {
          replacementRows: () => [{ id: 1, value: `initial` }],
        }),
    },
  ],
})

// Reentrant commits queue behind the publication currently notifying observers.
// Their final replacement determines the next published batch, including its
// readiness intent. An earlier replaced snapshot must not make that batch ready.
// The Collection starts loading, so only a replacement can make it ready.
const reentrantPairs = intents.flatMap((first) =>
  intents.map((last) => ({ first, last })),
)

async function runReentrantPair({
  first,
  last,
}: (typeof reentrantPairs)[number]): Promise<void> {
  let sync!: Sync
  const c = createCollection<Row, number>({
    getKey: (row) => row.id,
    startSync: true,
    gcTime: Infinity,
    sync: {
      sync: (params) => {
        sync = params
      },
    },
  })
  let entered = false
  const receipts: Array<ReturnType<Sync['commit']>> = []
  const statuses: Array<string> = []
  c.on('status:change', ({ status }) => {
    statuses.push(status)
  })
  const subscription = c.subscribeChanges(() => {
    if (entered) return
    entered = true
    for (const [index, markReady] of [first, last].entries()) {
      sync.begin()
      sync.truncate(markReady === undefined ? undefined : { markReady })
      sync.write({
        type: 'insert',
        value: { id: index + 2, value: 'replacement' },
      })
      receipts.push(sync.commit())
    }
  })
  try {
    sync.begin()
    sync.write({ type: 'insert', value: { id: 1, value: 'trigger' } })
    sync.commit()
    await Promise.all(receipts)
    expect(entered).toBe(true)
    expectReentrantStatuses(c.status, statuses, last)
    const keys = [...c.keys()]
    oracleAssertion(`reentrant batch rows`, () => expect(keys).toEqual([3]))
  } finally {
    subscription.unsubscribe()
    await c.cleanup()
  }
}

oracleProperty<(typeof reentrantPairs)[number], Verdict>({
  id: `truncate-readiness.reentrant-batches`,
  law: {
    statement: `Reentrant replacement commits queue behind the current publication, and the final replacement's readiness intent alone decides the next batch's status.`,
    authority: `Sync truncate readiness contract stated above, the core boundary required by the IndexedDB retirement model`,
    limits: `Every pair of readiness intents for two reentrant replacement transactions on a loading Collection.`,
  },
  owns: [`src/collection/sync.ts`],
  histories: reentrantPairs,
  label: (pair) =>
    `composes readiness of reentrant replacement batches: ${JSON.stringify(pair)}`,
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `truncate-readiness.reentrant-batches`,
      plan,
      observe,
      () => runReentrantPair(plan),
    ),
  check: forwardAssertionJudgment,
})
