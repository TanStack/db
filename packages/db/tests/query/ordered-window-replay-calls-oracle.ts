import { setImmediate as flush } from 'node:timers/promises'
import fc from 'fast-check'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import type * as DbModule from '../../src/index.js'
import type { Collection } from '../../src/collection/index.js'
import type { IncludePublicationProvider } from './ordered-include-publication-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'

/**
 * Atomic window publication gives the last requested window authority after
 * replay. A call deferred behind replay cannot fulfill until that window's
 * own work applies. A call made after a failed replay rejects while the
 * settled public window remains available. The source fixture controls applied
 * receipts and the model sorts and slices the authored relation.
 */
const demandChanges = [
  'supersede-failing-demand',
  'retire-failing-demand',
] as const
const keyOwnership = [
  'retired-key-in-held-segment',
  'key-covered-by-later-segment',
] as const
const nestedEpisodes = [
  'nested-window-demand',
  'nested-query-ref-window-demand',
  'nested-union-window-demand',
  'nested-join-window-demand',
] as const
const episodes = [
  'cached-winner',
  'covered-shrink',
  'held-winner',
  'failed-replay',
  'failed-replay-two-acquisitions',
  'retire-replay-demand',
  'successor-replay-before-resume',
  'grow-demand-after-failed-replay',
  'new-demand-in-replay-verdict',
  'retry-exact-demand',
  'cleanup-during-retry',
  'restart-during-retry',
  ...nestedEpisodes,
  'same-key-route-change',
  ...demandChanges,
  ...keyOwnership,
  'query-reload',
  'inherit-active-offset',
  'inherit-active-limit',
] as const
type Episode = (typeof episodes)[number]
type History = { episode: Episode; descending: boolean; width: 1 | 2 }
type Window = { offset: number; limit: number }
type Page = {
  window: Window | undefined
  rows: Array<{ id: string; children: Array<number>; middle?: Array<number> }>
}
type Receipt = {
  result:
    | 'fulfilled'
    | 'rejected'
    | 'aborted'
    | 'other-rejection'
    | 'threw'
    | 'invalid-return'
  page: Page
}
type CallCheck = { page: Page; receipts: Array<Receipt | null> }

const parents = [1, 2, 3, 4, 5].map((key) => ({
  id: String(key),
  key,
  childKey: key,
  revision: 0,
}))
type Parent = (typeof parents)[number]
const children = parents.map(({ key }) => ({
  id: key * 10,
  parentId: key,
  value: key,
}))
const checksKeyOwnership = (episode: Episode) =>
  episode === 'retired-key-in-held-segment' ||
  episode === 'key-covered-by-later-segment'
const startsWithSingleParent = (episode: Episode) =>
  checksKeyOwnership(episode) || episode === 'grow-demand-after-failed-replay'
const initialWindow = ({ episode, width }: History): Window => ({
  offset: 0,
  limit: startsWithSingleParent(episode)
    ? 4
    : episode === 'failed-replay-two-acquisitions' ||
        episode === 'covered-shrink'
      ? 2
      : episode === 'new-demand-in-replay-verdict'
        ? 1
        : width,
})
const earlierWindow = ({ width }: History): Window => ({
  offset: 2,
  limit: width === 1 ? 2 : 1,
})
const inheritsActiveWindow = ({ episode }: History) =>
  episode === 'inherit-active-offset' || episode === 'inherit-active-limit'
const changesDemandFromHealth = (episode: Episode) =>
  episode === 'supersede-failing-demand' || episode === 'retire-failing-demand'
const retiresRetryRun = (episode: Episode) =>
  episode === 'cleanup-during-retry' || episode === 'restart-during-retry'
const hasNestedDemand = (episode: Episode) =>
  nestedEpisodes.some((nested) => nested === episode)
const holdsNestedMiddle = (episode: Episode) =>
  episode === 'nested-window-demand' || episode === 'nested-join-window-demand'
const winningWindow = (history: History): Window => {
  if (history.episode === 'retire-failing-demand')
    return { offset: 0, limit: 0 }
  if (history.episode === 'new-demand-in-replay-verdict')
    return { offset: 1, limit: 1 }
  if (history.episode === 'covered-shrink')
    return { offset: history.width - 1, limit: 1 }
  if (history.episode === 'inherit-active-limit')
    return { ...earlierWindow(history), offset: 1 }
  return {
    offset:
      history.episode === 'cached-winner' ||
      history.episode === 'successor-replay-before-resume'
        ? 0
        : 2,
    limit: history.width,
  }
}

