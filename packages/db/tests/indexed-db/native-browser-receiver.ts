import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium, firefox, webkit } from '@playwright/test'
import { afterAll, beforeAll } from 'vitest'
import { createServer } from 'vite'
import { withPages } from '../../e2e/indexed-db/cross-tab-support'
import { withHistoryCleanup } from '../optimistic-history-oracle'
import type { Browser, BrowserContext } from '@playwright/test'
import type { BrowserEvidence } from '../../e2e/indexed-db/browser'

const engines = { chromium, firefox, webkit }
export const nativeEngines = ['chromium', 'firefox', 'webkit'] as const
export type NativeEngine = (typeof nativeEngines)[number]

const url = new URL('../../', import.meta.url)
const packageRoot = fileURLToPath(url)
const configFile = fileURLToPath(
  new URL('vite.indexed-db.browser.config.ts', url),
)
const evidence = 'test-results/indexed-db/native-oracles'
const browsers = new Map<NativeEngine, Browser>()
let server: Awaited<ReturnType<typeof createServer>> | undefined
let baseURL: string

beforeAll(async () => {
  server = await createServer({
    root: packageRoot,
    configFile,
    server: { host: '127.0.0.1' },
  })
  await server.listen(0)
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string')
    throw new Error('Native IndexedDB fixture has no HTTP address')
  baseURL = `http://127.0.0.1:${address.port}`
}, 60_000)

afterAll(async () => {
  await withHistoryCleanup(
    async () => {},
    () => [
      ...[...browsers.values()].map((browser) => () => browser.close()),
      () => server?.close(),
    ],
  )
}, 60_000)

export async function withNativePages(
  engine: NativeEngine,
  run: (
    context: BrowserContext,
    events: Array<BrowserEvidence>,
    database: string,
  ) => Promise<void>,
) {
  let browser = browsers.get(engine)
  if (!browser) {
    browser = await engines[engine].launch()
    browsers.set(engine, browser)
  }
  const context = await browser.newContext({ baseURL })
  const receipt = randomUUID()
  await withHistoryCleanup(
    () =>
      withPages(context, (events, database) => run(context, events, database), {
        engine,
        async attach(name, attachment) {
          await mkdir(evidence, { recursive: true })
          await writeFile(
            `${evidence}/${engine}-${receipt}-${name}.json`,
            attachment.body,
          )
        },
      }),
    () => [() => context.close()],
  )
}
