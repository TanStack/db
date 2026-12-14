/**
 * # Does a waiting executor take over the outbox when the Web Locks leader
 * goes away, even when its leadership callback throws?
 *
 * This oracle owns the executor-level takeover: several `OfflineExecutor`s
 * over one storage and one Web Locks lock, checked through `isOfflineEnabled`,
 * `onLeadershipChange`, provider calls and the stored outbox after every
 * commit and disposal. It owns the executor's leadership listener and the
 * Web Locks leader that the executors share.
 *
 * ```ts
 * first.dispose() // → second.isOfflineEnabled === true: the first waiter leads
 * first.dispose() // → second's onLeadershipChange(true), once
 * first.dispose() // → second sends every stored transaction, in creation order
 * first.dispose() // → the same, when second's onLeadershipChange throws
 * second.dispose() // → (second waiting) third leads after first, never second
 * ```
 *
 * Why would a throwing callback matter? A leader starts replay when it hears
 * that it leads, and the application's `onLeadershipChange` hears the same
 * change. If the callback ran first and threw, the takeover would lead while
 * its outbox stayed unsent until the next restart.
 *
 * Three parts make the behavior necessary. The queue: every executor requests
 * the lock when it starts, so the waiters line up in start order, and a
 * disposed waiter leaves it. The outbox: a leader that goes away with a call
 * still unanswered leaves its rows stored, so the next leader owns them. The
 * gain: the takeover hears the change once and replays.
 *
 * Laws, from issue #2463, docs/guides/offline-transactions.md ("A follower can
 * become the leader after the current leader leaves"), the README's "FIFO
 * Sequential Processing" and the Web Locks API request order:
 *
 * - takeover: for every disposal of the leader, exactly the first live waiter
 *   leads, and no disposed executor leads again.
 * - report: a recording `onLeadershipChange` hears its start value, then
 *   `true` once on its takeover, and nothing after its own disposal.
 * - replay: for every takeover, the new leader sends the stored outbox in
 *   creation order; a provider that answers removes each row, and one that
 *   holds its call receives only the head. A throwing callback changes none of
 *   this.
 * - warning: each throwing callback is warned about once, and nothing else is.
 *
 * The model is a step function over the plan: live executors in start order,
 * the stored outbox as creation indexes, each executor's provider calls and
 * reports, and the warning count. The histories commit through the current
 * leader on two keys and dispose any executor, with each executor's provider
 * answering or holding and its callback absent, recording or throwing on a
 * gain. The driver runs real executors with real `WebLocksLeader`s over a
 * small exclusive lock manager, names transactions by creation index, and
 * compares one cut after every action.
 *
 * Limits: three executors in one realm, one lock name, a provider that answers
 * or never settles, and no real browser contexts. The first executor's
 * callback never throws, because its start value is reported during
 * initialization rather than as a change, which the executor lifecycle oracle
 * owns.
 */
import fc from 'fast-check'
import { vi } from 'vitest'
import { WebLocksLeader } from '../src/coordination/WebLocksLeader'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  FakeStorageAdapter,
  createTestOfflineEnvironment,
  turn,
} from './harness'
import { cleanupOfflineOracle } from './oracle-lifecycle'
import type { Observation } from '../../db/tests/oracle-property'

const property = `offline.web-locks-failover`
const EXECUTORS = 3
const MAX_ACTIONS = 8

type Provider = `deliver` | `hold`
type Callback = `none` | `record` | `throw-on-gain`
type Executor = { provider: Provider; callback: Callback }
type Action =
  { type: `commit`; key: `a` | `b` } | { type: `dispose`; executor: number }
type History = { executors: Array<Executor>; actions: Array<Action> }

/** What one cut shows; `null` marks a disposed executor. */
type Cut = {
  leading: Array<boolean | null>
  reports: Array<Array<boolean>>
  calls: Array<Array<number>>
  outbox: Array<number>
  warnings: number
}

const reachStates = [
  // A waiter led after the leader was disposed.
  `takeover`,
  // A takeover that answers sent the stored outbox.
  `takeover-replayed`,
  // A takeover whose callback threw still sent the stored outbox.
  `takeover-callback-threw`,
  // A recording callback heard its takeover.
  `takeover-reported`,
  // A waiter was disposed before its turn.
  `waiter-disposed`,
  // A takeover that holds its call was itself followed by another takeover.
  `chained-takeover`,
] as const
type ReachState = (typeof reachStates)[number]

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/**
 * The expected cut after each action, and the states the plan enters. Each
 * executor starts in order and requests the lock, so start order is queue
 * order (Web Locks request order), and the first live executor leads.
 */
