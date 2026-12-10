// These are recorder controls, not product oracles. Product expectations stay
// in the replay owner; these tests prove its instrumentation does not invent a
// Promise, replace a primary failure, or leak hooks into a later history.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { aroundEach, expect, test } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { CollectionSubscription } from '../../src/collection/subscription.js'
import { Func, PropRef, Value } from '../../src/query/ir.js'
import { rejectAt } from '../oracle-assertion-adapter.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import {
  createReplayDriverObservation,
  observeFirstError,
  observeOrderedSnapshotResults,
  observeSnapshotRequests,
  observeWindowAnswer,
  observeWindowCall,
} from './replay-driver-observation.js'
import type { ReplayDriverScope } from './replay-driver-observation.js'
import type {
  LoadSubsetOptions,
  LoadSubsetRequestResult,
} from '../../src/types.js'

const recorder = createReplayDriverObservation(aroundEach)
const keyed = (id: number) =>
  new Func<boolean>(`eq`, [new PropRef([`id`]), new Value(id)])

function source() {
  return createCollection<{ id: number }, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return { loadSubset: () => true }
      },
    },
  })
}

test(`keeps thrown undefined distinct from absence and retains the first error`, () => {
  expect(observeWindowCall(() => undefined)).toEqual({
    kind: `returned`,
    value: undefined,
  })
  expect(
    observeWindowCall(() => {
      throw undefined
    }),
  ).toEqual({ kind: `threw`, error: undefined })
  const absent = { kind: `absent` } as const
  const first = observeFirstError(absent, undefined)
  expect(first).toEqual({ kind: `error`, error: undefined })
  expect(observeFirstError(first, new Error(`later`))).toBe(first)
  const explicit = new Error(`first`)
  const earlier = observeFirstError(absent, explicit)
  expect(observeFirstError(earlier, undefined)).toBe(earlier)
  expect(earlier).toEqual({ kind: `error`, error: explicit })
})

test(`admits literal public answers before using their Promise protocol`, async () => {
  expect(observeWindowAnswer(true)).toEqual({ kind: `true` })
  const operation = Promise.resolve()
  expect(observeWindowAnswer(operation)).toEqual({ kind: `promise`, operation })
  const thenable = observeWindowAnswer({
    then: (fulfilled: () => void) => fulfilled(),
  })
  expect(thenable.kind).toBe(`promise`)
  if (thenable.kind === `promise`) await thenable.operation
  for (const value of [undefined, false, null, {}, { then: false }])
    expect(observeWindowAnswer(value)).toEqual({ kind: `invalid`, value })
  const protocolError = new Error(`then getter failed`)
  const invalid = {
    get then() {
      throw protocolError
    },
  }
  expect(observeWindowAnswer(invalid)).toEqual({
    kind: `invalid`,
    value: invalid,
    protocolError,
  })
})

test(`observes native initial and later keyed receipts once without a prototype hook`, async () => {
  const prototype = CollectionSubscription.prototype.requestSnapshot
  const collection = source()
  const nativeSubscribe = collection.subscribeChanges
  let subscription: CollectionSubscription | undefined
  const received: Array<unknown> = []
  const forwarded: Array<unknown> = []
  const run = recorder.wrap((scope) => {
    scope.defer(() => collection.cleanup())
    observeSnapshotRequests(
      scope,
      collection,
      (_result, options) => received.push(options),
      (error) => {
        throw error
      },
    )
    subscription = collection.subscribeChanges(() => {}, {
      includeInitialState: true,
      whereExpression: keyed(1),
      onLoadSubsetResult: (_result, options) => forwarded.push(options),
    })
    scope.defer(() => subscription?.unsubscribe())
    expect(received).toHaveLength(1)
    expect(forwarded).toEqual(received)
    subscription.requestSnapshot({
      where: keyed(2),
      onLoadSubsetResult: (_result, options) => forwarded.push(options),
    })
    expect(received).toHaveLength(2)
    expect(forwarded).toEqual(received)
    expect(CollectionSubscription.prototype.requestSnapshot).toBe(prototype)
    expect(Object.hasOwn(subscription, `requestSnapshot`)).toBe(true)
  })
  await run()
  expect(collection.subscribeChanges).toBe(nativeSubscribe)
  expect(Object.hasOwn(subscription!, `requestSnapshot`)).toBe(false)
  expect(CollectionSubscription.prototype.requestSnapshot).toBe(prototype)
  expect(collection.status).toBe(`cleaned-up`)
})

