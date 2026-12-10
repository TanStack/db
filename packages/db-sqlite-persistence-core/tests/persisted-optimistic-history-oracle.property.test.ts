import { oracleProperty } from '../../db/tests/oracle-property'
import { persistedOptimisticHistoryProperty } from './persisted-optimistic-history-campaign-oracle'

// Keep budgets literal at registration so the run-budget ratchet can track
// this property. The shared definition owns every history and judgment.
const history = persistedOptimisticHistoryProperty()
oracleProperty({
  ...history,
  id: `sqlite-persistence.optimistic-history`,
  owns: [`src/persisted.ts`],
  histories: { ...history.histories, runs: 40, fixedSeeds: [22012] },
  check: history.check,
})
