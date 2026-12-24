// @vitest-environment node
/**
 * This oracle owns, on Chromium OPFS Browser coordinators, the
 * follower-rotation receiving promise of
 * `follower-rotation-receiving-oracle.ts`, checked on the follower's rows, load
 * settlement and claims. It owns `src/browser-coordinator.ts` and
 * `src/browser-persistence.ts`.
 *
 * ```ts
 * a fresh follower generation after cache rotation // → holds elected-owner notices until every retained demand reacquires
 * demand retirement under real SQLite contention   // → leaves the live claim valid; the remaining demand applies the later owner write
 * ```
 */
import { resolve } from 'node:path'
import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll } from 'vitest'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { realHostBudget, withRealHost } from '../../db/tests/real-host-budget'
import { startAdapterChromium } from './adapter-chromium-host'
import {
  followerRotationReceiverOptions,
  followerRotationSibReplayOptions,
} from './follower-rotation-receiving-oracle'
import { runFollowerReceiver } from './follower-rotation-receiver'
import type {
  FollowerTab,
  InvokeFollowerTab,
} from './follower-rotation-receiver'
import type {} from '../e2e/follower-rotation.opfs'

const entry = `/e2e/follower-rotation.opfs.html`
let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry,
    port: Number(process.env.TANSTACK_DB_FOLLOWER_OPFS_PORT ?? 0),
    ready: `followerRotationHostReady`,
    root: resolve(import.meta.dirname, `..`),
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
})

const withTabs: Parameters<typeof followerRotationReceiverOptions>[1] = async (
  run,
) => {
  const activeHost = host
  if (!activeHost) throw new Error(`The Chromium receiving host did not start`)
  const browser = activeHost.page.context().browser()
  if (!browser) throw new Error(`The oracle requires a Chromium browser`)
  // The three tabs of one lane share an origin and real OPFS state. Close
  // the context between lanes so unrelated histories cannot accumulate
  // databases and worker state in the same origin's storage.
  const context = await browser.newContext()
  const dbName = `fr-${crypto.randomUUID()}`
  const diagnostics: Array<string> = []
  const cleanups: Array<() => unknown> = []
  await withOracleCleanup(
    () =>
      run(async (version, held) => {
        const page = await context.newPage()
        cleanups.push(() => page.close())
        page.on(`pageerror`, (error) => diagnostics.push(error.message))
        page.on(`requestfailed`, (request) => {
          const failure = request.failure()?.errorText
          if (failure && failure !== `net::ERR_ABORTED`)
            diagnostics.push(`${request.url()}: ${failure}`)
        })
        const url = new URL(entry, activeHost.page.url())
        url.search = new URLSearchParams({
          db: dbName,
          version: String(version),
          hold: String(held),
        }).toString()
        await page.goto(url.toString())
        await page.waitForFunction(
          () => window.__followerRotation || window.__followerRotationFailure,
          undefined,
          // Observe startup in a background tab without waiting for a frame.
          // Let the OPFS worker's 30-second open deadline report its error.
          { polling: 50, timeout: 45_000 },
        )
        const failure = await page.evaluate(
          () => window.__followerRotationFailure,
        )
        if (failure) throw new Error(failure)
        const invoke: InvokeFollowerTab = <K extends keyof FollowerTab>(
          method: K,
          ...args: Parameters<FollowerTab[K]>
        ): Promise<Awaited<ReturnType<FollowerTab[K]>>> =>
          page.evaluate(
            ({ name, inputs }) => {
              const operation = window.__followerRotation![name] as (
                ...parameters: Array<string | number>
              ) => unknown
              return operation(...inputs)
            },
            {
              name: method,
              inputs: [...args] as Array<string | number>,
            },
          ) as Promise<Awaited<ReturnType<FollowerTab[K]>>>
        const invokeWithCleanupDeadline: InvokeFollowerTab = async <
          K extends keyof FollowerTab,
        >(
          method: K,
          ...args: Parameters<FollowerTab[K]>
        ): Promise<Awaited<ReturnType<FollowerTab[K]>>> => {
          if (method !== `cleanup`) return invoke(method, ...args)
          let deadline: ReturnType<typeof setTimeout> | undefined
          try {
            return await Promise.race([
              invoke(method, ...args),
              new Promise<never>((_resolve, reject) => {
                deadline = setTimeout(
                  () =>
                    reject(new Error(`Follower tab cleanup did not settle`)),
                  5_000,
                )
              }),
            ])
          } catch (error) {
            return withOracleCleanup<never>(() => {
              throw error
            }, [() => page.close()])
          } finally {
            clearTimeout(deadline)
          }
        }
        return invokeWithCleanupDeadline
      }),
    [
      () => withOracleCleanup(() => undefined, cleanups),
      () => context.close(),
      () => {
        if (diagnostics.length)
          throw new Error(`Chromium page errors: ${diagnostics.join(`, `)}`)
      },
    ],
  )
}

