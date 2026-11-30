import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import {
  checkJoinedDemand,
  checkWindowApplication,
  joinedDemandArbitrary,
  joinedDemandCases,
  joinedDemandState,
  modelJoinedDemand,
  modelWindowApplication,
  reachedJoinedDemand,
  reachedWindowApplication,
  windowApplicationArbitrary,
  windowApplicationCases,
  windowApplicationState,
} from '../../tests/query/load-subset-window-application-receiving-oracle.js'
import type {
  JoinedDemandHistory,
  WindowApplicationHistory,
} from '../../tests/query/load-subset-window-application-receiving-oracle.js'
import type { Observation } from '../../tests/oracle-property.js'

const script = build({
  stdin: {
    contents: `
      import { driveJoinedDemand, driveWindowApplication } from './load-subset-window-application-receiving-oracle.ts'
      globalThis.receiveWindowApplicationHistory = async (history) => {
        const trace = []
        await driveWindowApplication(history, (checkpoint, value) => trace.push({ checkpoint, value }))
        return trace
      }
      globalThis.receiveJoinedDemandHistory = async (history) => {
        const trace = []
        await driveJoinedDemand(history, (checkpoint, value) => trace.push({ checkpoint, value }))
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

const [base] = fc.sample(windowApplicationArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const scenario of windowApplicationCases) {
  const history = { ...base!, scenario }
  test(`an ordered window observes ${windowApplicationState(scenario)}`, async ({
    page,
  }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveWindowApplicationHistory: (
          history: WindowApplicationHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveWindowApplicationHistory(input)
    }, history)
    await test.info().attach('window-and-applied-root', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedWindowApplication(history, trace)).toContain(
      windowApplicationState(scenario),
    )
    const verdict = checkWindowApplication(
      history,
      trace,
      modelWindowApplication(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}

const [joinedBase] = fc.sample(joinedDemandArbitrary(), {
  seed: 2241,
  numRuns: 1,
})

for (const scenario of joinedDemandCases) {
  const history = { ...joinedBase!, scenario }
  test(`an ordered window reaches ${joinedDemandState(scenario)} after a root update`, async ({
    page,
  }) => {
    await page.addScriptTag({ content: await script })
    const trace = await page.evaluate((input) => {
      const host = globalThis as typeof globalThis & {
        receiveJoinedDemandHistory: (
          history: JoinedDemandHistory,
        ) => Promise<Array<Observation>>
      }
      return host.receiveJoinedDemandHistory(input)
    }, history)
    await test.info().attach('window-and-joined-demand', {
      body: JSON.stringify({ history, trace }),
      contentType: 'application/json',
    })
    expect(reachedJoinedDemand(history, trace)).toContain(
      joinedDemandState(scenario),
    )
    const verdict = checkJoinedDemand(
      history,
      trace,
      modelJoinedDemand(history),
    )
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
  })
}
