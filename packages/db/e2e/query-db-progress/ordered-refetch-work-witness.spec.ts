import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  caseArbitrary,
  heldReportGuardArbitrary,
  heldReportGuardBuilders,
  holdExhaustionBuilders,
  orderedRefetchFailedHistory,
  reportApplicationBuilders,
  resolveRefetchCase,
  resolveReportApplicationCase,
} from '../../../query-db-collection/tests/refetch-ordered-prefix-grammar-oracle'
import type { Case } from '../../../query-db-collection/tests/refetch-ordered-prefix-driver-oracle'
import type { HeldReportGuardCase } from '../../../query-db-collection/tests/refetch-ordered-prefix-report-oracle'
import type { Observation, Verdict } from '../../tests/oracle-property'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { isServer } from '@tanstack/query-core'
      import { checkCase } from './refetch-ordered-prefix-driver-oracle.ts'
      import { observeComparison, recordedComparison } from '../../db/tests/query/ordered-comparison-oracle.ts'
      import {
        checkHeldReportGuard, driveHeldReportGuard, modelHeldReportGuard, reachedHeldReportGuard,
        checkOrderedReportApplication, driveOrderedReportApplication, modelOrderedReportApplication, reachedOrderedReportApplication,
      } from './refetch-ordered-prefix-report-oracle.ts'
      globalThis.receiveOrderedRefetch = async ({ route, history }) => {
        const observations = []
        const observe = (checkpoint, value) => observations.push({ checkpoint, value })
        if (route === 'guard') {
          await driveHeldReportGuard(history, observe)
          return { isServer, observations, states: reachedHeldReportGuard(observations), verdict: checkHeldReportGuard(history, observations, modelHeldReportGuard(history)) }
        }
        if (route === 'application') {
          await driveOrderedReportApplication(history, observe)
          return { isServer, observations, states: reachedOrderedReportApplication(observations), verdict: checkOrderedReportApplication(history, observations, modelOrderedReportApplication(history)) }
        }
        const comparisons = () => observations.filter(({ checkpoint }) => checkpoint !== 'reach')
        try {
          await observeComparison(history, observe, () => checkCase(history, (name) => observe('reach', name)))
        } catch (error) {
          if (recordedComparison(history, comparisons()).kind !== 'violation') throw error
        }
        const verdict = recordedComparison(history, comparisons())
        const states = observations.filter(({ checkpoint }) => checkpoint === 'reach').map(({ value }) => value)
        return { isServer, observations, states, verdict: { ...verdict, cause: undefined } }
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

type Input =
  | { route: 'application' | 'work'; history: Case }
  | { route: 'guard'; history: HeldReportGuardCase }

async function receive(
  page: Page,
  input: Input,
  states: ReadonlyArray<string>,
) {
  await page.addScriptTag({ content: await script })
  const result = await page.evaluate(async (input) => {
    const host = globalThis as typeof globalThis & {
      receiveOrderedRefetch: (input: Input) => Promise<{
        isServer: boolean
        states: ReadonlyArray<string>
        verdict: Verdict
        observations: ReadonlyArray<Observation>
      }>
    }
    return host.receiveOrderedRefetch(input)
  }, input)
  await test.info().attach('ordered-refetch', {
    body: JSON.stringify({ input, ...result }),
    contentType: 'application/json',
  })
  expect(result.isServer).toBe(false)
  for (const state of states) expect(result.states).toContain(state)
  expect(result.verdict, JSON.stringify(result.verdict)).toEqual({
    kind: 'pass',
  })
}

for (const [index, builder] of holdExhaustionBuilders.entries()) {
  test(`work: ${builder.name}`, async ({ page }) => {
    const [base] = fc.sample(caseArbitrary, {
      seed: 20261013 + index,
      numRuns: 1,
    })
    await receive(
      page,
      { route: 'work', history: resolveRefetchCase(builder.build(base!)) },
      builder.enters,
    )
  })
}

test('work: original CI history', async ({ page }) => {
  await receive(
    page,
    { route: 'work', history: resolveRefetchCase(orderedRefetchFailedHistory) },
    [],
  )
})

for (const [index, builder] of reportApplicationBuilders.entries()) {
  test(`application: ${builder.name}`, async ({ page }) => {
    const [base] = fc.sample(caseArbitrary, {
      seed: 20261013 + index,
      numRuns: 1,
    })
    await receive(
      page,
      {
        route: 'application',
        history: resolveReportApplicationCase(builder.build(base!)),
      },
      builder.enters,
    )
  })
}

for (const [index, builder] of heldReportGuardBuilders.entries()) {
  test(`guard: ${builder.name}`, async ({ page }) => {
    const [base] = fc.sample(heldReportGuardArbitrary, {
      seed: 20261013 + index,
      numRuns: 1,
    })
    await receive(
      page,
      { route: 'guard', history: builder.build(base!) },
      builder.enters,
    )
  })
}