function failoverModel(history: History): {
  cuts: Array<Cut>
  reached: Array<ReachState>
} {
  const { executors } = history
  const live = executors.map(() => true)
  const outbox: Array<number> = []
  const calls = executors.map((): Array<number> => [])
  // A holding provider's one unanswered call keeps it from calling again.
  const calling = executors.map(() => false)
  // OfflineConfig.onLeadershipChange hears the start value first.
  const reports = executors.map((executor, index): Array<boolean> =>
    executor.callback === `record` ? [index === 0] : [],
  )
  let warnings = 0
  let commits = 0
  let takeovers = 0
  const reached = new Set<ReachState>()
  const leader = () => {
    const index = live.indexOf(true)
    return index < 0 ? undefined : index
  }
  // FIFO Sequential Processing: the leader sends the head first; a provider
  // that answers lets the next row go, one that holds stops the queue.
  const send = (index: number) => {
    if (executors[index]!.provider === `deliver`) {
      calls[index]!.push(...outbox.splice(0))
    } else if (!calling[index] && outbox.length > 0) {
      calls[index]!.push(outbox[0]!)
      calling[index] = true
    }
  }
  const cut = (): Cut => ({
    leading: live.map((alive, index) => (alive ? index === leader() : null)),
    reports: reports.map((values) => [...values]),
    calls: calls.map((values) => [...values]),
    outbox: [...outbox],
    warnings,
  })

  const cuts: Array<Cut> = []
  for (const action of history.actions) {
    const current = leader()
    if (action.type === `commit`) {
      if (current !== undefined) {
        outbox.push(commits++)
        send(current)
      }
    } else if (live[action.executor]) {
      live[action.executor] = false
      if (action.executor !== current) reached.add(`waiter-disposed`)
      const next = action.executor === current ? leader() : undefined
      if (next !== undefined) {
        reached.add(`takeover`)
        if (takeovers++ > 0 && executors[current!]!.provider === `hold`)
          reached.add(`chained-takeover`)
        const { callback, provider } = executors[next]!
        const stored = outbox.length > 0
        if (callback === `record`) {
          reports[next]!.push(true)
          reached.add(`takeover-reported`)
        }
        if (callback === `throw-on-gain`) warnings++
        if (stored && provider === `deliver`) reached.add(`takeover-replayed`)
        if (stored && callback === `throw-on-gain`)
          reached.add(`takeover-callback-threw`)
        send(next)
      }
    }
    cuts.push(cut())
  }
  return { cuts, reached: [...reached] }
}

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

const executorArbitrary = (first: boolean): fc.Arbitrary<Executor> =>
  fc.record({
    provider: fc.constantFrom<Provider>(`deliver`, `hold`),
    callback: first
      ? fc.constantFrom<Callback>(`none`, `record`)
      : fc.constantFrom<Callback>(`none`, `record`, `throw-on-gain`),
  })
const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant(`commit` as const),
      key: fc.constantFrom(`a` as const, `b` as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`dispose` as const),
      executor: fc.nat({ max: EXECUTORS - 1 }),
    }),
  },
)
const historyArbitrary: fc.Arbitrary<History> = fc.record({
  executors: fc.tuple(
    executorArbitrary(true),
    executorArbitrary(false),
    executorArbitrary(false),
  ),
  actions: fc.array(actionArbitrary, { minLength: 1, maxLength: MAX_ACTIONS }),
})

const commit = (key: `a` | `b`): Action => ({ type: `commit`, key })
const dispose = (executor: number): Action => ({ type: `dispose`, executor })
const spliced = (
  generated: History,
  executors: Array<Partial<Executor>>,
  prefix: Array<Action>,
): History => ({
  executors: generated.executors.map((executor, index) => ({
    ...executor,
    ...executors[index],
  })),
  actions: [
    ...prefix,
    ...generated.actions.slice(0, MAX_ACTIONS - prefix.length),
  ],
})

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------

/**
 * Exclusive locks in request order, per the Web Locks API: `ifAvailable`
 * reports null while the lock is held, and an abort removes a pending
 * request. Executors share one realm here, so a disposal stands in for a
 * closing tab: it releases the held lock or aborts the waiting request.
 */
const createLocks = () => {
  let held = false
  const pending: Array<() => void> = []
  const grant = (run: () => unknown, resolve: (value: unknown) => void) => {
    held = true
    void Promise.resolve(run()).then((value) => {
      held = false
      resolve(value)
      pending.shift()?.()
    })
  }
  return {
    request(
      _name: string,
      options: { ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: object | null) => unknown,
    ) {
      return new Promise((resolve, reject) => {
        if (options.ifAvailable && held) {
          resolve(callback(null))
          return
        }
        const start = () => grant(() => callback({}), resolve)
        if (!held) {
          start()
          return
        }
        pending.push(start)
        options.signal?.addEventListener(
          `abort`,
          () => {
            pending.splice(pending.indexOf(start), 1)
            reject(new DOMException(`Aborted`, `AbortError`))
          },
          { once: true },
        )
      })
    },
  }
}

