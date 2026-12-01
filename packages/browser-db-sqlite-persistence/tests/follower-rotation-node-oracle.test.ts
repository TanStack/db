// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { oracleProperty } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { followerRotationReceiverOptions } from './follower-rotation-receiving-oracle'
import { createFollowerRotationTab } from './follower-rotation-support'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type {
  FollowerTab,
  InvokeFollowerTab,
} from './follower-rotation-receiver'

const { check, ...options } = followerRotationReceiverOptions(
  `node`,
  async (run) => {
    const host: { navigator?: { locks?: LockManager } } = globalThis
    if (!host.navigator?.locks || typeof BroadcastChannel !== `function`)
      throw new Error(`Native Node Web Locks and BroadcastChannel are required`)
    const directory = mkdtempSync(join(tmpdir(), `follower-rotation-`))
    const dbName = `fr-${crypto.randomUUID()}`
    await withOracleCleanup(
      () =>
        run(async (version, held) => {
          const database = createWASQLiteTestDatabase({
            filename: join(directory, `shared.sqlite`),
            timeout: 0,
          })
          const execute = database.execute.bind(database)
          // Both simulated tabs share one JS thread. A synchronous SQLite
          // busy wait would prevent the other tab from completing its turn.
          database.execute = async <TRow>(
            sql: string,
            params: ReadonlyArray<unknown> = [],
          ) => {
            for (let attempt = 0; ; attempt++) {
              try {
                return await execute<TRow>(sql, params)
              } catch (error) {
                if (
                  attempt >= 400 ||
                  (error as { code?: string }).code !== `SQLITE_BUSY`
                )
                  throw error
                await new Promise((resolve) => setTimeout(resolve, 2))
              }
            }
          }
          const tab = createFollowerRotationTab({
            database,
            dbName,
            version,
            holdReplies: held,
            holdRotation: held,
          })
          tab.start()
          const invoke: InvokeFollowerTab = <K extends keyof FollowerTab>(
            method: K,
            ...args: Parameters<FollowerTab[K]>
          ): Promise<Awaited<ReturnType<FollowerTab[K]>>> => {
            const operation = tab[method] as (
              ...input: typeof args
            ) => ReturnType<FollowerTab[K]>
            return Promise.resolve(operation(...args))
          }
          return invoke
        }),
      [() => rmSync(directory, { recursive: true, force: true })],
    )
  },
)

oracleProperty({
  id: `persistence.follower-rotation-node`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...options,
  check,
})
