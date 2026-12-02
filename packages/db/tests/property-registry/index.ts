// Property IDs and replay owners by area. The manifest uses the campaign
// kind to choose between direct enumeration and seed-and-path replay.
import * as adapters from './adapters.js'
import * as dbCollection from './db-collection.js'
import * as dbCollectionE2e from './db-collection-e2e.js'
import * as dbCore from './db-core.js'
import * as dbQueryIncludes from './db-query-includes.js'
import * as dbQueryOrdered from './db-query-ordered.js'
import * as frameworksIvm from './frameworks-ivm.js'
import * as sqlite from './sqlite.js'

/** [owner file, prefix, suffixes] or, with the module that names them, a fourth entry. */
export type ConvertedOwnerGroup =
  readonly [string, string, string] | readonly [string, string, string, string]

const groups: ReadonlyArray<{
  properties: ReadonlyArray<string>
  generatedProperties?: ReadonlyArray<string>
  owners: ReadonlyArray<ConvertedOwnerGroup>
}> = [
  adapters,
  dbCollection,
  dbCollectionE2e,
  dbCore,
  dbQueryIncludes,
  dbQueryOrdered,
  frameworksIvm,
  sqlite,
]

export const convertedProperties: ReadonlyArray<string> = groups.flatMap(
  (group) => group.properties,
)
export const generatedProperties: ReadonlyArray<string> = groups.flatMap(
  (group) => group.generatedProperties ?? [],
)
export const convertedOwners: ReadonlyArray<ConvertedOwnerGroup> =
  groups.flatMap((group) => group.owners)
