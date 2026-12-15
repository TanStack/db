import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { oracleProperty, pass, violation } from './oracle-property.js'
import { oracleReplayManifest } from './oracle-replay-manifest.js'
import type { Observation, Verdict } from './oracle-property.js'

/**
 * This oracle owns the routes of the named replay manifest. A manifest entry
 * names the property that a replay runs, the owner file that can run it, and
 * the source module that names the property. For each property, the owner is
 * the file a replay must execute, and the source module must name it, so the
 * replay keeps the originating production path (ORC-007). The promise is owed
 * when the manifest is read, at each entry that names a file.
 *
 * The contract at a glance:
 *
 * ```ts
 * manifest['framework.react.window-history'].file // → packages/react-db/tests/conformance-oracle.test.tsx
 * manifest['framework.solid.binding-retention.release'].source // → packages/db/tests/conformance/binding-retention-oracle.ts
 * manifest['svelte.result-consumer-history.list.callback'].source // → its loop names `list` and `callback`
 * ```
 *
 * The hook is a framework property. Its id names a driver, but the id alone does
 * not show which scheduler runs it: `framework.react.window-history` routed to
 * the Solid owner file is a well-formed entry that registers a window-history
 * family in the wrong framework. The scheduler under test is the owner's driver,
 * so the owner file must be the one the driver row names, and that owner must
 * register the family and name the driver.
 *
 * Three parts make the route. The manifest entry holds `file`, `source`, and
 * `status`. The owner file registers each family through a call such as
 * `registerWindowHistoryOracle(`. The source module holds the property template,
 * such as `windowHistoryProperty(driver, `window-history`)`, and the driver
 * module declares the driver's `name`. Coordinates in the property id (a mode,
 * an input, a runtime) must come from the finite set that the loop names.
 *
 * The laws are that each route's fixed owner file is the one that owns it
 * (`route.fixed-owner-file`); that each owner registers its family
 * (`route.owner-registers-family`); that each driver's name is in its driver
 * module (`route.driver-name`); that each source names its family or its
 * literal property (`route.source-names-family`, `route.source-names-property`,
 * `route.source-shape`); that every coordinate stays in its finite set
 * (`route.coordinates-in-allowed-sets`); that each originating-driver product
 * is a present assertion (`route.product-present`); that every named file exists
 * (`route.files-exist`); and that every framework property belongs to a family row
 * (`route.known-family`).
 *
 * The model is an expectation table: a driver-to-owner table, family rows for
 * the framework properties, and one rule per property shape. The driver reads the manifest and the files
 * and records what each file contains. The check tests each recorded text
 * against the model's required probes. Limits: presence checks only. A route
 * that names the right text can still run the wrong code, and the replay
 * process is checked by the replay guard tests, not here. The routes that
 * the manifest does not name are outside this oracle. A new framework family
 * adds one row to `familyRows`, and a new driver adds one row to `driverRows`.
 */

// Histories: each manifest entry that names a file, then each originating-driver
// product (the driver and family pairs that the removed unit test enumerated).
interface RouteHistory {
  property: string
  origin: `manifest` | `framework-product`
}

type Probe =
  | { includes: string }
  | { pattern: RegExp }
  | { quoted: string }
  | { anyOf: ReadonlyArray<Probe> }
  | { allOf: ReadonlyArray<Probe> }

interface Requirement {
  law: string
  in: `owner` | `source` | `driver`
  probe: Probe
}

interface Coordinate {
  law: string
  name: string
  read: (property: string) => string | undefined
  accepts: (value: string | undefined) => boolean
}

interface Expectation {
  // A framework property that no family row names.
  unknown?: string
  // The originating-driver table: the entry exists, with this status and source.
  product?: { source: string; status: string }
  fixedFile?: string
  requiresDriverModule?: boolean
  coordinates: ReadonlyArray<Coordinate>
  texts: ReadonlyArray<Requirement>
}

interface EntryFacts {
  found: boolean
  property: string
  file?: string
  source?: string
  status?: string
  testNamePattern?: string
}

interface TextFacts {
  owner?: string
  source?: string
  drivers: ReadonlyArray<string>
}

// The driver table: the owner file that runs each driver, and the text that
// its driver module (or the owner file) must declare as the driver's `name`.
interface DriverRow {
  owner: string
  names: ReadonlyArray<string>
}

const repositoryDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  `../../..`,
)

const react = `react-db/tests/conformance-oracle.test.tsx`
const reactLoopNames = [
  `for (const suspense of [false, true])`,
  `for (const client of [false, true])`,
  'name: `react${suspense ? ` Suspense` : ``}${client ? ` (DbClient)` : ``}`',
]

