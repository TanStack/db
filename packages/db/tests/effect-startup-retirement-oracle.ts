import fc from 'fast-check'
import { vi } from 'vitest'
import {
  BTreeIndex,
  Query,
  createCollection,
  createEffect,
  eq,
  toArray,
} from '../src/index.js'
import { createDeferred } from '../src/deferred.js'
import { oracleProperty, pass, violation } from './oracle-config.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import { rowsForLoadSubset } from './query/pagination-fixtures.js'
import type { Collection } from '../src/collection/index.js'
import type { InitialQueryBuilder } from '../src/query/builder/index.js'
import type { Effect } from '../src/query/effect.js'
import type { SyncConfig } from '../src/types.js'
import type { Observation } from './oracle-config.js'

/**
 * Cleanup ends an Effect's ownership even when it interrupts startup. An
 * Effect disposed by an initial source acquisition must release the sources
 * and observers it already owns, and cannot acquire later sources.
 * The cleanup owner states this law for late admission. These receiving
 * histories move cleanup inside subscription acquisition, ordered acquisition,
 * and initial joined demand. Authority is the public cleanup/dependent contract,
 * ARCHITECTURE laws 13, 14 and 16, and Effect.dispose's resource teardown.
 *
 * The model permits any active observer strategy or count. It judges effective
 * ownership after disposal: no callback installed for that Effect may receive
 * later source events. Returned unsubscribe handles alone cannot establish
 * this fact, because producer-wide cleanup may clear callbacks itself.
 * A real direct subscription survives cleanup. Public restart, readiness,
 * health and invalidation observers prove the producer delivers the probes.
 * An unrelated healthy Effect remains usable. This is not an Effect readiness
 * timing or public handler-count law.
 *
 * Public probe failures are observations, not a second fixture exception path.
 * The shared check first judges the already-recorded constructor and ownership
 * cuts. A later rejected cleanup cannot replace that earlier violation. Legal
 * probes still run in full; a failed prerequisite only stops its dependent
 * restart or fresh-Effect probe. Fixture setup remains outside this capture.
 */
type Row = { id: number; label: number }
type Source = Collection<Row, number>
type Profile =
  | 'direct subscription'
  | 'direct ordered'
  | 'joined demand'
  | 'middle ordered'
  | 'static includes'
type Retirement = 'none' | 'cascade' | 'internal'
type Host = 'development' | 'production' | 'without process'
type History = {
  profile: Profile
  retirement: Retirement
  host: Host
  heldCleanup: boolean
  writeBeforeCleanup: boolean
  skipInitial: boolean
  id: number
  label: number
  rows: number
  width: number
}
type Delivery = { source: string; event: string }
type DeliveredRow = {
  type: string
  key: string | number
  id: unknown
  label: unknown
}
const profiles: ReadonlyArray<Profile> = [
  'direct subscription',
  'direct ordered',
  'joined demand',
  'middle ordered',
  'static includes',
]
const retirements: ReadonlyArray<Retirement> = ['none', 'cascade', 'internal']
const hosts: ReadonlyArray<Host> = [
  'development',
  'production',
  'without process',
]
const state = ({
  profile,
  retirement,
}: Pick<History, 'profile' | 'retirement'>) =>
  `${profile}: ${retirement === 'none' ? 'healthy disposal' : `${retirement} startup retirement`}`
const cells = profiles.flatMap((profile) =>
  retirements.map((retirement) => ({ profile, retirement })),
)
const requiredState = new WeakMap<History, string>()
const resourceLaw =
  'A startup-retired Effect retains no live source observer or subscription claim and starts no later source work.'

