import { oracleProperty, violation } from '../../db/tests/oracle-property'
import {
  completedSeedReinsertReloadRegime,
  keptMetadataDurabilityBatch,
  keptMetadataDurabilityInputArbitrary,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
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
import type { OwedSessionRun } from './sync-metadata-session-runs'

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
