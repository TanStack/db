/**
 * Parent-side Electron receiving mechanics. Kept separate from registration so
 * controlled child-process faults can judge this exact runner. POSIX cleanup
 * owns the process group through root stdio closure and observed group absence.
 * Windows retains the direct-child limit; escaped groups are not owned here.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deserialize } from 'node:v8'
import electronPath from 'electron'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import type {
  AtomicReloadHistory,
  AtomicReloadResult,
} from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

export const atomicReloadResultPrefix = `__ATOMIC_SUBSET_RELOAD__:`
const resultPrefix = atomicReloadResultPrefix

/** Existing atomic API delegates to the same generic process lifecycle. */
export function receiveAtomicSubsetReloadElectron(
  history: AtomicReloadHistory,
  output: string,
  dependencies: Parameters<
    typeof receiveElectronScenario<AtomicReloadResult>
  >[2] = {},
): Promise<AtomicReloadResult> {
  return receiveElectronScenario<AtomicReloadResult>(
    history,
    output,
    dependencies,
  )
}

/**
 * The result that a receiving fixture's main process wrote, with the main
 * process's cleanup errors and the parent's own added to the renderer's.
 */
export function decodeElectronResult<
  TResult extends { cleanupErrors?: ReadonlyArray<string> },
>(serialized: Buffer, parentErrors: ReadonlyArray<string>): TResult {
  const envelope = deserialize(serialized) as {
    result: TResult | { failedBeforeCheckpoint: string }
    cleanupErrors: Array<string>
  }
  if (`failedBeforeCheckpoint` in envelope.result) {
    const failure = new Error(String(envelope.result.failedBeforeCheckpoint))
    throw envelope.cleanupErrors.length
      ? new AggregateError(
          envelope.cleanupErrors.map((message) => new Error(message)),
          failure.message,
          { cause: failure },
        )
      : failure
  }
  return {
    ...envelope.result,
    cleanupErrors: [
      ...(envelope.result.cleanupErrors ?? []),
      ...envelope.cleanupErrors,
      ...parentErrors,
    ],
  }
}

type ServedReceiver = {
  receive: <TResult extends { cleanupErrors?: ReadonlyArray<string> }>(
    history: unknown,
    timeoutMs?: number,
  ) => Promise<TResult>
}
const servedReceivers = new Map<string, ServedReceiver>()

/**
 * Routes the histories of a fixture's bundle to one served Electron process
 * (`electron-history-server.ts`) until the returned function removes it.
 * `TANSTACK_DB_ELECTRON_PER_HISTORY_LAUNCH=1` keeps one launch per history.
 */
export function serveElectronFixture(
  output: string,
  receiver: ServedReceiver,
): () => void {
  if (process.env.TANSTACK_DB_ELECTRON_PER_HISTORY_LAUNCH === `1`)
    return () => {}
  servedReceivers.set(output, receiver)
  return () => servedReceivers.delete(output)
}

export async function receiveElectronScenario<
  TResult extends { cleanupErrors?: ReadonlyArray<string> },
