/**
 * Public map, concat and join factories admit valid streams into their source
 * D2 graph. This owner checks construction through pipe, the returned builder's
 * graph, and the numeric IDs exposed when the graph receives its operators.
 *
 * ```ts
 * left.pipe(map(value => value)) // → a builder on left.graph
 * left.pipe(concat(right))       // → a builder on left.graph, when graphs match
 * left.pipe(join(right))         // → a builder on left.graph, when graphs match
 * graph.addOperator(operator)   // → operator.id is a number
 * ```
 * A weighted-output oracle cannot distinguish a missing operator ID, and a
 * factory that throws before returning can bypass its output checkpoint. These
 * are construction observations: no source rows need to flow to observe them.
 *
 * The exported PipedOperator/IStreamBuilder signatures promise a returned
 * builder. D2 factory examples place that builder on the input graph. Exported
 * Operator, UnaryOperator and BinaryOperator constructors expose id:number;
 * ID2.getNextOperatorId likewise returns number. This owner preserves those
 * pre-existing promises without fixing ID values, sequences or error wording.
 *
 * The model reads only the chosen source graph. A history makes one through
 * eight map/concat/join calls across two independent, unfinalized D2 graphs.
 * Each binary call uses two streams on the same graph. Constructed histories
 * prepend each factory kind to a generated tail, so factory coverage does not
 * depend on the random campaign drawing a particular kind. Every constructed
 * output carries its required state into the shared check, including fresh
 * constructed objects sampled inside generated campaigns.
 *
 * The real D2 subclass forwards every addOperator call and records only public
 * id types. The driver observes completion and the returned graph identity at
 * each pipe return, recording exceptions as data. Three checks judge those
 * observations independently; weighted relation semantics stay with the
 * incrementalization owner. This oracle does not promise registration counts,
 * numeric ID sequencing, finalization, scheduling, callback dispatch, or
 * cross-graph admission. Its domain is the same-graph construction path.
 */
import fc from 'fast-check'
import { D2 } from '../src/d2.js'
import { concat } from '../src/operators/concat.js'
import { join } from '../src/operators/join.js'
import { map } from '../src/operators/map.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import type { IStreamBuilder } from '../src/types.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'

type Factory = `map` | `concat` | `join`
type Action = { factory: Factory; graph: number }
type History = Array<Action>
type FactoryObservation = {
  completed: boolean
  graph?: number
  idTypes?: Array<string>
  error?: string
}
type ExpectedConstruction = { graph: number }

// The model does not inspect a production builder or reproduce factory wiring.
// Its only expected identity is the source graph selected by the history.
function expectedConstructions(history: History): Array<ExpectedConstruction> {
  return history.map(({ graph }) => ({ graph }))
}

const actionArbitrary = fc.record({
  factory: fc.constantFrom<Factory>(`map`, `concat`, `join`),
  graph: fc.integer({ min: 0, max: 1 }),
})
const historyArbitrary = fc.array(actionArbitrary, {
  minLength: 1,
  maxLength: 8,
})
const constructionStates = [`map admitted`, `concat admitted`, `join admitted`]
// Reach requirements belong to each constructed output, not only its named
// framework unit. Generated campaigns construct fresh history objects too.
const requiredConstructionStates = new WeakMap<History, ReadonlyArray<string>>()
const constructed = ([`map`, `concat`, `join`] as const).map((factory) => ({
  name: `${factory} before generated factories`,
  enters: [`${factory} admitted`],
  build: (base: History): History => {
    const history: History = [
      { factory, graph: base[0]!.graph },
      ...base.slice(0, 7),
    ]
    requiredConstructionStates.set(history, [`${factory} admitted`])
    return history
  },
}))

// Recording through public addOperator keeps the real graph and constructor
// path. No private queue, operator array or generated ID counter is inspected.
class RecordingD2 extends D2 {
  idTypes: Array<string> = []

  override addOperator(operator: Parameters<D2[`addOperator`]>[0]): void {
    this.idTypes.push(typeof operator.id)
    super.addOperator(operator)
  }
}

function construct(
  factory: Factory,
  left: IStreamBuilder<[number, number]>,
  right: IStreamBuilder<[number, number]>,
): IStreamBuilder<unknown> {
  switch (factory) {
    case `map`:
      return left.pipe(map((value) => value))
    case `concat`:
      return left.pipe(concat(right))
    case `join`:
      return left.pipe(join(right))
  }
}

function driveFactories(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const graphs = [new RecordingD2(), new RecordingD2()]
  for (const [step, action] of history.entries()) {
    const checkpoint = `after factory ${step}`
    try {
      const graph = graphs[action.graph]!
      const registrations = graph.idTypes.length
      const output = construct(
        action.factory,
        graph.newInput<[number, number]>(),
        graph.newInput<[number, number]>(),
      )
      observe(checkpoint, {
        completed: true,
        graph: graphs.findIndex((candidate) => candidate === output.graph),
        idTypes: graph.idTypes.slice(registrations),
      })
      observe(`reach`, `${action.factory} admitted`)
    } catch (error) {
      // A legal construction failure must reach the comparison, rather than
      // escape as a native error before the oracle records an observation.
      observe(checkpoint, { completed: false, error: String(error) })
    }
  }
}

