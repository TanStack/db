// @vitest-environment node
/**
 * This receiver owns lazy join demand across a source replay as real Chromium
 * runs it, checked on the live query's rows, publications, health and the
 * source's `loadSubset` requests that the page records. It owns
 * `src/query/live/subset-demand-controller.ts`,
 * `src/query/live/collection-subscriber.ts`,
 * `CollectionConfigBuilder.setWindow`, `src/collection/lifecycle.ts` and
 * `src/collection/health-tree.ts`.
 *
 * ```ts
 * children.reload()                              // → once it succeeds, a parent update that changes no join key starts no load
 *                                                // → after it fails, an unchanged parent update retries the key that never loaded
 * query.utils.setWindow({ offset: 0, limit: 2 }) // → waits for lazy demand that replay recovery started
 * source.reload()                                // → health keeps the retired problem until the new run reports
 * ```
 *
 * `source-health-covered-demand-oracle.ts` states the full laws, model and
 * check. This receiver adds the browser host: it bundles
 * `e2e/source-health-covered-demand.ts` with esbuild, serves the bytes from a
 * static host, and runs them in headless Chromium.
 *
 * Real Chromium receives the primary covered-demand law over static bytes.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { afterAll, beforeAll } from 'vitest'
import {
  registerCoveredDemandReceiver,
  registerFailedChurnReceiver,
  registerHeldSourceReportReceiver,
  registerRecoveryPendingReceiver,
  registerReplayRecoveryReceiver,
} from './source-health-covered-demand-oracle.js'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from './oracle-cleanup.js'
import type {
  CoveredDemandHistory,
  HeldSourceReportInput,
  HeldSourceReportTrace,
} from './source-health-covered-demand-oracle.js'
import type { CoveredDemandTrace } from './source-health-covered-demand-driver.js'
import type {} from '../e2e/source-health-covered-demand.js'

const root = resolve(import.meta.dirname, `../../..`)
const hash = (data: string | Uint8Array) =>
  createHash(`sha256`).update(data).digest(`hex`)
let receive:
  ((history: CoveredDemandHistory) => Promise<CoveredDemandTrace>) | undefined
let receiveReport:
  | ((history: HeldSourceReportInput) => Promise<HeldSourceReportTrace>)
  | undefined
let close: (() => Promise<void>) | undefined
beforeAll(async () => {
  const evidence =
    process.env.TANSTACK_DB_COVERED_DEMAND_EVIDENCE ??
    (await mkdtemp(join(tmpdir(), `tanstack-covered-demand-`)))
  await mkdir(evidence, { recursive: true })
  const save = (file: string, data: unknown) =>
    writeFile(join(evidence, file), `${JSON.stringify(data, null, 2)}\n`)
  const inputs: Record<string, string> = {}
  const output = await build({
    absWorkingDir: root,
    entryPoints: [
      resolve(root, `packages/db/e2e/source-health-covered-demand.ts`),
    ],
    bundle: true,
    write: false,
    platform: `browser`,
    format: `iife`,
    target: `es2022`,
    define: { process: `process` },
    minify: false,
    metafile: true,
    logLevel: `silent`,
    alias: {
      '@tanstack/db-ivm': resolve(root, `packages/db-ivm/src/index.ts`),
    },
    plugins: [
      {
        name: `record-covered-demand-inputs`,
        setup(builder) {
          builder.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
            const contents = await readFile(path, `utf8`)
            inputs[path] = hash(contents)
            return {
              contents,
              loader: extname(path).endsWith(`ts`) ? `ts` : `js`,
              resolveDir: dirname(path),
            }
          })
        },
      },
    ],
  })
  const artifact = output.outputFiles[0]!.text
  const artifactHash = hash(artifact)
  await writeFile(join(evidence, `artifact.js`), artifact)
  await save(`build.json`, { inputs, metafile: output.metafile, artifactHash })
  const server = createServer((request, response) => {
    response.setHeader(`cache-control`, `no-store`)
    if (request.url === `/fixture.js`) {
      response.setHeader(
        `content-type`,
        `application/javascript; charset=utf-8`,
      )
      response.end(artifact)
    } else {
      response.setHeader(`content-type`, `text/html; charset=utf-8`)
      response.end(`<!doctype html><script src="/fixture.js"></script>`)
    }
  })
  const browser = await chromium.launch({ headless: true })
  close = () =>
    withOracleCleanup(async () => {
      await browser.close()
    }, [
      () =>
        server.listening
          ? new Promise<void>((yes, no) =>
              server.close((error) => (error ? no(error) : yes())),
            )
          : undefined,
      async () => {
        const changed: Array<string> = []
        for (const [path, original] of Object.entries(inputs))
          if (hash(await readFile(path)) !== original) changed.push(path)
        await save(`final-input-correspondence.json`, {
          inputs: Object.keys(inputs).length,
          changed,
        })
        if (changed.length)
          throw new Error(`Covered-demand build inputs changed during the run`)
      },
    ])
  await new Promise<void>((yes, no) => {
    server.once(`error`, no)
    server.listen(0, `127.0.0.1`, yes)
  })
  const address = server.address()
  if (!address || typeof address === `string`)
    throw new Error(`Covered-demand static host has no port`)
  const origin = `http://127.0.0.1:${address.port}`
  await save(`runtime.json`, {
    node: process.version,
    chromium: browser.version(),
    executable: chromium.executablePath(),
  })
  let serial = 0
  const receiveInput = async (
    history: CoveredDemandHistory | HeldSourceReportInput,
  ) => {
    const folder = `history-${String(++serial).padStart(4, `0`)}`
    await mkdir(join(evidence, folder))
    await save(`${folder}/input.json`, history)
    const context = await browser.newContext({ serviceWorkers: `block` })
    return retainOracleCleanupObservation(async () => {
      const page = await context.newPage()
      const errors: Array<string> = []
      page.on(`pageerror`, (error) =>
        errors.push(`${error.name}: ${error.message}`),
      )
      const session = await context.newCDPSession(page)
      const scripts: Array<{ url: string; scriptId: string }> = []
      session.on(`Debugger.scriptParsed`, (script) => scripts.push(script))
      await session.send(`Debugger.enable`)
      const delivered = page.waitForResponse(`${origin}/fixture.js`)
      await page.goto(origin, { waitUntil: `load` })
      const response = await delivered
      const script = scripts.find(
        (candidate) => candidate.url === `${origin}/fixture.js`,
      )
      if (!script) throw new Error(`Covered-demand artifact was not executed`)
      const served = await response.body()
      const executed = (
        await session.send(`Debugger.getScriptSource`, {
          scriptId: script.scriptId,
        })
      ).scriptSource
      const servedHash = hash(served)
      const executedHash = hash(executed)
      await save(`${folder}/delivery.json`, {
        artifactHash,
        servedHash,
        executedHash,
      })
      if (servedHash !== artifactHash || executedHash !== artifactHash) {
        await writeFile(join(evidence, folder, `served.js`), served)
        await writeFile(join(evidence, folder, `executed.js`), executed)
        throw new Error(
          `Covered-demand served/executed bytes differ from the sealed artifact`,
        )
      }
      const trace = await page.evaluate(
        (input) => window.receiveCoveredDemand(input),
        history,
      )
      const result = { ...trace, nativeErrors: errors }
      await save(`${folder}/trace.json`, result)
      return result
    }, [() => context.close()])
  }
  receive = async (history) => {
    const trace = await receiveInput(history)
    if (!(`covered` in trace))
      throw new Error(`Covered-demand receiver returned another trace kind`)
    return trace
  }
  receiveReport = async (history) => {
    const trace = await receiveInput(history)
    if (!(`cuts` in trace))
      throw new Error(`Held-report receiver returned another trace kind`)
    return trace
  }
}, 120_000)
afterAll(async () => {
  await close?.()
}, 120_000)

registerCoveredDemandReceiver({
  id: `source-health.covered-demand.chromium`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: (history) => {
    if (!receive)
      throw new Error(`Covered-demand Chromium receiver did not start`)
    return receive(history)
  },
})

registerRecoveryPendingReceiver({
  id: `source-health.recovery-pending.chromium`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow`,
  ],
  receive: (history) => {
    if (!receive)
      throw new Error(`Recovery-pending Chromium receiver did not start`)
    return receive(history)
  },
})

registerReplayRecoveryReceiver({
  id: `source-health.replay-recovery.chromium`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: (history) => {
    if (!receive)
      throw new Error(`Replay-recovery Chromium receiver did not start`)
    return receive(history)
  },
})

registerFailedChurnReceiver({
  id: `source-health.failed-churn.chromium`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: (history) => {
    if (!receive)
      throw new Error(`Failed-churn Chromium receiver did not start`)
    return receive(history)
  },
})

registerHeldSourceReportReceiver({
  id: `source-health.held-source-reports.chromium`,
  owns: [`src/collection/lifecycle.ts`, `src/collection/health-tree.ts`],
  receive: (history) => {
    if (!receiveReport)
      throw new Error(`Held-report Chromium receiver did not start`)
    return receiveReport(history)
  },
})
