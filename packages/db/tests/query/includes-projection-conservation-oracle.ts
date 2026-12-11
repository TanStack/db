import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import { D2, output as observeOutput } from '@tanstack/db-ivm'
import {
  Query,
  caseWhen,
  compileQuery,
  createLiveQueryCollection,
  eq,
  groupKeys,
  include,
} from '../../src/query/index.js'
import { createEffect } from '../../src/query/effect.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import {
  cleanupAfterOracle,
  noPrimaryFailure,
  readChildren,
} from './includes-functional-projection-support.js'
import { createConservationRecorder } from './projection-conservation-recorder.js'
import {
  checkGroupedProjection,
  checkPredicateInterval,
  checkWeightedFacade,
  conservationFreedomStates,
  conservationReach,
  distinctAllocationOne,
  groupedProjectionCuts,
  groupedProjectionLaw,
  groupedProjectionModel,
  groupedProjectionState,
  predicateIntervalLaw,
  predicateIntervalModel,
  predicateIntervalState,
  survivorRefresh,
  weightedFacadeCuts,
  weightedFacadeLaw,
  weightedFacadeModel,
  weightedFacadeState,
} from './includes-projection-conservation-check-oracle.js'
import type {
  GroupedProjectionHistory,
  PredicateIntervalHistory,
  WeightedFacadeHistory,
  predicateIntervalCuts,
} from './includes-projection-conservation-check-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { DeltaEvent, Effect } from '../../src/query/effect.js'

/**
 * Additive existing-contract judgments for five confirmed wrong-retirement
 * paths. The original primary's five registrations remain unchanged. These
 * legal bounded histories descend from retained R10 input traces, not its
 * unapproved callback-lifetime model or private production code.
 *
 * Joined replacement and the public facade receiver have exact current values.
 * Grouped/raw weighted/predicate receivers share a partial signed-conservation
 * comparison that permits survivor preservation and balanced refresh. It names
 * its unresolved raw function-DISTINCT allocation cardinality explicitly.
 * Source facts, exact negative support, old immutable fixture functions,
 * child-only cuts and full retirement/current reentry remain observable.
 * No provider/framework, global lifetime policy or callback-count claim.
 *
 * The compiler refreshes surviving output at partial retirement and allocates
 * one DISTINCT function for compressed input. Those choices are required reach
 * states here; the actual Effect owner reaches the other choice of each pair.
 * Every obligation of the shared comparison also has a calibration that edits
 * a generated production trace into the wrong answer it must reject.
 */
/**
 * Calibration edits for the partial signed-conservation judgment. Each edit
 * rewrites an actual production trace into one wrong answer, and a named
 * obligation must reject it. An edit reads only the observed trace and the
 * plan, never production internals, so it applies to every generated base of
 * the constructed history it binds. The reference numbers below are the
 * observer's alpha-names: a fresh one names a function no cut delivered.
 */
type SignedCut = {
  error: unknown
  deltas: Array<{ value: unknown; weight: number }>
  functions?: Array<{ reference: number; value?: unknown; error?: string }>
}
function editCut(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  edit: (cut: SignedCut) => SignedCut,
): ReadonlyArray<Observation> {
  return trace.map((entry) =>
    entry.checkpoint === checkpoint
      ? { ...entry, value: edit(entry.value as SignedCut) }
      : entry,
  )
}
function freshReference(trace: ReadonlyArray<Observation>): number {
  let used = -1
  for (const { value } of trace) {
    const cut = value as Partial<SignedCut> | null
    if (!cut || !Array.isArray(cut.deltas)) continue
    for (const delta of cut.deltas) {
      const reference = (delta.value as { reference?: unknown } | null)
        ?.reference
      if (typeof reference === `number`) used = Math.max(used, reference)
    }
    for (const probe of cut.functions ?? [])
      used = Math.max(used, probe.reference)
  }
  return used + 1
}
/** The selected functions still delivered after `checkpoint`'s own output. */
function liveFunctions(
  trace: ReadonlyArray<Observation>,
  cuts: ReadonlyArray<string>,
  checkpoint: string,
): Array<{ value: { reference: number }; weight: number }> {
  const live = new Map<
    number,
    { value: { reference: number }; weight: number }
  >()
  for (const cut of cuts.slice(0, cuts.indexOf(checkpoint) + 1)) {
    const observed = trace.find((entry) => entry.checkpoint === cut)
      ?.value as SignedCut
    for (const { value, weight } of observed.deltas) {
      const selected = value as { reference: number }
      const previous = live.get(selected.reference)?.weight ?? 0
      live.set(selected.reference, {
        value: selected,
        weight: previous + weight,
      })
    }
  }
  return [...live.values()].filter(({ weight }) => weight > 0)
}