function model(history: History) {
  const sign = history.descending ? -1 : 1
  const ordered = [...parents].sort((a, b) => sign * (a.key - b.key))
  const page = (window: Window): Page => ({
    window,
    rows: ordered
      .slice(window.offset, window.offset + window.limit)
      .map((parent) => ({
        id: parent.id,
        children: children
          .filter(({ parentId }) => parentId === parent.key)
          .map(({ id }) =>
            hasNestedDemand(history.episode) ? id + parent.key : id,
          ),
        ...(hasNestedDemand(history.episode) ? { middle: [parent.key] } : {}),
      })),
  })
  const winner = page(winningWindow(history))
  const prior = page(initialWindow(history))
  if (history.episode === 'same-key-route-change') {
    const revised = winner.rows[0]!
    revised.children = revised.children.map((id) => id + history.width)
  }
  if (checksKeyOwnership(history.episode)) {
    winner.window = prior.window
    winner.rows =
      history.episode === 'retired-key-in-held-segment'
        ? []
        : prior.rows.slice(0, 2)
  }
  if (startsWithSingleParent(history.episode))
    prior.rows = prior.rows.slice(0, 1)
  if (history.episode === 'retire-replay-demand') winner.rows = []
  return {
    prior,
    winner,
    grownKeys: [ordered[1]!.key, ordered[2]!.key].sort((a, b) => a - b),
  }
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  provider: IncludePublicationProvider,
  db: typeof DbModule,
) {
  const gates = [
    createDeferred<void>(),
    createDeferred<void>(),
    createDeferred<void>(),
  ]
  const beforeReload =
    history.episode === 'query-reload' ? createDeferred<void>() : undefined
  const secondReplay =
    history.episode === 'failed-replay-two-acquisitions'
      ? createDeferred<void>()
      : undefined
  let gate = gates[0]!
  let middleGate = gates[0]!
  const middleRequests = new Set<typeof middleGate>()
  let replayRequests = 0
  let onAcquisition: (() => void) | undefined
  const requests: Array<{
    gate: typeof gate
    keys: Array<number>
    signal?: AbortSignal
    subscription?: LoadSubsetOptions['subscription']
    refetch: boolean
  }> = []
  const source = provider(async ({ where, signal, subscription, refetch }) => {
    const rows = children.filter(
      (row) => !where || evaluateReferenceExpression(where, row) === true,
    )
    const current =
      secondReplay && gate === gates[1] && replayRequests++ === 1
        ? secondReplay
        : gate
    requests.push({
      gate: current,
      keys: rows.map(({ parentId }) => parentId),
      signal,
      subscription,
      refetch: refetch === true,
    })
    onAcquisition?.()
    await current.promise
    return rows
  })
  const orderedParents = history.descending ? [...parents].reverse() : parents
  let rootSync: Parameters<SyncConfig<Parent, string>['sync']>[0] | undefined
  const root: Collection<Parent, string> = retiresRetryRun(history.episode)
    ? db.createCollection<Parent, string>({
        getKey: (parent) => parent.id,
        sync: {
          sync(operations) {
            rootSync = operations
            operations.begin()
            for (const value of parents)
              operations.write({ type: 'insert', value })
            operations.commit()
            operations.markReady()
          },
        },
      })
    : db.createCollection(
        db.localOnlyCollectionOptions({
          getKey: (parent: Parent) => parent.id,
          initialData: startsWithSingleParent(history.episode)
            ? orderedParents.slice(0, 1)
            : parents,
        }),
      )
  const middle = hasNestedDemand(history.episode)
    ? provider(async ({ where }) => {
        const current = middleGate
        middleRequests.add(current)
        await current.promise
        return parents
          .map(({ key }) => ({ id: key, parentId: key, value: key }))
          .filter(
            (row) => !where || evaluateReferenceExpression(where, row) === true,
          )
      })
    : undefined
  const createPage = () =>
    db.createLiveQueryCollection((q) =>
      q
        .from({ parent: root })
        .orderBy(
          ({ parent }) => parent.key,
          history.descending ? 'desc' : 'asc',
        )
        .limit(secondReplay ? 1 : initialWindow(history).limit)
        .select(({ parent }) => {
          const leaf = (parentId: typeof parent.childKey) =>
            db.toArray(
              new db.Query()
                .from({ child: source.collection })
                .where(({ child }) => db.eq(child.parentId, parentId))
                .select(({ child }) => ({ id: db.add(child.id, parent.key) })),
            )
          if (middle && history.episode !== 'nested-window-demand') {
            const sourceQuery = new db.Query()
              .from({ input: middle.collection })
              .where(({ input }) => db.eq(input.parentId, parent.childKey))
              .select(({ input }) => ({
                id: input.id,
                parentId: input.parentId,
                leaf: leaf(input.parentId),
              }))
            if (history.episode === 'nested-join-window-demand') {
              return {
                id: parent.id,
                children: db.toArray(
                  q
                    .from({ anchor: root })
                    .innerJoin(
                      { middle: sourceQuery },
                      ({ anchor, middle: row }) =>
                        db.eq(anchor.key, row.parentId),
                    )
                    .where(({ middle: row }) =>
                      db.eq(row.parentId, parent.childKey),
                    )
                    .select(({ middle: row }) => ({
                      id: row.id,
                      leaf: row.leaf,
                    })),
                ),
              }
            }
            if (history.episode === 'nested-union-window-demand') {
              return {
                id: parent.id,
                children: db.toArray(
                  q
                    .from({ middle: new db.Query().unionAll(sourceQuery) })
                    .where(({ middle: row }) =>
                      db.eq(row.parentId, parent.childKey),
                    )
                    .select(({ middle: row }) => ({
                      id: row.id,
                      leaf: row.leaf,
                    })),
                ),
              }
            }
            return {
              id: parent.id,
              children: db.toArray(
                q
                  .from({ middle: sourceQuery })
                  .where(({ middle: row }) =>
                    db.eq(row.parentId, parent.childKey),
                  )
                  .select(({ middle: row }) => ({
                    id: row.id,
                    leaf: row.leaf,
                  })),
              ),
            }
          }
          return {
            id: parent.id,
            children: middle
              ? db.toArray(
                  q
                    .from({ middle: middle.collection })
                    .where(({ middle: row }) =>
                      db.eq(row.parentId, parent.childKey),
                    )
                    .select(({ middle: row }) => ({
                      id: row.id,
                      leaf: leaf(row.parentId),
                    })),
                )
              : db.toArray(
                  q
                    .from({ child: source.collection })
                    .where(({ child }) =>
                      db.eq(child.parentId, parent.childKey),
                    )
                    .select(({ child }) => ({
                      id:
                        history.episode === 'same-key-route-change'
                          ? db.add(child.id, parent.revision)
                          : child.id,
                    })),
                ),
          }
        }),
    )
  let live: ReturnType<typeof createPage>
  try {
    live = createPage()
  } catch (error) {
    observe(
      'query rejected',
      error instanceof Error ? error.name : String(error),
    )
    await source.cleanup()
    await middle?.cleanup()
    await root.cleanup()
    return
  }
  const childId = (row: unknown) => {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('id' in row) ||
      typeof row.id !== 'number'
    )
      throw new Error('The include did not return a numeric row ID')
    return row.id
  }
  const page = (): Page => ({
    window: live.utils.getWindow(),
    rows: live.toArray.map(({ id, children: rows }) => ({
      id,
      children: rows.flatMap((row) => {
        if (!('leaf' in row)) return [childId(row)]
        if (!Array.isArray(row.leaf))
          throw new Error('The middle row did not return a leaf array')
        return row.leaf.map(childId)
      }),
      ...(middle
        ? { middle: rows.filter((row) => 'leaf' in row).map(childId) }
        : {}),
    })),
  })
  const receipts: Array<Receipt | null> = []
  const publications: Array<Page['rows']> = []
  const replayError = new Error('source replay failed')
  const check = (checkpoint: string) =>
    observe(checkpoint, {
      page: page(),
      receipts: [...receipts],
    } satisfies CallCheck)
  const move = (requested: Partial<Window>) => {
    const index = receipts.push(null) - 1
    try {
      const result = live.utils.setWindow(requested)
      if (result !== true && !(result instanceof Promise)) {
        receipts[index] = { result: 'invalid-return', page: page() }
        return undefined
      }
      void Promise.resolve(result).then(
        () => {
          receipts[index] = { result: 'fulfilled', page: page() }
        },
        (error: unknown) => {
          receipts[index] = {
            result:
              error === replayError
                ? 'rejected'
                : error instanceof db.LoadSubsetOperationAbortedError
                  ? 'aborted'
                  : 'other-rejection',
            page: page(),
          }
        },
      )
      return result
    } catch {
      receipts[index] = { result: 'threw', page: page() }
      return undefined
    }
  }
  const active = (held: typeof gate) =>
    requests.some(
      (request) =>
        request.gate === held &&
        request.keys.length > 0 &&
        !request.signal?.aborted,
    )

  let unsubscribe: (() => void) | undefined
  try {
    const preload: {
      outcome: 'fulfilled' | 'rejected' | null
      error?: string
    } = { outcome: null }
    try {
      void live.preload().then(
        () => {
          preload.outcome = 'fulfilled'
        },
        (error: unknown) => {
          preload.outcome = 'rejected'
          preload.error = error instanceof Error ? error.name : String(error)
        },
      )
      gate.resolve()
      // All initial provider responses can now apply. Record a missing
      // preload receipt instead of waiting on the promise being judged.
      await flush()
    } catch (error) {
      observe(
        'preload rejected',
        error instanceof Error ? error.name : String(error),
      )
      return
    }
    if (preload.outcome === null) {
      observe('preload pending after initial responses', {
        status: live.status,
        acquisitions: requests.map(({ keys }) => keys),
        appliedKeys: [...source.collection.base.values()].map(
          ({ parentId }) => parentId,
        ),
      })
    } else if (preload.outcome === 'rejected') {
      observe('preload rejected', preload.error)
    }
    if (preload.outcome !== 'fulfilled') return
    if (secondReplay) await live.utils.setWindow(initialWindow(history))
    check('preloaded')
    if (history.episode === 'covered-shrink') {
      const totalRequests = requests.length
      const settled = move(winningWindow(history)) === true
      observe('covered move returned', { page: page(), settled })
      await flush()
      if (requests.length === totalRequests) observe('reach', history.episode)
      check('covered move settled')
      return
    }
    if (history.episode === 'cached-winner') {
      const subscriber = live.subscribeChanges(() =>
        publications.push(page().rows),
      )
      unsubscribe = () => subscriber.unsubscribe()
    }
    if (history.episode === 'same-key-route-change') {
      const subscriber = live.subscribeChanges(() =>
        publications.push(page().rows),
      )
      unsubscribe = () => subscriber.unsubscribe()
      const window = winningWindow(history)
      const revised = orderedParents[window.offset]!
      gate = gates[1]!
      move(window)
      await flush()
      const pending = requests.find(
        (request) =>
          request.gate === gate &&
          request.keys.includes(revised.childKey) &&
          !request.signal?.aborted,
      )
      const requestCount = requests.length
      // Changing an outer projection reroutes the include while its provider
      // predicate still asks for the same keys.
      root.update(revised.id, (draft) => {
        draft.revision = history.width
      })
      await flush()
      if (pending && root.get(revised.id)?.revision === history.width)
        observe('reach', history.episode)
      observe('same-key acquisition retained', {
        retained: Boolean(pending && !pending.signal?.aborted),
        extraRequests: requests.length - requestCount,
      })
      observe('same-key held publications', publications.splice(0))
      check('same-key route changed while held')
      gate.resolve()
      await flush()
      check('same-key acquisition applied')
      observe('same-key applied publications', publications)
      return
    }
    if (inheritsActiveWindow(history)) {
      const earlier = (gate = gates[1]!)
      move(earlierWindow(history))
      await flush()
      const earlierHeld = active(earlier) && receipts[0] === null
      check('active window before partial request')
      gate = gates[2]!
      move(
        history.episode === 'inherit-active-offset'
          ? { limit: history.width }
          : { offset: 1 },
      )
      await flush()
      if (earlierHeld) observe('reach', history.episode)
      check('partial request returned')
      earlier.resolve()
      gate.resolve()
      await flush()
      check('after partial request settles')
      return
    }
    if (changesDemandFromHealth(history.episode)) {
      // Route a visible row to an uncovered key before making the next move.
      // The health callback runs between the key's error and its continuation.
      gate = gates[1]!
      const first = history.descending ? parents.at(-1)! : parents[0]!
      const last = history.descending ? parents[0]! : parents.at(-1)!
      const expectedKeys = [
        last.key,
        ...orderedParents.slice(1, history.width).map(({ key }) => key),
      ]
      root.update(first.id, (draft) => {
        draft.childKey = last.key
      })
      await flush()
      const failing = requests.find(
        (request) =>
          request.gate === gate &&
          request.keys.length === expectedKeys.length &&
          expectedKeys.every((key) => request.keys.includes(key)) &&
          !request.signal?.aborted,
      )
      const replacement = { requested: false }
      const stop = live.on('health:change', () => {
        if (
          replacement.requested ||
          !live.health.error?.errors.some(({ cause }) => cause === replayError)
        )
          return
        replacement.requested = true
        gate = gates[2]!
        move(winningWindow(history))
      })
      try {
        gates[1]!.reject(replayError)
        await flush()
        if (
          failing &&
          replacement.requested &&
          (history.episode === 'retire-failing-demand' || active(gate))
        ) {
          observe('reach', history.episode)
        }
        observe('failed acquisition was current', failing !== undefined)
        observe('health while successor is held', live.health.error === null)
        gate.resolve()
        await flush()
        check('after demand replacement from health callback')
        observe('current health', {
          ready: live.isReady(),
          failed: live.health.error !== null,
        })
      } finally {
        stop()
      }
      return
    }
    if (checksKeyOwnership(history.episode)) {
      const first = orderedParents[0]!
      const second = orderedParents[1]!
      const third = orderedParents[2]!
      const growth = (gate = gates[1]!)
      root.insert([second, third])
      await flush()
      const held = requests.find(
        (request) =>
          request.gate === growth &&
          request.keys.length === 2 &&
          request.keys.includes(second.key) &&
          request.keys.includes(third.key),
      )
      const keepsEarlierKeys =
        history.episode === 'key-covered-by-later-segment'
      gate = gates[2]!
      root.delete(keepsEarlierKeys ? [third.id] : [first.id, third.id])
      await flush()
      const later = requests.find(
        (request) =>
          request.gate === gate &&
          request.keys.length === 2 &&
          request.keys.includes(first.key) &&
          request.keys.includes(second.key),
      )
      if (
        held &&
        !held.signal?.aborted &&
        (keepsEarlierKeys ? later !== undefined : !active(gate))
      )
        observe('reach', history.episode)
      growth.reject(replayError)
      await flush()
      observe(
        'outcome of held segment',
        live.health.error?.errors.some(({ cause }) => cause === replayError) ??
          false,
      )
      if (!keepsEarlierKeys) root.delete(second.id)
      gate.resolve()
      await flush()
      observe('health after last key settles', live.health.error === null)
      check('after current ownership settles')
      return
    }
    if (history.episode === 'grow-demand-after-failed-replay') {
      const truncate = source.truncate
      if (!truncate) throw new Error('This provider cannot author a truncate')
      const added = orderedParents[1]!
      const initialRequest = (gate = gates[1]!)
      // Pure growth creates a segment that can stay in use when more keys
      // arrive. A failed replacement would be retired on growth anyway.
      root.insert(added)
      await flush()
      const requestedInitial = requests.some(
        (request) =>
          request.gate === initialRequest &&
          request.keys.length === 1 &&
          request.keys[0] === added.key &&
          !request.signal?.aborted,
      )
      const initialError = new Error('first acquisition failed')
      initialRequest.reject(initialError)
      await flush()
      const initialFailed = live.health.error?.errors.some(
        ({ cause }) => cause === initialError,
      )
      const replay = (gate = gates[2]!)
      await truncate()
      await flush()
      const requestedReplay = requests.some(
        (request) =>
          request.gate === replay &&
          request.keys.includes(added.key) &&
          !request.signal?.aborted,
      )
      replay.reject(replayError)
      await flush()
      const replayDecided = live.health.error?.errors.some(
        ({ cause }) => cause === replayError,
      )
      observe(
        'failed replay replaced request error',
        replayDecided === true &&
          !live.health.error?.errors.some(
            ({ cause }) => cause === initialError,
          ),
      )
      gate = createDeferred<void>()
      gates.push(gate)
      root.insert(orderedParents[2]!)
      await flush()
      if (requestedInitial && initialFailed && requestedReplay && replayDecided)
        observe('reach', history.episode)
      const grown = requests.filter((request) => request.gate === gate)
      const loadedKeys = grown.flatMap(({ keys }) => keys)
      observe('grown demand receipts', {
        keys: [...new Set(loadedKeys)].sort((a, b) => a - b),
        refetch: grown.some((request) => request.refetch),
      })
      return
    }
    if (history.episode === 'new-demand-in-replay-verdict') {
      const truncate = source.truncate
      if (!truncate) throw new Error('This provider cannot author a truncate')
      gate = gates[1]!
      await truncate()
      await flush()
      gate.reject(replayError)
      await flush()
      const priorFailed = live.health.error?.errors.some(
        ({ cause }) => cause === replayError,
      )
      const successor = (gate = gates[2]!)
      const newDemand = createDeferred<void>()
      gates.push(newDemand)
      const admission = { moved: false }
      const stop = live.on('health:change', () => {
        if (admission.moved || live.health.error !== null) return
        admission.moved = true
        gate = newDemand
        move({ offset: 0, limit: 2 })
      })
      try {
        await truncate()
        await flush()
        successor.resolve()
        await flush()
        check('replay cleared its error')
        const retained = requests.find(
          (request) => request.gate === newDemand && !request.signal?.aborted,
        )
        move(winningWindow(history))
        await flush()
        if (
          priorFailed &&
          admission.moved &&
          retained &&
          !retained.signal?.aborted
        ) {
          observe('reach', history.episode)
        }
        check('overlap still needs the new acquisition')
        newDemand.resolve()
        await flush()
        check('new acquisition completed both moves')
      } finally {
        stop()
      }
      return
    }
    if (
      history.episode === 'retry-exact-demand' ||
      retiresRetryRun(history.episode)
    ) {
      gate = gates[1]!
      const window = winningWindow(history)
      move(window)
      await flush()
      const first = active(gate)
      gate.reject(replayError)
      await flush()
      check('first acquisition rejected')
      gate = gates[2]!
      if (retiresRetryRun(history.episode)) {
        const restart = history.episode === 'restart-during-retry'
        const retryGate = gate
        const fresh = createDeferred<void>()
        gates.push(fresh)
        const retirement: { cleanup?: Promise<void>; inputApplied?: boolean } =
          {}
        const replacement: {
          duringRetry?: boolean
          firstRequest?: number
          settled?: boolean
        } = {}
        let insideRetry = false
        const stop = restart
          ? live.on('status:cleaned-up', () => {
              replacement.duringRetry = insideRetry
              replacement.firstRequest = requests.length
              gate = fresh
              void live.preload().then(
                () => {
                  replacement.settled = true
                },
                () => {
                  replacement.settled = false
                },
              )
            })
          : undefined
        if (restart) {
          const subscriber = live.subscribeChanges(() =>
            publications.push(page().rows),
          )
          unsubscribe = () => subscriber.unsubscribe()
        }
        onAcquisition = () => {
          onAcquisition = undefined
          // Queue source work in the graph turn that is retrying the route,
          // then end that run before the queued work can publish.
          const removed = orderedParents.at(-1)!
          const sync = rootSync!
          sync.begin()
          if (restart) {
            const parent = orderedParents[window.offset]!
            sync.write({
              type: 'update',
              value: { ...parent, childKey: removed.key },
            })
            retirement.inputApplied =
              sync.commit() === true &&
              root.get(parent.id)?.childKey === removed.key
          } else {
            sync.write({ type: 'delete', value: removed })
            retirement.inputApplied =
              sync.commit() === true && !root.has(removed.id)
          }
          insideRetry = true
          try {
            retirement.cleanup = live.cleanup()
            if (restart) void retirement.cleanup.catch(() => undefined)
          } finally {
            insideRetry = false
          }
        }
        try {
          move(window)
          if (!restart) await retirement.cleanup
          await flush()
        } finally {
          stop?.()
        }
        const retired = requests.find(
          (request) => request.gate === retryGate && request.refetch,
        )
        if (
          first &&
          retirement.cleanup &&
          retirement.inputApplied &&
          retired?.signal?.aborted &&
          (!restart || (replacement.duringRetry && active(fresh)))
        )
          observe('reach', history.episode)
        if (restart) {
          const restartedRequests = () =>
            requests.slice(replacement.firstRequest ?? requests.length)
          const record = (checkpoint: string) =>
            observe(checkpoint, {
              page: page(),
              oldReceipt: receipts[1]?.result,
              ready: replacement.settled,
              requests: restartedRequests().map(({ keys, subscription }) => ({
                keys,
                retired:
                  retired !== undefined &&
                  subscription === retired.subscription,
              })),
              publications: [...publications],
            })
          record('restarted while retry was on stack')
          retryGate.resolve()
          await flush()
          record('retired response during restart')
          fresh.resolve()
          // Both receipts are controlled by this driver. Observe a replacement
          // that is still pending after delivery instead of awaiting it.
          await flush()
          record('restarted window ready')
          return
        }
        check('retry run cleaned up')
        gate.resolve()
        await live.preload()
        await flush()
        check('fresh run after retry cleanup')
        return
      }
      move(window)
      await flush()
      if (first && active(gate)) observe('reach', history.episode)
      observe(
        'exact demand refetch',
        requests.some((request) => request.gate === gate && request.refetch),
      )
      gate.resolve()
      await flush()
      check('exact demand retry settled')
      return
    }
    if (hasNestedDemand(history.episode)) {
      middleGate = gates[1]!
      gate = gates[2]!
      const window = winningWindow(history)
      const wanted = orderedParents
        .slice(window.offset, window.offset + window.limit)
        .map(({ key }) => key)
      const initialMiddleApplied = wanted.every((key) =>
        middle!.collection.base.has(key),
      )
      const missingLeaves = () =>
        wanted.every((key) => !source.collection.base.has(key * 10))
      const initiallyMissing = missingLeaves()
      const subscriber = live.subscribeChanges(() =>
        publications.push(page().rows),
      )
      unsubscribe = () => subscriber.unsubscribe()
      move(window)
      await flush()
      const pendingMiddle = middleRequests.has(middleGate)
      const middleHeld = pendingMiddle && !active(gate)
      // A routed QueryRef or union can obtain the winning middle row during
      // the move. Release the provider response when the move starts that load.
      if (pendingMiddle) {
        check('middle acquisition held')
        middleGate.resolve()
        await flush()
      }
      const leafKeys = requests
        .filter((request) => request.gate === gate && !request.signal?.aborted)
        .flatMap(({ keys }) => keys)
      const leafHeld =
        wanted.every((key) => leafKeys.includes(key)) && missingLeaves()
      const middlePremise = holdsNestedMiddle(history.episode)
        ? middleHeld
        : initialMiddleApplied || middleHeld
      const reached = middlePremise && initiallyMissing && leafHeld
      observe('nested acquisition premise', {
        reached,
        wanted,
        leafKeys,
        initiallyMissing,
        leafHeld,
        pendingMiddle,
        middleHeld,
        initialMiddleApplied,
      })
      if (reached) observe('reach', history.episode)
      check('nested acquisition held')
      observe('held nested callbacks', [...publications])
      gate.resolve()
      await flush()
      check('nested acquisition applied')
      observe('nested callbacks after application', [...publications])
      return
    }
    if (beforeReload) {
      // Public reload restarts a healthy query only when its own node has a
      // request error. Reject a real include acquisition to establish it.
      gate = beforeReload
      const fault = Promise.resolve(
        live.utils.setWindow(winningWindow(history)),
      )
      const handled = fault.catch(() => undefined)
      await flush()
      beforeReload.reject(new Error('window acquisition failed before reload'))
      await handled
    }
    const replay = (gate = gates[1]!)
    const truncate = source.truncate
    if (!truncate) throw new Error('This provider cannot author a truncate')
    await truncate()
    await flush()
    const replayHeld = active(replay)
    gate = gates[2]!

    if (history.episode === 'failed-replay' || secondReplay) {
      replay.reject(replayError)
      if (secondReplay) {
        await flush()
        move(winningWindow(history))
        await flush()
        check('between replay failures')
        secondReplay.reject(
          new Error('second acquisition in the same replay failed'),
        )
      }
      await flush()
      const failed = live.health.error !== null
      move(winningWindow(history))
      await flush()
      if (replayHeld && failed && (!secondReplay || replayRequests === 2))
        observe('reach', history.episode)
      check('after rejection')
      return
    }

    if (history.episode === 'retire-replay-demand') {
      move(winningWindow(history))
      await flush()
      check('before demand retirement')
      root.delete(parents.map(({ id }) => id))
      await flush()
      if (
        replayHeld &&
        requests.some(
          (request) => request.gate === replay && request.signal?.aborted,
        )
      ) {
        observe('reach', history.episode)
      }
      check('after demand retirement')
      replay.resolve()
      await flush()
      check('after obsolete delivery')
      return
    }

    if (history.episode === 'successor-replay-before-resume') {
      const replaySubscription = requests.find(
        (request) => request.gate === replay,
      )?.subscription
      if (!replaySubscription)
        throw new Error('The first replay did not issue an acquisition')
      const winner = winningWindow(history)
      move({ ...winner, limit: winner.limit - 1 })
      await flush()
      check('first replay held')
      const successor = { started: false, coveredMoveCompleted: false }
      const stop = replaySubscription.on('status:ready', () => {
        if (successor.started) return
        successor.started = true
        successor.coveredMoveCompleted = move(winner) === true
        void truncate()
      })
      try {
        replay.resolve()
        await flush()
        if (replayHeld && successor.coveredMoveCompleted && active(gate))
          observe('reach', history.episode)
        check('successor replay held')
        gate.resolve()
        await flush()
        check('successor replay settled')
      } finally {
        stop()
      }
      return
    }

    if (history.episode === 'query-reload') {
      move(winningWindow(history))
      await flush()
      check('before reload')
      const reload = live.reload()
      void reload.catch(() => undefined)
      await flush()
      if (
        replayHeld &&
        requests.some(
          (request) => request.gate === replay && request.signal?.aborted,
        ) &&
        active(gate)
      )
        observe('reach', 'query-reload')
      check('replacement query loading')
      replay.resolve()
      gate.resolve()
      await flush()
      check('after reload')
      return
    }

    // A drained read would miss an overwritten intermediate publication. For
    // the covered winner, make both moves eligible without further loads.
    move(
      history.episode === 'cached-winner'
        ? { offset: 0, limit: history.width - 1 }
        : { offset: 1, limit: history.width },
    )
    move(winningWindow(history))
    await flush()
    check('during replay')
    replay.resolve()
    await flush()
    if (history.episode === 'held-winner') {
      if (replayHeld && active(gate)) observe('reach', 'held-winner')
      check('during winning acquisition')
    } else if (replayHeld) {
      observe('reach', 'cached-winner')
      check('covered winner after replay')
    }
    gate.resolve()
    await flush()
    check('after recovery')
    if (history.episode === 'cached-winner')
      observe('publications', publications)
  } finally {
    unsubscribe?.()
    for (const pending of gates) pending.resolve()
    secondReplay?.resolve()
    beforeReload?.resolve()
    await live.cleanup()
    await source.cleanup()
    await middle?.cleanup()
    await root.cleanup()
  }
}