test(`an orphan scope cannot restore another native Collection's hooks`, async () => {
  const a = source()
  const b = source()
  const nativeA = a.subscribeChanges
  const nativeB = b.subscribeChanges
  let scopeA!: ReplayDriverScope
  let enterA!: () => void
  let releaseA!: () => void
  const enteredA = new Promise<void>((resolve) => (enterA = resolve))
  const heldA = new Promise<void>((resolve) => (releaseA = resolve))
  let enterB!: () => void
  let releaseB!: () => void
  const enteredB = new Promise<void>((resolve) => (enterB = resolve))
  const heldB = new Promise<void>((resolve) => (releaseB = resolve))
  const receivedA: Array<unknown> = []
  const receivedB: Array<unknown> = []
  const runA = recorder.wrap(async (scope) => {
    scopeA = scope
    scope.defer(() => a.cleanup())
    observeSnapshotRequests(
      scope,
      a,
      (_r, o) => receivedA.push(o),
      () => {},
    )
    enterA()
    await heldA
    scope.detach()
  })
  const runB = recorder.wrap(async (scope) => {
    scope.defer(() => b.cleanup())
    observeSnapshotRequests(
      scope,
      b,
      (_r, o) => receivedB.push(o),
      () => {},
    )
    const subscription = b.subscribeChanges(() => {})
    scope.defer(() => subscription.unsubscribe())
    enterB()
    await heldB
    subscription.requestSnapshot({ where: keyed(2) })
  })
  const pendingA = runA()
  await enteredA
  scopeA.dispose()
  expect(a.subscribeChanges).toBe(nativeA)
  const pendingB = runB()
  await enteredB
  const hookB = b.subscribeChanges
  expect(hookB).not.toBe(nativeB)
  releaseA()
  await pendingA
  expect(b.subscribeChanges).toBe(hookB)
  releaseB()
  await pendingB
  expect(receivedA).toEqual([])
  expect(receivedB).toHaveLength(1)
  expect(b.subscribeChanges).toBe(nativeB)
})

test(`setup and teardown faults preserve the original failure and release every resource`, async () => {
  const primary = new Error(`marked comparison checkpoint`)
  const cleanup = new Error(`cleanup diagnostic`)
  const collection = source()
  const nativeSubscribe = collection.subscribeChanges
  const cleaned: Array<string> = []
  const run = recorder.wrap((scope) => {
    scope.defer(() => {
      cleaned.push(`last`)
    })
    scope.defer(() => collection.cleanup())
    scope.defer(() => {
      cleaned.push(`throwing`)
      throw cleanup
    })
    observeSnapshotRequests(
      scope,
      collection,
      () => {},
      () => {},
    )
    rejectAt(`recorder setup comparison`, primary)
  })
  const failure = await run().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).cause).toBe(primary)
  expect((failure as AggregateError).errors[0]).toBe(primary)
  expect((failure as AggregateError).errors[1]).toBe(cleanup)
  expect(cleaned).toEqual([`throwing`, `last`])
  expect(collection.subscribeChanges).toBe(nativeSubscribe)
  expect(collection.status).toBe(`cleaned-up`)
})

