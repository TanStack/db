import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  acceptedApplicationWindowArbitrary,
  acceptedApplicationWindowCases,
  checkAcceptedApplicationWindow,
  modelAcceptedApplicationWindow,
} from '../../tests/query/includes-accepted-application-window-oracle.js'
import {
  checkHeldRootFacade,
  expectedHeldRootFacade,
  heldRootFacadeArbitrary,
  heldRootFacadeCases,
  privatePreparationCases,
  wrapperCopyMigrationCases,
} from '../../tests/query/includes-held-root-publication-oracle.js'
import type { HeldRootHistory } from '../../tests/query/includes-held-root-publication-oracle.js'
import type { AcceptedApplicationWindowHistory } from '../../tests/query/includes-accepted-application-window-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveHeldRootFacade } from './includes-held-root-publication-oracle.ts'
      import { driveAcceptedApplicationWindow } from './includes-accepted-application-window-oracle.ts'
      globalThis.receiveFacadePublication = async (kind, history) => {
        const trace = []
        const drive = kind === 'window' ? driveAcceptedApplicationWindow : driveHeldRootFacade
        await drive(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

type ReceivedHistory = HeldRootHistory | AcceptedApplicationWindowHistory

async function receive(
  page: Page,
  kind: 'facade' | 'window',
  history: ReceivedHistory,
): Promise<Array<Observation>> {
  await page.addScriptTag({ content: await script })
  const trace = await page.evaluate(
    ({ kind, history }) => {
      const host = globalThis as typeof globalThis & {
        receiveFacadePublication: (
          mode: 'facade' | 'window',
          input: ReceivedHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveFacadePublication(kind, history)
    },
    { kind, history },
  )
  await test.info().attach('facade-publication', {
    body: JSON.stringify({ history, trace }),
    contentType: 'application/json',
  })
  return trace
}

for (const [index, scenario] of heldRootFacadeCases.entries()) {
  const samples = fc.sample(heldRootFacadeArbitrary(), {
    seed: 20261124 + index,
    numRuns: privatePreparationCases.includes(scenario) ? 5 : 1,
  })
  const plans = samples.map((base, sample) => ({
    base,
    suffix: samples.length > 1 ? ` (history ${sample + 1})` : '',
  }))
  if (scenario.churn)
    for (const pairs of [1, 15])
      plans.push({
        base: { ...samples[0]!, pairs },
        suffix: ` (${pairs} ${pairs === 1 ? 'pair' : 'pairs'})`,
      })
  for (const { base, suffix } of plans) {
    test(`${scenario.name}${suffix}`, async ({ page }) => {
      const history = { ...base, scenario }
      const trace = await receive(page, 'facade', history)
      const verdict = checkHeldRootFacade(
        history,
        trace,
        expectedHeldRootFacade(history),
      )
      expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    })
  }
}

for (const scenario of wrapperCopyMigrationCases) {
  test(`wrapper migration: ${scenario.name}`, async ({ page }) => {
    const history = { value: 1, pairs: 1, scenario }
    const trace = await receive(page, 'facade', history)
    const verdict = checkHeldRootFacade(
      history,
      trace,
      expectedHeldRootFacade(history),
    )
    expect(verdict).toMatchObject({
      kind: 'violation',
      checkpoint: 'at core commit return',
      values: { actual: { rows: [1, 0] }, expected: { rows: [1, 2] } },
    })
  })
}

for (const [index, scenario] of acceptedApplicationWindowCases.entries()) {
  test(scenario, async ({ page }) => {
    const [base] = fc.sample(acceptedApplicationWindowArbitrary(), {
      seed: 20261124 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    const trace = await receive(page, 'window', history)
    const verdict = checkAcceptedApplicationWindow(
      history,
      trace,
      modelAcceptedApplicationWindow(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
