import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkIndexedReplacement,
  indexedReplacementArbitrary,
  indexedReplacementCases,
  modelIndexedReplacement,
  reachedIndexedReplacement,
} from '../../tests/query/load-subset-indexed-replacement-receiving-oracle.js'
import {
  checkReplayRun,
  modelReplayRun,
  reachedReplayRun,
  replayRunArbitrary,
  replayRunCaseName,
  replayRunCases,
} from '../../tests/query/load-subset-replay-run-receiving-oracle.js'
import type { IndexedReplacementHistory } from '../../tests/query/load-subset-indexed-replacement-receiving-oracle.js'
import type { ReplayRunHistory } from '../../tests/query/load-subset-replay-run-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveIndexedReplacement } from './load-subset-indexed-replacement-receiving-oracle.ts'
      import { driveReplayRun } from './load-subset-replay-run-receiving-oracle.ts'
      globalThis.receiveReplayRunHistory = async (history) => {
        const trace = []
        await driveReplayRun(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return trace
      }
      globalThis.receiveIndexedReplacementHistory = async (history) => {
        const trace = []
        await driveIndexedReplacement(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

const [base] = fc.sample(replayRunArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const scenario of replayRunCases) {
  const history = { ...base!, scenario }
  test(`a deferred window follows ${replayRunCaseName(scenario)}`, async ({
    page,
  }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveReplayRunHistory: (
          history: ReplayRunHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveReplayRunHistory(input)
    }, history)
    await test.info().attach('deferred-window-and-run', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedReplayRun(history, trace)).toContain(
      replayRunCaseName(scenario),
    )
    const verdict = checkReplayRun(history, trace, modelReplayRun(history))
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

const [indexedBase] = fc.sample(indexedReplacementArbitrary, {
  seed: 20261124,
  numRuns: 1,
})

for (const scenario of indexedReplacementCases) {
  const history = { ...indexedBase!, scenario }
  test(scenario, async ({ page }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveIndexedReplacementHistory: (
          history: IndexedReplacementHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveIndexedReplacementHistory(input)
    }, history)
    await test.info().attach('indexed-source-replacement', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedIndexedReplacement(history, trace)).toContain(scenario)
    const verdict = checkIndexedReplacement(
      history,
      trace,
      modelIndexedReplacement(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
