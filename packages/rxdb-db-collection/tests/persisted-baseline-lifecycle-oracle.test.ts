/**
 * This oracle owns, on RxDB, the promise that cleanup or reload retires a
 * sync run's authority while its persisted-baseline completion or adapter
 * acknowledgment is held, checked on the persisted Collection's rows, status
 * and health after the replacement settles, on the controlled and the
 * node-sqlite host. It owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * collection.cleanup() // → the held completion, released later, changes no rows, readiness or health of the next run
 *                      // → accepted rows stay owed; each resource is released once
 * collection.reload()  // → the replacement's complete result, whatever the retired run's held work does
 *                      // → no unhandled rejection, when a source, receipt or stream fails
 * ```
 *
 * `db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle.ts`
 * states the law and its limits, and
 * `persisted-baseline-lifecycle-oracle-suite.ts` registers it. This receiver
 * runs the RxDB adapter in `persisted-baseline-lifecycle-driver.ts` over each
 * host's persistence, with stream failures enabled and 24 runs per host.
 */
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { observeBaselineLifecycle } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-driver'
import { registerBaselineLifecycle } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle-suite'
import { rxdbBaselineLifecycleAdapter } from './persisted-baseline-lifecycle-driver'

for (const { host, config } of [
  {
    host: `controlled`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.rxdb.controlled`,
      defaultRuns: 24,
      streamFailure: true,
    },
  },
  {
    host: `node-sqlite`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.rxdb.node-sqlite`,
      defaultRuns: 24,
      streamFailure: true,
    },
  },
] as const) {
  registerBaselineLifecycle(
    { ...config, owns: [`src/rxdb.ts#rxdbCollectionOptions`] },
    async (h, id) => {
      const storage = createStartupHost(host)
      return withOracleCleanup(
        () =>
          observeBaselineLifecycle(
            rxdbBaselineLifecycleAdapter,
            storage.persistence,
            storage.holdBaseline,
            h,
            id,
            process.env.TANSTACK_DB_BASELINE_EXPECT_HYDRATE !== `0`,
          ),
        [() => storage.close()],
      )
    },
  )
}