const driverRows = new Map<string, DriverRow>([
  [`react`, { owner: react, names: [`name: \`react\``] }],
  [
    `react-dependency-list`,
    { owner: react, names: [`name: \`react (dependency list)\``] },
  ],
  [`react-DbClient`, { owner: react, names: reactLoopNames }],
  [`react-Suspense`, { owner: react, names: reactLoopNames }],
  [`react-Suspense-DbClient`, { owner: react, names: reactLoopNames }],
  [
    `preact`,
    {
      owner: `preact-db/tests/conformance-oracle.test.ts`,
      names: [`name: \`preact\``],
    },
  ],
  [
    `vue`,
    {
      owner: `vue-db/tests/conformance-oracle.test.ts`,
      names: [`name: \`vue\``],
    },
  ],
  [
    `solid`,
    {
      owner: `solid-db/tests/conformance-oracle.test.tsx`,
      names: [`name: \`solid\``],
    },
  ],
  [
    `angular`,
    {
      owner: `angular-db/tests/conformance-oracle.test.ts`,
      names: [`name: \`angular\``],
    },
  ],
  [
    `svelte`,
    {
      owner: `svelte-db/tests/conformance-oracle.svelte.test.ts`,
      names: [`name: \`svelte\``],
    },
  ],
  [
    `svelte-DbClient`,
    {
      owner: `svelte-db/tests/conformance-oracle.svelte.test.ts`,
      names: [`name: \`svelte (DbClient)\``],
    },
  ],
])

const allDrivers = [...driverRows.keys()]
const windowDrivers = allDrivers
const immutableDrivers = [
  `react`,
  `react-dependency-list`,
  `react-DbClient`,
  `react-Suspense`,
  `react-Suspense-DbClient`,
  `preact`,
  `svelte-DbClient`,
]
const resultShapeDrivers = [
  `react`,
  `react-dependency-list`,
  `preact`,
  `vue`,
  `solid`,
  `angular`,
  `svelte`,
]
// The six hooks that register the binding retention, pooling and status
// families.
const hookDrivers = [`react`, `preact`, `vue`, `solid`, `angular`, `svelte`]
const keyedDrivers = [
  `react`,
  `react-dependency-list`,
  `react-DbClient`,
  `preact`,
  `svelte-DbClient`,
]

// The family rows. `product` marks the families that the originating-driver
// table lists; a row without it still has its owner and source rules.
interface FamilyRow {
  family: string
  drivers: ReadonlyArray<string>
  laws?: ReadonlyArray<string>
  module: string
  registration: string
  needle: (family: string) => string
  product: boolean
}

const windowNeedle = (family: string) =>
  `windowHistoryProperty(driver, \`${family}\`)`
const windowModule = `window-history-oracle`
const windowRegistration = `registerWindowHistoryOracle(`

