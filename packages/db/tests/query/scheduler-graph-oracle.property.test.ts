/**
 * This oracle owns `Scheduler`'s topological execution and work guarantees
 * (`src/scheduler.ts`) and live-query graph dependency coalescing
 * (`src/query/live/graph-scheduler.ts`).
 *
 * ```ts
 * scheduler.flush(ctx) // → every acyclic job runs once, after its queued deps, in O(V + E) work
 * scheduler.flush(cyclicCtx) // → throws unresolved-dependency error
 * withPublicationContext(write) // → later input reaches even a graph that ran earlier in this publication
 * source.commit(update) // → stacked diamond depth L evaluates O(L) nodes, never O(2^L)
 * ```
 *
 * Why does a reverse-ordered chain or stacked diamond blow up? A naive pass
 * loop that `shift()`s blocked jobs and re-pushes them onto the tail runs in
 * O(J^2) passes on a reverse-scheduled chain of depth J, and a transitive
 * dependency pull that unconditionally calls `dep.scheduleGraphRun()` without
 * checking whether `dep` is already queued or completed in the current context
 * traverses a stacked diamond of depth L in O(2^L) calls.
 *
 * For every generated acyclic job graph (forward chain, reverse chain, or
 * stacked diamond, with optional self-requeue reentry), `Scheduler.flush()`
 * runs every job after every dependency queued in that context and keeps total
 * `Map`/`Set` work linear in `V + E`. For every cyclic job graph, `flush()`
 * throws. For every live-query stacked diamond of depth L or chain of depth J,
 * a single source update publishes the exact independently modeled output row
 * while keeping total `Map`/`Set` scheduling work O(L) / O(J).
 *
 * Fresh graph input joins a queued turn. Once that turn takes its input,
 * later input requires another turn before publication finishes (law 9).
 *
 * Limits: tests synchronous in-memory jobs and eager single-row live-query
 * chains (J=12..40) and stacked diamonds (L=3..8).
 */
import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection, eq } from '../../src/query/index.js'
import { scheduleQueryGraphRun } from '../../src/query/live/graph-scheduler.js'
import {
  Scheduler,
  getActivePublicationContext,
  transactionScopedScheduler,
  withPublicationContext,
} from '../../src/scheduler.js'
import { createTransaction } from '../../src/transactions.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import type { Collection } from '../../src/collection/index.js'
import type { GraphDependency } from '../../src/query/live/graph-scheduler.js'
import type { ChangeMessage } from '../../src/types.js'

type SchedulerDagHistory = {
  topology:
    | `forward-chain`
    | `reverse-chain`
    | `diamond`
    | `cycle`
    | `cross-job-requeue`
    | `mid-run-dependent`
    | `throw-then-reflush`
  depth: number
  requeueRoot: boolean
}

type SchedulerDagObservation = {
  threw: boolean
  runOrder: Array<number>
  runCounts: Array<number>
  ops: number
}

const schedulerDagStates = [
  `forward-chain`,
  `reverse-chain`,
  `diamond`,
  `cycle`,
  `requeue-root`,
  `cross-job-requeue`,
  `mid-run-dependent`,
  `throw-then-reflush`,
] as const

function countMapSetOps<T>(fn: () => T): { result: T; ops: number } {
  let ops = 0
  const restore: Array<() => void> = []
  const wrap = (prototype: object, method: string) => {
    const original = Object.getOwnPropertyDescriptor(prototype, method)
    if (!original || typeof original.value !== `function`) return
    Object.defineProperty(prototype, method, {
      ...original,
      value: function (this: unknown, ...args: Array<unknown>) {
        ops++
        return Reflect.apply(original.value, this, args)
      },
    })
    restore.push(() => Object.defineProperty(prototype, method, original))
  }
  try {
    for (const m of [`has`, `get`, `set`, `delete`]) wrap(Map.prototype, m)
    for (const m of [`has`, `add`, `delete`]) wrap(Set.prototype, m)
    return { result: fn(), ops }
  } finally {
    for (const undo of restore) undo()
  }
}

