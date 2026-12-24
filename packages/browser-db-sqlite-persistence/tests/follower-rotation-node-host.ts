// Native host mechanics shared by the property and its checker calibration.
// This supplies real SQLite/coordinators; it computes no expected rows.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createFollowerRotationTab } from './follower-rotation-support'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type {
  FollowerTab,
  InvokeFollowerTab,
} from './follower-rotation-receiver'

export async function withNodeFollowerTabs(
  run: (
    open: (version: number, held: boolean) => Promise<InvokeFollowerTab>,
  ) => Promise<void>,
): Promise<void> {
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
}
