/** Ordinary harness tests: the shared product comparison stays in its owner. */
import fc from 'fast-check'
import { afterEach, expect, test, vi } from 'vitest'
import { includesRuntime } from '../../src/query/index.js'
import { BUCKET_FACADE_REF } from '../../src/query/live/materialized-pipeline.js'
import {
  checkRetirementInvariant,
  modelRetirementInvariant,
  receiveRetirementInvariant,
  retirementInvariantArbitrary,
  retirementPlans,
} from './bucket-facade-retirement-invariant-oracle.js'
import type { Collection } from '../../src/collection/index.js'

afterEach(() => vi.restoreAllMocks())

const examples = fc.sample(retirementInvariantArbitrary(), {
  seed: 20261202,
  numRuns: 3,
})
const cases = retirementPlans.flatMap((plan) =>
  ([`clean`, `wrong`, `incomplete`] as const).flatMap((recording) =>
    ([`none`, `first`, `middle`, `both`] as const).flatMap((stop) =>
      [false, true].map((adapterFailure) => ({
        plan,
        recording,
        stop,
        adapterFailure,
      })),
    ),
  ),
)

for (const variant of cases) {
  test(`${variant.plan.name}: ${variant.recording}, ${variant.stop} release, adapter failure ${variant.adapterFailure}`, async () => {
    for (const base of examples) {
      const history = {
        ...base,
        origin: variant.plan.origin,
        retraction: variant.plan.retraction,
      }
      const releases: Array<() => void> = []
      const attempted: Array<number> = []
      const facades = new Set<
        Collection<Record<string, unknown>, string | number>
      >()
      const failures: Array<string> = []
      let adapterAttempts = 0
      const create = includesRuntime.createBucketFacades
      const factory = vi
        .spyOn(includesRuntime, `createBucketFacades`)
        .mockImplementation((...args) => {
          const adapter = create(...args)
          const resolve = adapter.resolve.bind(adapter)
          let targetReads = 0
          vi.spyOn(adapter, `resolve`).mockImplementation((reference) => {
            // The final target read follows successful/failed flush recording.
            const target =
              typeof reference === `object` &&
              reference !== null &&
              BUCKET_FACADE_REF in reference &&
              (reference[BUCKET_FACADE_REF] as { bucketKey: string })
                .bucketKey === `target`
            if (
              target &&
              ++targetReads === 2 &&
              variant.recording === `incomplete`
            )
              throw new Error(`recording interrupted`)
            const facade = resolve(reference) as Collection<
              Record<string, unknown>,
              string | number
            >
            if (!facades.has(facade)) {
              facades.add(facade)
              const subscribe = facade.subscribeChanges.bind(facade)
              vi.spyOn(facade, `subscribeChanges`).mockImplementation(
                (...subscriptionArgs) => {
                  const subscription = subscribe(...subscriptionArgs)
                  const index = releases.length
                  const unsubscribe =
                    subscription.unsubscribe.bind(subscription)
                  releases.push(unsubscribe)
                  vi.spyOn(subscription, `unsubscribe`).mockImplementation(
                    () => {
                      attempted.push(index)
                      unsubscribe()
                      const middle = Math.floor(releases.length / 2)
                      if (
                        (index === 0 &&
                          (variant.stop === `first` ||
                            variant.stop === `both`)) ||
                        (index === middle &&
                          (variant.stop === `middle` ||
                            variant.stop === `both`))
                      ) {
                        const message = `release ${index}`
                        failures.push(message)
                        throw new Error(message)
                      }
                    },
                  )
                  return subscription
                },
              )
            }
            return facade
          })
          const flush = adapter.flush.bind(adapter)
          let flushes = 0
          vi.spyOn(adapter, `flush`).mockImplementation(() => {
            flushes++
            const final = flushes === (history.origin === `active` ? 3 : 2)
            if (final && variant.recording === `wrong`) {
              // A real layout-only publication after failed rollback or before
              // successful publication breaks the primary no-publication law.
              try {
                return flush()
              } finally {
                for (const facade of facades)
                  (
                    facade as unknown as {
                      _changes: {
                        emitEvents: (
                          changes: Array<never>,
                          ready: boolean,
                          layout: boolean,
                        ) => void
                      }
                    }
                  )._changes.emitEvents([], false, true)
              }
            }
            return flush()
          })
          const cleanup = adapter.cleanup.bind(adapter)
          vi.spyOn(adapter, `cleanup`).mockImplementation(() => {
            adapterAttempts++
            cleanup()
            if (variant.adapterFailure) {
              failures.push(`adapter cleanup`)
              throw new Error(`adapter cleanup`)
            }
          })
          return adapter
        })
      try {
        const receipt = await receiveRetirementInvariant(history)
        expect(attempted).toEqual(releases.map((_, index) => index))
        expect(adapterAttempts).toBe(1)
        expect([...facades].map((facade) => facade.subscriberCount)).toEqual(
          [...facades].map(() => 0),
        )
        if (variant.recording === `incomplete`) {
          expect(receipt.kind).toBe(`incomplete`)
          if (receipt.kind !== `incomplete`)
            throw new Error(`expected incomplete recording`)
          expect(receipt.recordingError).toContain(`recording interrupted`)
          for (const failure of failures)
            expect(receipt.recordingError).toContain(failure)
          expect(
            receipt.trace.some(
              ({ checkpoint }) => checkpoint === `retirement flush returns`,
            ),
          ).toBe(false)
        } else {
          expect(receipt.kind).toBe(`complete`)
          if (receipt.kind !== `complete`)
            throw new Error(`expected complete recording`)
          const diagnostics = receipt.cleanupErrors ?? []
          expect(diagnostics).toHaveLength(failures.length)
          failures.forEach((failure, index) =>
            expect(diagnostics[index]).toContain(failure),
          )
          const verdict = checkRetirementInvariant(
            history,
            receipt.trace,
            modelRetirementInvariant(history),
          )
          expect(verdict.kind).toBe(
            variant.recording === `wrong` ? `violation` : `pass`,
          )
          if (verdict.kind === `violation`)
            expect(verdict.checkpoint).toBe(`retirement flush returns`)
        }
      } finally {
        factory.mockRestore()
        // Instrumentation release is also independent of assertion failures.
        for (const release of releases) release()
        vi.restoreAllMocks()
      }
    }
  })
}
