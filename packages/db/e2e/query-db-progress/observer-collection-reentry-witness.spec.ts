import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkCollectionReentry,
  collectionReentryArbitrary,
  collectionReentryCases,
  collectionReentryName,
  modelCollectionReentry,
} from '../../tests/live-query-observer-collection-reentry-oracle.js'
import {
  checkLayoutReentry,
  layoutReentryArbitrary,
  layoutReentryCases,
  layoutReentryName,
  modelLayoutReentry,
} from '../../tests/live-query-observer-layout-reentry-oracle.js'
import {
  checkFilteredDeferred,
  filteredDeferredArbitrary,
  filteredDeferredCases,
  filteredDeferredName,
  modelFilteredDeferred,
} from '../../tests/change-event-filtered-deferred-oracle.js'
import type { FilteredDeferredHistory } from '../../tests/change-event-filtered-deferred-oracle.js'
import type { LayoutReentryHistory } from '../../tests/live-query-observer-layout-reentry-oracle.js'
import type { CollectionReentryHistory } from '../../tests/live-query-observer-collection-reentry-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

// Real Chromium supplies the host; the same model/check judge Node and browser.
const script = build({
  stdin: {
    contents: `import { driveFilteredDeferred } from './change-event-filtered-deferred-oracle.ts'; globalThis.receiveFilteredDeferred = async history => { const trace = []; await driveFilteredDeferred(history, (checkpoint, value) => trace.push({checkpoint, value})); return trace }; import { driveLayoutReentry } from './live-query-observer-layout-reentry-oracle.ts'; globalThis.receiveLayoutReentry = async history => { const trace = []; await driveLayoutReentry(history, (checkpoint, value) => trace.push({checkpoint, value})); return trace }; import { driveCollectionReentry } from './live-query-observer-collection-reentry-oracle.ts'; globalThis.receiveCollectionReentry = async history => { const trace = []; await driveCollectionReentry(history, (checkpoint, value) => trace.push({checkpoint, value})); return trace }`,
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

for (const [index, scenario] of collectionReentryCases.entries()) {
  test(collectionReentryName(scenario), async ({ page }) => {
    const errors: Array<string> = []
    page.on('pageerror', (error) => errors.push(String(error)))
    const [base] = fc.sample(collectionReentryArbitrary([scenario]), {
      seed: 20261130 + index,
      numRuns: 1,
    })
    const history = base!
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveCollectionReentry: (
          history: CollectionReentryHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveCollectionReentry(input)
    }, history)
    await test.info().attach('observer-collection-reentry', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(errors).toEqual([])
    const verdict = checkCollectionReentry(
      history,
      trace,
      modelCollectionReentry(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, scenario] of layoutReentryCases.entries()) {
  test(`layout ${layoutReentryName(scenario)}`, async ({ page }) => {
    const errors: Array<string> = []
    page.on('pageerror', (error) => errors.push(String(error)))
    const [base] = fc.sample(layoutReentryArbitrary, {
      seed: 20261201 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveLayoutReentry: (
          history: LayoutReentryHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveLayoutReentry(input)
    }, history)
    await test.info().attach('observer-layout-reentry', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(errors).toEqual([])
    const verdict = checkLayoutReentry(
      history,
      trace,
      modelLayoutReentry(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

for (const [index, scenario] of filteredDeferredCases.entries()) {
  test(`filtered deferred ${filteredDeferredName(scenario)}`, async ({
    page,
  }) => {
    const errors: Array<string> = []
    page.on('pageerror', (error) => errors.push(String(error)))
    const [base] = fc.sample(filteredDeferredArbitrary, {
      seed: 20261201 + index,
      numRuns: 1,
    })
    const history = { ...base!, scenario }
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveFilteredDeferred: (
          history: FilteredDeferredHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveFilteredDeferred(input)
    }, history)
    const verdict = checkFilteredDeferred(
      history,
      trace,
      modelFilteredDeferred(history),
    )
    await test.info().attach('filtered-deferred-causal', {
      body: JSON.stringify({ history, trace, verdict }),
      contentType: 'application/json',
    })
    expect(errors).toEqual([])
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
