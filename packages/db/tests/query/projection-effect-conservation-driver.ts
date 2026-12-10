import {
  Query,
  caseWhen,
  createLiveQueryCollection,
  eq,
  groupKeys,
  include,
} from '../../src/query/index.js'
import { createEffect } from '../../src/query/effect.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import {
  cleanupAfterOracle,
  noPrimaryFailure,
  readChildren,
} from './includes-functional-projection-support.js'
import { createConservationRecorder } from './projection-conservation-recorder.js'
import { createEffectKeyObservation } from './effect-conservation-key-observation.js'
import {
  groupedProjectionCuts,
  groupedProjectionState,
  predicateIntervalCuts,
  predicateIntervalState,
  weightedFacadeCuts,
  weightedFacadeState,
} from './includes-projection-conservation-check-oracle.js'
import type { EffectWeightedHistory } from './includes-effect-conservation-check-oracle.js'
import type {
  GroupedProjectionHistory,
  PredicateIntervalHistory,
} from './includes-projection-conservation-check-oracle.js'
import type { Effect } from '../../src/query/effect.js'

type PublicEvent = {
  type: `enter` | `update` | `exit`
  key: unknown
  value: unknown
  previousValue?: unknown
}
type SnapshotEvent = PublicEvent
type Family =
  | { family: `weighted`; history: EffectWeightedHistory }
  | { family: `predicate`; history: PredicateIntervalHistory }
type Observer = (checkpoint: string, value: unknown) => void

// Public Effect events supply the signed observation: update means retire its
// previousValue and insert its value. This adapter predicts no selected result.
// Each channel has independent reference names, raw deltas and retained values.
function createEffectRecorder(
  predicate: boolean,
  field: `group` | `count` = `count`,
  observeKey: (key: unknown) => unknown = (key) => key,
) {
  const output = createConservationRecorder(field)
  const events: Array<SnapshotEvent> = []
  const records = new WeakMap<object, number>()
  const retained = new Map<number, { value: object; initial: object }>()
  let nextRecord = 0
  const snapshotRecord = (value: object) =>
    Object.create(
      Object.getPrototypeOf(value),
      Object.getOwnPropertyDescriptors(value),
    ) as object
  const selected = (value: unknown) =>
    predicate ? (value as { id: unknown }).id : value
  const record = (value: unknown, weight: number) => {
    if (
      !predicate &&
      value !== null &&
      typeof value === `object` &&
      !records.has(value)
    ) {
      const reference = nextRecord++
      records.set(value, reference)
      retained.set(reference, { value, initial: snapshotRecord(value) })
    }
    return output.record(selected(value), weight)
  }
  return {
    receive(event: PublicEvent) {
      const previousValue =
        event.type === `update` ? record(event.previousValue, -1) : undefined
      const value = record(event.value, event.type === `exit` ? -1 : 1)
      events.push({
        type: event.type,
        key: observeKey(event.key),
        value,
        ...(event.type === `update` ? { previousValue } : {}),
      })
    },
    drain(error: string | null, disposed: boolean) {
      return {
        error,
        disposed,
        deltas: output.drain(),
        functions: output.functions(),
        events: events.splice(0),
        retained: [...retained].map(([reference, entry]) => ({
          reference,
          initial: entry.initial,
          current: snapshotRecord(entry.value),
        })),
      }
    },
  }
}

/**
 * Actual source parents share one public Collection facade. Their distinct keys
 * supply ordinary source occurrences; removing one supplies partial retirement.
 * A revision replacement changes every surviving input before the same drain.
 * These are real Collection writes and actual Effect callbacks, not raw D2 input
 * or an imitation of Effect publication. Both public callback channels run.
 *
 * Predicates select id1 for every contributor, so the shared predicate judgment
 * observes signed membership without depending on generated public group keys.
 * Grouped predicate output also contains a live facade; only its selected id is
 * judged as an immutable value. The facade itself remains intentionally live.
 */
/**
 * A calibration may rewrite a native Effect key before the shared key
 * observation sees it, as a wrong production key would arrive. Clean runs pass
 * no rewrite. The rewrite receives the cut whose drain delivered the event.
 */
export type NativeKeyFault = (cut: string, key: unknown) => unknown

