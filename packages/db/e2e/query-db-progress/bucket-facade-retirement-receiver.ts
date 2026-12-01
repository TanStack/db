import {
  isRetirementReachDiagnostic,
  judgeRetirementReceipt,
  reachedRetirementInvariant,
} from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import { describeOracleCleanupError } from '../../tests/oracle-cleanup.js'
import type {
  RetirementHistory,
  RetirementReceipt,
} from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import type { Page } from '@playwright/test'

/**
 * Capture precedes script loading and lasts through a host task after the
 * recording and teardown settle. A completed trace always reaches the shared
 * judgment; cleanup and host failures remain separate execution diagnostics.
 * A recorded failed premise is labeled as a reach diagnostic, not product proof.
 * An incomplete prefix can retain an earlier recorded violation; missing
 * observations and capture/host failures never create a product verdict.
 */
export async function receiveRetirementInBrowser(
  page: Page,
  script: string,
  history: RetirementHistory,
) {
  const pageErrors: Array<{ channel: string; message: string }> = []
  const executionErrors: Array<string> = []
  const onPageError = (error: Error) =>
    pageErrors.push({ channel: `pageerror`, message: error.message })
  page.on(`pageerror`, onPageError)
  let received: { receipt: RetirementReceipt; browser: boolean } | undefined
  let hostErrors: Array<{ channel: string; message: string }> = []
  try {
    await page.evaluate(() => {
      const errors: Array<{ channel: string; message: string }> = []
      const message = (value: unknown) => {
        try {
          return String(value)
        } catch {
          return `[unprintable host error]`
        }
      }
      const onError = (event: ErrorEvent) =>
        errors.push({
          channel: `error`,
          message: message(event.error ?? event.message),
        })
      const onRejection = (event: PromiseRejectionEvent) =>
        errors.push({
          channel: `unhandledrejection`,
          message: message(event.reason),
        })
      window.addEventListener(`error`, onError)
      window.addEventListener(`unhandledrejection`, onRejection)
      Object.assign(globalThis, {
        finishRetirementHost: () =>
          new Promise<Array<{ channel: string; message: string }>>(
            (resolve) => {
              const channel = new MessageChannel()
              channel.port1.onmessage = () => {
                window.removeEventListener(`error`, onError)
                window.removeEventListener(`unhandledrejection`, onRejection)
                channel.port1.close()
                channel.port2.close()
                resolve(errors)
              }
              channel.port2.postMessage(null)
            },
          ),
      })
    })
    await page.addScriptTag({ content: script })
    received = await page.evaluate(async (input) => {
      const host = globalThis as typeof globalThis & {
        receiveRetirementInvariant: (
          value: RetirementHistory,
        ) => Promise<RetirementReceipt>
      }
      return {
        receipt: await host.receiveRetirementInvariant(input),
        browser: typeof window === `object` && typeof document === `object`,
      }
    }, history)
  } catch (error) {
    executionErrors.push(describeOracleCleanupError(error))
  } finally {
    try {
      hostErrors = await page.evaluate(async () => {
        const host = globalThis as typeof globalThis & {
          finishRetirementHost?: () => Promise<
            Array<{ channel: string; message: string }>
          >
        }
        const finish = host.finishRetirementHost
        delete host.finishRetirementHost
        return (await finish?.()) ?? []
      })
    } catch (error) {
      executionErrors.push(describeOracleCleanupError(error))
    }
    page.off(`pageerror`, onPageError)
  }
  const receipt = received?.receipt
  const verdict = receipt ? judgeRetirementReceipt(history, receipt) : undefined
  if (receipt?.kind === `incomplete`)
    executionErrors.push(receipt.recordingError)
  if (receipt?.kind === `complete`)
    executionErrors.push(...(receipt.cleanupErrors ?? []))
  return {
    history,
    browser: received?.browser ?? false,
    receipt,
    reach: receipt ? reachedRetirementInvariant(history, receipt.trace) : [],
    verdict,
    reachDiagnostic: isRetirementReachDiagnostic(verdict),
    executionErrors,
    hostErrors: [...hostErrors, ...pageErrors],
  }
}
