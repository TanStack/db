import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'
import type { Collection } from '../../src/collection/index.js'

type FacadeEvent = {
  owner: 'root' | 'child'
  type: string
  before: number | undefined
  value: number
  base: ReadonlyArray<number | undefined>
  rows: ReadonlyArray<number | undefined>
}

type ChildHold = 'none' | 'optimistic' | 'nonoptimistic' | 'unrelated'

export type FacadePersistencePlan = {
  rootHold: boolean
  childHold: ChildHold
  first: 'root' | 'child'
  rootRejects?: boolean
  earlierChildWrite?: boolean
}

// Coherent publication (ARCHITECTURE.md) requires all touched facades to
// reach the root's application cut through their own Collection queues.
// Acceptance can finish while either persistence hold is still open.
export function modelFacadePersistence(
  value: number,
  plan: FacadePersistencePlan,
) {
  const requiredHold =
    plan.childHold === 'optimistic' || plan.childHold === 'nonoptimistic'
  const prior = [0, plan.earlierChildWrite ? value + 2 : 0]
  const next = [value, value + 1]
  const cut = (released: 'neither' | 'root' | 'child' | 'both') => {
    const rootReleased = released === 'root' || released === 'both'
    const childReleased = released === 'child' || released === 'both'
    const applies =
      (!plan.rootHold || rootReleased) && (!requiredHold || childReleased)
    return {
      base: applies ? next : [0, childReleased ? prior[1] : 0],
      rows: applies
        ? next
        : [
            plan.rootHold && (!rootReleased || !plan.rootRejects) ? -value : 0,
            plan.childHold === 'optimistic' && !childReleased
              ? -(value + 1)
              : childReleased
                ? prior[1]
                : 0,
          ],
      acceptance: 'fulfilled',
      application: applies ? 'fulfilled' : 'pending',
      graphEvents: applies ? ['root', 'child'] : [],
    }
  }
  return {
    cuts: {
      'both source rows changed': true,
      'root persistence started': plan.rootHold,
      'child persistence started': plan.childHold !== 'none',
      'while persistence holds': cut('neither'),
      'after first persistence settles': cut(plan.first),
      'root rollback callback before second settlement':
        plan.rootRejects === true,
      'child rollback callback before second settlement':
        plan.childHold === 'optimistic' && plan.first === 'child',
      'after both settle': cut('both'),
      'root mutation outcome': plan.rootHold
        ? plan.rootRejects
          ? 'original rejection'
          : 'fulfilled'
        : 'missing',
      'child mutation outcome':
        plan.childHold === 'none' ? 'missing' : 'fulfilled',
    },
    events: {
      final: next,
      prior,
      rootBefore: plan.rootHold && !plan.rootRejects ? -value : 0,
      rootRollsBack: plan.rootRejects === true,
      optimisticChild: plan.childHold === 'optimistic',
      earlierChildOffers: plan.earlierChildWrite === true,
    },
  }
}

// A local optimistic drop or an older independent accepted child write can
// publish before the joint result. Each observed payload must describe one
// actual transition while both public callbacks see the corresponding view.
// The child subscription attaches after the optimistic edit. Fold its updates
// from that view, so an earlier accepted write changes the next previousValue
// only if the subscriber saw that write before the joint publication.
export function facadePersistenceEventFailure(
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof modelFacadePersistence>['events'],
): FacadeEvent | undefined {
  const actual = trace.find(
    ({ checkpoint }) => checkpoint === 'callback events',
  )?.value as Array<FacadeEvent>
  const equal = (left: ReadonlyArray<unknown>, right: ReadonlyArray<unknown>) =>
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  const used = new Set<string>()
  let lastChildValue = model.optimisticChild ? -model.final[1]! : 0
  for (const event of actual) {
    if (event.type !== 'update') return event
    const owner = event.owner === 'root' ? 0 : 1
    if (owner === 1 && event.before !== lastChildValue) return event
    let transition: string
    if (equal(event.base, model.final)) {
      if (
        !equal(event.rows, model.final) ||
        event.value !== model.final[owner] ||
        (owner === 0 && event.before !== model.rootBefore)
      )
        return event
      transition = `applied ${event.owner}`
    } else if (
      owner === 0 &&
      model.rootRollsBack &&
      equal(event.base, [0, 0]) &&
      equal(event.rows, [0, model.optimisticChild ? -model.final[1]! : 0]) &&
      event.before === -model.final[0]! &&
      event.value === 0
    ) {
      transition = 'root rollback'
    } else if (
      owner === 1 &&
      model.optimisticChild &&
      equal(event.base, [0, 0]) &&
      equal(event.rows, [model.rootBefore, 0]) &&
      event.before === -model.final[1]! &&
      event.value === 0
    ) {
      transition = 'child rollback'
    } else if (
      owner === 1 &&
      model.earlierChildOffers &&
      equal(event.base, model.prior) &&
      equal(event.rows, [model.rootBefore, model.prior[1]]) &&
      event.before === 0 &&
      event.value === model.prior[1]
    ) {
      transition = 'earlier accepted child write'
    } else return event
    if (used.has(transition)) return event
    used.add(transition)
    if (owner === 1) lastChildValue = event.value
  }
  return undefined
}

