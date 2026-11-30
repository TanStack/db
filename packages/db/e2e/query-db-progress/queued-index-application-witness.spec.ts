import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkQueuedApplication,
  checkQueuedRegistration,
  modelQueuedApplication,
  modelQueuedRegistration,
  queuedApplicationArbitrary,
  queuedApplicationStates,
  queuedRegistrationArbitrary,
  queuedRegistrationCases,
  reachedQueuedApplication,
  reachedQueuedRegistration,
} from '../../tests/index-queued-application-oracle.js'
import type {
  QueuedApplicationHistory,
  QueuedRegistrationHistory,
} from '../../tests/index-queued-application-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveQueuedApplication, driveQueuedRegistration } from './index-queued-application-oracle.ts'
      globalThis.receiveQueuedApplication = async (history) => {
        const trace = []
        const drive = typeof history.scenario === 'string' ? driveQueuedApplication : driveQueuedRegistration
        await drive(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

type IndexedHistory = QueuedApplicationHistory | QueuedRegistrationHistory
async function receive(page: Page, history: IndexedHistory) {
  await page.addScriptTag({ content: await script })
  const trace = await page.evaluate(async (input) => {
    const host = globalThis as typeof globalThis & {
      receiveQueuedApplication: (
        input: IndexedHistory,
      ) => Promise<Array<Observation>>
    }
    return host.receiveQueuedApplication(input)
  }, history)
  await test.info().attach('queued-application', {
    body: JSON.stringify({ history, trace }),
    contentType: 'application/json',
  })
  return trace
}

for (const [index, scenario] of queuedApplicationStates.entries()) {
  test(scenario, async ({ page }) => {
    const [base] = fc.sample(queuedApplicationArbitrary, {
      seed: 20261124 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    const trace = await receive(page, history)
    expect(reachedQueuedApplication(history, trace)).toContain(scenario)
    const verdict = checkQueuedApplication(
      history,
      trace,
      modelQueuedApplication(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, scenario] of queuedRegistrationCases.entries()) {
  test(scenario.name, async ({ page }) => {
    const [base] = fc.sample(queuedRegistrationArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    const trace = await receive(page, history)
    expect(reachedQueuedRegistration(history, trace)).toContain(scenario.name)
    const verdict = checkQueuedRegistration(
      history,
      trace,
      modelQueuedRegistration(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
