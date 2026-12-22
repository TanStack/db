/**
 * Preact receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Preact's conformance
 * driver and the hook those oracles judge.
 */
import { registerBindingRowsOracle } from '../../db/tests/conformance/binding-rows-oracle'
import { registerIndexingConfigOracle } from '../../db/tests/conformance/indexing-config-oracle'
import { registerPublicFieldOracle } from '../../db/tests/conformance/public-field-oracle'
import { registerRowSnapshotOracle } from '../../db/tests/conformance/row-snapshot-oracle'
import { registerBindingRetentionOracle } from '../../db/tests/conformance/binding-retention-oracle'
import { registerQueryIdentityOracle } from '../../db/tests/conformance/query-identity-oracle'
import { registerPoolingOracle } from '../../db/tests/conformance/pooling-oracle'
import { registerResultShapeOracle } from '../../db/tests/conformance/result-shape-oracle'
import { registerStatusOracle } from '../../db/tests/conformance/status-oracle'
import { registerWindowHistoryOracle } from '../../db/tests/conformance/window-history-oracle'
import { preactDriver } from './conformance-driver'

registerBindingRetentionOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPoolingOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerStatusOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerBindingRowsOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerIndexingConfigOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerRowSnapshotOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPublicFieldOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerQueryIdentityOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerResultShapeOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerWindowHistoryOracle(preactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
