import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { D2 } from '../src/d2.js'
import { DifferenceStreamWriter, UnaryOperator } from '../src/graph.js'
import { MultiSet } from '../src/multiset.js'
import {
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'
import type { Observation } from '../../db/tests/oracle-property.js'

/**
 * # Which operators does a D2 graph run execute?
 *
 * Law: `D2.run()` on a finalized graph executes an operator only while that
 * operator has queued input, and it returns only when no operator has queued
 * input. Each queued message reaches the end of its lane exactly once, in the
 * order it was sent. A run with no queued input executes no operator. That
 * last case is the empty drain that the live-query builder performs before it
 * checks its synchronous loaders (graph-turn.synchronous-progress).
 *
 * Authority: the D2 operator-work contract in the coverage map ("branches
 * without queued input perform no operator work"; "a connected
 * reversed-registration pair must drain in the same run"), stated by the
 * fixed D2 work tests on main, and the comment on `D2.run()` ("Continue until
 * a complete pass runs none").
 *
 * The model is a per-lane ledger. A lane is one input and either one
 * forwarding operator, or a connected pair whose downstream operator was
 * registered before its upstream one. In a run, every operator of a lane that
 * received input executes once: one execution reads every queued message, and
 * nothing else feeds that operator again in the same run. Every operator of an
 * idle lane executes zero times. The ledger knows nothing about D2's passes,
 * registration order, or `pendingWork()`.
 *
 * The history grammar chooses 1 to 70 lanes, so a run can hold more than 64
 * idle operators, each lane a single or reversed pair, and 1 to 5 runs. Each
 * run sends zero to two messages to each lane, so empty runs, idle lanes
 * beside active ones, and repeated input to one lane all occur. The
 * empty-run builder puts an empty run first, as the builder's first drain
 * can be.
 *
 * The production driver builds a real finalized D2 graph from the history,
 * sends each run's messages through the lane inputs, and calls `run()`. After
 * each run it records each operator's execution count for that run and each
 * lane's drained output. The comparison checks both against the ledger.
 *
 * Limits: forwarding operators only; no joins, fused operators, frontiers, or
 * operators that emit more than they read. No elapsed time is measured. An
 * unfinalized graph's rejection stays in the fixed D2 work tests.
 */

type LaneKind = 'single' | 'reversed pair'
type History = {
  lanes: Array<LaneKind>
  runs: Array<Array<Array<number>>>
}
type RunObservation = {
  executions: Array<Array<number>>
  outputs: Array<Array<number>>
}

const workLaw =
  'A finalized D2 run executes an operator only for queued input, drains every queued message through its lane exactly once in send order, and executes no operator when no input is queued.'

const states = [
  'empty run',
  'idle lanes beside input',
  'reversed pair drained in one run',
  'repeated input in one run',
] as const
type State = (typeof states)[number]

// A run lists each lane's messages by lane position. A missing position, or
// an empty list, is an idle lane; positions past the last lane are ignored.
// The flat record lets the framework shrink constructed histories.
const arbitrary: fc.Arbitrary<History> = fc.record({
  lanes: fc.array(fc.constantFrom<LaneKind>('single', 'reversed pair'), {
    minLength: 1,
    maxLength: 70,
  }),
  runs: fc.array(
    fc.array(fc.array(fc.integer({ min: -50, max: 50 }), { maxLength: 2 }), {
      maxLength: 70,
    }),
    { minLength: 1, maxLength: 5 },
  ),
})
const inputOf = (run: ReadonlyArray<Array<number>>, lane: number) =>
  run[lane] ?? []

// Each builder splices its state into a generated history and returns a
// fresh object, so the framework's history-to-builder map keeps them apart.
// The WeakMap carries each builder's obligation into generated runs.
const requiredState = new WeakMap<History, State>()
const constructions = states.flatMap((state) =>
  [0, 1, 2].map((index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: History): History {
      const lanes = [...sample.lanes]
      // Keep room for the spliced run within the grammar's five runs.
      const runs = sample.runs
        .slice(0, 4)
        .map((run) => run.map((input) => [...input]))
      const position = (index * 31) % lanes.length
      if (state === 'empty run') runs.unshift(lanes.map(() => []))
      if (state === 'idle lanes beside input') {
        if (lanes.length === 1) lanes.push('single')
        runs.push(lanes.map((_, lane) => (lane === position ? [index] : [])))
      }
      if (state === 'reversed pair drained in one run') {
        lanes[position] = 'reversed pair'
        runs.push(lanes.map((_, lane) => (lane === position ? [index] : [])))
      }
      if (state === 'repeated input in one run')
        runs.push(
          lanes.map((_, lane) =>
            lane === position ? [index + 1, -index - 1] : [],
          ),
        )
      const history = { lanes, runs }
      requiredState.set(history, state)
      return history
    },
  })),
)

class CountingOperator extends UnaryOperator<number> {
  executions = 0

  run(): void {
    this.executions++
    for (const message of this.inputMessages()) this.output.sendData(message)
  }
}

