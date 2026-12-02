import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkSourceComparatorPublication,
  modelSourceComparatorPublication,
  reachedSourceComparatorPublication,
  sourceComparatorArbitrary,
  sourceComparatorConstructions,
  sourceIndexIdentityCalibrations,
} from '../../tests/index-source-comparator-publication-oracle.js'
import type { SourceComparatorHistory } from '../../tests/index-source-comparator-publication-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'

const script = build({
  stdin: {
    contents: `
      import { driveSourceComparatorPublication } from './index-source-comparator-publication-oracle.ts'
      globalThis.receiveSourceComparatorHistory = async (history) => {
        const trace = []
        await driveSourceComparatorPublication(history, (checkpoint, value) => {
          trace.push({ checkpoint, value })
        })
        return trace
      }
    `,
    resolveDir: fileURLToPath(new URL('../../tests', import.meta.url)),
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  alias: {
    '@tanstack/db-ivm': fileURLToPath(
      new URL('../../../db-ivm/src/index.ts', import.meta.url),
    ),
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('test') },
}).then(({ outputFiles }) => outputFiles[0]!.text)

for (const [index, construction] of sourceComparatorConstructions.entries()) {
  const { name, scenario, metadataMode } = construction
  test(name, async ({ page }) => {
    const [base] = fc.sample(sourceComparatorArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario, metadataMode }
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate(async (input) => {
      const host = globalThis as typeof globalThis & {
        receiveSourceComparatorHistory: (
          value: SourceComparatorHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveSourceComparatorHistory(input)
    }, history)
    await test.info().attach('source comparator publications', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedSourceComparatorPublication(history, trace)).toContain(name)
    const verdict = checkSourceComparatorPublication(
      history,
      trace,
      modelSourceComparatorPublication(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    for (const calibration of sourceIndexIdentityCalibrations) {
      if (calibration.history.constructed !== name) continue
      const corrupted = calibration.corrupt(trace)
      const rejected = checkSourceComparatorPublication(
        history,
        corrupted,
        modelSourceComparatorPublication(history),
      )
      await test.info().attach(calibration.name, {
        body: JSON.stringify(rejected),
        contentType: 'application/json',
      })
      expect(rejected, calibration.name).toMatchObject({
        kind: 'violation',
        law: calibration.law,
      })
    }
  })
}
