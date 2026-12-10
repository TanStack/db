import { expect, it } from 'vitest'
import {
  createMetadataSnapshotRecorder,
  projectMetadataReceivingPremises,
} from './sync-metadata-receiving-premises'
import type { MetadataStorageSnapshot } from './sync-metadata-receiving-premises'
import type { MetadataReceivingPremise } from './sync-metadata-session-receiving-driver'

const journal = (
  first: string,
  second: string,
): Extract<
  MetadataReceivingPremise,
  { kind: `complete metadata journal` }
> => ({
  kind: `complete metadata journal`,
  authoredId: first,
  exposingId: second,
  durable: [[first], null, [], [second, first]],
  received: [[first], null, [], [second, first]],
})
const queued = (
  txId: string,
): Extract<MetadataReceivingPremise, { kind: `queued metadata snapshot` }> => ({
  kind: `queued metadata snapshot`,
  read: `atomic`,
  key: 2,
  txId,
  noticeVersion: 4,
  authoredVersion: 4,
  receivedVersion: 4,
  absent: true,
})
const recording = () => [queued(`first`), journal(`first`, `second`)]

it(`certifies an empty result only after an actual coherent row read`, () => {
  const certified: Array<{ kind: string; snapshot: MetadataStorageSnapshot }> =
    []
  const record = createMetadataSnapshotRecorder([], (snapshot, kind) =>
    certified.push({ snapshot, kind }),
  )
  const position = { latestRowVersion: 7, resetEpoch: 2, rows: [] }
  record.position(position)
  record.position(position)
  expect(certified).toEqual([])
  record.subset([])
  record.position(position)
  expect(certified).toEqual([{ kind: `legacy`, snapshot: position }])
  record.position(position)
  record.subset([])
  record.position({ ...position, resetEpoch: 3 })
  expect(certified).toHaveLength(1)
  record.atomic({ ...position, latestRowVersion: 8 })
  expect(certified.at(-1)).toEqual({
    kind: `atomic`,
    snapshot: { ...position, latestRowVersion: 8 },
  })
})

it(`certifies actual legacy subset rows between equal version and reset reads`, () => {
  const output: Array<MetadataStorageSnapshot> = []
  const record = createMetadataSnapshotRecorder(output)
  const position = { latestRowVersion: 7, resetEpoch: 2, rows: [] }
  record.position(position)
  record.subset([{ key: 2, metadata: { read: true } }])
  record.position(position)
  expect(output.at(-1)?.rows).toEqual([{ key: 2, metadata: { read: true } }])
})
it.each([`latestRowVersion`, `resetEpoch`] as const)(
  `does not certify rows across a changed %s`,
  (field) => {
    const output: Array<MetadataStorageSnapshot> = []
    const record = createMetadataSnapshotRecorder(output)
    const position = { latestRowVersion: 7, resetEpoch: 2, rows: [] }
    record.position(position)
    record.subset([{ key: 2 }])
    record.position({ ...position, [field]: position[field] + 1 })
    expect(output.every((snapshot) => snapshot.rows.length === 0)).toBe(true)
  },
)
it(`keeps rows outside a certified interval out of the snapshot`, () => {
  const output: Array<MetadataStorageSnapshot> = []
  const record = createMetadataSnapshotRecorder(output)
  const position = { latestRowVersion: 7, resetEpoch: 2, rows: [] }
  record.subset([{ key: 2 }])
  record.position(position)
  record.position(position)
  expect(output.every((snapshot) => snapshot.rows.length === 0)).toBe(true)
})
it(`retains an actual atomic snapshot without assembling extra rows`, () => {
  const output: Array<MetadataStorageSnapshot> = []
  const record = createMetadataSnapshotRecorder(output)
  const actual = { latestRowVersion: 7, resetEpoch: 2, rows: [{ key: 2 }] }
  record.atomic(actual)
  expect(output).toEqual([actual])
  expect(output[0]).not.toBe(actual)
})

it(`compares opaque transaction names by their relations across the whole recording`, () => {
  expect(projectMetadataReceivingPremises(recording())).toEqual(
    projectMetadataReceivingPremises([
      queued(`independently generated UUID A`),
      journal(
        `independently generated UUID A`,
        `independently generated UUID B`,
      ),
    ]),
  )
})

