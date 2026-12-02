import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkTruncateHydration,
  modelTruncateHydration,
  reachedTruncateHydration,
  truncateHydrationArbitrary,
  truncateHydrationConstructed,
} from '../../tests/db-client-hydration-authority-model-oracle.js'
import type { TruncateHydrationHistory } from '../../tests/db-client-hydration-authority-model-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'

const script = build({
  stdin: {
    contents: `
      import { driveTruncateHydration } from './db-client-hydration-authority-driver.ts'
      globalThis.receiveTruncateHydration = async (history) => {
        const trace = []
        await driveTruncateHydration(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

for (const [index, construction] of truncateHydrationConstructed.entries()) {
  test(construction.name, async ({ page }) => {
    const [base] = fc.sample(truncateHydrationArbitrary, {
      seed: 2220052 + index,
      numRuns: 1,
    })
    const history = construction.build(base!)
    const pageErrors: Array<string> = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addScriptTag({ content: await script })
    const { trace, unhandledRejections } = await page.evaluate(
      async (input) => {
        const host = globalThis as typeof globalThis & {
          receiveTruncateHydration: (
            history: TruncateHydrationHistory,
          ) => Promise<Array<Observation>>
        }
        const pageRejections: Array<string> = []
        const record = (event: PromiseRejectionEvent) => {
          pageRejections.push(String(event.reason))
        }
        host.addEventListener('unhandledrejection', record)
        try {
          const pageTrace = await host.receiveTruncateHydration(input)
          await new Promise((resolve) => setTimeout(resolve, 0))
          return { trace: pageTrace, unhandledRejections: pageRejections }
        } finally {
          host.removeEventListener('unhandledrejection', record)
        }
      },
      history,
    )
    await test.info().attach('truncate hydration authority', {
      body: JSON.stringify({ history, trace, pageErrors, unhandledRejections }),
      contentType: 'application/json',
    })
    expect(pageErrors).toEqual([])
    expect(unhandledRejections).toEqual([])
    expect(reachedTruncateHydration(history, trace)).toEqual(
      construction.enters,
    )
    const verdict = checkTruncateHydration(
      history,
      trace,
      modelTruncateHydration(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
