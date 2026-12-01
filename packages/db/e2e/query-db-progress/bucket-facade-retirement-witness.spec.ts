import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  retirementFixed,
  retirementInvariantArbitrary,
  retirementPlans,
} from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import { receiveRetirementInBrowser } from './bucket-facade-retirement-receiver.js'
import type { RetirementHistory } from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import type { Page } from '@playwright/test'

// Chromium receives the same authored history and runs the primary owner's
// driver. The host judges its raw observations with that owner's row ledger.
const script = build({
  stdin: {
    contents: `
      import { receiveRetirementInvariant } from './bucket-facade-retirement-invariant-oracle.ts'
      globalThis.receiveRetirementInvariant = receiveRetirementInvariant
    `,
    resolveDir: fileURLToPath(new URL('../../tests/query', import.meta.url)),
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

async function receiveAndCheck(
  page: Page,
  history: RetirementHistory,
  name: string,
) {
  const received = await receiveRetirementInBrowser(page, await script, history)
  await test.info().attach('facade-retirement-invariant', {
    body: JSON.stringify(received),
    contentType: 'application/json',
  })
  // Attach the comparison and execution diagnostics before assertions. An
  // incomplete prefix retains only an actually recorded earlier finding;
  // a missing checkpoint creates none, and reach findings are not product proof.
  expect(received.verdict, JSON.stringify(received)).toEqual({ kind: 'pass' })
  expect(received.browser).toBe(true)
  expect(received.reach).toEqual([name])
  expect(received.executionErrors).toEqual([])
  expect(received.hostErrors).toEqual([])
}

for (const [index, plan] of retirementPlans.entries()) {
  test(plan.name, async ({ page }) => {
    const [base] = fc.sample(retirementInvariantArbitrary(), {
      seed: 20261201 + index,
      numRuns: 1,
    })
    await receiveAndCheck(
      page,
      {
        ...base!,
        origin: plan.origin,
        retraction: plan.retraction,
        healthy: 3,
      },
      plan.name,
    )
  })
}

test('replays the reported transient retirement', async ({ page }) => {
  await receiveAndCheck(page, retirementFixed, retirementPlans[0]!.name)
})
