/** Real POSIX process ownership for the Electron parent runner. */
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serialize } from 'node:v8'
import { expect, test, vi } from 'vitest'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  atomicReloadResultPrefix,
  receiveAtomicSubsetReloadElectron,
} from './atomic-subset-reload-electron-driver'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { AtomicReloadHistory } from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

const history: AtomicReloadHistory = {
  route: `notice`,
  demand: `filtered`,
  cut: `metadata`,
  peerChange: `commit`,
  readMode: `legacy`,
  base: 0,
  limit: 1,
  offset: 0,
  descending: false,
  cursorRank: 1,
  firstGroup: `a`,
}

test.skipIf(process.platform === `win32`)(
  `a real wrapper cannot leave its SQLite-owning descendant alive at directory removal`,
  async () => {
    const directory = mkdtempSync(join(tmpdir(), `atomic-real-process-tree-`))
    let descendant: number | undefined
    let wrapper: ChildProcess | undefined
    let removedWithLiveDescendant = false
    let runnerOwnedProcessGroup = false
    let reportReady!: () => void
    const ready = new Promise<void>((resolve) => {
      reportReady = resolve
    })
    const alive = (pid: number | undefined) => {
      if (pid === undefined) return false
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        if (
          error &&
          typeof error === `object` &&
          `code` in error &&
          error.code === `ESRCH`
        )
          return false
        throw error
      }
    }
    // This wrapper intentionally does not forward termination. It waits and
    // reaps its child, so successful process-group termination leaves no zombie
    // that a pid-existence observation could mistake for an open SQLite owner.
    const childSource = `
    const { DatabaseSync } = require('node:sqlite')
    const database = new DatabaseSync(process.env.ATOMIC_RELOAD_DATABASE)
    database.exec('CREATE TABLE witness(value INTEGER); INSERT INTO witness VALUES (1)')
    process.stdout.write('__SQLITE_CHILD_READY__:' + process.pid + '\\n')
    setInterval(() => {}, 1000)
  `
    const wrapperSource = `
    const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], {
      env: process.env, stdio: ['ignore', 'inherit', 'inherit']
    })
    process.on('SIGTERM', () => {})
    child.on('exit', () => process.exit(0))
    setInterval(() => {}, 1000)
  `
    const running = receiveAtomicSubsetReloadElectron(
      history,
      `/unused/build`,
      {
        createDirectory: () => directory,
        removeDirectory: (path) => {
          removedWithLiveDescendant = alive(descendant)
          rmSync(path, { recursive: true, force: true })
        },
        hasXvfb: true,
        timeoutMs: 5_000,
        spawnProcess: ((
          _command: string,
          _args: ReadonlyArray<string>,
          options?: SpawnOptions,
        ) => {
          runnerOwnedProcessGroup = options?.detached === true
          const child = spawn(process.execPath, [`-e`, wrapperSource], {
            ...options,
            detached: true,
          })
          wrapper = child
          let stdout = ``
          child.stdout!.on(`data`, (chunk) => {
            stdout += String(chunk)
            const match = /__SQLITE_CHILD_READY__:(\d+)/.exec(stdout)
            if (match) {
              descendant = Number(match[1])
              reportReady()
            }
          })
          return child
        }) as unknown as typeof spawn,
      },
    )
    const outcome = running.catch((error: unknown) => error)
    try {
      await Promise.race([
        ready,
        outcome.then(() => {
          throw new Error(
            `The native descendant did not establish SQLite ownership before runner settlement`,
          )
        }),
      ])
      expect(existsSync(join(directory, `state.sqlite`))).toBe(true)
      const error = await outcome
      expect(String(error)).toContain(`Electron atomic reload did not answer`)
      expect({
        runnerOwnedProcessGroup,
        removedWithLiveDescendant,
        descendantAlive: alive(descendant),
        directoryRemoved: !existsSync(directory),
      }).toEqual({
        runnerOwnedProcessGroup: true,
        removedWithLiveDescendant: false,
        descendantAlive: false,
        directoryRemoved: true,
      })
    } finally {
      // Also release the deliberately leaked baseline child after its RED.
      if (alive(descendant)) process.kill(descendant!, `SIGKILL`)
      if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null) {
        await new Promise<void>((resolve) => {
          wrapper!.once(`close`, () => resolve())
          if (wrapper!.pid !== undefined) process.kill(-wrapper!.pid, `SIGTERM`)
        })
      }
      rmSync(directory, { recursive: true, force: true })
    }
  },
  40_000,
)

