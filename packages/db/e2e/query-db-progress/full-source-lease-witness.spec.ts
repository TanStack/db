import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import {
  checkHeldFull,
  fullSourceApplicationHistories,
  reachedHeldFull,
} from '../../../query-db-collection/tests/full-source-application-oracle.js'
import { leaseScenarios } from '../../../query-db-collection/tests/full-source-lease-history-oracle.js'
import {
  checkFullSourceLease,
  reachedFullSourceLease,
} from '../../../query-db-collection/tests/full-source-lease-oracle.js'
import {
  checkObserverFault,
  observerFaultHistories,
  reachedObserverFault,
} from '../../../query-db-collection/tests/full-source-observer-fault-oracle.js'
import type { Page } from '@playwright/test'
import type { BuildOptions } from 'esbuild'
import type { HeldFullHistory } from '../../../query-db-collection/tests/full-source-application-oracle.js'
import type { LeaseHistory } from '../../../query-db-collection/tests/full-source-lease-history-oracle.js'
import type { ObserverFaultHistory } from '../../../query-db-collection/tests/full-source-observer-fault.js'
import type { Observation } from '../../tests/oracle-property.js'

type History =
  | { kind: 'lease'; value: LeaseHistory }
  | { kind: 'application'; value: HeldFullHistory }
  | { kind: 'fault'; value: ObserverFaultHistory }

function bundleReceiver(
  driver: string,
  options: Pick<BuildOptions, 'define' | 'mainFields' | 'platform'>,
) {
  return build({
    stdin: {
      contents: `
        import { isServer } from '@tanstack/query-core'
        ${driver}
        globalThis.receiveFullSourceHistory = async ({ kind, value }) => {
          const trace = []
          await receive(kind)(value, (checkpoint, fact) => trace.push({ checkpoint, value: fact }))
          return { trace, isServer }
        }
      `,
      resolveDir: fileURLToPath(
        new URL('../../../query-db-collection/tests', import.meta.url),
      ),
    },
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    alias: {
      '@tanstack/db': fileURLToPath(
        new URL('../../src/index.ts', import.meta.url),
      ),
      '@tanstack/db-ivm': fileURLToPath(
        new URL('../../../db-ivm/src/index.ts', import.meta.url),
      ),
    },
    ...options,
  }).then(({ outputFiles }) => outputFiles[0]!.text)
}

const leaseReceiver = bundleReceiver(
  `
    import { driveFullSourceLease, driveHeldFull } from './full-source-lease-driver.ts'
    const receive = (kind) => kind === 'lease' ? driveFullSourceLease : driveHeldFull
  `,
  { define: { 'process.env.NODE_ENV': JSON.stringify('test') } },
)

// The failure diagnostic reads the runtime environment. A neutral bundle
// preserves that read and runs the absent-process cases on an unmodified page.
const faultReceiver = bundleReceiver(
  `
    import { driveObserverFault } from './full-source-observer-fault.ts'
    const receive = () => driveObserverFault
  `,
  { platform: 'neutral', mainFields: ['module', 'main'] },
)

test.beforeAll(async () => {
  await test.info().attach('executed lease and application receiver', {
    body: await leaseReceiver,
    contentType: 'text/javascript',
  })
  await test.info().attach('executed runtime diagnostic receiver', {
    body: await faultReceiver,
    contentType: 'text/javascript',
  })
})

async function receiveHistory(
  page: Page,
  history: History,
  enters: ReadonlyArray<string>,
) {
  const hostErrors: Array<string> = []
  page.on('pageerror', (error) => hostErrors.push(error.message))
  const script = await (history.kind === 'fault'
    ? faultReceiver
    : leaseReceiver)
  const initiallyAbsent = await page.evaluate(
    () => typeof process === 'undefined',
  )
  if (history.kind === 'fault')
    expect(script).toMatch(/devBuild\(\)\s*&&\s*process\.env\.NODE_ENV/)
  await page.addScriptTag({ content: script })
  const received = await page.evaluate(async (input) => {
    const host = globalThis as typeof globalThis & {
      receiveFullSourceHistory: (
        value: History,
      ) => Promise<{ trace: Array<Observation>; isServer: boolean }>
    }
    const receipt = await host.receiveFullSourceHistory(input)
    return { ...receipt, processAbsent: typeof process === 'undefined' }
  }, history)
  const { trace } = received
  const { kind, value } = history
  const verdict =
    kind === 'lease'
      ? checkFullSourceLease(value, trace)
      : kind === 'application'
        ? checkHeldFull(value, trace)
        : checkObserverFault(value, trace)
  const reached =
    kind === 'lease'
      ? reachedFullSourceLease(value, trace)
      : kind === 'application'
        ? reachedHeldFull(value, trace)
        : reachedObserverFault(value, trace)
  await test.info().attach('full-source receiving history', {
    body: JSON.stringify({
      history,
      initiallyAbsent,
      ...received,
      reached,
      verdict,
      hostErrors,
      scriptSha256: createHash('sha256').update(script).digest('hex'),
    }),
    contentType: 'application/json',
  })
  expect(received.isServer).toBe(false)
  expect(initiallyAbsent).toBe(true)
  expect(received.processAbsent).toBe(true)
  expect(hostErrors).toEqual([])
  expect(reached).toEqual(enters)
  expect(verdict, JSON.stringify({ trace, verdict })).toEqual({ kind: 'pass' })
}

for (const scenario of leaseScenarios) {
  for (const reversePeers of [false, true]) {
    test(`${scenario} (reverse peers: ${reversePeers})`, async ({ page }) => {
      await receiveHistory(
        page,
        { kind: 'lease', value: { scenario, reversePeers, value: 5 } },
        [scenario],
      )
    })
  }
}

for (const construction of fullSourceApplicationHistories.constructed) {
  test(construction.name, async ({ page }) => {
    await receiveHistory(
      page,
      {
        kind: 'application',
        value: construction.build({ priorFull: false, value: 5 }),
      },
      construction.enters,
    )
  })
}

for (const [index, history] of observerFaultHistories.enumerated.entries()) {
  const label = observerFaultHistories.states[index]!
  test(label, async ({ page }) => {
    await receiveHistory(page, { kind: 'fault', value: history }, [label])
  })
}