// Supply the same inconsistent receiver whether the clean execution delivers
// the earlier write itself or combines it with the later graph publication.
export function omitEarlierChildDelivery(
  trace: ReadonlyArray<Observation>,
  value: number,
): ReadonlyArray<Observation> {
  return trace.map((entry) => {
    if (entry.checkpoint !== 'callback events') return entry
    const callbacks = entry.value as ReadonlyArray<FacadeEvent>
    return {
      ...entry,
      value: callbacks
        .filter((event) => event.owner !== 'child' || event.value !== value + 2)
        .map((event) =>
          event.owner === 'child' && event.value === value + 1
            ? { ...event, before: value + 2 }
            : event,
        ),
    }
  })
}

type InputRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  value: number
}

// Drive a real configured live result. The only wrapper observes the receipt
// from the actual core commit. The actor can start a local mutation on either
// public Collection and resolve those independent promises in either order.
export async function driveFacadePersistence(
  value: number,
  plan: FacadePersistencePlan,
  observe: (cut: string, value: unknown) => void,
) {
  const parent: InputRow = { id: 1, group: 1, kind: 'parent', value: 0 }
  const child: InputRow = { id: 2, group: 1, kind: 'child', value: 0 }
  let writer!: Parameters<SyncConfig<InputRow>['sync']>[0]
  const source = createCollection<InputRow>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [parent, child]) {
          writer.write({ type: 'insert', value: row })
          if (plan.childHold === 'unrelated') {
            writer.write({
              type: 'insert',
              value: { ...row, id: row.id + 2, group: 2 },
            })
          }
        }
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  let receipt: SyncAppliedReceipt | undefined
  const live = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params) =>
        options.sync.sync({
          ...params,
          commit: (signal) => (receipt = params.commit(signal)),
        }),
    },
  })
  const rootGate = createDeferred<void>()
  const childGate = createDeferred<void>()
  const originalRejection = new Error('root persistence rejected')
  let rootDone: Promise<string> | undefined
  let childDone: Promise<string> | undefined
  const stops: Array<() => void> = []
  const turn = () => new Promise<void>((finish) => setTimeout(finish, 0))
  return withOracleCleanup(async () => {
    await live.preload()
    const facade: Collection<{ id: number; value: number }> =
      live.get(1)!.children
    const requiredChild = plan.childHold !== 'unrelated'
    const localFacade: Collection<{ id: number; value: number }> = requiredChild
      ? facade
      : live.get(3)!.children
    const readBase = () => [live.base.get(1)?.value, facade.base.get(2)?.value]
    const root = createTransaction({
      autoCommit: false,
      mutationFn: () => rootGate.promise,
    })
    if (plan.rootHold) {
      root.mutate(() =>
        live.update(1, (draft) => {
          draft.value = -value
        }),
      )
      rootDone = root.commit().then(
        () => 'fulfilled',
        (error: unknown) =>
          error === originalRejection
            ? 'original rejection'
            : 'unexpected rejection',
      )
    }
    const childTx = createTransaction({
      autoCommit: false,
      mutationFn: () => childGate.promise,
    })
    if (plan.childHold !== 'none') {
      childTx.mutate(() =>
        localFacade.update(
          requiredChild ? 2 : 4,
          { optimistic: plan.childHold === 'optimistic' },
          (draft) => {
            draft.value = -(value + 1)
          },
        ),
      )
      childDone = childTx.commit().then(
        () => 'fulfilled',
        () => 'unexpected rejection',
      )
    }
    observe('root persistence started', root.state === 'persisting')
    observe('child persistence started', childTx.state === 'persisting')
    const callbacks: Array<FacadeEvent> = []
    const graphEvents: Array<string> = []
    const readRows = () => [live.get(1)?.value, facade.get(2)?.value]
    const record = (
      owner: FacadeEvent['owner'],
      changes: ReadonlyArray<{
        type: string
        previousValue?: { value: number }
        value: { value: number }
      }>,
    ) => {
      const base = readBase()
      for (const change of changes) {
        callbacks.push({
          owner,
          type: change.type,
          before: change.previousValue?.value,
          value: change.value.value,
          base,
          rows: readRows(),
        })
        if (base[0] === value && base[1] === value + 1) graphEvents.push(owner)
      }
    }
    const liveSub = live.subscribeChanges(
      (changes) => record('root', changes),
      {
        includeInitialState: false,
      },
    )
    const childSub = facade.subscribeChanges(
      (changes) => record('child', changes),
      {
        includeInitialState: false,
      },
    )
    stops.push(
      () => liveSub.unsubscribe(),
      () => childSub.unsubscribe(),
    )
    if (plan.earlierChildWrite) {
      writer.begin()
      writer.write({ type: 'update', value: { ...child, value: value + 2 } })
      writer.commit()
    }
    observe(
      'earlier child write accepted',
      plan.earlierChildWrite === true &&
        facade._state.getAcceptedSyncedRow(2)?.value === value + 2 &&
        facade.base.get(2)?.value === 0,
    )
    receipt = undefined
    writer.begin()
    writer.write({ type: 'update', value: { ...parent, value } })
    writer.write({ type: 'update', value: { ...child, value: value + 1 } })
    writer.commit()
    observe(
      'both source rows changed',
      source.get(1)?.value === value && source.get(2)?.value === value + 1,
    )
    const tracked = receipt as SyncAppliedReceipt | undefined
    let acceptance = tracked === undefined ? 'missing' : 'pending'
    let application = acceptance
    if (tracked !== undefined) {
      void Promise.resolve(whenSyncAccepted(tracked)).then(
        () => {
          acceptance = 'fulfilled'
        },
        () => {
          acceptance = 'rejected'
        },
      )
      void Promise.resolve(tracked).then(
        () => {
          application = 'fulfilled'
        },
        () => {
          application = 'rejected'
        },
      )
    }
    const cut = () => ({
      base: readBase(),
      rows: readRows(),
      acceptance,
      application,
      graphEvents: [...graphEvents],
    })
    const finish = async (owner: 'root' | 'child') => {
      if (owner === 'child') {
        childGate.resolve()
        await childDone
      } else {
        if (plan.rootRejects) rootGate.reject(originalRejection)
        else rootGate.resolve()
        await rootDone
      }
      await turn()
    }
    await turn()
    observe('while persistence holds', cut())
    await finish(plan.first)
    observe('after first persistence settles', cut())
    observe(
      'root rollback callback before second settlement',
      callbacks.some(
        (event) =>
          event.owner === 'root' &&
          event.before === -value &&
          event.value === 0,
      ),
    )
    observe(
      'child rollback callback before second settlement',
      callbacks.some(
        (event) =>
          event.owner === 'child' &&
          event.before === -(value + 1) &&
          event.value === 0,
      ),
    )
    await finish(plan.first === 'root' ? 'child' : 'root')
    observe('after both settle', cut())
    observe('root mutation outcome', (await rootDone) ?? 'missing')
    observe('child mutation outcome', (await childDone) ?? 'missing')
    observe('callback events', callbacks)
  }, [
    () => {
      for (const stop of stops) stop()
    },
    () => rootGate.resolve(),
    () => childGate.resolve(),
    () => rootDone,
    () => childDone,
    () => live.cleanup(),
    () => source.cleanup(),
  ])
}

export function reachedFacadePersistence(
  plan: FacadePersistencePlan,
  trace: ReadonlyArray<Observation>,
) {
  const read = (cut: string) =>
    trace.find(({ checkpoint }) => checkpoint === cut)?.value
  return (
    read('both source rows changed') === true &&
    read('root persistence started') === plan.rootHold &&
    read('child persistence started') === (plan.childHold !== 'none') &&
    read('earlier child write accepted') === (plan.earlierChildWrite === true)
  )
}
