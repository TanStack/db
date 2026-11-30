import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkOrderedSourceRead,
  checkOrderedSourceTruncate,
  checkOrderedSourceWidening,
  modelOrderedSourceRead,
  modelOrderedSourceTruncate,
  modelOrderedSourceWidening,
  orderedSourceReadArbitrary,
  orderedSourceReadEndings,
  orderedSourceTruncateArbitrary,
  orderedSourceWideningArbitrary,
  reachedOrderedSourceRead,
  reachedOrderedSourceTruncate,
  reachedOrderedSourceWidening,
  replacedWhileIssuing,
  stagedTieWithHeldPage,
  uninterrupted,
} from '../../tests/query/ordered-source-loader-receiving-oracle.js'
import type {
  OrderedSourceReadHistory,
  TruncateHistory,
  WideningHistory,
} from '../../tests/query/ordered-source-loader-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'
import type { Page } from '@playwright/test'

const script = build({
  stdin: {
    contents: `
      import { driveOrderedSourceRead, driveOrderedSourceTruncate, driveOrderedSourceWidening } from './ordered-source-loader-receiving-oracle.ts'
      const drivers = { read: driveOrderedSourceRead, truncate: driveOrderedSourceTruncate, widening: driveOrderedSourceWidening }
      globalThis.receiveOrderedSourceHistory = async ({ kind, history }) => {
        const trace = []
        await drivers[kind](history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

type ReceivingHistory =
  | { kind: 'read'; history: OrderedSourceReadHistory }
  | { kind: 'truncate'; history: TruncateHistory }
  | { kind: 'widening'; history: WideningHistory }

async function receive(page: Page, input: ReceivingHistory) {
  await page.addScriptTag({ content: await script })
  const trace = await page.evaluate((history) => {
    const receiver = globalThis as typeof globalThis & {
      receiveOrderedSourceHistory: (
        history: ReceivingHistory,
      ) => Promise<Array<Observation>>
    }
    return receiver.receiveOrderedSourceHistory(history)
  }, input)
  await test.info().attach('ordered-source-and-publication', {
    body: JSON.stringify({ ...input, trace }),
    contentType: 'application/json',
  })
  return trace
}

const [rows] = fc.sample(orderedSourceTruncateArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const replaceDuringPage of [false, true]) {
  const history = { ...rows!, replaceDuringPage }
  test(
    replaceDuringPage
      ? 'literal-true page loses continuation after truncate'
      : 'uninterrupted page and tie settle synchronously',
    async ({ page }) => {
      const trace = await receive(page, { kind: 'truncate', history })
      expect(reachedOrderedSourceTruncate(history, trace)).toContain(
        replaceDuringPage ? replacedWhileIssuing : uninterrupted,
      )
      const verdict = checkOrderedSourceTruncate(
        history,
        trace,
        modelOrderedSourceTruncate(history),
      )
      expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    },
  )
}

const [widening] = fc.sample(orderedSourceWideningArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const widenWhileReading of [false, true]) {
  const history = { ...widening!, widenWhileReading }
  test(
    widenWhileReading
      ? 'a staged tie waits for an ordered widening'
      : 'an unblocked staged tie issues at once',
    async ({ page }) => {
      const trace = await receive(page, { kind: 'widening', history })
      if (widenWhileReading)
        expect(reachedOrderedSourceWidening(history, trace)).toContain(
          stagedTieWithHeldPage,
        )
      const verdict = checkOrderedSourceWidening(
        history,
        trace,
        modelOrderedSourceWidening(history),
      )
      expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    },
  )
}

const [read] = fc.sample(orderedSourceReadArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const ending of orderedSourceReadEndings) {
  const history = { ...read!, ending }
  test(`ordered snapshot authority: ${ending}`, async ({ page }) => {
    const trace = await receive(page, { kind: 'read', history })
    expect(reachedOrderedSourceRead(history, trace)).toContain(ending)
    const verdict = checkOrderedSourceRead(
      history,
      trace,
      modelOrderedSourceRead(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
