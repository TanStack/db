import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkSourceApplied,
  modelSourceApplied,
  reachedSourceApplied,
  sourceAppliedCalibrations,
  sourceAppliedHistories,
} from '../../../query-db-collection/tests/subset-applied-settlement-oracle.js'
import type { SourceAppliedHistory } from '../../../query-db-collection/tests/subset-applied-settlement-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveSourceApplied } from './subset-applied-settlement-oracle.ts'
      globalThis.receiveSourceAppliedHistory = async (history) => {
        const trace = []
        await driveSourceApplied(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return trace
      }
    `,
    resolveDir: fileURLToPath(
      new URL('../../../query-db-collection/tests', import.meta.url),
    ),
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  alias: {
    '@tanstack/db': fileURLToPath(
      new URL('../../src/index.ts', import.meta.url),
    ),
    '@tanstack/db-ivm': fileURLToPath(
      new URL('../../../db-ivm/src/index.ts', import.meta.url),
    ),
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('test') },
}).then(({ outputFiles }) => outputFiles[0]!.text)

for (const [
  index,
  construction,
] of sourceAppliedHistories.constructed.entries()) {
  test(construction.name, async ({ page }) => {
    const [base] = fc.sample(sourceAppliedHistories.arbitrary, {
      seed: 20261201 + index,
      numRuns: 1,
    })
    const history = construction.build(base!)
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate(async (input) => {
      const host = globalThis as typeof globalThis & {
        receiveSourceAppliedHistory: (
          value: SourceAppliedHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveSourceAppliedHistory(input)
    }, history)
    const states = reachedSourceApplied(history, trace)
    const verdict = checkSourceApplied(
      history,
      trace,
      modelSourceApplied(history),
    )
    await test.info().attach('source applied receipts and waiting window', {
      body: JSON.stringify({ history, states, trace, verdict }),
      contentType: 'application/json',
    })
    for (const state of construction.enters) expect(states).toContain(state)
    expect(verdict).toEqual({ kind: 'pass' })
    // The same actual browser trace calibrates load timing, window timing and
    // the actual pending source-receipt premise. No expected rows are restated.
    for (const calibration of sourceAppliedCalibrations.filter(
      ({ history: bound }) => bound.constructed === construction.name,
    )) {
      expect(
        checkSourceApplied(
          history,
          calibration.corrupt(trace),
          modelSourceApplied(history),
        ),
        calibration.name,
      ).toMatchObject({ kind: 'violation', law: calibration.law })
    }
  })
}