test(`native asynchronous errors retain their originating scope and unknown late errors escape`, () => {
  // A separate Node host permits a real unhandled-rejection/uncaught-exception
  // event without asking Vitest to ignore it. It imports the exact recorder.
  const module = pathToFileURL(
    resolvePath(process.cwd(), `tests/query/replay-driver-observation.ts`),
  ).href
  const script = `
    import { createReplayDriverObservation } from ${JSON.stringify(module)};
    let hook;
    const recorder = createReplayDriverObservation((callback) => { hook = callback });
    const controller = new AbortController();
    const actual = { a: [], b: [], uncaught: [], unhandled: [], aborted: false };
    process.on('uncaughtException', error => actual.uncaught.push(error.message));
    process.on('unhandledRejection', error => actual.unhandled.push(error.message));
    await hook(async () => {
      let a, releaseA, releaseB, enterA, enterB;
      const enteredA = new Promise(resolve => enterA = resolve);
      const enteredB = new Promise(resolve => enterB = resolve);
      const heldA = new Promise(resolve => releaseA = resolve);
      const heldB = new Promise(resolve => releaseB = resolve);
      const runA = recorder.wrap(async scope => {
        a = scope;
        scope.onError = error => actual.a.push(error.message);
        enterA();
        await heldA;
        queueMicrotask(() => { throw new Error('late-A') });
        await new Promise(resolve => setImmediate(resolve));
      });
      const runB = recorder.wrap(async scope => {
        scope.onError = error => actual.b.push(error.message);
        enterB();
        await heldB;
      });
      const pendingA = runA();
      await enteredA;
      const pendingB = runB();
      await enteredB;
      // This callback is scheduled in A's native async context while B lives.
      const runOrigin = recorder.wrap(async scope => {
        scope.onError = error => actual.a.push(error.message);
        queueMicrotask(() => { throw new Error('A-microtask') });
        Promise.reject(new Error('A-rejection'));
        await new Promise(resolve => setImmediate(resolve));
      });
      await runOrigin();
      controller.abort(new Error('controlled test interruption'));
      actual.aborted = !a.active;
      releaseA();
      await pendingA;
      releaseB();
      await pendingB;
    }, { signal: controller.signal });
    console.log(JSON.stringify(actual));
  `
  const output = execFileSync(
    process.execPath,
    [`--import`, `tsx`, `--input-type=module`, `--eval`, script],
    { encoding: `utf8` },
  )
  expect(JSON.parse(output)).toEqual({
    a: [`A-microtask`, `A-rejection`],
    b: [],
    uncaught: [`late-A`],
    unhandled: [`A-rejection`],
    aborted: true,
  })
})

function nativeRecorderControl(body: string): Record<string, unknown> {
  const module = (path: string) =>
    JSON.stringify(pathToFileURL(resolvePath(process.cwd(), path)).href)
  const script = `
    import { createReplayDriverObservation, observeOrderedSnapshotResults, observeSnapshotRequests } from ${module(`tests/query/replay-driver-observation.ts`)};
    import { withOracleCleanup } from ${module(`tests/oracle-cleanup.ts`)};
    import { PropRef } from ${module(`src/query/ir.ts`)};
    import { createCollection } from ${module(`src/collection/index.ts`)};
    import { createLiveQueryCollection } from ${module(`src/query/index.ts`)};
    let hook;
    const recorder = createReplayDriverObservation(callback => { hook = callback });
    const controller = new AbortController();
    const events = [], uncaught = [], unhandled = [];
    process.on('uncaughtException', error => uncaught.push(error?.message ?? String(error)));
    process.on('unhandledRejection', error => unhandled.push(error?.message ?? String(error)));
    const turn = () => new Promise(resolve => setImmediate(resolve));
    ${body}
  `
  const actual = JSON.parse(
    execFileSync(
      process.execPath,
      [`--import`, `tsx`, `--input-type=module`, `--eval`, script],
      { encoding: `utf8` },
    ),
  ) as Record<string, unknown>
  const trace = process.env.REPLAY_DRIVER_CONTROL_TRACE
  if (trace) appendFileSync(trace, `${JSON.stringify(actual)}\n`)
  return actual
}