>(
  history: unknown,
  output: string,
  dependencies: {
    spawnProcess?: typeof spawn
    createDirectory?: () => string
    removeDirectory?: (directory: string) => void
    hasXvfb?: boolean
    timeoutMs?: number
  } = {},
): Promise<TResult> {
  const served = servedReceivers.get(output)
  // Process-fault controls judge this per-history launch itself.
  if (
    served &&
    !dependencies.spawnProcess &&
    !dependencies.createDirectory &&
    !dependencies.removeDirectory
  )
    return served.receive<TResult>(history, dependencies.timeoutMs)
  const directory =
    dependencies.createDirectory?.() ??
    mkdtempSync(join(tmpdir(), `atomic-subset-electron-db-`))
  const resultFile = join(directory, `result.v8`)
  let canRemoveDirectory = true
  let childToStop: ReturnType<typeof spawn> | undefined
  let closed = false
  return retainOracleCleanupObservation(
    () =>
      new Promise<TResult>((resolveResult, reject) => {
        const args = [
          `--disable-gpu`,
          `--disable-dev-shm-usage`,
          `--no-sandbox`,
          join(output, `main.mjs`),
        ]
        const xvfb = `/usr/bin/xvfb-run`
        const launch = dependencies.spawnProcess ?? spawn
        const hasXvfb = dependencies.hasXvfb ?? existsSync(xvfb)
        const child = launch(
          hasXvfb ? xvfb : (electronPath as unknown as string),
          hasXvfb
            ? [
                `-a`,
                `--server-args=-screen 0 1280x720x24`,
                electronPath as unknown as string,
                ...args,
              ]
            : args,
          {
            detached: process.platform !== `win32`,
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: undefined,
              ATOMIC_RELOAD_HISTORY: JSON.stringify(history),
              ATOMIC_RELOAD_DATABASE: join(directory, `state.sqlite`),
              ATOMIC_RELOAD_RESULT: resultFile,
              ATOMIC_RELOAD_PRELOAD: join(output, `preload.cjs`),
              ATOMIC_RELOAD_PAGE: join(output, `page.html`),
            },
          },
        )
        childToStop = child
        canRemoveDirectory = child.pid === undefined
        let stdout = ``
        let stderr = ``
        let timeoutFailure: Error | undefined
        child.stdout.on(`data`, (chunk) => {
          stdout += String(chunk)
        })
        child.stderr.on(`data`, (chunk) => {
          stderr += String(chunk)
        })
        const deadline = setTimeout(() => {
          timeoutFailure = new Error(
            `Electron atomic reload did not answer: ${stderr.slice(-2_000)}`,
          )
          reject(timeoutFailure)
        }, dependencies.timeoutMs ?? 25_000)
        const clearDeadline = () => {
          clearTimeout(deadline)
        }
        child.once(`error`, (error) => {
          clearDeadline()
          reject(error)
        })
        child.once(`close`, (code) => {
          closed = true
          clearDeadline()
          if (timeoutFailure) {
            reject(timeoutFailure)
            return
          }
          try {
            // Metadata results use a private file: Electron diagnostics can
            // interleave with a large stdout write, even before its callback.
            // Older receiving fixtures still supply their stdout frame.
            let serialized: Buffer
            if (existsSync(resultFile)) serialized = readFileSync(resultFile)
            else {
              const line = stdout
                .split(`\n`)
                .find((entry) => entry.startsWith(resultPrefix))
              if (!line)
                throw new Error(
                  `Electron exited ${code}: ${stderr.slice(-2_000)}`,
                )
              serialized = Buffer.from(
                line.slice(resultPrefix.length),
                `base64`,
              )
            }
            resolveResult(
              decodeElectronResult<TResult>(
                serialized,
                code === 0
                  ? []
                  : [`Electron exited ${code}: ${stderr.slice(-2_000)}`],
              ),
            )
          } catch (error) {
            reject(error)
          }
        })
      }),
    [
      async () => {
        const pid = childToStop?.pid
        // A refused spawn has no process group or SQLite owner to release.
        if (pid === undefined) return
        const target = process.platform === `win32` ? pid : -pid
        const failures: Array<unknown> = []
        const absent = (error: unknown) =>
          error !== null &&
          typeof error === `object` &&
          `code` in error &&
          error.code === `ESRCH`
        const hasOwner = () => {
          try {
            process.kill(target, 0)
            return true
          } catch (error) {
            if (absent(error)) return false
            throw error
          }
        }
        const released = () => closed && !hasOwner()
        // Root close does not cancel this grace or the forceful stop. A
        // descendant with detached stdio may still own the SQLite file.
        for (const signal of [undefined, `SIGTERM`, `SIGKILL`] as const) {
          if (signal !== undefined) {
            try {
              process.kill(target, signal)
            } catch (error) {
              if (!absent(error)) failures.push(error)
            }
          }
          try {
            const deadline = Date.now() + (signal === undefined ? 0 : 1_000)
            for (;;) {
              if (released()) {
                canRemoveDirectory = true
                break
              }
              if (Date.now() >= deadline) break
              await new Promise<void>((resolve) => setTimeout(resolve, 25))
            }
          } catch (error) {
            failures.push(error)
          }
          if (canRemoveDirectory) break
        }
        if (!canRemoveDirectory)
          failures.push(
            new Error(`Electron process-tree termination was not established`),
          )
        if (failures.length)
          throw new AggregateError(
            failures,
            `Electron process-tree cleanup failed`,
            { cause: failures[0] },
          )
      },
      () => {
        if (!canRemoveDirectory)
          throw new Error(
            `Electron termination was not established; retained database directory ${directory}`,
          )
        return dependencies.removeDirectory
          ? dependencies.removeDirectory(directory)
          : rmSync(directory, { recursive: true, force: true })
      },
    ],
  )
}
