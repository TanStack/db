/** Vitest controls a real Chromium page; no browser premise is simulated. */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, createServer, preview } from 'vite'
import { chromium } from '@playwright/test'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import type { PluginOption } from 'vite'
import type { Page } from '@playwright/test'

const repositoryRoot = resolve(import.meta.dirname, `../../..`)

function assertBrowserStartup(errors: ReadonlyArray<string>) {
  if (!errors.length) return
  const failures = errors.map((message) => new Error(message))
  throw new AggregateError(
    failures,
    `Browser startup failed: ${errors.join(`; `)}`,
    {
      cause: failures[0],
    },
  )
}

export async function startAdapterChromium({
  entry = `/packages/browser-db-sqlite-persistence/e2e/trailbase-lifecycle.html`,
  ready = `runTrailBaseHydration`,
  allow = [] as Array<string>,
  plugins = [] as Array<PluginOption>,
  port = 0,
  root = repositoryRoot,
  prebuilt = false,
} = {}) {
  const entryPath = entry.split(`?`)[0]!
  // A cached optimizer graph from another entry can discover dependencies only
  // after navigation and request a reload. Histories disable reloads, so each
  // host must build its own entry's graph before it starts recording.
  const cacheDir = await mkdtemp(join(tmpdir(), `tanstack-adapter-chromium-`))
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  let built: Awaited<ReturnType<typeof preview>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    // SDK worker URLs resolve through the pnpm store. Shared installs can put
    // that store outside this checkout, so allow its actual directory too.
    const dependencyStore = await realpath(
      resolve(repositoryRoot, `node_modules/.pnpm`),
    )
    server = await createServer({
      cacheDir,
      configFile: resolve(
        repositoryRoot,
        `packages/browser-db-sqlite-persistence/vite.opfs.config.ts`,
      ),
      root,
      plugins: [
        ...plugins,
        {
          name: `receiving-module-isolation`,
          configResolved(config) {
            // Vite's file-config merge drops inline nulls. Set this after that
            // merge so worktree edits cannot reload an active receiving page.
            config.server.watch = null
          },
        },
      ],
      // Discover only this receiving page's dependencies, not unrelated HTML
      // projects elsewhere in the repository.
      optimizeDeps: {
        entries: [
          entryPath.startsWith(`/@fs/`)
            ? entryPath.slice(4)
            : resolve(root, `.${entryPath}`),
        ],
      },
      resolve: {
        alias: {
          '@tanstack/query-core': resolve(
            repositoryRoot,
            `packages/query-db-collection/node_modules/@tanstack/query-core`,
          ),
        },
      },
      server: {
        host: `127.0.0.1`,
        port,
        strictPort: true,
        hmr: false,
        fs: { allow: [repositoryRoot, dependencyStore, ...allow] },
        headers: {
          'Cross-Origin-Opener-Policy': `same-origin`,
          'Cross-Origin-Embedder-Policy': `require-corp`,
        },
      },
    })
    // A prebuilt page loads as one bundle, so a history's fresh page costs
    // little more than its own work. It builds the same entry, aliases and
    // production sources that the dev server serves module by module.
    if (prebuilt) {
      const outDir = join(cacheDir, `receiver-build`)
      await build({
        configFile: server.config.configFile,
        root,
        plugins,
        logLevel: `warn`,
        resolve: server.config.resolve,
        build: {
          outDir,
          emptyOutDir: true,
          minify: false,
          rollupOptions: {
            input: entryPath.startsWith(`/@fs/`)
              ? entryPath.slice(4)
              : resolve(root, `.${entryPath}`),
          },
        },
      })
      built = await preview({
        configFile: server.config.configFile,
        root,
        build: { outDir },
        preview: {
          host: `127.0.0.1`,
          port,
          strictPort: true,
          headers: {
            'Cross-Origin-Opener-Policy': `same-origin`,
            'Cross-Origin-Embedder-Policy': `require-corp`,
          },
        },
      })
    } else await server.listen()
    const channel =
      process.env.PLAYWRIGHT_CHANNEL ?? (process.env.CI ? undefined : `chrome`)
    browser = await chromium.launch({
      ...(channel ? { channel } : {}),
      headless: true,
    })
    const context = await browser.newContext()
    const page = await context.newPage()
    const errors: Array<string> = []
    page.on(`pageerror`, (error) => errors.push(error.message))
    const address = (built ?? server).httpServer!.address()
    if (!address || typeof address === `string`) throw new Error(`No Vite port`)
    await page.goto(`http://127.0.0.1:${address.port}${entry}`)
    await page.waitForFunction((name) => name in window, ready)
    assertBrowserStartup(errors)
    return {
      page,
      errors,
      watchedPaths: () => server!.watcher.getWatched(),
      async captureFreshHistory<
        T extends { cleanupErrors?: ReadonlyArray<string> },
      >(record: (page: Page) => Promise<T>) {
        // Default SDK SharedWorkers can outlive database.close(). Independent
        // histories must release their document, including after setup fails.
        const historyContext = await browser!.newContext()
        const historyHost = { errors: [] as Array<string> }
        return captureBrowserHistory(historyHost, () =>
          retainOracleCleanupObservation(async () => {
            const freshPage = await historyContext.newPage()
            freshPage.on(`pageerror`, (error) =>
              historyHost.errors.push(error.message),
            )
            await freshPage.goto(page.url())
            await freshPage.waitForFunction((name) => name in window, ready)
            assertBrowserStartup(historyHost.errors)
            return record(freshPage)
          }, [() => historyContext.close()]),
        )
      },
      async close() {
        await withOracleCleanup(
          () => browser!.close(),
          [
            () => built?.close(),
            () => server!.close(),
            () => rm(cacheDir, { recursive: true, force: true }),
          ],
        )
      },
    }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, [
      () => browser?.close(),
      () => built?.close(),
      () => server?.close(),
      () => rm(cacheDir, { recursive: true, force: true }),
    ])
  }
}

// Errors are append-only. A cursor consumes them once; diagnostics that arrive
// between histories are checked by the next one, with arrival-only attribution.
const consumedBrowserErrors = new WeakMap<object, number>()

/**
 * Record one history's browser diagnostics without replacing its product
 * result. The shared comparison judges that result first. An exception before
 * a result remains primary and carries browser diagnostics as secondary.
 */
export async function captureBrowserHistory<T>(
  host: { errors: ReadonlyArray<string> },
  run: () => Promise<T>,
): Promise<T & { browserErrors: ReadonlyArray<string> }> {
  const offset = consumedBrowserErrors.get(host) ?? 0
  const takeErrors = () => {
    const errors = host.errors.slice(offset)
    consumedBrowserErrors.set(host, host.errors.length)
    return errors
  }
  try {
    const result = await run()
    return { ...result, browserErrors: takeErrors() }
  } catch (error) {
    const browserErrors = takeErrors()
    if (!browserErrors.length) throw error
    throw new AggregateError(
      [error, ...browserErrors.map((message) => new Error(message))],
      `History failed; secondary browser errors: ${browserErrors.join(`; `)}`,
      { cause: error },
    )
  }
}
