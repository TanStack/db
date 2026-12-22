/**
 * Angular receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Angular's conformance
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
import { angularDriver, installAngularTestBed } from './conformance-driver'

installAngularTestBed()

registerBindingRetentionOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerPoolingOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerStatusOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerBindingRowsOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerIndexingConfigOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerRowSnapshotOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerPublicFieldOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerQueryIdentityOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerResultShapeOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
registerWindowHistoryOracle(angularDriver, {
  owns: [`src/index.ts#injectLiveQuery`],
})
