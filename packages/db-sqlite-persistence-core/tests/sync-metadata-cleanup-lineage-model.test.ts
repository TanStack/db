// @vitest-environment node
/** Whole-checker controls only; these supply no new receiving coverage. */
import { expect, it } from 'vitest'
import { checkMetadataCleanupLineage } from './sync-metadata-cleanup-lineage-check-oracle'
import { recordMetadataCleanupLineage } from './sync-metadata-cleanup-lineage-driver'
import { cleanupLineageName } from './sync-metadata-cleanup-lineage-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import type { MetadataCleanupLineageResult } from './sync-metadata-cleanup-lineage-driver'
import type { MetadataCleanupLineageHistory } from './sync-metadata-cleanup-lineage-oracle'

function cutNamed(result: MetadataCleanupLineageResult, name: string) {
  const cut = result.cuts.find((entry) => entry.name === name)
  if (!cut) throw new Error(`cleanup checker control lacks ${name}`)
  return cut
}

/**
 * Rename only receiving identities. A core run may allocate a new token at
 * restart as well as at cleanup; every callback and exact-claim reference to
 * that run must move together. Rows, metadata, status and storage stay intact.
 */
function relabelRuns(
  result: MetadataCleanupLineageResult,
  cleanupRun = 1,
  restartedRun = 2,
) {
  const copy = structuredClone(result)
  const initial = copy.cuts[0]!
  const restarted = cutNamed(copy, `new run restored`)
  if (
    initial.target?.kind !== `managed` ||
    restarted.target?.kind !== `managed`
  )
    throw new Error(`cleanup checker control lacks exact managed targets`)
  const oldClaimId = initial.target.claimId
  const newClaimId = restarted.target.claimId
  const firstNewCallback = restarted.callbackIndex
  const cleanupIndex = copy.cuts.findIndex(
    (entry) => entry.name === `cleanup started`,
  )
  const restartIndex = copy.cuts.indexOf(restarted)
  const callbackRun = (index: number) =>
    index < firstNewCallback ? 0 : restartedRun
  for (const [index, cut] of copy.cuts.entries()) {
    cut.coreRun =
      index < cleanupIndex
        ? 0
        : index < restartIndex
          ? cleanupRun
          : restartedRun
    cut.callbacks = cut.callbacks.map((callback, callbackIndex) => ({
      ...callback,
      coreRun: callbackRun(callbackIndex),
    }))
    cut.claims = cut.claims.map((entry) => ({
      ...entry,
      coreRun:
        entry.adapter === 0 && entry.claim.claimId === oldClaimId
          ? 0
          : entry.adapter === 0 && entry.claim.claimId === newClaimId
            ? restartedRun
            : entry.coreRun,
    }))
  }
  copy.callbacks = copy.callbacks.map((callback, index) => ({
    ...callback,
    coreRun: callbackRun(index),
  }))
  return copy
}

const publicCuts = (result: MetadataCleanupLineageResult) =>
  result.cuts.map(({ name, source, status, snapshot }) => ({
    name,
    source,
    status,
    snapshot,
  }))

it(`permits restart token allocation while retaining old-run and callback checks`, async () => {
  const profile: MetadataCleanupLineageHistory = {
    family: `metadata-cleanup-lineage`,
    phase: `application`,
    role: 0,
    fullRows: false,
    metadata: `set`,
    value: 37,
    token: `cleanup identity control`,
    repeats: 2,
  }
  const history = { ...profile, requiredState: cleanupLineageName(profile) }
  const observed = await recordMetadataCleanupLineage(history, () =>
    createSQLiteDriver(
      { ...sessionGrammarPaths[`on-demand`], fullRows: history.fullRows },
      history.role,
      0,
      undefined,
      true,
    ),
  )
  expect(checkMetadataCleanupLineage(history, observed)).toMatchObject({
    kind: `pass`,
  })

  const relabeled = relabelRuns(observed)
  expect(publicCuts(relabeled)).toEqual(publicCuts(observed))
  expect(relabeled.cuts[0]!.coreRun).toBe(0)
  expect(cutNamed(relabeled, `cleanup settled`).coreRun).toBe(1)
  expect(cutNamed(relabeled, `new run restored`).coreRun).toBe(2)
  expect(checkMetadataCleanupLineage(history, relabeled)).toMatchObject({
    kind: `pass`,
  })

  for (const wrong of [
    relabelRuns(observed, 0, 2),
    relabelRuns(observed, 1, 0),
  ]) {
    expect(checkMetadataCleanupLineage(history, wrong)).toMatchObject({
      kind: `violation`,
      law: `selected cleanup lineage state is reached`,
    })
  }
  const wrongCallback = relabelRuns(observed)
  const restarted = cutNamed(wrongCallback, `new run restored`)
  restarted.callbacks[restarted.callbackIndex]!.coreRun = 0
  expect(wrongCallback.callbacks[restarted.callbackIndex]!.coreRun).toBe(2)
  expect(checkMetadataCleanupLineage(history, wrongCallback)).toMatchObject({
    kind: `violation`,
    law: `selected cleanup lineage state is reached`,
  })
}, 120_000)
