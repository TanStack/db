/**
 * This oracle owns an eager Query Collection's promise for a Query document it
 * shares with an on-demand peer, checked on its rows, status and health after
 * each delivery settles. It owns `src/query.ts#queryCollectionOptions`,
 * `src/query-sync.ts` and `src/query-extensions.ts#recordOrderedPage`.
 *
 * ```ts
 * queryClient.fetchQuery({ queryKey: sharedKey, queryFn }) // → the eager Collection shows the rows its select extracts, with no health problem or detached failure
 *                                                          // → the same, whether the peer's ordered request metadata is kept or omitted
 * ```
 *
 * A successful shared Query document must apply its eager selected rows without
 * a health problem or detached failure. Query's `select` extracts a Collection's
 * own row array; another Collection's ordered request metadata does not change
 * that projection. Authority: Query Collection guide, Complete Results, Row
 * Extraction and Extending Meta; architecture law16; eager conformance
 * READY/HEALTH/PUB/FID, including HEALTH-5. No zero-invalidation-report law is
 * asserted. The independent model/check remains in eager-live-source-oracle.ts.
 *
 * The grammar keeps every peer order numeric and every eager `value` BigInt.
 * One raw document contains both complete arrays. Actual requestSnapshot
 * acquires the numeric peer before external fetchQuery preserves or omits its
 * immutable metadata for the eager receiver. Ordinary and real Node SQLite
 * paths share the same eager model, publications and settled comparisons.
 * Generated values, keys, addition constants, directions and later complete
 * snapshots surround this boundary. No provider failure, hold, browser or
 * follower-tab claim is made; SQLite is a receiving path, not a new durability
 * model. Two to four rows ensure the foreign expression is meaningful.
 */
import fc from 'fast-check'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import {
  checkEagerLiveSourceObservations,
  eagerLiveSourceOracleDriver,
} from '../../db-adapter-conformance/tests/eager-live-source-property-oracle'
import {
  createSharedEagerProjectionFixture,
  sharedEagerProjectionSnapshots,
} from './shared-eager-query-projection-driver'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'
import type {
  SharedEagerProjectionHistory as History,
  ProjectionFault,
} from './shared-eager-query-projection-driver'

const arbitrary: fc.Arbitrary<History> = fc.record({
  storage: fc.constantFrom('ordinary' as const, 'sqlite' as const),
  metadata: fc.constantFrom('preserved' as const, 'omitted' as const),
  firstId: fc.integer({ min: -20, max: 20 }),
  values: fc.array(fc.integer({ min: -30, max: 30 }), {
    minLength: 2,
    maxLength: 4,
  }),
  addend: fc.integer({ min: 1, max: 5 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  shifts: fc.array(fc.integer({ min: -10, max: 10 }), {
    minLength: 1,
    maxLength: 3,
  }),
})
const routes = (['ordinary', 'sqlite'] as const).flatMap((storage) =>
  (['preserved', 'omitted'] as const).map((metadata) => ({
    storage,
    metadata,
  })),
)
const routeState = (h: Pick<History, 'storage' | 'metadata'>) =>
  `${h.storage} eager projection with ${h.metadata} peer metadata`
const states = routes.map(routeState)
const required = new WeakMap<History, ReadonlyArray<string>>()
const constructionName = (
  route: Pick<History, 'storage' | 'metadata'>,
  copy: number,
) => `${routeState(route)} construction ${copy}`

// Three fresh randomized constructions per receiving route enforce minimum3
// in both campaigns. The WeakMap also checks constructed outputs drawn during
// generated runs, whose enters association the pinned runner does not retain.
const constructed = routes.flatMap((route) =>
  Array.from({ length: 3 }, (_, copy) => ({
    name: constructionName(route, copy),
    enters: [routeState(route)],
    build(h: History): History {
      const built = {
        ...h,
        ...route,
        values: [...h.values],
        shifts: [...h.shifts],
      }
      required.set(built, [routeState(route)])
      return built
    },
  })),
)
let sequence = 0
async function receive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
  fault: ProjectionFault = 'none',
) {
  const fixture = await createSharedEagerProjectionFixture(
    h,
    `shared-eager-projection-${sequence++}`,
    (state) => observe('reach', state),
    fault,
  )
  // This bridge forwards only named ConformanceViolation verdicts from the
  // shared independent eager judgment. Setup/runtime errors stay exceptions;
  // original errors and secondary cleanup diagnostics remain attached.
  await eagerLiveSourceOracleDriver({
    adapter: `Query shared eager projection ${h.storage}/${h.metadata}`,
    capabilities: new Set(['complete-snapshot']),
    changeCommits: 'per-batch',
    valueKinds: ['bigint'],
    create: () => fixture,
  })(sharedEagerProjectionSnapshots(h), (checkpoint, value) => {
    // Generic eager lifecycle reach belongs to that owner. This receiving
    // extension declares only its four actual shared-document paths.
    if (checkpoint !== 'reach') observe(checkpoint, value)
  })
}
function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  obligations: ReadonlyArray<string>,
): Verdict {
  const product = checkEagerLiveSourceObservations(
    sharedEagerProjectionSnapshots(h),
    observations,
    [],
  )
  if (product.kind === 'violation') return product
  const reached = new Set(
    observations
      .filter(({ checkpoint }) => checkpoint === 'reach')
      .map(({ value }) => value),
  )
  const missing = obligations.filter((state) => !reached.has(state))
  return missing.length
    ? {
        kind: 'violation',
        law: 'constructed reach',
        checkpoint: 'shared eager receiving paths',
        difference: `The construction missed ${missing.join(', ')}`,
      }
    : product
}