// This observer records actual callback delivery. Canonical wrappers preserve
// EventEmitter.on's same-callback identity rule. Off handles are retained only
// to release the diagnostic instrumentation, never to compute the verdict.
function observeRegistrations(
  source: Source,
  name: string,
  capturing: () => boolean,
  probing: () => boolean,
  deliveries: Array<Delivery>,
) {
  const originalOn = source.on.bind(source)
  const byEvent = new Map<string, WeakMap<object, (event: unknown) => void>>()
  const releases: Array<() => void> = []
  const on = vi.spyOn(source, 'on').mockImplementation((event, callback) => {
    if (!capturing())
      return Reflect.apply(originalOn, source, [event, callback]) as () => void
    let wrappers = byEvent.get(event)
    if (!wrappers) {
      wrappers = new WeakMap()
      byEvent.set(event, wrappers)
    }
    let wrapped = wrappers.get(callback)
    if (!wrapped) {
      wrapped = (payload) => {
        if (probing()) deliveries.push({ source: name, event })
        Reflect.apply(callback, undefined, [payload])
      }
      wrappers.set(callback, wrapped)
    }
    const release = Reflect.apply(originalOn, source, [
      event,
      wrapped,
    ]) as () => void
    releases.push(release)
    return release
  })
  const originalOff = source.off.bind(source)
  const off = vi.spyOn(source, 'off').mockImplementation((event, callback) => {
    const wrapped = byEvent.get(event)?.get(callback)
    Reflect.apply(originalOff, source, [event, wrapped ?? callback])
  })
  const originalCleanup = source._onCleanupStart.bind(source)
  const cleanupWrappers = new WeakMap<object, () => void>()
  const cleanup = vi
    .spyOn(source, '_onCleanupStart')
    .mockImplementation((callback) => {
      if (!capturing()) return originalCleanup(callback)
      let wrapped = cleanupWrappers.get(callback)
      if (!wrapped) {
        wrapped = () => {
          if (probing())
            deliveries.push({ source: name, event: 'cleanup start' })
          callback()
        }
        cleanupWrappers.set(callback, wrapped)
      }
      const release = originalCleanup(wrapped)
      releases.push(release)
      return release
    })
  return {
    restore() {
      for (const release of releases) release()
      on.mockRestore()
      off.mockRestore()
      cleanup.mockRestore()
    },
  }
}