oracleProperty({
  id: 'ivm.d2-operator-work',
  law: {
    statement: workLaw,
    authority:
      'Coverage map, D2 operator work: branches without queued input perform no operator work, and a connected reversed-registration pair drains in the same run; the D2.run() comment in packages/db-ivm/src/d2.ts (continue until a complete pass runs none).',
    limits:
      'Forwarding unary operators in 1 to 70 single or reversed-pair lanes, 1 to 5 runs of 0 to 2 messages per lane. No joins, fused operators, frontiers, amplifying operators, elapsed time, or unfinalized graphs.',
  },
  owns: ['src/d2.ts#D2.run', 'src/d2.ts#D2.pendingWork'],
  histories: {
    arbitrary,
    runs: 40,
    fixedSeeds: [20261210],
    states,
    constructed: constructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredState.get(history),
  }),
  // The ledger: an operator of a lane that received input executes once in
  // that run, an operator of an idle lane executes zero times, and each lane
  // forwards its messages in send order.
  model: ({ lanes, runs }): Array<RunObservation> =>
    runs.map((run) => ({
      executions: lanes.map((kind, lane) =>
        Array<number>(kind === 'single' ? 1 : 2).fill(
          inputOf(run, lane).length > 0 ? 1 : 0,
        ),
      ),
      outputs: lanes.map((_, lane) => [...inputOf(run, lane)]),
    })),
  driver({ lanes, runs }, observe) {
    const graph = new D2()
    const built = lanes.map((kind) => {
      const output = new DifferenceStreamWriter<number>()
      const reader = output.newReader()
      if (kind === 'single') {
        const input = graph.newInput<number>()
        const operator = new CountingOperator(input.connectReader(), output)
        graph.addOperator(operator)
        return { input, reader, operators: [operator] }
      }
      // The downstream operator is registered first, so its input arrives
      // after D2 has passed it in the run's first pass.
      const middle = new DifferenceStreamWriter<number>()
      const downstream = new CountingOperator(middle.newReader(), output)
      graph.addOperator(downstream)
      const input = graph.newInput<number>()
      const upstream = new CountingOperator(input.connectReader(), middle)
      graph.addOperator(upstream)
      return { input, reader, operators: [upstream, downstream] }
    })
    graph.finalize()
    const reached = new Set<State>()
    for (const [index, run] of runs.entries()) {
      const before = built.map(({ operators }) =>
        operators.map((operator) => operator.executions),
      )
      const inputs = lanes.map((_, lane) => inputOf(run, lane))
      for (const [lane, input] of inputs.entries())
        for (const value of input)
          built[lane]!.input.sendData(new MultiSet([[value, 1]]))
      graph.run()
      const outputs = built.map(({ reader }) =>
        reader
          .drain()
          .flatMap((message) => message.getInner().map(([value]) => value)),
      )
      const executions = built.map(({ operators }, lane) =>
        operators.map(
          (operator, position) =>
            operator.executions - before[lane]![position]!,
        ),
      )
      observe(`run ${index}`, { executions, outputs })
      const active = inputs.filter((input) => input.length > 0).length
      if (active === 0) reached.add('empty run')
      if (active > 0 && active < inputs.length)
        reached.add('idle lanes beside input')
      if (
        inputs.some(
          (input, lane) =>
            input.length > 0 &&
            lanes[lane] === 'reversed pair' &&
            executions[lane]![1]! > 0,
        )
      )
        reached.add('reversed pair drained in one run')
      if (inputs.some((input) => input.length > 1))
        reached.add('repeated input in one run')
    }
    for (const state of reached) observe('reach', state)
  },
  check(history, trace, expected) {
    for (const [index, wanted] of expected.entries()) {
      const actual = trace.find(
        ({ checkpoint }) => checkpoint === `run ${index}`,
      )?.value as RunObservation | undefined
      if (!isDeepStrictEqual(actual?.executions, wanted.executions))
        return violation(
          `run ${index} executions`,
          'An operator executed without queued input, or queued input was not drained.',
          workLaw,
          { actual: actual?.executions, expected: wanted.executions },
        )
      if (!isDeepStrictEqual(actual?.outputs, wanted.outputs))
        return violation(
          `run ${index} outputs`,
          'A lane did not forward its queued messages exactly once in send order.',
          workLaw,
          { actual: actual?.outputs, expected: wanted.outputs },
        )
    }
    return !history.requiredState ||
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' && value === history.requiredState,
      )
      ? pass
      : violation(
          'reach',
          'The constructed history did not enter its selected state.',
          workLaw,
        )
  },
  calibrations: [
    {
      // The old unconditional loop ran every operator once per pass.
      name: 'rejects an idle operator execution',
      law: workLaw,
      history: { constructed: 'idle lanes beside input/0' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint.startsWith('run ')
            ? {
                ...entry,
                value: {
                  ...(entry.value as RunObservation),
                  executions: (entry.value as RunObservation).executions.map(
                    (lane) => lane.map(() => 1),
                  ),
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects a reversed pair that leaves its message queued',
      law: workLaw,
      history: { constructed: 'reversed pair drained in one run/0' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint.startsWith('run ')
            ? {
                ...entry,
                value: {
                  ...(entry.value as RunObservation),
                  outputs: (entry.value as RunObservation).outputs.map(
                    () => [],
                  ),
                },
              }
            : entry,
        ),
    },
    ...constructions.map(({ name, enters: [state] }) => ({
      name: `${name}: rejects missing reach`,
      law: workLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          ({ checkpoint, value }) => checkpoint !== 'reach' || value !== state,
        ),
    })),
  ],
})