const familyRows: ReadonlyArray<FamilyRow> = [
  {
    family: `window-history`,
    drivers: windowDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  {
    family: `pending-window-history`,
    drivers: windowDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  {
    family: `publication-window-history`,
    drivers: windowDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  {
    family: `peer-window-history`,
    drivers: windowDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  {
    family: `immutable-key-history`,
    drivers: immutableDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  {
    family: `keyed-admission`,
    drivers: keyedDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: true,
  },
  // A fixed-seed window campaign: its owner and source rules hold, but the
  // originating-driver table never listed it.
  {
    family: `window-history-fixed`,
    drivers: windowDrivers,
    module: windowModule,
    registration: windowRegistration,
    needle: windowNeedle,
    product: false,
  },
  {
    family: `result-shape`,
    drivers: resultShapeDrivers,
    module: `result-shape-oracle`,
    registration: `registerResultShapeOracle(`,
    needle: () => `framework.\${id}.result-shape`,
    product: true,
  },
  {
    family: `binding-retention`,
    drivers: hookDrivers,
    laws: [
      `retention-policy`,
      `release`,
      `retirement`,
      `no-publication-after-unmount`,
    ],
    module: `binding-retention-oracle`,
    registration: `registerBindingRetentionOracle(`,
    needle: () => `framework.\${id}.binding-retention.`,
    product: true,
  },
  {
    family: `pooling`,
    drivers: hookDrivers,
    laws: [
      `pool-sharing`,
      `pooled-rows`,
      `group-switch`,
      `pool-option-boundary`,
    ],
    module: `pooling-oracle`,
    registration: `registerPoolingOracle(`,
    needle: () => `framework.\${id}.pooling.`,
    product: true,
  },
  {
    family: `status`,
    drivers: hookDrivers,
    laws: [`lifecycle`, `flags`, `rows`, `health`],
    module: `status-oracle`,
    registration: `registerStatusOracle(`,
    needle: () => `framework.\${id}.status.`,
    product: true,
  },
]

// Every originating-driver product: the driver and family pairs that the
// removed it.each enumerated, with each family that has laws expanded to them.
const frameworkProducts: ReadonlyArray<string> = familyRows
  .filter((row) => row.product)
  .flatMap((row) =>
    row.drivers.flatMap((driver) =>
      row.laws === undefined
        ? [`framework.${driver}.${row.family}`]
        : row.laws.map((law) => `framework.${driver}.${row.family}.${law}`),
    ),
  )

function frameworkRoute(property: string): {
  driver: string
  family: string
  law: string | undefined
} {
  const [, driver = ``, ...rest] = property.split(`.`)
  const tail = rest.join(`.`)
  // A family with laws (binding retention, pooling, status) puts the law after its
  // name; any other family is the whole tail.
  const lawFamily = familyRows.find(
    (row) => row.laws !== undefined && tail.startsWith(`${row.family}.`),
  )
  return lawFamily === undefined
    ? { driver, family: tail, law: undefined }
    : {
        driver,
        family: lawFamily.family,
        law: tail.slice(lawFamily.family.length + 1),
      }
}

// A driver module that the owner directory names: the owner file registers
// the family, and the sibling conformance driver declares the driver's name.
function driverModuleTexts(file: string): Array<string> {
  let names: Array<string>
  try {
    names = readdirSync(join(repositoryDirectory, dirname(file)))
  } catch {
    return []
  }
  return names
    .filter((name) => name.startsWith(`conformance-driver.`))
    .filter((name) => /\.tsx?$/.test(name))
    .sort()
    .map((name) => readText(join(dirname(file), name)) ?? ``)
}

const textCache = new Map<string, string | undefined>()
function readText(path: string): string | undefined {
  if (!textCache.has(path)) {
    let text: string | undefined
    try {
      text = readFileSync(join(repositoryDirectory, path), `utf8`)
    } catch {
      text = undefined
    }
    textCache.set(path, text)
  }
  return textCache.get(path)
}

// Each text is judged on the file it names. A probe is a substring, a
// pattern, a quoted literal, or a composition of those.
function holds(probe: Probe, text: string): boolean {
  if (`includes` in probe) return text.includes(probe.includes)
  if (`pattern` in probe) return probe.pattern.test(text)
  if (`quoted` in probe)
    return [`\``, `'`, `"`].some((quote) =>
      text.includes(`${quote}${probe.quoted}${quote}`),
    )
  if (`anyOf` in probe) return probe.anyOf.some((inner) => holds(inner, text))
  return probe.allOf.every((inner) => holds(inner, text))
}

function describe(probe: Probe): string {
  if (`includes` in probe) return `\`${probe.includes}\``
  if (`pattern` in probe) return String(probe.pattern)
  if (`quoted` in probe) return `the quoted property ${probe.quoted}`
  if (`anyOf` in probe) return probe.anyOf.map(describe).join(` or `)
  return probe.allOf.map(describe).join(` and `)
}

const includes = (text: string): Probe => ({ includes: text })
const quoted = (text: string): Probe => ({ quoted: text })
const sourceText = (law: string, probe: Probe): Requirement => ({
  law,
  in: `source`,
  probe,
})
const ownerText = (law: string, probe: Probe): Requirement => ({
  law,
  in: `owner`,
  probe,
})
const driverText = (law: string, probe: Probe): Requirement => ({
  law,
  in: `driver`,
  probe,
})

const lawFixedFile = `route.fixed-owner-file`
const lawRegistration = `route.owner-registers-family`
const lawDriverName = `route.driver-name`
const lawFamilySource = `route.source-names-family`
const lawPropertySource = `route.source-names-property`
const lawSourceShape = `route.source-shape`
const lawCoordinates = `route.coordinates-in-allowed-sets`
const lawProduct = `route.product-present`
const lawFiles = `route.files-exist`
const lawKnownFamily = `route.known-family`

function coordinate(
  law: string,
  name: string,
  read: (property: string) => string | undefined,
  allowed: ReadonlyArray<string>,
): Coordinate {
  return {
    law,
    name,
    read,
    accepts: (value) => value !== undefined && allowed.includes(value),
  }
}

const splitAt = (index: number) => (property: string) =>
  property.split(`.`)[index]

function paginationAdmission(property: string): {
  field: string | undefined
  path: string | undefined
  admission: string | undefined
} {
  const field = property.split(`.`)[1]?.split(`-`)[0]
  const suffix = property.slice(`pagination.${field}-admission-`.length)
  const separator = suffix.lastIndexOf(`-`)
  return {
    field,
    path: suffix.slice(0, separator),
    admission: suffix.slice(separator + 1),
  }
}

// One rule per property shape, in the order the removed test checked them:
// the first rule that selects a property judges it.
interface Rule {
  select: (property: string) => boolean
  expect: (history: RouteHistory) => Expectation
}

const emptyExpectation: Expectation = { coordinates: [], texts: [] }

const includesPublicationProperty = (property: string) =>
  property.startsWith(`includes-publication.`) &&
  property.split(`.`).length === 4

const includesMatrixFamilies: ReadonlyArray<readonly [string, string]> = [
  [`independent-`, `includes.matrix.independent-\${shape}`],
  [`destination-`, `includes.matrix.destination-\${history}`],
  [
    `retired-route-`,
    `includes.matrix.retired-route-\${depth}-\${sourceBranch}`,
  ],
  [
    `intra-batch-route-`,
    `includes.matrix.intra-batch-route-\${depth}-\${sourceBranch}`,
  ],
  [
    `moved-child-`,
    `includes.matrix.moved-child-\${depth}-\${targetLevel}-\${sourceBranch}`,
  ],
  [`batch-`, `includes.matrix.batch-\${publicId}-\${route}-\${ancestorUpdate}`],
  [`full-row-`, `includes.matrix.full-row-\${depth}`],
  [
    `visible-`,
    `includes.matrix.visible-\${depth}-\${transition}-\${targetLevel}`,
  ],
  [
    `transition-`,
    `includes.matrix.transition-\${depth}-\${firstTransition}-\${secondTransition}-\${sourceBranch}`,
  ],
]

const flatMaterialization = `includes.matrix.flat-materialization`

const eagerPrefix = `adapter-conformance.eager-live-source.`
const convexClients = [`javascript`, `react`, `wrapped`]

const routeRules: ReadonlyArray<Rule> = [
  {
    // includes-publication.<law>.<q1>.<q2> names its law template and both cells.
    select: includesPublicationProperty,
    expect: ({ property }) => {
      const [prefix = ``, law = ``, q1 = ``, q2 = ``] = property.split(`.`)
      return {
        ...emptyExpectation,
        texts: [
          sourceText(
            lawSourceShape,
            includes(`${prefix}.${law}.\${q1Shape}.\${q2Shape}`),
          ),
          sourceText(lawSourceShape, includes(`\`${q1}\``)),
          sourceText(lawSourceShape, includes(`\`${q2}\``)),
        ],
      }
    },
  },
  {
    // includes.matrix.<family>-…: a computed family names its template; any
    // other matrix property must be the flat materialization.
    select: (property) => property.startsWith(`includes.matrix.`),
    expect: ({ property }) => {
      const family = includesMatrixFamilies.find(([prefix]) =>
        property.startsWith(`includes.matrix.${prefix}`),
      )
      if (family === undefined && property !== flatMaterialization)
        return { ...emptyExpectation, unknown: `includes.matrix` }
      return {
        ...emptyExpectation,
        texts: [
          sourceText(
            lawSourceShape,
            includes(family?.[1] ?? flatMaterialization),
          ),
        ],
      }
    },
  },
  {
    // A framework property: the originating-driver owner, its registration,
    // its driver name, and its family's source needle.
    select: (property) => property.startsWith(`framework.`),
    expect: (history) => {
      const route = frameworkRoute(history.property)
      // A property of a family with laws names one of the row's laws; any other
      // family takes no law suffix.
      const row = familyRows.find(
        (candidate) =>
          candidate.family === route.family &&
          (candidate.laws === undefined
            ? route.law === undefined
            : route.law !== undefined && candidate.laws.includes(route.law)),
      )
      const driver = driverRows.get(route.driver)
      if (row === undefined || driver === undefined)
        return { ...emptyExpectation, unknown: `framework family or driver` }
      const registrationTexts: Array<Requirement> = [
        ...driver.names.map((name) =>
          driverText(lawDriverName, includes(name)),
        ),
        ownerText(lawRegistration, includes(row.registration)),
        sourceText(lawFamilySource, includes(row.needle(route.family))),
      ]
      return {
        fixedFile: `packages/${driver.owner}`,
        product:
          history.origin === `framework-product` && row.product
            ? {
                source: `packages/db/tests/conformance/${row.module}.ts`,
                status: `assertion`,
              }
            : undefined,
        requiresDriverModule: true,
        coordinates: [],
        texts: registrationTexts,
      }
    },
  },
  {
    // The trailbase chromium receiver, a fixed file that names its property.
    select: (property) =>
      property === `adapter-conformance.eager-live-source.trailbase.chromium`,
    expect: ({ property }) => ({
      ...emptyExpectation,
      fixedFile: `packages/browser-db-sqlite-persistence/tests/trailbase-eager-live-source-oracle.test.ts`,
      texts: [
        sourceText(
          lawPropertySource,
          includes(`const property = \`${property}\``),
        ),
        sourceText(lawSourceShape, {
          pattern: /registerTrailBaseEager\(\s*\{\s*property,/u,
        }),
      ],
    }),
  },
  {
    // The electric chromium receivers name the property in their registration.
    select: (property) =>
      property === `adapter-conformance.eager-live-source.electric.chromium` ||
      property ===
        `adapter-conformance.eager-live-source.electric.no-on-error.chromium`,
    expect: ({ property }) => ({
      ...emptyExpectation,
      fixedFile: `packages/electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
      texts: [
        sourceText(lawPropertySource, includes(`property: \`${property}\``)),
      ],
    }),
  },
  {
    // The powersync-direct chromium receiver registers the exact id.
    select: (property) =>
      property ===
      `adapter-conformance.eager-live-source.powersync-direct.chromium`,
    expect: () => ({
      ...emptyExpectation,
      fixedFile: `packages/browser-db-sqlite-persistence/e2e/powersync-direct-eager-source-oracle.browser.test.ts`,
      texts: [
        sourceText(lawSourceShape, {
          pattern:
            /registerDirectEagerSource\(\s*`adapter-conformance\.eager-live-source\.powersync-direct\.chromium`/u,
        }),
      ],
    }),
  },
  {
    // The neon-sdk receivers: a chromium receiver and a property suite.
    select: (property) =>
      property.startsWith(`adapter-conformance.eager-live-source.neon-sdk`),
    expect: ({ property }) => ({
      ...emptyExpectation,
      fixedFile: property.endsWith(`.chromium`)
        ? `packages/db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`
        : `packages/db-adapter-conformance/tests/neon-sdk-oracle.property.test.ts`,
      texts: [sourceText(lawPropertySource, includes(`\`${property}\``))],
    }),
  },
  {
    // The generic eager receivers: a driver, an optional ablation, or one variant.
    select: (property) => property.startsWith(eagerPrefix),
    expect: ({ property }) => {
      const [driver = ``, ...variant] = property
        .slice(eagerPrefix.length)
        .split(`.`)
      const coordinates: Array<Coordinate> = []
      const texts: Array<Requirement> = [
        sourceText(lawSourceShape, includes(`\`${eagerPrefix}${driver}\``)),
      ]
      if (variant[0] === `ablation`) {
        const [name, state] = variant.slice(1)
        coordinates.push(
          coordinate(lawCoordinates, `driver`, splitAt(2), [`reference`]),
        )
        texts.push(
          sourceText(
            lawSourceShape,
            includes('id: `${property}.ablation.${name}`'),
          ),
          sourceText(lawSourceShape, includes(`\`${name}\``)),
        )
        if (state !== undefined)
          texts.push(
            sourceText(lawSourceShape, includes(`\`${state}\``)),
            sourceText(
              lawSourceShape,
              includes('registerAblation(`${kind}.${lost}`, lost,'),
            ),
          )
      } else if (variant.length > 0) {
        const [first = ``] = variant
        coordinates.push(
          coordinate(
            lawCoordinates,
            `variant length`,
            // Segments: adapter-conformance, eager-live-source, driver, variant…
            (value) => String(value.split(`.`).length - 3),
            [`1`],
          ),
        )
        const direct = includes(`id: \`\${property}.${first}\``)
        texts.push(
          sourceText(
            lawSourceShape,
            driver === `convex`
              ? {
                  anyOf: [
                    direct,
                    {
                      allOf: [
                        includes('id: `${property}.${client}`'),
                        includes(`\`${first}\``),
                      ],
                    },
                  ],
                }
              : direct,
          ),
        )
      }
      return { ...emptyExpectation, coordinates, texts }
    },
  },
  {
    // The convex snapshot and lifecycle receivers loop over the SDK clients.
    select: (property) =>
      /^adapter\.convex\.(eager-lifecycle|eager-reload|eager-gate|initial-receipt)\.(javascript|react|wrapped)$/.test(
        property,
      ) ||
      /^convex\.snapshot-projection\.(javascript|react|wrapped)$/.test(
        property,
      ),
    expect: ({ property }) => {
      const client = property.split(`.`).at(-1) ?? ``
      const prefix = property.slice(0, -client.length)
      const coordinateName = property.includes(`.eager-gate.`)
        ? `kind`
        : `client`
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(
            lawCoordinates,
            coordinateName,
            (value) => value.split(`.`).at(-1),
            convexClients,
          ),
        ],
        texts: [
          sourceText(
            lawSourceShape,
            includes(`\`${prefix}\${${coordinateName}}\``),
          ),
          sourceText(
            lawSourceShape,
            includes(
              `for (const ${coordinateName} of [\`javascript\`, \`react\`, \`wrapped\`] as const)`,
            ),
          ),
        ],
      }
    },
  },
  {
    // electric.sdk-resume-checkpoint.<tagged>.<consumer>.<emptySecond>.<delivery>
    select: (property) =>
      property.startsWith(`electric.sdk-resume-checkpoint.`),
    expect: () => ({
      ...emptyExpectation,
      coordinates: [
        coordinate(
          lawCoordinates,
          `arity`,
          (value) => String(value.split(`.`).length),
          ['6'],
        ),
        coordinate(lawCoordinates, `tagged`, splitAt(2), [`false`, `true`]),
        coordinate(lawCoordinates, `consumer`, splitAt(3), [
          `direct`,
          `live-query`,
          `cursor`,
        ]),
        coordinate(lawCoordinates, `emptySecond`, splitAt(4), [
          `false`,
          `true`,
        ]),
        coordinate(lawCoordinates, `delivery`, splitAt(5), [
          `apply`,
          `hold`,
          `reject`,
        ]),
        // A cursor consumer is held: its only legal delivery is `hold`.
        coordinate(
          lawCoordinates,
          `cursor delivery`,
          (value) =>
            value.split(`.`)[3] === `cursor` ? value.split(`.`)[5] : `hold`,
          [`hold`],
        ),
      ],
      texts: [
        sourceText(
          lawSourceShape,
          includes(`for (const tagged of [false, true])`),
        ),
        sourceText(
          lawSourceShape,
          includes(`for (const emptySecond of [false, true])`),
        ),
        sourceText(
          lawSourceShape,
          includes('[`direct`, `live-query`, `cursor`] as const'),
        ),
        sourceText(
          lawSourceShape,
          includes('[`apply`, `hold`, `reject`] as const'),
        ),
        sourceText(
          lawSourceShape,
          includes(
            'if (consumer === `cursor` && delivery !== `hold`) continue',
          ),
        ),
        sourceText(
          lawSourceShape,
          includes(
            'electric.sdk-resume-checkpoint.${tagged}.${consumer}.${emptySecond}.${delivery}',
          ),
        ),
      ],
    }),
  },
  {
    // The adapter capability receivers: an adapter and a host, registered by the receiver.
    select: (property) =>
      /^adapter\.(rxdb|powersync)\.capability\.(controlled|node-sqlite)$/.test(
        property,
      ),
    expect: ({ property }) => {
      const [, adapter = ``] = property.split(`.`)
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(lawCoordinates, `adapter`, splitAt(1), [
            `rxdb`,
            `powersync`,
          ]),
          coordinate(lawCoordinates, `host`, splitAt(3), [
            `controlled`,
            `node-sqlite`,
          ]),
        ],
        texts: [
          sourceText(
            lawSourceShape,
            includes('id: `adapter.${name}.capability.${host}`'),
          ),
          sourceText(
            lawSourceShape,
            includes(
              'for (const host of [`controlled`, `node-sqlite`] as const)',
            ),
          ),
          ownerText(
            lawRegistration,
            includes(`registerCapabilityConformance(\`${adapter}\`,`),
          ),
        ],
      }
    },
  },
  {
    // The trailbase persisted-hydration receivers loop over their hosts.
    select: (property) =>
      /^trailbase\.lifecycle\.persisted-hydration\.(controlled|node-sqlite)$/.test(
        property,
      ),
    expect: () => ({
      ...emptyExpectation,
      coordinates: [
        coordinate(lawCoordinates, `host`, (value) => value.split(`.`).at(-1), [
          `controlled`,
          `node-sqlite`,
        ]),
      ],
      texts: [
        sourceText(
          lawSourceShape,
          includes('`trailbase.lifecycle.persisted-hydration.${host}`'),
        ),
        sourceText(
          lawSourceShape,
          includes(
            'for (const host of [`controlled`, `node-sqlite`] as const)',
          ),
        ),
      ],
    }),
  },
  {
    // react.ssr-effects-<runtime>-<path…>
    select: (property) => property.startsWith(`react.ssr-effects-`),
    expect: ({ property }) => {
      const [runtime = ``, ...parts] = property
        .slice(`react.ssr-effects-`.length)
        .split(`-`)
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(
            lawCoordinates,
            `runtime`,
            (value) => value.slice(`react.ssr-effects-`.length).split(`-`)[0],
            [`react18`, `current`],
          ),
        ],
        texts: [
          sourceText(
            lawSourceShape,
            includes('react.ssr-effects-${runtime.name}-${path}'),
          ),
          sourceText(lawSourceShape, includes(`\`${runtime}\``)),
          sourceText(lawSourceShape, includes(`\`${parts.join(`-`)}\``)),
        ],
      }
    },
  },
  {
    // svelte.result-consumer-history.<mode>.<input>
    select: (property) =>
      property.startsWith(`svelte.result-consumer-history.`),
    expect: ({ property }) => {
      const input = property.split(`.`)[3] ?? ``
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(lawCoordinates, `mode`, splitAt(2), [`list`, `single`]),
          coordinate(lawCoordinates, `input`, splitAt(3), [
            `callback`,
            `getter`,
            `config`,
            `collection`,
            `client`,
          ]),
        ],
        texts: [
          sourceText(
            lawSourceShape,
            includes('id: `svelte.result-consumer-history.${mode}.${input}`'),
          ),
          sourceText(
            lawSourceShape,
            includes('for (const mode of [`list`, `single`] as const)'),
          ),
          sourceText(lawSourceShape, includes(`\`${input}\``)),
        ],
      }
    },
  },
  {
    // utils.<n> and comparison.<n>: numbered in file order.
    select: (property) => /^(utils|comparison)\.\d+$/.test(property),
    expect: ({ property }) => ({
      ...emptyExpectation,
      texts: [
        sourceText(
          lawSourceShape,
          includes(`\`${property.split(`.`)[0]}.\${id}\``),
        ),
      ],
    }),
  },
  {
    // pagination.(limit|offset)-admission-<path>-<valid|negative>
    select: (property) =>
      /^pagination\.(limit|offset)-admission-/.test(property) &&
      property !== `pagination.limit-admission-fixed`,
    expect: ({ property }) => {
      const { path = `` } = paginationAdmission(property)
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(
            lawCoordinates,
            `field`,
            (value) => paginationAdmission(value).field,
            [`limit`, `offset`],
          ),
          coordinate(
            lawCoordinates,
            `path`,
            (value) => paginationAdmission(value).path,
            [
              `builder`,
              `unstarted`,
              `ready`,
              `initial-pending`,
              `move-pending`,
              `replay-pending`,
            ],
          ),
          coordinate(
            lawCoordinates,
            `admission`,
            (value) => paginationAdmission(value).admission,
            [`negative`, `valid`],
          ),
        ],
        texts: [
          sourceText(lawSourceShape, includes(`\`${path}\``)),
          sourceText(
            lawSourceShape,
            includes('for (const field of [`limit`, `offset`] as const)'),
          ),
          sourceText(
            lawSourceShape,
            includes('for (const negative of [false, true])'),
          ),
          sourceText(
            lawSourceShape,
            includes(
              'pagination.${field}-admission-${path}-${negative ? `negative` : `valid`}',
            ),
          ),
        ],
      }
    },
  },
  {
    // pagination.numeric-<receiver>, with its first dash spelled as a space.
    select: (property) => property.startsWith(`pagination.numeric-`),
    expect: ({ property }) => {
      const receiver = property
        .slice(`pagination.numeric-`.length)
        .replace(`-`, ` `)
      return {
        ...emptyExpectation,
        texts: [
          sourceText(lawSourceShape, includes(`\`${receiver}\``)),
          sourceText(
            lawSourceShape,
            includes(
              'pagination.numeric-${registeredReceiver.replace(` `, `-`)}',
            ),
          ),
        ],
      }
    },
  },
  {
    // pagination.matrix.<window|state>-<cell 0..7>
    select: (property) => property.startsWith(`pagination.matrix.`),
    expect: ({ property }) => {
      const family = property.split(`.`)[2]?.split(`-`)[0] ?? ``
      return {
        ...emptyExpectation,
        coordinates: [
          coordinate(
            lawCoordinates,
            `family`,
            (value) => value.split(`.`)[2]?.split(`-`)[0],
            [`window`, `state`],
          ),
          coordinate(
            lawCoordinates,
            `cell`,
            (value) => value.split(`.`)[2]?.split(`-`)[1],
            [`0`, `1`, `2`, `3`, `4`, `5`, `6`, `7`],
          ),
        ],
        texts: [
          sourceText(
            lawSourceShape,
            includes(`\`pagination.matrix.${family}-\${index}\``),
          ),
        ],
      }
    },
  },
  {
    // Any other named route: the module must name its property in some quotes.
    select: () => true,
    expect: ({ property }) => ({
      ...emptyExpectation,
      texts: [sourceText(lawPropertySource, quoted(property))],
    }),
  },
]