function compare(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  const law =
    'deferred window receipts follow the replay and the winning window'
  const checkpoint = (name: string) =>
    trace.find((event) => event.checkpoint === name)?.value
  const same = (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right)
  const rejectedQuery = checkpoint('query rejected')
  if (rejectedQuery !== undefined)
    return violation(
      'query rejected',
      'the legal query failed to compile',
      'nested includes accept their lexical ancestor scope',
      { actual: rejectedQuery, expected: 'compiled' },
    )
  const preloadError = checkpoint('preload rejected')
  if (preloadError !== undefined)
    return violation(
      'preload rejected',
      'successful source acquisitions did not establish the initial window',
      'preload waits for applied coverage',
      { actual: preloadError, expected: 'ready' },
    )
  const pendingPreload = checkpoint('preload pending after initial responses')
  if (pendingPreload !== undefined)
    return violation(
      'preload pending after initial responses',
      'preload did not settle after the initial responses were released',
      'preload waits for applied coverage',
      { actual: pendingPreload, expected: 'ready' },
    )
  const failed =
    history.episode === 'failed-replay' ||
    history.episode === 'failed-replay-two-acquisitions'
  const final = failed ? expected.prior : expected.winner
  const count =
    history.episode === 'failed-replay' ||
    history.episode === 'covered-shrink' ||
    history.episode === 'retire-replay-demand' ||
    hasNestedDemand(history.episode) ||
    history.episode === 'same-key-route-change' ||
    changesDemandFromHealth(history.episode)
      ? 1
      : 2
  const receipts = Array.from({ length: count }, (): Receipt => ({
    result: failed ? 'rejected' : 'fulfilled',
    page: final,
  }))
  const cuts = new Map<string, CallCheck>([
    ['preloaded', { page: expected.prior, receipts: [] }],
  ])
  if (history.episode === 'covered-shrink') {
    const returned = checkpoint('covered move returned') as
      { page: Page; settled: boolean } | undefined
    if (!returned || (returned.settled && !same(returned.page, final)))
      return violation(
        'covered move returned',
        'the covered move reported success before its window published',
        'synchronous covered window publication',
        { actual: returned?.page, expected: final },
      )
    cuts.set('covered move settled', { page: final, receipts })
  } else if (history.episode === 'same-key-route-change') {
    const retentionLaw = 'a new route with the same keys keeps pending coverage'
    const acquisition = checkpoint('same-key acquisition retained')
    const expectedAcquisition = { retained: true, extraRequests: 0 }
    if (!same(acquisition, expectedAcquisition))
      return violation(
        'same-key acquisition retained',
        'a route change reacquired the same still-pending keys',
        retentionLaw,
        { actual: acquisition, expected: expectedAcquisition },
      )
    for (const [name, rows] of [
      ['same-key held publications', expected.prior.rows],
      ['same-key applied publications', final.rows],
    ] as const) {
      const actual = checkpoint(name) as Array<Page['rows']> | undefined
      if (
        !actual ||
        (name === 'same-key applied publications' && actual.length === 0) ||
        actual.some((published) => !same(published, rows))
      )
        return violation(
          name,
          'a callback exposed a different window',
          retentionLaw,
          {
            actual,
            expected: rows,
          },
        )
    }
    cuts.set('same-key route changed while held', {
      page: expected.prior,
      receipts: [null],
    })
    cuts.set('same-key acquisition applied', { page: final, receipts })
  } else if (changesDemandFromHealth(history.episode)) {
    if (
      checkpoint('failed acquisition was current') !== true ||
      checkpoint('reach') !== history.episode
    ) {
      return violation(
        'demand replacement',
        'the failed acquisition did not own the changed route',
        law,
      )
    }
    const actual = checkpoint('current health')
    const expectedHealth = { ready: true, failed: false }
    if (checkpoint('health while successor is held') !== true)
      return violation(
        'health while successor is held',
        'the retired request error remained after replacement',
        'request errors follow current key ownership',
      )
    if (!same(actual, expectedHealth)) {
      return violation(
        'current health',
        'retired demand still decided query health',
        law,
        { actual, expected: expectedHealth },
      )
    }
    cuts.set('after demand replacement from health callback', {
      page: final,
      receipts,
    })
  } else if (checksKeyOwnership(history.episode)) {
    const actual = {
      reported: checkpoint('outcome of held segment'),
      cleared: checkpoint('health after last key settles'),
    }
    const health = {
      reported: history.episode === 'retired-key-in-held-segment',
      cleared: true,
    }
    if (!same(actual, health))
      return violation(
        'outcome of held segment',
        'the segment reported an error for a key that it no longer decides',
        'request errors follow current key ownership',
        { actual, expected: health },
      )
    cuts.set('after current ownership settles', { page: final, receipts: [] })
  } else if (history.episode === 'grow-demand-after-failed-replay') {
    if (checkpoint('failed replay replaced request error') !== true)
      return violation(
        'failed replay replaced request error',
        'the earlier failed acquisition remained in query health',
        'replay settlement decides its own request errors',
      )
    const actual = checkpoint('grown demand receipts')
    const expectedRequests = { keys: expected.grownKeys, refetch: false }
    if (!same(actual, expectedRequests))
      return violation(
        'grown demand receipts',
        'an unsuccessful replay left required keys covered',
        'a failed replay establishes no key coverage',
        { actual, expected: expectedRequests },
      )
  } else if (history.episode === 'new-demand-in-replay-verdict') {
    cuts.set('replay cleared its error', {
      page: expected.prior,
      receipts: [null],
    })
    cuts.set('overlap still needs the new acquisition', {
      page: expected.prior,
      receipts: [null, null],
    })
    cuts.set('new acquisition completed both moves', { page: final, receipts })
  } else if (
    history.episode === 'retry-exact-demand' ||
    retiresRetryRun(history.episode)
  ) {
    const rejected: Receipt = { result: 'rejected', page: expected.prior }
    if (
      history.episode === 'retry-exact-demand' &&
      checkpoint('exact demand refetch') !== true
    )
      return violation(
        'exact demand refetch',
        'the adapter can reuse the failed receipt for this demand',
        'an exact retry revalidates failed demand',
      )
    cuts.set('first acquisition rejected', {
      page: expected.prior,
      receipts: [rejected],
    })
    if (history.episode === 'restart-during-retry') {
      type RestartCut = {
        page: Page
        oldReceipt: Receipt['result'] | undefined
        ready: boolean | undefined
        requests: Array<{ keys: Array<number>; retired: boolean }>
        publications: Array<Page['rows']>
      }
      const keys = new Set(expected.prior.rows.map(({ id }) => Number(id)))
      const modelPage = new Map(
        expected.prior.rows.map((row) => [row.id, row.children]),
      )
      const usesOnlyFreshRows = (rows: Page['rows']) =>
        rows.every(({ id, children: actual }) => {
          const expectedChildren = modelPage.get(id)
          return (
            expectedChildren !== undefined &&
            (actual.length === 0 || same(actual, expectedChildren))
          )
        })
      for (const name of [
        'restarted while retry was on stack',
        'retired response during restart',
        'restarted window ready',
      ]) {
        const actual = checkpoint(name) as RestartCut | undefined
        const ready = name === 'restarted window ready'
        if (
          !actual ||
          actual.oldReceipt !== 'aborted' ||
          actual.ready !== (ready ? true : undefined) ||
          !usesOnlyFreshRows(actual.page.rows) ||
          actual.publications.some((rows) => !usesOnlyFreshRows(rows)) ||
          actual.requests.some(
            (request) =>
              request.retired || request.keys.some((key) => !keys.has(key)),
          ) ||
          (ready && !same(actual.page, expected.prior))
        )
          return violation(
            name,
            'the retired retry affected the replacement run',
            'a retired graph cannot acquire or publish for its replacement',
            { actual, expected: expected.prior },
          )
      }
    } else if (history.episode === 'cleanup-during-retry') {
      const cleaned = { window: expected.prior.window, rows: [] }
      const aborted: Receipt = { result: 'aborted', page: cleaned }
      cuts.set('retry run cleaned up', {
        page: cleaned,
        receipts: [rejected, aborted],
      })
      cuts.set('fresh run after retry cleanup', {
        page: expected.prior,
        receipts: [rejected, aborted],
      })
    } else {
      cuts.set('exact demand retry settled', {
        page: final,
        receipts: [rejected, receipts[1]!],
      })
    }
  } else if (hasNestedDemand(history.episode)) {
    const premise = checkpoint('nested acquisition premise') as
      { reached: boolean; pendingMiddle: boolean } | undefined
    if (!premise?.reached)
      return violation(
        'nested acquisition premise',
        'the selected leaf acquisition was not held',
        'nested routing reaches the requested window',
        { actual: premise, expected: { reached: true } },
      )
    const callbacks = checkpoint('held nested callbacks')
    if (!same(callbacks, []))
      return violation(
        'held nested callbacks',
        'a nested window published before its required acquisition applied',
        'window publication includes nested demand',
        { actual: callbacks, expected: [] },
      )
    const complete = checkpoint('nested callbacks after application')
    if (
      !Array.isArray(complete) ||
      complete.length === 0 ||
      complete.some((rows) => !same(rows, final.rows))
    )
      return violation(
        'nested callbacks after application',
        'a callback did not expose the completed nested window',
        'window publication includes nested demand',
        { actual: complete, expected: final.rows },
      )
    if (premise.pendingMiddle)
      cuts.set('middle acquisition held', {
        page: expected.prior,
        receipts: [null],
      })
    cuts.set('nested acquisition held', {
      page: expected.prior,
      receipts: [null],
    })
    cuts.set('nested acquisition applied', { page: final, receipts })
  } else if (inheritsActiveWindow(history)) {
    cuts.set('active window before partial request', {
      page: expected.prior,
      receipts: [null],
    })
    cuts.set('partial request returned', {
      page: expected.prior,
      receipts: [null, null],
    })
    cuts.set('after partial request settles', { page: final, receipts })
  } else if (history.episode === 'query-reload') {
    const aborted = {
      page: expected.prior,
      receipts: [{ result: 'aborted', page: expected.prior }],
    } satisfies CallCheck
    cuts.set('before reload', { page: expected.prior, receipts: [null] })
    cuts.set('replacement query loading', aborted)
    cuts.set('after reload', aborted)
  } else if (history.episode === 'retire-replay-demand') {
    cuts.set('before demand retirement', {
      page: expected.prior,
      receipts: [null],
    })
    cuts.set('after demand retirement', { page: final, receipts })
    cuts.set('after obsolete delivery', { page: final, receipts })
  } else if (history.episode === 'successor-replay-before-resume') {
    cuts.set('first replay held', { page: expected.prior, receipts: [null] })
    cuts.set('successor replay held', {
      page: final,
      receipts: [null, receipts[1]!],
    })
    cuts.set('successor replay settled', { page: final, receipts })
  } else {
    if (!failed)
      cuts.set('during replay', {
        page: expected.prior,
        receipts: [null, null],
      })
    if (history.episode === 'held-winner') {
      cuts.set('during winning acquisition', {
        page: expected.prior,
        receipts: [null, null],
      })
    }
    if (history.episode === 'cached-winner') {
      cuts.set('covered winner after replay', { page: final, receipts })
      const publications = checkpoint('publications') as
        Array<Page['rows']> | undefined
      if (
        !publications ||
        publications.some((page) => !same(page, final.rows))
      ) {
        return violation(
          'publications',
          'a superseded window became public',
          law,
          { actual: publications, expected: final.rows },
        )
      }
    }
    if (history.episode === 'failed-replay-two-acquisitions') {
      cuts.set('between replay failures', {
        page: expected.prior,
        receipts: [null],
      })
    }
    cuts.set(failed ? 'after rejection' : 'after recovery', {
      page: final,
      receipts,
    })
  }
  for (const [name, value] of cuts) {
    const actual = checkpoint(name)
    if (!same(actual, value))
      return violation(name, 'window or call receipt differs', law, {
        actual,
        expected: value,
      })
  }
  return trace.some(
    (event) => event.checkpoint === 'reach' && event.value === history.episode,
  )
    ? pass
    : violation(
        'acquisition',
        'the authored replay or winning acquisition was absent',
        law,
      )
}