const { check, ...options } = followerRotationReceiverOptions(`opfs`, withTabs)

withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  id: `persistence.follower-rotation-opfs`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...options,
  check,
})

const { check: replayCheck, ...replayOptions } =
  followerRotationSibReplayOptions(`opfs`, withTabs)

oracleProperty({
  id: `persistence.follower-rotation-opfs.sib002`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...replayOptions,
  check: replayCheck,
})

// Three live claims share one physical OPFS database. The fresh owner holds
// its real SQLite transaction while a failed follower demand retires and the
// old owner asks for its rows. The shared receiver checks the old claim's
// read and the follower's public row, subscription, and applied receipt.
const overlap = `old cache read and demand retirement overlap an owner commit`
type ContentionHistory = {
  failedDemand: `release` | `abort`
  noticeBetween: boolean
}
const contentionHistory: fc.Arbitrary<ContentionHistory> = fc.record({
  failedDemand: fc.constantFrom(`release` as const, `abort` as const),
  noticeBetween: fc.boolean(),
})
withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  id: `persistence.follower-opfs-contention`,
  law: {
    statement: `After demand retirement, real SQLite contention does not invalidate a live claim or prevent the remaining follower demand from applying the later owner write.`,
    authority: `Follower rotation decisions #2139 and #2128; the persisted cache claim and applied-settlement laws; SQLite's transient BUSY contract.`,
    limits: `Three Chromium OPFS connections to one database, two generations, transient contention during one owner transaction, and release or abort of one failed demand.`,
  },
  owns: [`src/opfs-worker.ts#executeSqlInWorker`],
  histories: {
    arbitrary: contentionHistory,
    fixedSeeds: [2139],
    runs: 4,
    states: [overlap],
    constructed: ([`release`, `abort`] as const).map((failedDemand) => ({
      name: failedDemand,
      enters: [overlap],
      build: (input: ContentionHistory) => ({ ...input, failedDemand }),
    })),
  },
  resolve: (input: ContentionHistory) => input,
  model: recordedAssertionJudgment,
  driver: (history, observe) =>
    withTabs((open) =>
      runFollowerReceiver(
        open,
        {
          ...history,
          order: [`a`, `b`],
          fails: `b`,
          newDemand: false,
          contendedRetirement: true,
        },
        observe,
        // Preserve the public comparison before a failed native connection
        // can also fail during teardown. The check still reports cleanup
        // failure when every public comparison passes.
        (judge) =>
          recordAssertionJudgment(
            `contended follower public rows`,
            history,
            observe,
            judge,
          ),
      ),
    ),
  check: (_plan, trace, judgment) => {
    if (judgment.kind !== `pass`) return judgment
    return trace.some(
      ({ checkpoint, value }) => checkpoint === overlap && value === true,
    )
      ? judgment
      : violation(
          overlap,
          `the receiving history did not overlap`,
          `contention reach`,
        )
  },
  reached: (_plan, trace) =>
    trace
      .filter(
        ({ checkpoint, value }) => checkpoint === overlap && value === true,
      )
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `missing contention reach`,
      law: `contention reach`,
      history: { constructed: `release` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== overlap),
    },
  ],
  timeout: 120_000,
})