test(`hands completion microtasks to teardown without an unjudged active sink`, () => {
  const actual = nativeRecorderControl(`
    const unknown = new Error('completion-unknown');
    const known = new Error('completion-known');
    let scope;
    await hook(async () => {
      const run = recorder.wrap(current => {
        scope = current;
        current.onError = error => events.push('unjudged:' + error.message);
        current.onTeardownError = error => {
          if (error === known) events.push('known-teardown');
          else throw error;
        };
        current.defer(() => events.push('cleanup-start'));
        try {
          events.push('final-judgment');
          queueMicrotask(() => { events.push('unknown-callback'); throw unknown });
          queueMicrotask(() => { events.push('known-callback'); throw known });
        } finally {
          current.finish();
          events.push('body-finished');
        }
      });
      await run();
      events.push(scope.active ? 'still-active' : 'closed');
      await turn();
    }, { signal: controller.signal });
    console.log(JSON.stringify({ events, uncaught, unhandled }));
  `)
  expect(actual, JSON.stringify(actual)).toMatchObject({
    uncaught: [`completion-unknown`],
    unhandled: [],
  })
  const events = actual.events as Array<string>
  expect(events.filter((event) => event.startsWith(`unjudged:`))).toEqual([])
  expect(events).toContain(`known-teardown`)
  expect(events.indexOf(`body-finished`)).toBeLessThan(
    events.indexOf(`unknown-callback`),
  )
  expect(events.indexOf(`known-callback`)).toBeLessThan(
    events.indexOf(`cleanup-start`),
  )
  expect(events.at(-1)).toBe(`closed`)
})

