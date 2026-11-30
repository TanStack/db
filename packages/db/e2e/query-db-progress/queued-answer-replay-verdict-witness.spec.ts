import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkReplayVerdict,
  modelReplayVerdict,
  reachedReplayVerdict,
  replayVerdictCases,
  replayVerdictHistories,
  replayVerdictState,
} from '../../../query-db-collection/tests/queued-answer-replay-verdict-receiving-oracle.js'
import type { ReplayVerdictHistory } from '../../../query-db-collection/tests/queued-answer-replay-verdict-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url))
const script = build({
  stdin: {
    contents: `
      import { driveReplayVerdict } from './queued-answer-replay-verdict-driver.ts'
      globalThis.receiveReplayVerdict = async (history) => {
        const trace = []
        await driveReplayVerdict(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return trace
      }
    `,
    resolveDir: path('../../../query-db-collection/tests'),
  },
  alias: {
    '@tanstack/db': path('../../src/index.ts'),
    '@tanstack/db-ivm': path('../../../db-ivm/src/index.ts'),
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': JSON.stringify('test') },
}).then(({ outputFiles }) => outputFiles[0]!.text)

const [base] = fc.sample(replayVerdictHistories.arbitrary, {
  seed: 20261124,
  numRuns: 1,
})

for (const priorSibling of replayVerdictCases) {
  const history = { ...base!, priorSibling }
  test(replayVerdictState(priorSibling), async ({ page }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveReplayVerdict: (
          history: ReplayVerdictHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveReplayVerdict(input)
    }, history)
    await test.info().attach('replay-verdict', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedReplayVerdict(history, trace)).toContain(
      replayVerdictState(priorSibling),
    )
    const verdict = checkReplayVerdict(
      history,
      trace,
      modelReplayVerdict(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
