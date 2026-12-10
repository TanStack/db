// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { runSeedContinuation } from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-driver'
import {
  checkSeedContinuation,
  seedContinuationModel,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import { checkElectricPrefixAuthority } from './electric-prefix-authority-oracle'
import { recordElectricPrefixAuthority } from './electric-prefix-authority-sdk-driver'
import { recordElectricSeedContinuation } from './electric-seed-continuation-sdk-driver'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'
import type { SeedContinuationHistory } from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import type { Verdict } from '../../db/tests/oracle-property'
import type * as SdkHttpModule from '../../electric-db-collection/tests/sdk-http'

const bodyFault = vi.hoisted(() => ({ error: undefined as Error | undefined }))
vi.mock('../../electric-db-collection/tests/sdk-http', async (original) => {
  const actual =
    await original<
      typeof SdkHttpModule
    >()
  return {
    ...actual,
    controlledHttp: () => {
      const http = actual.controlledHttp()
      return {
        ...http,
        take: (...args: Parameters<typeof http.take>) =>
          bodyFault.error
            ? Promise.reject(bodyFault.error)
            : http.take(...args),
      }
    },
  }
})
// Faults happen after actual resource release. These controls judge receiving
// transport; the normal properties separately report unchanged product REDs.
const seed: SeedContinuationHistory = {
  timing: `before-restore`,
  seed: `none`,
  a: 2,
  b: 3,
  seedDifference: 1,
  change: 2,
}
const marker = `after actual database close`
const leaves = (error: unknown): Array<unknown> =>
  error instanceof AggregateError ? error.errors.flatMap(leaves) : [error]
const preserve = (
  primary: Verdict,
  diagnostics: ReadonlyArray<string> | undefined,
) => {
  expect(diagnostics?.join(` `)).toContain(marker)
  const judged = withReceivingDiagnostics(primary, diagnostics ?? [])
  expect(judged).toMatchObject(primary)
  expect(judged.kind === `violation` && judged.cause).toBeInstanceOf(
    AggregateError,
  )
}
const withDirectory = async (body: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), `resume-cleanup-control-`))
  return withOracleCleanup(
    () => body(directory),
    [() => rm(directory, { recursive: true, force: true })],
  )
}
function faultingDatabase(filename: string): BrowserWASQLiteDatabase {
  const database = createWASQLiteTestDatabase({ filename })
  return {
    execute: <TRow = unknown>(sql: string, params?: ReadonlyArray<unknown>) => {
      return database.execute<TRow>(sql, params)
    },
    close: async () => {
      await database.close?.()
      throw new Error(marker)
    },
  }
}
it(`retains the core seed observation when the real SQLite close rejects`, async () => {
  const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)
  const close = DatabaseSync.prototype.close
  const spy = vi
    .spyOn(DatabaseSync.prototype, `close`)
    .mockImplementation(function (this: InstanceType<typeof DatabaseSync>) {
      close.call(this)
      throw new Error(marker)
    })
  try {
    const result = await runSeedContinuation(seed)
    expect(checkSeedContinuation(seed, result).kind).toBe(`pass`)
    expect(() =>
      withReceivingDiagnostics(
        checkSeedContinuation(seed, result),
        result.cleanupErrors ?? [],
      ),
    ).toThrow(`Oracle receiving failed`)
    const wrong = {
      ...result,
      after: { ...result.after, token: `wrong successor` },
    }
    preserve(checkSeedContinuation(seed, wrong), wrong.cleanupErrors)
  } finally {
    spy.mockRestore()
  }
})
it(`retains the SDK seed observation through its final real database close`, async () =>
  withDirectory(async (directory) => {
    let opened = 0
    const result = await recordElectricSeedContinuation(
      seed,
      seedContinuationModel(seed),
      async () => {
        const filename = join(directory, `cache.sqlite`)
        return ++opened === 2
          ? faultingDatabase(filename)
          : createWASQLiteTestDatabase({ filename })
      },
      directory,
    )
    expect(opened).toBe(2)
    expect(checkSeedContinuation(seed, result).kind).toBe(`pass`)
    expect(() =>
      withReceivingDiagnostics(
        checkSeedContinuation(seed, result),
        result.cleanupErrors ?? [],
      ),
    ).toThrow(`Oracle receiving failed`)
    preserve(
      checkSeedContinuation(seed, {
        ...result,
        after: { ...result.after, token: `wrong successor` },
      }),
      result.cleanupErrors,
    )
  }))
it(`retains the SDK prefix observation through its real database close`, async () =>
  withDirectory(async (directory) => {
    const history = {
      loss: `present-after-reinsert` as const,
      key: `k`,
      value: 2,
      olderEdges: 0,
    }
    const result = await recordElectricPrefixAuthority(
      history,
      faultingDatabase(join(directory, `cache.sqlite`)),
      directory,
    )
    expect(checkElectricPrefixAuthority(history, result).kind).toBe(`pass`)
    expect(() =>
      withReceivingDiagnostics(
        checkElectricPrefixAuthority(history, result),
        result.cleanupErrors ?? [],
      ),
    ).toThrow(`Oracle receiving failed`)
    preserve(
      checkElectricPrefixAuthority(history, {
        ...result,
        source: {
          ...result.source,
          publications: [{ exposed: [], subscriber: [], changes: [] }],
        },
      }),
      result.cleanupErrors,
    )
  }))
it.each([`seed`, `prefix`] as const)(
  `keeps %s recording failure primary when real cleanup also fails`,
  async (kind) =>
    withDirectory(async (directory) => {
      const primary = new Error(`original record failure`)
      let caught: unknown
      bodyFault.error = primary
      try {
        if (kind === `seed`)
          await recordElectricSeedContinuation(
            seed,
            seedContinuationModel(seed),
            async () => faultingDatabase(join(directory, `cache.sqlite`)),
            directory,
          )
        else
          await recordElectricPrefixAuthority(
            {
              loss: `present-after-reinsert`,
              key: `k`,
              value: 2,
              olderEdges: 0,
            },
            faultingDatabase(join(directory, `cache.sqlite`)),
            directory,
          )
      } catch (error) {
        caught = error
      } finally {
        bodyFault.error = undefined
      }
      expect(caught).toBeInstanceOf(AggregateError)
      expect((caught as AggregateError).cause).toBe(primary)
      expect(leaves(caught)).toContain(primary)
      expect(
        leaves(caught).some(
          (error) => error instanceof Error && error.message === marker,
        ),
      ).toBe(true)
    }),
)
