// @vitest-environment node
/** Fault injection for native receiving mechanics, outside the oracle file. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { SQLiteCorePersistenceAdapter } from '../src'
import { runAtomicSubsetReload } from './atomic-subset-reload-driver'
import { runNodeAtomicSubsetReload } from './atomic-subset-reload-node-driver'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import type { AtomicReloadHistory } from './atomic-subset-reload-oracle'

const history: AtomicReloadHistory = {
  route: `notice`,
  demand: `filtered`,
  cut: `subset`,
  peerChange: `commit`,
  readMode: `legacy`,
  base: 10,
  limit: 1,
  offset: 0,
  descending: false,
  cursorRank: 1,
  firstGroup: `a`,
}

test.each([
  `first open`,
  `second open`,
  `first adapter`,
  `second adapter`,
] as const)(
  `native partial construction releases acquired resources after %s refuses`,
  async (failureAt) => {
    const directory = mkdtempSync(join(tmpdir(), `atomic-reload-construction-`))
    const refusal = new Error(`refused ${failureAt}`)
    const acquired: Array<{ database: DatabaseSync; closed: number }> = []
    const order: Array<string> = []
    let openCount = 0
    let adapterCount = 0
    let removedWithOpenHandle = false
    let caught: unknown
    try {
      await runNodeAtomicSubsetReload(history, {
        createDirectory: () => directory,
        openDatabase: (filename) => {
          openCount++
          if (failureAt === `${openCount === 1 ? `first` : `second`} open`)
            throw refusal
          const database = new DatabaseSync(filename)
          const resource = { database, closed: 0 }
          acquired.push(resource)
          const close = database.close.bind(database)
          database.close = () => {
            resource.closed++
            order.push(`close`)
            close()
          }
          return database
        },
        createAdapter: (database) => {
          adapterCount++
          if (
            failureAt === `${adapterCount === 1 ? `first` : `second`} adapter`
          )
            throw refusal
          return new SQLiteCorePersistenceAdapter({
            driver: createSerializedNodeSqliteDriver(database),
          })
        },
        removeDirectory: (path) => {
          removedWithOpenHandle = acquired.some(({ closed }) => closed !== 1)
          order.push(`remove`)
          rmSync(path, { recursive: true, force: true })
        },
      })
    } catch (error) {
      caught = error
    } finally {
      // The test releases leaked baseline resources after taking the facts.
      // This does not repair the receiving function being judged.
      const facts = {
        caught,
        closed: acquired.map(({ closed }) => closed),
        removed: !existsSync(directory),
        removedWithOpenHandle,
        order: [...order],
      }
      for (const resource of acquired)
        if (resource.closed === 0) resource.database.close()
      rmSync(directory, { recursive: true, force: true })
      expect(facts.caught).toBe(refusal)
      expect(facts.closed).toEqual(acquired.map(() => 1))
      expect(facts.removedWithOpenHandle).toBe(false)
      expect(facts.removed).toBe(true)
      expect(facts.order.at(-1)).toBe(`remove`)
    }
  },
)

test(`retirement preserves an early hydration refusal and runs receiver cleanup`, async () => {
  const directory = mkdtempSync(join(tmpdir(), `atomic-reload-refusal-`))
  const filename = join(directory, `state.sqlite`)
  const databases = [new DatabaseSync(filename), new DatabaseSync(filename)]
  const [reader, peer] = databases.map(
    (database) =>
      new SQLiteCorePersistenceAdapter({
        driver: createSerializedNodeSqliteDriver(database),
        schemaVersion: 1,
        pullSinceReloadThreshold: 0,
      }),
  )
  const refusal = new Error(
    `peer position read refused after native completion`,
  )
  let peerReads = 0
  const read = peer!.loadResumeSnapshot.bind(peer)
  peer!.loadResumeSnapshot = async (...args) => {
    const snapshot = await read(...args)
    // Both reads are intervention reads: notice/commit has no reset read.
    if (++peerReads === 2) throw refusal
    return snapshot
  }
  let releasedPeerClaims = 0
  const release = peer!.releaseCacheGenerationClaim.bind(peer)
  peer!.releaseCacheGenerationClaim = async (...args) => {
    releasedPeerClaims++
    await release(...args)
  }
  let reportHydration!: (error: unknown) => void
  const hydrationRefused = new Promise<unknown>((resolve) => {
    reportHydration = resolve
  })
  let cleanupSource: (() => Promise<void>) | undefined
  const originalScope = reader!.runInHydrationScope
  let outcome:
    { kind: `rejected`; error: unknown } | { kind: `fulfilled` } | undefined
  const recording = runAtomicSubsetReload(
    { ...history, retirement: `cleanup-after-certificate` },
    {
      reader: reader!,
      peer: peer!,
      collectionId: `atomic-subset-reload`,
      observeSourceCleanup: (cleanup) => {
        cleanupSource = cleanup
      },
      observeHydration: (hydration) => {
        void hydration.then(
          () => undefined,
          (error: unknown) => {
            reportHydration(error)
          },
        )
      },
    },
  )
  void recording.then(
    () => {
      outcome = { kind: `fulfilled` }
    },
    (error: unknown) => {
      outcome = { kind: `rejected`, error }
    },
  )
  try {
    expect(await hydrationRefused).toBe(refusal)
    // The native hydration has settled; no provider input remains. A host
    // task observes whether the recorder followed that same settlement.
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(outcome).toEqual({ kind: `rejected`, error: refusal })
    expect(releasedPeerClaims).toBe(1)
    expect(reader!.runInHydrationScope).toBe(originalScope)
  } finally {
    // The old recorder is stuck on its un-rejectable gate. Explicitly release
    // its actual source resources without waiting for an outer runner timeout.
    await cleanupSource?.()
    for (const database of databases) database.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
