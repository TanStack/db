/** Recording only: actual held recovery, cleanup and same-Collection restart. */
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import {
  cleanupLineagePayload,
  cleanupLineageToken,
} from './sync-metadata-cleanup-lineage-oracle'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type { LineageSourceProjection } from './sync-metadata-cache-lineage-oracle'
import type { MetadataCleanupLineageHistory } from './sync-metadata-cleanup-lineage-oracle'
import type { MetadataReceivingDriver } from './sync-metadata-session-receiving-driver'
import type { PersistedStorageTarget } from '../src'

type Snapshot = Awaited<
  ReturnType<NonNullable<MetadataReceivingDriver[`lifecycle`]>[`snapshot`]>
>
export type MetadataCleanupLineageCut = {
  name: string
  source: LineageSourceProjection
  status: string
  coreRun: number
  callbackIndex: number
  callbacks: Array<{ coreRun: number; cleaned: boolean }>
  target?: PersistedStorageTarget
  snapshot?: Snapshot
  claims: ReturnType<
    NonNullable<MetadataReceivingDriver[`lifecycle`]>[`claims`]
  >
}
export type MetadataCleanupLineageResult = {
  cuts: Array<MetadataCleanupLineageCut>
  events: ReturnType<MetadataReceivingDriver[`recoveryEvents`]>
  original?: Omit<
    Awaited<ReturnType<MetadataReceivingDriver[`withholdPeerMetadata`]>>,
    `release` | `delivered`
  >
  originalDelivered?: boolean
  leadership?: ReadonlyArray<boolean>
  oldClaimRead?:
    | { kind: `fulfilled`; snapshot: Snapshot }
    | { kind: `rejected`; error: MetadataDiagnosticError }
  oldCallback?:
    { kind: `fulfilled` } | { kind: `rejected`; error: MetadataDiagnosticError }
  callbacks: Array<{ coreRun: number; cleaned: boolean }>
  diagnostics: Array<{ checkpoint: string; error: MetadataDiagnosticError }>
  cleanupErrors: Array<MetadataDiagnosticError>
  completed: boolean
}
async function reached<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `unreached cleanup-lineage receiving premise: ${label}`,
              ),
            ),
          10_000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
