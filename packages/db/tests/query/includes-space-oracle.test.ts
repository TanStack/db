import { describe } from 'vitest'
import { oracleProperty } from '../oracle-config.js'
import { differs, pass } from '../oracle-property.js'
import { countEntries, withSpaceFixture } from './includes-space-helpers.js'
import type { AdapterState } from './includes-space-helpers.js'

/**
 * # Does nested Collection materialization retain only reachable facades?
 *
 * The nested-materialization contract in ARCHITECTURE.md gives one Collection
 * facade to each active bucket and releases retired buckets. Its space law
 * bounds retained facades by reachable relationships. A facade must not be
 * created per leaf or retained for a retired bucket at initial publication.
 * Initial publication also exposes every root and its nested rows under the
 * correct parent. Counts alone cannot distinguish building the facades from
 * publishing the rows that reference them.
 *
 * The default fixture has two branches per root, five twigs per branch, and
 * ten leaves per twig. Facades exist for the root-to-branch, branch-to-twig, and
 * twig-to-leaf buckets. The expected count is therefore `roots + branches +
 * twigs`. Changing leaf count from zero to one to ten changes public row
 * volume while keeping those relationship buckets and their facade count.
 *
 * Facade-map inspection is a test diagnostic, not a runtime API. The count is a
 * bounded space invariant for this fixed topology, not a general heap measure.
 * It does not measure retained D2 rows, demand, or route churn.
 */

type History = { rootCount: number; leafCount: number }

// A path identifies one projected row and its ancestors. Enumerate the
// authored tree independently of the source Collections and include joins.
function modelInitialPublication({ rootCount, leafCount }: History) {
  const paths: Array<string> = []
  for (let root = 0; root < rootCount; root++) {
    const rootPath = `root-${root}`
    paths.push(rootPath)
    for (let branch = 0; branch < 2; branch++) {
      const branchPath = `${rootPath}/branch-${root}-${branch}`
      paths.push(branchPath)
      for (let twig = 0; twig < 5; twig++) {
        const twigPath = `${branchPath}/twig-${root}-${branch}-${twig}`
        paths.push(twigPath)
        for (let leaf = 0; leaf < leafCount; leaf++)
          paths.push(`${twigPath}/leaf-${root}-${branch}-${twig}-${leaf}`)
      }
    }
  }
  // Each root, branch, and twig owns one bucket. Leaves add public rows.
  const facadeCount = rootCount + rootCount * 2 + rootCount * 2 * 5
  return {
    publication: { status: `ready`, preload: undefined, paths: paths.sort() },
    retained: {
      created: facadeCount,
      collections: facadeCount,
      active: facadeCount,
      retired: 0,
    },
  }
}

const publicationCut = `initial nested facade publication`
const retentionCut = `constructed and retained facades`

// Successful preload owes the entire public tree. Read each facade the root
// exposes before consulting the separate diagnostic counts. Sort the paths
// since this query does not specify an order.
function driveInitialPublication(
  { rootCount, leafCount }: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  return withSpaceFixture(
    rootCount,
    async (fixture, entries) => {
      const preload = await fixture.live.preload().catch((error: unknown) => {
        observe(publicationCut, {
          status: fixture.live.status,
          preload: `rejected`,
        })
        throw error
      })
      const paths: Array<string> = []
      for (const root of fixture.live.toArray) {
        paths.push(root.id)
        for (const branch of root.branches.toArray) {
          const branchPath = `${root.id}/${branch.id}`
          paths.push(branchPath)
          for (const twig of branch.twigs.toArray) {
            const twigPath = `${branchPath}/${twig.id}`
            paths.push(twigPath)
            for (const leaf of twig.leaves.toArray)
              paths.push(`${twigPath}/${leaf.id}`)
          }
        }
      }
      observe(publicationCut, {
        status: fixture.live.status,
        preload,
        paths: paths.sort(),
      })

      const adapters = new Set(entries.mock.contexts as Array<AdapterState>)
      const created = new Set(
        entries.mock.results
          .filter((result) => result.type === `return`)
          .map((result) => result.value),
      )
      observe(retentionCut, {
        created: created.size,
        collections: new Set([...created].map((entry) => entry.collection))
          .size,
        active: [...adapters].reduce(
          (total, adapter) => total + countEntries(adapter.entries),
          0,
        ),
        retired: [...adapters].reduce(
          (total, adapter) => total + countEntries(adapter.retiredEntries),
          0,
        ),
      })
    },
    leafCount,
  )
}

const reachableFacadesLaw = `Initial nested Collection publication exposes all projected rows and constructs and retains exactly one facade per reachable bucket, independent of leaf volume.`
const missingRows = `the public tree differs from the authored rows`
const populatedCase = `constructs exactly one facade per reachable bucket for 1 roots`

describe(`nested Collection materialization space oracle`, () => {
  oracleProperty({
    id: `includes-space.reachable-facades`,
    law: {
      statement: reachableFacadesLaw,
      authority: `Nested materialization, Coherent publication, and Space (law 13) in packages/db/src/query/live/ARCHITECTURE.md.`,
      limits: `Initial publication of zero, one, or twenty roots with two branches and five twigs per branch. The one-root histories vary leaves per twig across zero, one, and ten. The retention diagnostic counts facade entries and instances.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/bucket-facade-adapter.ts`,
    ],
    histories: [
      { rootCount: 0, leafCount: 10 },
      { rootCount: 1, leafCount: 10 },
      { rootCount: 20, leafCount: 10 },
      { rootCount: 1, leafCount: 0 },
      { rootCount: 1, leafCount: 1 },
    ],
    label: ({ rootCount, leafCount }) =>
      leafCount === 10
        ? `constructs exactly one facade per reachable bucket for ${rootCount} roots`
        : `publishes the complete tree with ${leafCount} leaves per twig`,
    model: modelInitialPublication,
    driver: driveInitialPublication,
    check: (_plan, trace, expected) => {
      const at = (cut: string) =>
        trace.find(({ checkpoint }) => checkpoint === cut)?.value
      return (
        differs(
          publicationCut,
          reachableFacadesLaw,
          at(publicationCut),
          expected.publication,
          missingRows,
        ) ??
        differs(
          retentionCut,
          reachableFacadesLaw,
          at(retentionCut),
          expected.retained,
        ) ??
        pass
      )
    },
    calibrations: ([`omit every root`, `omit one nested leaf`] as const).map(
      (name) => ({
        name,
        law: reachableFacadesLaw,
        difference: missingRows,
        history: { enumerated: populatedCase },
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== publicationCut) return entry
            const publication = entry.value as ReturnType<
              typeof modelInitialPublication
            >['publication']
            const paths =
              name === `omit every root`
                ? []
                : publication.paths.filter(
                    (path) => !path.endsWith(`/leaf-0-0-0-0`),
                  )
            return { ...entry, value: { ...publication, paths } }
          }),
      }),
    ),
  })
})
