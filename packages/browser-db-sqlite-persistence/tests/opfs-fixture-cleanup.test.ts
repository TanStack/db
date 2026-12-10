// @vitest-environment node
/** Cleanup calibration only. Product results retain their shared oracle checks. */
import { expect, it } from 'vitest'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  checkElectricGuardedAdmission,
  checkElectricGuardedAdmissionRecording,
  electricAdmissionPlan,
} from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import { directOwnershipHistories } from '../../query-db-collection/tests/persisted-direct-ownership-oracle'
import { baselineLifecycleHistories } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle'
import { startAdapterChromium } from './adapter-chromium-host'
import { receiveElectricGuardedAdmissionOPFS } from './electric-guarded-admission-receiving'

const receivers = [
  {
    name: `TrailBase hydration`,
    entry: `trailbase-lifecycle.html`,
    ready: `runTrailBaseHydration`,
    databaseName: `ps-trailbase-converted.sqlite`,
    args: [
      {
        previous: 3,
        old: 0,
        replacement: 6,
        oldList: `reject`,
        resumeAt: `replacement-ready`,
        initialRender: `default`,
      },
      `cleanup-calibration`,
    ],
  },
  {
    name: `Query ownership`,
    entry: `query-ownership.opfs.html`,
    ready: `runQueryPersistedDirectOwnership`,
    databaseName: `ps-query-direct-ownership.sqlite`,
    args: [directOwnershipHistories[0]!, `cleanup-calibration`],
  },
  {
    name: `Query select failures`,
    entry: `query-cross-adapter-receiving.opfs.html`,
    ready: `runQuerySelectFailures`,
    databaseName: `query-select-0.sqlite`,
    args: [
      {
        persisted: true,
        index: 28,
        failureStage: `select`,
        fetches: [
          { subset: 1, fails: `shared` },
          { subset: 1, fails: `fresh` },
          { subset: 2, fails: `fresh` },
          { subset: 1, fails: `shared` },
        ],
      },
    ],
  },
  {
    name: `Direct persisted demand`,
    entry: `powersync-direct-persisted-demand.opfs.html`,
    ready: `runDirectPersistedDemand`,
    databaseName: `ps-direct-demand-0.sqlite`,
    args: [
      { first: `never`, second: `held`, waitMs: 0 },
      `cleanup-calibration`,
    ],
  },
  {
    name: `Convex accepted predecessor`,
    entry: `adapter-persisted-demand-acceptance.opfs.html`,
    ready: `runAdapterPersistedAcceptance`,
    databaseName: `adapter-demand-acceptance-0.sqlite`,
    args: [
      {
        size: 6,
        text: `@l{!!$`,
        descending: false,
        acceptance: `before-next-callback`,
      },
      `cleanup-calibration`,
    ],
  },
  ...([`rxdb`, `powersync`] as const).map((adapter) => ({
    name: `${adapter} baseline lifecycle`,
    entry: `persisted-baseline-lifecycle.html`,
    ready: `runBaselineLifecycle`,
    databaseName: `ps-baseline-lifecycle.sqlite`,
    args: [
      adapter,
      baselineLifecycleHistories[0]!,
      `cleanup-calibration`,
      false,
    ],
  })),
]