export async function recordMetadataCleanupLineage(
  h: MetadataCleanupLineageHistory,
  create: () => Promise<MetadataReceivingDriver>,
): Promise<MetadataCleanupLineageResult> {
  const result: MetadataCleanupLineageResult = {
    cuts: [],
    events: [],
    callbacks: [],
    diagnostics: [],
    cleanupErrors: [],
    completed: false,
  }
  let driver: MetadataReceivingDriver | undefined
  let release: (() => void) | undefined
  let original:
    | Awaited<ReturnType<MetadataReceivingDriver[`withholdPeerMetadata`]>>
    | undefined
  const pending: Array<Promise<unknown>> = []
  let checkpoint = `cleanup lineage setup`
  try {
    driver = await create()
    const life = driver.lifecycle
    if (!life)
      throw new Error(
        `metadata receiver supplied no lifecycle recording access`,
      )
    const old = life.source()
    const oldTarget = life.target()
    if (!oldTarget)
      throw new Error(
        `metadata receiver supplied no actual startup storage target`,
      )
    result.leadership = driver.leaderRoles()
    const cut = async (name: string, readDurable = false) => {
      checkpoint = name
      const { base, rowMetadata, collection, list, prefixList } = life.observe()
      const current: MetadataCleanupLineageCut = {
        name,
        source: structuredClone({
          base,
          rowMetadata,
          collection,
          list,
          prefixList,
        }),
        status: life.status(),
        coreRun: life.coreRun(),
        callbackIndex: life
          .sourceCallbacks()
          .findIndex((entry) => entry.source === life.source()),
        callbacks: life
          .sourceCallbacks()
          .map(({ coreRun, cleaned }) => ({ coreRun, cleaned })),
        target: life.target(),
        claims: life.claims(),
      }
      result.cuts.push(current)
      if (readDurable) {
        if (!current.target)
          throw new Error(`current callback supplied no actual storage target`)
        current.snapshot = structuredClone(await life.snapshot(current.target))
      }
    }
    driver.begin()
    driver.rowSet(1, cleanupLineagePayload(h, `old source`))
    driver.collectionSet(`cursor`, cleanupLineageToken(h, `old source`))
    await reached(Promise.resolve(driver.commit()), `old source baseline`)
    await cut(`source baseline`)
    original = await reached(
      driver.withholdPeerMetadata(
        1,
        { peer: cleanupLineagePayload(h, `original M`) },
        `present`,
      ),
      `actual named original notice`,
    )
    const { release: _release, delivered: _delivered, ...proof } = original
    result.original = structuredClone(proof)
    await cut(`named original withheld`, true)
    const held = driver.holdRecovery(h.phase, { once: true })
    release = held.release
    const exposing = driver.writePeerMetadata(
      2,
      { peer: cleanupLineagePayload(h, `exposing E`) },
      true,
    )
    pending.push(exposing)
    void exposing.catch(() => undefined)
    await reached(held.reached, `actual ${h.phase} boundary`)
    result.events = driver.recoveryEvents()
    await cut(`recovery held`)
    const stopped = driver.stopSource()
    pending.push(stopped)
    void stopped.catch(() => undefined)
    await cut(`cleanup started`)
    held.release()
    release = undefined
    await reached(
      Promise.all([stopped, exposing]),
      `cleanup after releasing old recovery`,
    )
    await cut(`cleanup settled`)
    life.start()
    await reached(
      Promise.all([life.preload(), life.demand()]),
      `actual restarted core run and demand`,
    )
    await cut(`new run restored`, true)
    try {
      result.oldClaimRead = {
        kind: `fulfilled`,
        snapshot: structuredClone(await life.snapshot(oldTarget)),
      }
    } catch (error) {
      result.oldClaimRead = {
        kind: `rejected`,
        error: captureMetadataDiagnosticError(error),
      }
    }
    const current = life.source()
    current.begin()
    current.write({
      type: `update`,
      value: { id: 1, v: cleanupLineagePayload(h, `new source`) },
    })
    if (h.metadata === `set`)
      current.metadata!.row.set(1, cleanupLineagePayload(h, `new source`))
    else current.metadata!.row.delete(1)
    current.metadata!.collection.set(
      `cursor`,
      cleanupLineageToken(h, `new source`),
    )
    await reached(
      Promise.resolve(current.commit()),
      `new source applied receipt`,
    )
    await cut(`new source applied`, true)
    await reached(
      original.release(),
      `old original delivery to captured subscriber`,
    )
    result.originalDelivered = original.delivered()
    original = undefined
    await cut(`old original delivered`, true)
    const oldAttempt = Promise.resolve()
      .then(async () => {
        old.begin()
        old.write({
          type: `update`,
          value: { id: 1, v: cleanupLineagePayload(h, `obsolete callback`) },
        })
        old.metadata!.row.set(1, cleanupLineagePayload(h, `obsolete callback`))
        old.metadata!.collection.set(
          `cursor`,
          cleanupLineageToken(h, `obsolete callback`),
        )
        await old.commit()
      })
      .then(
        () => ({ kind: `fulfilled` as const }),
        (error: unknown) => ({
          kind: `rejected` as const,
          error: captureMetadataDiagnosticError(error),
        }),
      )
    result.oldCallback = await reached(oldAttempt, `old callback settlement`)
    await cut(`obsolete source callback attempted`, true)
    for (let stage = 1; stage < h.repeats; stage++) {
      current.begin()
      current.write({
        type: `update`,
        value: { id: 1, v: cleanupLineagePayload(h, `successor ${stage}`) },
      })
      current.metadata!.collection.set(
        `cursor`,
        cleanupLineageToken(h, `successor ${stage}`),
      )
      await reached(
        Promise.resolve(current.commit()),
        `fresh successor receipt`,
      )
      await cut(`fresh successor ${stage}`, true)
    }
    current.begin()
    current.write({
      type: `insert`,
      value: { id: 2, v: cleanupLineagePayload(h, `recreated`) },
    })
    await reached(
      Promise.resolve(current.commit()),
      `missing-row recreation receipt`,
    )
    await cut(`missing row recreated`, true)
    result.callbacks = life
      .sourceCallbacks()
      .map(({ coreRun, cleaned }) => ({ coreRun, cleaned }))
    result.completed = true
  } catch (error) {
    result.diagnostics.push({
      checkpoint,
      error: captureMetadataDiagnosticError(error),
    })
  } finally {
    release?.()
    for (const task of pending) {
      try {
        await reached(task, `pending old work cleanup`)
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
    if (original) {
      try {
        await reached(original.release(), `original notice cleanup`)
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
    if (driver) {
      try {
        await driver.cleanup()
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
  }
  return result
}