// Lock grants, storage reads and replay finish within these turns.
const settle = async () => {
  for (let index = 0; index < 20; index++) await turn()
}

const LOCK = `oracle-failover`
const outboxPrefix = `tx:`

async function driveFailover(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const warn = vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.stubGlobal(`navigator`, { locks: createLocks() })
  const storage = new FakeStorageAdapter()
  // Transaction ids are random; the driver names each by creation index.
  const created: Array<string> = []
  const indexOf = (id: string) => created.indexOf(id)
  const held: Array<() => void> = []
  const calls = history.executors.map((): Array<number> => [])
  const reports = history.executors.map((): Array<boolean> => [])
  const disposed = history.executors.map(() => false)
  const environments: Array<ReturnType<typeof createTestOfflineEnvironment>> =
    []
  let primaryFailure = false
  try {
    for (const [index, executor] of history.executors.entries()) {
      const environment = createTestOfflineEnvironment({
        storage,
        config: {
          leaderElection: new WebLocksLeader(LOCK),
          ...(executor.callback === `none`
            ? {}
            : {
                onLeadershipChange: (isLeader: boolean) => {
                  if (executor.callback === `record`)
                    reports[index]!.push(isLeader)
                  else if (isLeader)
                    throw new Error(`application callback failed`)
                },
              }),
        },
        mutationFn: async (params) => {
          calls[index]!.push(indexOf(params.transaction.id))
          if (executor.provider === `hold`) {
            await new Promise<void>((resolve) => held.push(resolve))
            throw new Error(`the leader went away`)
          }
          environment.applyMutations(params.transaction.mutations)
          return { ok: true }
        },
      })
      environments.push(environment)
      // Started in order, so each requests the lock behind the earlier ones.
      await environment.executor.waitForInit()
    }

    const leader = () => {
      const index = disposed.indexOf(false)
      return index < 0 ? undefined : environments[index]
    }
    for (const [step, action] of history.actions.entries()) {
      if (action.type === `commit`) {
        const current = leader()
        if (current) {
          const transaction = current.executor.createOfflineTransaction({
            mutationFnName: current.mutationFnName,
            autoCommit: false,
          })
          created.push(transaction.id)
          transaction.mutate(() => {
            current.collection.insert({
              id: `${action.key}-${created.length}`,
              value: action.key,
              completed: false,
              updatedAt: new Date(0),
            })
          })
          void transaction.commit().catch(() => undefined)
        }
      } else if (!disposed[action.executor]) {
        disposed[action.executor] = true
        environments[action.executor]!.executor.dispose()
      }
      await settle()
      const stored = Object.keys(storage.snapshot())
        .filter((key) => key.startsWith(outboxPrefix))
        .map((key) => indexOf(key.slice(outboxPrefix.length)))
        .sort((a, b) => a - b)
      observe(`step ${step} ${action.type}`, {
        leading: environments.map(({ executor }, index) =>
          disposed[index] ? null : executor.isOfflineEnabled,
        ),
        reports: reports.map((values) => [...values]),
        calls: calls.map((values) => [...values]),
        outbox: stored,
        warnings: warn.mock.calls.length,
      } satisfies Cut)
    }
  } catch (error) {
    primaryFailure = true
    throw error
  } finally {
    await cleanupOfflineOracle(
      [
        () => {
          for (const { executor } of environments) executor.dispose()
          for (const release of held) release()
        },
        () => settle(),
        () => {
          for (const { collection } of environments) void collection.cleanup()
        },
      ],
      primaryFailure,
    )
    warn.mockRestore()
    vi.unstubAllGlobals()
  }
}

// ---------------------------------------------------------------------------
// Refinement check
// ---------------------------------------------------------------------------

/** Compares each cut with the model, naming the law each field serves. */
function checkFailover(
  _history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof failoverModel>,
) {
  for (const [step, { checkpoint, value }] of trace.entries()) {
    const actual = value as Cut
    const owed = expected.cuts[step]!
    const verdict =
      differs(checkpoint, `takeover`, actual.leading, owed.leading) ??
      differs(checkpoint, `report`, actual.reports, owed.reports) ??
      differs(checkpoint, `replay`, actual.calls, owed.calls) ??
      differs(checkpoint, `replay`, actual.outbox, owed.outbox) ??
      differs(checkpoint, `warning`, actual.warnings, owed.warnings)
    if (verdict) return verdict
  }
  return (
    differs(`history`, `complete`, trace.length, expected.cuts.length) ?? pass
  )
}

