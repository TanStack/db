/**
 * Atomic active-subset reload over real Electron renderer/main IPC. Every
 * generated history uses the shared independent model and comparison. The
 * renderer sends reader and peer work to two real SQLite connections. This
 * supplies the host boundary for R5-007 and covers one app lifetime per
 * history, including filtered and paginated active demand.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deserialize } from 'node:v8'
import { build } from 'esbuild'
import electronPath from 'electron'
import { afterAll, beforeAll } from 'vitest'
import {
  atomicSubsetReloadOptions,
  atomicSubsetReloadRetirementOptions,
} from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-campaign-oracle'
import { oracleProperty } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import type {
  AtomicReloadHistory,
  AtomicReloadResult,
} from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

const fixture = resolve(import.meta.dirname, `e2e/atomic-subset-reload`)
const existingFixture = resolve(import.meta.dirname, `e2e/reload-class`)
const packages = resolve(import.meta.dirname, `../..`)
const resultPrefix = `__ATOMIC_SUBSET_RELOAD__:`
let output: string

beforeAll(async () => {
  output = mkdtempSync(join(tmpdir(), `atomic-subset-electron-app-`))
  const alias = {
    '@tanstack/db': join(packages, `db/src`),
    '@tanstack/db-ivm': join(packages, `db-ivm/src`),
    '@tanstack/db-sqlite-persistence-core': join(
      packages,
      `db-sqlite-persistence-core/src`,
    ),
  }
  await build({
    entryPoints: [join(fixture, `main.ts`)],
    outfile: join(output, `main.mjs`),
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
    outfile: join(output, `renderer.js`),
    bundle: true,
    platform: `browser`,
    format: `iife`,
    alias,
  })
  copyFileSync(
    join(existingFixture, `preload.cjs`),
    join(output, `preload.cjs`),
  )
  copyFileSync(join(existingFixture, `page.html`), join(output, `page.html`))
}, 120_000)
afterAll(() => {
  if (output) rmSync(output, { recursive: true, force: true })
})

async function receive(
  history: AtomicReloadHistory,
): Promise<AtomicReloadResult> {
  const directory = mkdtempSync(join(tmpdir(), `atomic-subset-electron-db-`))
  return withOracleCleanup(
    () =>
      new Promise<AtomicReloadResult>((resolveResult, reject) => {
        const args = [
          `--disable-gpu`,
          `--disable-dev-shm-usage`,
          `--no-sandbox`,
          join(output, `main.mjs`),
        ]
        const xvfb = `/usr/bin/xvfb-run`
        const child = spawn(
          existsSync(xvfb) ? xvfb : (electronPath as unknown as string),
          existsSync(xvfb)
            ? [
                `-a`,
                `--server-args=-screen 0 1280x720x24`,
                electronPath as unknown as string,
                ...args,
              ]
            : args,
          {
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: undefined,
              ATOMIC_RELOAD_HISTORY: JSON.stringify(history),
              ATOMIC_RELOAD_DATABASE: join(directory, `state.sqlite`),
              ATOMIC_RELOAD_PRELOAD: join(output, `preload.cjs`),
              ATOMIC_RELOAD_PAGE: join(output, `page.html`),
            },
          },
        )
        let stdout = ``
        let stderr = ``
        child.stdout.on(`data`, (chunk) => {
          stdout += String(chunk)
        })
        child.stderr.on(`data`, (chunk) => {
          stderr += String(chunk)
        })
        const deadline = setTimeout(() => {
          child.kill()
          reject(
            new Error(
              `Electron atomic reload did not answer: ${stderr.slice(-2_000)}`,
            ),
          )
        }, 25_000)
        child.once(`error`, (error) => {
          clearTimeout(deadline)
          reject(error)
        })
        child.once(`exit`, (code) => {
          clearTimeout(deadline)
          try {
            const line = stdout
              .split(`\n`)
              .find((entry) => entry.startsWith(resultPrefix))
            if (!line)
              throw new Error(
                `Electron exited ${code}: ${stderr.slice(-2_000)}`,
              )
            const envelope = deserialize(
              Buffer.from(line.slice(resultPrefix.length), `base64`),
            ) as {
              result: AtomicReloadResult | { failedBeforeCheckpoint: string }
              cleanupErrors: Array<string>
            }
            if (`failedBeforeCheckpoint` in envelope.result) {
              const failure = new Error(envelope.result.failedBeforeCheckpoint)
              throw envelope.cleanupErrors.length
                ? new AggregateError(
                    envelope.cleanupErrors.map((message) => new Error(message)),
                    failure.message,
                    { cause: failure },
                  )
                : failure
            }
            resolveResult({
              ...envelope.result,
              cleanupErrors: [
                ...(envelope.result.cleanupErrors ?? []),
                ...envelope.cleanupErrors,
                ...(code === 0
                  ? []
                  : [`Electron exited ${code}: ${stderr.slice(-2_000)}`]),
              ],
            })
          } catch (error) {
            reject(error)
          }
        })
      }),
    [() => rmSync(directory, { recursive: true, force: true })],
  )
}

const options = atomicSubsetReloadOptions(receive)
const retirementOptions = atomicSubsetReloadRetirementOptions(receive)

oracleProperty({
  ...options,
  check: options.check,
  id: `persistence.atomic-subset-reload-electron`,
  owns: [
    `src/renderer.ts#createResolvedRendererAdapter`,
    `src/main.ts#executeRequestAgainstAdapter`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  timeout: 600_000,
})

oracleProperty({
  ...retirementOptions,
  check: retirementOptions.check,
  id: `persistence.atomic-subset-reload-retirement-electron`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  timeout: 120_000,
})
