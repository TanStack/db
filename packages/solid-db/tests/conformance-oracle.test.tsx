/**
 * Solid receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Solid's conformance
 * driver and the hook those oracles judge.
 */
import { registerBindingRowsOracle } from '../../db/tests/conformance/binding-rows-oracle'
import { registerBindingRetentionOracle } from '../../db/tests/conformance/binding-retention-oracle'
import { registerQueryIdentityOracle } from '../../db/tests/conformance/query-identity-oracle'
import { registerPoolingOracle } from '../../db/tests/conformance/pooling-oracle'
import { registerResultShapeOracle } from '../../db/tests/conformance/result-shape-oracle'
import { registerStatusOracle } from '../../db/tests/conformance/status-oracle'
import { registerWindowHistoryOracle } from '../../db/tests/conformance/window-history-oracle'
import { solidDriver } from './conformance-driver'

registerBindingRetentionOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPoolingOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerStatusOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerBindingRowsOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerQueryIdentityOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerResultShapeOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerWindowHistoryOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