type Judgment = `admission` | `graph` | `ids`
function checkFactories(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: Array<ExpectedConstruction>,
  judgment: Judgment,
): Verdict {
  const checkpoints = trace.filter(({ checkpoint }) => checkpoint !== `reach`)
  const missing = differs(
    `construction checkpoints`,
    `factory observation completeness`,
    checkpoints.map(({ checkpoint }) => checkpoint),
    history.map((_, step) => `after factory ${step}`),
  )
  if (missing) return missing
  for (const [step, { checkpoint, value }] of checkpoints.entries()) {
    const actual = value as FactoryObservation
    const mismatch =
      judgment === `admission`
        ? differs(checkpoint, `valid factory admission`, actual.completed, true)
        : judgment === `graph`
          ? differs(
              checkpoint,
              `factory source graph`,
              actual.graph,
              expected[step]!.graph,
            )
          : differs(
              checkpoint,
              `registered numeric operator IDs`,
              actual.idTypes !== undefined &&
                actual.idTypes.every((type) => type === `number`),
              true,
            )
    if (mismatch) return mismatch
  }
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  for (const state of requiredConstructionStates.get(history) ?? []) {
    const missingReach = differs(
      `constructed states`,
      `constructed factory reach`,
      reached.has(state),
      true,
    )
    if (missingReach) return missingReach
  }
  return pass
}

const requiredReachCalibration = {
  name: `rejects a constructed output missing required reach`,
  law: `constructed factory reach`,
  history: { constructed: `map before generated factories` },
  corrupt: (trace: ReadonlyArray<Observation>) =>
    trace.filter(
      (entry) => entry.checkpoint !== `reach` || entry.value !== `map admitted`,
    ),
}

const campaign = {
  histories: {
    arbitrary: historyArbitrary,
    runs: 100,
    fixedSeeds: [409034],
    states: constructionStates,
    constructed,
  },
  model: expectedConstructions,
  driver: driveFactories,
}

oracleProperty({
  ...campaign,
  id: `ivm.factory-admission`,
  law: {
    statement: `Every same-graph map, concat and join construction returns without throwing.`,
    authority: `Public PipedOperator/IStreamBuilder signatures; packages/db-ivm/README.md graph construction and existing operator examples.`,
    limits: `One through eight unfinalized same-graph factory calls over two D2 instances; cross-graph admission and finalized graph calls are outside the domain.`,
  },
  owns: [
    `src/operators/map.ts#map`,
    `src/operators/concat.ts#concat`,
    `src/operators/join.ts#join`,
    `src/unary-operator.ts#unaryOperator`,
    `src/unary-operator.ts#binaryOperator`,
  ],
  check: (history, trace, expected) =>
    checkFactories(history, trace, expected, `admission`),
  calibrations: [
    requiredReachCalibration,
    {
      name: `rejects a valid factory that throws`,
      law: `valid factory admission`,
      history: { constructed: `concat before generated factories` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `after factory 0`
            ? { ...entry, value: { completed: false, error: `factory failed` } }
            : entry,
        ),
    },
  ],
})

oracleProperty({
  ...campaign,
  id: `ivm.factory-source-graph`,
  law: {
    statement: `Every admitted map, concat and join factory returns a builder on its source graph.`,
    authority: `Public IStreamBuilder.graph and packages/db-ivm/README.md single-graph construction examples; existing map/concat/join factory promises.`,
    limits: `Same-graph construction only; no weighted output, finalization, scheduling or callback dispatch observations.`,
  },
  owns: [
    `src/operators/map.ts#map`,
    `src/operators/concat.ts#concat`,
    `src/operators/join.ts#join`,
    `src/unary-operator.ts#unaryOperator`,
    `src/unary-operator.ts#binaryOperator`,
  ],
  check: (history, trace, expected) =>
    checkFactories(history, trace, expected, `graph`),
  calibrations: [
    requiredReachCalibration,
    {
      name: `rejects a builder on the other graph`,
      law: `factory source graph`,
      history: { constructed: `map before generated factories` },
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === `after factory 0`
            ? {
                ...entry,
                value: {
                  ...(entry.value as FactoryObservation),
                  graph: 1 - history[0]!.graph,
                },
              }
            : entry,
        ),
    },
  ],
})

oracleProperty({
  ...campaign,
  id: `ivm.factory-operator-id`,
  law: {
    statement: `Every operator registered by an admitted map, concat or join factory has a numeric ID.`,
    authority: `Exported Operator, UnaryOperator and BinaryOperator public id:number constructor declarations and ID2.getNextOperatorId:()=>number.`,
    limits: `Same-graph factory construction only. ID values, sequencing and registration counts are not prescribed.`,
  },
  owns: [
    `src/operators/map.ts#map`,
    `src/operators/concat.ts#concat`,
    `src/operators/join.ts#join`,
    `src/unary-operator.ts#unaryOperator`,
    `src/unary-operator.ts#binaryOperator`,
  ],
  check: (history, trace, expected) =>
    checkFactories(history, trace, expected, `ids`),
  calibrations: [
    requiredReachCalibration,
    {
      name: `rejects a missing numeric operator ID`,
      law: `registered numeric operator IDs`,
      history: { constructed: `join before generated factories` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `after factory 0`
            ? {
                ...entry,
                value: {
                  ...(entry.value as FactoryObservation),
                  idTypes: [`undefined`],
                },
              }
            : entry,
        ),
    },
  ],
})
