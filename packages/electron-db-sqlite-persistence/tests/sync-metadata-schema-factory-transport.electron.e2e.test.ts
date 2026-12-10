/** Actual IPC diagnostic calibration through the primary receiving driver. */
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  checkSchemaFactory,
  schemaFactoryName,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'
import { receiveElectronSchemaFactory } from './sync-metadata-schema-factory-electron-driver'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import type { SchemaFactoryHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture({
    fixtureName: `sync-metadata-schema-factory`,
    mainAliases: {
      'better-sqlite3': resolve(
        import.meta.dirname,
        `e2e/reload-class/better-sqlite3-unavailable.cjs`,
      ),
    },
  })
}, 120_000)
afterAll(() => fixture?.close())
const inputHistory = (): SchemaFactoryHistory => {
  const history: SchemaFactoryHistory = {
    resolution: `same-schema`,
    currentWriter: `source`,
    operation: `snapshot`,
    value: 37,
    repeats: 2,
  }
  return { ...history, requiredState: schemaFactoryName(history) }
}
it(`reports a history-delivery failure before recording with its structured cause`, async () => {
  await expect(
    receiveElectronSchemaFactory(inputHistory(), fixture!.output, undefined, {
      historyDiagnosticFault: true,
    }),
  ).rejects.toMatchObject({
    message: `Electron schema receiver failed before recording`,
    cause: {
      boundaryDiagnostics: [
        {
          name: `Error`,
          message: expect.stringContaining(`schema history delivery failed`),
        },
      ],
      mainDiagnostics: [],
      cleanupErrors: [],
    },
  })
}, 120_000)
it(`keeps a recorded mismatch before a later renderer boundary failure`, async () => {
  const history = inputHistory()
  const result = await receiveElectronSchemaFactory(
    history,
    fixture!.output,
    `wrong-before-failed-after`,
    { afterRecordingFault: true },
  )
  expect(result.diagnostics).toContainEqual({
    checkpoint: `originating operation settled`,
    error: {
      name: `Error`,
      message: `injected schema catalogue diagnostic failure`,
    },
  })
  expect(result.diagnostics).toContainEqual({
    checkpoint: `renderer boundary`,
    error: { name: `TypeError`, message: `schema result staging failed` },
  })
  expect(checkSchemaFactory(history, result)?.law).toBe(
    `factory resolution preserves authored durable rows and metadata`,
  )
  expect(result.cleanupErrors).toEqual([])
}, 120_000)
it(`retains renderer setup as the cause when disposal also fails`, async () => {
  const result = await receiveElectronSchemaFactory(
    inputHistory(),
    fixture!.output,
    undefined,
    { setupFault: true },
  )
  expect(result.diagnostics).toEqual([
    {
      checkpoint: `factory setup`,
      error: {
        name: `AggregateError`,
        message: `Oracle check and cleanup failed`,
        cause: { name: `TypeError`, message: `schema renderer setup failed` },
        errors: [
          { name: `TypeError`, message: `schema renderer setup failed` },
          { name: `RangeError`, message: `schema renderer disposal failed` },
        ],
      },
    },
  ])
  expect(result.cleanupErrors).toEqual([])
}, 120_000)
it(`keeps a deciding schema mismatch before a later structured main cleanup failure`, async () => {
  const history = inputHistory()
  const result = await receiveElectronSchemaFactory(
    history,
    fixture!.output,
    `wrong-before-failed-after`,
    { mainDiagnosticFault: true },
  )
  expect(result.diagnostics).toContainEqual({
    checkpoint: `originating operation settled`,
    error: {
      name: `Error`,
      message: `injected schema catalogue diagnostic failure`,
    },
  })
  expect(result.cleanupErrors).toEqual([
    {
      name: `AggregateError`,
      message: `schema main cleanup failure`,
      cause: { name: `TypeError`, message: `schema main cleanup cause` },
      errors: [{ name: `RangeError`, message: `schema main cleanup member` }],
    },
  ])
  expect(checkSchemaFactory(history, result)?.law).toBe(
    `factory resolution preserves authored durable rows and metadata`,
  )
}, 120_000)