/** Replaces the cut at the first takeover; undefined when there is none. */
const atFirstTakeover =
  (change: (cut: Cut, previous: Cut) => Cut) =>
  (trace: ReadonlyArray<Observation>, history: History) => {
    const { cuts } = failoverModel(history)
    const step = cuts.findIndex(
      (cut, index) =>
        index > 0 &&
        cut.leading.some(
          (leading, executor) =>
            leading === true && cuts[index - 1]!.leading[executor] === false,
        ),
    )
    if (step < 0) return undefined
    return trace.map((entry, index) =>
      index === step
        ? {
            ...entry,
            value: change(entry.value as Cut, trace[step - 1]!.value as Cut),
          }
        : entry,
    )
  }

oracleProperty({
  id: property,
  law: {
    statement: `When the Web Locks leader executor is disposed, exactly the first live waiter in start order leads, its onLeadershipChange hears true once, and it sends the stored outbox in creation order, even when that callback throws; a disposed executor never leads or reports again, and each throwing callback is warned about once.`,
    authority: `Issue #2463, docs/guides/offline-transactions.md "A follower can become the leader after the current leader leaves", the README's "FIFO Sequential Processing" and OfflineConfig.onLeadershipChange, and the Web Locks API request order.`,
    limits: `Three executors in one realm over one exclusive lock and one storage; up to eight commits and disposals; a provider that answers or never settles; the first executor's callback never throws; no real browser contexts.`,
  },
  owns: [
    `src/OfflineExecutor.ts#OfflineExecutor.setupEventListeners`,
    `src/OfflineExecutor.ts#OfflineExecutor.loadAndReplayTransactions`,
    `src/coordination/WebLocksLeader.ts#WebLocksLeader.requestLeadership`,
    `src/coordination/WebLocksLeader.ts#WebLocksLeader.releaseLeadership`,
  ],
  histories: {
    arbitrary: historyArbitrary,
    runs: 30,
    fixedSeeds: [2463],
    states: reachStates,
    constructed: [
      {
        name: `a waiter takes over and sends the outbox`,
        enters: [`takeover`, `takeover-replayed`, `takeover-reported`],
        build: (generated: History): History =>
          spliced(
            generated,
            [{ provider: `hold` }, { provider: `deliver`, callback: `record` }],
            [commit(`a`), commit(`b`), dispose(0)],
          ),
      },
      {
        name: `a takeover sends the outbox when its callback throws`,
        enters: [`takeover`, `takeover-replayed`, `takeover-callback-threw`],
        build: (generated: History): History =>
          spliced(
            generated,
            [
              { provider: `hold` },
              { provider: `deliver`, callback: `throw-on-gain` },
            ],
            [commit(`a`), commit(`a`), dispose(0)],
          ),
      },
      {
        name: `a disposed waiter is skipped`,
        enters: [`waiter-disposed`, `takeover`, `takeover-replayed`],
        build: (generated: History): History =>
          spliced(
            generated,
            [{ provider: `hold` }, {}, { provider: `deliver` }],
            [commit(`b`), dispose(1), dispose(0)],
          ),
      },
      {
        name: `a holding takeover hands the outbox on again`,
        enters: [`takeover`, `chained-takeover`, `takeover-replayed`],
        build: (generated: History): History =>
          spliced(
            generated,
            [
              { provider: `hold` },
              { provider: `hold` },
              { provider: `deliver` },
            ],
            [commit(`a`), dispose(0), commit(`b`), dispose(1)],
          ),
      },
    ],
  },
  model: (history: History) => failoverModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: driveFailover,
  check: checkFailover,
  // Wrong answers the check must reject, each at the first takeover.
  calibrations: [
    {
      name: `a throwing callback stops the replay`,
      law: `replay`,
      history: {
        constructed: `a takeover sends the outbox when its callback throws`,
      },
      corrupt: atFirstTakeover((cut, previous) => ({
        ...cut,
        calls: previous.calls,
        outbox: previous.outbox,
      })),
    },
    {
      name: `no waiter takes over`,
      law: `takeover`,
      history: { constructed: `a waiter takes over and sends the outbox` },
      corrupt: atFirstTakeover((cut, previous) => ({
        ...cut,
        leading: cut.leading.map((leading, executor) =>
          leading === null ? null : (previous.leading[executor] ?? null),
        ),
      })),
    },
    {
      name: `the takeover is reported twice`,
      law: `report`,
      history: { constructed: `a waiter takes over and sends the outbox` },
      corrupt: atFirstTakeover((cut) => ({
        ...cut,
        reports: cut.reports.map((values) =>
          values.at(-1) === true && values.length > 1
            ? [...values, true]
            : values,
        ),
      })),
    },
  ],
})