it.each(receivers)(
  `retries a transient post-close busy handle in $name`,
  async ({ entry, ready, databaseName, args }) => {
    const host = await startAdapterChromium({
      entry: `/packages/browser-db-sqlite-persistence/e2e/${entry}`,
      ready,
    })
    await withOracleCleanup(async () => {
      const result = await host.page.evaluate(
        async ({ ready: method, databaseName: file, args: input }) => {
          const removeEntry = FileSystemDirectoryHandle.prototype.removeEntry
          const terminate = Worker.prototype.terminate
          let removals = 0
          let injected = 0
          let terminations = 0
          let terminationsAtInjection = 0
          Worker.prototype.terminate = function () {
            terminations++
            return terminate.call(this)
          }
          FileSystemDirectoryHandle.prototype.removeEntry = function (
            name,
            options,
          ) {
            if (name === file && ++removals === 2) {
              injected++
              terminationsAtInjection = terminations
              return Promise.reject(
                new DOMException(
                  `fixture handle release pending`,
                  `NoModificationAllowedError`,
                ),
              )
            }
            return removeEntry.call(this, name, options)
          }
          try {
            const receive = (
              window as unknown as Record<
                string,
                (...values: Array<unknown>) => Promise<unknown>
              >
            )[method]!
            const first = await receive(...input)
            const second = await receive(...input)
            return { injected, first, second, terminationsAtInjection }
          } finally {
            FileSystemDirectoryHandle.prototype.removeEntry = removeEntry
            Worker.prototype.terminate = terminate
          }
        },
        { ready, databaseName, args },
      )
      expect(result.injected).toBe(1)
      // close() received the worker's close reply and requested termination
      // before this post-close native removal can encounter a busy handle.
      // Native handle release itself can finish in a later browser task.
      expect(result.terminationsAtInjection).toBeGreaterThan(0)
      expect(result.first).not.toHaveProperty(`failure`)
      expect(result.second).not.toHaveProperty(`failure`)
      expect(result.first).not.toHaveProperty(`cleanupErrors.0`)
      expect(result.second).not.toHaveProperty(`cleanupErrors.0`)
      // Native handle-release timing is a teardown diagnostic. It must not
      // change the product trace that the oracle checks for determinism.
      if (ready === `runQuerySelectFailures`)
        expect(result.first).toEqual(result.second)
      expect(host.errors).toEqual([])
    }, [() => host.close()])
  },
  120_000,
)

// The exact guarded receiving callback must preserve what the lower host kept.
// Close the real context before injecting its failure; no database result is
// supplied by this fault. The shared product checker still judges the trace.
it.each([
  [`clean`, `page`],
  [`clean`, `context`],
  [`clean`, `combined`],
  [`mismatch`, `page`],
  [`mismatch`, `context`],
  [`mismatch`, `combined`],
] as const)(
  `preserves guarded %s judgment with %s receiving diagnostics`,
  async (outcome, fault) => {
    const host = await startAdapterChromium({
      entry: `/packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk.opfs.html`,
      ready: `runElectricDelivery`,
    })
    const browser = host.page.context().browser()!
    const newContext = browser.newContext.bind(browser)
    let closed = 0
    browser.newContext = async (options) => {
      const context = await newContext(options)
      const close = context.close.bind(context)
      context.close = async () => {
        if (fault !== `context`) {
          const page = context.pages()[0]!
          const delivered = page.waitForEvent(`pageerror`)
          await page.evaluate(() => {
            setTimeout(() => {
              throw new Error(`injected guarded page error`)
            }, 0)
          })
          await delivered
        }
        await close()
        closed++
        if (fault !== `page`) throw new Error(`injected guarded context close`)
      }
      return context
    }
    await withOracleCleanup(async () => {
      const plan = electricAdmissionPlan({
        scenario:
          outcome === `clean`
            ? `partial unseen update after ready`
            : `complete unseen update after ready`,
        key: 9,
        label: `context-fidelity`,
        paged: true,
      })
      const recording = await receiveElectricGuardedAdmissionOPFS(host, plan)
      expect(recording.trace.at(-1)?.checkpoint).toBe(`settled`)
      expect(closed).toBe(1)
      if (fault !== `context`)
        expect(recording.cleanupErrors.join(`\n`)).toContain(
          `injected guarded page error`,
        )
      if (fault !== `page`)
        expect(recording.cleanupErrors.join(`\n`)).toContain(
          `injected guarded context close`,
        )
      const verdict = checkElectricGuardedAdmission(plan, recording.trace)
      if (outcome === `clean`) {
        expect(verdict.kind).toBe(`pass`)
        expect(() =>
          checkElectricGuardedAdmissionRecording(plan, recording),
        ).toThrow(AggregateError)
      } else {
        expect(verdict).toMatchObject({
          kind: `violation`,
          checkpoint: `settled`,
          law: `complete versus partial rows`,
        })
        const mixed = checkElectricGuardedAdmissionRecording(plan, recording)
        expect(mixed).toMatchObject(verdict)
        if (mixed.kind !== `violation`)
          throw new Error(`Expected the original semantic judgment`)
        expect(mixed.cause).toBeInstanceOf(AggregateError)
      }
    }, [
      () => {
        browser.newContext = newContext
      },
      () => host.close(),
    ])
  },
  120_000,
)

