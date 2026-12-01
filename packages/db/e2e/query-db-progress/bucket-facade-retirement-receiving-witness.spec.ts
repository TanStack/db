/** Native harness controls use the same receiving helper and product check. */
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import { retirementInvariantArbitrary } from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import { receiveRetirementInBrowser } from './bucket-facade-retirement-receiver.js'

const script = build({
  stdin: {
    contents: `import { receiveRetirementInvariant } from './bucket-facade-retirement-invariant-oracle.ts'; globalThis.cleanRetirementReceiver = receiveRetirementInvariant`,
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

for (const hostError of [`uncaught`, `unhandledrejection`] as const) {
  for (const recording of [`clean`, `wrong`, `incomplete`] as const) {
    for (const cleanup of [false, true]) {
      test(`${hostError}, ${recording} recording, cleanup failure ${cleanup}`, async ({
        page,
      }) => {
        const [history] = fc.sample(retirementInvariantArbitrary(), {
          seed: 20261202,
          numRuns: 1,
        })
        const controlled = `${await script}
          globalThis.receiveRetirementInvariant = async (history) => {
            const receipt = await globalThis.cleanRetirementReceiver(history)
            if (receipt.kind !== 'complete') throw new Error('clean control did not complete')
            if (${JSON.stringify(recording)} === 'wrong') receipt.trace.find(item => item.checkpoint === 'retirement flush returns').value.outcome = { kind: 'lost outcome' }
            const result = ${JSON.stringify(recording)} === 'incomplete'
              ? { kind: 'incomplete', trace: receipt.trace.slice(0, -1), recordingError: 'recording interrupted${cleanup ? '; cleanup failed' : ''}' }
              : { ...receipt, cleanupErrors: ${cleanup ? "['cleanup failed']" : '[]'} }
            queueMicrotask(() => {
              const error = new Error('native ${hostError}')
              if (${JSON.stringify(hostError)} === 'uncaught') throw error
              void Promise.reject(error)
            })
            return result
          }
        `
        const received = await receiveRetirementInBrowser(
          page,
          controlled,
          history!,
        )
        await test.info().attach(`retirement-receiving-control`, {
          body: JSON.stringify({ hostError, recording, cleanup, received }),
          contentType: `application/json`,
        })
        expect(received.browser).toBe(true)
        expect(
          received.hostErrors.some(
            ({ channel, message }) =>
              channel ===
                (hostError === `uncaught` ? `error` : `unhandledrejection`) &&
              message.includes(`native ${hostError}`),
          ),
        ).toBe(true)
        expect(
          received.hostErrors.some(({ channel }) => channel === `pageerror`),
        ).toBe(true)
        if (recording === `incomplete`) {
          expect(received.verdict).toBeUndefined()
          expect(received.executionErrors.join(`; `)).toContain(
            `recording interrupted`,
          )
        } else {
          expect(received.verdict?.kind).toBe(
            recording === `wrong` ? `violation` : `pass`,
          )
          if (received.verdict?.kind === `violation`)
            expect(received.verdict.checkpoint).toBe(`retirement flush returns`)
        }
        expect(
          received.executionErrors.join(`; `).includes(`cleanup failed`),
        ).toBe(cleanup)
      })
    }
  }
}
