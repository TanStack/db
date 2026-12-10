/** Grammar controls only; these supply no production or generated reach credit. */
import fc from 'fast-check'
import { expect, it, vi } from 'vitest'
import { registerMetadataCacheLineage } from './sync-metadata-cache-lineage-campaign-oracle'
import {
  metadataLineageArbitrary,
  metadataLineageProfiles,
  metadataLineageProfilesForReach,
  metadataLineageState,
} from './sync-metadata-cache-lineage-oracle'
import type { MetadataLineageHistory } from './sync-metadata-cache-lineage-oracle'
import type * as OracleProperty from '../../db/tests/oracle-property'

type Construction = {
  name: string
  enters: ReadonlyArray<string>
  build: (history: MetadataLineageHistory) => MetadataLineageHistory
}
type Registration = {
  id: string
  histories: {
    states: ReadonlyArray<string>
    constructed: ReadonlyArray<Construction>
  }
}
const registrations = vi.hoisted(() => new Map<string, Registration>())
vi.mock('../../db/tests/oracle-property', async (original) => ({
  ...(await original<typeof OracleProperty>()),
  oracleProperty: (options: Registration) => {
    registrations.set(options.id, options)
  },
}))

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

it(`reconstructs every legal renewal, expiry and replacement route with a unique name`, () => {
  const names = metadataLineageProfilesForReach.map(metadataLineageState)
  expect(names).toHaveLength(152)
  expect(new Set(names).size).toBe(152)
  expect(
    Object.fromEntries(
      metadataLineageProfiles.map((profile) => [
        profile,
        metadataLineageProfilesForReach.filter(
          (entry) => entry.profile === profile,
        ).length,
      ]),
    ),
  ).toEqual({
    'valid-retired': 16,
    'expired-setup': 32,
    'expired-receiver-demand': 64,
    'expired-receiver-write': 32,
    'same-storage-restart': 8,
  })
  for (const profile of metadataLineageProfilesForReach) {
    const history = {
      ...input,
      ...profile,
      requiredState: metadataLineageState(profile),
    }
    expect(metadataLineageArbitrary.canShrinkWithoutContext(history)).toBe(true)
  }
})

it(`preserves all ninety-six profiles with omitted or false replacement routing`, () => {
  const names: Array<string> = []
  for (const profile of metadataLineageProfiles) {
    for (const role of [0, 1] as const) {
      for (const fullRows of [false, true]) {
        for (const metadata of [`set`, `clear`] as const) {
          for (const renewBeforeExpiry of [false, true]) {
            if (renewBeforeExpiry && !profile.startsWith(`expired-receiver`))
              continue
            for (const expiryOffset of [0, 1] as const) {
              if (expiryOffset === 0 && !profile.startsWith(`expired-`))
                continue
              const requiredState = `${profile}: ${role === 0 ? `local` : `follower`} ${fullRows ? `full` : `partial`} source with ${metadata} metadata${renewBeforeExpiry ? ` after renewal` : ``}${expiryOffset === 0 ? ` at expiry` : ``}`
              const history = {
                ...input,
                profile,
                role,
                fullRows,
                metadata,
                renewBeforeExpiry,
                expiryOffset,
                requiredState,
              }
              expect(metadataLineageState(history)).toBe(requiredState)
              expect(
                metadataLineageArbitrary.canShrinkWithoutContext(history),
              ).toBe(true)
              const explicit = { ...history, remoteReplacement: false }
              expect(metadataLineageState(explicit)).toBe(requiredState)
              expect(
                metadataLineageArbitrary.canShrinkWithoutContext(explicit),
              ).toBe(true)
              names.push(requiredState)
            }
          }
        }
      }
    }
  }
  expect(names).toHaveLength(96)
  expect(
    metadataLineageProfilesForReach
      .filter((profile) => !profile.remoteReplacement)
      .map(metadataLineageState),
  ).toEqual(names)
  expect(
    metadataLineageProfilesForReach.slice(0, 96).map(metadataLineageState),
  ).toEqual(names)
})

