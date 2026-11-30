// Law: an explicit window that consumes a staged boundary continuation issues
// only the immediate work that its boundary and remaining demand require. The
// model `expectedStagedWindowTrace` states that trace for each cell of the
// boundary-by-demand grammar `stagedWindowCases`; both live in
// ordered-source-loader-model-oracle.ts. The remaining scenarios in this area
// are fixed histories, owned by ordered-source-loader.test.ts.
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, vi } from 'vitest'
import { OrderedSourceLoader } from '../../src/query/live/ordered-source-loader.js'
import { buildCursor, buildCursorCurrent } from '../../src/utils/cursor.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { flushPromises } from '../utils.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  createDeferred,
  createOrderByInfo,
} from './ordered-source-loader-support.js'
import {
  expectedStagedWindowTrace,
  stagedWindowCases,
} from './ordered-source-loader-model-oracle.js'
import {
  checkOrderedSourceRead,
  checkOrderedSourceTruncate,
  checkOrderedSourceWidening,
  driveOrderedSourceRead,
  driveOrderedSourceTruncate,
  driveOrderedSourceWidening,
  modelOrderedSourceRead,
  modelOrderedSourceTruncate,
  modelOrderedSourceWidening,
  orderedSourceReadArbitrary,
  orderedSourceReadEndings,
  orderedSourceReadLaw,
  orderedSourceTruncateArbitrary,
  orderedSourceWideningArbitrary,
  reachedOrderedSourceRead,
  reachedOrderedSourceTruncate,
  reachedOrderedSourceWidening,
  replacedWhileIssuing,
  stagedTieWithHeldPage,
  uninterrupted,
} from './ordered-source-loader-receiving-oracle.js'
import type { RequestOptions } from './ordered-source-loader-support.js'
import type { OrderedSourceReadHistory } from './ordered-source-loader-receiving-oracle.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { Observation } from '../oracle-config.js'

// The production driver: one staged-boundary explicit-window cell through a
// real OrderedSourceLoader, compared with `expectedStagedWindowTrace`.
async function runStagedWindowCell({
  boundary,
  demand,
}: (typeof stagedWindowCases)[number]): Promise<void> {
  type ObservedRequest = {
    kind: `page` | `boundary`
    options: RequestOptions
    settlement?: ReturnType<typeof createDeferred>
  }
  const requests: Array<ObservedRequest> = []
  let graphInputRevision = 0
  let dataNeeded = 1
  const request = (kind: ObservedRequest[`kind`], options: RequestOptions) => {
    if (requests.length === 0) {
      requests.push({ kind, options })
      graphInputRevision++
      options.onLoadSubsetResult?.(true, options, () => {})
      return
    }
    const settlement = createDeferred()
    requests.push({ kind, options, settlement })
    options.onLoadSubsetResult?.(settlement.promise, options, () => {})
  }
  const subscription = {
    setOrderByIndex: () => {},
    readOrderedSnapshot: () =>
      boundary === `present` ? [{ value: { rank: 1 } }] : [],
    requestLimitedSnapshot: (options: RequestOptions) =>
      request(`page`, options),
    requestSnapshot: (options: RequestOptions) => request(`boundary`, options),
  }
  const info = createOrderByInfo({ dataNeeded: () => dataNeeded })
  const loader = new OrderedSourceLoader(
    info,
    subscription as unknown as CollectionSubscription,
    `row`,
    undefined,
    undefined,
    () => graphInputRevision,
  )

  try {
    loader.start()
    expect(
      (loader as unknown as { stagedContinuation?: unknown })
        .stagedContinuation,
    ).toBeDefined()

    if (demand === `widened`) {
      info.limit = 2
      dataNeeded = 2
    } else {
      dataNeeded = 0
    }
    const window = loader.loadMore(1)

    if (requests.length === 1) {
      expect(window).toBeUndefined()
    } else {
      expect(window).toBeInstanceOf(Promise)
    }

    if (boundary === `present` && demand === `widened`) {
      requests[1]!.settlement!.resolve()
      await vi.waitFor(() => expect(requests).toHaveLength(3))
    }
    for (const observed of requests.slice(1)) {
      observed.settlement?.resolve()
    }
    await window

    expect(requests.map(({ kind }) => kind)).toEqual(
      expectedStagedWindowTrace(boundary, demand),
    )
    if (demand === `widened`) {
      const page = requests.at(-1)!
      expect(page.kind).toBe(`page`)
      expect(page.options.limit).toBe(2)
      if (boundary === `absent`) {
        expect(page.options.offset).toBe(0)
        expect(page.options.minValues).toBeUndefined()
      } else {
        expect(page.options.minValues).toEqual([1])
      }
    }
  } finally {
    for (const observed of requests) observed.settlement?.resolve()
    loader.dispose()
  }
}

