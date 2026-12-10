// Ordinary apparatus controls for the recorder, not product-mutant evidence.
// The optional-argument control uses real subscriptions. The callback seam
// control supplies a bounded native method so exact identities remain visible.
import { describe, expect, it } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { CollectionSubscription } from '../../src/collection/subscription.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { recordEagerWindowSnapshots } from './pagination-eager-window-recorder.js'
import type { ReleaseLoadSubset } from '../../src/collection/subscription.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { CoreSnapshotTrace } from './pagination-eager-window-recorder.js'

type Row = { id: number; rank: number }
type ArgumentForm = `omitted` | `undefined` | `null` | `object`
type SnapshotOptions = NonNullable<
  Parameters<CollectionSubscription[`requestSnapshot`]>[0]
>
let sequence = 0
function eagerSource() {
  let adapterCalls = 0
  const source = createCollection<Row, number>({
    id: `eager-recorder-control-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: `eager`,
    autoIndex: `off`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({ type: `insert`, value: { id: 1, rank: 1 } })
        write({ type: `insert`, value: { id: 2, rank: 2 } })
        commit()
        markReady()
        return {
          loadSubset: () => {
            adapterCalls++
            return true
          },
        }
      },
    },
  })
  return { source, adapterCalls: () => adapterCalls }
}

async function snapshotForm(form: ArgumentForm, recording: boolean) {
  const { source } = eagerSource()
  await source.preload()
  const batches: Array<Array<number>> = []
  const subscription = source.subscribeChanges(
    (changes) => batches.push(changes.map(({ value }) => value.id)),
    { includeInitialState: false },
  )
  const recorder = recording ? recordEagerWindowSnapshots() : undefined
  let trace: CoreSnapshotTrace | undefined
  try {
    const args: Array<unknown> =
      form === `omitted`
        ? []
        : form === `undefined`
          ? [undefined]
          : form === `null`
            ? [null]
            : [{}]
    // Reflect.apply preserves null and the zero-versus-one argument distinction
    // without pretending null belongs to the typed public input domain.
    const first: unknown = Reflect.apply(
      subscription.requestSnapshot,
      subscription,
      args,
    )
    const subsequent = subscription.requestSnapshot({})
    trace = recorder?.snapshot()
    return { first, subsequent, batches, trace }
  } finally {
    recorder?.restore()
    subscription.unsubscribe()
    await source.cleanup()
  }
}

describe(`eager window snapshot recorder apparatus`, () => {
  it(`preserves absent options and their effect on a subsequent real snapshot`, async () => {
    for (const form of [`omitted`, `undefined`, `null`, `object`] as const) {
      const native = await snapshotForm(form, false)
      const recorded = await snapshotForm(form, true)
      expect({ ...recorded, trace: undefined }).toEqual({
        ...native,
        trace: undefined,
      })
      expect(
        recorded.trace?.entries.map(({ argumentForm }) => argumentForm),
      ).toEqual([form, `object`])
      expect(recorded.trace?.results).toEqual([])
      expect(recorded.first).toBe(true)
      expect(recorded.subsequent).toBe(form === `object`)
    }
  })

  it(`forwards native receivers, values, release, returns and throws without replacement`, () => {
    const prototype = CollectionSubscription.prototype
    const subscription = Object.create(prototype) as CollectionSubscription
    const nativeResult = Promise.resolve()
    const nativeOptions: LoadSubsetOptions = {
      subscription,
      limit: 3,
      offset: 1,
    }
    const nativeRelease: ReleaseLoadSubset = () => {}
    const nativeFault = new Error(`native method fault`)
    const observerFault = new Error(`observer fault`)
    for (const method of [
      `requestSnapshot`,
      `requestLimitedSnapshot`,
    ] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, method)!
      const callOrder: Array<string> = []
      const forwarded: Array<{
        receiver: unknown
        args: Array<unknown>
      }> = []
      let shouldThrow = false
      let observerThrows = false
      let expectedOptions: SnapshotOptions
      const nativeMethod = function (
        this: CollectionSubscription,
        ...args: Array<unknown>
      ) {
        expect(this).toBe(subscription)
        callOrder.push(`native entered`)
        const options = args[0] as SnapshotOptions
        if (options.onLoadSubsetResult)
          Reflect.apply(
            options.onLoadSubsetResult,
            method === `requestSnapshot` ? options : undefined,
            [nativeResult, nativeOptions, nativeRelease],
          )
        callOrder.push(`native observed`)
        if (shouldThrow) throw nativeFault
        return method === `requestSnapshot` ? false : undefined
      }
      Object.defineProperty(prototype, method, {
        ...descriptor,
        value: nativeMethod,
      })
      const recorder = recordEagerWindowSnapshots()
      try {
        expectedOptions = {
          limit: 3,
          onLoadSubsetResult: function (this: unknown, ...args) {
            callOrder.push(`observer`)
            forwarded.push({ receiver: this, args })
            if (observerThrows) throw observerFault
          },
        }
        const result: unknown = Reflect.apply(
          subscription[method],
          subscription,
          [expectedOptions],
        )
        expect(result).toBe(method === `requestSnapshot` ? false : undefined)
        expect(callOrder).toEqual([
          `native entered`,
          `observer`,
          `native observed`,
        ])
        expect(forwarded).toHaveLength(1)
        expect(forwarded[0]?.receiver).toBe(
          method === `requestSnapshot` ? expectedOptions : undefined,
        )
        expect(forwarded[0]?.args[0]).toBe(nativeResult)
        expect(forwarded[0]?.args[1]).toBe(nativeOptions)
        expect(forwarded[0]?.args[2]).toBe(nativeRelease)
        const firstTrace = recorder.snapshot()
        expect(firstTrace.entries).toHaveLength(1)
        expect(firstTrace.results).toHaveLength(1)
        expect(firstTrace.results[0]).toMatchObject({
          entrySequence: 1,
          resultKind: `promise`,
          limit: 3,
          offset: 1,
        })
        expect(firstTrace.results[0]?.resultId).toBeTypeOf(`number`)
        expect(
          new Set([
            firstTrace.entries[0]?.subscriptionId,
            firstTrace.results[0]?.resultId,
            firstTrace.results[0]?.optionsId,
            firstTrace.results[0]?.releaseId,
          ]).size,
        ).toBe(4)
        shouldThrow = true
        let methodFailure: unknown
        try {
          Reflect.apply(subscription[method], subscription, [expectedOptions])
        } catch (error) {
          methodFailure = error
        }
        expect(methodFailure).toBe(nativeFault)
        shouldThrow = false
        observerThrows = true
        let callbackFailure: unknown
        try {
          Reflect.apply(subscription[method], subscription, [expectedOptions])
        } catch (error) {
          callbackFailure = error
        }
        expect(callbackFailure).toBe(observerFault)
        const finalTrace = recorder.snapshot()
        expect(finalTrace.results.map(({ resultId }) => resultId)).toEqual([
          firstTrace.results[0]?.resultId,
          firstTrace.results[0]?.resultId,
          firstTrace.results[0]?.resultId,
        ])
        expect(firstTrace.entries).toHaveLength(1)
        expect(firstTrace.results).toHaveLength(1)
      } finally {
        recorder.restore()
        Object.defineProperty(prototype, method, descriptor)
      }
    }
  })

  it(`records real eager indexed core work while the adapter loader stays idle`, async () => {
    const { source, adapterCalls } = eagerSource()
    source.createIndex((row) => row.rank, { indexType: BTreeIndex })
    source.createIndex((row) => row.id, { indexType: BTreeIndex })
    await source.preload()
    const recorder = recordEagerWindowSnapshots()
    const live = createLiveQueryCollection((query) =>
      query
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .orderBy(({ row }) => row.id)
        .limit(0)
        .select(({ row }) => ({ id: row.id, rank: row.rank })),
    )
    try {
      await live.preload()
      recorder.setPhase(`move`)
      const result = live.utils.setWindow({ offset: 0, limit: 1 })
      const direct = recorder.snapshot()
      const moveEntries = direct.entries.filter(({ phase }) => phase === `move`)
      expect(moveEntries.length).toBeGreaterThan(0)
      expect(
        direct.results.some(
          ({ entrySequence, resultKind }) =>
            moveEntries.some(
              ({ sequence: entry }) => entry === entrySequence,
            ) && resultKind === `true`,
        ),
      ).toBe(true)
      expect(adapterCalls()).toBe(0)
      if (result instanceof Promise) await result
      expect(live.utils.getWindow()).toEqual({ offset: 0, limit: 1 })
      expect(adapterCalls()).toBe(0)
    } finally {
      recorder.setPhase(`cleanup`)
      try {
        await live.cleanup()
      } finally {
        recorder.restore()
        await source.cleanup()
      }
    }
  })
})