async function runEffectHistory(
  spec: Family,
  observe: Observer,
  nativeKeyFault?: NativeKeyFault,
) {
  const history = spec.history
  const parentsAt = (revision: number) =>
    Array.from({ length: history.support }, (_, index) => ({
      id: index + 1,
      group: 1,
      revision,
    }))
  const parents = createControlledCollection(
    `effect-conservation-parent`,
    parentsAt(0),
  )
  const childRows = Array.from(
    { length: history.initial + history.added },
    (_, index) => ({
      id: 100 + index,
      parentGroup: 1,
    }),
  )
  const children = createControlledCollection(
    `effect-conservation-child`,
    childRows.slice(0, history.initial),
  )
  const source = createLiveQueryCollection((q) =>
    q.from({ parent: parents.collection }).select(({ parent }) => ({
      id: parent.id,
      group: parent.group,
      revision: parent.revision,
      children: include(
        q
          .from({ child: children.collection })
          .where(({ child }) => eq(child.parentGroup, parent.group)),
      ),
    })),
  )
  // DISTINCT keys denote selected identity. Grouped predicate keys also
  // include the live Collection handle in their authored group. These laws
  // compare key relationships, not generated cross-graph spellings. Plain and
  // ordered source keys remain literal. Never infer this scope from key data.
  const opaqueKeys =
    spec.family === `weighted`
      ? spec.history.operator === `distinct`
      : spec.history.operator === `distinct` ||
        spec.history.mode === `grouped having`
  const cuts =
    spec.family === `weighted` ? weightedFacadeCuts : predicateIntervalCuts
  let deliveringCut: string = cuts[0]
  const observeOpaqueKey = createEffectKeyObservation(opaqueKeys)
  const observeKey = (key: unknown) =>
    observeOpaqueKey(nativeKeyFault ? nativeKeyFault(deliveringCut, key) : key)
  const batch = createEffectRecorder(
    spec.family === `predicate`,
    `count`,
    observeKey,
  )
  const named = createEffectRecorder(
    spec.family === `predicate`,
    `count`,
    observeKey,
  )
  const failures: Array<{ phase: string; name: string; message: string }> = []
  const callbackInputs: Array<unknown> = []
  let effect: Effect | undefined
  const callbackWitness: { entered: boolean } = { entered: false }
  let primaryFailure: unknown = noPrimaryFailure
  const captureFailure = (error: unknown, phase: string) =>
    failures.push({
      phase,
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    })
  const receive = (recorder: typeof batch, event: PublicEvent) => {
    try {
      recorder.receive(event)
    } catch (error) {
      captureFailure(error, `observation callback`)
    }
  }
  // The timer gives Effect graph jobs a turn; model output and explicit source
  // premises, rather than elapsed time, establish that the required work ran.
  const drain = async (checkpoint: string, action: () => void) => {
    deliveringCut = checkpoint
    try {
      action()
    } catch (error) {
      captureFailure(error, `source write`)
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const error = failures.length
      ? failures
          .map(
            (failure) =>
              `${failure.phase}: ${failure.name}: ${failure.message}`,
          )
          .join(`; `)
      : null
    // Diagnostic source facts distinguish an adapter/write failure, an Effect
    // disposal, and a retained public source row. They grant no extra law/reach
    // credit; the shared comparison still judges its established output cuts.
    observe(`source facts/${checkpoint}`, {
      parents: parents.collection.toArray.map(({ id, group, revision }) => ({
        id,
        group,
        revision,
      })),
      children: children.collection.toArray.map(({ id, parentGroup }) => ({
        id,
        parentGroup,
      })),
      published: source.toArray.map(
        ({ id, group, revision, children: facade }) => {
          const view = readChildren(facade, `collection`)
          return {
            id,
            group,
            revision,
            facadeValid: view.valid,
            facadeReady: view.ready,
            count: view.rows.length,
          }
        },
      ),
      sourceStatus: source.status,
      effectDisposed: effect?.disposed,
      callbackInputs: callbackInputs.splice(0),
      failures: failures.map((failure) => ({ ...failure })),
    })
    observe(`batch/${checkpoint}`, batch.drain(error, effect?.disposed ?? true))
    observe(`named/${checkpoint}`, named.drain(error, effect?.disposed ?? true))
    return error === null
  }
  try {
    await source.preload()
    const facade = source.toArray[0]!.children
    const base = new Query().from({ row: source })
    const query = (() => {
      if (spec.family === `weighted`) {
        const selected = base.fn.select(({ row }) => {
          callbackWitness.entered = true
          const view = readChildren(row.children, `collection`)
          callbackInputs.push({
            stage: `select`,
            id: row.id,
            group: row.group,
            revision: row.revision,
            facadeValid: view.valid,
            facadeReady: view.ready,
            count: view.rows.length,
          })
          const count =
            (spec.history.readsFacade
              ? readChildren(row.children, `collection`).rows.length
              : history.initial) + row.revision
          return spec.history.kind === `record` ? { count } : () => count
        })
        const filtered = spec.history.having
          ? selected.fn.having(
              ({ $selected }) =>
                (typeof $selected === `function`
                  ? $selected()
                  : $selected.count) !== history.initial,
            )
          : selected
        return spec.history.operator === `distinct`
          ? filtered.distinct()
          : spec.history.operator === `selected-order`
            ? filtered.orderBy(({ row }) => row.id).limit(1)
            : filtered
      }
      const accepts = (value: typeof facade) => {
        callbackWitness.entered = true
        const view = readChildren(value, `collection`)
        callbackInputs.push({
          stage: spec.history.mode,
          facadeValid: view.valid,
          facadeReady: view.ready,
          count: view.rows.length,
        })
        return (
          view.rows.length > history.initial !== spec.history.initialVisible
        )
      }
      const filtered =
        spec.history.mode === `where`
          ? base.fn
              .where(({ row }) => accepts(row.children))
              .select(() => ({ id: 1 }))
          : spec.history.mode === `having`
            ? base
                .select(() => ({ id: 1 }))
                .fn.having(({ row }) => accepts(row.children))
            : base
                .groupBy(groupKeys(({ row }) => [row.group, row.children]))
                .select(({ row }) => ({ id: 1, children: row.children }))
                .fn.having(({ $selected }) => accepts($selected.children))
      return spec.history.operator === `plain`
        ? filtered
        : spec.history.operator === `distinct`
          ? filtered.distinct()
          : filtered.orderBy(({ $selected }) => $selected.id).limit(1)
    })()
    effect = createEffect({
      query: () => query,
      onBatch: (events) => {
        for (const event of events) receive(batch, event)
      },
      onEnter: (event) => receive(named, event),
      onUpdate: (event) => receive(named, event),
      onExit: (event) => receive(named, event),
      onError: (error) => {
        captureFailure(error, `Effect handler`)
      },
      onSourceError: (error) => {
        captureFailure(error, `Effect source`)
      },
    })
    if (!(await drain(cuts[0], () => {}))) return
    observe(`effect callback path`, callbackWitness.entered)
    if (
      !(await drain(cuts[1], () =>
        children.writeBatch(
          childRows
            .slice(history.initial)
            .map((value) => ({ type: `insert`, value })),
        ),
      ))
    )
      return
    const current = source.toArray[0]?.children
    const view = readChildren(current, `collection`)
    observe(
      spec.family === `weighted`
        ? `changed weighted facade`
        : `predicate changed facade`,
      {
        same: current === facade,
        valid: view.valid,
        ready: view.ready,
        count: view.rows.length,
      },
    )
    if (
      current === facade &&
      view.valid &&
      view.ready &&
      view.rows.length === history.initial + history.added &&
      !effect.disposed
    ) {
      observe(
        `reach`,
        `effect/${spec.family === `weighted` ? weightedFacadeState(spec.history) : predicateIntervalState(spec.history)}`,
      )
    }
    if (
      !(await drain(cuts[2], () =>
        parents.write(`delete`, parentsAt(0)[history.support - 1]!),
      ))
    )
      return
    if (spec.family === `weighted`) {
      if (
        !(await drain(weightedFacadeCuts[3], () =>
          parents.writeBatch(
            parentsAt(1)
              .slice(0, -1)
              .map((value) => ({ type: `update`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(weightedFacadeCuts[4], () =>
          parents.writeBatch(
            parentsAt(1)
              .slice(0, -1)
              .map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(weightedFacadeCuts[5], () =>
          parents.writeBatch(
            parentsAt(0).map((value) => ({ type: `insert`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(weightedFacadeCuts[6], () =>
          children.writeBatch(
            childRows
              .slice(history.initial, history.initial + spec.history.removed)
              .map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(weightedFacadeCuts[7], () =>
          parents.writeBatch(
            parentsAt(0).map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      await drain(weightedFacadeCuts[8], () =>
        parents.writeBatch(
          parentsAt(0).map((value) => ({ type: `insert`, value })),
        ),
      )
    } else {
      if (
        !(await drain(predicateIntervalCuts[3], () =>
          parents.writeBatch(
            parentsAt(0)
              .slice(0, -1)
              .map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(predicateIntervalCuts[4], () =>
          parents.writeBatch(
            parentsAt(0).map((value) => ({ type: `insert`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(predicateIntervalCuts[5], () =>
          children.writeBatch(
            childRows
              .slice(history.initial)
              .map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      if (
        !(await drain(predicateIntervalCuts[6], () =>
          parents.writeBatch(
            parentsAt(0).map((value) => ({ type: `delete`, value })),
          ),
        ))
      )
        return
      await drain(predicateIntervalCuts[7], () =>
        parents.writeBatch(
          parentsAt(0).map((value) => ({ type: `insert`, value })),
        ),
      )
    }
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    await cleanupAfterOracle(primaryFailure, [
      () => effect?.dispose(),
      () => source.cleanup(),
      () => parents.collection.cleanup(),
      () => children.collection.cleanup(),
    ])
  }
}

export const runEffectWeightedHistory = (
  history: EffectWeightedHistory,
  observe: Observer,
  nativeKeyFault?: NativeKeyFault,
) => runEffectHistory({ family: `weighted`, history }, observe, nativeKeyFault)
export const runEffectPredicateHistory = (
  history: PredicateIntervalHistory,
  observe: Observer,
) => runEffectHistory({ family: `predicate`, history }, observe)

/** The grouped receiver uses actual source-key occurrences rather than raw
 * compressed weights. Its selected function is delivered by the real Effect. */
export async function runEffectGroupedHistory(
  history: GroupedProjectionHistory,
  observe: Observer,
) {
  const rows = (group: number) =>
    Array.from({ length: history.support }, (_, index) => ({
      id: index + 1,
      group,
    }))
  const source = createControlledCollection(
    `effect-grouped-conservation`,
    rows(history.first),
  )
  const batch = createEffectRecorder(false, `group`)
  const named = createEffectRecorder(false, `group`)
  const failures: Array<{ phase: string; message: string }> = []
  let effect: Effect | undefined
  const callbackWitness: { entered: boolean } = { entered: false }
  let primaryFailure: unknown = noPrimaryFailure
  const failure = (error: unknown, phase: string) =>
    failures.push({
      phase,
      message: error instanceof Error ? error.message : String(error),
    })
  const receive = (recorder: typeof batch, event: PublicEvent) => {
    try {
      recorder.receive(event)
    } catch (error) {
      failure(error, `observation callback`)
    }
  }
  const drain = async (checkpoint: string, action: () => void) => {
    try {
      action()
    } catch (error) {
      failure(error, `source write`)
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const error = failures.length
      ? failures.map((item) => `${item.phase}: ${item.message}`).join(`; `)
      : null
    observe(`source facts/${checkpoint}`, {
      rows: source.collection.toArray.map(({ id, group }) => ({ id, group })),
      sourceStatus: source.collection.status,
      effectDisposed: effect?.disposed,
      failures: failures.map((item) => ({ ...item })),
    })
    observe(`batch/${checkpoint}`, batch.drain(error, effect?.disposed ?? true))
    observe(`named/${checkpoint}`, named.drain(error, effect?.disposed ?? true))
    return error === null
  }
  try {
    await source.collection.preload()
    const grouped = new Query()
      .from({ row: source.collection })
      .groupBy(groupKeys(({ row }) => row.group))
      .select(({ row }) => ({
        box:
          history.shape === `nested`
            ? { value: row.group }
            : history.shape === `array`
              ? { value: [row.group] }
              : caseWhen(
                  eq(row.group, history.first),
                  { value: row.group },
                  { value: row.group },
                ),
      }))
    const direct = new Query().from({ row: grouped })
    const chained = new Query()
      .from({ row: grouped })
      .select(({ row }) => ({ box: row.box }))
    const query = (
      history.depth === 1 ? direct : new Query().from({ row: chained })
    ).fn.select(({ row }) => {
      callbackWitness.entered = true
      const value = (row.box as unknown as { value: unknown }).value
      const group = Array.isArray(value) ? value[0] : value
      return () => group
    })
    effect = createEffect({
      query: () => query,
      onBatch: (events) => {
        for (const event of events) receive(batch, event)
      },
      onEnter: (event) => receive(named, event),
      onUpdate: (event) => receive(named, event),
      onExit: (event) => receive(named, event),
      onError: (error) => {
        failure(error, `Effect handler`)
      },
      onSourceError: (error) => {
        failure(error, `Effect source`)
      },
    })
    if (!(await drain(groupedProjectionCuts[0], () => {}))) return
    observe(`effect callback path`, callbackWitness.entered)
    if (callbackWitness.entered && !effect.disposed)
      observe(`reach`, `effect/${groupedProjectionState(history)}`)
    if (
      !(await drain(groupedProjectionCuts[1], () =>
        source.write(`delete`, rows(history.first)[history.support - 1]!),
      ))
    )
      return
    if (
      !(await drain(groupedProjectionCuts[2], () =>
        source.writeBatch(
          rows(history.first)
            .slice(0, -1)
            .map((value) => ({ type: `delete`, value })),
        ),
      ))
    )
      return
    if (
      !(await drain(groupedProjectionCuts[3], () =>
        source.writeBatch(
          rows(history.first).map((value) => ({ type: `insert`, value })),
        ),
      ))
    )
      return
    if (
      !(await drain(groupedProjectionCuts[4], () =>
        source.writeBatch(
          rows(history.first + history.step).map((value) => ({
            type: `update`,
            value,
          })),
        ),
      ))
    )
      return
    await drain(groupedProjectionCuts[5], () =>
      source.writeBatch(
        rows(history.first + history.step).map((value) => ({
          type: `delete`,
          value,
        })),
      ),
    )
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    await cleanupAfterOracle(primaryFailure, [
      () => effect?.dispose(),
      () => source.collection.cleanup(),
    ])
  }
}