export function registerEffectStartupRetirement({
  id,
  owns,
}: {
  id: string
  owns: Array<string>
}) {
  oracleProperty({
    id,
    owns,
    law: {
      statement: resourceLaw,
      authority:
        'The primary cleanup oracle opening contract; public Collection.cleanup({dependents:true}) and Effect.dispose; live-query ARCHITECTURE.md, cleanup/restart and normative laws 13, 14 and 16.',
      limits:
        'Controlled synchronous on-demand acquisition, eager preceding/later sources, direct and three-source LEFT joins, bounded primitive rows, and synchronous or held adapter cleanup. Judges live retired ownership and healthy peers through public restart/health/invalidation; no exact active observer count or Effect same-stack readiness claim.',
    },
    histories: {
      arbitrary: fc.record({
        profile: fc.constantFrom(...profiles),
        retirement: fc.constantFrom(...retirements),
        host: fc.constantFrom(...hosts),
        heldCleanup: fc.boolean(),
        writeBeforeCleanup: fc.boolean(),
        skipInitial: fc.boolean(),
        id: fc.integer({ min: 1, max: 1000 }),
        label: fc.integer({ min: -100, max: 100 }),
        rows: fc.integer({ min: 0, max: 3 }),
        width: fc.integer({ min: 1, max: 3 }),
      }),
      runs: 24,
      fixedSeeds: [2326],
      fixed: (['direct ordered', 'static includes'] as const).map(
        (profile) => ({
          name: `${profile} cleanup during its first empty acquisition`,
          history: {
            profile,
            retirement: 'internal' as const,
            host: 'development' as const,
            heldCleanup: false,
            writeBeforeCleanup: false,
            skipInitial: false,
            id: 1,
            label: 0,
            rows: 0,
            width: 1,
          },
        }),
      ),
      states: cells.map(state),
      constructed: cells.map((cell) => ({
        name: state(cell),
        enters: [state(cell)],
        build(sample: History) {
          const built = { ...sample, ...cell }
          requiredState.set(built, state(cell))
          return built
        },
      })),
    },
    resolve: (history) => ({
      ...history,
      requiredState: requiredState.get(history),
    }),
    // One disposal obligation, independent of production's construction order:
    // it removes this Effect's claims but preserves the direct/healthy peers.
    model(history) {
      return {
        disposedOnReturn: history.retirement !== 'none',
        constructorClaims:
          history.retirement !== 'none'
            ? { target: 1, before: 1, after: 0 }
            : {
                target: 2,
                before: [
                  'joined demand',
                  'middle ordered',
                  'static includes',
                ].includes(history.profile)
                  ? 2
                  : 1,
                after: [
                  'joined demand',
                  'middle ordered',
                  'static includes',
                ].includes(history.profile)
                  ? 1
                  : 0,
              },
        finalClaims: { target: 1, before: 1, after: 0 },
        cleanup: 'fulfilled',
        deliveries: [],
        peerActive: true,
        peerChanges: [
          {
            type: 'update',
            key: history.id,
            id: history.id,
            label: history.label + 1,
          },
        ],
        freshAdmitted: true,
        freshChanges: [
          {
            type: 'enter',
            key: history.id + 10000,
            id: history.id + 10000,
            label: history.label,
          },
        ],
        directChanges: [
          {
            type: 'insert',
            key: history.id + 10000,
            id: history.id + 10000,
            label: history.label,
          },
        ],
      }
    },
    async driver(history, observe) {
      const {
        profile,
        retirement,
        heldCleanup,
        id: first,
        label,
        rows,
        width,
      } = history
      const joined = profile === 'joined demand' || profile === 'middle ordered'
      const ordered =
        profile === 'direct ordered' || profile === 'middle ordered'
      const gate = createDeferred<void>()
      const backend = Array.from({ length: rows }, (_, index) => ({
        id: first + index,
        label,
      }))
      let sourceSync!: Parameters<SyncConfig<Row, number>['sync']>[0]
      let beforeSync!: Parameters<SyncConfig<Row, number>['sync']>[0]
      let afterSync!: Parameters<SyncConfig<Row, number>['sync']>[0]
      const starts = { target: 0, before: 0, after: 0 }
      let atRetirement: typeof starts | undefined
      let loadsAtRetirement: number | undefined
      let cleanup: Promise<'fulfilled' | 'rejected'> | undefined
      let retired = false
      let capturing = false
      let probing = false
      let loads = 0
      const peerChanges: Array<DeliveredRow> = []
      const freshChanges: Array<DeliveredRow> = []
      const directChanges: Array<DeliveredRow> = []
      const deliveries: Array<Delivery> = []
      const sourceErrors: Array<{ name: string; message: string }> = []
      const publicErrors: Array<string> = []
      const publicProbeFailures: Array<{
        operation: string
        name: string
        message: string
      }> = []
      const recordProbeFailure = (operation: string, error: unknown) => {
        const failure = {
          operation,
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        }
        publicErrors.push(failure.name)
        publicProbeFailures.push(failure)
        observe('public probe failure', failure)
      }
      const probe = async (
        operation: string,
        run: () => unknown | Promise<unknown>,
      ): Promise<boolean> => {
        try {
          await run()
          return true
        } catch (error) {
          recordProbeFailure(operation, error)
          return false
        }
      }
      const source = createCollection<Row, number>({
        id: `startup-target-${first}`,
        getKey: (row) => row.id,
        syncMode: 'on-demand',
        autoIndex: 'eager',
        defaultIndexType: BTreeIndex,
        sync: {
          sync(sync) {
            starts.target++
            sourceSync = sync
            sync.markReady()
            return {
              cleanup: () => (heldCleanup ? gate.promise : undefined),
              loadSubset(options) {
                loads++
                if (history.writeBeforeCleanup) {
                  sync.begin()
                  for (const row of rowsForLoadSubset(backend, options))
                    sync.write({
                      type: source.has(row.id) ? 'update' : 'insert',
                      value: row,
                    })
                  sync.commit(options.signal)
                }
                if (!retired && retirement !== 'none') {
                  retired = true
                  atRetirement = { ...starts }
                  loadsAtRetirement = loads
                  const result =
                    retirement === 'cascade'
                      ? source.cleanup({ dependents: true })
                      : source._lifecycle.cleanup()
                  cleanup = result.then(
                    () => 'fulfilled',
                    (error: unknown) => {
                      recordProbeFailure('initial acquisition cleanup', error)
                      return 'rejected'
                    },
                  )
                }
                return true
              },
            }
          },
        },
      })
      const before = createCollection<Row, number>({
        id: `startup-before-${first}`,
        getKey: (row) => row.id,
        autoIndex: 'eager',
        defaultIndexType: BTreeIndex,
        sync: {
          sync(sync) {
            starts.before++
            beforeSync = sync
            sync.begin()
            sync.write({ type: 'insert', value: { id: first, label } })
            sync.commit()
            sync.markReady()
          },
        },
      })
      const after = createCollection<Row, number>({
        id: `startup-after-${first}`,
        getKey: (row) => row.id,
        autoIndex: 'eager',
        defaultIndexType: BTreeIndex,
        sync: {
          sync(sync) {
            starts.after++
            afterSync = sync
            sync.markReady()
          },
        },
      })
      // These pre-existing consumers survive this Effect's disposal. They keep
      // source events alive and prove teardown does not erase a healthy peer.
      const peer = createEffect({
        query: (q) => q.from({ before }),
        onBatch: (events) => {
          peerChanges.push(
            ...events.map((event) => ({
              type: event.type,
              key: event.key,
              id: event.value.id,
              label: event.value.label,
            })),
          )
        },
      })
      const direct = source.subscribeChanges(
        (changes) => {
          directChanges.push(
            ...changes.map((change) => ({
              type: change.type,
              key: change.key,
              id: change.value.id,
              label: change.value.label,
            })),
          )
        },
        {
          includeInitialState: false,
        },
      )
      let cleanupSignals = 0,
        truncateSignals = 0,
        readySignals = 0,
        healthSignals = 0,
        invalidations = 0
      const observers = [
        source._onCleanupStart(() => {
          cleanupSignals++
        }),
        source.on('truncate', () => {
          truncateSignals++
        }),
        source.on('status:ready', () => {
          readySignals++
        }),
        source.on('health:change', () => {
          healthSignals++
        }),
        source.on('loadedSubsets:invalidated', () => {
          invalidations++
        }),
      ]
      const peerSignals = [before, after].map((collection) => {
        const counts = { health: 0, invalidations: 0, truncate: 0, cleanup: 0 }
        observers.push(
          collection.on('health:change', () => {
            counts.health++
          }),
          collection.on('loadedSubsets:invalidated', () => {
            counts.invalidations++
          }),
          collection.on('truncate', () => {
            counts.truncate++
          }),
          collection._onCleanupStart(() => {
            counts.cleanup++
          }),
        )
        return counts
      })
      const taps = [source, before, after].map((collection, index) =>
        observeRegistrations(
          collection,
          ['target', 'before', 'after'][index]!,
          () => capturing,
          () => probing,
          deliveries,
        ),
      )
      const query = (q: InitialQueryBuilder) => {
        if (profile === 'static includes') {
          return q
            .from({ before })
            .where(({ before: head }) => eq(head.id, first))
            .select(({ before: head }) => ({
              id: head.id,
              children: toArray(
                new Query()
                  .from({ row: source })
                  .where(({ row }) => eq(row.id, head.id))
                  .select(({ row }) => ({ id: row.id })),
              ),
              later: toArray(
                new Query()
                  .from({ after })
                  .where(({ after: tail }) => eq(tail.id, head.id))
                  .select(({ after: tail }) => ({ id: tail.id })),
              ),
            }))
        }
        if (!joined) {
          const plan = q.from({ row: source })
          return ordered ? plan.orderBy(({ row }) => row.id).limit(width) : plan
        }
        const plan = q
          .from({ before })
          .leftJoin({ row: source }, ({ before: head, row }) =>
            eq(head.id, row.id),
          )
          .leftJoin({ after }, ({ before: head, after: tail }) =>
            eq(head.id, tail.id),
          )
        return ordered ? plan.orderBy(({ row }) => row.id).limit(width) : plan
      }
      const config = {
        query,
        skipInitial: history.skipInitial,
        onSourceError: (error: Error) =>
          sourceErrors.push(
            error instanceof Error
              ? { name: error.name, message: error.message }
              : { name: typeof error, message: '' },
          ),
      }
      let effect: Effect | undefined
      let fresh: Effect | undefined
      await withHistoryCleanup(
        async () => {
          try {
            capturing = true
            try {
              if (history.host === 'without process')
                vi.stubGlobal('process', undefined)
              else vi.stubEnv('NODE_ENV', history.host)
              try {
                effect = createEffect(config)
              } catch (error) {
                publicErrors.push(
                  error instanceof Error ? error.name : typeof error,
                )
              }
            } finally {
              capturing = false
              vi.unstubAllGlobals()
              vi.unstubAllEnvs()
            }
            const constructorLoads = loads
            observe('constructor', {
              returned: effect !== undefined,
              disposed: effect?.disposed,
              starts: { ...starts },
              atRetirement,
              loads,
              loadsAtRetirement,
            })
            observe('constructor claims', {
              target: source.subscriberCount,
              before: before.subscriberCount,
              after: after.subscriberCount,
            })
            await probe('Effect.dispose', () => effect?.dispose())
            if (!cleanup) {
              try {
                cleanup = source.cleanup().then(
                  () => 'fulfilled',
                  (error: unknown) => {
                    recordProbeFailure('initial public source cleanup', error)
                    return 'rejected'
                  },
                )
              } catch (error) {
                recordProbeFailure('initial public source cleanup', error)
                cleanup = Promise.resolve('rejected')
              }
            }
            // Disposal is already owed while the adapter's own cleanup is held.
            observe('disposed claims', {
              target: source.subscriberCount,
              before: before.subscriberCount,
              after: after.subscriberCount,
            })
            gate.resolve()
            const cleanupResult = await cleanup
            observe('source cleanup', cleanupResult)
            const baselineSignals = {
              cleanup: cleanupSignals,
              truncate: truncateSignals,
              ready: readySignals,
              health: healthSignals,
              invalidations,
            }
            probing = true
            if (cleanupResult === 'fulfilled')
              await probe('target producer restart and events', async () => {
                source.startSyncImmediate()
                sourceSync.begin()
                sourceSync.truncate()
                await sourceSync.commit()
                sourceSync.reportError(new Error('healthy producer probe'))
                sourceSync.reportHealthy()
                sourceSync.invalidateLoadedSubsets()
                await Promise.resolve()
                await Promise.resolve()
              })
            observe('producer probes', {
              truncated: truncateSignals > baselineSignals.truncate,
              ready: readySignals > baselineSignals.ready,
              health: healthSignals > baselineSignals.health,
              invalidated: invalidations > baselineSignals.invalidations,
            })
            const beforePeerUpdate = peerChanges.length
            await probe('healthy peer write', async () => {
              beforeSync.begin()
              beforeSync.write({
                type: 'update',
                value: { id: first, label: label + 1 },
              })
              await beforeSync.commit()
            })
            observe('healthy peer', {
              active: !peer.disposed,
              changes: peerChanges.slice(beforePeerUpdate),
            })
            const priorPeerSignals = peerSignals.map((counts) => ({
              ...counts,
            }))
            const afterStarted = await probe('later peer startup', () => {
              after.startSyncImmediate()
            })
            if (afterStarted)
              await probe('peer producer events', async () => {
                for (const sync of [beforeSync, afterSync]) {
                  sync.reportError(new Error('peer producer probe'))
                  sync.reportHealthy()
                  sync.invalidateLoadedSubsets()
                  sync.begin()
                  sync.truncate()
                  await sync.commit()
                }
                await Promise.resolve()
                await Promise.resolve()
              })
            // After checking its healthy use, this earlier source supplies a real
            // cleanup event too. A callback orphaned there is still retired work.
            await probe('earlier peer public cleanup', () =>
              before.cleanup({ dependents: true }),
            )
            await probe('later peer public cleanup', () => after.cleanup())
            observe(
              'peer producer probes',
              peerSignals.map((counts, index) =>
                Object.fromEntries(
                  Object.entries(counts).map(([name, count]) => [
                    name,
                    count >
                      priorPeerSignals[index]![name as keyof typeof counts],
                  ]),
                ),
              ),
            )
            // A second cleanup receives any orphaned cleanup-start callback too.
            const secondCleanupSucceeded = await probe(
              'second public source cleanup',
              () => source.cleanup(),
            )
            observe(
              'cleanup producer probe',
              cleanupSignals > baselineSignals.cleanup,
            )
            probing = false
            const freshSourceStarted =
              secondCleanupSucceeded &&
              (await probe('fresh source startup', () =>
                source.startSyncImmediate(),
              ))
            if (freshSourceStarted)
              await probe('fresh Effect admission', () => {
                fresh = createEffect({
                  query: (q) => q.from({ row: source }),
                  onBatch: (events) => {
                    freshChanges.push(
                      ...events.map((event) => ({
                        type: event.type,
                        key: event.key,
                        id: event.value.id,
                        label: event.value.label,
                      })),
                    )
                  },
                })
              })
            const beforeFreshUpdate = freshChanges.length
            const beforeDirectUpdate = directChanges.length
            if (fresh)
              await probe(
                'fresh Effect and direct subscriber write',
                async () => {
                  sourceSync.begin()
                  sourceSync.write({
                    type: 'insert',
                    value: { id: first + 10000, label },
                  })
                  await sourceSync.commit()
                },
              )
            observe('fresh Effect', {
              admitted: fresh !== undefined && !fresh.disposed,
              changes: freshChanges.slice(beforeFreshUpdate),
            })
            observe(
              'direct subscriber',
              directChanges.slice(beforeDirectUpdate),
            )
            const middleBoundary =
              !['middle ordered', 'static includes'].includes(profile) ||
              retirement === 'none' ||
              (atRetirement?.before === 1 && atRetirement.after === 0)
            if (
              constructorLoads > 0 &&
              (retirement === 'none' || atRetirement !== undefined) &&
              middleBoundary
            )
              observe('reach', state(history))
          } finally {
            // Snapshot production evidence before resource cleanup can deliver
            // more events. All positive probe observations remain unchanged.
            observe(
              'retired deliveries',
              deliveries.map((event) => ({ ...event })),
            )
            observe(
              'source errors',
              sourceErrors.map((error) => ({ ...error })),
            )
            observe('public errors', [...publicErrors])
            observe(
              'public probe failures',
              publicProbeFailures.map((failure) => ({ ...failure })),
            )
            probing = false
          }
        },
        () => [
          () => {
            capturing = false
            probing = false
            gate.resolve()
            vi.unstubAllGlobals()
            vi.unstubAllEnvs()
          },
          () => fresh?.dispose(),
          () => effect?.dispose(),
          () => peer.dispose(),
          () => {
            for (const tap of taps) tap.restore()
            for (const off of observers) off()
            direct.unsubscribe()
          },
          // Observation is over. Public cascade cleanup stops every provider
          // even if the judged mutation leaked a retired Effect's claim.
          () => source.cleanup({ dependents: true }),
          () => before.cleanup({ dependents: true }),
          () => after.cleanup({ dependents: true }),
        ],
      )
    },
    check(history, trace, expected) {
      const value = (checkpoint: string) =>
        trace.find((event) => event.checkpoint === checkpoint)?.value
      const constructor = value('constructor') as
        | {
            returned?: boolean
            disposed?: boolean
            starts?: Record<string, number>
            atRetirement?: Record<string, number>
            loads?: number
            loadsAtRetirement?: number
          }
        | undefined
      if (
        !constructor?.returned ||
        constructor.disposed !== expected.disposedOnReturn
      )
        return violation(
          'startup retirement',
          'The valid startup did not return the required active or disposed handle.',
          resourceLaw,
          {
            actual: constructor,
            expected: { returned: true, disposed: expected.disposedOnReturn },
          },
        )
      if (
        constructor.atRetirement &&
        Object.entries(constructor.atRetirement).some(
          ([name, count]) => constructor.starts?.[name] !== count,
        )
      )
        return violation(
          'work after retirement',
          'A retired Effect starts a later source sync run.',
          resourceLaw,
          { actual: constructor.starts, expected: constructor.atRetirement },
        )
      if (
        constructor.loadsAtRetirement !== undefined &&
        constructor.loads !== constructor.loadsAtRetirement
      )
        return violation(
          'acquisition after retirement',
          'A retired Effect starts another acquisition attempt.',
          resourceLaw,
          {
            actual: constructor.loads,
            expected: constructor.loadsAtRetirement,
          },
        )
      // These are the same required conjuncts as the later observer checks.
      // Judge their earlier cuts first, before any missing late probe can
      // obscure an admission or ownership violation already in the trace.
      const probeFailure = value('public probe failure') as
        { operation: string; name: string; message: string } | undefined
      for (const [checkpoint, prediction] of [
        ['constructor claims', expected.constructorClaims],
        ['disposed claims', expected.finalClaims],
        ['source cleanup', expected.cleanup],
      ] as const) {
        const actual = value(checkpoint)
        if (actual === undefined && probeFailure)
          return violation(
            `public probe: ${probeFailure.operation}`,
            'A required public probe failed before its dependent observation.',
            resourceLaw,
            { actual: probeFailure, expected: 'fulfilled public operation' },
          )
        if (JSON.stringify(actual) !== JSON.stringify(prediction))
          return violation(
            checkpoint,
            'Startup retirement lost resource ownership or a healthy receiver.',
            resourceLaw,
            { actual, expected: prediction },
          )
      }
      const delivered = value('retired deliveries')
      if (!Array.isArray(delivered) || delivered.length)
        return violation(
          'live retired observers',
          'A disposed Effect still receives source events after public restart.',
          resourceLaw,
          { actual: delivered, expected: expected.deliveries },
        )
      if (probeFailure)
        return violation(
          `public probe: ${probeFailure.operation}`,
          'A valid public resource probe rejected or threw.',
          resourceLaw,
          { actual: probeFailure, expected: 'fulfilled public operation' },
        )
      for (const [checkpoint, prediction] of [
        [
          'producer probes',
          { truncated: true, ready: true, health: true, invalidated: true },
        ],
        ['cleanup producer probe', true],
        [
          'peer producer probes',
          Array.from({ length: 2 }, () => ({
            health: true,
            invalidations: true,
            truncate: true,
            cleanup: true,
          })),
        ],
        [
          'healthy peer',
          { active: expected.peerActive, changes: expected.peerChanges },
        ],
        [
          'fresh Effect',
          { admitted: expected.freshAdmitted, changes: expected.freshChanges },
        ],
        ['direct subscriber', expected.directChanges],
        ['public errors', []],
      ] as const) {
        const actual = value(checkpoint)
        if (JSON.stringify(actual) !== JSON.stringify(prediction))
          return violation(
            checkpoint,
            'Startup retirement lost resource ownership or a healthy receiver.',
            resourceLaw,
            { actual, expected: prediction },
          )
      }
      const required = history.requiredState ?? state(history)
      if (
        !trace.some(
          (event) => event.checkpoint === 'reach' && event.value === required,
        )
      )
        return violation(
          'startup receiving reach',
          'The construction missed its receiving boundary or real resource observations.',
          resourceLaw,
        )
      return pass
    },
    calibrations: [
      {
        name: 'rejects a live retired health observer',
        law: resourceLaw,
        history: { constructed: 'direct ordered: healthy disposal' },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((event) =>
            event.checkpoint === 'retired deliveries'
              ? {
                  ...event,
                  value: [{ source: 'target', event: 'health:change' }],
                }
              : event,
          ),
      },
      ...cells.map((cell) => ({
        name: `${state(cell)}: rejects missing reach`,
        law: resourceLaw,
        history: { constructed: state(cell) },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((event) => event.checkpoint !== 'reach'),
      })),
    ],
  })
}
