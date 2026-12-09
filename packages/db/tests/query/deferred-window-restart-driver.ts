import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import { finishOracleCleanup } from './ordered-lifecycle-support.js'
import type { SyncConfig } from '../../src/types.js'
import type { DeferredWindowRestartPlan } from './ordered-lifecycle-model-oracle.js'
import type { CapturedOracleFailure } from './ordered-lifecycle-support.js'

type Receipt = {
  kind: `true` | `promise`
  status: `pending` | `fulfilled` | `rejected`
  error?: string
}

/**
 * Production-only receiving driver. A truncate holds an actual subscription
 * replay completion. Cleanup's final status callback starts a replacement run
 * and admits its move before the old deferred move rejects. Only then does a
 * partial call inherit bounds, while replacement acquisitions remain held.
 * Subscription promises are diagnostics proving this schedule, never a source
 * of the expected window or rows.
 */
export async function observeDeferredWindowRestart(
  plan: DeferredWindowRestartPlan,
) {
  type Row = (typeof plan.rows)[number]
  const events: Array<{ event: string; phase: string; name?: string }> = []
  const receipts: Record<string, Receipt> = {}
  const pending: Array<{ phase: string; resolve: () => void }> = []
  const errors: Array<string> = []
  let phase = `initial`
  let hold = false
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    id: `deferred-window-restart-${plan.omitted}`,
    getKey: ({ id }) => id,
    startSync: true,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.begin()
        for (const row of plan.rows)
          operations.write({ type: `insert`, value: { ...row } })
        operations.commit()
        operations.markReady()
        return {
          loadSubset: () => {
            events.push({ event: `load`, phase })
            if (!hold) return true
            return new Promise<void>((resolve) => {
              pending.push({ phase, resolve })
            })
          },
          unloadSubset: () => events.push({ event: `unload`, phase }),
        }
      },
    },
  })
  const live = createLiveQueryCollection((query) =>
    query
      .from({ row: source })
      .orderBy(({ row }) => row.rank)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
      .offset(plan.initial.offset)
      .limit(plan.initial.limit),
  )
  const builder = getBuilderFromConfig(live.config)!
  const track = (name: string, value: true | Promise<void>) => {
    const receipt: Receipt = {
      kind: value === true ? `true` : `promise`,
      status: value === true ? `fulfilled` : `pending`,
    }
    receipts[name] = receipt
    if (value !== true)
      void value.then(
        () => {
          receipt.status = `fulfilled`
          events.push({ event: `fulfilled`, phase, name })
        },
        (error: unknown) => {
          receipt.status = `rejected`
          receipt.error = error instanceof Error ? error.name : typeof error
          events.push({ event: `rejected`, phase, name })
        },
      )
  }
  const flush = async () => {
    for (let tick = 0; tick < 24; tick++) await Promise.resolve()
  }
  // This law observes selected payloads and order. Collection provenance
  // metadata has its own owner and is not part of the finite source model.
  const publicRows = () => live.toArray.map(({ id, rank }) => ({ id, rank }))
  const subscription = live.subscribeChanges(() => {})
  let restartOnCleanup = false
  let offStatus = () => {}
  let primaryFailure: CapturedOracleFailure | undefined
  try {
    await live.preload()
    const initial = { window: live.utils.getWindow(), rows: publicRows() }
    phase = `old replay`
    hold = true
    sync.begin()
    sync.truncate()
    for (const row of plan.rows)
      sync.write({ type: `insert`, value: { ...row } })
    sync.commit()
    await flush()
    const replayCompletions = Object.values(builder.subscriptions).flatMap(
      (sourceSubscription) =>
        sourceSubscription.pendingTruncateReplacement
          ? [sourceSubscription.pendingTruncateReplacement]
          : [],
    )
    const replayStatuses = replayCompletions.map(() => `pending`)
    replayCompletions.forEach((completion, index) => {
      void completion.then(
        () => {
          replayStatuses[index] = `fulfilled`
        },
        () => {
          replayStatuses[index] = `rejected`
        },
      )
    })
    const beforeOld = events.length
    track(`old deferred`, live.utils.setWindow(plan.oldDeferred))
    events.push({ event: `old admission`, phase })
    await flush()
    const deferred = {
      sourceRecovery: builder.hasPendingSourceRecovery(),
      actualReplayCompletions: replayCompletions.length,
      replayStatuses: [...replayStatuses],
      heldReplayLoads: pending.filter(
        (request) => request.phase === `old replay`,
      ).length,
      loadsAfterAdmission: events
        .slice(beforeOld)
        .filter(({ event }) => event === `load`).length,
      receipt: { ...receipts[`old deferred`]! },
    }
    offStatus = live.on(`status:change`, ({ status }) => {
      if (status !== `cleaned-up` || !restartOnCleanup) return
      restartOnCleanup = false
      phase = `replacement initial`
      hold = false
      try {
        track(`restart preload`, live.preload())
        phase = `replacement move`
        hold = true
        track(`replacement`, live.utils.setWindow(plan.replacement))
        events.push({ event: `replacement admission`, phase })
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    })
    restartOnCleanup = true
    phase = `cleanup`
    track(`cleanup`, live.cleanup())
    await flush()
    const afterOldRejection = {
      old: { ...receipts[`old deferred`]! },
      replacement: { ...receipts[`replacement`]! },
      heldReplacementLoads: pending.filter(
        (request) => request.phase === `replacement move`,
      ).length,
    }
    phase = `partial move`
    track(`partial`, live.utils.setWindow(plan.partial))
    events.push({ event: `partial admission`, phase })
    hold = false
    for (const request of pending) request.resolve()
    await flush()
    await live.preload()
    await flush()
    return {
      initial,
      deferred,
      afterOldRejection,
      final: { window: live.utils.getWindow(), rows: publicRows() },
      receipts,
      events,
      errors,
    }
  } catch (error) {
    primaryFailure = { error }
    throw error
  } finally {
    restartOnCleanup = false
    hold = false
    // Every resource gets a teardown attempt. Cleanup errors remain secondary
    // to an earlier driver failure and cannot prevent another resource's release.
    await finishOracleCleanup(
      primaryFailure,
      [
        offStatus,
        ...pending.map(({ resolve }) => resolve),
        () => subscription.unsubscribe(),
        () => live.cleanup(),
        () => source.cleanup(),
      ],
      `Deferred window restart cleanup failed`,
    )
  }
}
