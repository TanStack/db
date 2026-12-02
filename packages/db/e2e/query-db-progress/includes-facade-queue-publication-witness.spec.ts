import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkFacadeQueuePublication,
  facadeQueuePublicationArbitrary,
  facadeQueuePublicationPlans,
  independentMutationFailureRegressions,
  modelFacadeQueuePublication,
  reachedFacadeQueuePublication,
} from '../../tests/query/includes-facade-queue-publication-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'
import type { FacadeQueuePublicationHistory } from '../../tests/query/includes-facade-queue-publication-oracle.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveFacadeQueuePublication } from './includes-facade-queue-publication-oracle.ts'
      globalThis.receiveFacadeQueuePublication = async (history) => {
        const trace = []
        await driveFacadeQueuePublication(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return trace
      }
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
  history: FacadeQueuePublicationHistory,
  name: string,
) {
  await page.addScriptTag({ content: await script })
  const trace = await page.evaluate(async (input) => {
    const host = globalThis as typeof globalThis & {
      receiveFacadeQueuePublication: (
        input: FacadeQueuePublicationHistory,
      ) => Promise<Array<Observation>>
    }
    return host.receiveFacadeQueuePublication(input)
  }, history)
  await test.info().attach('facade-queue-publication', {
    body: JSON.stringify({ history, trace }),
    contentType: 'application/json',
  })
  expect(reachedFacadeQueuePublication(history, trace)).toContain(name)
  const verdict = checkFacadeQueuePublication(
    history,
    trace,
    modelFacadeQueuePublication(history),
  )
  expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
}

for (const [index, plan] of facadeQueuePublicationPlans.entries()) {
  test(plan.name, async ({ page }) => {
    const [base] = fc.sample(facadeQueuePublicationArbitrary(), {
      seed: 20261124 + index,
      numRuns: 1,
    })
    const history = {
      ...base!,
      scenario: plan.scenario,
      causeKind: plan.causeKind,
      indexFailurePlacement: plan.indexFailurePlacement,
    }
    await receiveAndCheck(page, history, plan.name)
  })
}

for (const { name, history } of independentMutationFailureRegressions) {
  test(name, async ({ page }) => {
    await receiveAndCheck(page, history, history.scenario)
  })
}
