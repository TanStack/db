/** Reference/grammar controls only; these supply no production coverage credit. */
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { absentMarker } from '../../db/tests/sync-metadata-session-oracle'
import {
  metadataLineageAccounts,
  metadataLineageArbitrary,
  metadataLineageState,
} from './sync-metadata-cache-lineage-oracle'
import { metadataLineageBranchControl } from './sync-metadata-cache-lineage-controls'
import { checkMetadataLineage } from './sync-metadata-cache-lineage-check-oracle'
import type { MetadataLineageHistory } from './sync-metadata-cache-lineage-oracle'

const input: MetadataLineageHistory = {
  family: `metadata-cache-lineage`,
  profile: `valid-retired`,
  role: 0,
  fullRows: false,
  metadata: `set`,
  value: 37,
  token: `opaque complete value`,
  repeats: 2,
  updates: 1,
}
it(`keeps terminal failure distinct from abandoned work and same-run private recovery`, () => {
  const accounts = metadataLineageAccounts({
    ...input,
    profile: `expired-receiver-write`,
  })
  expect(accounts).toHaveLength(2)
  for (const account of accounts) {
    const held = account.find(
      (cut) => cut.name === `source held against colliding head position`,
    )!
    expect(held.receipt).toBe(`pending`)
    expect(
      account.find((cut) => cut.name === `source settled after expiry`)
        ?.receipt,
    ).toBe(`rejected`)
  }
  const terminal = accounts[0]!.find(
    (cut) => cut.name === `source settled after expiry`,
  )!
  const abandoned = accounts[1]!.find(
    (cut) => cut.name === `source settled after expiry`,
  )!
  expect(
    accounts[0]!.find(
      (cut) => cut.name === `source held against colliding head position`,
    )!.source,
  ).toHaveLength(2)
  expect(
    accounts[1]!.find(
      (cut) => cut.name === `source held against colliding head position`,
    )!.source,
  ).toHaveLength(1)
  expect(terminal.refusal).toBe(`durability-terminal`)
  expect(terminal.source).toBeUndefined()
  expect(abandoned.refusal).toBe(`abandoned-recovery`)
  expect(abandoned.source?.[0]?.base).toEqual({
    1: absentMarker,
    2: absentMarker,
  })
  expect(abandoned.source?.[0]?.collection.cursor).toBe(`${input.token}:seed`)
  expect(abandoned.receiver?.collection).toEqual([])
})
it(`metadata-free updates distinguish partial/full rows while preserving named metadata`, () => {
  const partial = metadataLineageAccounts(input)[0]!.find(
    (cut) => cut.name === `metadata-free update 0`,
  )!
  const full = metadataLineageAccounts({ ...input, fullRows: true })[0]!.find(
    (cut) => cut.name === `metadata-free update 0`,
  )!
  expect(partial.source?.[0]?.base[1]).toHaveProperty(`sourceOnly`, true)
  expect(full.source?.[0]?.base[1]).not.toHaveProperty(`sourceOnly`)
  expect(full.source?.[0]?.rowMetadata).toEqual(
    partial.source?.[0]?.rowMetadata,
  )
  const restarted = metadataLineageAccounts(input)[0]!.find(
    (cut) => cut.name === `Collection restarted`,
  )!
  expect(restarted.source?.[0]?.rowMetadata[2]).toBe(absentMarker)
  expect(restarted.source?.[0]?.collection.cursor).toBe(`${input.token}:head`)
})
it(`recognizes generated histories and rejects a changed required profile`, () => {
  for (const history of fc.sample(metadataLineageArbitrary, {
    seed: 2056,
    numRuns: 64,
  })) {
    expect(metadataLineageArbitrary.canShrinkWithoutContext(history)).toBe(true)
    expect(history.requiredState).toBe(metadataLineageState(history))
    expect(
      metadataLineageArbitrary.canShrinkWithoutContext({
        ...history,
        requiredState: `unrelated profile`,
      }),
    ).toBe(false)
  }
})