export function registerSharedEagerProjectionHistories() {
  oracleProperty({
    id: 'query-db.refetch-shared-eager-projection',
    law: {
      statement:
        'A complete shared Query document applies its selected eager rows without a health problem or detached failure, independently of numeric peer request metadata.',
      authority:
        'Query Collection guide: complete Query results, select row extraction and request-scoped meta; ARCHITECTURE law16; shared eager conformance READY/HEALTH/PUB/FID, including HEALTH-5.',
      limits:
        'One Node runtime; complete documents with two to four keyed rows, numeric on-demand peer and BigInt eager extraction, preserved/omitted metadata, ordinary and real SQLite persistence, successful deliveries only. No report-count, provider failure, hold, browser, follower or new durable-state law.',
    },
    owns: [
      'src/query.ts#queryCollectionOptions',
      'src/query-sync.ts',
      'src/query-extensions.ts#recordOrderedPage',
    ],
    histories: {
      arbitrary,
      runs: 40,
      fixedSeeds: [20261201],
      states,
      constructed,
      fixed: [
        {
          name: 'numeric peer metadata does not evaluate against eager BigInt rows',
          history: {
            storage: 'sqlite' as const,
            metadata: 'preserved' as const,
            firstId: 1,
            values: [0, 10],
            addend: 1,
            direction: 'asc' as const,
            shifts: [0, -5],
          },
        },
      ],
    },
    // The only local model is the construction's promised receiving path.
    // Product expectations stay in the shared eager model and comparison.
    model: (h) => required.get(h) ?? [],
    driver: (h, observe) => receive(h, observe),
    check,
    calibrations: [
      ...constructed.map((construction) => ({
        name: `rejects missing generated ${construction.name}`,
        law: 'constructed reach',
        history: { constructed: construction.name },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== 'reach' ||
              !construction.enters.includes(String(value)),
          ),
      })),
      {
        name: 'rejects losing the eager BigInt value type',
        law: 'FID-1 (values)',
        history: { constructed: constructionName(routes[2]!, 0) },
        driver: (h, observe) => receive(h, observe, 'number-projection'),
      },
      {
        name: 'rejects a detached diagnostic with otherwise correct rows',
        law: 'HEALTH-5',
        history: { constructed: constructionName(routes[2]!, 0) },
        driver: (h, observe) => receive(h, observe, 'detached-warning'),
      },
    ],
    timeout: 120_000,
  })
}
