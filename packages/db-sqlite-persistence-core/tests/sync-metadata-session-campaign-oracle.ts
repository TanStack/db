import { oracleProperty, violation } from '../../db/tests/oracle-property'
import {
  completedSeedReinsertReloadRegime,
  keptMetadataDurabilityBatch,
  keptMetadataDurabilityInputArbitrary,
  peerMetadataObservationBatch,
  peerMetadataObservationInputArbitrary,
  peerMetadataObservationReached,
  peerMetadataObservationStates,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  readHoldDurabilityBatch,
  readHoldDurabilityCaseNames,
  readHoldDurabilityInputArbitrary,
  seedReinsertReloadHistory,
  seedReinsertReloadInputArbitrary,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
  sessionRuns,
} from './sync-metadata-session-runs'
import type { Observation } from '../../db/tests/oracle-property'
import type {
  SeedReinsertReloadInput,
  SessionAction,
  SessionGrammar,
  runSessionHistory,
} from '../../db/tests/sync-metadata-session-oracle'
import type { OwedSessionRun, SessionRun } from './sync-metadata-session-runs'

/**
 * Both receiving drivers run the same generated properties. The shared
 * oracle owns its histories, completed-state classifier and comparison;
 * each host supplies its unchanged runHistory and the production code it
 * owns. Each property registers its fixed-seed and random campaigns, and
 * replays through the framework's own selection.
 */
const productionPaths = [
  persistedPeerGrammar,
  persistedPeerFullGrammar,
  persistedPeerOnDemandGrammar,
]
type RunHistory = (
  history: ReadonlyArray<SessionAction>,
  productionPath: SessionGrammar,
) => ReturnType<typeof runSessionHistory>

/**
 * A source insert can be visible to an inner transaction before it commits;
 * the inner equal re-insert keeps metadata without writing it (D9 and D18),
 * and a later named or unknown-author reload follows D11, D15 and D18. Each
 * history runs through the three peer production paths.
 *
 * Reach on each production path: the inner commit ran; the closing named
 * (`row`) or full-reload (`reload`) notice ran with every authored action;
 * and the completed kept-seed reload, a full reload after an implicit inner
 * re-insert while the enclosing write is unaccepted, over a bare key-1 seed
 * (which only the cached row distinguishes from absence) or a seed with
 * metadata. The classifier is `completedSeedReinsertReloadRegime`.
 *
 * Construction: each state is forced through the history's own choices.
 * `notice` selects the named or full-reload notice. A completed kept-seed
 * reload needs the full-reload notice, implicit inner re-inserts, an
 * enclosing transaction that does not commit (it stays open or is
 * cancelled), and the seed shape: bare on key 1, or with metadata. The other
 * choices stay generated. The completed states were required only in the
 * fixed campaign before (random 40 histories reach the bare key-1
 * conjunction with probability about 1/24 each); construction now requires
 * them in every campaign.
 */
