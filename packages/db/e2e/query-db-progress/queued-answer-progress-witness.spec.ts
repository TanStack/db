import { expect, test } from '@playwright/test'
import fc from 'fast-check'
import {
  check,
  histories,
  model,
  reached,
} from '../../../query-db-collection/tests/queued-answer-progress-oracle.js'
import {
  bundleQueuedAnswerReceiver,
  observeQueuedAnswer,
} from '../../../query-db-collection/tests/queued-answer-progress-receiver.js'
import { lifecycleCallbackCalibrations } from '../../../query-db-collection/tests/queued-answer-publication-oracle.js'
import type { Receipt } from '../../../query-db-collection/tests/queued-answer-progress-receiver.js'

const bundle = bundleQueuedAnswerReceiver()

for (const [index, construction] of histories.constructed.entries()) {
  test(construction.name, async ({ page }) => {
    const [base] = fc.sample(histories.arbitrary, {
      seed: 20261123 + index,
      numRuns: 1,
    })
    const history = construction.build(base!)
    const script = await bundle
    const trace: Array<Receipt> = []
    const attachTrace = async () => {
      const states = reached(history, trace)
      await test.info().attach('shared-oracle-receipts', {
        body: JSON.stringify({ history, states, trace }),
        contentType: 'application/json',
      })
      return states
    }
    // The page runs Query Core's browser branch. CDP receives the receipts
    // independently of JavaScript progress on the page's main thread.
    await page.route('http://localhost/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Query receiver</title>',
      }),
    )
    await page.goto('http://localhost/')
    await page.evaluate((source) => {
      globalThis.postMessage = (receipt: unknown) =>
        console.log('query-progress ' + JSON.stringify(receipt))
      const element = document.createElement('script')
      element.text = source
      document.head.append(element)
    }, script)
    await observeQueuedAnswer(
      (send, fail) => {
        const onMessage = (message: { text: () => string }) => {
          const prefix = 'query-progress '
          const payload = message.text()
          if (payload.startsWith(prefix))
            send(JSON.parse(payload.slice(prefix.length)) as Receipt)
        }
        page.on('console', onMessage)
        page.on('pageerror', fail)
        void page
          .evaluate((data) => {
            setTimeout(
              () => window.dispatchEvent(new MessageEvent('message', { data })),
              0,
            )
          }, history)
          .catch(fail)
        return () => {
          page.off('console', onMessage)
          page.off('pageerror', fail)
        }
      },
      (checkpoint, value) => trace.push({ checkpoint, value }),
      history,
    ).catch(async (error: unknown) => {
      await attachTrace().catch(() => undefined)
      throw error
    })
    const states = await attachTrace()
    for (const state of construction.enters) expect(states).toContain(state)
    const verdict = check(history, trace, model(history))
    expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    // Calibrate the same comparison against observations from this real
    // browser history. A Node-only baseline cannot establish this receiving cut.
    const calibrations = lifecycleCallbackCalibrations(model)
      .filter(({ history: bound }) => bound.constructed === construction.name)
      .map((calibration) => ({
        name: calibration.name,
        law: calibration.law,
        verdict: check(
          history,
          calibration.corrupt(trace, history),
          model(history),
        ),
      }))
    await test.info().attach('shared-callback-calibrations', {
      body: JSON.stringify(calibrations),
      contentType: 'application/json',
    })
    for (const calibration of calibrations) {
      expect(calibration.verdict, calibration.name).toMatchObject({
        kind: 'violation',
        law: calibration.law,
      })
    }
  })
}