it(`retains transaction aliasing across different receiving premises`, () => {
  const actual = recording()
  actual[0] = queued(`another transaction`)
  expect(projectMetadataReceivingPremises(actual)).not.toEqual(
    projectMetadataReceivingPremises(recording()),
  )
})

it.each([
  {
    name: `missing transaction`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`], null, [], [`first`]]
    },
  },
  {
    name: `unrelated transaction`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`], null, [], [`unrelated`, `first`]]
    },
  },
  {
    name: `collapsed identities`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.exposingId = `first`
    },
  },
  {
    name: `reversed transaction order`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`], null, [], [`first`, `second`]]
    },
  },
  {
    name: `duplicate transaction`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`], null, [], [`second`, `first`, `first`]]
    },
  },
  {
    name: `changed batch boundary`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`, `second`], null, [], [`first`]]
    },
  },
  {
    name: `missing replay details`,
    mutate: (
      p: Extract<
        MetadataReceivingPremise,
        { kind: `complete metadata journal` }
      >,
    ) => {
      p.received = [[`first`], [], [], [`second`, `first`]]
    },
  },
])(`retains $name in a journal observation`, ({ mutate }) => {
  const actual = recording()
  const premise = actual[1]!
  if (premise.kind !== `complete metadata journal`)
    throw new Error(`missing journal fixture`)
  mutate(premise)
  expect(projectMetadataReceivingPremises(actual)).not.toEqual(
    projectMetadataReceivingPremises(recording()),
  )
})

it.each([
  { read: `legacy` as const },
  { key: 1 },
  { noticeVersion: 5 },
  { authoredVersion: 5 },
  { receivedVersion: 5 },
  { absent: false },
])(`retains snapshot facts %j`, (difference) => {
  expect(
    projectMetadataReceivingPremises([{ ...queued(`first`), ...difference }]),
  ).not.toEqual(projectMetadataReceivingPremises([queued(`first`)]))
})

it(`copies every premise and nested batch without rewriting raw evidence`, () => {
  const raw = recording()
  const before = structuredClone(raw)
  const projected = projectMetadataReceivingPremises(raw)
  expect(raw).toEqual(before)
  expect(projected).not.toBe(raw)
  for (const [index, premise] of projected.entries())
    expect(premise).not.toBe(raw[index])
  const firstJournal = raw[1]!
  const copiedJournal = projected[1]!
  if (
    firstJournal.kind !== `complete metadata journal` ||
    copiedJournal.kind !== `complete metadata journal`
  )
    throw new Error(`missing journal fixtures`)
  firstJournal.received[0]!.push(`later raw change`)
  expect(copiedJournal.received[0]).toEqual([`transaction 0`])
})

it(`preserves empty and repeated premise lists`, () => {
  expect(projectMetadataReceivingPremises([])).toEqual([])
  const once = projectMetadataReceivingPremises([queued(`first`)])
  expect(
    projectMetadataReceivingPremises([queued(`first`), queued(`first`)]),
  ).toEqual([once[0], once[0]])
})

it(`retains notice identity across snapshot and named-effect evidence`, () => {
  const named = (txId: string): MetadataReceivingPremise => ({
    kind: `named metadata notice`,
    source: `peer`,
    txId,
    latestRowVersion: 4,
    changedRows: 0,
    deletedKeys: 0,
    mutations: [{ type: `set`, key: 2, value: { m: 1 } }],
    cuts: [`held`, `completed`],
  })
  const raw = [queued(`first`), named(`first`), named(`second`)]
  const projected = projectMetadataReceivingPremises(raw)
  expect(projected).toEqual(
    projectMetadataReceivingPremises([
      queued(`alpha`),
      named(`alpha`),
      named(`beta`),
    ]),
  )
  expect(projected).not.toEqual(
    projectMetadataReceivingPremises([
      queued(`alpha`),
      named(`beta`),
      named(`beta`),
    ]),
  )
  const effect = raw[1]!
  if (effect.kind !== `named metadata notice`) throw new Error(`missing effect`)
  ;(effect.cuts as Array<string>).push(`later mutation`)
  expect(projected[1]).toEqual({
    ...named(`transaction 0`),
    cuts: [`held`, `completed`],
  })
})
