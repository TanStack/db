/** Chromium receives the production-error owner's same model and comparison. */
import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  checkIndexDiagnostic,
  indexDiagnosticHistories,
  indexDiagnosticLabel,
  reachedIndexDiagnostic,
} from '../../tests/production-error-site-oracle.js'
import { indexDiagnosticSubject } from '../../tests/production-error-site-subject.js'
import type { receiveIndexDiagnostic } from '../../tests/production-error-site-oracle.js'

for (const history of indexDiagnosticHistories) {
  test(indexDiagnosticLabel(history), async ({ page }) => {
    const executed = await indexDiagnosticSubject
    // These assertions verify the receiving instrument, not the product law.
    expect(executed).toMatch(
      /function devBuild\(\)[\s\S]*?process\.env\.NODE_ENV !== ["'`]production["'`]/,
    )
    expect(executed).toMatch(
      /function indexPreparationRequired\(\)[\s\S]*?devBuild\(\) && process\.env\.NODE_ENV !== ["'`]production["'`]/,
    )
    const hostErrors: Array<string> = []
    page.on('pageerror', (error) => hostErrors.push(String(error)))
    const initiallyAbsent = await page.evaluate(
      () => typeof process === 'undefined',
    )
    if (history.mode !== 'no-process')
      await page.evaluate((mode) => {
        Object.assign(globalThis, { process: { env: { NODE_ENV: mode } } })
      }, history.mode)
    await page.addScriptTag({ content: executed })
    const receipt = await page.evaluate(async (input) => {
      const receiver = (
        globalThis as typeof globalThis & {
          receiveIndexDiagnostic: typeof receiveIndexDiagnostic
        }
      ).receiveIndexDiagnostic
      return receiver(input)
    }, history)
    const verdict = checkIndexDiagnostic(history, receipt.trace)
    const reach = reachedIndexDiagnostic(history, receipt.trace)
    await test.info().attach('executed-subject', {
      body: executed,
      contentType: 'text/javascript',
    })
    await test.info().attach('runtime-diagnostic', {
      body: JSON.stringify({
        history,
        initiallyAbsent,
        receipt,
        verdict,
        reach,
        hostErrors,
        sha256: createHash('sha256').update(executed).digest('hex'),
      }),
      contentType: 'application/json',
    })
    expect(verdict, JSON.stringify({ receipt, verdict })).toEqual({
      kind: 'pass',
    })
    expect(reach).toEqual([indexDiagnosticLabel(history)])
    expect(initiallyAbsent).toBe(true)
    expect(receipt.cleanupErrors ?? []).toEqual([])
    expect(hostErrors).toEqual([])
  })
}
