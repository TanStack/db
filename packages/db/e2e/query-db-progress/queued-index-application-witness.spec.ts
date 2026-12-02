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
  checkPreparedPointStorage,
  modelPreparedComparator,
  modelPreparedOrder,
  preparedComparatorArbitrary,
  preparedComparatorCases,
  preparedComparatorLaw,
  preparedOrderArbitrary,
  preparedOrderCases,
  preparedOrderLaw,
  preparedPointArbitrary,
  preparedPointCases,
  reachedPreparedIndex,
} from '../../tests/prepared-index-oracle.js'
import {
  checkIndexReentry,
  indexReentryArbitrary,
  indexReentryConstructed,
  modelIndexReentry,
  reachedIndexReentry,
} from '../../tests/index-reentry-oracle.js'
import {
  checkMapDraft,
  mapDraftArbitrary,
  mapDraftConstructions,
  modelMapDraft,
  reachedMapDraft,
} from '../../tests/map-draft-oracle.js'
import {
  checkSetDraft,
  modelSetDraft,
  reachedSetDraft,
  setDraftArbitrary,
  setDraftStates,
} from '../../tests/set-draft-oracle.js'
import type { MapDraftHistory } from '../../tests/map-draft-oracle.js'
import type { SetDraftHistory } from '../../tests/set-draft-oracle.js'
import type {
  QueuedApplicationHistory,
  QueuedRegistrationHistory,
} from '../../tests/index-queued-application-oracle.js'
import type {
  PreparedComparatorHistory,
  PreparedOrderHistory,
  PreparedPointHistory,
} from '../../tests/prepared-index-oracle.js'
import type { IndexReentryHistory } from '../../tests/index-reentry-oracle.js'
import type { Observation } from '../../tests/oracle-config.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveQueuedApplication, driveQueuedRegistration } from './index-queued-application-oracle.ts'
      import { drivePreparedComparator, drivePreparedOrder, drivePreparedPointStorage } from './prepared-index-oracle.ts'
      import { driveIndexReentry } from './index-reentry-oracle.ts'
      import { driveSetDraft } from './set-draft-oracle.ts'
      import { driveMapDraft } from './map-draft-oracle.ts'
      const drivers = {
        setDraft: driveSetDraft,
        mapDraft: driveMapDraft,
        indexReentry: driveIndexReentry,
        preparedStorage: drivePreparedPointStorage,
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
  | { driver: 'setDraft'; history: SetDraftHistory }
  | { driver: 'mapDraft'; history: MapDraftHistory }
  | { driver: 'preparedStorage'; history: PreparedPointHistory }
  | { driver: 'indexReentry'; history: IndexReentryHistory }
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

// Each randomized construction receives the same model and comparison in a
// real browser. First and last comparisons are separate receiving paths.
for (const [index, construction] of indexReentryConstructed.entries()) {
  test(`direct comparator reentry: ${construction.name}`, async ({ page }) => {
    const [base] = fc.sample(indexReentryArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = construction.build(base!)
    const trace = await receive(page, { driver: 'indexReentry', history })
    expect(reachedIndexReentry(history, trace)).toContain(construction.name)
    const verdict = checkIndexReentry(
      history,
      trace,
      modelIndexReentry(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

// Private draft and retained handles share the numeric row-table comparison.
for (const [index, entry] of preparedPointCases
  .flatMap((scenario) =>
    [false, true].flatMap((singleExact) =>
      (['point', 'representative', 'drained', 'complete'] as const).map(
        (installation) => ({ scenario, singleExact, installation }),
      ),
    ),
  )
  .entries()) {
  const { scenario, singleExact, installation } = entry
  test(`private prepared group: ${scenario.name}: ${singleExact ? 'single' : 'mixed'} exact: install ${installation}`, async ({
    page,
  }) => {
    const [base] = fc.sample(preparedPointArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = {
      ...base!,
      scenario,
      singleExact,
      installation,
      prepareContinuation: true,
    }
    const trace = await receive(page, { driver: 'preparedStorage', history })
    const verdict = checkPreparedPointStorage(history, trace)
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, state] of setDraftStates.entries()) {
  test(`staged native Set: ${state}`, async ({ page }) => {
    const [history] = fc.sample(setDraftArbitrary, {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const trace = await receive(page, { driver: 'setDraft', history: history! })
    expect(reachedSetDraft(history!, trace)).toContain(state)
    const verdict = checkSetDraft(history!, trace, modelSetDraft(history!))
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

// The native Map return/iteration surface is a separate receiving judgment
// from prepared index membership, using the same component model and check.
for (const [
  index,
  { name, build: construct },
] of mapDraftConstructions.entries()) {
  test(`staged native Map: ${name}`, async ({ page }) => {
    const [base] = fc.sample(mapDraftArbitrary, {
      seed: 20261201 + index,
      numRuns: 1,
    })
    const history = construct(base!)
    await test.info().attach('executed Map receiver', {
      body: await script,
      contentType: 'text/javascript',
    })
    const trace = await receive(page, { driver: 'mapDraft', history })
    expect(reachedMapDraft(history, trace)).toContain(name)
    const verdict = checkMapDraft(history, trace, modelMapDraft(history))
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [position, index] of (
  ['BasicIndex', 'BTreeIndex'] as const
).entries()) {
  test(`private prepared group: ${index} NaN representative key`, async ({
    page,
  }) => {
    const [base] = fc.sample(preparedPointArbitrary, {
      seed: 20261130 + position,
      numRuns: 1,
    })
    const history: PreparedPointHistory = {
      ...base!,
      scenario: preparedPointCases.find(
        (entry) =>
          entry.index === index &&
          entry.position === 'representative' &&
          entry.change === 'same exact value',
      )!,
      width: base!.width - (base!.width % 2),
      laterOffset: 0,
      singleExact: false,
      keyKind: 'NaN',
      installation: 'representative',
      prepareContinuation: true,
    }
    const trace = await receive(page, { driver: 'preparedStorage', history })
    const verdict = checkPreparedPointStorage(history, trace)
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
