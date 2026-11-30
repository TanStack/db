import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkReplayRace,
  modelReplayRace,
  reachedReplayRace,
  replayRaceArbitrary,
  replayRaceCases,
  replayRaceHasFailure,
  settledWindowWorkState,
} from '../../tests/query/load-subset-replay-race-receiving-oracle.js'
import type { ReplayRaceHistory } from '../../tests/query/load-subset-replay-race-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveReplayRace } from './load-subset-replay-race-receiving-oracle.ts'
      globalThis.receiveReplayRaceHistory = async (history) => {
        const trace = []
        await driveReplayRace(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

const [base] = fc.sample(replayRaceArbitrary(), { seed: 20261124, numRuns: 1 })
const histories: Array<ReplayRaceHistory> = [
  ...replayRaceCases.map((scenario) => ({ ...base!, scenario })),
  {
    ...base!,
    scenario: 'retire peer and replace failure',
    abortError: !base!.abortError,
  },
  {
    ...base!,
    scenario: 'later replay fails and is replaced',
    abortError: !base!.abortError,
  },
]

for (const history of histories) {
  test(
    replayRaceHasFailure(history)
      ? history.scenario +
          (history.abortError ? ' with AbortError' : ' with Error')
      : history.scenario,
    async ({ page }) => {
      await page.addScriptTag({ content: await script })
      const trace = await page.evaluate((input) => {
        const host = globalThis as typeof globalThis & {
          receiveReplayRaceHistory: (
            history: ReplayRaceHistory,
          ) => Promise<Array<Observation>>
        }
        return host.receiveReplayRaceHistory(input)
      }, history)
      await test.info().attach('captured-replay-race', {
        body: JSON.stringify({ history, trace }),
        contentType: 'application/json',
      })
      const workState = settledWindowWorkState(history)
      expect(reachedReplayRace(history, trace)).toEqual(
        workState ? [history.scenario, workState] : [history.scenario],
      )
      const verdict = checkReplayRace(history, trace, modelReplayRace(history))
      expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    },
  )
}