it.each([`record`, `startup`] as const)(
  `preserves guarded %s primary before context cleanup fails`,
  async (phase) => {
    const host = await startAdapterChromium({
      entry: `/packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk.opfs.html`,
      ready: `runElectricDelivery`,
    })
    const browser = host.page.context().browser()!
    const newContext = browser.newContext.bind(browser)
    const primary = new Error(`injected guarded ${phase} failure`)
    const secondary = new Error(`injected guarded context release`)
    let closed = 0
    browser.newContext = async (options) => {
      const context = await newContext(options)
      const newPage = context.newPage.bind(context)
      context.newPage = async () => {
        const page = await newPage()
        if (phase === `startup`) page.goto = () => Promise.reject(primary)
        else page.evaluate = () => Promise.reject(primary)
        return page
      }
      const close = context.close.bind(context)
      context.close = async () => {
        await close()
        closed++
        throw secondary
      }
      return context
    }
    await withOracleCleanup(async () => {
      const plan = electricAdmissionPlan({
        scenario: `partial unseen update after ready`,
        key: 10,
        label: `primary`,
        paged: false,
      })
      let failure: unknown
      try {
        await receiveElectricGuardedAdmissionOPFS(host, plan)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).cause).toBe(primary)
      expect((failure as AggregateError).errors).toEqual([primary, secondary])
      expect(closed).toBe(1)
    }, [
      () => {
        browser.newContext = newContext
      },
      () => host.close(),
    ])
  },
  120_000,
)

it.each([`completed`, `record`, `startup`] as const)(
  `preserves the %s history result when context teardown fails`,
  async (phase) => {
    const host = await startAdapterChromium({
      entry: `/packages/browser-db-sqlite-persistence/e2e/native-powersync-receiving.opfs.html`,
      ready: `runNativePowerSyncBatchDecode`,
    })
    const browser = host.page.context().browser()!
    const newContext = browser.newContext.bind(browser)
    const primary = new Error(`injected ${phase} failure`)
    const cleanup = new Error(`injected context close failure`)
    let closed = 0
    browser.newContext = async (options) => {
      const context = await newContext(options)
      const close = context.close.bind(context)
      if (phase === `startup`) {
        const newPage = context.newPage.bind(context)
        context.newPage = async () => {
          const page = await newPage()
          page.goto = () => Promise.reject(primary)
          return page
        }
      }
      context.close = async () => {
        if (phase === `completed`) {
          const page = context.pages()[0]!
          const event = page.waitForEvent(`pageerror`)
          await page.evaluate(() => {
            setTimeout(() => {
              throw new Error(`context teardown page error`)
            }, 0)
          })
          await event
        }
        await close()
        closed++
        throw cleanup
      }
      return context
    }
    await withOracleCleanup(async () => {
      const operation = () =>
        host.captureFreshHistory(() =>
          phase === `record`
            ? Promise.reject(primary)
            : Promise.resolve({
                marker: `completed mismatch`,
                cleanupErrors: [],
              }),
        )
      if (phase === `completed`) {
        const result = await operation()
        expect(result.marker).toBe(`completed mismatch`)
        expect(result.cleanupErrors.join(` `)).toContain(cleanup.message)
        expect(result.browserErrors).toContain(`context teardown page error`)
      } else {
        let failure: unknown
        try {
          await operation()
        } catch (error) {
          failure = error
        }
        expect(failure).toBeInstanceOf(AggregateError)
        expect((failure as AggregateError).cause).toBe(primary)
        expect((failure as AggregateError).errors).toEqual([primary, cleanup])
      }
      expect(closed).toBe(1)
    }, [
      () => {
        browser.newContext = newContext
      },
      () => host.close(),
    ])
  },
  120_000,
)
