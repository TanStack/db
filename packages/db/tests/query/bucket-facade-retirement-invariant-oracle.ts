import { D2, MultiSet } from '@tanstack/db-ivm'
import fc from 'fast-check'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { includesRuntime } from '../../src/query/index.js'
import { resolvePublicValue } from '../../src/query/live/bucket-facade-adapter.js'
import { BUCKET_FACADE_REF } from '../../src/query/live/materialized-pipeline.js'
import {
  describeOracleCleanupError,
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { BucketRow } from '../../src/query/live/materialized-pipeline.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A retiring bucket must retract every row the graph sent. Nested
 * materialization in ARCHITECTURE.md requires an unretracted projected row to
 * throw and the failed flush to restore every facade it wrote. That includes
 * a pre-resolved facade whose route entered and left before its first flush.
 *
 * These are explicit invariant witnesses: the fault omits one required graph
 * retraction, while its paired control supplies it. They do not classify the
 * contradictory output as a legal ordinary graph history. The primary owner
 * remains bucket-facade-rollback-oracle.property.test.ts; this test-free
 * companion shares its judgment with the native Chromium receiving witness.
 */
export const retirementInvariantLaw = `Retirement rejects an unretracted graph row and restores every written facade without publication.`
export type RetirementHistory = {
  origin: `pre-resolved` | `active`
  retraction: `omitted` | `complete`
  offset: number
  value: number
  next: number
  healthy: number
}
export const retirementPlans = ([`pre-resolved`, `active`] as const).flatMap(
  (origin) =>
    ([`omitted`, `complete`] as const).map((retraction) => ({
      origin,
      retraction,
      name: `${origin} facade with ${retraction} retirement retraction`,
    })),
)
// Counts1 and2 add mapping rollback constructions; count3 reuses each
// original omitted-retraction construction instead of duplicating it.
export const retirementMappingPlans = (
  [`pre-resolved`, `active`] as const
).flatMap((origin) =>
  ([1, 2] as const).map((healthy) => ({
    origin,
    healthy,
    name: `${origin} rollback with ${healthy} healthy facades`,
    state: `${origin} facade with omitted retirement retraction`,
  })),
)
export const retirementFixed: RetirementHistory = {
  origin: `pre-resolved`,
  retraction: `omitted`,
  offset: 0,
  value: 1,
  next: 7,
  healthy: 1,
}
// Positive deltas keep the index's old and new equality probes distinct.
export function retirementInvariantArbitrary(): fc.Arbitrary<RetirementHistory> {
  return fc
    .record({
      origin: fc.constantFrom(`pre-resolved` as const, `active` as const),
      retraction: fc.constantFrom(`omitted` as const, `complete` as const),
      offset: fc.integer({ min: 0, max: 20 }),
      value: fc.integer({ min: -10, max: 10 }),
      delta: fc.integer({ min: 1, max: 10 }),
      healthy: fc.integer({ min: 1, max: 3 }),
    })
    .map(
      ({ delta, ...history }) => ({ ...history, next: history.value + delta }),
      (input) => {
        const { next, ...history } = input as RetirementHistory
        return { ...history, delta: next - history.value }
      },
    )
}
type Row = { id: number; v: number }
type Facade = Collection<Row, number>
type Snapshot = {
  healthy: Array<{
    rows: Array<Array<number>>
    base: Array<Array<number>>
    oldIndex: Array<number | string>
    newIndex: Array<number | string>
    layout: number
    sameFacade: boolean
  }>
  target: {
    rows: Array<Array<number>>
    base: Array<Array<number>>
    index: Array<number | string>
    layout: number
  }
}

// The row ledger supplies the expectation. No adapter state or classifier
// decides whether the authored missing retraction leaves a positive row.
export function modelRetirementInvariant(history: RetirementHistory) {
  const { origin, retraction, offset, value, next, healthy } = history
  const target = origin === `active` ? [[offset + 1, value]] : []
  const before: Snapshot = {
    healthy: Array.from({ length: healthy }, (_, index) => ({
      rows: [[offset + index + 2, value]],
      base: [[offset + index + 2, value]],
      oldIndex: [offset + index + 2],
      newIndex: [],
      layout: 0,
      sameFacade: true,
    })),
    target: {
      rows: target,
      base: target,
      index: target.map(([key]) => key!),
      layout: 0,
    },
  }
  const after: Snapshot =
    retraction === `omitted`
      ? before
      : {
          healthy: before.healthy.map((row) => ({
            rows: row.rows.map(([key]) => [key!, next]),
            base: row.base.map(([key]) => [key!, next]),
            oldIndex: [],
            newIndex: row.oldIndex,
            layout: 0,
            sameFacade: true,
          })),
          target: { rows: [], base: [], index: [], layout: 0 },
        }
  const events =
    retraction === `omitted`
      ? []
      : [
          ...before.healthy.map((row, index) => ({
            bucket: `healthy-${index}`,
            changes: [
              {
                type: `update`,
                key: row.oldIndex[0],
                value: [row.oldIndex[0], next],
                previous: [row.oldIndex[0], value],
              },
            ],
            at: after,
          })),
          ...(origin === `active`
            ? [
                {
                  bucket: `target`,
                  changes: [
                    {
                      type: `delete`,
                      key: offset + 1,
                      value: [offset + 1, value],
                      previous: null,
                    },
                  ],
                  at: after,
                },
              ]
            : []),
        ]
  // Membership removal permits zero or one revision in the same row-bearing
  // publication. Architecture Coherent publication forbids a forced secondary
  // event; the order-only empty-batch rule grants no extra membership event.
  return {
    before,
    results: [
      0,
      ...(origin === `active` && retraction === `complete` ? [1] : []),
    ].map((layout) => {
      const published = { ...after, target: { ...after.target, layout } }
      return {
        outcome: { kind: retraction === `omitted` ? `threw` : `returned` },
        after: published,
        events: events.map((event) => ({ ...event, at: published })),
        layouts: [] as Array<{ bucket: string; at: typeof published }>,
        sameFacade: retraction === `omitted`,
      }
    }),
  }
}

// Reach maps the adapter's actual boundary projection to the authored input.
// The pending counters are diagnostics at this component boundary, not the
// independent model. Every generated output must carry its exact premise.
export function reachedRetirementInvariant(
  history: RetirementHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const facts = trace.find(
    ({ checkpoint }) => checkpoint === `retirement premise`,
  )?.value as
    | {
        existing?: boolean
        active?: boolean
        activity?: number
        inserts?: number
        deletes?: number
        healthyWrites?: number
        baseKeys?: Array<number>
      }
    | undefined
  const active = history.origin === `active`
  const complete = history.retraction === `complete`
  const rows = active
    ? { inserts: 0, deletes: Number(complete) }
    : { inserts: 1, deletes: Number(complete) }
  if (
    !facts ||
    facts.existing !== true ||
    facts.active !== active ||
    facts.activity !== (active ? -1 : 0) ||
    facts.inserts !== rows.inserts ||
    facts.deletes !== rows.deletes ||
    facts.healthyWrites !== history.healthy ||
    JSON.stringify(facts.baseKeys) !==
      JSON.stringify(active ? [history.offset + 1] : [])
  )
    return []
  return [
    retirementPlans.find(
      (plan) =>
        plan.origin === history.origin &&
        plan.retraction === history.retraction,
    )!.name,
  ]
}

function retirementComparisonValue(value: unknown): unknown {
  if (typeof value !== `object` || value === null || !(`outcome` in value))
    return value
  const outcome = value.outcome
  if (typeof outcome !== `object` || outcome === null || !(`kind` in outcome))
    return value
  return { ...value, outcome: { kind: outcome.kind } }
}

export function checkRetirementInvariant(
  history: RetirementHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelRetirementInvariant>,
): Verdict {
  const before = trace.find(
    ({ checkpoint }) => checkpoint === `before retirement`,
  )?.value
  if (JSON.stringify(before) !== JSON.stringify(expected.before))
    return {
      kind: `violation`,
      checkpoint: `before retirement`,
      law: retirementInvariantLaw,
      difference: `the initial facade snapshot differs from the authored row ledger`,
      values: { actual: before, expected: expected.before },
    }
  // The initial snapshot is independently owed before the later fault
  // premise. A recorded false premise is a reach/driver diagnostic, not
  // evidence that the product violated the retirement law.
  if (reachedRetirementInvariant(history, trace).length !== 1)
    return {
      kind: `violation`,
      checkpoint: `retirement premise`,
      law: retirementInvariantLaw,
      difference: `the required retirement premise was not observed`,
    }
  // A single isolated flush has one explanation. A later cut cannot switch
  // from the permitted revision0 outcome to the permitted revision1 outcome.
  let explanations = expected.results
  for (const checkpoint of [
    `retirement flush returns`,
    `retirement reactions settled`,
  ]) {
    const actual = retirementComparisonValue(
      trace.find((entry) => entry.checkpoint === checkpoint)?.value,
    )
    const previous = explanations
    explanations = previous.filter(
      (value) => JSON.stringify(actual) === JSON.stringify(value),
    )
    if (explanations.length === 0)
      return {
        kind: `violation`,
        checkpoint,
        law: retirementInvariantLaw,
        difference: `retirement or its reactions differ from the same coherent row-ledger publication`,
        values: { actual, expected: previous },
      }
  }
  return { kind: `pass` }
}

/** One task boundary; no claim about arbitrary later timers or user actions. */
async function afterRetirementReactions(): Promise<void> {
  const channel = new MessageChannel()
  try {
    await new Promise<void>((resolve) => {
      channel.port1.onmessage = () => resolve()
      channel.port2.postMessage(null)
    })
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
}

/**
 * The documented includesRuntime factory receives compiler output streams.
 * Ordinary setup supplies active rows. The named fault then withholds only a
 * required retraction while retiring the route. No source, hydration seed or
 * holder-owned authoritative writer is invented. A healthy row is written
 * first in the same flush, so rejection must restore its base and real index.
 * Reads occur at flush return/throw, after one reaction task before cleanup,
 * and in every delivered public callback. Both cuts keep their subscriptions.
 */
function retirementRecording(
  history: RetirementHistory,
  observe: (checkpoint: string, value: unknown) => void,
): { record: () => Promise<void>; cleanups: Array<() => unknown> } {
  // Both receiving routes get an isolated value at the observation call.
  // A later callback or cleanup cannot rewrite this numeric/plain-data cut.
  const capture = (checkpoint: string, value: unknown) =>
    observe(checkpoint, structuredClone(value))
  const graph = new D2()
  const rows = graph.newInput<[string, BucketRow]>()
  const activity = graph.newInput<[string, true]>()
  const adapter = includesRuntime.createBucketFacades(
    `retirement-invariant`,
    [
      {
        edgeId: `children`,
        rows,
        activeBuckets: activity,
        hasOrderBy: true,
      },
    ],
    () => {},
    resolvePublicValue,
  )
  graph.finalize()
  const cleanups: Array<() => unknown> = []
  const record = async () => {
    try {
      const { origin, retraction, offset, value, next, healthy } = history
      const resolve = (bucketKey: string) =>
        adapter.resolve({
          [BUCKET_FACADE_REF]: { edgeId: `children`, bucketKey },
        }) as unknown as Facade
      const sendRow = (bucket: string, row: BucketRow, weight: number) =>
        rows.sendData(new MultiSet([[[bucket, row], weight]]))
      const sendActivity = (bucket: string, weight: number) =>
        activity.sendData(new MultiSet([[[bucket, true], weight]]))
      const healthyRows = Array.from({ length: healthy }, (_, index) => ({
        bucket: `healthy-${index}`,
        key: offset + index + 2,
        row: [
          offset + index + 2,
          { id: offset + index + 2, v: value },
          `${index}`,
        ] as BucketRow,
      }))
      for (const { bucket, row } of healthyRows) {
        sendActivity(bucket, 1)
        sendRow(bucket, row, 1)
      }
      graph.run()
      adapter.flush().publish()
      const target = resolve(`target`)
      const targetRow: BucketRow = [
        offset + 1,
        { id: offset + 1, v: value },
        `target`,
      ]
      if (origin === `active`) {
        sendActivity(`target`, 1)
        sendRow(`target`, targetRow, 1)
        graph.run()
        adapter.flush().publish()
      }
      const bases = healthyRows.map(({ bucket }) => resolve(bucket).base)
      const healthyFacades = healthyRows.map(({ bucket }) => resolve(bucket))
      const indexes = healthyFacades.map((facade) =>
        facade.createIndex((row) => row.v, { indexType: BTreeIndex }),
      )
      const targetBase = target.base
      const targetIndex = target.createIndex((row) => row.v, {
        indexType: BTreeIndex,
      })
      const plain = (data: Iterable<Row>) =>
        [...data].map(({ id, v }) => [id, v])
      const revisions = [...healthyFacades, target].map(
        (facade) => facade._layoutRevision,
      )
      const snapshot = (): Snapshot => ({
        healthy: healthyFacades.map((facade, index) => ({
          rows: plain(facade.values()),
          base: plain(bases[index]!.values()),
          oldIndex: [...indexes[index]!.equalityLookup(value)],
          newIndex: [...indexes[index]!.equalityLookup(next)],
          layout: facade._layoutRevision - revisions[index]!,
          sameFacade: resolve(healthyRows[index]!.bucket) === facade,
        })),
        target: {
          rows: plain(target.values()),
          base: plain(targetBase.values()),
          index: [...targetIndex.equalityLookup(value)],
          layout: target._layoutRevision - revisions[healthy]!,
        },
      })
      const layouts: Array<{ bucket: string; at: Snapshot }> = []
      const events: Array<{
        bucket: string
        changes: Array<unknown>
        at: Snapshot
      }> = []
      for (const [bucket, facade] of [
        ...healthyRows.map(
          (entry, index) => [entry.bucket, healthyFacades[index]!] as const,
        ),
        [`target`, target] as const,
      ]) {
        const subscription = facade.subscribeChanges(
          (changes) => {
            events.push({
              bucket,
              changes: changes.map((change) => ({
                type: change.type,
                key: change.key,
                value: [change.value.id, change.value.v],
                previous:
                  change.type === `update` && change.previousValue !== undefined
                    ? [change.previousValue.id, change.previousValue.v]
                    : null,
              })),
              at: snapshot(),
            })
          },
          { includeInitialState: false },
        )
        cleanups.push(() => subscription.unsubscribe())
        cleanups.push(
          facade._subscribeLayoutChanges(() =>
            layouts.push({ bucket, at: snapshot() }),
          ),
        )
      }
      capture(`before retirement`, snapshot())
      for (const { bucket, row, key } of healthyRows) {
        sendRow(bucket, row, -1)
        sendRow(bucket, [key, { id: key, v: next }, `next`], 1)
      }
      if (origin === `pre-resolved`) {
        sendActivity(`target`, 1)
        sendRow(`target`, targetRow, 1)
        graph.run()
      }
      sendActivity(`target`, -1)
      if (retraction === `complete`) sendRow(`target`, targetRow, -1)
      graph.run()
      const state = adapter as unknown as {
        activeBuckets: Map<string, Set<string>>
        entries: Map<string, Map<string, { collection: Facade }>>
        pending: {
          rows: Map<
            string,
            Map<string, Map<string, { inserts: number; deletes: number }>>
          >
          activity: Map<string, Map<string, number>>
        }
      }
      const pending = [
        ...(state.pending.rows.get(`children`)?.get(`target`)?.values() ?? []),
      ]
      capture(`retirement premise`, {
        existing:
          state.entries.get(`children`)?.get(`target`)?.collection === target,
        active: state.activeBuckets.get(`children`)?.has(`target`) === true,
        activity: state.pending.activity.get(`children`)?.get(`target`),
        inserts: pending.reduce((count, row) => count + row.inserts, 0),
        deletes: pending.reduce((count, row) => count + row.deletes, 0),
        healthyWrites: healthyRows.filter(({ bucket }) =>
          state.pending.rows.get(`children`)?.has(bucket),
        ).length,
        baseKeys: [...targetBase.keys()],
      })
      let outcome: { kind: `returned` } | { kind: `threw`; diagnostic: string }
      try {
        adapter.flush().publish()
        outcome = { kind: `returned` }
      } catch (error) {
        outcome = {
          kind: `threw`,
          diagnostic: describeOracleCleanupError(error),
        }
      }
      const captureResult = (checkpoint: string) =>
        capture(checkpoint, {
          outcome,
          after: snapshot(),
          events: events.sort((left, right) =>
            left.bucket.localeCompare(right.bucket),
          ),
          layouts: layouts.sort((left, right) =>
            left.bucket.localeCompare(right.bucket),
          ),
          sameFacade: resolve(`target`) === target,
        })
      captureResult(`retirement flush returns`)
      await afterRetirementReactions()
      captureResult(`retirement reactions settled`)
    } finally {
      cleanups.push(() => adapter.cleanup())
    }
  }
  return { record, cleanups }
}

export async function driveRetirementInvariant(
  history: RetirementHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { record, cleanups } = retirementRecording(history, observe)
  await withOracleCleanup(record, cleanups)
}

export type RetirementReceipt =
  | {
      kind: `complete`
      trace: Array<Observation>
      cleanupErrors?: ReadonlyArray<string>
    }
  | {
      kind: `incomplete`
      trace: Array<Observation>
      recordingError: string
    }

/**
 * Match the pinned registrar: incomplete recording can retain an earlier
 * recorded finding, but a missing checkpoint supplies none. A recorded false
 * premise remains a reach/driver diagnostic; it supplies no product proof.
 * The receipt and its execution diagnostics stay incomplete.
 */
export function judgeRetirementReceipt(
  history: RetirementHistory,
  receipt: RetirementReceipt,
): Verdict | undefined {
  const verdict = checkRetirementInvariant(
    history,
    receipt.trace,
    modelRetirementInvariant(history),
  )
  return receipt.kind === `complete` ||
    (verdict.kind === `violation` &&
      receipt.trace.some(({ checkpoint }) => checkpoint === verdict.checkpoint))
    ? verdict
    : undefined
}

/** Distinguish recorded instrument reach findings from public product evidence. */
export function isRetirementReachDiagnostic(
  verdict: Verdict | undefined,
): boolean {
  return (
    verdict?.kind === `violation` && verdict.checkpoint === `retirement premise`
  )
}

// Completion includes both product cuts before teardown. Cleanup diagnostics
// travel beside completed recording; interrupted capture retains its prefix.
export async function receiveRetirementInvariant(
  history: RetirementHistory,
): Promise<RetirementReceipt> {
  const trace: Array<Observation> = []
  try {
    const { record, cleanups } = retirementRecording(
      history,
      (checkpoint, value) => trace.push({ checkpoint, value }),
    )
    const result = await retainOracleCleanupObservation<{
      trace: Array<Observation>
      cleanupErrors?: ReadonlyArray<string>
    }>(async () => {
      await record()
      return { trace }
    }, cleanups)
    return { kind: `complete`, ...result }
  } catch (error) {
    return {
      kind: `incomplete`,
      trace,
      recordingError: describeOracleCleanupError(error),
    }
  }
}
