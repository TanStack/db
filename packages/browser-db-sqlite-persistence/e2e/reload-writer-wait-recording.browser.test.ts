// @vitest-environment node
import { afterAll, beforeAll } from 'vitest'
import { registerReloadWriterWaitRecording } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-recording'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './reload-class.opfs'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/reload-class.opfs.html?reconciliation=1`,
    ready: `runReloadReconciliation`,
  })
}, 120_000)
afterAll(() => host?.close(), 120_000)

registerReloadWriterWaitRecording(async (history) => {
  if (!host) throw new Error(`Chromium reload receiver did not start`)
  const { browserErrors, ...result } = await host.captureFreshHistory((page) =>
    page.evaluate((input) => window.runReloadReconciliation(input), history),
  )
  return {
    ...result,
    cleanupErrors: [...(result.cleanupErrors ?? []), ...browserErrors],
  }
})
