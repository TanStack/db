/**
 * Public map, concat and join factories admit valid streams into their source
 * D2 graph. This owner checks construction through pipe, the returned builder's
 * graph, and the numeric IDs exposed when the graph receives its operators.
 * Binary factories reject streams from different graphs.
 *
 * ```ts
 * left.pipe(map(value => value)) // → a builder on left.graph
 * left.pipe(concat(right))       // → a builder on left.graph, when graphs match
 * left.pipe(join(right))         // → a builder on left.graph, when graphs match
 * left.pipe(concat(otherGraphInput)) // → throws, when graphs differ
 * left.pipe(join(otherGraphInput))   // → throws, when graphs differ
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
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01: combining streams
 * from different graphs is a programming error and must throw; valid graph
 * operations must return without crashing.
 *
 * The model reads only the chosen source and peer graph identities. A history makes one through
 * eight map/concat/join calls across two independent, unfinalized D2 graphs.
 * Binary calls choose streams on the same or different graphs. Constructed
 * histories retain each valid factory prefix and add binary rejections between
 * valid neighbors, so factory coverage does not
 * depend on the random campaign drawing a particular kind. Every constructed
 * output carries its required state into the shared check, including fresh
 * constructed objects sampled inside generated campaigns.
 *
 * The real D2 subclass forwards every addOperator call and records only public
 * id types. The driver observes completion and the returned graph identity at
 * each pipe return, recording exceptions as data. Three checks judge those
 * observations independently; weighted relation semantics stay with the
 * incrementalization owner. This oracle does not promise registration counts,
 * numeric ID sequencing, finalization, scheduling, or callback dispatch. The
 * source-graph and ID judgments apply to valid same-graph calls. Rejected
 * calls promise an exception; partial registration and ID consumption are not
 * observed. Valid neighboring calls still follow the construction contract.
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
type Action = { factory: Factory; graph: number; peerGraph?: number }
type History = Array<Action>
type FactoryObservation = {
  completed: boolean
  graph?: number
  idTypes?: Array<string>
  error?: string
}
type ExpectedConstruction = { graph: number; admitted: boolean }

// The model does not inspect a production builder or reproduce factory wiring.
// Admission follows the graph-membership law; a valid return belongs to its
// source graph. Neither prediction reads a production builder or helper.
function expectedConstructions(history: History): Array<ExpectedConstruction> {
  return history.map(({ factory, graph, peerGraph }) => ({
    graph,
    admitted:
      factory === `map` || peerGraph === undefined || peerGraph === graph,
  }))
}

const originalActionArbitrary = fc.record({
  factory: fc.constantFrom<Factory>(`map`, `concat`, `join`),
  graph: fc.integer({ min: 0, max: 1 }),
})
// Keep every original same-graph action and add explicit binary peer choices.
// Omitting peerGraph retains the original source-graph interpretation.
const actionArbitrary = fc.oneof(
  originalActionArbitrary,
  fc.record({
    factory: fc.constantFrom<`concat` | `join`>(`concat`, `join`),
    graph: fc.integer({ min: 0, max: 1 }),
    peerGraph: fc.integer({ min: 0, max: 1 }),
  }),
)
const historyArbitrary = fc.array(actionArbitrary, {
  minLength: 1,
  maxLength: 8,
})
const constructionStates = [
  `map admitted`,
  `concat admitted`,
  `join admitted`,
  `concat rejected other graph`,
  `join rejected other graph`,
  `concat admitted after rejection`,
  `join admitted after rejection`,
]
// Reach requirements belong to each constructed output, not only its named
// framework unit. Generated campaigns construct fresh history objects too.
const requiredConstructionStates = new WeakMap<History, ReadonlyArray<string>>()
const constructed = [
  ...([`map`, `concat`, `join`] as const).map((factory) => ({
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
  })),
  ...([`concat`, `join`] as const).map((factory) => ({
    name: `${factory} rejects other graph between valid neighbors`,
    enters: [
      `${factory} admitted`,
      `${factory} rejected other graph`,
      `${factory} admitted after rejection`,
    ],
    build: (base: History): History => {
      const graph = base[0]!.graph
      const history: History = [
        { factory, graph },
        { factory, graph, peerGraph: 1 - graph },
        { factory, graph },
        ...base.slice(0, 5),
      ]
      requiredConstructionStates.set(history, [
        `${factory} admitted`,
        `${factory} rejected other graph`,
        `${factory} admitted after rejection`,
      ])
      return history
    },
  })),
]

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
  let previousRejection: Action | undefined
  for (const [step, action] of history.entries()) {
    const checkpoint = `after factory ${step}`
    try {
      const graph = graphs[action.graph]!
      const registrations = graph.idTypes.length
      const output = construct(
        action.factory,
        graph.newInput<[number, number]>(),
        graphs[action.peerGraph ?? action.graph]!.newInput<[number, number]>(),
      )
      observe(checkpoint, {
        completed: true,
        graph: graphs.findIndex((candidate) => candidate === output.graph),
        idTypes: graph.idTypes.slice(registrations),
      })
      observe(`reach`, `${action.factory} admitted`)
      if (
        previousRejection?.factory === action.factory &&
        previousRejection.graph === action.graph
      )
        observe(`reach`, `${action.factory} admitted after rejection`)
      previousRejection = undefined
    } catch (error) {
      // Both valid-call failures and expected invalid-call rejections reach
      // the same comparison. No model or comparison code runs in this catch.
      observe(checkpoint, { completed: false, error: String(error) })
      if (
        action.factory !== `map` &&
        action.peerGraph !== undefined &&
        action.peerGraph !== action.graph
      ) {
        observe(`reach`, `${action.factory} rejected other graph`)
        previousRejection = action
      } else {
        previousRejection = undefined
      }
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
    const model = expected[step]!
    // The graph and ID laws govern valid construction. The admission law
    // separately judges every invalid call; its errors carry no return fields.
    if (judgment !== `admission` && !model.admitted) continue
    const mismatch =
      judgment === `admission`
        ? differs(
            checkpoint,
            model.admitted
              ? `valid factory admission`
              : `cross-graph factory rejection`,
            actual.completed,
            model.admitted,
          )
        : judgment === `graph`
          ? differs(
              checkpoint,
              `factory source graph`,
              actual.graph,
              model.graph,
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

const rejectedReachCalibrations = ([`concat`, `join`] as const).flatMap(
  (factory) =>
    [`rejected other graph`, `admitted after rejection`].map((state) => ({
      name: `rejects a constructed ${factory} output missing ${state} reach`,
      law: `constructed factory reach`,
      history: {
        constructed: `${factory} rejects other graph between valid neighbors`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) =>
            entry.checkpoint !== `reach` ||
            entry.value !== `${factory} ${state}`,
        ),
    })),
)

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
    statement: `Every same-graph map, concat and join construction returns without throwing; concat and join calls combining different graphs throw.`,
    authority: `Public PipedOperator/IStreamBuilder signatures and existing construction examples; decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01: cross-graph concat/join is a programming error and throws, while valid operations must not crash.`,
    limits: `One through eight unfinalized factory calls over two D2 instances. Rejection error wording, registration counts and ID sequences are unspecified; partial registration and ID consumption are not observed. Finalized graph calls are outside the domain.`,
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
    ...rejectedReachCalibrations,
    ...([`concat`, `join`] as const).map((factory) => ({
      name: `rejects cross-graph ${factory} acceptance`,
      law: `cross-graph factory rejection`,
      history: {
        constructed: `${factory} rejects other graph between valid neighbors`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `after factory 1`
            ? {
                ...entry,
                value: {
                  ...(entry.value as FactoryObservation),
                  completed: true,
                },
              }
            : entry,
        ),
    })),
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
    ...rejectedReachCalibrations,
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
    ...rejectedReachCalibrations,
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