// Unlike the cooperative witness, this descendant owns no inherited stdout
// pipe and ignores SIGTERM. Root close therefore cannot prove SQLite release.
// Both launcher routes owe the same POSIX group ownership; an escaped group
// and Windows descendant termination are outside this receiving witness.
test
  .skipIf(process.platform === `win32`)
  .each(
    [false, true].flatMap((xvfb) =>
      ([`timeout`, `result`] as const).map((ending) => ({ xvfb, ending })),
    ),
  )(
  `releases a resistant SQLite owner after root close (xvfb=$xvfb, ending=$ending)`,
  async ({ xvfb, ending }) => {
    const root = mkdtempSync(join(tmpdir(), `atomic-resistant-owner-`))
    const directory = join(root, `database`)
    mkdirSync(directory)
    const pidFile = join(root, `owner.json`)
    let descendant: number | undefined
    let wrapper: ChildProcess | undefined
    let rootClosed: Promise<void> | undefined
    const owner = (withFiles = false) => {
      if (descendant === undefined && existsSync(pidFile))
        descendant = (
          JSON.parse(readFileSync(pidFile, `utf8`)) as { pid: number }
        ).pid
      if (descendant === undefined) return undefined
      try {
        process.kill(descendant, 0)
        if (process.platform !== `linux`)
          return {
            pid: descendant,
            state: `alive`,
            group: undefined,
            files: [] as Array<string>,
          }
        const raw = readFileSync(`/proc/${descendant}/stat`, `utf8`)
        const stat = raw.slice(raw.lastIndexOf(`)`) + 2).split(` `)
        return {
          pid: descendant,
          state: stat[0],
          group: Number(stat[2]),
          files:
            !withFiles || stat[0] === `Z`
              ? []
              : readdirSync(`/proc/${descendant}/fd`).flatMap((fd) => {
                  try {
                    return [readlinkSync(`/proc/${descendant}/fd/${fd}`)]
                  } catch {
                    return []
                  }
                }),
        }
      } catch (error) {
        if (
          error &&
          typeof error === `object` &&
          `code` in error &&
          (error.code === `ESRCH` || error.code === `ENOENT`)
        )
          return undefined
        throw error
      }
    }
    const liveOwner = () => {
      const state = owner()
      return state !== undefined && state.state !== `Z`
    }
    let removal: ReturnType<typeof owner>
    let removedWithLiveOwner = false
    let runnerOwnedProcessGroup = false
    const result = { observations: [], reached: [] }
    const envelope = `${atomicReloadResultPrefix}${serialize({ result, cleanupErrors: [] }).toString(`base64`)}\n`
    const childSource = `
      const { DatabaseSync } = require('node:sqlite')
      const { writeFileSync } = require('node:fs')
      const database = new DatabaseSync(process.env.ATOMIC_RELOAD_DATABASE)
      database.exec('CREATE TABLE witness(value INTEGER); INSERT INTO witness VALUES (1)')
      process.on('SIGTERM', () => {})
      writeFileSync(process.env.OWNER_PID_FILE, JSON.stringify({pid:process.pid}))
      setInterval(() => {}, 1000)
    `
    const wrapperSource = `
      const { spawn } = require('node:child_process')
      const { existsSync } = require('node:fs')
      spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], {
        env: process.env, stdio: 'ignore'
      })
      const wait = setInterval(() => {
        if (!existsSync(process.env.OWNER_PID_FILE)) return
        if (${JSON.stringify(ending)} === 'result') {
          clearInterval(wait)
          process.stdout.write(${JSON.stringify(envelope)}, () => process.exit(0))
        }
      }, 10)
    `
    const running = receiveAtomicSubsetReloadElectron(
      history,
      `/unused/build`,
      {
        createDirectory: () => directory,
        removeDirectory: (path) => {
          removal = owner(true)
          removedWithLiveOwner = liveOwner()
          rmSync(path, { recursive: true, force: true })
        },
        hasXvfb: xvfb,
        timeoutMs: 5_000,
        spawnProcess: ((
          _command: string,
          _args: ReadonlyArray<string>,
          options?: SpawnOptions,
        ) => {
          runnerOwnedProcessGroup = options?.detached === true
          const child = spawn(process.execPath, [`-e`, wrapperSource], {
            ...options,
            env: { ...options?.env, OWNER_PID_FILE: pidFile },
          })
          wrapper = child
          rootClosed = new Promise<void>((resolve) =>
            child.once(`close`, () => resolve()),
          )
          return child
        }) as unknown as typeof spawn,
      },
    )
    const outcome = running.then(
      (value) => ({ kind: `result` as const, value }),
      (error: unknown) => ({ kind: `error` as const, error }),
    )
    await withOracleCleanup(async () => {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), {
        timeout: 4_000,
        interval: 20,
      })
      const established = owner(true)
      if (process.platform === `linux`) {
        expect(established?.group).toBe(wrapper?.pid)
        const sqlite = join(directory, `state.sqlite`)
        expect(
          established?.files.some(
            (file) => file === sqlite || file === `${sqlite} (deleted)`,
          ),
        ).toBe(true)
      }
      const recorded = await outcome
      expect(existsSync(pidFile)).toBe(true)
      if (ending === `timeout`) {
        expect(recorded.kind).toBe(`error`)
        if (recorded.kind === `error`)
          expect(String(recorded.error)).toContain(
            `Electron atomic reload did not answer`,
          )
      } else
        expect(recorded).toEqual({
          kind: `result`,
          value: { ...result, cleanupErrors: [] },
        })
      console.log(`SQLite owner at directory removal`, {
        xvfb,
        ending,
        removal,
      })
      expect({
        runnerOwnedProcessGroup,
        removedWithLiveOwner,
        ownerAliveAfterSettlement: liveOwner(),
        directoryRemoved: !existsSync(directory),
      }).toEqual({
        runnerOwnedProcessGroup: true,
        removedWithLiveOwner: false,
        ownerAliveAfterSettlement: false,
        directoryRemoved: true,
      })
    }, [
      async () => {
        // Baseline REDs must not leak the deliberately resistant fixture owner.
        if (liveOwner()) process.kill(descendant!, `SIGKILL`)
        if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null)
          process.kill(-wrapper.pid!, `SIGKILL`)
        await rootClosed
        const deadline = Date.now() + 2_000
        while (liveOwner() && Date.now() < deadline)
          await new Promise<void>((resolve) => setTimeout(resolve, 10))
        if (liveOwner())
          throw new Error(`The fixture SQLite owner survived cleanup`)
        rmSync(root, { recursive: true, force: true })
      },
    ])
  },
  40_000,
)