function expectationFor(history: RouteHistory): Expectation {
  const rule = routeRules.find(({ select }) => select(history.property))
  if (rule === undefined)
    throw new Error(`no route rule for ${history.property}`)
  return rule.expect(history)
}

function observed<T>(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
): T | undefined {
  return trace.find((observation) => observation.checkpoint === checkpoint)
    ?.value as T | undefined
}

function replaceObservation<T>(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  change: (value: T) => T,
): Array<Observation> {
  return trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: change(observation.value as T) }
      : observation,
  )
}

function checkRoute(
  history: RouteHistory,
  trace: ReadonlyArray<Observation>,
  expected: Expectation,
): Verdict {
  const entry = observed<EntryFacts>(trace, `entry`)
  const texts = observed<TextFacts>(trace, `texts`)
  if (entry === undefined || texts === undefined)
    return violation(`entry`, `the driver recorded no route`, lawFiles)
  if (expected.unknown !== undefined)
    return violation(
      `entry`,
      `${history.property} is not a route that a family row names (${expected.unknown})`,
      lawKnownFamily,
    )
  if (expected.product !== undefined) {
    if (!entry.found)
      return violation(
        `entry`,
        `no manifest entry for ${history.property}`,
        lawProduct,
      )
    if (entry.status !== expected.product.status)
      return violation(
        `entry`,
        `status is ${entry.status}, owed ${expected.product.status}`,
        lawProduct,
        { actual: entry.status, expected: expected.product.status },
      )
    if (entry.source !== expected.product.source)
      return violation(
        `entry`,
        `source is ${entry.source}, owed ${expected.product.source}`,
        lawProduct,
        { actual: entry.source, expected: expected.product.source },
      )
    if (typeof entry.testNamePattern !== `string`)
      return violation(`entry`, `no test name pattern is recorded`, lawProduct)
  }
  if (!entry.found) return violation(`entry`, `no manifest entry`, lawProduct)
  if (expected.fixedFile !== undefined && entry.file !== expected.fixedFile)
    return violation(
      `entry`,
      `owner file is ${entry.file}, owed ${expected.fixedFile}`,
      lawFixedFile,
      { actual: entry.file, expected: expected.fixedFile },
    )
  for (const rule of expected.coordinates) {
    const value = rule.read(entry.property)
    if (!rule.accepts(value))
      return violation(
        `entry`,
        `${rule.name} is ${value}, outside its finite set`,
        rule.law,
        { actual: value, expected: `a member of its finite set` },
      )
  }
  if (texts.owner === undefined)
    return violation(
      `texts`,
      `owner file ${entry.file} cannot be read`,
      lawFiles,
    )
  if (texts.source === undefined)
    return violation(
      `texts`,
      `source module ${entry.source ?? entry.file} cannot be read`,
      lawFiles,
    )
  if (expected.requiresDriverModule === true && texts.drivers.length === 0)
    return violation(
      `texts`,
      `owner ${entry.file} has no conformance driver module`,
      lawFiles,
    )
  for (const requirement of expected.texts) {
    const text =
      requirement.in === `owner`
        ? texts.owner
        : requirement.in === `source`
          ? texts.source
          : [texts.owner, ...texts.drivers].join(`\n`)
    if (!holds(requirement.probe, text))
      return violation(
        `texts`,
        `${requirement.in} does not contain ${describe(requirement.probe)}`,
        requirement.law,
      )
  }
  return pass
}

