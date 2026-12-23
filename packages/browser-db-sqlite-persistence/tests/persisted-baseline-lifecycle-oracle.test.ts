// @vitest-environment node
/**
 * This receiver owns the persisted-baseline lifecycle promise for the RxDB and
 * PowerSync adapters over browser persistence in real Chromium with OPFS,
 * checked on each persisted Collection's rows, status and health after the
 * replacement settles. It owns `src/browser-persistence.ts` and
 * `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`.
 *
 * ```ts
 * collection.cleanup() // → the held completion, released later, changes no rows, readiness or health of the next run
 *                      // → accepted rows stay owed; each resource is released once
 * collection.reload()  // → the replacement's complete result, whatever the retired run's held work does
 * ```
 *
 * `registerBaselineLifecycle` in
 * `db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle-suite.ts`
 * registers the shared judgment and grammar, and
 * `persisted-baseline-lifecycle-oracle.ts` states the law and its limits.
 * This receiver adds the host: `persisted-baseline-lifecycle.html` in actual
 * Chromium, once for RxDB (with stream failures) and once for PowerSync.
 */
import { resolve } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import { baselineCandidatePlugins } from '../../db-adapter-conformance/tests/persisted-baseline-candidate-plugins'
import { registerBaselineLifecycle } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from './adapter-chromium-host'
import type { BaselineLifecycleObservation } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/persisted-baseline-lifecycle.html`,
    ready: `runBaselineLifecycle`,
    plugins: baselineCandidatePlugins(resolve(import.meta.dirname, `../../..`)),
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
})
for (const { adapter, config } of [
  {
    adapter: `rxdb`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.rxdb.chromium-opfs`,
      defaultRuns: 24,
      streamFailure: true,
    },
  },
  {
    adapter: `powersync`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.powersync.chromium-opfs`,
      defaultRuns: 24,
      streamFailure: false,
    },
  },
] as const) {
  registerBaselineLifecycle(
    {
      ...config,
      owns: [
        `src/browser-persistence.ts`,
        `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`,
      ],
    },
    (history, id) =>
      captureBrowserHistory(host!, () =>
        host!.page.evaluate(
          async ({ adapter: name, history: h, id: key, candidate }) => {
            const receive = (
              window as unknown as {
                runBaselineLifecycle: (
                  adapter: typeof name,
                  history: typeof h,
                  id: string,
                  candidate: boolean,
                ) => Promise<BaselineLifecycleObservation>
              }
            ).runBaselineLifecycle
            return receive(name, h, key, candidate)
          },
          {
            adapter,
            history,
            id,
            candidate: process.env.TANSTACK_DB_BASELINE_EXPECT_HYDRATE !== `0`,
          },
        ),
      ),
  )
}
