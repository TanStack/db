import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkReplayWindow,
  modelReplayWindow,
  reachedReplayWindow,
  replayWindowArbitrary,
  replayWindowCases,
  replayWindowState,
} from '../../tests/query/load-subset-replay-window-receiving-oracle.js'
import type { ReplayWindowHistory } from '../../tests/query/load-subset-replay-window-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveReplayWindow } from './load-subset-replay-window-receiving-oracle.ts'
      globalThis.receiveReplayWindowHistory = async (history) => {
        const trace = []
        await driveReplayWindow(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

const [base] = fc.sample(replayWindowArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const scenario of replayWindowCases) {
  const history = { ...base!, ...scenario }
  test(`an active window follows ${replayWindowState(history)}`, async ({
    page,
  }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveReplayWindowHistory: (
          history: ReplayWindowHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveReplayWindowHistory(input)
    }, history)
    await test.info().attach('active-window-and-replay', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedReplayWindow(history, trace)).toContain(
      replayWindowState(history),
    )
    const verdict = checkReplayWindow(
      history,
      trace,
      modelReplayWindow(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
