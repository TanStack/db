/**
 * This oracle owns PowerSync's promise that cleanup or reload retires a sync
 * run's authority while its persisted-baseline completion or adapter
 * acknowledgment is held, checked on the persisted Collection's rows, status
 * and health after the replacement settles, on the controlled and the
 * node-sqlite host. It owns `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.cleanup() // → the held completion, released later, changes no rows, readiness or health of the next run
 *                      // → accepted rows stay owed; each resource is released once
 * collection.reload()  // → the replacement's complete result, whatever the retired run's held work does
 *                      // → no unhandled rejection, when a source or receipt fails
 * ```
 *
 * The law, its model and its limits live in
 * `db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle.ts`, and
 * `persisted-baseline-lifecycle-oracle-suite.ts` registers it. This receiver
 * runs the real PowerSync adapter over a real local PowerSync database on each
 * storage host, without stream failures, with two fixed bases per constructed
 * history.
 */
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { observeBaselineLifecycle } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-driver'
import { registerBaselineLifecycle } from '../../db-adapter-conformance/tests/persisted-baseline-lifecycle-oracle-suite'
import { powerSyncBaselineLifecycleAdapter } from './persisted-baseline-lifecycle-driver'

for (const { host, config } of [
  {
    host: `controlled`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.powersync.controlled`,
      defaultRuns: 24,
      streamFailure: false,
    },
  },
  {
    host: `node-sqlite`,
    config: {
      property: `adapter-conformance.persisted-baseline-lifecycle.powersync.node-sqlite`,
      defaultRuns: 24,
      streamFailure: false,
    },
  },
] as const) {
  registerBaselineLifecycle(
    {
      ...config,
      owns: [`src/powersync.ts#powerSyncCollectionOptions`],
      // Each base opens a real PowerSync database: 5 fixed bases per
      // constructed history cost about 137 s of CI time on this file. Two
      // fixed bases keep it inside its CI job (P12), and each PR run's
      // random-seed units build their bases from a fresh seed (register M,
      // 2026-11-17, "2 fixed bases for three oracles" and "Random bases at
      // today's cost for expensive oracles").
      bases: 2,
    },
    async (h, id) => {
      const storage = createStartupHost(host)
      return withOracleCleanup(
        () =>
          observeBaselineLifecycle(
            powerSyncBaselineLifecycleAdapter,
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