it(`keeps the forty original profiles valid with omitted or explicit expiry defaults`, () => {
  let reconstructed = 0
  for (const profile of metadataLineageProfiles) {
    for (const role of [0, 1] as const) {
      for (const fullRows of [false, true]) {
        for (const metadata of [`set`, `clear`] as const) {
          const requiredState = `${profile}: ${role === 0 ? `local` : `follower`} ${fullRows ? `full` : `partial`} source with ${metadata} metadata`
          const history = {
            ...input,
            profile,
            role,
            fullRows,
            metadata,
            requiredState,
          }
          expect(metadataLineageState(history)).toBe(requiredState)
          expect(
            metadataLineageArbitrary.canShrinkWithoutContext(history),
          ).toBe(true)
          const explicit = {
            ...history,
            renewBeforeExpiry: false,
            expiryOffset: 1 as const,
            remoteReplacement: false,
          }
          expect(metadataLineageState(explicit)).toBe(requiredState)
          expect(
            metadataLineageArbitrary.canShrinkWithoutContext(explicit),
          ).toBe(true)
          reconstructed++
        }
      }
    }
  }
  expect(reconstructed).toBe(40)
})

it(`rejects replacement forwarding where no changed-storage suffix exists`, () => {
  for (const profile of metadataLineageProfilesForReach) {
    if (
      profile.profile !== `expired-receiver-write` &&
      profile.profile !== `same-storage-restart`
    )
      continue
    const history = { ...input, ...profile, remoteReplacement: true }
    expect(
      metadataLineageArbitrary.canShrinkWithoutContext({
        ...history,
        requiredState: metadataLineageState(history),
      }),
    ).toBe(false)
  }
  const excludedProfiles = new Set<string>()
  for (const history of fc.sample(metadataLineageArbitrary, {
    seed: 20561208,
    numRuns: 128,
  })) {
    if (
      history.profile === `expired-receiver-write` ||
      history.profile === `same-storage-restart`
    ) {
      excludedProfiles.add(history.profile)
      expect(history.remoteReplacement).toBe(false)
    }
    expect(metadataLineageArbitrary.canShrinkWithoutContext(history)).toBe(true)
  }
  expect(excludedProfiles).toEqual(
    new Set([`expired-receiver-write`, `same-storage-restart`]),
  )
})

it(`rejects renewal and exact-expiry axes outside their legal profiles`, () => {
  for (const profile of metadataLineageProfilesForReach) {
    const history = { ...input, ...profile }
    if (!profile.profile.startsWith(`expired-receiver`)) {
      const renewed = { ...history, renewBeforeExpiry: true }
      expect(
        metadataLineageArbitrary.canShrinkWithoutContext({
          ...renewed,
          requiredState: metadataLineageState(renewed),
        }),
      ).toBe(false)
    }
    if (!profile.profile.startsWith(`expired-`)) {
      const exactExpiry = { ...history, expiryOffset: 0 as const }
      expect(
        metadataLineageArbitrary.canShrinkWithoutContext({
          ...exactExpiry,
          requiredState: metadataLineageState(exactExpiry),
        }),
      ).toBe(false)
    }
  }
})

it(`registered builders create fresh legal histories while preserving random values`, () => {
  const property = `metadata-cache-lineage.grammar-control`
  registerMetadataCacheLineage({
    property,
    owns: [],
    receive: () =>
      Promise.reject(new Error(`grammar control must not run production`)),
  })
  const registration = registrations.get(property)!
  const names = metadataLineageProfilesForReach.map(metadataLineageState)
  expect(registration.histories.states).toEqual(names)
  expect(registration.histories.constructed.map(({ name }) => name)).toEqual(
    names,
  )
  const histories = fc.sample(metadataLineageArbitrary, {
    seed: 20561207,
    numRuns: 3,
  })
  const built = new Set<MetadataLineageHistory>()
  for (const history of histories) {
    const before = structuredClone(history)
    Object.freeze(history)
    for (const construction of registration.histories.constructed) {
      const first = construction.build(history)
      const second = construction.build(history)
      expect(first).not.toBe(history)
      expect(first).not.toBe(second)
      expect(built.has(first)).toBe(false)
      expect(built.has(second)).toBe(false)
      built.add(first)
      built.add(second)
      expect(first).toEqual(second)
      expect(history).toEqual(before)
      expect(construction.enters).toEqual([construction.name])
      expect(first.requiredState).toBe(construction.name)
      expect(metadataLineageState(first)).toBe(construction.name)
      expect(metadataLineageArbitrary.canShrinkWithoutContext(first)).toBe(true)
      expect({
        value: first.value,
        token: first.token,
        repeats: first.repeats,
        updates: first.updates,
      }).toEqual({
        value: history.value,
        token: history.token,
        repeats: history.repeats,
        updates: history.updates,
      })
    }
  }
  expect(built.size).toBe(152 * histories.length * 2)
})
