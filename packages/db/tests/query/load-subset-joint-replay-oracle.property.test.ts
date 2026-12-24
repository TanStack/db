/**
 * This oracle owns when a truncate replacement publishes to the live queries
 * over an on-demand source, checked on each live query's rows at every
 * publication callback and after every drained action. It owns
 * `createCollection`, `createLiveQueryCollection` and `createTransaction`.
 *
 * ```ts
 * begin(); truncate(); write(row); commit() // → each live query keeps its last complete rows until its current loads and accepted receipts settle
 * loadSubset(options)                       // → no longer gates publication when options.signal aborted, even while its promise is pending
 *                                           // → the last complete rows stay, and later ordinary writes stay private, when it rejects
 * peer.cleanup()                            // → the other live query no longer waits on the peer's replay work
 * source.cleanup()                          // → rejects while a live query reads it
 * ```
 *
 * A truncate replacement owes every current participant and accepted receipt.
 * Under #2168 and architecture law 16, abort ends an obsolete load for core,
 * even while its provider promise remains pending. Failure leaves the last complete publication visible;
 * ordinary later writes cannot supply the missing authority. Each live-query
 * owner has its own publication barrier; a peer holds no authority over it. Retiring one
 * logical owner removes only its obligations. Cleanup terminates old graphs.
 * Authority: live/ARCHITECTURE.md, Replay participants and failure, normative
 * laws 7, 9 and 14; types.ts LoadSubsetFn and SyncAppliedReceipt.
 *
 * The scientific model below retains authored snapshots, active logical
 * owners, outstanding participant obligations, receipt application and failure.
 * It knows no replay queues, graph counters, source cursors or page chains.
 * Its attempt number names authored work, not a production generation token.
 * The driver maps these facts onto real sync commits, two live-query owners,
 * actual optimistic holds and adapter promises. Every publication callback and
 * every drained semantic action compares public rows with the last complete
 * model snapshot. Cleanup abandons accepted work and closes the old model.
 *
 * Grammar controls: 1–4 rows, signed row values, independently permuted current
 * participant settlement, obsolete success/AbortError, owner retirement before
 * or after retry acceptance, 1–3 ordinary revisions after failure, and cleanup
 * before/after releasing its held receipt. Each history reconstructs the known
 * overlap and failed-write witnesses; removing overlap, failure, receipt holds
 * or retirement removes its corresponding distinguishing checkpoint. Starting
 * a request-scoped write after observing abort is excluded. Limits: one source,
 * two full filtered owners, no joined/includes graph or throwing callbacks.
 *
 * The failed replay varies three more ways. The main owner's load either
 * rejects or throws while it starts; law 16 makes a synchronous throw a
 * rejection, so the model settles it as a failure at that moment. The
 * replay's accepted write comes before the failure or only after it, so the
 * failed owner keeps its last complete publication whether or not the source
 * already holds part of the replacement. The peer's own load succeeds or
 * fails: a peer that succeeds publishes the replacement while the failed
 * owner still shows its last complete publication, because each owner has
 * its own barrier. In the after-failure order the peer settles after the
 * accepted write, so every successful replay has accepted rows.
 */
import fc from 'fast-check'
import { expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { createLiveQueryCollection, eq } from '../../src/query/index.js'
import { PropRef } from '../../src/query/ir.js'
import { createTransaction } from '../../src/transactions.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { flushPromises, withOracleCleanup } from '../utils.js'
import {
  ReplayPublicationModel,
  normalize,
} from './replay-publication-oracle.js'
import type { Owner, PublicRow } from './replay-publication-oracle.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type {
  ChangeMessage,
  LoadSubsetOptions,
  SyncAppliedReceipt,
  SyncConfig,
} from '../../src/types.js'