test(`abort starts one-shot native cleanup while the driver body and a move drain stay gated`, () => {
  for (const failing of [false, true]) {
    const actual = nativeRecorderControl(`
    const failing = ${failing};
    const primary = new Error('interrupted primary comparison');
    const cleanupError = new Error('interrupted adapter cleanup');
    let releaseBody, releaseAdapter, releaseMove, entered;
    const bodyGate = new Promise(resolve => releaseBody = resolve);
    const adapterGate = new Promise(resolve => releaseAdapter = resolve);
    const moveGate = new Promise(resolve => releaseMove = resolve);
    const ready = new Promise(resolve => entered = resolve);
    let source, live, scope;
    const run = recorder.wrap(async current => {
      scope = current;
      source = createCollection({
        getKey: row => row.id,
        sync: { sync: operations => {
          operations.begin();
          operations.write({ type: 'insert', value: { id: 1, rank: 1 } });
          operations.commit();
          operations.markReady();
          return { cleanup: () => {
            events.push('adapter-cleanup-start');
            return adapterGate.then(() => {
              events.push('adapter-cleanup-settled');
              if (failing) throw cleanupError;
            });
          }};
        }},
      });
      current.defer(() => {
        events.push('source-cleanup-attempt');
        return source.cleanup().then(
          () => events.push('source-cleanup-settled'),
          error => { events.push('source-cleanup-rejected'); throw error },
        );
      });
      live = createLiveQueryCollection(q => q.from({ row: source }).select(({ row }) => row));
      current.defer(() => {
        events.push('live-cleanup-attempt');
        return live.cleanup().then(() => events.push('live-cleanup-settled'));
      });
      observeSnapshotRequests(current, source, () => {}, error => { throw error });
      const subscription = live.subscribeChanges(() => {});
      current.defer(() => {
        events.push('unsubscribe-attempt');
        subscription.unsubscribe();
      });
      current.defer(() => {
        events.push('pending-move-drain-start');
        return moveGate.then(() => events.push('pending-move-drain-settled'));
      });
      await live.preload();
      events.push('body-gated');
      entered();
      await bodyGate;
      events.push('body-released');
      if (failing) throw primary;
    });
    const nativeQueue = globalThis.queueMicrotask;
    const nativeRejectionListeners = process.listeners('unhandledRejection');
    let failure;
    const pending = hook(() => run(), { signal: controller.signal }).catch(error => { failure = error });
    await ready;
    const hooked = Object.hasOwn(source, 'subscribeChanges');
    controller.abort(new Error('controlled interruption'));
    const synchronousGlobals = {
      queueRestored: globalThis.queueMicrotask === nativeQueue,
      listenersRestored: process.listeners('unhandledRejection').length === nativeRejectionListeners.length &&
        nativeRejectionListeners.every(listener => process.listeners('unhandledRejection').includes(listener)),
    };
    events.push('abort-returned');
    await turn();
    const beforeRelease = {
      events: [...events], hooked,
      restored: !Object.hasOwn(source, 'subscribeChanges'),
      scopeClosed: !scope.active,
      liveSubscribers: live.subscribers.length,
      sourceSubscribers: source.subscribers.length,
      sourceStatus: source.status,
      synchronousGlobals,
    };
    releaseAdapter();
    releaseMove();
    await turn();
    const beforeBodyRelease = { events: [...events], sourceStatus: source.status };
    releaseBody();
    await pending;
    const includes = (error, wanted) => error === wanted ||
      (error instanceof AggregateError && error.errors.some(value => includes(value, wanted))) ||
      (error instanceof Error && error.cause !== undefined && includes(error.cause, wanted));
    const diagnostics = {
      failing,
      primaryPreserved: failure instanceof AggregateError && failure.cause === primary,
      cleanupPreserved: includes(failure, cleanupError),
    };
    console.log(JSON.stringify({ beforeRelease, beforeBodyRelease, events, uncaught, unhandled, diagnostics }));
  `)
    const before = actual.beforeRelease as {
      events: Array<string>
      hooked: boolean
      restored: boolean
      scopeClosed: boolean
      liveSubscribers: number
      sourceSubscribers: number
    }
    expect(before, JSON.stringify(actual)).toMatchObject({
      hooked: true,
      restored: true,
      scopeClosed: true,
      liveSubscribers: 0,
      sourceSubscribers: 0,
      synchronousGlobals: { queueRestored: true, listenersRestored: true },
    })
    for (const event of [
      `pending-move-drain-start`,
      `unsubscribe-attempt`,
      `live-cleanup-attempt`,
      `source-cleanup-attempt`,
      `adapter-cleanup-start`,
    ])
      expect(before.events, JSON.stringify(actual)).toContain(event)
    expect(before.events).not.toContain(`adapter-cleanup-settled`)
    expect(before.events).not.toContain(`body-released`)
    const middle = actual.beforeBodyRelease as {
      events: Array<string>
      sourceStatus: string
    }
    expect(middle.sourceStatus).toBe(`cleaned-up`)
    expect(middle.events).not.toContain(`body-released`)
    const events = actual.events as Array<string>
    for (const event of [
      `unsubscribe-attempt`,
      `live-cleanup-attempt`,
      `source-cleanup-attempt`,
      `adapter-cleanup-start`,
    ])
      expect(events.filter((seen) => seen === event)).toHaveLength(1)
    expect(events.indexOf(`unsubscribe-attempt`)).toBeLessThan(
      events.indexOf(`live-cleanup-attempt`),
    )
    expect(events.indexOf(`live-cleanup-attempt`)).toBeLessThan(
      events.indexOf(`source-cleanup-attempt`),
    )
    expect(actual).toMatchObject({
      uncaught: [],
      unhandled: [],
      diagnostics: {
        failing,
        primaryPreserved: failing,
        cleanupPreserved: failing,
      },
    })
  }
})