describe(`OrderedSourceLoader`, () => {
  oracleProperty({
    id: `ordered-source-loader.staged-window`,
    law: {
      statement: `An explicit window that consumes a staged boundary continuation issues only the immediate work that its boundary and remaining demand require.`,
      authority: `The ordered loading laws of packages/db/src/query/live/ARCHITECTURE.md.`,
      limits: `The four boundary-by-demand cells of stagedWindowCases; the remaining scenarios are fixed histories in ordered-source-loader.test.ts.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: stagedWindowCases,
    label: ({ boundary, demand }) =>
      `refines staged boundary ${boundary} with ${demand} explicit-window demand`,
    resolve: (cell) => ({ cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `staged boundary window work`,
        plan,
        observe,
        () => runStagedWindowCell(plan.cell),
      ),
    check: forwardAssertionJudgment,
  })
})

// The first page can settle before returning, which runs the tie inside the
// same drain. If that tie adds input, the outer drain must see the new input
// revision before asking for a refill. A Promise first page starts the tie
// from a later settlement, with no enclosing synchronous drain.
const drainCases = [false, true].flatMap((joinedPending) =>
  [false, true].flatMap((tieWritesInput) =>
    [false, true].map((synchronousFirstPage) => ({
      joinedPending,
      tieWritesInput,
      synchronousFirstPage,
    })),
  ),
)
type DrainCase = (typeof drainCases)[number]
const synchronousTieInput = `tie adds input during synchronous first page`

// More reads than any terminating drain makes for one settlement.
const joinedReadBudget = 1000

function expectedRequests({ joinedPending, tieWritesInput }: DrainCase) {
  const refill = [`page`, `tie`, `page`]
  return [
    { checkpoint: `drain terminates`, value: true },
    {
      checkpoint: `requests at the tie's return`,
      value: joinedPending || tieWritesInput ? [`page`, `tie`] : refill,
    },
    {
      checkpoint: `requests after graph processing and joined settlement`,
      value: refill,
    },
    {
      checkpoint: `requests after the next synchronous drain`,
      value: [...refill, `tie`, `page`],
    },
  ]
}

async function runDrainCell(
  cell: DrainCase,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const requests: Array<`page` | `tie`> = []
  const firstPage = createDeferred()
  const secondPage = createDeferred()
  const pageReplies = [
    cell.synchronousFirstPage || firstPage.promise,
    secondPage.promise,
  ]
  const heldFinalPage = new Promise<void>(() => {})
  const readBudgetError = new Error(`joined-work read budget exceeded`)
  let page = 0
  let tie = 0
  let rank = 1
  let graphInputRevision = 0
  let joinedPending = cell.synchronousFirstPage && cell.joinedPending
  let joinedReads = 0
  let starting = false
  const subscription = {
    setOrderByIndex: () => {},
    readOrderedSnapshot: () => [{ value: { rank } }],
    requestLimitedSnapshot: (options: RequestOptions) => {
      requests.push(`page`)
      const result = pageReplies[page++] ?? heldFinalPage
      options.onLoadSubsetResult?.(result, options, () => {})
    },
    requestSnapshot: (options: RequestOptions) => {
      requests.push(`tie`)
      if (tie++ === 0 && cell.tieWritesInput) {
        graphInputRevision++
        if (starting) observe(synchronousTieInput, true)
      }
      options.onLoadSubsetResult?.(true, options, () => {})
    },
  }
  const loader = new OrderedSourceLoader(
    createOrderByInfo({ joinedFilterSourceIds: [`joined`] }),
    subscription as unknown as CollectionSubscription,
    `row`,
    () => {},
    () => false,
    () => graphInputRevision,
    () => {
      if (++joinedReads > joinedReadBudget) {
        throw readBudgetError
      }
      return joinedPending
    },
  )
  try {
    starting = true
    try {
      loader.start()
    } catch (error) {
      if (error !== readBudgetError) throw error
    } finally {
      starting = false
    }
    if (!cell.synchronousFirstPage) {
      joinedPending = cell.joinedPending
      firstPage.resolve()
      await flushPromises()
    }
    const terminated = joinedReads <= joinedReadBudget
    observe(`drain terminates`, terminated)
    if (!terminated) return
    observe(`requests at the tie's return`, [...requests])

    joinedPending = false
    loader.loadMore()
    await flushPromises()
    observe(`requests after graph processing and joined settlement`, [
      ...requests,
    ])

    // A new settled boundary needs a new tie. This tie adds no graph input,
    // so the same loader must drain its refill before it waits for graph work.
    rank++
    secondPage.resolve()
    await flushPromises()
    observe(`requests after the next synchronous drain`, requests)
  } finally {
    loader.dispose()
  }
}

// A provider that answers every page and tie from installed rows keeps the
// drain issuing work from inside its own settlement. The drain owns that chain
// as a loop, so its length cannot grow the call stack. Short chains compare
// depth at the page requests after startup. The native long chain checks that
// all synchronous work returns to the caller despite its length.
const chainCases = [
  { pages: 1, sampleStack: false },
  { pages: 8, sampleStack: true },
  { pages: 32, sampleStack: true },
  { pages: 20_000, sampleStack: false },
]

function pageRequestStackDepth(): number {
  const previousLimit = Error.stackTraceLimit
  try {
    Error.stackTraceLimit = Infinity
    const frames = new Error().stack?.match(/^\s+at /gm)
    if (!frames?.length)
      throw new Error(`Cannot measure the page request stack`)
    return frames.length
  } finally {
    Error.stackTraceLimit = previousLimit
  }
}

function runSynchronousChain(
  { pages, sampleStack }: (typeof chainCases)[number],
  observe: (checkpoint: string, value: unknown) => void,
): void {
  let pageRequests = 0
  let cursorlessPages = 0
  let rank = 0
  const refillStackDepths: Array<number> = []
  const subscription = {
    setOrderByIndex: () => {},
    readOrderedSnapshot: () => [{ value: { rank } }],
    requestLimitedSnapshot: (options: RequestOptions) => {
      pageRequests++
      if (sampleStack && pageRequests > 1) {
        refillStackDepths.push(pageRequestStackDepth())
      }
      rank++
      const result = pageRequests > pages ? new Promise<void>(() => {}) : true
      // The real subscription sends one cursorless prefix followed by cursor
      // pages. Missing that distinction would give each refill prefix authority
      // and repeatedly scan the leases that this stack-depth test retains.
      const { minValues, orderBy } = options
      const cursor =
        minValues?.length && orderBy
          ? {
              whereFrom: buildCursor(orderBy, minValues)!,
              whereCurrent: buildCursorCurrent(orderBy, minValues)!,
            }
          : undefined
      if (!cursor) cursorlessPages++
      options.onLoadSubsetResult?.(result, { ...options, cursor }, () => {})
    },
    requestSnapshot: (options: RequestOptions) => {
      options.onLoadSubsetResult?.(true, options, () => {})
    },
  }
  const loader = new OrderedSourceLoader(
    createOrderByInfo(),
    subscription as unknown as CollectionSubscription,
    `row`,
    () => {},
    () => false,
    () => 0,
  )
  try {
    try {
      loader.start()
    } catch (error) {
      if (!(error instanceof RangeError && /call stack/i.test(error.message))) {
        throw error
      }
      observe(`chain returns`, false)
      return
    }
    observe(`chain returns`, true)
    observe(`pages issued`, pageRequests)
    observe(`cursorless pages`, cursorlessPages)
    if (sampleStack) observe(`refill stack depths`, refillStackDepths)
  } finally {
    loader.dispose()
  }
}

function compareDrainObservations(
  _cell: unknown,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<{ checkpoint: string; value: unknown }>,
) {
  for (const { checkpoint, value } of expected) {
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    if (!isDeepStrictEqual(actual, value)) {
      return violation(
        checkpoint,
        `observed ${JSON.stringify(actual)}, expected ${JSON.stringify(value)}`,
        `ordered continuation drain`,
      )
    }
  }
  return pass
}

// The independent model counts each synchronous page once and one held refill.
// Once the first refill starts, every refill is an equivalent acquisition in
// the same chain. Its stack depth must stay within the first refill's depth.
function compareSynchronousChain(
  { pages, sampleStack }: (typeof chainCases)[number],
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<{ checkpoint: string; value: unknown }>,
) {
  const result = compareDrainObservations(undefined, trace, expected)
  if (!sampleStack || result.kind !== `pass`) return result

  const depths = trace.find(
    ({ checkpoint }) => checkpoint === `refill stack depths`,
  )?.value
  if (
    !Array.isArray(depths) ||
    depths.length !== pages ||
    !depths.every((depth) => typeof depth === `number`)
  ) {
    return violation(
      `refill stack depths`,
      `expected a stack sample for each of the ${pages} refills`,
      `ordered continuation drain`,
    )
  }
  const first = depths[0]!
  const deeper = depths.findIndex((depth) => depth > first)
  if (deeper !== -1) {
    return violation(
      `refill stack depths`,
      `observed ${depths[deeper]} frames at refill ${deeper + 1} after ${first} at the first refill`,
      `ordered continuation drain`,
    )
  }
  return pass
}

describe(`OrderedSourceLoader joined drain`, () => {
  oracleProperty({
    id: `ordered-source-loader.synchronous-chain`,
    law: {
      statement: `A chain of synchronously answered pages and ties issues each required page once and returns control with bounded call stack depth.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
      limits: `Four chain lengths on a controlled subscription with no joined work. Call stack observations use the Node test host.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: chainCases,
    label: ({ pages, sampleStack }) =>
      `drains ${pages} synchronous pages${sampleStack ? ` with bounded stack depth` : ``}`,
    model: ({ pages }) => [
      { checkpoint: `chain returns`, value: true },
      { checkpoint: `pages issued`, value: pages + 1 },
      { checkpoint: `cursorless pages`, value: 1 },
    ],
    driver: runSynchronousChain,
    check: compareSynchronousChain,
  })

  oracleProperty({
    id: `ordered-source-loader.joined-drain`,
    law: {
      statement: `A synchronous tie returns without refilling while joined work is pending or its new input awaits graph processing. A needed refill runs after the pending work completes.`,
      authority: `query/live/ARCHITECTURE.md, Ordered requests, continuation, and recovery, and Mutation boundaries and initial readiness.`,
      limits: `The real loader uses a controlled subscription and graph input revision. Failures, truncates and window moves belong to the request-authority oracle.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: { enumerated: drainCases, states: [synchronousTieInput] },
    label: ({ joinedPending, tieWritesInput, synchronousFirstPage }) =>
      `drains a synchronous tie after a ${synchronousFirstPage ? `literal-true` : `Promise`} page with joined work ${joinedPending ? `pending` : `idle`} and ${tieWritesInput ? `new` : `no new`} input`,
    model: expectedRequests,
    driver: runDrainCell,
    reached: (_cell, trace) =>
      trace.some(({ checkpoint }) => checkpoint === synchronousTieInput)
        ? [synchronousTieInput]
        : [],
    check: compareDrainObservations,
  })
})

oracleProperty({
  id: `ordered-source-loader.synchronous-truncate`,
  law: {
    statement: `A literal-true page that truncates its source while issuing owns no continuation in the replacement. An uninterrupted page and its tie still settle synchronously.`,
    authority: `query/live/ARCHITECTURE.md, Ordered requests, continuation, and recovery, and Mutation boundaries and initial readiness.`,
    limits: `One on-demand indexed ascending source, two to four rows, and a replacement during the first ordered page. The source supplies the whole replacement before its held replay settles.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
  ],
  histories: {
    arbitrary: orderedSourceTruncateArbitrary(),
    runs: 12,
    fixedSeeds: [2241],
    states: [replacedWhileIssuing, uninterrupted],
    constructed: [
      {
        name: `a synchronous ordered page replaces its source before returning`,
        enters: [replacedWhileIssuing],
        build: (base) => ({ ...base, replaceDuringPage: true }),
      },
      {
        name: `an uninterrupted ordered page and tie settle before returning`,
        enters: [uninterrupted],
        build: (base) => ({ ...base, replaceDuringPage: false }),
      },
    ],
  },
  model: modelOrderedSourceTruncate,
  driver: driveOrderedSourceTruncate,
  check: checkOrderedSourceTruncate,
  reached: reachedOrderedSourceTruncate,
  calibrations: [
    {
      name: `preload stays pending after the completed replacement publishes`,
      law: `Pre-truncate ordered requests start no continuation`,
      history: {
        constructed: `a synchronous ordered page replaces its source before returning`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `preloadAfterSettlement`
            ? { ...entry, value: `pending` }
            : entry,
        ),
    },
    {
      name: `preload fulfills before the replacement rows publish`,
      law: `Pre-truncate ordered requests start no continuation`,
      history: {
        constructed: `a synchronous ordered page replaces its source before returning`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `preloadPublication`
            ? { ...entry, value: { ...(entry.value as object), rows: [] } }
            : entry,
        ),
    },
  ],
})

oracleProperty<
  OrderedSourceReadHistory,
  ReturnType<typeof modelOrderedSourceRead>
>({
  id: `ordered-source-loader.snapshot-read-authority`,
  label: ({ ending }) => ending,
  law: {
    statement: orderedSourceReadLaw,
    authority: `query/live/ARCHITECTURE.md, Ordered requests, continuation, and recovery, and Replay participants and failure.`,
    limits: `One literal-true ordered page, a real indexed local snapshot read, one same-run source truncate and the next finite provider call. Node and Chromium compare that call before replay starts.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts#CollectionSubscription.readOrderedSnapshot',
  ],
  histories: {
    arbitrary: orderedSourceReadArbitrary(),
    runs: 12,
    fixedSeeds: [2241],
    states: orderedSourceReadEndings,
    constructed: orderedSourceReadEndings.map((ending) => ({
      name: ending,
      enters: [ending],
      build: (base) => ({ ...base, ending }),
    })),
  },
  model: modelOrderedSourceRead,
  driver: driveOrderedSourceRead,
  check: checkOrderedSourceRead,
  reached: reachedOrderedSourceRead,
  calibrations: [
    {
      name: `a replacement read supplies the next cursor`,
      law: orderedSourceReadLaw,
      history: { constructed: `replaced read returns` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `next provider request`
            ? {
                ...entry,
                value: [
                  { role: `page`, limit: 1, cursor: false, offset: 0 },
                  { role: `page`, limit: 1, cursor: true, offset: 1 },
                ],
              }
            : entry,
        ),
    },
  ],
})

oracleProperty({
  id: `ordered-source-loader.held-widening`,
  law: {
    statement: `A synchronous refill's tie waits when its local ordered read starts a widening whose page is still pending.`,
    authority: `query/live/ARCHITECTURE.md, Ordered requests, continuation, and recovery, and Atomic window publication.`,
    limits: `One ordered anti-join starts on a settled first page and one synchronous refill. A public custom index read may widen the window from one row to two, three, or four.`,
  },
  owns: ['src/query/live/ordered-source-loader.ts'],
  histories: {
    arbitrary: orderedSourceWideningArbitrary(),
    runs: 12,
    fixedSeeds: [2241],
    states: [stagedTieWithHeldPage],
    constructed: [
      {
        name: `a local read starts a held widening while a tie is owed`,
        enters: [stagedTieWithHeldPage],
        build: (base) => ({ ...base, widenWhileReading: true }),
      },
    ],
  },
  model: modelOrderedSourceWidening,
  driver: driveOrderedSourceWidening,
  check: checkOrderedSourceWidening,
  reached: reachedOrderedSourceWidening,
  calibrations: [
    {
      name: `the replacement page settles without issuing the required rank-two tie`,
      law: `An ordered tie waits behind a pending page`,
      history: {
        constructed: `a local read starts a held widening while a tie is owed`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `rankTwoTieAfterRelease`
            ? { ...entry, value: false }
            : entry,
        ),
    },
    {
      name: `the widened window publishes while its caller remains pending`,
      law: `An ordered tie waits behind a pending page`,
      history: {
        constructed: `a local read starts a held widening while a tie is owed`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `wideningAfterSettlement`
            ? { ...entry, value: `pending` }
            : entry,
        ),
    },
    {
      name: `the widening promise fulfills with the prior window still visible`,
      law: `An ordered tie waits behind a pending page`,
      history: {
        constructed: `a local read starts a held widening while a tie is owed`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `wideningPublication`
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  window: { offset: 0, limit: 1 },
                },
              }
            : entry,
        ),
    },
  ],
})
