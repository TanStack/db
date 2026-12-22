/**
 * Parent side of a served Electron receiving fixture (`e2e/served-history.ts`).
 * One Electron main process runs a file's histories one at a time, so a
 * history costs its own work instead of an app launch. Each history still
 * gets a fresh database directory, its own main-process handlers and a fresh
 * renderer in an in-memory session partition; the result is the same V8 file
 * that a per-history launch writes. A history that times out, or a server
 * that exits during one, rejects that history with the server's stderr, and
 * the next history starts a new server. A non-zero exit at close, or a
 * process group that outlives it, fails the closing hook.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electronPath from 'electron'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { decodeElectronResult } from './atomic-subset-reload-electron-driver'

const donePrefix = `__ELECTRON_HISTORY_DONE__:`

type Server = {
  child: ReturnType<typeof spawn>
  stdout: string
  stderr: string
  exit?: number | null
  exited: Promise<void>
  waiters: Map<number, () => void>
}

function startServer(output: string): Server {
  const args = [
    `--disable-gpu`,
    `--disable-dev-shm-usage`,
    `--no-sandbox`,
    join(output, `main.mjs`),
  ]
  const xvfb = `/usr/bin/xvfb-run`
  const hasXvfb = existsSync(xvfb)
  const child = spawn(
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
      stdio: [`pipe`, `pipe`, `pipe`],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        ATOMIC_RELOAD_SERVE: `1`,
        ATOMIC_RELOAD_PRELOAD: join(output, `preload.cjs`),
        ATOMIC_RELOAD_PAGE: join(output, `page.html`),
      },
    },
  )
  const server: Server = {
    child,
    stdout: ``,
    stderr: ``,
    waiters: new Map(),
    // The root's own exit: a helper process can hold its stdio open longer.
    exited: new Promise<void>((resolve) => {
      child.once(`exit`, (code) => {
        server.exit = code
        resolve()
      })
    }),
  }
  child.stdout.on(`data`, (chunk) => {
    server.stdout += String(chunk)
    for (const [id, done] of server.waiters)
      if (server.stdout.includes(`${donePrefix}${id}\n`)) {
        server.waiters.delete(id)
        done()
      }
  })
  child.stderr.on(`data`, (chunk) => {
    server.stderr = (server.stderr + String(chunk)).slice(-20_000)
  })
  return server
}

async function stopServer(server: Server, graceMs = 0): Promise<void> {
  server.child.stdin?.end()
  const pid = server.child.pid
  if (pid === undefined) return
  // A served app exits when its input ends; wait for that before signals.
  if (graceMs > 0) {
    await Promise.race([
      server.exited,
      new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
    ])
    // `exit` is set when the root exits.
    if (server.exit === undefined && process.platform !== `win32`)
      server.stderr += `\nprocesses at close: ${execFileSync(`ps`, [`-o`, `pid,stat,etime,command`, `-g`, String(pid)]).toString()}`
  }
  const target = process.platform === `win32` ? pid : -pid
  const alive = () => {
    try {
      process.kill(target, 0)
      return true
    } catch {
      return false
    }
  }
  for (const signal of [undefined, `SIGTERM`, `SIGKILL`] as const) {
    if (signal) {
      try {
        process.kill(target, signal)
      } catch {
        // The group already ended.
      }
    }
    const deadline = Date.now() + (signal === undefined ? 0 : 1_000)
    while (alive() && Date.now() < deadline)
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    if (!alive()) break
  }
  if (alive())
    throw new Error(`Electron history server process group outlived its close`)
}

export function createElectronHistoryServer(output: string) {
  let server: Server | undefined
  let nextId = 1
  let busy = false
  const failures: Array<string> = []

  async function receive<
    TResult extends { cleanupErrors?: ReadonlyArray<string> },
  >(history: unknown, timeoutMs = 25_000): Promise<TResult> {
    if (busy)
      throw new Error(`Electron history server runs one history at a time`)
    busy = true
    const directory = mkdtempSync(join(tmpdir(), `electron-history-db-`))
    const result = join(directory, `result.v8`)
    let abandoned: Server | undefined
    try {
      return await retainOracleCleanupObservation(async () => {
        server ??= startServer(output)
        const current = server
        const id = nextId++
        const done = new Promise<void>((resolve) =>
          current.waiters.set(id, resolve),
        )
        current.child.stdin!.write(
          `${JSON.stringify({
            id,
            history: JSON.stringify(history),
            database: join(directory, `state.sqlite`),
            result,
          })}\n`,
        )
        let timer: ReturnType<typeof setTimeout> | undefined
        const outcome = await Promise.race([
          done.then(() => `done` as const),
          current.exited.then(() => `exited` as const),
          new Promise<`timeout`>((resolve) => {
            timer = setTimeout(() => resolve(`timeout`), timeoutMs)
          }),
        ])
        clearTimeout(timer)
        if (outcome !== `done`) {
          abandoned = current
          server = undefined
          throw new Error(
            outcome === `timeout`
              ? `Electron history server did not answer: ${current.stderr.slice(-2_000)}`
              : `Electron history server exited ${current.exit}: ${current.stderr.slice(-2_000)}`,
          )
        }
        if (!existsSync(result))
          throw new Error(
            `Electron history server wrote no result: ${current.stderr.slice(-2_000)}`,
          )
        return decodeElectronResult<TResult>(readFileSync(result), [])
      }, [
        // A server abandoned mid-history may still own the SQLite file.
        () => (abandoned ? stopServer(abandoned) : undefined),
        () => rmSync(directory, { recursive: true, force: true }),
      ])
    } finally {
      busy = false
    }
  }

  async function close(): Promise<void> {
    const current = server
    server = undefined
    if (!current) return
    // Exit is judged on the root, as a per-history launch judges it; the
    // group's remaining helpers then end as that launch's cleanup ends them.
    await stopServer(current, 30_000)
    await current.exited
    if (current.exit !== 0)
      failures.push(
        `Electron history server exited ${current.exit}: ${current.stderr.slice(-2_000)}`,
      )
    if (failures.length) throw new Error(failures.join(`\n`))
  }

  return { receive, close }
}