// The public subscription callback has exactly two arguments. The identity
// boundary is the native core callback, which may normalize the adapter values.
for (const channel of [`literal true`, `Promise`] as const) {
  test(`forwards exactly two initial ordered callback arguments for ${channel}`, async () => {
    const result: LoadSubsetRequestResult =
      channel === `literal true` ? true : Promise.resolve()
    const requests: Array<LoadSubsetOptions> = []
    const core: Array<{
      result: LoadSubsetRequestResult
      options: LoadSubsetOptions
    }> = []
    const observed: Array<{
      result: LoadSubsetRequestResult
      options: LoadSubsetOptions
    }> = []
    const forwarded: Array<ReadonlyArray<unknown>> = []
    const collection = createCollection<{ id: number }, number>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync: ({ markReady }) => {
          markReady()
          return {
            loadSubset: (options) => {
              requests.push(options)
              return result
            },
          }
        },
      },
    })
    const nativeSubscribe = collection.subscribeChanges
    const run = recorder.wrap(async (helperScope) => {
      helperScope.defer(() => collection.cleanup())
      // Abort disposes scopes in registration order. Register the helper first,
      // then detach it before the core scope also unwinds on success or failure.
      const throughCore = recorder.wrap(async (coreScope) => {
        coreScope.replace(
          collection,
          `subscribeChanges`,
          function (this: typeof collection, callback, options) {
            return nativeSubscribe.call(this, callback, {
              ...options,
              onLoadSubsetResult: (original, acquisition) => {
                core.push({ result: original, options: acquisition })
                options?.onLoadSubsetResult?.(original, acquisition)
              },
            })
          },
        )
        await withOracleCleanup(async () => {
          observeOrderedSnapshotResults(
            helperScope,
            collection,
            (original, options) => {
              observed.push({ result: original, options })
            },
          )
          const subscription = collection.subscribeChanges(() => {}, {
            includeInitialState: true,
            orderBy: [
              {
                expression: new PropRef([`id`]),
                compareOptions: {
                  direction: `asc`,
                  nulls: `first`,
                  stringSort: `locale`,
                },
              },
            ],
            limit: 1,
            onLoadSubsetResult: (...args) => {
              forwarded.push(args)
            },
          })
          helperScope.defer(() => subscription.unsubscribe())
          expect(requests).toHaveLength(1)
          expect(core).toHaveLength(1)
          expect(observed).toHaveLength(1)
          expect(forwarded).toHaveLength(1)
          expect(forwarded[0]).toHaveLength(2)
          const coreValues = core[0]
          if (coreValues === undefined)
            throw new Error(`Native initial callback was not observed`)
          expect(forwarded[0]?.[0]).toBe(coreValues.result)
          expect(forwarded[0]?.[1]).toBe(coreValues.options)
          expect(observed[0]?.result).toBe(coreValues.result)
          expect(observed[0]?.options).toBe(coreValues.options)
          if (coreValues.result !== true) await coreValues.result
        }, [() => helperScope.finish()])
      })
      await throughCore()
    })
    await run()
    expect(collection.subscribeChanges).toBe(nativeSubscribe)
    expect(collection.status).toBe(`cleaned-up`)
  })
}

