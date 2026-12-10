/** Actual Electron app transport shared by reload properties and recorder controls. */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import electronPath from 'electron'
import { onTestFinished } from 'vitest'
import type {
  ReloadHistory,
  ReloadObservation,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'

const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  `e2e`,
  `reload-class`,
)
const packages = resolve(fixture, `../../../..`)
const RESULT_PREFIX = `__TANSTACK_DB_RELOAD_CLASS__:`
const APP_TIMEOUT_MS = 540_000

export type ReloadAppResult = {
  expected: Array<string>
  results: Array<{
    name: string
    violations?: Array<string>
    failedBeforeCheckpoint?: string
    observation?: ReloadObservation
  }>
}

async function bundle(out: string) {
  const alias = {
    '@tanstack/db': join(packages, `db/src`),
    '@tanstack/db-ivm': join(packages, `db-ivm/src`),
    '@tanstack/db-sqlite-persistence-core': join(
      packages,
      `db-sqlite-persistence-core/src`,
    ),
    // Electron's ABI cannot load the native module; main passes a database.
    'better-sqlite3': join(fixture, `better-sqlite3-unavailable.cjs`),
  }
  await build({
    entryPoints: [join(fixture, `main.ts`)],
    outfile: join(out, `main.mjs`),
    bundle: true,
    platform: `node`,
    format: `esm`,
    external: [`electron`],
    alias,
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  })
  await build({
    entryPoints: [join(fixture, `renderer.ts`)],
    outfile: join(out, `renderer.js`),
    bundle: true,
    platform: `browser`,
    format: `iife`,
    alias,
  })
  copyFileSync(join(fixture, `preload.cjs`), join(out, `preload.cjs`))
  copyFileSync(join(fixture, `page.html`), join(out, `page.html`))
}

function runApp(
  out: string,
  databases: string,
  history?: ReloadHistory,
): Promise<ReloadAppResult> {
  return new Promise((resolveResult, reject) => {
    // Launch as the runtime bridge e2e does: Linux CI has no display and no
    // configured setuid sandbox.
    const electronArgs = [
      `--disable-gpu`,
      `--disable-dev-shm-usage`,
      `--no-sandbox`,
      join(out, `main.mjs`),
    ]
    const xvfbRun = `/usr/bin/xvfb-run`
    const useXvfb = existsSync(xvfbRun)
    const child = spawn(
      useXvfb ? xvfbRun : (electronPath as unknown as string),
      useXvfb
        ? [
            `-a`,
            `--server-args=-screen 0 1280x720x24`,
            electronPath as unknown as string,
            ...electronArgs,
          ]
        : electronArgs,
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: undefined,
          RELOAD_CLASS_PRELOAD: join(out, `preload.cjs`),
          RELOAD_CLASS_PAGE: join(out, `page.html`),
          RELOAD_CLASS_DB_DIR: databases,
          RELOAD_CLASS_HISTORY: history ? JSON.stringify(history) : undefined,
        },
      },
    )
    let stdout = ``
    let stderr = ``
    child.stdout.on(`data`, (chunk) => (stdout += String(chunk)))
    child.stderr.on(`data`, (chunk) => (stderr += String(chunk)))
    // A hung app is reported with its stderr before the test times out.
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`no result in time: ${stderr.slice(-2_000)}`))
    }, APP_TIMEOUT_MS)
    child.on(`error`, (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on(`close`, (code) => {
      clearTimeout(timer)
      const line = stdout.split(`\n`).find((l) => l.startsWith(RESULT_PREFIX))
      if (!line) {
        reject(new Error(`no result (exit ${code}): ${stderr.slice(-2_000)}`))
        return
      }
      resolveResult(
        JSON.parse(line.slice(RESULT_PREFIX.length)) as ReloadAppResult,
      )
    })
  })
}

export async function receiveReloadApp(
  history?: ReloadHistory,
): Promise<ReloadAppResult> {
  const out = mkdtempSync(join(tmpdir(), `reload-class-app-`))
  onTestFinished(() => rmSync(out, { recursive: true, force: true }))
  const databases = mkdtempSync(join(tmpdir(), `reload-class-db-`))
  onTestFinished(() => rmSync(databases, { recursive: true, force: true }))
  await bundle(out)
  return runApp(out, databases, history)
}
export async function receiveReloadObservation(
  history: ReloadHistory,
): Promise<ReloadObservation> {
  const result = await receiveReloadApp(history)
  const received = result.results[0]
  if (result.results.length !== 1 || !received?.observation)
    throw new Error(
      received?.failedBeforeCheckpoint ??
        `The Electron reload observation is missing`,
    )
  return received.observation
}