export function registerProjectionConservationOracles() {
  // A union exports a public payload. A later join adds another source value to
  // that input, so retaining the union payload alone cannot identify a projection
  // or predicate decision. The model recomputes one equality join from its current
  // two source rows; it has no compiler carrier, cache, or occurrence token.
  type JoinedUnionInputHistory = {
    kind:
      | `number`
      | `Date reference`
      | `record reference`
      | `signed zero`
      | `live capture`
    consumer: `structured` | `functional` | `where` | `having`
    joined: `direct` | `QueryRef`
    delivery: `joined only` | `branch handoff`
    rowId: number
    value: number
    step: number
  }
  const joinedUnionConsumers = [
    `structured`,
    `functional`,
    `where`,
    `having`,
  ] as const
  const joinedUnionBoundaries = [`direct`, `QueryRef`] as const
  const joinedUnionDeliveries = [`joined only`, `branch handoff`] as const
  const joinedUnionExactKinds = [
    `Date reference`,
    `record reference`,
    `signed zero`,
  ] as const
  const joinedUnionLiveConsumers = [`functional`, `where`, `having`] as const
  // Equal-value identity and mutable captures are bounded adjacent witnesses.
  // They need only the joined-only path; branch handoff keeps its numeric matrix.
  const joinedUnionStates: Array<
    Pick<
      JoinedUnionInputHistory,
      `kind` | `consumer` | `joined` | `delivery`
    > & {
      name: string
    }
  > = [
    ...joinedUnionConsumers.flatMap((consumer) =>
      joinedUnionBoundaries.flatMap((joined) =>
        joinedUnionDeliveries.map((delivery) => ({
          kind: `number` as const,
          consumer,
          joined,
          delivery,
          name: `${consumer}/${joined}/${delivery}`,
        })),
      ),
    ),
    ...joinedUnionExactKinds.flatMap((kind) =>
      joinedUnionBoundaries.map((joined) => ({
        kind,
        consumer: `functional` as const,
        joined,
        delivery: `joined only` as const,
        name: `${kind}/functional/${joined}`,
      })),
    ),
    ...joinedUnionLiveConsumers.flatMap((consumer) =>
      joinedUnionBoundaries.map((joined) => ({
        kind: `live capture` as const,
        consumer,
        joined,
        delivery: `joined only` as const,
        name: `live capture/${consumer}/${joined}`,
      })),
    ),
  ]
  const joinedUnionState = ({
    kind,
    consumer,
    joined,
    delivery,
  }: JoinedUnionInputHistory) =>
    kind === `number`
      ? `${consumer}/${joined}/${delivery}`
      : `${kind}/${consumer}/${joined}`
  const joinedUnionParameters = {
    rowId: fc.integer({ min: 1, max: 5 }),
    value: fc.integer({ min: -20, max: 20 }),
    step: fc.integer({ min: 1, max: 4 }),
  }
  const joinedUnionArbitrary: fc.Arbitrary<JoinedUnionInputHistory> = fc.oneof(
    fc.record({
      ...joinedUnionParameters,
      kind: fc.constant(`number` as const),
      consumer: fc.constantFrom(...joinedUnionConsumers),
      joined: fc.constantFrom(...joinedUnionBoundaries),
      delivery: fc.constantFrom(...joinedUnionDeliveries),
    }),
    fc.record({
      ...joinedUnionParameters,
      kind: fc.constantFrom(...joinedUnionExactKinds),
      consumer: fc.constant(`functional` as const),
      joined: fc.constantFrom(...joinedUnionBoundaries),
      delivery: fc.constant(`joined only` as const),
    }),
    fc.record({
      ...joinedUnionParameters,
      kind: fc.constant(`live capture` as const),
      consumer: fc.constantFrom(...joinedUnionLiveConsumers),
      joined: fc.constantFrom(...joinedUnionBoundaries),
      delivery: fc.constant(`joined only` as const),
    }),
  )
  const joinedUnionCuts = [
    `joined union initial`,
    `joined union first replacement`,
    `joined union second replacement`,
    `joined union retirement`,
    `joined union reentry`,
  ] as const
  const joinedUnionLaw = `A projection or functional predicate over a joined union consumes every current source value: replacing the joined source starts a new input contribution, while retiring an old contribution conserves its original value and decision.`

  // These three functions are shared by the full joined history and the legal
  // initial-prefix calibration below. Only the prefix's observation horizon
  // differs. Its expected marker still comes from the same independent model.
  type JoinedUnionObserver = (checkpoint: string, value: unknown) => void
  function modelJoinedUnionInput({
    kind,
    consumer,
    rowId,
    value,
    step,
  }: JoinedUnionInputHistory) {
    const difference = step * 2 - 1
    const rows = (revision: number, captured: number) => {
      const exact = kind !== `number` && kind !== `live capture`
      const current = exact ? value : value + difference * revision
      const projected = exact
        ? kind === `signed zero`
          ? (revision % 2) + 1
          : revision + 1
        : current + (kind === `live capture` ? captured : 0)
      const admitted =
        (consumer !== `where` && consumer !== `having`) || projected % 2 === 0
      return admitted
        ? [
            {
              id: rowId,
              value: consumer === `functional` ? projected : current,
              weight: 1,
            },
          ]
        : []
    }
    return [rows(0, 1), rows(1, 2), rows(2, 2), [], rows(3, 3)].map(
      (current) => ({ error: null, rows: current }),
    )
  }

  async function runJoinedUnionInputHistory(
    history: JoinedUnionInputHistory,
    observe: JoinedUnionObserver,
    control: { initialOnly?: boolean; callbackLeaf?: { value: unknown } } = {},
  ) {
    type Row = { id: number; side: boolean; value: number; leaf?: unknown }
    const members =
      createControlledCollection<Row>(`joined-union-member`).collection
    const anchors =
      createControlledCollection<Row>(`joined-union-anchor`).collection
    const anchorSource =
      history.delivery === `branch handoff` ? members : anchors
    const capture = createControlledCollection(`joined-union-capture`, [
      { id: 10 },
    ])
    const references = new WeakMap<object, number>()
    const exact = history.kind !== `number` && history.kind !== `live capture`
    const makeRow = (revision: number): Row => {
      const leaf =
        history.kind === `Date reference`
          ? new Date(history.value)
          : history.kind === `record reference`
            ? { value: history.value }
            : history.kind === `signed zero`
              ? revision % 2 === 0
                ? 0
                : -0
              : undefined
      if (typeof leaf === `object`) references.set(leaf, revision + 1)
      return {
        id: history.rowId,
        side: history.kind === `number` && revision % 2 !== 0,
        value: exact
          ? history.value
          : history.value + (history.step * 2 - 1) * revision,
        ...(exact ? { leaf } : {}),
      }
    }
    const projectValue = (row: Row): number => {
      if (history.kind === `signed zero`)
        return Object.is(row.leaf, 0) ? 1 : Object.is(row.leaf, -0) ? 2 : 0
      if (exact)
        return row.leaf !== null && typeof row.leaf === `object`
          ? (references.get(row.leaf) ?? 0)
          : 0
      return (
        row.value +
        (history.kind === `live capture`
          ? capture.collection.toArray.length
          : 0)
      )
    }
    let primaryFailure: unknown = noPrimaryFailure
    try {
      if (history.kind === `live capture`) await capture.collection.preload()
      const graph = new D2()
      const leftInput = graph.newInput<[number, Row]>()
      const rightInput = graph.newInput<[number, Row]>()
      const anchorInput = graph.newInput<[number, Row]>()
      const left = new Query()
        .from({ left: members })
        .where(({ left: row }) => eq(row.side, false))
        .select(({ left: row }) => ({ memberId: row.id }))
      const right = new Query()
        .from({ right: members })
        .where(({ right: row }) => eq(row.side, true))
        .select(({ right: row }) => ({ memberId: row.id }))
      const anchorQuery = new Query()
        .from({ source: anchorSource })
        .select(({ source }) => source)
      const union = new Query().unionAll(left, right)
      const joined =
        history.joined === `direct`
          ? union.innerJoin({ anchor: anchorSource }, ({ memberId, anchor }) =>
              eq(memberId, anchor.id),
            )
          : union.innerJoin({ anchor: anchorQuery }, ({ memberId, anchor }) =>
              eq(memberId, anchor.id),
            )
      const project = ({
        memberId,
        anchor,
      }: {
        memberId: number
        anchor: Row
      }) => ({
        id: memberId,
        value: projectValue(
          control.callbackLeaf
            ? { ...anchor, leaf: control.callbackLeaf.value }
            : anchor,
        ),
      })
      const query =
        history.consumer === `functional`
          ? joined.fn.select(project)
          : history.consumer === `where`
            ? joined.fn
                .where(({ anchor }) => projectValue(anchor) % 2 === 0)
                .select(({ memberId, anchor }) => ({
                  id: memberId,
                  value: anchor.value,
                }))
            : history.consumer === `having`
              ? joined
                  .select(({ memberId, anchor }) => ({
                    id: memberId,
                    value: anchor.value,
                  }))
                  .fn.having(({ anchor }) => projectValue(anchor) % 2 === 0)
              : joined.select(({ memberId, anchor }) => ({
                  id: memberId,
                  value: anchor.value,
                }))
      const compiled = compileQuery(
        getQueryIR(query),
        {
          left: leftInput,
          right: rightInput,
          anchor: anchorInput,
          source: anchorInput,
        },
        { [members.id]: members, [anchorSource.id]: anchorSource },
        {},
        {},
        new Set(),
        {},
        () => {},
      )
      const accumulated = new Map<
        string,
        { id: unknown; value: unknown; weight: number }
      >()
      compiled.pipeline.pipe(
        observeOutput((message) => {
          for (const [[, [selected]], weight] of message.getInner()) {
            const key = JSON.stringify([selected.id, selected.value])
            const next = (accumulated.get(key)?.weight ?? 0) + weight
            if (next === 0) accumulated.delete(key)
            else
              accumulated.set(key, {
                id: selected.id,
                value: selected.value,
                weight: next,
              })
          }
        }),
      )
      graph.finalize()
      let current = makeRow(0)
      const sendMembers = (row: Row, weight: number) => {
        leftInput.sendData([[[row.id, row], weight]])
        rightInput.sendData([[[row.id, row], weight]])
      }
      const drain = (
        checkpoint: (typeof joinedUnionCuts)[number],
        action: () => void,
      ) => {
        let error: string | null = null
        try {
          action()
          graph.run()
        } catch (failure) {
          if (
            failure instanceof Error &&
            failure.message ===
              `oracle-gaps: the copy's call budget ran out (a loop that never ends)`
          )
            throw failure
          error = failure instanceof Error ? failure.message : String(failure)
        }
        observe(checkpoint, {
          error,
          rows: [...accumulated.values()].sort((first, second) =>
            JSON.stringify(first).localeCompare(JSON.stringify(second)),
          ),
        })
        if (history.kind === `live capture`) {
          observe(`joined union captured Collection`, {
            at: checkpoint,
            rows: capture.collection.toArray.length,
            ready: capture.collection.isReady(),
          })
        }
        return error === null
      }
      if (
        !drain(`joined union initial`, () => {
          sendMembers(current, 1)
          anchorInput.sendData([[[current.id, current], 1]])
        })
      )
        return
      // A legal initial prefix calibrates argument fidelity before any old-result
      // retraction can fail. The full generated history keeps its original path.
      if (control.initialOnly) {
        observe(`reach`, joinedUnionState(history))
        return
      }
      const replace = (revision: number) => {
        const next = makeRow(revision)
        if (history.delivery === `branch handoff`) {
          sendMembers(current, -1)
          sendMembers(next, 1)
        }
        anchorInput.sendData([
          [[current.id, current], -1],
          [[next.id, next], 1],
        ])
        current = next
      }
      if (
        !drain(`joined union first replacement`, () => {
          if (history.kind === `live capture`)
            capture.write(`insert`, { id: 11 })
          replace(1)
        })
      )
        return
      observe(`reach`, joinedUnionState(history))
      if (!drain(`joined union second replacement`, () => replace(2))) return
      if (
        !drain(`joined union retirement`, () => {
          if (history.kind === `live capture`)
            capture.write(`insert`, { id: 12 })
          if (history.delivery === `branch handoff`) sendMembers(current, -1)
          anchorInput.sendData([[[current.id, current], -1]])
        })
      )
        return
      drain(`joined union reentry`, () => {
        current = makeRow(3)
        if (history.delivery === `branch handoff`) sendMembers(current, 1)
        anchorInput.sendData([[[current.id, current], 1]])
      })
    } catch (failure) {
      primaryFailure = failure
      throw failure
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => members.cleanup(),
        () => anchors.cleanup(),
        () => capture.collection.cleanup(),
      ])
    }
  }

  function checkJoinedUnionInput(
    history: JoinedUnionInputHistory,
    trace: ReadonlyArray<Observation>,
    expected: ReturnType<typeof modelJoinedUnionInput>,
    cuts: ReadonlyArray<(typeof joinedUnionCuts)[number]> = joinedUnionCuts,
  ) {
    for (const [index, checkpoint] of cuts.entries()) {
      if (history.kind === `live capture`) {
        const actualCapture = trace.find(
          (entry) =>
            entry.checkpoint === `joined union captured Collection` &&
            (entry.value as { at: string }).at === checkpoint,
        )?.value
        const captureMismatch = differs(
          `${checkpoint}: captured Collection premise`,
          joinedUnionLaw,
          actualCapture,
          { at: checkpoint, rows: [1, 2, 2, 3, 3][index], ready: true },
        )
        if (captureMismatch) return captureMismatch
      }
      const mismatch = differs(
        checkpoint,
        joinedUnionLaw,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        expected[index],
      )
      if (mismatch) return mismatch
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === joinedUnionState(history),
    )
      ? pass
      : violation(
          `joined union reach`,
          `The replaced joined leaf did not reach the input comparison.`,
          joinedUnionLaw,
        )
  }

  oracleProperty({
    id: `includes-functional-projection.joined-union-input`,
    law: {
      statement: joinedUnionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, Identity and weighted relations: arbitrary function arguments retain their exact values, joins combine both sources, and a retraction retires the same contribution. A union exports its projected fields rather than its branch aliases.`,
      limits: `Exported compileQuery over integer-keyed unit-weight source leaves, two partitioning union branches, and one INNER JOIN to a direct or QueryRef source. The numeric matrix crosses structured SELECT/fn.select/fn.where/non-grouped fn.having with joined-only replacement or shared branch/anchor updates. Bounded joined-only witnesses let fn.select distinguish equal-content Date/record leaves and signed zero, and let functional consumers read a genuine captured Collection that changes before retirement. No callback-count, provider, framework, ordering or metadata claim.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/index.ts#processUnionAll`,
      `src/query/compiler/joins.ts#processJoins`,
    ],
    histories: {
      arbitrary: joinedUnionArbitrary,
      runs: 16,
      fixedSeeds: [131],
      states: joinedUnionStates.map(({ name }) => name),
      constructed: joinedUnionStates.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${state.name}/${index}`,
          enters: [state.name],
          build: (
            sample: JoinedUnionInputHistory,
          ): JoinedUnionInputHistory => ({
            ...sample,
            kind: state.kind,
            consumer: state.consumer,
            joined: state.joined,
            delivery: state.delivery,
          }),
        })),
      ),
      fixed: [
        {
          name: `a changed capture cannot rewrite a joined-union retirement`,
          history: {
            kind: `live capture`,
            consumer: `functional`,
            joined: `direct`,
            delivery: `joined only`,
            rowId: 1,
            value: 0,
            step: 1,
          },
        },
      ],
    },
    resolve: (history) => history,
    // Exact leaves have equal content but different authored identities. The
    // callback's marker is 1/2/3/4, or 1/2/1/2 for +0/-0. A live capture grows
    // from one row to two before replacement, then three before retirement.
    // Those later reads cannot change the snapshot or decision being retracted.
    model: modelJoinedUnionInput,
    driver: runJoinedUnionInputHistory,
    check: checkJoinedUnionInput,
    calibrations: [
      {
        name: `rejects a stale joined value`,
        law: joinedUnionLaw,
        history: { constructed: `structured/direct/joined only/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `joined union first replacement`
              ? {
                  ...entry,
                  value: trace.find(
                    ({ checkpoint }) => checkpoint === `joined union initial`,
                  )?.value,
                }
              : entry,
          ),
      },
      {
        name: `rejects a structurally equal old joined leaf`,
        law: joinedUnionLaw,
        history: { constructed: `Date reference/functional/direct/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `joined union first replacement`
              ? {
                  ...entry,
                  value: trace.find(
                    ({ checkpoint }) => checkpoint === `joined union initial`,
                  )?.value,
                }
              : entry,
          ),
      },
      {
        name: `rejects a captured value left after retirement`,
        law: joinedUnionLaw,
        history: { constructed: `live capture/functional/direct/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `joined union retirement`
              ? {
                  ...entry,
                  value: trace.find(
                    ({ checkpoint }) =>
                      checkpoint === `joined union second replacement`,
                  )?.value,
                }
              : entry,
          ),
      },
      ...joinedUnionStates.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `requires replaced-input reach ${state.name}/${index}`,
          law: joinedUnionLaw,
          history: { constructed: `${state.name}/${index}` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(({ checkpoint }) => checkpoint !== `reach`),
        })),
      ),
    ],
  })

  // Actual Effect receiving path for the same joined-union law. Only selected
  // id/value and signed multiplicity belong to this judgment. Opaque public event
  // keys are deliberately unobserved: this law selects no key construction or
  // cross-run key identity policy. Batch and named callbacks remain independent.
  // The adapter below folds the ACTUAL previousValue/exit value. It never looks
  // up a previously delivered value to repair an incorrect negative contribution.
  type JoinedUnionEffectRow = { id: number; value: number }
  type JoinedUnionEffectEvent = {
    type: string
    value: unknown
    previousValue?: unknown
    handler?: `enter` | `update` | `exit`
  }
  // Source keys below are the authored numeric Collection key, not an Effect
  // output key. Paired receipts establish actual callback delivery and forwarding.
  type JoinedUnionEffectSourceDelivery = {
    at: string
    token: number
    effectOwned: boolean
    changes: Array<{
      key: string | number
      type: string
      id: number
      revision: number
      side: boolean
      value: number
      exactLeaf: boolean
    }>
  }
  type JoinedUnionEffectSourceForward = {
    at: string
    token: number
    effectOwned: boolean
    forwarded: boolean
  }
  type JoinedUnionEffectCut = {
    error: string | null
    disposed: boolean
    events: Array<JoinedUnionEffectEvent>
  }
  const joinedUnionEffectChannels = [`batch`, `named`] as const

  async function runEffectJoinedUnionHistory(
    history: JoinedUnionInputHistory,
    observe: JoinedUnionObserver,
  ) {
    type JoinedInput = {
      id: number
      side: boolean
      value: number
      leaf?: unknown
    }
    type Row = JoinedInput & { revision: number }
    const authoredRows = new Map<number, Row>()
    const references = new WeakMap<object, number>()
    const exact = history.kind !== `number` && history.kind !== `live capture`
    const makeRow = (revision: number): Row => {
      const leaf: unknown =
        history.kind === `Date reference`
          ? new Date(history.value)
          : history.kind === `record reference`
            ? { value: history.value }
            : history.kind === `signed zero`
              ? revision % 2 === 0
                ? 0
                : -0
              : undefined
      if (leaf !== null && typeof leaf === `object`)
        references.set(leaf, revision + 1)
      const row: Row = {
        id: history.rowId,
        revision,
        side: history.kind === `number` && revision % 2 !== 0,
        value: exact
          ? history.value
          : history.value + (history.step * 2 - 1) * revision,
        ...(exact ? { leaf } : {}),
      }
      authoredRows.set(revision, row)
      return row
    }
    let current = makeRow(0)
    let memberRow: Row | undefined = current
    let anchorRow: Row | undefined = current
    const members = createControlledCollection<Row>(
      `effect-joined-union-member`,
      [current],
    )
    const anchors = createControlledCollection<Row>(
      `effect-joined-union-anchor`,
      [current],
    )
    const anchorSource =
      history.delivery === `branch handoff` ? members : anchors
    const capture = createControlledCollection(`effect-joined-union-capture`, [
      { id: 10 },
    ])
    const events: Record<
      (typeof joinedUnionEffectChannels)[number],
      Array<JoinedUnionEffectEvent>
    > = {
      batch: [],
      named: [],
    }
    const failures: Array<string> = []
    let effect: Effect | undefined
    let callbackEntered = false
    let primaryFailure: unknown = noPrimaryFailure
    const fail = (error: unknown, phase: string) =>
      failures.push(
        `${phase}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      )
    // Outputs in this grammar contain two finite numbers. Keep an unexpected
    // primitive/missing row as delivered, rather than inventing a correct row.
    const snapshotRow = (row: unknown): unknown => {
      if (row === null || typeof row !== `object`) return row
      const value = row as Record<string, unknown>
      return { id: value.id, value: value.value }
    }
    const receive = (
      channel: (typeof joinedUnionEffectChannels)[number],
      event: DeltaEvent<JoinedUnionEffectRow>,
      handler?: `enter` | `update` | `exit`,
    ) => {
      try {
        events[channel].push({
          type: event.type,
          value: snapshotRow(event.value),
          ...(event.type === `update`
            ? { previousValue: snapshotRow(event.previousValue) }
            : {}),
          ...(handler === undefined ? {} : { handler }),
        })
      } catch (error) {
        fail(error, `${channel} observation`)
      }
    }
    const projectValue = (row: JoinedInput): number => {
      callbackEntered = true
      if (history.kind === `signed zero`)
        return Object.is(row.leaf, 0) ? 1 : Object.is(row.leaf, -0) ? 2 : 0
      if (exact)
        return row.leaf !== null && typeof row.leaf === `object`
          ? (references.get(row.leaf) ?? 0)
          : 0
      return (
        row.value +
        (history.kind === `live capture`
          ? capture.collection.toArray.length
          : 0)
      )
    }
    // These are source-application premises, not a second query model. The
    // source snapshot must contain precisely the row the driver just wrote,
    // including revision and the exact authored leaf. The revision forces an
    // equal-content Date/record replacement through Collection change equality;
    // application still does not prove delivery to the Effect subscriber.
    const installed = (rows: ReadonlyArray<Row>, expected: Row | undefined) =>
      expected === undefined
        ? rows.length === 0
        : rows.length === 1 &&
          rows[0]!.id === expected.id &&
          rows[0]!.revision === expected.revision &&
          rows[0]!.side === expected.side &&
          Object.is(rows[0]!.value, expected.value) &&
          Object.is(rows[0]!.leaf, expected.leaf)
    let creatingEffect = false
    let activeCut: (typeof joinedUnionCuts)[number] = `joined union initial`
    let deliveryToken = 0
    // Source callbacks mutate this holder; every cut installs a fresh false state.
    let exactReplacement = { forwarded: false }
    const effectOwners = new Set<object>()
    const subscribe = anchorSource.collection.subscribeChanges.bind(
      anchorSource.collection,
    )
    // Capture only Effect owners registered during this createEffect call. Observe
    // the actual incoming array, then invoke the original callback synchronously
    // exactly once with that same array. A throwing callback was still forwarded;
    // its failure remains visible through the ordinary Effect error observations.
    const sourceDelivery = vi
      .spyOn(anchorSource.collection, `subscribeChanges`)
      .mockImplementation((callback, options) => {
        const owner = options?.owner
        if (creatingEffect && owner?.kind === `effect`) effectOwners.add(owner)
        const effectOwned = owner !== undefined && effectOwners.has(owner)
        return subscribe((changes) => {
          if (
            !exact ||
            (activeCut !== `joined union first replacement` &&
              activeCut !== `joined union second replacement`)
          )
            return callback(changes)
          const at = activeCut
          const revision = at === `joined union first replacement` ? 1 : 2
          const receipt: JoinedUnionEffectSourceDelivery = {
            at,
            token: ++deliveryToken,
            effectOwned,
            changes: changes.map(({ key, type, value }) => ({
              key,
              type,
              id: value.id,
              revision: value.revision,
              side: value.side,
              value: value.value,
              exactLeaf:
                authoredRows.has(value.revision) &&
                Object.is(value.leaf, authoredRows.get(value.revision)!.leaf),
            })),
          }
          observe(`effect joined union exact source delivery`, receipt)
          try {
            return callback(changes)
          } finally {
            exactReplacement.forwarded ||=
              effectOwned &&
              receipt.changes.some(
                (change) =>
                  change.key === history.rowId &&
                  change.type === `update` &&
                  change.id === history.rowId &&
                  change.revision === revision &&
                  change.side === false &&
                  Object.is(change.value, history.value) &&
                  change.exactLeaf,
              )
            observe(`effect joined union exact source forwarding`, {
              at,
              token: receipt.token,
              effectOwned,
              forwarded: true,
            } satisfies JoinedUnionEffectSourceForward)
          }
        }, options)
      })
    const drain = async (
      checkpoint: (typeof joinedUnionCuts)[number],
      action: () => void,
    ) => {
      activeCut = checkpoint
      exactReplacement = { forwarded: false }
      try {
        action()
      } catch (error) {
        fail(error, `source operation`)
      }
      // One event-loop turn admits Effect startup/publication work. The source
      // premises and mandatory shared result comparisons establish progress;
      // elapsed time alone establishes neither readiness nor a passing result.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const sourceFacts = {
        created: effect !== undefined,
        membersReady: members.collection.isReady(),
        anchorReady: anchorSource.collection.isReady(),
        membersApplied: installed(members.collection.toArray, memberRow),
        anchorApplied: installed(
          anchorSource.collection.toArray,
          history.delivery === `branch handoff` ? memberRow : anchorRow,
        ),
        callbackEntered,
      }
      observe(`effect joined union source premise`, {
        at: checkpoint,
        ...sourceFacts,
      })
      const error = failures.length ? failures.join(`; `) : null
      for (const channel of joinedUnionEffectChannels)
        observe(`${channel}/${checkpoint}`, {
          error,
          disposed: effect?.disposed ?? true,
          events: events[channel].splice(0),
        } satisfies JoinedUnionEffectCut)
      if (history.kind === `live capture`)
        observe(`joined union captured Collection`, {
          at: checkpoint,
          rows: capture.collection.toArray.length,
          ready: capture.collection.isReady(),
        })
      if (
        checkpoint === `joined union first replacement` &&
        sourceFacts.created &&
        sourceFacts.membersReady &&
        sourceFacts.anchorReady &&
        sourceFacts.membersApplied &&
        sourceFacts.anchorApplied &&
        (!exact || exactReplacement.forwarded) &&
        (history.consumer === `structured` || sourceFacts.callbackEntered) &&
        error === null &&
        effect?.disposed === false
      )
        observe(`reach`, joinedUnionState(history))
      return error === null && effect?.disposed === false
    }
    try {
      await members.collection.preload()
      await anchors.collection.preload()
      if (history.kind === `live capture`) await capture.collection.preload()
      const left = new Query()
        .from({ left: members.collection })
        .where(({ left: row }) => eq(row.side, false))
        .select(({ left: row }) => ({ memberId: row.id }))
      const right = new Query()
        .from({ right: members.collection })
        .where(({ right: row }) => eq(row.side, true))
        .select(({ right: row }) => ({ memberId: row.id }))
      // Drop the delivery-only revision at the QueryRef boundary. The callback
      // input preserves only the original id/side/value/exact-leaf coordinates.
      const anchorQuery = new Query()
        .from({ source: anchorSource.collection })
        .select(({ source }) => ({
          id: source.id,
          side: source.side,
          value: source.value,
          leaf: source.leaf,
        }))
      const union = new Query().unionAll(left, right)
      // Resolve the source branch before calling overloaded SELECT methods.
      // Both branches build the same consumer against their actual joined input.
      const query =
        history.joined === `direct`
          ? (() => {
              const joined = union.innerJoin(
                { anchor: anchorSource.collection },
                ({ memberId, anchor }) => eq(memberId, anchor.id),
              )
              return history.consumer === `functional`
                ? joined.fn.select(({ memberId, anchor }) => ({
                    id: memberId,
                    value: projectValue(anchor),
                  }))
                : history.consumer === `where`
                  ? joined.fn
                      .where(({ anchor }) => projectValue(anchor) % 2 === 0)
                      .select(({ memberId, anchor }) => ({
                        id: memberId,
                        value: anchor.value,
                      }))
                  : history.consumer === `having`
                    ? joined
                        .select(({ memberId, anchor }) => ({
                          id: memberId,
                          value: anchor.value,
                        }))
                        .fn.having(
                          ({ anchor }) => projectValue(anchor) % 2 === 0,
                        )
                    : joined.select(({ memberId, anchor }) => ({
                        id: memberId,
                        value: anchor.value,
                      }))
            })()
          : (() => {
              const joined = union.innerJoin(
                { anchor: anchorQuery },
                ({ memberId, anchor }) => eq(memberId, anchor.id),
              )
              return history.consumer === `functional`
                ? joined.fn.select(({ memberId, anchor }) => ({
                    id: memberId,
                    value: projectValue(anchor),
                  }))
                : history.consumer === `where`
                  ? joined.fn
                      .where(({ anchor }) => projectValue(anchor) % 2 === 0)
                      .select(({ memberId, anchor }) => ({
                        id: memberId,
                        value: anchor.value,
                      }))
                  : history.consumer === `having`
                    ? joined
                        .select(({ memberId, anchor }) => ({
                          id: memberId,
                          value: anchor.value,
                        }))
                        .fn.having(
                          ({ anchor }) => projectValue(anchor) % 2 === 0,
                        )
                    : joined.select(({ memberId, anchor }) => ({
                        id: memberId,
                        value: anchor.value,
                      }))
            })()
      if (
        !(await drain(`joined union initial`, () => {
          creatingEffect = true
          try {
            effect = createEffect<JoinedUnionEffectRow>({
              query: () => query,
              onBatch: (batch) => {
                for (const event of batch) receive(`batch`, event)
              },
              onEnter: (event) => receive(`named`, event, `enter`),
              onUpdate: (event) => receive(`named`, event, `update`),
              onExit: (event) => receive(`named`, event, `exit`),
              onError: (error) => {
                fail(error, `Effect handler`)
              },
              onSourceError: (error) => {
                fail(error, `Effect source`)
              },
            })
          } finally {
            creatingEffect = false
          }
        }))
      )
        return
      const replace = (revision: number) => {
        const next = makeRow(revision)
        if (history.delivery === `branch handoff`) {
          members.write(`update`, next)
          memberRow = next
        } else {
          anchors.write(`update`, next)
          anchorRow = next
        }
        current = next
      }
      if (
        !(await drain(`joined union first replacement`, () => {
          if (history.kind === `live capture`)
            capture.write(`insert`, { id: 11 })
          replace(1)
        }))
      )
        return
      if (!(await drain(`joined union second replacement`, () => replace(2))))
        return
      if (
        !(await drain(`joined union retirement`, () => {
          if (history.kind === `live capture`)
            capture.write(`insert`, { id: 12 })
          if (history.delivery === `branch handoff`) {
            members.write(`delete`, current)
            memberRow = undefined
          } else {
            anchors.write(`delete`, current)
            anchorRow = undefined
          }
        }))
      )
        return
      await drain(`joined union reentry`, () => {
        current = makeRow(3)
        if (history.delivery === `branch handoff`) {
          members.write(`insert`, current)
          memberRow = current
        } else {
          anchors.write(`insert`, current)
          anchorRow = current
        }
      })
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => effect?.dispose(),
        () => members.collection.cleanup(),
        () => anchors.collection.cleanup(),
        () => capture.collection.cleanup(),
        () => sourceDelivery.mockRestore(),
      ])
    }
  }

  // Fold public callback observations, not an imitation of Effect membership.
  // Negative residuals remain in the multiset. No event key or last-known-row
  // lookup can replace an incorrect previousValue/exit payload with a good one.
  function checkEffectJoinedUnionInput(
    history: JoinedUnionInputHistory,
    trace: ReadonlyArray<Observation>,
    expected: ReturnType<typeof modelJoinedUnionInput>,
  ) {
    const judgments = joinedUnionEffectChannels.map((channel) => {
      const accumulated = new Map<
        string,
        JoinedUnionEffectRow & { weight: number }
      >()
      const projected = trace.filter(
        ({ checkpoint }) =>
          !joinedUnionEffectChannels.some((name) =>
            checkpoint.startsWith(`${name}/`),
          ),
      )
      const add = (raw: unknown, weight: number): boolean => {
        if (raw === null || typeof raw !== `object`) return false
        const row = raw as Record<string, unknown>
        if (
          typeof row.id !== `number` ||
          !Number.isFinite(row.id) ||
          typeof row.value !== `number` ||
          !Number.isFinite(row.value)
        )
          return false
        const key = JSON.stringify([row.id, row.value])
        const next = (accumulated.get(key)?.weight ?? 0) + weight
        if (next === 0) accumulated.delete(key)
        else
          accumulated.set(key, { id: row.id, value: row.value, weight: next })
        return true
      }
      for (const [index, checkpoint] of joinedUnionCuts.entries()) {
        const sourceIndex = trace.findIndex(
          (entry) =>
            entry.checkpoint === `effect joined union source premise` &&
            (entry.value as { at: string }).at === checkpoint,
        )
        const source = trace[sourceIndex]?.value as
          | {
              created: boolean
              membersReady: boolean
              anchorReady: boolean
              membersApplied: boolean
              anchorApplied: boolean
              callbackEntered: boolean
            }
          | undefined
        if (
          source === undefined ||
          ![
            `created`,
            `membersReady`,
            `anchorReady`,
            `membersApplied`,
            `anchorApplied`,
          ].every(
            (key) =>
              (source as unknown as Record<string, unknown>)[key] === true,
          ) ||
          (history.consumer !== `structured` && source.callbackEntered !== true)
        )
          return violation(
            `${channel}/${checkpoint}: receiving premise`,
            `The actual Effect/source/callback path did not establish its receiving premise.`,
            joinedUnionLaw,
          )
        // Local application and startup callback entry cannot establish an exact
        // replacement. Require a linked actual Effect-owned delivery/forward pair
        // for this revision, in order and before this cut's source premise.
        if (
          history.kind !== `number` &&
          history.kind !== `live capture` &&
          (index === 1 || index === 2)
        ) {
          const forwarded = trace.some((entry, deliveryIndex) => {
            if (
              entry.checkpoint !==
                `effect joined union exact source delivery` ||
              deliveryIndex >= sourceIndex
            )
              return false
            const delivery = entry.value as JoinedUnionEffectSourceDelivery
            return (
              delivery.at === checkpoint &&
              delivery.effectOwned === true &&
              Array.isArray(delivery.changes) &&
              delivery.changes.some(
                (change) =>
                  change.key === history.rowId &&
                  change.type === `update` &&
                  change.id === history.rowId &&
                  change.revision === index &&
                  change.side === false &&
                  Object.is(change.value, history.value) &&
                  change.exactLeaf === true,
              ) &&
              trace.some((following, forwardIndex) => {
                if (
                  following.checkpoint !==
                    `effect joined union exact source forwarding` ||
                  forwardIndex <= deliveryIndex ||
                  forwardIndex >= sourceIndex
                )
                  return false
                const forward =
                  following.value as JoinedUnionEffectSourceForward
                return (
                  forward.at === checkpoint &&
                  forward.token === delivery.token &&
                  forward.effectOwned === true &&
                  forward.forwarded === true
                )
              })
            )
          })
          if (!forwarded)
            return violation(
              `${channel}/${checkpoint}: exact source forwarding`,
              `The actual Effect subscriber did not establish forwarding of this exact source revision.`,
              joinedUnionLaw,
            )
        }
        const cut = trace.find(
          (entry) => entry.checkpoint === `${channel}/${checkpoint}`,
        )?.value as JoinedUnionEffectCut | undefined
        if (!cut || !Array.isArray(cut.events))
          return violation(
            `${channel}/${checkpoint}`,
            `The actual Effect channel did not supply its events.`,
            joinedUnionLaw,
          )
        const failed = differs(
          `${channel}/${checkpoint}`,
          joinedUnionLaw,
          { error: cut.error, disposed: cut.disposed },
          { error: null, disposed: false },
          `The actual Effect receiving cut failed before semantic comparison.`,
        )
        if (failed) return failed
        // A malformed recorded event may be absent despite the producer's type.
        for (const event of cut.events as Array<
          JoinedUnionEffectEvent | null | undefined
        >) {
          if (
            !event ||
            ![`enter`, `update`, `exit`].includes(event.type) ||
            (channel === `named` && event.handler !== event.type) ||
            (event.type === `update` && !add(event.previousValue, -1)) ||
            !add(event.value, event.type === `exit` ? -1 : 1)
          )
            return violation(
              `${channel}/${checkpoint}`,
              `Effect delivered a malformed public value event.`,
              joinedUnionLaw,
            )
        }
        projected.push({
          checkpoint,
          value: {
            error: cut.error,
            rows: [...accumulated.values()].sort((first, second) =>
              JSON.stringify(first).localeCompare(JSON.stringify(second)),
            ),
          },
        })
        // Judge the completed prefix before a later source/handler failure can
        // hide its semantic mismatch. Reach is required by the final shared
        // judgment; an absent later reach is not an initial-prefix failure.
        const prefix = checkJoinedUnionInput(
          history,
          projected,
          expected,
          joinedUnionCuts.slice(0, index + 1),
        )
        if (
          prefix.kind === `violation` &&
          prefix.checkpoint !== `joined union reach`
        )
          return { ...prefix, checkpoint: `${channel}/${prefix.checkpoint}` }
      }
      const verdict = checkJoinedUnionInput(history, projected, expected)
      return verdict.kind === `violation`
        ? { ...verdict, checkpoint: `${channel}/${verdict.checkpoint}` }
        : verdict
    })
    // Evaluate both channel judgments, even when batch already fails. A native
    // verdict still reports the first failure; it does not merge their deltas.
    return judgments.find((judgment) => judgment.kind === `violation`) ?? pass
  }

  oracleProperty({
    id: `includes-functional-projection.effect-joined-union-input`,
    law: {
      statement: joinedUnionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, Identity, weighted relations and publication; src/query/effect.ts DeltaEvent defines enter/exit values and update.previousValue. The shared joined-union model and comparison retain the existing contract.`,
      limits: `Actual createEffect over controlled eager Collection sources. Equal-content exact-leaf replacements carry a source revision, checked at application and actual Effect-owned forwarding; QueryRef drops revision before joining. All28 existing joined-union states, direct/QueryRef joined input, partitioning union branches and joined-only/shared-source handoff. Public onBatch and named events independently refine the same value/weight model after startup and each source write plus one event-loop turn. Only selected finite numeric id/value and signed multiplicity are observed; opaque event keys, callback allocation/count, provider/framework/async-demand/ordered-window behavior are outside this receiver. No key construction or identity policy is selected.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/index.ts#processUnionAll`,
      `src/query/compiler/joins.ts#processJoins`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: {
      arbitrary: joinedUnionArbitrary,
      runs: 16,
      fixedSeeds: [131],
      states: joinedUnionStates.map(({ name }) => name),
      constructed: joinedUnionStates.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${state.name}/${index}`,
          enters: [state.name],
          build: (
            sample: JoinedUnionInputHistory,
          ): JoinedUnionInputHistory => ({
            ...sample,
            kind: state.kind,
            consumer: state.consumer,
            joined: state.joined,
            delivery: state.delivery,
          }),
        })),
      ),
      // Fixed units execute these precise receiving coordinates without shrinking
      // a WHERE/HAVING or QueryRef witness into another branch. They supply no
      // generated reach credit; the fresh builders above owe that separately.
      fixed: joinedUnionStates.map((state) => ({
        name: `actual Effect ${state.name}`,
        history: {
          kind: state.kind,
          consumer: state.consumer,
          joined: state.joined,
          delivery: state.delivery,
          rowId: 1,
          value: 0,
          step: 1,
        },
      })),
    },
    resolve: (history) => history,
    model: modelJoinedUnionInput,
    driver: runEffectJoinedUnionHistory,
    check: checkEffectJoinedUnionInput,
    calibrations: [
      ...joinedUnionEffectChannels.flatMap((channel) => [
        {
          name: `${channel}: rejects a stale joined value`,
          law: joinedUnionLaw,
          history: { fixed: `actual Effect live capture/functional/direct` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === `${channel}/joined union first replacement`
                ? {
                    ...entry,
                    value: { ...(entry.value as object), events: [] },
                  }
                : entry,
            ),
        },
        {
          name: `${channel}: rejects an uninserted negative previousValue or exit`,
          law: joinedUnionLaw,
          history: { fixed: `actual Effect live capture/functional/QueryRef` },
          corrupt: (trace: ReadonlyArray<Observation>) => {
            const corruption = { changed: false }
            const wrong = trace.map((entry) => {
              if (
                entry.checkpoint !== `${channel}/joined union first replacement`
              )
                return entry
              const cut = entry.value as JoinedUnionEffectCut
              return {
                ...entry,
                value: {
                  ...cut,
                  events: cut.events.map((event) => {
                    if (
                      corruption.changed ||
                      (event.type !== `update` && event.type !== `exit`)
                    )
                      return event
                    const old = (
                      event.type === `update`
                        ? event.previousValue
                        : event.value
                    ) as JoinedUnionEffectRow
                    corruption.changed = true
                    const corrupted = { id: old.id, value: old.value + 1 }
                    return event.type === `update`
                      ? { ...event, previousValue: corrupted }
                      : { ...event, value: corrupted }
                  }),
                },
              }
            })
            return corruption.changed ? wrong : undefined
          },
        },
        {
          name: `${channel}: rejects an invalid public event kind`,
          law: joinedUnionLaw,
          history: { fixed: `actual Effect functional/direct/joined only` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === `${channel}/joined union initial`
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as object),
                      events: [{ type: `invalid`, value: { id: 1, value: 0 } }],
                    },
                  }
                : entry,
            ),
        },
      ]),
      ...([`membersApplied`, `anchorApplied`, `callbackEntered`] as const).map(
        (field) => ({
          name: `requires actual ${field} before predicate receiving reach`,
          law: joinedUnionLaw,
          history: { fixed: `actual Effect live capture/where/direct` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === `effect joined union source premise` &&
              (entry.value as { at: string }).at ===
                `joined union first replacement`
                ? {
                    ...entry,
                    value: { ...(entry.value as object), [field]: false },
                  }
                : entry,
            ),
        }),
      ),
      {
        name: `requires actual exact replacement forwarding`,
        law: joinedUnionLaw,
        history: { fixed: `actual Effect Date reference/functional/QueryRef` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) =>
              entry.checkpoint !==
                `effect joined union exact source forwarding` ||
              (entry.value as { at: string }).at !==
                `joined union first replacement`,
          ),
      },
      {
        name: `requires the authored exact replacement revision`,
        law: joinedUnionLaw,
        history: { fixed: `actual Effect record reference/functional/direct` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (
              entry.checkpoint !==
                `effect joined union exact source delivery` ||
              (entry.value as { at: string }).at !==
                `joined union first replacement`
            )
              return entry
            const delivery = entry.value as JoinedUnionEffectSourceDelivery
            return {
              ...entry,
              value: {
                ...delivery,
                changes: delivery.changes.map((change) => ({
                  ...change,
                  revision: 0,
                })),
              },
            }
          }),
      },
      {
        name: `requires the actual predicate callback and source replacement`,
        law: joinedUnionLaw,
        history: { fixed: `actual Effect live capture/where/direct` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) =>
              entry.checkpoint !== `effect joined union source premise` ||
              (entry.value as { at: string }).at !==
                `joined union first replacement`,
          ),
      },
    ],
  })

  // Exact +0 and -0 are the only authored signed-zero leaves. Invalid values
  // must not impersonate +0. This is a grammar/observer calibration, using actual
  // fn.select callbacks on the first healthy graph cut, not synthetic output.
  // The callback substitute models a bad transport argument while authored
  // source rows, query and independent expected prefix remain unchanged.
  const signedZeroInitialHistories: Array<JoinedUnionInputHistory> =
    joinedUnionBoundaries.map((joined) => ({
      kind: `signed zero`,
      consumer: `functional`,
      joined,
      delivery: `joined only`,
      rowId: 1,
      value: 0,
      step: 1,
    }))
  const initialJoinedCuts = joinedUnionCuts.slice(0, 1)
  function checkJoinedUnionInitial(
    history: JoinedUnionInputHistory,
    trace: ReadonlyArray<Observation>,
    expected: ReturnType<typeof modelJoinedUnionInput>,
  ) {
    const checked = checkJoinedUnionInput(
      history,
      trace,
      expected,
      initialJoinedCuts,
    )
    return checked.kind === `pass`
      ? checked
      : {
          ...checked,
          difference: `${checked.checkpoint}: ${checked.difference}`,
        }
  }
  oracleProperty({
    id: `includes-functional-projection.joined-union-signed-zero-input`,
    law: {
      statement: joinedUnionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, Identity: arbitrary function arguments retain their exact runtime value; +0 and -0 are distinguishable by Object.is.`,
      limits: `Finite initial prefixes of the same joined-union history, through direct and QueryRef joins, with authored +0. The same model/check judges the first graph drain. Invalid-argument drivers are checker calibrations only; no later retraction or generated reach is claimed by this prefix control.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/index.ts#processUnionAll`,
      `src/query/compiler/joins.ts#processJoins`,
    ],
    histories: {
      enumerated: signedZeroInitialHistories,
      states: joinedUnionBoundaries.map(
        (joined) => `signed zero/functional/${joined}`,
      ),
    },
    label: joinedUnionState,
    model: modelJoinedUnionInput,
    driver: (history, observe) =>
      runJoinedUnionInputHistory(history, observe, { initialOnly: true }),
    check: checkJoinedUnionInitial,
    calibrations: (
      [
        { name: `undefined`, value: undefined },
        { name: `one`, value: 1 },
        { name: `NaN`, value: Number.NaN },
      ] as const
    ).map((invalid) => ({
      name: `rejects ${invalid.name} impersonating authored positive zero`,
      law: joinedUnionLaw,
      difference: `joined union initial:`,
      history: { enumerated: 0 },
      driver: (
        history: JoinedUnionInputHistory,
        observe: JoinedUnionObserver,
      ) =>
        runJoinedUnionInputHistory(history, observe, {
          initialOnly: true,
          callbackLeaf: { value: invalid.value },
        }),
    })),
  })

  // Grouping exports one selected occurrence. A balanced function refresh is
  // permitted while it remains; a negative must still retire a supported exact
  // function. The independent model fixes only group meaning and unit support.
  const groupedProjectionStates = (
    [`nested`, `conditional`, `array`] as const
  ).flatMap((shape) =>
    ([1, 2] as const).map((depth) => ({
      shape,
      depth,
      name: `${shape}/QueryRef depth=${depth}`,
    })),
  )

  oracleProperty({
    id: `includes-functional-projection.grouped-interval`,
    law: {
      statement: groupedProjectionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, weighted relations and Normative law 2 require exact retirement; grouping exports one selected occurrence per nonempty group. Functional Select permits the fixture's ordinary JavaScript result.`,
      limits: `Exported compiler with controlled numeric group keys, one raw source occurrence with support two through four, nested/conditional/reference-array structured selections, and QueryRef depth one/two. Observations are signed function-reference deltas after synchronous graph drains; no provider, Collection publication or framework timing claim.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/group-by.ts#processGroupBy`,
    ],
    histories: {
      arbitrary: fc.record({
        shape: fc.constantFrom(
          `nested` as const,
          `conditional` as const,
          `array` as const,
        ),
        depth: fc.constantFrom(1 as const, 2 as const),
        support: fc.integer({ min: 2, max: 4 }),
        first: fc.integer({ min: -100, max: 100 }),
        step: fc.integer({ min: 1, max: 5 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // The compiler refreshes the surviving group's selected function at
      // partial retirement. No production path preserves it: see the limits.
      states: [
        ...groupedProjectionStates.map(({ name }) => name),
        survivorRefresh,
      ],
      measured: conservationFreedomStates.filter(
        (state) => state !== survivorRefresh,
      ),
      constructed: [
        ...groupedProjectionStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (
              sample: GroupedProjectionHistory,
            ): GroupedProjectionHistory => ({
              ...sample,
              shape: state.shape,
              depth: state.depth,
            }),
          })),
        ),
        {
          name: `survivor refresh/nested/QueryRef depth=1`,
          enters: [`nested/QueryRef depth=1`, survivorRefresh],
          build: (
            sample: GroupedProjectionHistory,
          ): GroupedProjectionHistory => ({
            ...sample,
            shape: `nested`,
            depth: 1,
          }),
        },
      ],
      fixed: [
        {
          name: `partial grouped support retires the original selected function`,
          history: { shape: `nested`, depth: 1, support: 2, first: 0, step: 1 },
        },
      ],
    },
    resolve: (history) => history,
    reached: (_history, trace) =>
      conservationReach(trace, `partial group support retirement`),
    // Source multiplicity affects one selected group. The partial comparison
    // permits lawful reference refresh and uses no expected allocation ordinals.
    model: groupedProjectionModel,
    async driver(history, observe) {
      type Row = { id: number; group: number }
      const source = createControlledCollection<Row>(
        `grouped-projection-interval`,
        [],
      ).collection
      let primaryFailure: unknown = noPrimaryFailure
      try {
        const graph = new D2()
        const input = graph.newInput<[number, Row]>()
        const grouped = new Query()
          .from({ row: source })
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
          // The fixture's conditional constructor has a wider builder type than
          // its evaluated record. Observe that runtime boundary without making
          // this oracle a compile-time inference test.
          const value = (row.box as unknown as { value: unknown }).value
          const group = Array.isArray(value) ? (value[0] as number) : value
          return () => group
        })
        const compiled = compileQuery(
          getQueryIR(query),
          { row: input },
          { [source.id]: source },
          {},
          {},
          new Set(),
          {},
          () => {},
        )
        const output = createConservationRecorder(`group`)
        compiled.pipeline.pipe(
          observeOutput((message) => {
            for (const [[, [selected]], weight] of message.getInner())
              output.record(selected, weight)
          }),
        )
        graph.finalize()
        const first: Row = { id: 1, group: history.first }
        const replacement: Row = { id: 1, group: history.first + history.step }
        const drain = (
          checkpoint: (typeof groupedProjectionCuts)[number],
          changes: Array<[[number, Row], number]>,
        ) => {
          let error: string | null = null
          try {
            input.sendData(changes)
            graph.run()
          } catch (failure) {
            error = failure instanceof Error ? failure.message : String(failure)
          }
          observe(checkpoint, {
            error,
            deltas: output.drain(),
            functions: output.functions(),
          })
          return error === null
        }
        if (!drain(`initial group`, [[[1, first], history.support]])) return
        observe(`reach`, groupedProjectionState(history))
        if (!drain(`partial group support retirement`, [[[1, first], -1]]))
          return
        if (
          !drain(`full group support retirement`, [
            [[1, first], 1 - history.support],
          ])
        )
          return
        if (
          !drain(`group support restoration`, [[[1, first], history.support]])
        )
          return
        if (
          !drain(`selected group replacement`, [
            [[1, first], -history.support],
            [[1, replacement], history.support],
          ])
        )
          return
        drain(`replacement group retirement`, [
          [[1, replacement], -history.support],
        ])
      } catch (failure) {
        primaryFailure = failure
        throw failure
      } finally {
        await cleanupAfterOracle(primaryFailure, [() => source.cleanup()])
      }
    },
    check: checkGroupedProjection,
    calibrations: [
      {
        name: `rejects a missing full group retirement`,
        law: groupedProjectionLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `nested/QueryRef depth=1/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `full group support retirement`
              ? { ...entry, value: { ...(entry.value as object), deltas: [] } }
              : entry,
          ),
      },
      // A balanced pair can hide a negative for a function no cut delivered.
      {
        name: `rejects retirement of an uninserted function`,
        law: groupedProjectionLaw,
        difference: `unmatched exact retirement`,
        history: { constructed: `nested/QueryRef depth=1/1` },
        corrupt: (trace: ReadonlyArray<Observation>, history) => {
          const absent = freshReference(trace)
          return editCut(trace, `partial group support retirement`, (cut) => ({
            ...cut,
            deltas: [
              ...cut.deltas,
              {
                value: { reference: absent, group: history.first },
                weight: -1,
              },
              {
                value: { reference: absent + 1, group: history.first },
                weight: 1,
              },
            ],
          }))
        },
      },
      // A lawful refresh retires the survivor exactly, but its replacement
      // must still select the current group. Only the later replacement cut
      // may select first + step.
      {
        name: `rejects a balanced refresh with an impossible group meaning`,
        law: groupedProjectionLaw,
        difference: `wrong current selected meaning`,
        history: { constructed: `conditional/QueryRef depth=2/0` },
        corrupt: (trace: ReadonlyArray<Observation>, history) => {
          const replacement = freshReference(trace)
          const wrong = history.first + history.step
          return editCut(trace, `partial group support retirement`, (cut) => ({
            ...cut,
            deltas: [
              ...liveFunctions(
                trace,
                groupedProjectionCuts,
                `partial group support retirement`,
              ).map(({ value, weight }) => ({ value, weight: -weight })),
              ...cut.deltas,
              { value: { reference: replacement, group: wrong }, weight: 1 },
            ],
            functions: [
              ...(cut.functions ?? []),
              { reference: replacement, value: wrong },
            ],
          }))
        },
      },
      // Fixture functions close over an immutable number. Retirement does not
      // end that obligation: every function ever delivered is probed again.
      {
        name: `rechecks a retired immutable fixture function`,
        law: groupedProjectionLaw,
        difference: `prior function snapshot changed or was not observed`,
        history: { constructed: `array/QueryRef depth=1/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editCut(trace, `full group support retirement`, (cut) => ({
            ...cut,
            functions: (cut.functions ?? []).map((probe, index) =>
              index === 0
                ? { ...probe, value: (probe.value as number) + 1 }
                : probe,
            ),
          })),
      },
      // A function inserted and retired in one cut nets to zero, yet it was
      // delivered, so its captured result is still checked.
      {
        name: `rechecks an immutable function that canceled in one cut`,
        law: groupedProjectionLaw,
        difference: `prior function snapshot changed or was not observed`,
        history: { constructed: `nested/QueryRef depth=2/0` },
        corrupt: (trace: ReadonlyArray<Observation>, history) => {
          const canceled = freshReference(trace)
          const selected = { reference: canceled, group: history.first }
          return editCut(trace, `initial group`, (cut) => ({
            ...cut,
            deltas: [
              { value: selected, weight: 1 },
              { value: selected, weight: -1 },
              ...cut.deltas,
            ],
            functions: [
              ...(cut.functions ?? []),
              { reference: canceled, value: history.first + 1 },
            ],
          }))
        },
      },
    ],
  })

  // A published Collection is an opaque live handle. A scalar read captures its
  // value when the parent enters this projection; child-only writes do not change
  // that scalar. Removing the parent must remove that captured projection, and a
  // later parent interval computes a new one. The model below records those
  // interval snapshots directly, without reproducing weighted graph machinery.
  type PublishedFacadeHistory = {
    operator: `plain` | `distinct` | `selected-order` | `custom-key`
    readsFacade: boolean
    id: number
    initial: number
    added: number
    removed: number
  }
  const publishedFacadeOperators = [
    `plain`,
    `distinct`,
    `selected-order`,
    `custom-key`,
  ] as const
  const publishedFacadeStates = publishedFacadeOperators.flatMap((operator) =>
    [false, true].map((readsFacade) => ({
      operator,
      readsFacade,
      name: `${operator}/reads=${readsFacade}`,
    })),
  )
  const publishedFacadeState = ({
    operator,
    readsFacade,
  }: PublishedFacadeHistory) => `${operator}/reads=${readsFacade}`
  const publishedFacadeLaw = `A parent projection that reads an already published Collection captures a scalar for that parent interval; child-only writes do not change it, parent removal retracts it, and parent restoration computes a fresh scalar.`
  const publishedFacadeCuts = [
    `initial`,
    `child growth`,
    `parent removal`,
    `parent restoration`,
    `child shrink`,
    `second parent removal`,
    `second parent restoration`,
  ] as const

  oracleProperty({
    id: `includes-functional-projection.published-facade-retraction`,
    law: {
      statement: publishedFacadeLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, Functional projection: reading an already published Collection does not add a child-row dependency; Normative laws 2 (contribution conservation) and 9 (publication).`,
      limits: `Controlled eager source Collections, one parent through three active intervals, child insertions and deletions, and plain, DISTINCT, selected-order and custom-key receivers. Arbitrary callback side effects, provider timing and framework scheduling are outside this law.`,
    },
    owns: [`src/query/compiler/index.ts#compileQueryInternal`],
    histories: {
      arbitrary: fc.record({
        operator: fc.constantFrom(...publishedFacadeOperators),
        readsFacade: fc.boolean(),
        id: fc.integer({ min: 1, max: 9 }),
        initial: fc.integer({ min: 1, max: 3 }),
        added: fc.integer({ min: 1, max: 3 }),
        removed: fc.integer({ min: 0, max: 3 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      states: publishedFacadeStates.map(({ name }) => name),
      constructed: publishedFacadeStates.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${state.name}/${index}`,
          enters: [state.name],
          build: (sample: PublishedFacadeHistory): PublishedFacadeHistory => ({
            ...sample,
            operator: state.operator,
            readsFacade: state.readsFacade,
          }),
        })),
      ),
      fixed: [
        {
          name: `published facade changes before DISTINCT parent restoration`,
          history: {
            operator: `distinct`,
            readsFacade: true,
            id: 1,
            initial: 1,
            added: 1,
            removed: 1,
          },
        },
      ],
    },
    resolve: (history) => ({
      ...history,
      removed: Math.min(history.removed, history.added),
    }),
    model({ id, initial, added, removed, readsFacade }) {
      const rowsAt = (count: number) => [{ id, count }]
      const grown = readsFacade ? initial + added : initial
      const shrunk = readsFacade ? initial + added - removed : initial
      const observations = [
        rowsAt(initial),
        rowsAt(initial),
        [],
        rowsAt(grown),
        rowsAt(grown),
        [],
        rowsAt(shrunk),
      ].map((rows, index) => ({
        checkpoint: publishedFacadeCuts[index]!,
        value: { error: null, rows, retainedCount: initial },
      }))
      return [
        {
          checkpoint: `changed published facade`,
          value: {
            same: true,
            valid: true,
            ready: true,
            count: initial + added,
          },
        },
        ...observations,
      ]
    },
    async driver(history, observe) {
      const parents = createControlledCollection(`published-interval-parent`, [
        { id: history.id },
      ])
      const childRows = Array.from(
        { length: history.initial + history.added },
        (_, offset) => ({
          id: 100 + offset,
          parentId: history.id,
        }),
      )
      const children = createControlledCollection(
        `published-interval-child`,
        childRows.slice(0, history.initial),
      )
      const source = createLiveQueryCollection((q) =>
        q.from({ parent: parents.collection }).select(({ parent }) => ({
          id: parent.id,
          children: include(
            q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.parentId, parent.id)),
          ),
        })),
      )
      const projected = createLiveQueryCollection({
        query(q) {
          const input = q.from({ row: source }).fn.select(({ row }) => ({
            id: row.id,
            count: history.readsFacade
              ? readChildren(row.children, `collection`).rows.length
              : history.initial,
          }))
          if (history.operator === `distinct`) return input.distinct()
          if (history.operator === `selected-order`)
            return input.orderBy(({ $selected }) => $selected.count).limit(1)
          return input
        },
        getKey:
          history.operator === `custom-key`
            ? (row) => `projection:${row.id}`
            : undefined,
      })
      let primaryFailure: unknown = noPrimaryFailure
      let retainedProjection: { count: number } | undefined
      const record = (
        checkpoint: (typeof publishedFacadeCuts)[number],
        action: () => void,
      ) => {
        try {
          action()
          observe(checkpoint, {
            error: null,
            rows: projected.toArray.map(({ id, count }) => ({ id, count })),
            retainedCount: retainedProjection?.count,
          })
          return true
        } catch (failure) {
          observe(checkpoint, {
            error: failure instanceof Error ? failure.message : String(failure),
            rows: [],
          })
          return false
        }
      }
      try {
        await source.preload()
        await projected.preload()
        retainedProjection = projected.toArray[0]
        const initialFacade = source.toArray[0]?.children
        if (!record(`initial`, () => {})) return
        if (
          !record(`child growth`, () => {
            for (const child of childRows.slice(history.initial))
              children.write(`insert`, child)
          })
        )
          return
        // The declared receiving state requires the published facade and the
        // child-only change, before either removal can expose a projection bug.
        const changedFacade = source.toArray[0]?.children
        const changedView = readChildren(changedFacade, `collection`)
        const sameFacade = changedFacade === initialFacade
        observe(`changed published facade`, {
          same: sameFacade,
          valid: changedView.valid,
          ready: changedView.ready,
          count: changedView.rows.length,
        })
        if (
          sameFacade &&
          changedView.valid &&
          changedView.ready &&
          changedView.rows.length === history.initial + history.added
        )
          observe(`reach`, publishedFacadeState(history))
        if (
          !record(`parent removal`, () =>
            parents.write(`delete`, { id: history.id }),
          )
        )
          return
        if (
          !record(`parent restoration`, () =>
            parents.write(`insert`, { id: history.id }),
          )
        )
          return
        if (
          !record(`child shrink`, () => {
            for (const child of childRows.slice(
              history.initial,
              history.initial + history.removed,
            ))
              children.write(`delete`, child)
          })
        )
          return
        if (
          !record(`second parent removal`, () =>
            parents.write(`delete`, { id: history.id }),
          )
        )
          return
        record(`second parent restoration`, () =>
          parents.write(`insert`, { id: history.id }),
        )
      } catch (failure) {
        primaryFailure = failure
        throw failure
      } finally {
        await cleanupAfterOracle(primaryFailure, [
          () => projected.cleanup(),
          () => source.cleanup(),
          () => parents.collection.cleanup(),
          () => children.collection.cleanup(),
        ])
      }
    },
    check(history, trace, expected) {
      for (const observation of expected) {
        const actual = trace.find(
          ({ checkpoint }) => checkpoint === observation.checkpoint,
        )?.value
        const mismatch = differs(
          observation.checkpoint,
          publishedFacadeLaw,
          actual,
          observation.value,
        )
        if (mismatch) return mismatch
      }
      return trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === publishedFacadeState(history),
      )
        ? pass
        : violation(
            `published facade receiving reach`,
            `The parent projection did not receive the changed published facade.`,
            publishedFacadeLaw,
          )
    },
    calibrations: [
      {
        name: `rejects a hidden scalar child dependency`,
        law: publishedFacadeLaw,
        history: { constructed: `distinct/reads=true/0` },
        corrupt: (trace: ReadonlyArray<Observation>) => {
          const changed = trace.find(
            ({ checkpoint }) => checkpoint === `changed published facade`,
          )?.value as { count: number }
          return trace.map((observation) => {
            if (observation.checkpoint !== `child growth`) return observation
            const value = observation.value as {
              error: null
              rows: Array<{ id: number; count: number }>
            }
            return {
              ...observation,
              value: {
                ...value,
                rows: value.rows.map((row) => ({
                  ...row,
                  count: changed.count,
                })),
              },
            }
          })
        },
      },
    ],
  })

  // The public facade stays active while this independent raw input changes
  // support. Survivor preservation and balanced refresh are both permitted.
  // The partial oracle checks exact signed results, known meanings and ordinary
  // multiplicity/limit bounds. It leaves raw function-DISTINCT allocation
  // cardinality unresolved within source support, rather than imposing one function per duplicate.
  const weightedFacadeStates = (
    [`plain`, `distinct`, `selected-order`] as const
  ).flatMap((operator) =>
    ([`record`, `scalar`, `null`, `reference`] as const).flatMap((kind) =>
      [false, true].flatMap((readsFacade) =>
        [false, true].map((having) => ({
          operator,
          kind,
          readsFacade,
          having,
          name: `${operator}/${kind}/reads=${readsFacade}/having=${having}`,
        })),
      ),
    ),
  )
  oracleProperty({
    id: `includes-functional-projection.published-facade-weighted`,
    law: {
      statement: weightedFacadeLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md: exact weighted retraction, opaque result identity, published Collections without hidden child dependencies, and Normative law 2. docs/guides/live-queries.md supplies ordinary DISTINCT and limit semantics.`,
      limits: `Partial law over exported compileQuery, one genuine published facade, raw support two through four, plain/DISTINCT/limit1 receivers and record/scalar/null/function outputs. Exact retirement, empty/full-entry values and known bounds are checked; exact raw function-DISTINCT allocation cardinality is not; source support still bounds it. Survivor refresh is permitted. No provider races or arbitrary callback side effects.`,
    },
    owns: [`src/query/compiler/index.ts#compileQueryInternal`],
    histories: {
      arbitrary: fc.record({
        operator: fc.constantFrom(
          `plain` as const,
          `distinct` as const,
          `selected-order` as const,
        ),
        kind: fc.constantFrom(
          `record` as const,
          `scalar` as const,
          `null` as const,
          `reference` as const,
        ),
        readsFacade: fc.boolean(),
        having: fc.boolean(),
        initial: fc.integer({ min: 1, max: 3 }),
        added: fc.integer({ min: 1, max: 3 }),
        removed: fc.integer({ min: 0, max: 3 }),
        support: fc.integer({ min: 2, max: 4 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // The compiler refreshes survivors and allocates one DISTINCT function
      // for compressed input. The actual Effect owner reaches the other choice
      // of each pair with the same model and comparison.
      states: [
        ...weightedFacadeStates.map(({ name }) => name),
        survivorRefresh,
        distinctAllocationOne,
      ],
      measured: conservationFreedomStates.filter(
        (state) => state !== survivorRefresh && state !== distinctAllocationOne,
      ),
      constructed: [
        ...weightedFacadeStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (sample: WeightedFacadeHistory): WeightedFacadeHistory => ({
              ...sample,
              operator: state.operator,
              kind: state.kind,
              readsFacade: state.readsFacade,
              having: state.having,
            }),
          })),
        ),
        {
          name: `survivor refresh/plain/record`,
          enters: [`plain/record/reads=true/having=false`, survivorRefresh],
          build: (sample: WeightedFacadeHistory): WeightedFacadeHistory => ({
            ...sample,
            operator: `plain`,
            kind: `record`,
            readsFacade: true,
            having: false,
          }),
        },
        {
          name: `DISTINCT function allocation one`,
          enters: [
            `distinct/reference/reads=true/having=false`,
            distinctAllocationOne,
          ],
          build: (sample: WeightedFacadeHistory): WeightedFacadeHistory => ({
            ...sample,
            operator: `distinct`,
            kind: `reference`,
            readsFacade: true,
            having: false,
          }),
        },
        // One surviving source occurrence bounds DISTINCT scalar output to one
        // value, though two meanings are each permitted after partial retirement.
        {
          name: `one survivor/distinct/scalar`,
          enters: [`distinct/scalar/reads=true/having=false`],
          build: (sample: WeightedFacadeHistory): WeightedFacadeHistory => ({
            ...sample,
            operator: `distinct`,
            kind: `scalar`,
            readsFacade: true,
            having: false,
            support: 2,
          }),
        },
      ],
      fixed: [
        {
          name: `changed facade contents cannot rewrite a weighted retirement`,
          history: {
            operator: `plain`,
            kind: `record`,
            readsFacade: true,
            having: false,
            initial: 1,
            added: 1,
            removed: 1,
            support: 2,
          },
        },
        {
          name: `DISTINCT scalar cardinality stays within surviving support`,
          history: {
            operator: `distinct`,
            kind: `scalar`,
            readsFacade: true,
            having: false,
            initial: 1,
            added: 1,
            removed: 1,
            support: 2,
          },
        },
        {
          name: `DISTINCT function cardinality stays within source support`,
          history: {
            operator: `distinct`,
            kind: `reference`,
            readsFacade: true,
            having: false,
            initial: 1,
            added: 1,
            removed: 1,
            support: 2,
          },
        },
      ],
    },
    resolve: (history) => ({
      ...history,
      removed: Math.min(history.removed, history.added),
    }),
    reached: (history, trace) =>
      conservationReach(
        trace,
        `partial support retirement`,
        history.operator === `distinct` && history.kind === `reference`
          ? `initial`
          : undefined,
      ),
    model: weightedFacadeModel,
    async driver(history, observe) {
      const parents = createControlledCollection(`weighted-facade-parent`, [
        { id: 1 },
      ])
      const childRows = Array.from(
        { length: history.initial + history.added },
        (_, id) => ({ id: 10 + id, parentId: 1 }),
      )
      const children = createControlledCollection(
        `weighted-facade-child`,
        childRows.slice(0, history.initial),
      )
      const source = createLiveQueryCollection((q) =>
        q.from({ parent: parents.collection }).select(({ parent }) => ({
          id: parent.id,
          children: include(
            q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.parentId, parent.id)),
          ),
        })),
      )
      let primaryFailure: unknown = noPrimaryFailure
      try {
        await source.preload()
        const published = source.toArray[0]!
        const facade = published.children
        const graph = new D2()
        type PublishedInput = typeof published & Record<string, unknown>
        const input = graph.newInput<[number, PublishedInput]>()
        const base = new Query().from({ row: source }).fn.select(({ row }) => {
          const count =
            (history.readsFacade
              ? readChildren(row.children, `collection`).rows.length
              : history.initial) +
            row.id -
            1
          if (history.kind === `record`) return { count }
          if (history.kind === `scalar`) return count
          if (history.kind === `null`) return null
          return () => count
        })
        const filtered = history.having
          ? base.fn.having(({ $selected }) => {
              if ($selected === null) return true
              const count =
                typeof $selected === `function`
                  ? $selected()
                  : typeof $selected === `number`
                    ? $selected
                    : $selected.count
              return count !== history.initial
            })
          : base
        const query =
          history.operator === `distinct`
            ? filtered.distinct()
            : history.operator === `selected-order`
              ? filtered.orderBy(({ row }) => row.id).limit(1)
              : filtered
        const compiled = compileQuery(
          getQueryIR(query),
          { row: input },
          { [source.id]: source },
          {},
          {},
          new Set(),
          {},
          () => {},
        )
        const output = createConservationRecorder(`count`)
        compiled.pipeline.pipe(
          observeOutput((message) => {
            for (const [[, [selected]], weight] of message.getInner())
              output.record(selected, weight)
          }),
        )
        graph.finalize()
        let activeRow = published as PublishedInput
        const replacement = { ...published, id: 2 }
        const send = (weight: number) =>
          input.sendData([[[1, activeRow], weight]])
        const drain = (
          checkpoint: (typeof weightedFacadeCuts)[number],
          action: () => void,
        ) => {
          let error: string | null = null
          try {
            action()
            graph.run()
          } catch (failure) {
            error = failure instanceof Error ? failure.message : String(failure)
          }
          observe(checkpoint, {
            error,
            deltas: output.drain(),
            functions: output.functions(),
          })
          return error === null
        }
        if (!drain(`initial`, () => send(history.support))) return
        if (
          !drain(`child growth`, () => {
            for (const child of childRows.slice(history.initial))
              children.write(`insert`, child)
          })
        )
          return
        const currentFacade = source.toArray[0]?.children
        const view = readChildren(currentFacade, `collection`)
        observe(`changed weighted facade`, {
          same: currentFacade === facade,
          valid: view.valid,
          ready: view.ready,
          count: view.rows.length,
        })
        if (
          currentFacade === facade &&
          view.valid &&
          view.ready &&
          view.rows.length === history.initial + history.added
        )
          observe(`reach`, weightedFacadeState(history))
        if (!drain(`partial support retirement`, () => send(-1))) return
        if (
          !drain(`same-key replacement`, () => {
            input.sendData([
              [[1, replacement], history.support - 1],
              [[1, published as PublishedInput], 1 - history.support],
            ])
            activeRow = replacement
          })
        )
          return
        if (!drain(`full support retirement`, () => send(1 - history.support)))
          return
        if (
          !drain(`support restoration`, () => {
            activeRow = published as PublishedInput
            send(history.support)
          })
        )
          return
        if (
          !drain(`child shrink`, () => {
            for (const child of childRows.slice(
              history.initial,
              history.initial + history.removed,
            ))
              children.write(`delete`, child)
          })
        )
          return
        if (!drain(`second support retirement`, () => send(-history.support)))
          return
        drain(`second support restoration`, () => send(history.support))
      } catch (failure) {
        primaryFailure = failure
        throw failure
      } finally {
        await cleanupAfterOracle(primaryFailure, [
          () => source.cleanup(),
          () => parents.collection.cleanup(),
          () => children.collection.cleanup(),
        ])
      }
    },
    check: checkWeightedFacade,
    calibrations: [
      {
        name: `rejects excess DISTINCT scalar output after partial retirement`,
        law: weightedFacadeLaw,
        history: {
          fixed: `DISTINCT scalar cardinality stays within surviving support`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `partial support retirement`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as object),
                    deltas: [{ value: 2, weight: 1 }],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects excess DISTINCT functions for positive source support`,
        law: weightedFacadeLaw,
        history: {
          fixed: `DISTINCT function cardinality stays within source support`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `initial`
              ? {
                  ...entry,
                  value: {
                    error: null,
                    deltas: [0, 1, 2].map((reference) => ({
                      value: { reference, count: 1 },
                      weight: 1,
                    })),
                    functions: [0, 1, 2].map((reference) => ({
                      reference,
                      value: 1,
                    })),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects losing one partial retraction`,
        law: weightedFacadeLaw,
        history: { constructed: `plain/scalar/reads=false/having=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `partial support retirement`
              ? { ...entry, value: { ...(entry.value as object), deltas: [] } }
              : entry,
          ),
      },
      // The calibrations below bind generated bases. `grown` is the facade
      // count after child growth, the meaning a fresh entry reads; `initial`
      // is the meaning captured before it. Added children make them differ.
      {
        name: `rejects repeated DISTINCT support for the same function`,
        law: weightedFacadeLaw,
        difference: `repeated support for one DISTINCT selected value`,
        history: { constructed: `DISTINCT function allocation one` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editCut(trace, `initial`, (cut) => ({
            ...cut,
            deltas: [{ value: cut.deltas[0]!.value, weight: 2 }],
          })),
      },
      {
        name: `rejects more DISTINCT functions than positive source support`,
        law: weightedFacadeLaw,
        difference: `wrong known result multiplicity`,
        history: {
          constructed: `distinct/reference/reads=true/having=false/0`,
        },
        corrupt: (trace: ReadonlyArray<Observation>, history) => {
          const first = freshReference(trace)
          const excess = Array.from(
            { length: history.support + 1 },
            (_, index) => first + index,
          )
          return editCut(trace, `initial`, (cut) => ({
            ...cut,
            deltas: excess.map((reference) => ({
              value: { reference, count: history.initial },
              weight: 1,
            })),
            functions: excess.map((reference) => ({
              reference,
              value: history.initial,
            })),
          }))
        },
      },
      {
        name: `rejects two DISTINCT scalar meanings from one surviving input`,
        law: weightedFacadeLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `one survivor/distinct/scalar` },
        corrupt: (trace: ReadonlyArray<Observation>, history) =>
          editCut(trace, `partial support retirement`, (cut) => ({
            ...cut,
            deltas: [{ value: history.initial + history.added, weight: 1 }],
          })),
      },
      {
        name: `rejects a weighted negative with a newly read meaning`,
        law: weightedFacadeLaw,
        difference: `unmatched exact retirement`,
        history: { constructed: `plain/record/reads=true/having=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>, history) =>
          editCut(trace, `partial support retirement`, (cut) => ({
            ...cut,
            deltas: [
              { value: { count: history.initial + history.added }, weight: -1 },
            ],
          })),
      },
      {
        name: `rejects lost plain weighted multiplicity`,
        law: weightedFacadeLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `plain/record/reads=true/having=false/1` },
        corrupt: (trace: ReadonlyArray<Observation>, history) =>
          editCut(trace, `partial support retirement`, (cut) => ({
            ...cut,
            deltas: [{ value: { count: history.initial }, weight: -2 }],
          })),
      },
      {
        name: `rejects support remaining after full weighted retirement`,
        law: weightedFacadeLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `plain/record/reads=true/having=false/2` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editCut(trace, `full support retirement`, (cut) => ({
            ...cut,
            deltas: [],
          })),
      },
      {
        name: `rejects stale weighted values at fresh entry`,
        law: weightedFacadeLaw,
        difference: `wrong current selected meaning`,
        history: { constructed: `plain/record/reads=true/having=false/3` },
        corrupt: (trace: ReadonlyArray<Observation>, history) =>
          editCut(trace, `support restoration`, (cut) => ({
            ...cut,
            deltas: [
              { value: { count: history.initial }, weight: history.support },
            ],
          })),
      },
      {
        name: `rejects a child-only output dependency`,
        law: weightedFacadeLaw,
        difference: `wrong current selected meaning`,
        history: { constructed: `plain/record/reads=true/having=false/4` },
        corrupt: (trace: ReadonlyArray<Observation>, history) =>
          editCut(trace, `child growth`, (cut) => ({
            ...cut,
            deltas: [
              { value: { count: history.initial }, weight: -history.support },
              {
                value: { count: history.initial + history.added },
                weight: history.support,
              },
            ],
          })),
      },
      // The replacement keeps every earlier obligation, including the meaning,
      // so only the child-only guard can reject the new function.
      {
        name: `rejects same-meaning child-only function refresh at its own guard`,
        law: weightedFacadeLaw,
        difference: `hidden child-only dependency`,
        history: {
          constructed: `distinct/reference/reads=true/having=false/1`,
        },
        corrupt: (trace: ReadonlyArray<Observation>, history) => {
          const replacement = freshReference(trace)
          return editCut(trace, `child growth`, (cut) => ({
            ...cut,
            deltas: [
              ...liveFunctions(trace, weightedFacadeCuts, `child growth`).map(
                ({ value, weight }) => ({ value, weight: -weight }),
              ),
              ...cut.deltas,
              {
                value: { reference: replacement, count: history.initial },
                weight: 1,
              },
            ],
            functions: [
              ...(cut.functions ?? []),
              { reference: replacement, value: history.initial },
            ],
          }))
        },
      },
      {
        name: `requires the changed facade premise`,
        law: weightedFacadeLaw,
        history: { constructed: `plain/record/reads=true/having=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            ({ checkpoint }) => checkpoint !== `changed weighted facade`,
          ),
      },
      {
        name: `requires the receiving reach`,
        law: weightedFacadeLaw,
        difference: `The changed public facade did not reach this input path.`,
        history: { constructed: `plain/record/reads=true/having=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      },
    ],
  })

  // Functional predicates cannot retract selected support that was never
  // inserted. A partial input retirement may preserve or refresh survivors;
  // source-truth bounds, empty retirement and fresh-entry truth still apply.
  // A child-only facade write is not a new parent dependency.
  const predicateIntervalModes = [`where`, `having`, `grouped having`] as const
  const predicateIntervalOperators = [`plain`, `distinct`, `ordered`] as const
  const predicateIntervalStates = predicateIntervalModes.flatMap((mode) =>
    predicateIntervalOperators.flatMap((operator) =>
      [false, true].map((initialVisible) => ({
        mode,
        operator,
        initialVisible,
        name: `${mode}/${operator}/initial-visible=${initialVisible}`,
      })),
    ),
  )
  oracleProperty({
    id: `includes-functional-projection.predicate-interval`,
    law: {
      statement: predicateIntervalLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, published Collection reads add no hidden child dependency and weighted relations retract the same contribution (Normative law 2). docs/guides/live-queries.md exposes functional WHERE/HAVING and ordinary DISTINCT/limit semantics.`,
      limits: `Exported compiler over one genuine published facade, raw support two through four, three support intervals, WHERE/non-grouped HAVING/grouped HAVING, and plain/DISTINCT/ordered receivers. Observations compare signed selected-id multiplicity after graph drains and the actual facade's change; arbitrary predicate side effects, provider timing and framework scheduling are outside this grammar.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/group-by.ts#processGroupBy`,
    ],
    histories: {
      arbitrary: fc.record({
        mode: fc.constantFrom(...predicateIntervalModes),
        operator: fc.constantFrom(...predicateIntervalOperators),
        initialVisible: fc.boolean(),
        support: fc.integer({ min: 2, max: 4 }),
        initial: fc.integer({ min: 1, max: 3 }),
        added: fc.integer({ min: 1, max: 3 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // The compiler judges a surviving predicate decision again at partial
      // retirement. The actual Effect owner reaches survivor preservation.
      states: [
        ...predicateIntervalStates.map(({ name }) => name),
        survivorRefresh,
      ],
      measured: conservationFreedomStates.filter(
        (state) => state !== survivorRefresh,
      ),
      constructed: [
        ...predicateIntervalStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (
              sample: PredicateIntervalHistory,
            ): PredicateIntervalHistory => ({
              ...sample,
              mode: state.mode,
              operator: state.operator,
              initialVisible: state.initialVisible,
            }),
          })),
        ),
        {
          name: `survivor refresh/where/plain`,
          enters: [`where/plain/initial-visible=false`, survivorRefresh],
          build: (
            sample: PredicateIntervalHistory,
          ): PredicateIntervalHistory => ({
            ...sample,
            mode: `where`,
            operator: `plain`,
            initialVisible: false,
          }),
        },
      ],
      fixed: [
        {
          name: `an initially rejected predicate cannot emit an unmatched negative`,
          history: {
            mode: `where`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
        {
          name: `non-grouped HAVING retires its accepted contribution`,
          history: {
            mode: `having`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
        {
          name: `grouped HAVING retires its accepted contribution`,
          history: {
            mode: `grouped having`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
      ],
    },
    resolve: (history) => history,
    reached: (_history, trace) =>
      conservationReach(trace, `predicate partial retirement`),
    model: predicateIntervalModel,
    async driver(history, observe) {
      const parents = createControlledCollection(`predicate-interval-parent`, [
        { id: 1 },
      ])
      const childRows = Array.from(
        { length: history.initial + history.added },
        (_, id) => ({ id: 10 + id, parentId: 1 }),
      )
      const children = createControlledCollection(
        `predicate-interval-child`,
        childRows.slice(0, history.initial),
      )
      const source = createLiveQueryCollection((q) =>
        q.from({ parent: parents.collection }).select(({ parent }) => ({
          id: parent.id,
          children: include(
            q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.parentId, parent.id)),
          ),
        })),
      )
      let primaryFailure: unknown = noPrimaryFailure
      try {
        await source.preload()
        const published = source.toArray[0]!
        const facade = published.children
        type PublishedInput = typeof published & Record<string, unknown>
        const graph = new D2()
        const input = graph.newInput<[number, PublishedInput]>()
        const accepts = (value: typeof facade) =>
          readChildren(value, `collection`).rows.length > history.initial !==
          history.initialVisible
        const base = new Query().from({ row: source })
        const filtered =
          history.mode === `where`
            ? base.fn
                .where(({ row }) => accepts(row.children))
                .select(({ row }) => ({ id: row.id }))
            : history.mode === `having`
              ? base
                  .select(({ row }) => ({ id: row.id }))
                  .fn.having(({ row }) => accepts(row.children))
              : base
                  .groupBy(groupKeys(({ row }) => [row.id, row.children]))
                  .select(({ row }) => ({ id: row.id, children: row.children }))
                  .fn.having(({ $selected }) => accepts($selected.children))
        const query =
          history.operator === `plain`
            ? filtered
            : history.operator === `distinct`
              ? filtered.distinct()
              : filtered.orderBy(({ $selected }) => $selected.id).limit(1)
        const compiled = compileQuery(
          getQueryIR(query),
          { row: input },
          { [source.id]: source },
          {},
          {},
          new Set(),
          {},
          () => {},
        )
        const received: Array<{ value: unknown; weight: number }> = []
        compiled.pipeline.pipe(
          observeOutput((message) => {
            for (const [[, [selected]], weight] of message.getInner())
              received.push({ value: selected.id, weight })
          }),
        )
        graph.finalize()
        const send = (weight: number) =>
          input.sendData([[[1, published as PublishedInput], weight]])
        const drain = (
          checkpoint: (typeof predicateIntervalCuts)[number],
          action: () => void,
        ) => {
          let error: string | null = null
          try {
            action()
            graph.run()
          } catch (failure) {
            if (
              failure instanceof Error &&
              failure.message ===
                `oracle-gaps: the copy's call budget ran out (a loop that never ends)`
            )
              throw failure
            error = failure instanceof Error ? failure.message : String(failure)
          }
          observe(checkpoint, {
            error,
            deltas: received.splice(0),
          })
          return error === null
        }
        if (!drain(`initial predicate`, () => send(history.support))) return
        if (
          !drain(`predicate child growth`, () => {
            for (const child of childRows.slice(history.initial))
              children.write(`insert`, child)
          })
        )
          return
        const current = source.toArray[0]?.children
        const view = readChildren(current, `collection`)
        observe(`predicate changed facade`, {
          same: current === facade,
          valid: view.valid,
          ready: view.ready,
          count: view.rows.length,
        })
        if (
          current === facade &&
          view.valid &&
          view.ready &&
          view.rows.length === history.initial + history.added
        )
          observe(`reach`, predicateIntervalState(history))
        if (!drain(`predicate partial retirement`, () => send(-1))) return
        if (
          !drain(`predicate full retirement`, () => send(1 - history.support))
        )
          return
        if (!drain(`predicate reentry`, () => send(history.support))) return
        if (
          !drain(`predicate child shrink`, () => {
            for (const child of childRows.slice(history.initial))
              children.write(`delete`, child)
          })
        )
          return
        if (!drain(`predicate second retirement`, () => send(-history.support)))
          return
        drain(`predicate second reentry`, () => send(history.support))
      } catch (failure) {
        primaryFailure = failure
        throw failure
      } finally {
        await cleanupAfterOracle(primaryFailure, [
          () => source.cleanup(),
          () => parents.collection.cleanup(),
          () => children.collection.cleanup(),
        ])
      }
    },
    check: checkPredicateInterval,
    calibrations: [
      {
        name: `rejects an unmatched predicate retirement`,
        law: predicateIntervalLaw,
        difference: `unmatched exact retirement`,
        history: { constructed: `where/plain/initial-visible=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `predicate partial retirement`
              ? {
                  ...entry,
                  value: { error: null, deltas: [{ value: 1, weight: -1 }] },
                }
              : entry,
          ),
      },
      {
        name: `rejects support remaining after full predicate retirement`,
        law: predicateIntervalLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `where/plain/initial-visible=false/1` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editCut(trace, `predicate full retirement`, (cut) => ({
            ...cut,
            deltas: [...cut.deltas, { value: 1, weight: 1 }],
          })),
      },
      // Fresh entry judges current truth: growth made the rejected decision
      // accept, so reentry owes the accepted contribution.
      {
        name: `rejects stale predicate decisions at fresh entry`,
        law: predicateIntervalLaw,
        difference: `wrong known result multiplicity`,
        history: { constructed: `where/plain/initial-visible=false/2` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editCut(trace, `predicate reentry`, (cut) => ({
            ...cut,
            deltas: [],
          })),
      },
    ],
  })
}