export function registerSeedReinsertReloadProperty({
  property,
  runHistory,
  owns,
}: {
  property: string
  runHistory: RunHistory
  owns: ReadonlyArray<string>
}): void {
  const stateName = (productionPath: string, name: string) =>
    `${productionPath}: ${name}`
  const forAllPaths = (name: string) =>
    productionPaths.map((productionPath) =>
      stateName(productionPath.name, name),
    )
  const states = productionPaths.flatMap((productionPath) =>
    [
      `inner commit`,
      `row`,
      `reload`,
      `completed kept bare seed reload`,
      `completed kept non-bare seed reload`,
    ].map((name) => stateName(productionPath.name, name)),
  )
  const keptSeedReload = (
    input: SeedReinsertReloadInput,
    bare: boolean,
  ): SeedReinsertReloadInput => ({
    ...input,
    notice: `reload`,
    innerMetadata: false,
    ending: input.ending === `commit` ? `open` : input.ending,
    bare,
    ...(bare ? { key: 1 as const } : {}),
  })
  // Keep each builder's obligations through resolution, including its draws in
  // the generated unit. Only completed real receiving runs produce reach facts;
  // the shared session comparison remains the first judge of their results.
  const requiredInputs = new WeakMap<
    SeedReinsertReloadInput,
    ReadonlyArray<string>
  >()
  const requiredHistories = new WeakMap<
    Array<SessionAction>,
    ReadonlyArray<string>
  >()
  const requiring = (
    input: SeedReinsertReloadInput,
    requiredStates: ReadonlyArray<string>,
  ) => {
    requiredInputs.set(input, requiredStates)
    return input
  }
  const reachLaw = `Every constructed seed/re-insert/reload history completes its named receiving comparisons.`
  const observedStates = (trace: ReadonlyArray<Observation>) =>
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value as string)
  const completedStates = (
    history: Array<SessionAction>,
    trace: ReadonlyArray<Observation>,
  ) => {
    const innerCommit = history.findIndex((action) => action.type === `commit`)
    const last = history.at(-1)!
    return sessionRuns(trace).flatMap((run) => {
      const completed = completedSeedReinsertReloadRegime(history, {
        mismatch:
          run.mismatch === null
            ? undefined
            : {
                step: 0,
                action: `settle`,
                law: run.mismatch.law,
                expected: null,
                actual: null,
              },
        steps: run.steps,
      })
      return [
        ...(run.steps > innerCommit
          ? [stateName(run.path, `inner commit`)]
          : []),
        ...(last.type === `peer` && run.steps === history.length
          ? [stateName(run.path, last.notice)]
          : []),
        ...(completed === undefined ? [] : [stateName(run.path, completed)]),
      ]
    })
  }
  oracleProperty<
    SeedReinsertReloadInput,
    Array<OwedSessionRun>,
    Array<SessionAction>
  >({
    id: property,
    law: {
      statement: `Source metadata reads, consumer rows and durable metadata agree with the session model at every checkpoint of a seed, outer insert over the seed, inner equal re-insert and later named or full-reload notice, on every peer production path: keeping metadata in this tab does not make it durable.`,
      authority: `Sync metadata session oracle decisions D9, D11, D15 and D18 (packages/db/tests/sync-metadata-session-oracle.ts, seedReinsertReloadHistoryArbitrary).`,
      limits: `Store and read holds are excluded because their pending work blocks peer notices; the general session grammar covers them. One sync run per history.`,
    },
    owns: [...owns],
    histories: {
      arbitrary: seedReinsertReloadInputArbitrary,
      runs: 40,
      fixedSeeds: [527962096],
      states,
      constructed: [
        {
          name: `named notice`,
          enters: [...forAllPaths(`inner commit`), ...forAllPaths(`row`)],
          build: (input) =>
            requiring({ ...input, notice: `row` }, [
              ...forAllPaths(`inner commit`),
              ...forAllPaths(`row`),
            ]),
        },
        {
          name: `full-reload notice`,
          enters: [...forAllPaths(`inner commit`), ...forAllPaths(`reload`)],
          build: (input) =>
            requiring({ ...input, notice: `reload` }, [
              ...forAllPaths(`inner commit`),
              ...forAllPaths(`reload`),
            ]),
        },
        {
          name: `completed kept bare seed reload`,
          enters: forAllPaths(`completed kept bare seed reload`),
          build: (input) =>
            requiring(
              keptSeedReload(input, true),
              forAllPaths(`completed kept bare seed reload`),
            ),
        },
        {
          name: `completed kept non-bare seed reload`,
          enters: forAllPaths(`completed kept non-bare seed reload`),
          build: (input) =>
            requiring(
              keptSeedReload(input, false),
              forAllPaths(`completed kept non-bare seed reload`),
            ),
        },
      ],
    },
    resolve: (input) => {
      const history = seedReinsertReloadHistory(input)
      const obligations = requiredInputs.get(input)
      if (obligations) requiredHistories.set(history, obligations)
      return history
    },
    model: (history) =>
      productionPaths.map((productionPath) => ({
        path: productionPath.name,
        name: `seed/re-insert/reload`,
        actions: history.length,
      })),
    driver: async (history, observe) => {
      const trace: Array<Observation> = []
      const record: typeof observe = (checkpoint, value) => {
        trace.push({ checkpoint, value })
        observe(checkpoint, value)
      }
      for (const productionPath of productionPaths)
        await observeSessionRun(
          record,
          {
            path: productionPath.name,
            name: `seed/re-insert/reload`,
            actions: history.length,
          },
          history,
          () => runHistory(history, productionPath),
        )
      for (const state of completedStates(history, trace))
        observe(`reach`, state)
    },
    check: (history, observations, owed) => {
      const result = checkSessionRuns(observations, owed)
      if (result.kind === `violation`) return result
      const reached = observedStates(observations)
      const missing =
        requiredHistories
          .get(history)
          ?.filter((state) => !reached.includes(state)) ?? []
      return missing.length
        ? violation(
            `receiving reach`,
            `Missing ${missing.join(`, `)}`,
            reachLaw,
          )
        : result
    },
    reached: (_history, trace) => observedStates(trace),
    calibrations: [
      ...sessionRunCalibrations().map((calibration) => ({
        ...calibration,
        history: { constructed: `named notice` },
      })),
      ...[
        `named notice`,
        `full-reload notice`,
        `completed kept bare seed reload`,
        `completed kept non-bare seed reload`,
      ].map((name) => ({
        name: `${name}: rejects missing receiving reach`,
        law: reachLaw,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
}

/**
 * D9 separates keeping metadata in this tab from writing it; D18 says that
 * storing a row over a DbClient seed stores only the row; D15 lets an
 * unknown reload expose differing durable metadata. Every generated batch
 * reaches every write/seed/metadata/notice premise on each production path,
 * so every generated history is the construction that enters every declared
 * state; the seed shape, timing and repeats still vary. Drivers own their
 * real entry point and recovery evidence: `extraStates` and `extraReached`
 * name a host's own reach facts, read from each completed run's result.
 */
export function registerKeptMetadataDurabilityProperty({
  property,
  runHistory,
  owns,
  extraStates = [],
  extraReached = () => [],
  timeout,
}: {
  property: string
  runHistory: RunHistory
  owns: ReadonlyArray<string>
  extraStates?: ReadonlyArray<string>
  extraReached?: (
    productionPath: SessionGrammar,
    result: Awaited<ReturnType<typeof runSessionHistory>>,
  ) => ReadonlyArray<string>
  timeout: number
}): void {
  type Batch = ReturnType<typeof keptMetadataDurabilityBatch>
  type Case = Batch[number]
  const caseName = ({ write, bare, metadata, notice }: Case) =>
    `${write}: ${bare ? `bare` : `metadata`} seed: ${metadata ? `explicit` : `implicit`}: ${notice}`
  const stateName = (productionPath: string, name: string) =>
    `${productionPath}: ${name}`
  const caseNames = ([`update`, `reinsert`, `inner-reinsert`] as const).flatMap(
    (write) =>
      [false, true].flatMap((bare) =>
        [false, true].flatMap((metadata) =>
          ([`none`, `row`, `reload`] as const).map((notice) =>
            caseName({ write, bare, metadata, notice, history: [] }),
          ),
        ),
      ),
  )
  const states = [
    ...productionPaths.flatMap((productionPath) =>
      caseNames.map((name) => stateName(productionPath.name, name)),
    ),
    ...extraStates,
  ]
  const owedRuns = (batch: Batch): Array<OwedSessionRun> =>
    productionPaths.flatMap((productionPath) =>
      batch.map((entry) => ({
        path: productionPath.name,
        name: caseName(entry),
        actions: entry.history.length,
      })),
    )
  oracleProperty<
    { narrow: boolean; seedInside: boolean; repeats: number },
    Array<OwedSessionRun>,
    Batch
  >({
    id: property,
    law: {
      statement: `Tab-local and durable metadata stay distinct: cross updates and equal re-inserts with implicit keeps and explicit writes, before no notice, a named notice or a full reload, leave source reads, consumer rows and durable metadata equal to the session model at every checkpoint on every peer production path.`,
      authority: `Sync metadata session oracle decisions D9, D15 and D18 (packages/db/tests/sync-metadata-session-oracle.ts, keptMetadataDurabilityHistoriesArbitrary).`,
      limits: `Key 1 with one peer key; one sync run per history; store and read holds are outside this batch.`,
    },
    owns: [...owns],
    histories: {
      arbitrary: keptMetadataDurabilityInputArbitrary,
      runs: 8,
      fixedSeeds: [2220031],
      states,
      constructed: [
        {
          name: `every write/seed/metadata/notice case on every production path`,
          enters: states,
          build: (input) => input,
        },
      ],
      // The construction is the identity: every generated batch already
      // enters every declared state, so the generated unit's 8 histories
      // explore it, and the constructed unit only makes that reach required.
      // One base keeps that gate. Five would replay the generated unit's
      // grammar four more times per campaign at about 10 s each on the
      // persisted path (register M, 2026-11-17, "Random bases at today's
      // cost for expensive oracles"); the random-seed unit still draws its
      // base from a fresh seed on every run.
      bases: 1,
    },
    resolve: keptMetadataDurabilityBatch,
    model: owedRuns,
    driver: async (batch, observe) => {
      for (const productionPath of productionPaths)
        for (const entry of batch)
          await observeSessionRun(
            observe,
            {
              path: productionPath.name,
              name: caseName(entry),
              actions: entry.history.length,
            },
            entry.history,
            () => runHistory(entry.history, productionPath),
            (result) => extraReached(productionPath, result),
          )
    },
    check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
    reached: (_batch, trace) =>
      completedSessionRuns(trace).flatMap((run) => [
        stateName(run.path, run.name),
        ...(run.facts ?? []),
      ]),
    calibrations: sessionRunCalibrations(),
    timeout,
  })
}

type ReadHoldBatch = ReturnType<typeof readHoldDurabilityBatch>
type ReadHoldCase = ReadHoldBatch[number]

function unhydratedPartialUpdatesState(history: ReadonlyArray<SessionAction>) {
  const seedIndex = history.findIndex((action) => action.type === `seed`)
  const writes = history.filter((action) => action.type !== `seed`)
  const first = writes[1]
  const remainder = writes.slice(4, -1)
  if (
    writes[0]?.type !== `begin` ||
    first?.type !== `upsert` ||
    first.key !== 1 ||
    first.metadata ||
    !first.forceUpdate ||
    writes[2]?.type !== `commit` ||
    writes[3]?.type !== `begin` ||
    writes.at(-1)?.type !== `commit` ||
    remainder.length === 0 ||
    !remainder.every(
      (action) =>
        action.type === `upsert` && action.key === 1 && !action.metadata,
    )
  )
    return undefined
  if (seedIndex < 0) return `unhydrated partial updates: no seed`
  const seed = history[seedIndex]
  if (
    writes.length !== history.length - 1 ||
    seed?.type !== `seed` ||
    seed.key !== 1 ||
    !seed.bare
  )
    return undefined
  if (seedIndex === 0) return `unhydrated partial updates: early seed`
  if (seedIndex === 3) return `unhydrated partial updates: late seed`
  return undefined
}

/**
 * Identify the premise from the actions that a completed run executed. The
 * authored case name is only the obligation. A failed read needs an actual
 * read hold, a commit inside the hold and a later release. Distinguish
 * abandonment, seed order and metadata authority by their own actions.
 */
function readHoldState({ grammar, history, preloadDemand }: ReadHoldCase) {
  const holdIndex = history.findIndex((action) => action.type === `hold`)
  if (holdIndex < 0 && grammar.unhydratedCached && !preloadDemand)
    return unhydratedPartialUpdatesState(history)
  const hold = history[holdIndex]
  if (hold?.type !== `hold` || !hold.read || hold.store) return undefined
  const releaseIndex = history.findIndex(
    (action, index) => index > holdIndex && action.type === `release`,
  )
  if (releaseIndex < 0) return undefined
  const before = history.slice(0, holdIndex)
  const during = history.slice(holdIndex + 1, releaseIndex)
  const after = history.slice(releaseIndex + 1)
  const commit = during.findIndex((action) => action.type === `commit`)
  if (commit < 0) return undefined

  const seedBefore = before.find((action) => action.type === `seed`)
  const seedAfter = after.find((action) => action.type === `seed`)
  const seedForm = seedBefore?.bare ? `bare` : `metadata`
  const writesBeforeHold = before.findIndex(
    (action) => action.type === `upsert` && !action.metadata,
  )
  const committedBeforeHold = before.findIndex(
    (action, index) => index > writesBeforeHold && action.type === `commit`,
  )

  if (!hold.readFails) {
    if (!preloadDemand || !grammar.cached || !seedBefore) return undefined
    const beforeCommit = during.slice(0, commit)
    const afterCommit = during.slice(commit + 1)
    if (
      beforeCommit.some(
        (action) => action.type === `upsert` && action.metadata,
      ) &&
      afterCommit.some(
        (action) => action.type === `seed` && action.bare !== seedBefore.bare,
      ) &&
      afterCommit.at(-1)?.type === `abandon`
    )
      return `abandoned explicit write: ${seedForm} seed`
    if (
      beforeCommit.some(
        (action) => action.type === `insertOverSeed` && !action.metadata,
      ) &&
      beforeCommit.some(
        (action) => action.type === `reinsert` && !action.metadata,
      ) &&
      afterCommit[0]?.type === `cancel` &&
      afterCommit.some((action) => action.type === `rowSet`) &&
      afterCommit.at(-1)?.type === `commit`
    )
      return `applied keep then explicit repair: ${seedForm} seed`
    return undefined
  }

  const update = during
    .slice(0, commit)
    .find((action) => action.type === `upsert`)
  if (!update) return undefined
  if (preloadDemand && grammar.cached) {
    if (
      !update.metadata &&
      seedBefore &&
      before.indexOf(seedBefore) < writesBeforeHold &&
      committedBeforeHold >= 0 &&
      seedAfter !== undefined &&
      seedAfter.bare !== seedBefore.bare
    )
      return `failed read over seeded row: implicit keep (${seedForm} seed)`
    return undefined
  }

  if (!grammar.unhydratedCached || preloadDemand) return undefined
  if (
    hold.optimistic &&
    before.length === 0 &&
    update.forceUpdate &&
    !update.metadata &&
    during.at(-1)?.type === `abandon`
  )
    return `abandoned partial update after a failed read with a pending optimistic insert`
  if (before.length === 0 && update.forceUpdate && seedAfter) {
    if (update.metadata)
      return `failed read unhydrated baseline recovery: explicit metadata`
    if (after.some((action) => action.type === `seed` && action.bare))
      return `failed read unhydrated baseline recovery: implicit keep`
  }
  if (update.metadata || writesBeforeHold < 0 || committedBeforeHold < 0)
    return undefined
  if (!seedBefore)
    return `failed read after partial source update without a seed: implicit keep`
  const seedIndex = before.indexOf(seedBefore)
  if (seedIndex > committedBeforeHold)
    return `failed read after late ${seedForm} seed on unhydrated row: implicit keep`
  if (seedBefore.bare && seedIndex < writesBeforeHold)
    return `failed read over unhydrated bare seed: implicit keep`
  return undefined
}

const readHoldReachLaw = `every declared read-hold state is reached`

/**
 * Every generated batch owes every declared premise on this receiver.
 * Check the facts for each batch as well as reporting them to the framework,
 * which separately enforces the constructed history's reach.
 */
export function registerReadHoldDurabilityProperty({
  property,
  runHistory,
  owns,
  limits,
  timeout,
  bases,
  constructionName = `read-hold application, abandonment, and failed-load baseline recovery`,
}: {
  property: string
  runHistory: (
    history: ReadonlyArray<SessionAction>,
    grammar: SessionGrammar,
    preloadDemand: boolean,
  ) => ReturnType<typeof runSessionHistory>
  owns: ReadonlyArray<string>
  limits: string
  timeout: number
  bases?: number
  constructionName?: string
}): void {
  const states = [...readHoldDurabilityCaseNames]
  const owedRun = ({
    name,
    grammar,
    history,
  }: ReadHoldCase): OwedSessionRun => ({
    path: grammar.name,
    name,
    actions: history.length,
  })
  const reached = (trace: Parameters<typeof completedSessionRuns>[0]) =>
    completedSessionRuns(trace).flatMap((run) =>
      run.facts?.includes(run.name) ? [run.name] : [],
    )

  oracleProperty<
    { narrow: boolean; repeats: number },
    Array<OwedSessionRun>,
    ReadHoldBatch
  >({
    id: property,
    law: {
      statement: `Buffered commits during a storage read hold preserve metadata through application, abandonment, and failed-load recovery. A late seed that supplies no row leaves the durable merge base of a partial update intact. Source reads and durable metadata traces agree with the model at each unheld cut. Durable rows agree at settlement.`,
      authority: `Sync metadata session decisions D4, D5, D9, D12, D18, D21 and D22 (packages/db/tests/sync-metadata-session-oracle.ts) and issue #2341.`,
      limits,
    },
    owns: [...owns],
    histories: {
      arbitrary: readHoldDurabilityInputArbitrary,
      runs: 8,
      fixedSeeds: [2220039],
      states,
      constructed: [
        { name: constructionName, enters: states, build: (input) => input },
      ],
      bases,
    },
    resolve: readHoldDurabilityBatch,
    model: (batch) => batch.map(owedRun),
    driver: async (batch, observe) => {
      for (const entry of batch) {
        const { history, grammar, preloadDemand } = entry
        await observeSessionRun(
          observe,
          owedRun(entry),
          history,
          () => runHistory(history, grammar, preloadDemand),
          () => {
            const state = readHoldState(entry)
            return state === undefined ? [] : [state]
          },
        )
      }
    },
    check: (_batch, trace, owed) => {
      const refinement = checkSessionRuns(trace, owed)
      if (refinement.kind !== `pass`) return refinement
      const entered = new Set(reached(trace))
      const missing = states.filter((state) => !entered.has(state))
      return missing.length === 0
        ? refinement
        : violation(`reach`, `missing ${missing.join(`, `)}`, readHoldReachLaw)
    },
    reached: (_batch, trace) => reached(trace),
    calibrations: [
      ...sessionRunCalibrations<
        { narrow: boolean; repeats: number },
        ReadHoldBatch
      >(),
      {
        name: `a constructed run omits a required failed-read premise`,
        law: readHoldReachLaw,
        difference: `failed read after late metadata seed on unhydrated row: implicit keep`,
        history: { constructed: constructionName },
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `run`) return entry
            const run = entry.value as SessionRun
            if (
              run.name !==
              `failed read after late metadata seed on unhydrated row: implicit keep`
            )
              return entry
            return { ...entry, value: { ...run, facts: [] } }
          }),
      },
    ],
    timeout,
  })
}

type PeerMetadataBatch = ReturnType<typeof peerMetadataObservationBatch>
const peerMetadataConstruction = `named and unknown observations over both seed forms`
const peerMetadataReachLaw = `every declared peer metadata observation is reached`

/**
 * Each generated batch varies the seed shape and its predecessor while
 * exercising both metadata forms on all three receiving paths. Each completed
 * run records the premise from its legal executed actions, so a label alone
 * cannot claim coverage. The native host supplies actual coordinator notices.
 */
export function registerPeerMetadataObservationProperty({
  property,
  runHistory,
  owns,
}: {
  property: string
  runHistory: RunHistory
  owns: ReadonlyArray<string>
}): void {
  const state = (path: string, name: string) => `${path}: ${name}`
  const states = productionPaths.flatMap(({ name: path }) =>
    peerMetadataObservationStates.map((name) => state(path, name)),
  )
  const owedRun = (
    path: string,
    entry: PeerMetadataBatch[number],
  ): OwedSessionRun => ({
    path,
    name: entry.name,
    actions: entry.history.length,
  })
  const reached = (trace: Parameters<typeof completedSessionRuns>[0]) =>
    completedSessionRuns(trace).flatMap((run) =>
      run.facts?.includes(run.name) ? [state(run.path, run.name)] : [],
    )
  oracleProperty<
    { narrow: boolean; earlierSeed: boolean },
    Array<OwedSessionRun>,
    PeerMetadataBatch
  >({
    id: property,
    law: {
      statement: `After an unknown notice, a completed storage observation resolves the keys it compared. Named notices preserve newer seed metadata for those keys. A new unknown notice, or a named update that ends a held seed's row authority, can still establish differing durable metadata.`,
      authority: `Sync metadata session decisions D5, D13, D15 and D18 (docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md).`,
      limits: `Two rows in one sync run with eager partial, eager full, or on-demand sync. The named updates reach storage through normal coordinator behavior.`,
    },
    owns: [...owns],
    histories: {
      arbitrary: peerMetadataObservationInputArbitrary,
      runs: 8,
      fixedSeeds: [2220047],
      states,
      constructed: [
        {
          name: peerMetadataConstruction,
          enters: states,
          build: (input) => input,
        },
      ],
      bases: 1,
      fixed: [
        {
          // This history failed in CI on https://github.com/TanStack/db/pull/2493.
          name: `an unrelated named notice preserves a bare seed after an observed reload`,
          history: { narrow: false, earlierSeed: false },
        },
      ],
    },
    resolve: peerMetadataObservationBatch,
    model: (batch) =>
      productionPaths.flatMap(({ name }) =>
        batch.map((entry) => owedRun(name, entry)),
      ),
    driver: async (batch, observe) => {
      for (const productionPath of productionPaths)
        for (const entry of batch)
          await observeSessionRun(
            observe,
            owedRun(productionPath.name, entry),
            entry.history,
            () => runHistory(entry.history, productionPath),
            () => {
              const premise = peerMetadataObservationReached(entry.history)
              return premise === undefined ? [] : [premise]
            },
          )
    },
    check: (_batch, trace, owed) => {
      const refinement = checkSessionRuns(trace, owed)
      if (refinement.kind !== `pass`) return refinement
      const entered = new Set(reached(trace))
      const missing = states.filter((name) => !entered.has(name))
      return missing.length === 0
        ? refinement
        : violation(
            `reach`,
            `missing ${missing.join(`, `)}`,
            peerMetadataReachLaw,
          )
    },
    reached: (_batch, trace) => reached(trace),
    calibrations: [
      ...sessionRunCalibrations<
        { narrow: boolean; earlierSeed: boolean },
        PeerMetadataBatch
      >().map((calibration) => ({
        ...calibration,
        history: { constructed: peerMetadataConstruction },
      })),
      {
        name: `a construction omits one peer metadata observation`,
        law: peerMetadataReachLaw,
        history: { constructed: peerMetadataConstruction },
        corrupt: (trace) => {
          const firstRun = trace.findIndex(
            (entry) => entry.checkpoint === `run`,
          )
          return trace.map((entry, index) =>
            index === firstRun
              ? {
                  ...entry,
                  value: { ...(entry.value as SessionRun), facts: [] },
                }
              : entry,
          )
        },
      },
    ],
    timeout: 120_000,
  })
}
