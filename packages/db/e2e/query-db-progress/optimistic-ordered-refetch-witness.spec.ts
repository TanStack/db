import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import {
  checkOrderedMutationTrace,
  modelOrderedMutation,
  orderedMutationHistories,
} from '../../../query-db-collection/tests/optimistic-ordered-refetch-run-oracle.js'
import type { OrderedMutationHistory } from '../../../query-db-collection/tests/optimistic-ordered-refetch-model-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveOptimisticOrderedRefetch } from './optimistic-ordered-refetch-run-oracle.ts'
      import { isServer } from '@tanstack/query-core'
      globalThis.receiveOrderedMutation = async (history) => {
        const trace = []
        await driveOptimisticOrderedRefetch(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return { trace, isServer }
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
  define: {
    'process.env.NODE_ENV': JSON.stringify('test'),
    'process.env.DEBUG_QUERY_PUSH': 'undefined',
    'process.env.DEBUG_QUERY_PUSH_SUMMARY': 'undefined',
  },
}).then(({ outputFiles }) => outputFiles[0]!.text)

for (const history of orderedMutationHistories) {
  test(JSON.stringify(history), async ({ page }) => {
    await page.addScriptTag({ content: await script })
    const result = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveOrderedMutation: (history: OrderedMutationHistory) => Promise<{
          trace: Array<Observation>
          isServer: boolean
        }>
      }
      return host.receiveOrderedMutation(input)
    }, history)
    const verdict = checkOrderedMutationTrace(
      history,
      result.trace,
      modelOrderedMutation(history),
    )
    await test.info().attach('ordered mutation outcome', {
      body: JSON.stringify({ history, ...result, verdict }),
      contentType: 'application/json',
    })
    expect(result.isServer).toBe(false)
    expect(verdict).toEqual({ kind: 'pass' })
  })
}
