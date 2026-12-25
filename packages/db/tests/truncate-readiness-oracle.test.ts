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
 * The TLA model follows authored replacements and status signals.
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
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { oracleProperty } from './oracle-config.js'
import { prepareTruncateModel } from './truncate-readiness-tla-model.js'
import type { PreparedTlaModel, TlaPrediction } from '@tanstack/oracles/tla'
import type { Observation } from './oracle-config.js'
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

// TLA supplies every expected status and row at the existing observation cuts.
// Its receipt protocol is shared with the original formal model; this layer
// adds the status and row observations already promised by these two laws.
const intent = (value: Intent) =>
  value === undefined ? 'default' : value ? 'ready' : 'preserve'
const replacementModels: Array<
  PreparedTlaModel<Cell, Record<string, unknown>>
> = []
for (const held of [false, true]) {
  replacementModels.push(
    await prepareTruncateModel<Cell>(
      'replacement',
      held,
      'truncate-readiness.replacement-intent',
      (cell) => [
        `Replace(${JSON.stringify(cell.status)},${JSON.stringify(intent(cell.first))},${JSON.stringify(intent(cell.last))})`,
        'ReadReplacementRows',
        ...(cell.held ? ['ObserveHeldRow'] : []),
        'ReleaseHandler',
        'LaterReplacement',
        'ReadEmptyReplacement',
      ],
    ),
  )
}
const replacementModel = (cell: Cell) => replacementModels[Number(cell.held)]!

// Every publication must agree with the independently checked committed
// status. Like the previous comparison, this leaves publication counts free.
function statusObservation(committed: string, observed: ReadonlyArray<string>) {
  return {
    committed,
    publicationsAgree: observed.every((value) => value === committed),
  }
}

// Reach is framework metadata, recorded from the actual pre-replacement status.
// It is also compared to TLA as initialError at the first semantic checkpoint.
const semanticTrace = (trace: ReadonlyArray<Observation>) =>
  trace.filter((entry) => entry.checkpoint !== 'reach')

// A calibration's wrong answer: a `fail` that does not end the sync run, or a
// corrupted reading of the later publications or of the replacement rows.
// Production supplies every value when a field is absent.
type Wrong = {
  fail?: (sync: Sync, error: Error) => void
  laterPublications?: (statuses: Array<string>) => Array<string>
  replacementRows?: (rows: Array<Row>) => Array<Row>
}

// The replacement-readiness case records production at the existing cuts.
// `fail` ends the sync run for an `error` cell. The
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
    const initialError = c.status === `error`
    if (initialError) observe(`reach`, `initial-error`)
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
      // Only this authored return obligation turns a throw into a semantic
      // observation. Setup, other production calls and cleanup still throw.
      observe('replacement commit returns', { returned: false })
      throw error
    }
    observe('replacement status', {
      ...statusObservation(c.status, observed),
      initialError,
    })
    // The replacement's rows apply in every cell, after a loading error too.
    const rows = (wrong.replacementRows ?? ((value) => value))(
      [...c.base.values()].map((row) => ({ id: row.id, value: row.value })),
    )
    observe('replacement rows', { rows })
    await receipt
    const optimisticValue = c.get(9)?.value
    if (held)
      observe('held optimistic row', {
        optimisticValue: optimisticValue ?? 'absent',
      })
    finish.resolve()
    await optimistic?.when(`settled`)
    const settled = c.status
    observe('settled status', { status: settled })
    // A later independent ordinary replacement is ready, unless the run failed.
    observed.length = 0
    sync.begin()
    sync.truncate()
    sync.commit()
    const laterPublications = (wrong.laterPublications ?? ((value) => value))([
      ...observed,
    ])
    observe(
      'later replacement status',
      statusObservation(c.status, laterPublications),
    )
    const laterSize = c.size
    observe('later replacement rows', { size: laterSize })
  } finally {
    finish.resolve()
    stop.unsubscribe()
    await c.cleanup()
  }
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
oracleProperty<Cell, TlaPrediction<Record<string, unknown>>>({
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
  model: (plan) => replacementModel(plan).predict(plan),
  driver: (plan, observe) => runReplacementCell(plan, observe),
  check: (plan, trace, expected) =>
    replacementModel(plan).check(plan, semanticTrace(trace), expected),
  calibrations: [
    {
      // A wrong observation: the error cell's run never fails, so the
      // replacement reads `ready` where the model owes `error`.
      name: `an error cell whose run never failed reads ready`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        runReplacementCell(plan, observe, { fail: () => {} }),
    },
    {
      // After a genuine fail(), a later replacement publishes `ready` once.
      name: `a failed run's later replacement publishes ready`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        runReplacementCell(plan, observe, {
          laterPublications: (statuses) => [...statuses, `ready`],
        }),
    },
    {
      // After a genuine fail(), the replacement keeps the rows it replaced.
      name: `a failed run's replacement keeps the old rows`,
      history: { enumerated: failedRunCell },
      law: `truncate-readiness.replacement-intent`,
      driver: (plan, observe) =>
        runReplacementCell(plan, observe, {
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

type ReentrantPair = (typeof reentrantPairs)[number]
const reentrantModel = await prepareTruncateModel<ReentrantPair>(
  'reentrant',
  false,
  'truncate-readiness.reentrant-batches',
  (pair) => [
    `Reentrant(${JSON.stringify(intent(pair.first))},${JSON.stringify(intent(pair.last))})`,
    'ReadReentrantStatuses',
    'ReadReentrantKeys',
  ],
)

async function runReentrantPair(
  { first, last }: ReentrantPair,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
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
    observe('reentrant entry', { entered })
    observe('reentrant batch status', { committed: c.status, statuses })
    const keys = [...c.keys()]
    observe('reentrant batch rows', { keys })
  } finally {
    subscription.unsubscribe()
    await c.cleanup()
  }
}

oracleProperty<ReentrantPair, TlaPrediction<Record<string, unknown>>>({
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
  model: reentrantModel.predict,
  driver: runReentrantPair,
  check: reentrantModel.check,
})
