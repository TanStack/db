/** A bad public prefix is a finite safety counterexample. Later completion or
 * repair cannot make that publication legal. This pure judgment runs both in
 * the browser receiving monitor and the final owner; it knows no provider
 * request strategy, SQLite guard or test-runner API.
 */
import { prefixAuthorityModel } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import { prefixSourceRow } from './electric-prefix-row'
import {
  sourcePublicationViolation,
  sourceSubscriberViolation,
} from './electric-convergence-oracle'
import type { PrefixAuthorityHistory } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type { ElectricPrefixAuthorityResult } from './electric-prefix-authority-sdk-driver'

type PublicCuts = Pick<
  ElectricPrefixAuthorityResult[`source`],
  `before` | `publications` | `cuts` | `rows`
>
export function checkPrefixPublicSafety(
  history: PrefixAuthorityHistory,
  source: PublicCuts,
): { checkpoint: string; difference: string } | undefined {
  const established = [
    prefixSourceRow({ id: history.key, value: history.value }),
  ]
  const allowed = prefixAuthorityModel(history).providerPresent
    ? [established]
    : [established, []]
  const before = sourcePublicationViolation(allowed, [
    source.before.map(prefixSourceRow),
  ])
  if (before) return { checkpoint: `before stale callback`, difference: before }
  const publication = sourceSubscriberViolation(allowed, source.publications)
  if (publication)
    return { checkpoint: `stale callback publication`, difference: publication }
  const publicCuts = sourcePublicationViolation(
    allowed,
    [source.before, ...source.cuts.map((cut) => cut.rows), source.rows].map(
      (rows) => rows.map(prefixSourceRow),
    ),
  )
  if (publicCuts)
    return {
      checkpoint: `source failure and settled public rows`,
      difference: publicCuts,
    }
  return undefined
}