// The interrupted checkpoint must run while the body is still gated. Finishing
// that orphan body later must not resurrect either per-instance replacement.
test(`abort restores ordered observer layers before the interrupted body resumes`, () => {
  for (const channel of [`literal true`, `Promise`] as const) {
    for (const failing of [false, true]) {
      const actual = nativeRecorderControl(`
        const channel = ${JSON.stringify(channel)};
        const failing = ${failing};
        const primary = new Error('interrupted ordered control');
        let entered, releaseBody;
        const ready = new Promise(resolve => entered = resolve);
        const bodyGate = new Promise(resolve => releaseBody = resolve);
        let helperScope, coreScope, subscription, coreSubscribe, helperSubscribe;
        const collection = createCollection({
          getKey: row => row.id,
          syncMode: 'on-demand',
          sync: { sync: ({ markReady }) => {
            markReady();
            return { loadSubset: () => channel === 'literal true' ? true : Promise.resolve() };
          } },
        });
        const nativeSubscribe = collection.subscribeChanges;
        const run = recorder.wrap(async scope => {
          helperScope = scope;
          helperScope.defer(() => {
            events.push('collection-cleanup');
            return collection.cleanup();
          });
          const throughCore = recorder.wrap(async current => {
            coreScope = current;
            coreScope.replace(collection, 'subscribeChanges', function (callback, options) {
              return nativeSubscribe.call(this, callback, {
                ...options,
                onLoadSubsetResult: (original, acquisition) => {
                  events.push('core-callback');
                  options?.onLoadSubsetResult?.(original, acquisition);
                },
              });
            });
            coreSubscribe = collection.subscribeChanges;
            await withOracleCleanup(async () => {
              observeOrderedSnapshotResults(helperScope, collection, () => events.push('helper-callback'));
              helperSubscribe = collection.subscribeChanges;
              subscription = collection.subscribeChanges(() => {}, {
                includeInitialState: true,
                orderBy: [{ expression: new PropRef(['id']), compareOptions: {
                  direction: 'asc', nulls: 'first', stringSort: 'locale',
                } }],
                limit: 1,
              });
              helperScope.defer(() => {
                events.push('unsubscribe');
                subscription.unsubscribe();
              });
              events.push('body-gated');
              entered();
              await bodyGate;
              events.push('body-released');
              if (failing) throw primary;
            }, [() => helperScope.finish()]);
          });
          await throughCore();
        });
        let failure;
        const pending = hook(() => run(), { signal: controller.signal }).catch(error => { failure = error });
        await ready;
        const layers = {
          coreInstalled: coreSubscribe !== nativeSubscribe,
          helperInstalled: helperSubscribe !== coreSubscribe,
          helperCurrent: collection.subscribeChanges === helperSubscribe,
        };
        controller.abort(new Error('controlled ordered interruption'));
        const afterAbort = {
          nativeRestored: collection.subscribeChanges === nativeSubscribe,
          snapshotRestored: !Object.hasOwn(subscription, 'requestSnapshot'),
          limitedSnapshotRestored: !Object.hasOwn(subscription, 'requestLimitedSnapshot'),
          helperClosed: !helperScope.active,
          coreClosed: !coreScope.active,
          bodyReleased: events.includes('body-released'),
        };
        await turn();
        const beforeRelease = {
          status: collection.status,
          subscribers: collection.subscribers.length,
          events: [...events],
        };
        releaseBody();
        await pending;
        console.log(JSON.stringify({
          channel, failing, layers, afterAbort, beforeRelease, events, uncaught, unhandled,
          nativeStillRestored: collection.subscribeChanges === nativeSubscribe,
          primaryPreserved: failure === primary,
          fulfilled: failure === undefined,
        }));
      `)
      expect(actual, JSON.stringify(actual)).toMatchObject({
        channel,
        failing,
        layers: {
          coreInstalled: true,
          helperInstalled: true,
          helperCurrent: true,
        },
        afterAbort: {
          nativeRestored: true,
          snapshotRestored: true,
          limitedSnapshotRestored: true,
          helperClosed: true,
          coreClosed: true,
          bodyReleased: false,
        },
        beforeRelease: { status: `cleaned-up`, subscribers: 0 },
        nativeStillRestored: true,
        primaryPreserved: failing,
        fulfilled: !failing,
        uncaught: [],
        unhandled: [],
      })
      const before = actual.beforeRelease as { events: Array<string> }
      expect(before.events).not.toContain(`body-released`)
      const events = actual.events as Array<string>
      for (const event of [
        `core-callback`,
        `helper-callback`,
        `unsubscribe`,
        `collection-cleanup`,
        `body-released`,
      ])
        expect(events.filter((seen) => seen === event)).toHaveLength(1)
      expect(events.indexOf(`unsubscribe`)).toBeLessThan(
        events.indexOf(`collection-cleanup`),
      )
      expect(events.indexOf(`collection-cleanup`)).toBeLessThan(
        events.indexOf(`body-released`),
      )
    }
  }
})