type Row = { id: string; version: number; value: number; kind: `data` | `hold` }
type Scenario = {
  count: number
  value: number
  mainFirst: boolean
  obsoleteRejects: boolean
  retireBeforeAccept: boolean
  ordinaryWrites: number
  releaseBeforeCleanup: boolean
  failureMode: `reject` | `throw`
  writeBeforeFailure: boolean
  peerFails: boolean
}
const scenario = fc.record({
  count: fc.integer({ min: 1, max: 4 }),
  value: fc.integer({ min: -20, max: 20 }),
  mainFirst: fc.boolean(),
  obsoleteRejects: fc.boolean(),
  retireBeforeAccept: fc.boolean(),
  ordinaryWrites: fc.integer({ min: 1, max: 3 }),
  releaseBeforeCleanup: fc.boolean(),
  failureMode: fc.constantFrom(`reject` as const, `throw` as const),
  writeBeforeFailure: fc.boolean(),
  peerFails: fc.boolean(),
})

/**
 * `corruptPeer` is the calibration's wrong observation: at the cut after the
 * peer's successful settlement beside a failed main owner, it reports the
 * main owner's retained rows as the peer's, as a design in which one owner's
 * failed replay holds its peer would show.
 */
async function runHistory(h: Scenario, corruptPeer = false) {
  const rows = (version: number): Array<Row> =>
    Array.from({ length: h.count }, (_, i) => ({
      id: `row${i}`,
      version,
      value: h.value + i + version,
      kind: `data`,
    }))
  const model = new ReplayPublicationModel(rows(1))
  const failures: Array<unknown> = []
  let action = `initial`
  const reaches = new Set<string>()
  let operations!: Parameters<SyncConfig<Row>[`sync`]>[0]
  let run = 0
  let firstLoad = true
  let currentAttempt = 0
  // While the failing replay starts, the main owner's load throws in throw mode.
  let failingStart = false
  let peerSucceededBesideFailure = false
  const loads: Array<{
    owner: Owner
    attempt: number
    options: LoadSubsetOptions
    outcome: ReturnType<typeof createDeferred<boolean>>
    done: Promise<void>
    settled: boolean
    receipts: Array<SyncAppliedReceipt>
  }> = []
  const subscriptions = new Map<LoadSubsetOptions[`subscription`], Owner>()
  const activeQueries: Array<{ cleanup: () => Promise<void> }> = []
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (controls) => {
        operations = controls
        run++
        firstLoad = true
        controls.markReady()
        return {
          loadSubset: (options) => {
            let owner = subscriptions.get(options.subscription)
            if (!owner) {
              owner = subscriptions.size === 0 ? `main` : `peer`
              subscriptions.set(options.subscription, owner)
            }
            if (currentAttempt === 0 || run > 1) {
              if (firstLoad) {
                firstLoad = false
                controls.begin()
                for (const value of rows(run > 1 ? 20 : 1))
                  controls.write({ type: `insert`, value })
                return controls.commit()
              }
              return true
            }
            if (failingStart && owner === `main` && h.failureMode === `throw`) {
              // A synchronous throw is a rejection (law 16).
              model.settle(currentAttempt, owner, true)
              reaches.add(`failed-replay-throws-while-starting`)
              throw new Error(`authored replacement threw`)
            }
            const outcome = createDeferred<boolean>()
            const load = {
              owner,
              attempt: currentAttempt,
              options,
              outcome,
              done: Promise.resolve(),
              settled: false,
              receipts: [] as Array<SyncAppliedReceipt>,
            }
            // A conforming adapter cannot report success before its actual
            // establishing receipt. Obsolete work has no later request writes.
            load.done = outcome.promise.then(async (failed) => {
              await Promise.all(load.receipts)
              load.settled = true
              model.settle(load.attempt, load.owner, failed)
              if (failed) throw new Error(`authored replacement failed`)
              if (options.signal?.aborted && h.obsoleteRejects)
                throw new DOMException(`obsolete`, `AbortError`)
            })
            void load.done.catch(() => undefined)
            loads.push(load)
            return load.done
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const createQuery = () =>
    createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .where(({ row }) => eq(row.kind, `data`))
        .select(({ row }) => ({
          id: row.id,
          version: row.version,
          value: row.value,
        })),
    )
  const main = createQuery()
  const peer = createQuery()
  activeQueries.push(main, peer)
  const publications = new Map<Owner, Array<Array<PublicRow>>>([
    [`main`, []],
    [`peer`, []],
  ])
  const record = (owner: Owner, query: typeof main) =>
    query.subscribeChanges(
      () => {
        const observed = normalize(query.toArray)
        publications.get(owner)!.push(observed)
        if (currentAttempt > 0) {
          try {
            oracleAssertion(
              `joint replay publication ${owner} during ${action}`,
              () =>
                expect(
                  observed,
                  `joint replay publication ${owner} during ${action}`,
                ).toEqual(model.visible.get(owner)),
            )
          } catch (error) {
            failures.push(error)
          }
        }
      },
      { includeInitialState: true },
    )
  const mainSubscription = record(`main`, main)
  const peerSubscription = record(`peer`, peer)
  let held: { release: () => void; done: Promise<unknown> } | undefined
  const hold = () => {
    const pending = createDeferred<void>()
    const transaction = createTransaction({ mutationFn: () => pending.promise })
    transaction.mutate(() =>
      source.insert({ id: `hold`, version: 0, value: 0, kind: `hold` }),
    )
    held = { release: pending.resolve, done: transaction.when('settled') }
  }
  const release = async () => {
    if (!held) return
    const pending = held
    held = undefined
    action = `apply held receipt`
    pending.release()
    await pending.done
    await flushPromises()
  }
  const checkpoint = async (label: string) => {
    await flushPromises()
    if (failures.length) throw failures[0]
    oracleAssertion(`joint replay ${label}: main`, () =>
      expect(normalize(main.toArray), `joint replay ${label}: main`).toEqual(
        model.visible.get(`main`),
      ),
    )
    if (model.owners.has(`peer`)) {
      const peerRows =
        corruptPeer && peerSucceededBesideFailure
          ? model.visible.get(`main`)
          : normalize(peer.toArray)
      oracleAssertion(`joint replay ${label}: peer`, () =>
        expect(peerRows, `joint replay ${label}: peer`).toEqual(
          model.visible.get(`peer`),
        ),
      )
    }
  }
  const start = async () => {
    currentAttempt = model.start()
    action = `start replay ${currentAttempt}`
    operations.begin()
    operations.truncate()
    operations.commit()
    await checkpoint(`start ${currentAttempt}`)
  }
  const accept = (version: number) => {
    const id = `receipt${version}`
    action = `accept revision ${version}`
    model.accept(id, rows(version))
    // Without an optimistic hold the commit applies the write before it
    // returns, so its publications happen inside the commit: the model must
    // already know the write applied.
    const appliesInCommit = held === undefined
    if (appliesInCommit) model.apply(id)
    operations.begin()
    for (const value of rows(version))
      operations.write({
        type: source.base.has(value.id) ? `update` : `insert`,
        value,
      })
    const receipt = operations.commit()
    for (const load of loads)
      if (
        load.attempt === currentAttempt &&
        !load.settled &&
        model.owners.has(load.owner)
      )
        load.receipts.push(receipt)
    if (appliesInCommit) {
      if (receipt !== true)
        failures.push(new Error(`an unheld commit returned a pending receipt`))
    } else if (receipt === true) model.apply(id)
    else
      void receipt.then(
        () => model.apply(id),
        () => {
          /* cleanup abandons accepted work */
        },
      )
    return receipt
  }
  const settle = async (attempt: number, failed: boolean) => {
    const owned = loads.filter((load) => load.attempt === attempt)
    const ordered = h.mainFirst ? owned : [...owned].reverse()
    for (const load of ordered) {
      action = `settle ${attempt}:${load.owner}`
      load.outcome.resolve(failed)
      await checkpoint(`settle ${attempt}:${load.owner}`)
    }
  }
  await withOracleCleanup(async () => {
    await Promise.all([main.preload(), peer.preload()])
    oracleAssertion(`runHistory comparison 4`, () =>
      expect(normalize(main.toArray)).toEqual(normalize(rows(1))),
    )
    oracleAssertion(`runHistory comparison 5`, () =>
      expect(normalize(peer.toArray)).toEqual(normalize(rows(1))),
    )
    await start() // A provider promise remains pending after its abort.
    await start() // B is authoritative; A no longer gates publication.
    oracleAssertion(`runHistory comparison 6`, () =>
      expect(loads.filter((load) => load.attempt === 1)).toHaveLength(2),
    )
    oracleAssertion(`runHistory comparison 7`, () =>
      expect(loads.filter((load) => load.attempt === 2)).toHaveLength(2),
    )
    oracleAssertion(`runHistory comparison 8`, () =>
      expect(
        loads
          .filter((load) => load.attempt === 1)
          .every((load) => load.options.signal?.aborted),
      ).toBe(true),
    )
    hold()
    const heldReceipt = accept(3)
    oracleAssertion(`runHistory comparison 9`, () =>
      expect(heldReceipt).toBeInstanceOf(Promise),
    )
    for (const load of loads.filter((candidate) => candidate.attempt === 2))
      load.outcome.resolve(false)
    await checkpoint(`accepted held replacement`)
    oracleAssertion(`runHistory comparison 10`, () =>
      expect(
        loads
          .filter((load) => load.attempt === 2)
          .every((load) => !load.settled),
      ).toBe(true),
    )
    reaches.add(`overlap-with-held-receipt`)
    await release()
    await checkpoint(`newest settles before older`)
    oracleAssertion(`runHistory comparison 11`, () =>
      expect(
        loads
          .filter((load) => load.attempt === 2)
          .every((load) => load.settled),
      ).toBe(true),
    )
    oracleAssertion(`runHistory comparison 12`, () =>
      expect(
        loads
          .filter((load) => load.attempt === 1)
          .every((load) => !load.settled),
      ).toBe(true),
    )
    oracleAssertion(`runHistory comparison 13`, () =>
      expect(normalize(main.toArray)).toEqual(normalize(rows(3))),
    )
    reaches.add(`newest-done-older-aborted`)
    await settle(1, false)
    await checkpoint(`all overlapping work settled`)
    oracleAssertion(`runHistory comparison 14`, () =>
      expect(normalize(main.toArray)).toEqual(normalize(rows(3))),
    )

    // The main owner's replay fails by rejection or by a throw while it
    // starts; the peer's load succeeds or fails on its own.
    failingStart = true
    await start()
    failingStart = false
    const failedAttempt = currentAttempt
    const settleOwner = async (owner: Owner) => {
      const load = loads.find(
        (candidate) =>
          candidate.attempt === failedAttempt && candidate.owner === owner,
      )
      if (!load) return
      const failed = owner === `main` || h.peerFails
      action = `settle ${failedAttempt}:${owner}`
      load.outcome.resolve(failed)
      await checkpoint(`settle ${failedAttempt}:${owner}`)
      if (!failed) {
        peerSucceededBesideFailure = true
        await checkpoint(`peer succeeds beside a failed owner`)
        peerSucceededBesideFailure = false
        reaches.add(`peer-replay-succeeds-beside-failure`)
      }
    }
    if (h.writeBeforeFailure) {
      accept(4)
      for (const owner of h.mainFirst
        ? ([`main`, `peer`] as const)
        : ([`peer`, `main`] as const))
        await settleOwner(owner)
    } else {
      await settleOwner(`main`)
      await checkpoint(`failure before an accepted write`)
      reaches.add(`failure-before-accepted-write`)
      accept(4)
      await checkpoint(`accepted write after failure`)
      await settleOwner(`peer`)
    }
    const failurePublications = publications.get(`main`)!.length
    for (let i = 0; i < h.ordinaryWrites; i++) {
      accept(5 + i)
      await checkpoint(`ordinary write after failure ${i}`)
      oracleAssertion(`runHistory comparison 15`, () =>
        expect(publications.get(`main`)!).toHaveLength(failurePublications),
      )
    }
    reaches.add(`failure-keeps-ordinary-writes-private`)
    await start()
    const retirePeer = async () => {
      model.retire(`peer`)
      peerSubscription.unsubscribe()
      await peer.cleanup()
      await checkpoint(`peer retired`)
    }
    if (h.retireBeforeAccept) await retirePeer()
    accept(10)
    if (!h.retireBeforeAccept) await retirePeer()
    const survivor = loads.find(
      (load) => load.attempt === 4 && load.owner === `main`,
    )!
    survivor.outcome.resolve(false)
    await checkpoint(`surviving owner succeeds`)
    oracleAssertion(`runHistory comparison 16`, () =>
      expect(normalize(main.toArray)).toEqual(normalize(rows(10))),
    )
    reaches.add(`retired-peer-does-not-block-retry`)

    await start()
    hold()
    accept(11)
    if (h.releaseBeforeCleanup) await release()
    model.cleanup()
    // Internal teardown retains the crash boundary. Public cleanup refuses
    // this active dependent under architecture law 14.
    const refusedCleanup = source.cleanup()
    await oracleAssertion(`runHistory comparison 17`, () =>
      expect(refusedCleanup).rejects.toThrow(`dependent(s) read it`),
    )
    await source._lifecycle.cleanup()
    oracleAssertion(`runHistory comparison 18`, () =>
      expect(main.status).toBe(`crashed`),
    )
    await release()
    // Old completions and their errors may release resources but cannot revive
    // the terminal graph. A fresh dependent belongs to the restarted sync run.
    for (const load of loads) load.outcome.resolve(false)
    source.startSyncImmediate()
    const fresh = createQuery()
    activeQueries.push(fresh)
    await fresh.preload()
    await checkpoint(`cleanup and restarted source`)
    oracleAssertion(`runHistory comparison 19`, () =>
      expect(normalize(main.toArray)).toEqual(normalize(rows(10))),
    )
    oracleAssertion(`runHistory comparison 20`, () =>
      expect(main.status).toBe(`crashed`),
    )
    oracleAssertion(`runHistory comparison 21`, () =>
      expect(normalize(fresh.toArray)).toEqual(normalize(rows(20))),
    )
    reaches.add(`cleanup-holds-old-graph-terminal`)
  }, [
    async () => {
      for (const load of loads) load.outcome.resolve(false)
      await release()
    },
    () => mainSubscription.unsubscribe(),
    () => peerSubscription.unsubscribe(),
    async () => {
      for (const query of activeQueries) await query.cleanup()
    },
    () => source.cleanup(),
  ])
  return reaches
}

// Every generated scenario already contains these five phases. The identity
// builder keeps its generated values and schedule choices unchanged. Reach is
// recorded only after the original production helper reaches each checkpoint.
const phaseStates = [
  `overlap-with-held-receipt`,
  `newest-done-older-aborted`,
  `failure-keeps-ordinary-writes-private`,
  `retired-peer-does-not-block-retry`,
  `cleanup-holds-old-graph-terminal`,
] as const
// These depend on the failed replay's generated choices.
const failureStates = [
  `failed-replay-throws-while-starting`,
  `failure-before-accepted-write`,
  `peer-replay-succeeds-beside-failure`,
] as const
const states = [...phaseStates, ...failureStates]
const isolatedFailure = `a thrown failure before an accepted write beside a successful peer`
const runJudgedHistory = async (
  plan: { history: Scenario },
  observe: (checkpoint: string, value: unknown) => void,
  corruptPeer = false,
) =>
  recordAssertionJudgment(property, plan, observe, async () => {
    const observed = await runHistory(plan.history, corruptPeer)
    for (const state of phaseStates)
      oracleAssertion(`joint replay reached ${state}`, () =>
        expect(observed.has(state)).toBe(true),
      )
    for (const state of states) if (observed.has(state)) observe(`reach`, state)
  })
const property = `load-subset.joint-replay`
oracleProperty({
  id: property,
  law: {
    statement: `Current replay participants and accepted receipts gate publication; obsolete work, retired peers, and old graphs cannot control its replacement.`,
    authority: `ARCHITECTURE.md Replay participants and failure, laws 7, 9 and 14, and the established joint-replay contract above.`,
    limits: `The unchanged bounded single-source, two-owner grammar, without joined/includes graphs or throwing callbacks.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/transactions.ts#createTransaction',
  ],
  histories: {
    arbitrary: scenario,
    runs: 35,
    fixedSeeds: [20261027],
    states,
    constructed: [
      {
        name: `joint replay phases`,
        enters: phaseStates,
        build: (generated) => generated,
      },
      {
        name: isolatedFailure,
        enters: states,
        build: (generated): Scenario => ({
          ...generated,
          failureMode: `throw`,
          writeBeforeFailure: false,
          peerFails: false,
        }),
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) => runJudgedHistory(plan, observe),
  check: forwardAssertionJudgment,
  calibrations: [
    {
      name: `rejects a peer whose publication waits for another owner's failed replay`,
      law: property,
      history: { constructed: isolatedFailure },
      driver: (plan, observe) => runJudgedHistory(plan, observe, true),
    },
  ],
  timeout: 60000,
})

/**
 * ## Raw consumers beside a query peer on one replaying source
 *
 * One source serves three kinds of consumer at once: a raw subscriber that
 * holds keyed demands, a demand-free raw subscriber, and a live-query peer
 * that reads one key. The raw publication decision in
 * `docs/contributing/oracle-reviews/2026-10-30-raw-collection-publication-decision.md`
 * gives both raw subscribers each applied source transaction as its own
 * batch, even while a truncate replay is pending; the query peer keeps its
 * last complete publication until its own replay participant finishes
 * (`replay-publication-oracle.ts`, laws 7 and 9). So after a truncate the raw
 * batches show the deletes, then one insert batch per replayed key, while the
 * query still shows its old row. A request made during the replay is its own
 * transaction too. Completion publishes nothing more to raw consumers and
 * gives the query its replacement; a later write publishes normally.
 *
 * Model: a pure function of the history. The source holds the keys that the
 * raw demands and the query loaded, at version 1. The truncate deletes them
 * all in one batch, and every replay load writes its key at version 2 in its
 * own transaction. A load that writes a key already at version 2 writes an
 * equal row, which publishes nothing. Replay loads settle in any order, so the
 * check compares replay batches after the delete batch sorted by key; it
 * never merges them, so a design that combines transactions fails.
 *
 * Histories: any subset of keys 1..3 as raw demands, the query's key, an
 * optional request during the replay (new or already held), and a later
 * write. The driver reads raw batches, the raw subscriber's status, and the
 * query's rows at five cuts. It reads no internal replay storage. Limits:
 * replay success only; failures and retirement belong to the generated joint
 * history above.
 */
type Composition = {
  rawDemands: [boolean, boolean, boolean]
  queryKey: 1 | 2 | 3
  // 0 makes no request during the replay.
  requestDuringReplay: 0 | 1 | 2 | 3
  laterWrite: { id: 1 | 2 | 3; version: number }
}
type KeyRow = { id: number; version: number }
type RawBatch = Array<[string, number, number]>
const compositionKey = fc.constantFrom(1 as const, 2 as const, 3 as const)
const composition: fc.Arbitrary<Composition> = fc.record({
  rawDemands: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
  queryKey: compositionKey,
  requestDuringReplay: fc.constantFrom(
    0 as const,
    1 as const,
    2 as const,
    3 as const,
  ),
  laterWrite: fc.record({
    id: compositionKey,
    version: fc.integer({ min: 3, max: 9 }),
  }),
})
const rawKeys = (h: Composition) =>
  ([1, 2, 3] as const).filter((_, index) => h.rawDemands[index])
const sortBatch = (batch: RawBatch): RawBatch =>
  [...batch].sort((left, right) => left[1] - right[1])
const byFirstKey = (left: RawBatch, right: RawBatch) =>
  (left[0]?.[1] ?? 0) - (right[0]?.[1] ?? 0)

/** The owed observations at each cut, from the history alone. */
function expectedComposition(h: Composition) {
  const held = [...new Set([...rawKeys(h), h.queryKey])].sort()
  const request = h.requestDuringReplay
  const requestIsNew = request !== 0 && !held.includes(request)
  const present = requestIsNew ? [...held, request] : held
  const later = h.laterWrite
  return {
    [`before truncate`]: { query: [{ id: h.queryKey, version: 1 }] },
    [`replay pending`]: {
      status: rawKeys(h).length > 0 ? `loadingSubset` : `ready`,
      raw: [
        held.map((id): [string, number, number] => [`delete`, id, 1]),
        ...held.map((id): RawBatch => [[`insert`, id, 2]]),
      ],
      query: [{ id: h.queryKey, version: 1 }],
    },
    [`request during replay`]: {
      raw: requestIsNew ? [[[`insert`, request, 2]]] : [],
    },
    [`replay complete`]: {
      status: `ready`,
      raw: [],
      query: [{ id: h.queryKey, version: 2 }],
    },
    [`later write`]: {
      raw: [
        [
          [
            present.includes(later.id) ? `update` : `insert`,
            later.id,
            later.version,
          ],
        ],
      ],
      query: [
        {
          id: h.queryKey,
          version: later.id === h.queryKey ? later.version : 2,
        },
      ],
    },
  }
}

async function runComposition(
  h: Composition,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let version = 1
  let hold: ReturnType<typeof createDeferred<void>> | undefined
  let operations!: Parameters<SyncConfig<KeyRow, number>[`sync`]>[0]
  const keyOf = (options: LoadSubsetOptions) =>
    ([1, 2, 3] as const).filter(
      (id) =>
        !options.where ||
        evaluateReferenceExpression(options.where, { id, version }),
    )
  const source = createCollection<KeyRow, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    sync: {
      sync: (controls) => {
        operations = controls
        controls.markReady()
        return {
          // Each load writes its keys at the current version in one
          // transaction; after the truncate it stays pending until the hold.
          loadSubset: (options) => {
            controls.begin()
            for (const id of keyOf(options))
              controls.write({
                type: source.has(id) ? `update` : `insert`,
                value: { id, version },
              })
            controls.commit()
            return hold ? hold.promise : true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const idRef = () => new PropRef<number>([`id`])
  const record = (batches: Array<RawBatch>) => (changes: Array<unknown>) => {
    if (changes.length === 0) return
    batches.push(
      sortBatch(
        (changes as Array<ChangeMessage<KeyRow, number>>).map(
          (change): [string, number, number] => [
            change.type,
            Number(change.key),
            change.value.version,
          ],
        ),
      ),
    )
  }
  let raw: Array<RawBatch> = []
  let peer: Array<RawBatch> = []
  const subscription = source.subscribeChanges(
    (changes) => record(raw)(changes),
    { includeInitialState: false },
  )
  for (const id of rawKeys(h))
    subscription.requestSnapshot({
      where: eq(idRef(), id),
      optimizedOnly: false,
    })
  const demandFree = source.subscribeChanges(
    (changes) => record(peer)(changes),
    { includeInitialState: false },
  )
  const query = createLiveQueryCollection((q) =>
    q.from({ row: source }).where(({ row }) => eq(row.id, h.queryKey)),
  )
  const queryRows = () =>
    query.toArray
      .map(({ id, version: rowVersion }) => ({ id, version: rowVersion }))
      .sort((left, right) => left.id - right.id)
  // Both raw subscribers owe the same batches: compare each against the model.
  const cut = (checkpoint: string, fields: Record<string, unknown>) => {
    const sorted = (batches: Array<RawBatch>) =>
      checkpoint === `replay pending`
        ? [...batches.slice(0, 1), ...batches.slice(1).sort(byFirstKey)]
        : batches
    observe(checkpoint, { ...fields, raw: sorted(raw) })
    observe(`${checkpoint}: demand-free`, { raw: sorted(peer) })
    raw = []
    peer = []
  }
  await withOracleCleanup(async () => {
    await query.preload()
    await flushPromises()
    raw = []
    peer = []
    observe(`before truncate`, { query: queryRows() })

    version = 2
    hold = createDeferred<void>()
    operations.begin()
    operations.truncate()
    operations.commit()
    const completion = subscription.pendingTruncateReplacement
    void Promise.resolve(completion).catch(() => {})
    await flushPromises()
    observe(`reach`, `query-peer-held-beside-raw-replay`)
    if (!rawKeys(h).includes(h.queryKey))
      observe(`reach`, `query-key-outside-raw-demands`)
    cut(`replay pending`, {
      status: subscription.status,
      query: queryRows(),
    })

    if (h.requestDuringReplay !== 0) {
      subscription.requestSnapshot({
        where: eq(idRef(), h.requestDuringReplay),
        optimizedOnly: false,
      })
      observe(`reach`, `request-during-replay`)
    }
    cut(`request during replay`, {})

    hold.resolve()
    await flushPromises()
    await completion
    await flushPromises()
    cut(`replay complete`, {
      status: subscription.status,
      query: queryRows(),
    })

    operations.begin()
    operations.write({
      type: source.has(h.laterWrite.id) ? `update` : `insert`,
      value: h.laterWrite,
    })
    operations.commit()
    await flushPromises()
    cut(`later write`, { query: queryRows() })
  }, [
    () => hold?.resolve(),
    () => subscription.unsubscribe(),
    () => demandFree.unsubscribe(),
    () => query.cleanup(),
    () => source.cleanup(),
  ])
}

const compositionLaw = `raw consumers beside a query peer`
function checkComposition(
  _h: Composition,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof expectedComposition>,
): Verdict {
  for (const [checkpoint, owed] of Object.entries(expected)) {
    for (const name of [checkpoint, `${checkpoint}: demand-free`]) {
      const observed = trace.find((entry) => entry.checkpoint === name)
      if (name !== checkpoint && !(`raw` in owed)) continue
      if (!observed)
        return violation(
          name,
          `the driver did not reach this cut`,
          compositionLaw,
        )
      const value =
        name === checkpoint ? owed : { raw: (owed as { raw: unknown }).raw }
      const verdict = differs(name, compositionLaw, observed.value, value)
      if (verdict) return verdict
    }
  }
  return pass
}

const compositionWitness = `raw demands beside the query key with a new request during replay`
oracleProperty({
  id: `load-subset.joint-replay-raw-composition`,
  law: {
    statement: `On one replaying source, raw subscribers receive each applied transaction as its own batch while the query peer keeps its last complete publication until its replay finishes; completion publishes nothing more to raw consumers.`,
    authority: `The 2026-10-30 raw Collection publication decision, and live/ARCHITECTURE.md Replay participants and failure, laws 7 and 9, as stated above.`,
    limits: `Keys 1..3, one truncate whose replay succeeds, one request during the replay, one later write; replay failure and retirement belong to load-subset.joint-replay.`,
  },
  owns: [
    'src/collection/subscription.ts',
    'src/query/live/collection-subscriber.ts',
  ],
  histories: {
    arbitrary: composition,
    runs: 40,
    fixedSeeds: [20261030],
    states: [
      `query-peer-held-beside-raw-replay`,
      `query-key-outside-raw-demands`,
      `request-during-replay`,
    ],
    constructed: [
      {
        name: compositionWitness,
        enters: [`query-peer-held-beside-raw-replay`, `request-during-replay`],
        build: (generated): Composition => ({
          ...generated,
          rawDemands: [true, true, false],
          queryKey: 2,
          requestDuringReplay: 3,
        }),
      },
      {
        name: `query key outside the raw demands with a held request during replay`,
        enters: [
          `query-peer-held-beside-raw-replay`,
          `query-key-outside-raw-demands`,
          `request-during-replay`,
        ],
        build: (generated): Composition => ({
          ...generated,
          rawDemands: [true, false, false],
          queryKey: 3,
          requestDuringReplay: 1,
        }),
      },
    ],
  },
  model: expectedComposition,
  driver: runComposition,
  check: checkComposition,
  calibrations: [
    {
      name: `rejects raw replay transactions merged into one batch`,
      law: compositionLaw,
      history: { constructed: compositionWitness },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `replay pending`) return entry
          const value = entry.value as { raw: Array<RawBatch> }
          return {
            ...entry,
            value: {
              ...value,
              raw: [value.raw[0]!, value.raw.slice(1).flat()],
            },
          }
        }),
    },
    {
      name: `rejects a query peer that shows replay rows before its replay finishes`,
      law: compositionLaw,
      history: { constructed: compositionWitness },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `replay pending`
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  query: [{ id: 2, version: 2 }],
                },
              }
            : entry,
        ),
    },
  ],
})
