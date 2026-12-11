import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { oracleProperty, pass, violation } from './oracle-config.js'
import { oracleReplayManifest } from './oracle-replay-manifest.js'
import { convertedOwners } from './property-registry/index.js'
import type { Observation } from './oracle-property.js'

/**
 * # Does every generated campaign keep its seed-and-path replay?
 *
 * Law: a registered property whose declaration generates histories
 * (`histories.arbitrary`) replays as an assertion campaign, which accepts a
 * seed and shrink path, whatever registry group first recorded it. ORC-007
 * requires that replay for every important generated property. The replay
 * manifest states the same rule for converted owners: "Later generated
 * history extensions retain the registry entry but require ordinary assertion
 * replay." A converted owner's properties default to enumerated campaigns,
 * which reject seed and path, so a generated property added to such an owner
 * silently loses its replay unless the manifest lists it.
 *
 * The judgment is independent of the manifest's hand-kept list: the model
 * reads campaign kind from the declaration itself. The history domain is
 * finite and exhaustive: every converted owner group in the property
 * registry, so an enumerated source covers it and no generator is needed.
 * The driver parses the module that names the group's properties and reads
 * each property's manifest status. The comparison checks that every generated
 * declaration has the `assertion` status.
 *
 * Limits: a property registered through a wrapper whose options are not an
 * object literal at an `oracleProperty` call is not found, so it is not
 * judged. Finite declarations are not judged; their enumerated status is the
 * registry default.
 */

const packagesDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  `../..`,
)
const campaignKindLaw = `A registered property whose declaration generates histories replays as an assertion campaign with seed and path.`
const generatedState = `owner group declares a generated property`
const finiteState = `owner group declares only finite properties`

type OwnerGroup = { owner: string; module: string; properties: Array<string> }
type Judged = {
  property: string
  declaration: `generated` | `finite` | `not found`
  status: string | undefined
}

const ownerGroups: Array<OwnerGroup> = convertedOwners.map(
  ([owner, prefix, suffixes, module]) => ({
    owner,
    module: module ?? owner,
    properties: suffixes.split(` `).map((suffix) => `${prefix}.${suffix}`),
  }),
)

// The campaign kind of each `oracleProperty({ id, histories })` declaration.
function declarations(path: string): Map<string, Judged[`declaration`]> {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, `utf8`),
    ts.ScriptTarget.Latest,
    true,
  )
  const found = new Map<string, Judged[`declaration`]>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === `oracleProperty`
    ) {
      const options = node.arguments[0]
      if (options && ts.isObjectLiteralExpression(options)) {
        const fields = new Map(
          options.properties
            .filter(ts.isPropertyAssignment)
            .map((property) => [
              property.name.getText(source),
              property.initializer,
            ]),
        )
        const id = fields.get(`id`)
        const histories = fields.get(`histories`)
        if (id && ts.isStringLiteralLike(id))
          found.set(
            id.text,
            histories &&
              ts.isObjectLiteralExpression(histories) &&
              histories.properties.some(
                (property) => property.name?.getText(source) === `arbitrary`,
              )
              ? `generated`
              : `finite`,
          )
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

oracleProperty({
  id: `oracle-replay.campaign-kind`,
  law: {
    statement: campaignKindLaw,
    authority: `Oracle rubric ORC-007 (a replay interface accepts the seed and shrink path of an important generated property); the replay manifest's rule for converted owners (later generated history extensions require ordinary assertion replay).`,
    limits: `Every converted owner group of the property registry. Declarations are read from oracleProperty calls with an object-literal options argument and a literal id; wrapper registrations are not judged, and finite declarations are not judged.`,
  },
  owns: [`tests/oracle-replay-manifest.ts#oracleReplayManifest`],
  histories: { enumerated: ownerGroups, states: [generatedState, finiteState] },
  label: ({ owner, properties }) => `${owner}: ${properties.length} properties`,
  // Only a generated declaration owes a status: the seed-and-path assertion.
  model: () => ({ generated: `assertion` }),
  driver({ module, properties }, observe) {
    const declared = declarations(resolve(packagesDirectory, module))
    const judged = properties.map((property): Judged => ({
      property,
      declaration: declared.get(property) ?? `not found`,
      status: oracleReplayManifest.find((entry) => entry.property === property)
        ?.status,
    }))
    observe(`campaigns`, judged)
    observe(
      `reach`,
      judged.some(({ declaration }) => declaration === `generated`)
        ? generatedState
        : finiteState,
    )
  },
  check(_group, trace, expected) {
    const judged = trace.find(({ checkpoint }) => checkpoint === `campaigns`)
      ?.value as Array<Judged> | undefined
    if (!judged)
      return violation(`campaigns`, `No campaign was judged.`, campaignKindLaw)
    const lost = judged.filter(
      ({ declaration, status }) =>
        declaration === `generated` && status !== expected.generated,
    )
    return lost.length === 0
      ? pass
      : violation(
          `campaigns`,
          `A generated property is not replayed as an assertion campaign.`,
          campaignKindLaw,
          { actual: lost, expected: expected.generated },
        )
  },
  calibrations: [
    {
      name: `rejects a generated property classified as an enumerated campaign`,
      law: campaignKindLaw,
      history: { enumerated: 0 },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `campaigns`
            ? {
                ...entry,
                value: [
                  {
                    property: `calibration.generated`,
                    declaration: `generated`,
                    status: `enumerated-campaign`,
                  },
                ],
              }
            : entry,
        ),
    },
  ],
})
