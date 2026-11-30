import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkQueuedApplication,
  modelQueuedApplication,
  queuedApplicationArbitrary,
  queuedApplicationStates,
  reachedQueuedApplication,
} from '../../tests/index-queued-application-oracle.js'
import type { QueuedApplicationHistory } from '../../tests/index-queued-application-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'

const script = build({
  stdin: {
    contents: `
      import { driveQueuedApplication } from './index-queued-application-oracle.ts'
      globalThis.receiveQueuedApplication = async (history) => {
        const trace = []
        await driveQueuedApplication(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

for (const [index, scenario] of queuedApplicationStates.entries()) {
  test(scenario, async ({ page }) => {
    const [base] = fc.sample(queuedApplicationArbitrary, {
      seed: 20261124 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate(async (input) => {
      const host = globalThis as typeof globalThis & {
        receiveQueuedApplication: (
          input: QueuedApplicationHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveQueuedApplication(input)
    }, history)
    await test.info().attach('queued-application', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedQueuedApplication(history, trace)).toContain(scenario)
    const verdict = checkQueuedApplication(
      history,
      trace,
      modelQueuedApplication(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
