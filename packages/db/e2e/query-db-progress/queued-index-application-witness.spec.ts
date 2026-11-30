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
import {
  checkPreparedIndex,
  modelPreparedComparator,
  modelPreparedOrder,
  preparedComparatorArbitrary,
  preparedComparatorCases,
  preparedComparatorLaw,
  preparedOrderArbitrary,
  preparedOrderCases,
  preparedOrderLaw,
  reachedPreparedIndex,
} from '../../tests/prepared-index-oracle.js'
import type {
  QueuedApplicationHistory,
  QueuedRegistrationHistory,
} from '../../tests/index-queued-application-oracle.js'
import type {
  PreparedComparatorHistory,
  PreparedOrderHistory,
} from '../../tests/prepared-index-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveQueuedApplication, driveQueuedRegistration } from './index-queued-application-oracle.ts'
      import { drivePreparedComparator, drivePreparedOrder } from './prepared-index-oracle.ts'
      const drivers = {
        queuedApplication: driveQueuedApplication,
        queuedRegistration: driveQueuedRegistration,
        preparedOrder: drivePreparedOrder,
        preparedComparator: drivePreparedComparator,
      }
      globalThis.receiveIndexHistory = async ({ driver, history }) => {
        const trace = []
        await drivers[driver](history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

type IndexedHistory =
  | { driver: 'queuedApplication'; history: QueuedApplicationHistory }
  | { driver: 'queuedRegistration'; history: QueuedRegistrationHistory }
  | { driver: 'preparedOrder'; history: PreparedOrderHistory }
  | { driver: 'preparedComparator'; history: PreparedComparatorHistory }

async function receive(page: Page, input: IndexedHistory) {
  await page.addScriptTag({ content: await script })
  const trace = await page.evaluate(async (request) => {
    const host = globalThis as typeof globalThis & {
      receiveIndexHistory: (
        input: IndexedHistory,
      ) => Promise<Array<Observation>>
    }
    return host.receiveIndexHistory(request)
  }, input)
  await test.info().attach(input.driver, {
    body: JSON.stringify({ history: input.history, trace }),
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
    const trace = await receive(page, { driver: 'queuedApplication', history })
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
    const trace = await receive(page, { driver: 'queuedRegistration', history })
    expect(reachedQueuedRegistration(history, trace)).toContain(scenario.name)
    const verdict = checkQueuedRegistration(
      history,
      trace,
      modelQueuedRegistration(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, scenario] of preparedOrderCases.entries()) {
  test(`prepared index order: ${scenario}`, async ({ page }) => {
    const [base] = fc.sample(preparedOrderArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    const trace = await receive(page, { driver: 'preparedOrder', history })
    expect(
      reachedPreparedIndex(scenario, 'prepared order comparison', trace),
    ).toContain(scenario)
    const verdict = checkPreparedIndex(
      preparedOrderLaw,
      'prepared index plan and installed index',
      trace,
      modelPreparedOrder(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, scenario] of preparedComparatorCases.entries()) {
  test(`prepared comparator: ${scenario.name}`, async ({ page }) => {
    const [base] = fc.sample(preparedComparatorArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    const trace = await receive(page, { driver: 'preparedComparator', history })
    expect(
      reachedPreparedIndex(
        scenario.name,
        'registered index options changed',
        trace,
      ),
    ).toContain(scenario.name)
    const verdict = checkPreparedIndex(
      preparedComparatorLaw,
      'ordered index reads after prepared application',
      trace,
      modelPreparedComparator(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