function buildSchedulerDagEdges(history: SchedulerDagHistory): {
  nodeCount: number
  edges: Array<[from: number, to: number]>
  scheduleOrder: Array<number>
} {
  if (history.topology === `diamond`) {
    // Root 0; each level l in 0..depth-1 adds left (3l+1), right (3l+2), merge (3l+3).
    const nodeCount = 1 + 3 * history.depth
    const edges: Array<[number, number]> = []
    for (let l = 0; l < history.depth; l++) {
      const base = l === 0 ? 0 : 3 * l
      const left = 3 * l + 1
      const right = 3 * l + 2
      const merge = 3 * l + 3
      edges.push([base, left], [base, right], [left, merge], [right, merge])
    }
    const scheduleOrder = Array.from(
      { length: nodeCount },
      (_, i) => nodeCount - 1 - i,
    )
    return { nodeCount, edges, scheduleOrder }
  }
  const nodeCount = history.depth
  const edges: Array<[number, number]> = []
  for (let i = 0; i < nodeCount - 1; i++) edges.push([i, i + 1])
  if (history.topology === `cycle`) edges.push([nodeCount - 1, 0])
  const scheduleOrder =
    history.topology === `reverse-chain`
      ? Array.from({ length: nodeCount }, (_, i) => nodeCount - 1 - i)
      : Array.from({ length: nodeCount }, (_, i) => i)
  return { nodeCount, edges, scheduleOrder }
}

type LiveDagHistory = {
  topology: `diamond` | `chain`
  depth: number
  nextValue: number
}

type LiveDagObservation = {
  finalValue: number | undefined
  scheduleCalls: number
}

const liveDagStates = [`diamond`, `chain`] as const