oracleProperty({
  id: `oracle-replay.routes`,
  law: {
    statement: `Every named replay entry routes its property to a file that can run it: the entry's owner file is the one its property owes, and its source module names the property, or, for a framework property, the owner registers the family and its driver module declares the driver's name.`,
    authority: `ORC-007 (a replay keeps the originating production path), and the replay manifest's header comment (a named replay names the source file that can prove it ran).`,
    limits: `Presence and fixed-value checks on each route's files; the replay guard tests check that a route runs its named test. A route that names the right text can still run the wrong code.`,
  },
  histories: [
    ...oracleReplayManifest
      .filter((entry) => entry.file !== undefined)
      .map((entry): RouteHistory => ({
        property: entry.property,
        origin: `manifest`,
      })),
    ...frameworkProducts.map((property): RouteHistory => ({
      property,
      origin: `framework-product`,
    })),
  ],
  label: ({ property, origin }) =>
    origin === `manifest` ? property : `framework product: ${property}`,
  model: expectationFor,
  driver: (history, observe) => {
    const entry = oracleReplayManifest.find(
      (candidate) => candidate.property === history.property,
    )
    observe(
      `entry`,
      entry === undefined
        ? { found: false, property: history.property }
        : {
            found: true,
            property: entry.property,
            file: entry.file,
            source: entry.source,
            status: entry.status,
            testNamePattern: entry.testNamePattern,
          },
    )
    const file = entry?.file
    observe(`texts`, {
      owner: file === undefined ? undefined : readText(file),
      source: file === undefined ? undefined : readText(entry?.source ?? file),
      drivers: file === undefined ? [] : driverModuleTexts(file),
    })
  },
  check: checkRoute,
  calibrations: [
    {
      name: `rejects a framework owner that lacks its family registration`,
      law: lawRegistration,
      history: { enumerated: `framework.react.window-history` },
      corrupt: (trace) =>
        replaceObservation<TextFacts>(trace, `texts`, (texts) => ({
          ...texts,
          owner: texts.owner?.replaceAll(
            `registerWindowHistoryOracle(`,
            `registerWindowHistoryLater(`,
          ),
        })),
    },
    {
      name: `rejects a source module that does not name its replay property`,
      law: lawPropertySource,
      history: { enumerated: `oracle-replay.enumerated-calibration` },
      corrupt: (trace) =>
        replaceObservation<TextFacts>(trace, `texts`, (texts) => ({
          ...texts,
          source: ``,
        })),
    },
    {
      name: `rejects a coordinate outside its finite set`,
      law: lawCoordinates,
      history: { enumerated: `svelte.result-consumer-history.list.callback` },
      corrupt: (trace) =>
        replaceObservation<EntryFacts>(trace, `entry`, (entry) => ({
          ...entry,
          property: entry.property.replace(`.list.`, `.bulk.`),
        })),
    },
    {
      name: `rejects a wrong fixed owner file path`,
      law: lawFixedFile,
      history: { enumerated: `framework.react.window-history` },
      corrupt: (trace) =>
        replaceObservation<EntryFacts>(trace, `entry`, (entry) => ({
          ...entry,
          file: `packages/react-db/tests/conformance.test.tsx`,
        })),
    },
    {
      name: `rejects a framework product that the manifest does not hold`,
      law: lawProduct,
      history: {
        enumerated: `framework product: framework.react.window-history`,
      },
      corrupt: (trace) =>
        replaceObservation<EntryFacts>(trace, `entry`, (entry) => ({
          ...entry,
          found: false,
        })),
    },
  ],
})
