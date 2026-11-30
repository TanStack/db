import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'
import { D2 } from '../src/d2.js'
import { DifferenceStreamWriter, UnaryOperator } from '../src/graph.js'
import { MapOperator, OutputOperator } from '../src/operators/index.js'

// A host checkpoint comes after a complete operator. An interrupted graph
// keeps every queued message and can drain it exactly once on its next run.
const law = 'finalized operator checkpoints preserve queued graph work'
const pauseReachLaw = 'a constructed pause leaves work in its registered order'
const pauseStates = {
  forward: 'pending after pause',
  reverse: 'pending in an earlier registered operator after pause',
} as const
const pauseOrders = ['forward', 'reverse'] as const
type PauseHistory = {
  rows: Array<number>
  pauseAfter: number | null
  order: (typeof pauseOrders)[number]
}
const requiredPauseState = new WeakMap<PauseHistory, string>()

function reachedPause(
  order: (typeof pauseOrders)[number],
  trace: ReadonlyArray<{
    checkpoint: string
    value: unknown
  }>,
) {
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === 'first run' && (value as { pending: boolean }).pending,
  )
    ? [pauseStates[order]]
    : []
}

oracleProperty({
  id: 'ivm.graph-pause',
  law: {
    statement: law,
    authority:
      'Live-query ARCHITECTURE.md, Coherent publication and the yield during source reload replay.',
    limits:
      'A linear graph with two mapping operators and one output, with one input batch and one optional pause. Registration follows dataflow or reverses it.',
  },
  owns: ['src/d2.ts#D2.run'],
  histories: {
    arbitrary: fc.record({
      rows: fc.array(fc.integer({ min: -30, max: 30 }), {
        minLength: 1,
        maxLength: 5,
      }),
      pauseAfter: fc.constantFrom(1, 2, 3, null),
      order: fc.constantFrom(...pauseOrders),
    }),
    runs: 16,
    fixedSeeds: [20261124],
    states: Object.values(pauseStates),
    constructed: pauseOrders.map((order) => ({
      name: `interrupt the ${order}-registered chain before its output`,
      enters: [pauseStates[order]],
      build: (base: PauseHistory) => {
        const history = { ...base, order, pauseAfter: 1 as const }
        requiredPauseState.set(history, pauseStates[order])
        return history
      },
    })),
  },
  model: ({ rows, pauseAfter }) => {
    const expected = rows.map((value) => [(value + 1) * 2, 1])
    const beforeOutput = pauseAfter !== null && pauseAfter < 3
    return [
      { error: 'Graph not finalized' },
      { checks: 0, pending: false, messages: [] },
      {
        checks: pauseAfter ?? 3,
        pending: beforeOutput,
        messages: beforeOutput ? [] : [expected],
      },
      { checks: pauseAfter ?? 3, pending: false, messages: [expected] },
    ]
  },
  driver: ({ rows, pauseAfter, order }, observe) => {
    const graph = new D2()
    const input = graph.newInput<number>()
    const messages: Array<Array<[number, number]>> = []
    // Keep the same streams and operation order. Reversed registration means
    // a producer can leave work queued for an earlier registered operator.
    const first = new DifferenceStreamWriter<number>()
    const second = new DifferenceStreamWriter<number>()
    const steps = [
      new MapOperator(
        graph.getNextOperatorId(),
        input.connectReader(),
        first,
        (value) => value + 1,
      ),
      new MapOperator(
        graph.getNextOperatorId(),
        first.newReader(),
        second,
        (value) => value * 2,
      ),
      new OutputOperator(
        graph.getNextOperatorId(),
        second.newReader(),
        new DifferenceStreamWriter(),
        (message) => {
          messages.push([...message.getInner()])
        },
      ),
    ]
    let operatorVisits = 0
    const visit = () => {
      // A finite three-operator, single-batch graph must make progress.
      // Stop a stuck mutant even when it never asks the host for a pause.
      if (++operatorVisits > 128) throw new Error('graph made no progress')
    }
    for (const step of order === 'reverse' ? steps.reverse() : steps) {
      const hasWork = step.hasPendingWork.bind(step)
      const run = step.run.bind(step)
      step.hasPendingWork = () => {
        visit()
        return hasWork()
      }
      step.run = () => {
        visit()
        run()
      }
      graph.addOperator(step)
    }
    let checks = 0
    const pause = () => ++checks === pauseAfter
    const run = (checkpoint: string, shouldPause?: () => boolean) => {
      operatorVisits = 0
      try {
        graph.run(shouldPause)
        observe(checkpoint, {
          checks,
          pending: graph.pendingWork(),
          messages: [...messages],
        })
      } catch (error) {
        observe(checkpoint, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    run('unfinalized', pause)
    graph.finalize()
    run('idle', pause)
    input.sendData(rows.map((value) => [value, 1]))
    run('first run', pause)
    run('resumed')
  },
  reached: ({ order }, trace) => reachedPause(order, trace),
  check: (history, trace, expected) => {
    const failed = trace.find(
      ({ checkpoint, value }) =>
        checkpoint !== 'unfinalized' && !!(value as { error?: string }).error,
    )
    if (failed)
      return violation(failed.checkpoint, JSON.stringify(failed.value), law)
    const required = requiredPauseState.get(history)
    if (required) {
      const missed = differs(
        'first run',
        pauseReachLaw,
        reachedPause(history.order, trace),
        [required],
      )
      if (missed) return missed
    }
    return (
      differs(
        'graph checkpoints',
        law,
        trace.map(({ value }) => value),
        expected,
      ) ?? pass
    )
  },
  calibrations: pauseOrders.map((order) => ({
    name: `an interrupted ${order}-registered construction loses its pending observation`,
    law: pauseReachLaw,
    history: {
      constructed: `interrupt the ${order}-registered chain before its output`,
    },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'first run'),
  })),
})

// A direct input can do work only on its own branch. In a connected graph,
// output must arrive even when registration puts the receiver first.
const drainLaw = 'graph drains process exactly the operators that receive work'

class CountingOperator extends UnaryOperator<number> {
  calls = 0

  run(): void {
    this.calls++
    for (const message of this.inputMessages()) this.output.sendData(message)
  }
}

oracleProperty({
  id: 'ivm.graph-drain-work',
  law: {
    statement: drainLaw,
    authority:
      'D2 operator work contract and live-query ARCHITECTURE.md, Coherent publication.',
    limits: '65 disconnected branches or a single reversed-registration pair.',
  },
  owns: ['src/d2.ts#D2.run'],
  histories: {
    enumerated: [
      ...[0, 32, 64].map((active) => ({
        layout: 'disconnected' as const,
        active,
      })),
      { layout: 'reversed' as const },
    ],
  },
  model: (history) => {
    if (history.layout === 'reversed') {
      return [{ calls: [1, 1], messages: [[[3, 1]]] }]
    }
    const first = history.active
    const second = (first + 1) % 65
    const indices = Array.from({ length: 65 }, (_, i) => i)
    return [
      { calls: indices.map((i) => Number(i === first)), messages: [[[7, 1]]] },
      {
        calls: indices.map((i) => Number(i === first || i === second)),
        messages: [[[9, 1]]],
      },
    ]
  },
  driver: (history, observe) => {
    const graph = new D2()
    const operator = (
      input: ConstructorParameters<typeof CountingOperator>[1],
      writer: DifferenceStreamWriter<number>,
    ) => {
      const op = new CountingOperator(graph.getNextOperatorId(), input, writer)
      graph.addOperator(op)
      return op
    }
    if (history.layout === 'reversed') {
      const input = graph.newInput<number>()
      const middle = new DifferenceStreamWriter<number>()
      const output = new DifferenceStreamWriter<number>()
      const receiver = output.newReader()
      const downstream = operator(middle.newReader(), output)
      const upstream = operator(input.connectReader(), middle)
      graph.finalize()
      input.sendData([[3, 1]])
      graph.run()
      observe('drained', {
        calls: [upstream.calls, downstream.calls],
        messages: receiver.drain().map((message) => message.getInner()),
      })
      return
    }
    const branches = Array.from({ length: 65 }, () => {
      const input = graph.newInput<number>()
      const output = new DifferenceStreamWriter<number>()
      const op = operator(input.connectReader(), output)
      return { input, receiver: output.newReader(), op }
    })
    graph.finalize()
    for (const [index, value] of [
      [history.active, 7],
      [(history.active + 1) % branches.length, 9],
    ] as const) {
      const { input, receiver } = branches[index]!
      input.sendData([[value, 1]])
      graph.run()
      observe('drained', {
        calls: branches.map(({ op }) => op.calls),
        messages: receiver.drain().map((message) => message.getInner()),
      })
    }
  },
  check: (_history, trace, expected) =>
    differs(
      'completed drains',
      drainLaw,
      trace.map(({ value }) => value),
      expected,
    ) ?? pass,
})