describe(`scheduler topological and live-query DAG work`, () => {
  oracleProperty<
    SchedulerDagHistory,
    {
      shouldThrow: boolean
      nodeCount: number
      edges: Array<[number, number]>
      expectedRootRuns: number
      maxOps: number
    }
  >({
    id: `scheduler.topological-linear-work`,
    law: {
      statement: `For every acyclic job DAG regardless of schedule order, Scheduler.flush() runs each job once (or twice when self-requeued) after all queued dependencies in O(V + E) Map/Set operations, and throws on dependency cycles.`,
      authority: `AGENTS.md Algorithm Efficiency rule and src/scheduler.ts topological flush contract.`,
      limits: `Forward/reverse chains of depth 25..70, stacked diamonds of depth 8..20, and simple cycles.`,
    },
    owns: [`src/scheduler.ts`],
    histories: {
      arbitrary: fc.record({
        topology: fc.constantFrom(
          `forward-chain`,
          `reverse-chain`,
          `diamond`,
          `cycle`,
          `cross-job-requeue`,
          `mid-run-dependent`,
          `throw-then-reflush`,
        ),
        depth: fc.integer({ min: 25, max: 60 }),
        requeueRoot: fc.boolean(),
      }),
      runs: 50,
      fixedSeeds: [20261214],
      states: schedulerDagStates,
      constructed: [
        {
          name: `reverse-scheduled chain`,
          enters: [`reverse-chain`],
          build: (base) => ({
            ...base,
            topology: `reverse-chain`,
            depth: 50,
            requeueRoot: false,
          }),
        },
        {
          name: `forward chain with root requeue`,
          enters: [`forward-chain`, `requeue-root`],
          build: (base) => ({
            ...base,
            topology: `forward-chain`,
            depth: 30,
            requeueRoot: true,
          }),
        },
        {
          name: `reverse-scheduled stacked diamond`,
          enters: [`diamond`],
          build: (base) => ({
            ...base,
            topology: `diamond`,
            depth: 25,
            requeueRoot: false,
          }),
        },
        {
          name: `dependency cycle rejects`,
          enters: [`cycle`],
          build: (base) => ({
            ...base,
            topology: `cycle`,
            depth: 25,
            requeueRoot: false,
          }),
        },
        {
          name: `cross-job requeue blocks waiting dependent`,
          enters: [`cross-job-requeue`],
          build: (base) => ({
            ...base,
            topology: `cross-job-requeue`,
            depth: 25,
            requeueRoot: false,
          }),
        },
        {
          name: `mid-run dependent waits for dependency self-requeue`,
          enters: [`mid-run-dependent`],
          build: (base) => ({
            ...base,
            topology: `mid-run-dependent`,
            depth: 25,
            requeueRoot: false,
          }),
        },
        {
          name: `throwing prerequisite does not strand waiters on next flush`,
          enters: [`throw-then-reflush`],
          build: (base) => ({
            ...base,
            topology: `throw-then-reflush`,
            depth: 25,
            requeueRoot: false,
          }),
        },
      ],
    },
    model: (history) => {
      if (history.topology === `cross-job-requeue`) {
        // Nodes: 0=X (runs twice), 1=B, 2=A (waits on X -> runs after X2).
        return {
          shouldThrow: false,
          nodeCount: 3,
          edges: [[0, 2]],
          expectedRootRuns: 2,
          maxOps: 150,
        }
      }
      if (history.topology === `mid-run-dependent`) {
        // Nodes: 0=D (runs twice), 1=W (scheduled during D#1 with dep [0] -> runs after D#2).
        return {
          shouldThrow: false,
          nodeCount: 2,
          edges: [[0, 1]],
          expectedRootRuns: 2,
          maxOps: 150,
        }
      }
      if (history.topology === `throw-then-reflush`) {
        // Nodes: 0=X (throws on 1st flush), 1=A (waits on X -> drains on 2nd flush).
        return {
          shouldThrow: false,
          nodeCount: 2,
          edges: [[0, 1]],
          expectedRootRuns: 1,
          maxOps: 150,
        }
      }
      const { nodeCount, edges } = buildSchedulerDagEdges(history)
      return {
        shouldThrow: history.topology === `cycle`,
        nodeCount,
        edges,
        expectedRootRuns: history.requeueRoot ? 2 : 1,
        // Linear O(V + E) bound; O(J^2) re-queuing exceeds this by 3x-10x at J=50.
        maxOps: 18 * (nodeCount + edges.length) + 80,
      }
    },
    driver: (history, observe) => {
      observe(`reach`, history.topology)
      if (history.requeueRoot) observe(`reach`, `requeue-root`)
      const scheduler = new Scheduler()
      const contextId = Symbol(`dag`)

      if (history.topology === `cross-job-requeue`) {
        const runOrder: Array<number> = []
        const runCounts = [0, 0, 0]
        const runX = () => {
          runCounts[0]!++
          runOrder.push(0)
        }
        scheduler.schedule({
          contextId,
          jobId: 2,
          dependencies: [0],
          run: () => {
            runCounts[2]!++
            runOrder.push(2)
          },
        })
        scheduler.schedule({ contextId, jobId: 0, run: runX })
        scheduler.schedule({
          contextId,
          jobId: 1,
          run: () => {
            runCounts[1]!++
            runOrder.push(1)
            scheduler.schedule({ contextId, jobId: 0, run: runX })
          },
        })
        let threw = false
        const { ops } = countMapSetOps(() => {
          try {
            scheduler.flush(contextId)
          } catch {
            threw = true
          }
        })
        observe(`result`, {
          threw,
          runOrder,
          runCounts,
          ops,
        } satisfies SchedulerDagObservation)
        return
      }

      if (history.topology === `mid-run-dependent`) {
        const runOrder: Array<number> = []
        const runCounts = [0, 0]
        const runD = () => {
          runCounts[0]!++
          runOrder.push(0)
          if (runCounts[0] === 1) {
            scheduler.schedule({
              contextId,
              jobId: 1,
              dependencies: [0],
              run: () => {
                runCounts[1]!++
                runOrder.push(1)
              },
            })
            scheduler.schedule({ contextId, jobId: 0, run: runD })
          }
        }
        scheduler.schedule({ contextId, jobId: 0, run: runD })
        let threw = false
        const { ops } = countMapSetOps(() => {
          try {
            scheduler.flush(contextId)
          } catch {
            threw = true
          }
        })
        observe(`result`, {
          threw,
          runOrder,
          runCounts,
          ops,
        } satisfies SchedulerDagObservation)
        return
      }

      if (history.topology === `throw-then-reflush`) {
        const runOrder: Array<number> = []
        const runCounts = [0, 0]
        scheduler.schedule({
          contextId,
          jobId: 0,
          run: () => {
            runCounts[0]!++
            runOrder.push(0)
            throw new Error(`prerequisite failed`)
          },
        })
        scheduler.schedule({
          contextId,
          jobId: 1,
          dependencies: [0],
          run: () => {
            runCounts[1]!++
            runOrder.push(1)
          },
        })
        let secondFlushThrew = false
        const { ops } = countMapSetOps(() => {
          try {
            scheduler.flush(contextId)
          } catch {
            // Expected first-flush callback throw; next flush must drain waiter A.
          }
          try {
            scheduler.flush(contextId)
          } catch {
            secondFlushThrew = true
          }
        })
        observe(`result`, {
          threw: secondFlushThrew,
          runOrder,
          runCounts,
          ops,
        } satisfies SchedulerDagObservation)
        return
      }

      const { nodeCount, edges, scheduleOrder } =
        buildSchedulerDagEdges(history)
      const depsByNode: Array<Array<number>> = Array.from(
        { length: nodeCount },
        () => [],
      )
      for (const [from, to] of edges) depsByNode[to]!.push(from)

      const runOrder: Array<number> = []
      const runCounts = Array<number>(nodeCount).fill(0)

      const makeRun = (node: number): (() => void) => {
        const fn = () => {
          runCounts[node] = (runCounts[node] ?? 0) + 1
          runOrder.push(node)
          if (node === 0 && history.requeueRoot && runCounts[0] === 1) {
            scheduler.schedule({
              contextId,
              jobId: 0,
              dependencies: depsByNode[0],
              run: fn,
            })
          }
        }
        return fn
      }

      for (const node of scheduleOrder) {
        scheduler.schedule({
          contextId,
          jobId: node,
          dependencies: depsByNode[node],
          run: makeRun(node),
        })
      }

      let threw = false
      const { ops } = countMapSetOps(() => {
        try {
          scheduler.flush(contextId)
        } catch {
          threw = true
        }
      })

      observe(`result`, {
        threw,
        runOrder,
        runCounts,
        ops,
      } satisfies SchedulerDagObservation)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `scheduler topology`)
      }
      const actual = entry.value as SchedulerDagObservation
      if (actual.threw !== expected.shouldThrow) {
        return violation(
          `result.threw`,
          `expected threw=${String(expected.shouldThrow)}, got ${String(actual.threw)}`,
          `scheduler cycle detection`,
        )
      }
      if (!expected.shouldThrow) {
        for (let i = 0; i < expected.nodeCount; i++) {
          const want = i === 0 ? expected.expectedRootRuns : 1
          if (actual.runCounts[i] !== want) {
            return violation(
              `result.runCounts`,
              `node ${i} ran ${actual.runCounts[i]} times, expected ${want}`,
              `scheduler topology`,
            )
          }
        }
        const lastPosition = new Map<number, number>()
        actual.runOrder.forEach((node, pos) => lastPosition.set(node, pos))
        for (const [from, to] of expected.edges) {
          if ((lastPosition.get(from) ?? -1) >= (lastPosition.get(to) ?? -1)) {
            return violation(
              `result.order`,
              `dependency ${from} did not finish before dependent ${to}`,
              `scheduler topology`,
            )
          }
        }
        if (actual.ops > expected.maxOps) {
          return violation(
            `result.ops`,
            `expected at most ${expected.maxOps} Map/Set ops, observed ${actual.ops}`,
            `scheduler linear work`,
          )
        }
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects missing cycle error`,
        history: { constructed: `dependency cycle rejects` },
        law: `scheduler cycle detection`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SchedulerDagObservation),
                    threw: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects quadratic re-queuing work`,
        history: { constructed: `reverse-scheduled chain` },
        law: `scheduler linear work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SchedulerDagObservation),
                    ops: 100_000,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty<
    LiveDagHistory,
    { finalValue: number; maxScheduleCalls: number }
  >({
    id: `scheduler.live-query-dag-work`,
    law: {
      statement: `For every live-query stacked diamond of depth L and live-query chain of depth J, a single source update publishes the exact modeled value while calling Scheduler.schedule O(L) / O(J) times instead of O(2^L) or O(J^2).`,
      authority: `AGENTS.md Algorithm Efficiency rule and src/query/live/graph-scheduler.ts.`,
      limits: `Eager single-row live-query diamonds (depth 4..8) and chains (depth 10..24).`,
    },
    owns: [`src/scheduler.ts`, `src/query/live/graph-scheduler.ts`],
    histories: {
      arbitrary: fc.record({
        topology: fc.constantFrom(`diamond`, `chain`),
        depth: fc.integer({ min: 5, max: 9 }),
        nextValue: fc.integer({ min: 10, max: 99 }),
      }),
      runs: 20,
      fixedSeeds: [20261214],
      states: liveDagStates,
      constructed: [
        {
          name: `stacked live-query diamond`,
          enters: [`diamond`],
          build: (base) => ({ ...base, topology: `diamond`, depth: 7 }),
        },
        {
          name: `chained live queries`,
          enters: [`chain`],
          build: (base) => ({ ...base, topology: `chain`, depth: 9 }),
        },
      ],
    },
    model: (history) => {
      // Diamond: each level adds 2 branches + 1 join = 3 nodes.
      // Chain: depth nodes. With visited-set dedup, schedule() runs <= 4 * nodes.
      const nodes =
        history.topology === `diamond` ? 3 * history.depth : history.depth
      return {
        finalValue: history.nextValue,
        maxScheduleCalls: 4 * nodes + 8,
      }
    },
    driver: async (history, observe) => {
      observe(`reach`, history.topology)
      let beginFn!: () => void
      let writeFn!: (
        msg: Omit<ChangeMessage<{ id: number; v: number }, number>, `key`>,
      ) => void
      let commitFn!: () => void
      let markReadyFn!: () => void
      type DagRow = { id: number; v: number }
      const root = createCollection<DagRow, number>({
        id: `live-dag-root-${history.topology}-${history.depth}-${history.nextValue}`,
        getKey: (r) => r.id,
        startSync: true,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            beginFn = begin
            writeFn = write
            commitFn = commit
            markReadyFn = markReady
            return () => {}
          },
        },
      })
      const created: Array<{ cleanup: () => Promise<void> }> = []
      try {
        beginFn()
        writeFn({ type: `insert`, value: { id: 1, v: 1 } })
        commitFn()
        markReadyFn()

        let tip: Collection<
          DagRow,
          string | number,
          Record<string, unknown>
        > = root as unknown as Collection<
          DagRow,
          string | number,
          Record<string, unknown>
        >
        if (history.topology === `diamond`) {
          for (let l = 0; l < history.depth; l++) {
            const parent = tip
            const left = createLiveQueryCollection({
              query: (qb) =>
                qb
                  .from({ r: parent })
                  .select(({ r }) => ({ id: r.id, v: r.v })),
              getKey: (r) => r.id,
              autoIndex: `eager`,
              defaultIndexType: BTreeIndex,
            })
            const right = createLiveQueryCollection({
              query: (qb) =>
                qb
                  .from({ r: parent })
                  .select(({ r }) => ({ id: r.id, v: r.v })),
              getKey: (r) => r.id,
              autoIndex: `eager`,
              defaultIndexType: BTreeIndex,
            })
            const merge = createLiveQueryCollection({
              query: (qb) =>
                qb
                  .from({ a: left })
                  .join({ b: right }, ({ a, b }) => eq(a.id, b.id))
                  .select(({ a, b }) => ({ id: a.id, v: a.v, rv: b.v })),
              getKey: (r) => r.id,
              autoIndex: `eager`,
              defaultIndexType: BTreeIndex,
            })
            await Promise.all([
              left.preload(),
              right.preload(),
              merge.preload(),
            ])
            created.push(left, right, merge)
            tip = merge as unknown as typeof tip
          }
        } else {
          for (let j = 0; j < history.depth; j++) {
            const parent = tip
            const next = createLiveQueryCollection({
              query: (qb) =>
                qb
                  .from({ r: parent })
                  .select(({ r }) => ({ id: r.id, v: r.v })),
              getKey: (r) => r.id,
            })
            await next.preload()
            created.push(next)
            tip = next as unknown as typeof tip
          }
        }

        const batches: Array<Array<{ v: number; rv?: number }>> = []
        const tipSub = tip.subscribeChanges(
          (events) => {
            batches.push(
              events.map((e) => {
                const val = e.value as { v: number; rv?: number }
                return { v: val.v, rv: val.rv }
              }),
            )
          },
          { includeInitialState: false },
        )
        let scheduleCalls = 0
        const origSchedule = Object.getOwnPropertyDescriptor(
          Scheduler.prototype,
          `schedule`,
        )!
        Object.defineProperty(Scheduler.prototype, `schedule`, {
          ...origSchedule,
          value: function (this: unknown, ...args: Array<unknown>) {
            scheduleCalls++
            return Reflect.apply(origSchedule.value, this, args)
          },
        })
        try {
          beginFn()
          writeFn({ type: `update`, value: { id: 1, v: history.nextValue } })
          commitFn()
        } finally {
          Object.defineProperty(Scheduler.prototype, `schedule`, origSchedule)
          tipSub.unsubscribe()
        }

        const topRow = tip.toArray[0] as { v: number; rv?: number } | undefined
        const coherent =
          batches.length === 1 &&
          batches[0]!.length === 1 &&
          batches[0]![0]!.v === history.nextValue &&
          (history.topology !== `diamond` ||
            batches[0]![0]!.rv === history.nextValue) &&
          (history.topology !== `diamond` || topRow?.rv === history.nextValue)
        const finalValue = coherent ? topRow?.v : -998
        observe(`result`, {
          finalValue,
          scheduleCalls,
        } satisfies LiveDagObservation)
      } finally {
        for (const q of created.reverse()) await q.cleanup()
        await root.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `live DAG value`)
      }
      const actual = entry.value as LiveDagObservation
      if (actual.finalValue !== expected.finalValue) {
        return violation(
          `result.finalValue`,
          `expected final value ${expected.finalValue}, got ${String(actual.finalValue)}`,
          `live DAG value`,
        )
      }
      if (actual.scheduleCalls > expected.maxScheduleCalls) {
        return violation(
          `result.scheduleCalls`,
          `expected at most ${expected.maxScheduleCalls} Scheduler.schedule calls, observed ${actual.scheduleCalls}`,
          `live DAG linear schedule work`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects wrong propagated value`,
        history: { constructed: `stacked live-query diamond` },
        law: `live DAG value`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as LiveDagObservation),
                    finalValue: -999,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects exponential diamond schedule storm`,
        history: { constructed: `stacked live-query diamond` },
        law: `live DAG linear schedule work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as LiveDagObservation),
                    scheduleCalls: 10_000,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  // Dependency traversal can be reused throughout a publication. An input
  // can only join work still queued. For example, a sibling's synchronous
  // load may change an Effect's input after its graph already ran.
  const timings = [`queued`, `running`, `completed`, `unscoped`] as const
  const notifications = timings.flatMap((timing) =>
    [false, true].flatMap((shared) =>
      [1, 2].map((writes) => ({ timing, shared, writes })),
    ),
  )
  type GraphRead = number | `ancestor`
  oracleProperty<(typeof notifications)[number], Array<GraphRead>>({
    id: `scheduler-graph.input-during-publication`,
    law: {
      statement: `A graph consumes fresh input in the same publication, coalescing only queued work and reusing unchanged prerequisites. Outside a context each job runs immediately on its own.`,
      authority: `ARCHITECTURE law 9, Coherent publication, and Scheduler's queued job contract.`,
      limits: `One reader, one burst of one or two inputs, optionally a shared ancestor. The inputs come before, during or after the first callback in a publication, or outside any context.`,
    },
    owns: [`src/scheduler.ts`, `src/query/live/graph-scheduler.ts`],
    histories: { enumerated: notifications, states: timings },
    label: ({ timing, shared, writes }) =>
      `${timing}, inputs ${writes}, shared ancestor ${shared}`,
    // The callback reads once, at entry. In a publication the whole
    // burst precedes the next read, and a shared ancestor runs once.
    // Outside a context each job runs immediately on its own.
    model: ({ timing, shared, writes }) => {
      if (timing === `unscoped`)
        return Array.from({ length: writes + 1 }, (_, i) => i)
      const reads: Array<GraphRead> =
        timing === `queued` ? [writes] : [0, writes]
      if (shared) reads.unshift(`ancestor`)
      return reads
    },
    driver: ({ timing, shared, writes }, observe) => {
      const reads: Array<GraphRead> = []
      let value = 0
      let phase: (typeof timings)[number] = `queued`
      const ancestor: GraphDependency = {
        scheduleGraphRun: (options) =>
          scheduleQueryGraphRun(
            ancestor,
            [],
            () => reads.push(`ancestor`),
            options?.contextId,
          ),
      }
      const deps = shared ? [ancestor] : []
      const read = () => {
        phase = `running`
        reads.push(value)
        if (timing === `running` && value === 0) write()
        phase = `completed`
      }
      const reader: GraphDependency = {
        scheduleGraphRun: (options) =>
          scheduleQueryGraphRun(reader, deps, read, options?.contextId),
      }
      const write = () => {
        observe(
          `reach`,
          getActivePublicationContext() === undefined ? `unscoped` : phase,
        )
        for (let i = 0; i < writes; i++) {
          value++
          reader.scheduleGraphRun()
        }
        // A new consumer pulls the same ancestor without any new input to it.
        if (shared) scheduleQueryGraphRun(`peer`, deps, () => {})
      }
      if (timing === `unscoped`) {
        reader.scheduleGraphRun()
        write()
      } else {
        withPublicationContext(() => {
          reader.scheduleGraphRun()
          if (timing === `queued`) write()
          // The extra edge orders the peer after the read without depending
          // on which of two independent jobs the scheduler chooses first.
          if (timing === `completed`)
            scheduleQueryGraphRun(write, [reader, ...deps], write)
        })
      }
      observe(`reads`, reads)
    },
    check: (_history, trace, expected) =>
      differs(
        `reads`,
        `the graph consumes the last input`,
        trace.find((entry) => entry.checkpoint === `reads`)?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `a completed job misses a later input`,
        history: {
          enumerated: notifications.findIndex(
            ({ timing }) => timing === `completed`,
          ),
        },
        law: `the graph consumes the last input`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `reads` ? { ...entry, value: [0] } : entry,
          ),
      },
    ],
  })

  type ReentrancyHistory = {
    scenario:
      | `nested-flush`
      | `failed-tx-retires-context`
      | `clear-during-callback-with-replacement`
      | `dynamic-ancestor-added`
    seed: number
  }

  type ReentrancyObs = {
    executed: Array<string>
    secondFlushExecuted: Array<string>
    threw: boolean
    retainedContext: boolean
  }

  oracleProperty<ReentrancyHistory, ReentrancyObs>({
    id: `scheduler-graph.reentrancy-and-retirement`,
    law: {
      statement: `For every scheduler context, nested flush drains newly ready dependents without false cycle errors, clear(ctx) during a callback halts the retired context without deleting a replacement context, failed transaction flushes retire their context on rollback, and scheduleQueryGraphRun schedules newly added ancestors of already-queued or completed nodes before consumers.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Scheduler & Graph Dependency Laws.`,
      limits: `Controlled 2-to-3 job scheduler and live-query transaction histories.`,
    },
    owns: [
      `src/scheduler.ts`,
      `src/query/live/graph-scheduler.ts`,
      `src/transactions.ts`,
    ],
    histories: {
      arbitrary: fc.record({
        scenario: fc.constantFrom<ReentrancyHistory[`scenario`]>(
          `nested-flush`,
          `failed-tx-retires-context`,
          `clear-during-callback-with-replacement`,
          `dynamic-ancestor-added`,
        ),
        seed: fc.integer({ min: 1, max: 20 }),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: [
        `nested-flush`,
        `failed-tx-retires-context`,
        `clear-during-callback-with-replacement`,
        `dynamic-ancestor-added`,
      ],
      constructed: [
        {
          name: `nested flush runs ready dependent without false cycle error`,
          enters: [`nested-flush`],
          build: (base): ReentrancyHistory => ({
            ...base,
            scenario: `nested-flush`,
          }),
        },
        {
          name: `failed live-query fn.where retires transaction context from singleton scheduler`,
          enters: [`failed-tx-retires-context`],
          build: (base): ReentrancyHistory => ({
            ...base,
            scenario: `failed-tx-retires-context`,
          }),
        },
        {
          name: `clear(ctx) during callback stops retired work and preserves replacement context`,
          enters: [`clear-during-callback-with-replacement`],
          build: (base): ReentrancyHistory => ({
            ...base,
            scenario: `clear-during-callback-with-replacement`,
          }),
        },
        {
          name: `dynamic ancestor added to queued node runs before consumer`,
          enters: [`dynamic-ancestor-added`],
          build: (base): ReentrancyHistory => ({
            ...base,
            scenario: `dynamic-ancestor-added`,
          }),
        },
      ],
    },
    model: (history): ReentrancyObs => {
      if (history.scenario === `nested-flush`) {
        return {
          executed: [`X`, `A`],
          secondFlushExecuted: [],
          threw: false,
          retainedContext: false,
        }
      }
      if (history.scenario === `failed-tx-retires-context`) {
        return {
          executed: [`boom`],
          secondFlushExecuted: [],
          threw: true,
          retainedContext: false,
        }
      }
      if (history.scenario === `clear-during-callback-with-replacement`) {
        return {
          executed: [`X`],
          secondFlushExecuted: [`R`],
          threw: false,
          retainedContext: false,
        }
      }
      return {
        executed: [`W`, `P`, `C`],
        secondFlushExecuted: [],
        threw: false,
        retainedContext: false,
      }
    },
    driver: async (history, observe) => {
      if (history.scenario === `nested-flush`) {
        const scheduler = new Scheduler()
        const ctx = `nested-${history.seed}`
        const executed: Array<string> = []
        let threw = false
        scheduler.schedule({
          contextId: ctx,
          jobId: `X`,
          run: () => {
            executed.push(`X`)
            scheduler.flush(ctx)
          },
        })
        scheduler.schedule({
          contextId: ctx,
          jobId: `A`,
          dependencies: [`X`],
          run: () => {
            executed.push(`A`)
          },
        })
        try {
          scheduler.flush(ctx)
        } catch {
          threw = true
        }
        const contexts = (
          scheduler as unknown as { contexts: Map<unknown, unknown> }
        ).contexts
        observe(`reach`, `nested-flush`)
        observe(`result`, {
          executed,
          secondFlushExecuted: [],
          threw,
          retainedContext: contexts.has(ctx),
        } satisfies ReentrancyObs)
        return
      }

      if (history.scenario === `clear-during-callback-with-replacement`) {
        const scheduler = new Scheduler()
        const ctx = `clear-${history.seed}`
        const executed: Array<string> = []
        const secondFlushExecuted: Array<string> = []
        let threw = false
        scheduler.schedule({
          contextId: ctx,
          jobId: `X`,
          run: () => {
            executed.push(`X`)
            scheduler.clear(ctx)
            scheduler.schedule({
              contextId: ctx,
              jobId: `R`,
              run: () => {
                secondFlushExecuted.push(`R`)
              },
            })
          },
        })
        scheduler.schedule({
          contextId: ctx,
          jobId: `A`,
          run: () => {
            executed.push(`A`)
          },
        })
        try {
          scheduler.flush(ctx)
          scheduler.flush(ctx)
        } catch {
          threw = true
        }
        const contexts = (
          scheduler as unknown as { contexts: Map<unknown, unknown> }
        ).contexts
        observe(`reach`, `clear-during-callback-with-replacement`)
        observe(`result`, {
          executed,
          secondFlushExecuted,
          threw,
          retainedContext: contexts.has(ctx),
        } satisfies ReentrancyObs)
        return
      }

      if (history.scenario === `dynamic-ancestor-added`) {
        const ctx = `dyn-anc-${history.seed}`
        const executed: Array<string> = []
        let pDeps: Array<{
          scheduleGraphRun: (opts?: { contextId?: string | symbol }) => void
        }> = []
        const W = {
          scheduleGraphRun: ({
            contextId,
          }: { contextId?: string | symbol } = {}) => {
            scheduleQueryGraphRun(W, [], () => executed.push(`W`), contextId)
          },
        }
        const P = {
          scheduleGraphRun: ({
            contextId,
          }: { contextId?: string | symbol } = {}) => {
            scheduleQueryGraphRun(P, pDeps, () => executed.push(`P`), contextId)
          },
        }
        const C = {
          scheduleGraphRun: ({
            contextId,
          }: { contextId?: string | symbol } = {}) => {
            scheduleQueryGraphRun(C, [P], () => executed.push(`C`), contextId)
          },
        }
        let threw = false
        try {
          P.scheduleGraphRun({ contextId: ctx })
          pDeps = [W]
          C.scheduleGraphRun({ contextId: ctx })
          transactionScopedScheduler.flush(ctx)
        } catch {
          threw = true
        } finally {
          transactionScopedScheduler.clear(ctx)
        }
        const contexts = (
          transactionScopedScheduler as unknown as {
            contexts: Map<unknown, unknown>
          }
        ).contexts
        observe(`reach`, `dynamic-ancestor-added`)
        observe(`result`, {
          executed,
          secondFlushExecuted: [],
          threw,
          retainedContext: contexts.has(ctx),
        } satisfies ReentrancyObs)
        return
      }

      // failed-tx-retires-context
      type TxDagRow = { id: number; v: number }
      let beginFn!: () => void
      let writeFn!: (msg: Omit<ChangeMessage<TxDagRow, number>, `key`>) => void
      let commitFn!: () => void
      let markReadyFn!: () => void
      const col = createCollection<TxDagRow, number>({
        id: `sched-fail-tx-${history.seed}`,
        getKey: (r) => r.id,
        startSync: true,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            beginFn = begin
            writeFn = write
            commitFn = commit
            markReadyFn = markReady
            return () => {}
          },
        },
      })
      let shouldThrow = false
      const live = createLiveQueryCollection({
        query: (qb) =>
          qb.from({ r: col }).fn.where(({ r }) => {
            if (shouldThrow) throw new Error(`boom`)
            return r.v >= 0
          }),
        getKey: (r) => r.id,
      })
      const tx = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      void tx.when(`settled`).catch(() => undefined)
      try {
        beginFn()
        writeFn({ type: `insert`, value: { id: 1, v: 1 } })
        commitFn()
        markReadyFn()
        await live.preload()
        shouldThrow = true
        let threw = false
        let message = ``
        try {
          tx.mutate(() => {
            col.update(1, (d) => {
              d.v = 2
            })
          })
        } catch (err) {
          threw = true
          message = err instanceof Error ? err.message : String(err)
        }
        if (tx.state === `pending`) tx.rollback()
        await live.cleanup()
        await col.cleanup()
        const contexts = (
          transactionScopedScheduler as unknown as {
            contexts: Map<unknown, unknown>
          }
        ).contexts
        observe(`reach`, `failed-tx-retires-context`)
        observe(`result`, {
          executed: message === `boom` ? [`boom`] : [message],
          secondFlushExecuted: [],
          threw,
          retainedContext: contexts.has(tx.id),
        } satisfies ReentrancyObs)
      } finally {
        if (tx.state === `pending`) tx.rollback()
        await live.cleanup()
        await col.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((e) => e.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing reentrancy observation`,
          `scheduler reentrancy and retirement`,
        )
      }
      return (
        differs(
          `result`,
          `scheduler reentrancy and retirement`,
          entry.value,
          expected,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `rejects false cycle error on nested flush`,
        history: {
          constructed: `nested flush runs ready dependent without false cycle error`,
        },
        law: `scheduler reentrancy and retirement`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReentrancyObs),
                    threw: true,
                    executed: [`X`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects retained scheduler context after failed transaction`,
        history: {
          constructed: `failed live-query fn.where retires transaction context from singleton scheduler`,
        },
        law: `scheduler reentrancy and retirement`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReentrancyObs),
                    retainedContext: true,
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