export function registerOrderedWindowReplayCalls(options: {
  id: string
  owns: Array<string>
  db: typeof DbModule
  provider: IncludePublicationProvider
  canTruncate: boolean
}) {
  const states = options.canTruncate
    ? episodes
    : [
        ...demandChanges,
        ...keyOwnership,
        ...nestedEpisodes,
        'same-key-route-change' as const,
      ]
  oracleProperty({
    id: options.id,
    law: {
      statement:
        'Deferred calls follow the latest requested window through applied settlement. A failed replay retains the settled page and establishes no coverage. Omitted bounds inherit the active window. A route change that asks for the same keys keeps pending coverage. Required nested include demand holds window publication through routed FROM, JOIN, and UNION sources. A demand retired during a health callback leaves no request error for its old keys. Cleanup aborts a retry and a retired graph cannot acquire or publish for its replacement run.',
      authority:
        'Live-query ARCHITECTURE.md, Atomic window publication, Cleanup, restart, and detached waiters, and laws 6, 16, and 17.',
      limits:
        'One eager ordered parent with one or two levels of on-demand includes. Core authors source truncates. Query receives nested acquisitions, same-key route changes, and demand changes during a request error callback.',
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        episode: fc.constantFrom(...states),
        descending: fc.boolean(),
        width: fc.constantFrom(1 as const, 2 as const),
      }),
      runs: 12,
      fixedSeeds: [2326],
      states,
      constructed: states.map((episode) => ({
        name: episode,
        enters: [episode],
        build: (sample: History) => ({
          ...sample,
          episode,
          width: changesDemandFromHealth(episode) ? 2 : sample.width,
        }),
      })),
    },
    resolve: (history) => history,
    model,
    driver: (history, observe) =>
      drive(history, observe, options.provider, options.db),
    check: compare,
  })
}