const expiryAccounts = ([false, true] as const).flatMap((renewBeforeExpiry) =>
  ([0, 1] as const).flatMap((expiryOffset) =>
    ([`terminal`, `abandoned`] as const).map((branch) => ({
      renewBeforeExpiry,
      expiryOffset,
      branch,
    })),
  ),
)
it.each(expiryAccounts)(
  `accepts the complete $branch account with renewal=$renewBeforeExpiry and expiry offset=$expiryOffset`,
  ({ branch, renewBeforeExpiry, expiryOffset }) => {
    const history = {
      ...input,
      profile: `expired-receiver-write` as const,
      renewBeforeExpiry,
      expiryOffset,
    }
    history.requiredState = metadataLineageState(history)
    const result = metadataLineageBranchControl(history, branch)
    expect(checkMetadataLineage(history, result)).toMatchObject({
      kind: `pass`,
    })

    const proof = result.expiry!
    const held = result.cuts.find((cut) => cut.name.startsWith(`source held`))!
    const settled = result.cuts.find(
      (cut) => cut.name === `source settled after expiry`,
    )!
    expect(held.now).toBeLessThan(held.roles.R0!.expiresAtMs!)
    expect(proof).toMatchObject({
      role: `R0`,
      claimId: held.roles.R0!.claimId,
      storageCollectionId: held.roles.R0!.storageCollectionId,
      now: proof.expiresAtMs + expiryOffset,
    })
    expect(proof.beforeNow).toBeLessThan(proof.expiresAtMs)
    expect(proof.before).toContainEqual({
      claim_id: proof.claimId,
      physical_id: proof.storageCollectionId,
      expires_at_ms: proof.expiresAtMs,
    })
    for (const cut of result.cuts) {
      for (const read of cut.reads) {
        const row = cut.claimsAtCut!.find(
          (entry) =>
            read.target.kind === `managed` &&
            entry.claim_id === read.target.claimId &&
            entry.physical_id === read.target.storageCollectionId,
        )
        const live =
          row &&
          typeof row.expires_at_ms === `number` &&
          row.expires_at_ms > cut.now
        expect(read.kind).toBe(live ? `fulfilled` : `rejected`)
      }
      for (const role of [`P0`, `W1`] as const) {
        const authority = cut.roles[role]
        if (authority)
          expect(authority.expiresAtMs!).toBeGreaterThan(settled.now)
      }
    }
    if (renewBeforeExpiry) {
      expect(proof.renewedFromExpiresAtMs!).toBeLessThan(proof.expiresAtMs)
      expect(result.renewals).toContainEqual({
        adapter: 1,
        storageCollectionId: proof.storageCollectionId,
        claimId: proof.claimId,
        atNow: expect.any(Number),
        expiresAtMs: proof.expiresAtMs,
      })
      expect(result.renewals[0]!.atNow).toBeLessThan(
        proof.renewedFromExpiresAtMs!,
      )
    } else {
      expect(proof.renewedFromExpiresAtMs).toBeUndefined()
      expect(result.renewals).toEqual([])
    }
    expect(held.callbacks[0]!.cleanup).toBe(false)
    expect(settled.callbacks[0]!.cleanup).toBe(branch === `abandoned`)
  },
)

it(`rejects an unretired callback at recovery even when the final ledger says cleaned`, () => {
  const profile = {
    ...input,
    profile: `expired-receiver-write` as const,
    renewBeforeExpiry: true,
    expiryOffset: 0 as const,
  }
  const history = { ...profile, requiredState: metadataLineageState(profile) }
  const result = metadataLineageBranchControl(history, `abandoned`)
  const settled = result.cuts.find(
    (cut) => cut.name === `source settled after expiry`,
  )!
  settled.callbacks[0]!.cleanup = false
  expect(result.callbacks[0]!.cleanup).toBe(true)
  expect(result.cuts.at(-1)!.callbacks[0]!.cleanup).toBe(true)
  expect(checkMetadataLineage(history, result)).toMatchObject({
    kind: `violation`,
    law: `selected lineage state is reached`,
  })
})
