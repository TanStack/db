import { expect, it } from 'vitest'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import {
  checkSeedContinuation,
  seedContinuationModel,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import { prefixProviderRequestKind } from './electric-prefix-authority-sdk-driver'
import { prefixSourceRow } from './electric-prefix-row'
import { checkElectricPrefixAuthority } from './electric-prefix-authority-oracle'
import type { ElectricPrefixAuthorityResult } from './electric-prefix-authority-sdk-driver'
import type { PrefixAuthorityHistory } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type {
  SeedContinuationHistory,
  SeedContinuationResult,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'

// These comparison controls author observations independently of production.
// Real-host campaigns separately establish that their recorder reaches each cut.
const history: PrefixAuthorityHistory = {
  loss: `raw-after-reinsert`,
  key: `k`,
  value: 0,
  olderEdges: 0,
}
const row = { id: history.key, value: history.value }
const published = prefixSourceRow(row)
const safeRefusal = (): ElectricPrefixAuthorityResult => ({
  authority: {
    proof: false,
    exactIdentity: true,
    keyEvidence: `incompatible`,
    sourceCompatible: true,
    present: false,
    reached: history.loss,
  },
  source: {
    sourceCompletion: [{ event: `source failed`, atHead: false }],
    readsBeforeSuffix: 1,
    omissionCalls: [],
    before: [row],
    publications: [
      { exposed: [published], subscriber: [published], changes: [] },
    ],
    beforeFailures: [[row]],
    cuts: [{ at: `before source failure`, rows: [row] }],
    rows: [row],
    durableRows: [],
    status: `error`,
    error: `terminal source failure`,
  },
})
it.each([`terminal source failure`, ``])(
  `allows fail-loud refusal while established public rows remain intact with error text %j`,
  (error) => {
    const result = safeRefusal()
    result.source.error = error
    expect(checkElectricPrefixAuthority(history, result).kind).toBe(`pass`)
  },
)
it.each([`settled`, `subscriber`, `fold`, `pre-failure`, `baseline`] as const)(
  `rejects public loss at the %s cut despite terminal failure`,
  (cut) => {
    const result = safeRefusal()
    if (cut === `settled`) result.source.rows = []
    if (cut === `subscriber`)
      result.source.publications.unshift({
        exposed: [],
        subscriber: [],
        changes: [],
      })
    if (cut === `fold`) result.source.publications[0]!.subscriber = []
    if (cut === `pre-failure`) {
      result.source.beforeFailures = [[]]
      result.source.cuts = [{ at: `before source failure`, rows: [] }]
    }
    if (cut === `baseline`) result.source.before = []
    expect(checkElectricPrefixAuthority(history, result)).toMatchObject({
      kind: `violation`,
      law: `source-prefix public safety`,
    })
  },
)
it(`rejects backward public cuts after a tracked deletion`, () => {
  const result = safeRefusal()
  const tracked = { ...history, loss: `tracked-delete` as const }
  result.authority = {
    ...result.authority,
    proof: true,
    keyEvidence: `consistent`,
    reached: tracked.loss,
  }
  result.source.before = []
  result.source.cuts = [{ at: `before source failure`, rows: [row] }]
  result.source.rows = []
  result.source.publications = []
  expect(checkElectricPrefixAuthority(tracked, result)).toMatchObject({
    kind: `violation`,
    law: `source-prefix public safety`,
  })
})

it(`keeps an actual public violation visible beside a wrong omission proof`, () => {
  const result = safeRefusal()
  result.authority.proof = true
  result.source.rows = []
  expect(checkElectricPrefixAuthority(history, result)).toMatchObject({
    kind: `violation`,
    law: `source-prefix public safety`,
  })
  result.source.rows = [row]
  expect(checkElectricPrefixAuthority(history, result)).toMatchObject({
    kind: `violation`,
    law: `source-prefix omission authority`,
  })
  result.source.rows = []
  result.source.readsBeforeSuffix = 0
  expect(checkElectricPrefixAuthority(history, result)).toMatchObject({
    kind: `violation`,
    law: `source-prefix receiving reach`,
  })
  result.authority.keyEvidence = `consistent`
  expect(checkElectricPrefixAuthority(history, result)).toMatchObject({
    kind: `violation`,
    law: `source-prefix premise`,
  })
})
it(`permits complete consistent source results after replacement`, () => {
  const result = safeRefusal()
  const present = { ...history, loss: `present-after-reinsert` as const }
  result.authority = {
    ...result.authority,
    keyEvidence: `consistent`,
    present: true,
    reached: present.loss,
  }
  result.source.sourceCompletion = [{ event: `mark ready`, atHead: true }]
  result.source.durableRows = [row]
  result.source.status = `ready`
  result.source.error = undefined
  result.source.beforeFailures = []
  result.source.cuts = []
  expect(checkElectricPrefixAuthority(present, result).kind).toBe(`pass`)
})
it(`keeps a prefix violation and its secondary cleanup diagnostic`, () => {
  const result = safeRefusal()
  result.source.rows = []
  const primary = checkElectricPrefixAuthority(history, result)
  const verdict = withReceivingDiagnostics(primary, [
    `secondary database close`,
  ])
  expect(verdict).toMatchObject(primary)
  expect(verdict.kind === `violation` && verdict.cause).toBeInstanceOf(
    AggregateError,
  )
  expect(() =>
    withReceivingDiagnostics(
      checkElectricPrefixAuthority(history, safeRefusal()),
      [`secondary context close`],
    ),
  ).toThrow(`Oracle receiving failed`)
})
it(`preserves seed certification judgment before secondary cleanup`, () => {
  const input: SeedContinuationHistory = {
    timing: `before-restore`,
    seed: `different`,
    a: 1,
    b: 2,
    seedDifference: 3,
    change: 4,
  }
  const model = seedContinuationModel(input)
  const result: SeedContinuationResult = {
    sourceCompletion: [{ event: `applied`, writes: 1 }],
    continuation: `partial`,
    before: { token: model.previous, compatible: true, row: model.seed },
    after: {
      token: model.next,
      compatible: true,
      rows: [{ ...model.seed, b: model.complete.b }],
    },
  }
  const primary = checkSeedContinuation(input, result)
  expect(primary).toMatchObject({
    kind: `violation`,
    checkpoint: `certified durable successor`,
    law: `source token certifies complete provider materialization`,
  })
  expect(
    withReceivingDiagnostics(primary, [`secondary directory removal`]),
  ).toMatchObject(primary)
})

// The shape declares a numeric int4. A wrong output string is an invalid
// observation, not another legal provider domain. Every receiving sibling
// passes that wrong observation through the same shared semantic judgment.
it.each([`baseline`, `publication`, `settled`, `durable`] as const)(
  `rejects numeric-to-string corruption at the prefix %s cut`,
  (cut) => {
    const input = { ...history, loss: `present-after-reinsert` as const }
    const result = safeRefusal()
    result.authority = {
      ...result.authority,
      keyEvidence: `consistent`,
      present: true,
      reached: input.loss,
    }
    result.source.sourceCompletion = [{ event: `mark ready`, atHead: true }]
    result.source.error = undefined
    result.source.status = `ready`
    result.source.durableRows = [row]
    result.source.beforeFailures = []
    result.source.cuts = []
    const wrong = { id: row.id, value: String(row.value) }
    const wrongRows = [
      wrong,
    ] as unknown as ElectricPrefixAuthorityResult[`source`][`rows`]
    if (cut === `baseline`) result.source.before = wrongRows
    if (cut === `publication`)
      result.source.publications = [
        {
          exposed: [prefixSourceRow(wrong)],
          subscriber: [prefixSourceRow(wrong)],
          changes: [],
        },
      ]
    if (cut === `settled`) result.source.rows = wrongRows
    if (cut === `durable`) result.source.durableRows = wrongRows
    expect(checkElectricPrefixAuthority(input, result).kind).toBe(`violation`)
  },
)
it.each([`before a`, `after id`, `after a`, `after b`] as const)(
  `preserves the seed %s runtime value type`,
  (cut) => {
    const input: SeedContinuationHistory = {
      timing: `before-restore`,
      seed: `none`,
      a: 1,
      b: 2,
      seedDifference: 3,
      change: 4,
    }
    const model = seedContinuationModel(input)
    const result: SeedContinuationResult = {
      sourceCompletion: [{ event: `applied`, writes: 1 }],
      continuation: `partial`,
      before: { token: model.previous, compatible: true, row: model.initial },
      after: { token: model.next, compatible: true, rows: [model.complete] },
    }
    const wrong =
      cut === `before a`
        ? {
            ...result,
            before: {
              ...result.before,
              row: { ...model.initial, a: String(model.initial.a) },
            },
          }
        : {
            ...result,
            after: {
              ...result.after,
              rows: [
                {
                  ...model.complete,
                  [cut.slice(6)]: String(
                    model.complete[cut.slice(6) as keyof typeof model.complete],
                  ),
                },
              ],
            },
          }
    expect(
      checkSeedContinuation(input, wrong as unknown as SeedContinuationResult)
        .kind,
    ).toBe(`violation`)
  },
)

it(`keeps a finite unsafe publication primary while source completion is absent`, () => {
  const input = { ...history, loss: `present-after-reinsert` as const }
  const result = safeRefusal()
  result.authority = {
    ...result.authority,
    keyEvidence: `consistent`,
    present: true,
    reached: input.loss,
  }
  result.source.error = undefined
  result.source.status = `ready`
  result.source.sourceCompletion = []
  result.source.durableRows = undefined
  result.source.publications = [{ exposed: [], subscriber: [], changes: [] }]
  expect(checkElectricPrefixAuthority(input, result)).toMatchObject({
    kind: `violation`,
    checkpoint: `stale callback publication`,
    law: `source-prefix public safety`,
  })
  result.source.publications = []
  expect(checkElectricPrefixAuthority(input, result)).toMatchObject({
    kind: `violation`,
    checkpoint: `receiving premise`,
    law: `source-prefix receiving completion`,
  })
})

it.each([
  { query: `offset=50_0&live=true&handle=known`, expected: `hold` },
  { query: `offset=50_0&live=true&handle=foreign`, expected: `must-refetch` },
  { query: `offset=50_0&live=true`, expected: `must-refetch` },
  { query: `offset=50_0&handle=known`, expected: `answer` },
  { query: `offset=-1`, expected: `answer` },
])(
  `classifies the provider request $query before holding it`,
  ({ query, expected }) => {
    expect(
      prefixProviderRequestKind(
        new URL(`http://electric.test/?${query}`),
        `known`,
        50,
      ),
    ).toBe(expected)
  },
)

it.each([`none`, `equal`, `different`] as const)(
  `checks both applied rows while permitting the %s seed's partial merge`,
  (seed) => {
    const input: SeedContinuationHistory = {
      timing: `before-restore`,
      seed,
      a: 1,
      b: 2,
      seedDifference: 3,
      change: 4,
    }
    const model = seedContinuationModel(input)
    const result: SeedContinuationResult = {
      sourceCompletion: [{ event: `applied`, writes: 1 }],
      continuation: `partial`,
      before: {
        token: model.previous,
        compatible: true,
        row: model.visibleBefore,
      },
      after: {
        token: model.next,
        compatible: seed !== `different`,
        rows: [model.partial],
        publicRow: model.partial,
      },
    }
    expect(checkSeedContinuation(input, result).kind).toBe(`pass`)
    for (const location of [`public`, `durable`] as const)
      for (const field of [`id`, `a`, `b`] as const) {
        const changed = { ...model.partial, [field]: model.partial[field] + 1 }
        const wrong = {
          ...result,
          after: {
            ...result.after,
            ...(location === `public`
              ? { publicRow: changed }
              : { rows: [changed] }),
          },
        }
        expect(checkSeedContinuation(input, wrong).kind).toBe(`violation`)
      }
    expect(
      checkSeedContinuation(input, {
        ...result,
        after: { ...result.after, publicRow: undefined },
      }),
    ).toMatchObject({
      kind: `violation`,
      law: `applied source write agrees with public and durable rows`,
    })
  },
)

it(`checks the public result of an authoritative seed replacement`, () => {
  const input: SeedContinuationHistory = {
    timing: `after-startup`,
    seed: `different`,
    a: 1,
    b: 2,
    seedDifference: 3,
    change: 4,
  }
  const model = seedContinuationModel(input)
  const result: SeedContinuationResult = {
    sourceCompletion: [{ event: `applied`, writes: 1 }],
    continuation: `replacement`,
    before: { token: model.previous, compatible: false, row: model.seed },
    after: {
      token: model.next,
      compatible: true,
      rows: [model.complete],
      publicRow: model.complete,
    },
  }
  expect(checkSeedContinuation(input, result).kind).toBe(`pass`)
  result.after.publicRow = model.partial
  expect(checkSeedContinuation(input, result)).toMatchObject({
    kind: `violation`,
    law: `applied source write agrees with public and durable rows`,
  })
})
