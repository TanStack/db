import { registeredOracleProperties } from './oracle-config.js'
import {
  convertedEnumeratedProperties,
  convertedOwners,
} from './property-registry/index.js'

/**
 * This manifest maps a replay name to the source file that can prove it ran.
 * It is a named replay portfolio, not a catalog of every DB law. Enumerated
 * properties name a direct case campaign, without seed/path coordinates. Work
 * bounds, provider suites, and unnamed generated properties remain
 * separate campaign gates. An absent or statistics-only entry must not be
 * promoted to assertion evidence merely because a process exited cleanly.
 */
// Each group is [owner file, prefix, suffixes] and, when the owner runs the
// properties from another module, the module that names them.
// A property whose owner lives outside packages/ names it with a `../` prefix.
const ownerGroups: ReadonlyArray<
  readonly [string, string, string] | readonly [string, string, string, string]
> = [
  [
    `db/tests/collection-subscription-replay-oracle.property.test.ts`,
    `subscription-replay`,
    `signed-zero transaction-partition reentry ordered-prefix ordered-held-continuation retirement-failure shared-replay-promise cleanup-settlement adapter-ownership`,
  ],
  [
    `db/tests/collection-subscription-lifecycle-publication-oracle.property.test.ts`,
    `subscription-lifecycle`,
    `publication-abort-authority publication-replay-boundaries`,
  ],
  [
    `db/tests/collection-subscription-lifecycle-history-oracle.property.test.ts`,
    `subscription-lifecycle`,
    `diagnostic-fidelity`,
  ],
  [
    `query-db-collection/tests/collection-publication-query-oracle.test.ts`,
    `query-db`,
    `collection-publication-receipt-diagnostics`,
  ],
  [
    `db-sqlite-persistence-core/tests/collection-public-snapshot-persisted-oracle.test.ts`,
    `persistence`,
    `raw-replay-diagnostic-fidelity`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-resume-snapshot-oracle.test.ts`,
    `sqlite-resume`,
    `subset-selection source-prefix-authority guarded-source-slot seed-continuation`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-delayed-notice-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-delayed-notice sqlite-delayed-notice-informed-recovery sqlite-delayed-notice-unwritten-prefix sqlite-delayed-notice-dropped-row sqlite-coherent-late-journal`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-coherent-read-grammar-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-coherent-read`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-journal-only-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-journal-only-n`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-named-detail-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-named-detail`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle.test.ts`,
    `sync-metadata-session`,
    `node-schema-factory browser-schema-factory-native`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle.test.ts`,
    `sync-metadata-session`,
    `node-schema-local-mutation browser-schema-local-mutation-native`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-guarded-order-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-guarded-order`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-guarded-cancellation-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-guarded-cancellation`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-cache-lineage`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-cleanup-lineage`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-cleanup-lineage-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-cleanup-lineage`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-cleanup-lineage-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-cleanup-lineage`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-cache-lineage`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-cache-lineage-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-cache-lineage`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-peer-truncate-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-peer-source-truncate`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-overlap-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-overlap`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-recreation-oracle.test.ts`,
    `sync-metadata-session`,
    `controlled-recreation sqlite-recreation`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-session-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-overlap opfs-delayed-notice opfs-delayed-notice-informed-recovery opfs-delayed-notice-unwritten-prefix opfs-delayed-notice-dropped-row opfs-coherent-read opfs-named-detail opfs-peer-source-truncate opfs-guarded-order opfs-guarded-cancellation opfs-coherent-late-journal`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-session-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-overlap electron-delayed-notice electron-delayed-notice-informed-recovery electron-delayed-notice-unwritten-prefix electron-delayed-notice-dropped-row electron-coherent-read electron-named-detail electron-peer-source-truncate electron-coherent-late-journal`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-recreation-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-recreation`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-schema-factory-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-schema-factory`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-schema-factory-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-schema-factory`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/sync-metadata-schema-local-mutation-oracle.browser.test.ts`,
    `sync-metadata-session`,
    `opfs-schema-local-mutation`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-schema-local-mutation-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-schema-local-mutation`,
  ],
  [
    `electron-db-sqlite-persistence/tests/sync-metadata-recreation-oracle.electron.e2e.test.ts`,
    `sync-metadata-session`,
    `electron-recreation`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `persisted-read-failure-teardown follower-restart-failure`,
  ],
  [
    `db-sqlite-persistence-core/tests/scoped-recovery-peer-publication-oracle.test.ts`,
    `persistence`,
    `scoped-recovery-scan-barrier-probe`,
  ],
  [
    `browser-db-sqlite-persistence/tests/multi-tab-electric-oracle.test.ts`,
    `browser`,
    `electric-guarded-admission electric-causal-outage`,
  ],
  [
    `browser-db-sqlite-persistence/tests/electric-source-delivery-sdk-oracle.test.ts`,
    `browser`,
    `electric-guarded-admission-sdk electric-causal-outage-sdk`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk-oracle.browser.test.ts`,
    `browser`,
    `electric-guarded-admission-sdk.opfs electric-causal-outage-sdk.opfs`,
  ],
  [
    `browser-db-sqlite-persistence/tests/electric-resume-authority-sdk-oracle.test.ts`,
    `browser`,
    `electric-seed-continuation-sdk electric-prefix-authority-sdk`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-resume-authority-sdk-oracle.browser.test.ts`,
    `browser`,
    `electric-seed-continuation-sdk.opfs electric-prefix-authority-sdk.opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-resume-authority-sdk-oracle.browser.test.ts`,
    `sqlite-resume`,
    `guarded-source-slot.opfs`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `provider-window-reentrancy`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `offset-admission-replay-pending-negative offset-admission-replay-pending-valid offset-admission-builder-negative offset-admission-builder-valid offset-admission-unstarted-negative offset-admission-unstarted-valid offset-admission-ready-negative offset-admission-ready-valid offset-admission-initial-pending-negative offset-admission-initial-pending-valid offset-admission-move-pending-negative offset-admission-move-pending-valid numeric-findOne numeric-builder numeric-ready numeric-unstarted numeric-scan numeric-authored-builder numeric-authored-findOne numeric-indexed numeric-controller numeric-raw-IR`,
    `db/tests/query/limit-admission-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `stale-cursor-after-replacement`,
    `db/tests/query/ordered-stale-cursor-window-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-source-loader-state-oracle.test.ts`,
    `ordered-loader`,
    `prefix-release-scope report-current-end successor-page-ties native-replay-result-order native-read-turnover ready-ordinary-repair-retry ready-ordinary-repair-retry-publication native-window-cleanup-restart`,
  ],
  [
    `db/tests/query/ordered-lifecycle-oracle.property.test.ts`,
    `ordered-work`,
    `lifecycle-prefix-release-scope`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `report-current-end fixed-source-provider-entry initial-tie-prefix fixed-source-joined-continuation`,
  ],
  [
    `db/tests/production-error-messages-oracle.test.ts`,
    `production-errors`,
    `initial-subset-console`,
  ],
  [
    `db/tests/query/where-predicate-publication-oracle.property.test.ts`,
    `where-predicate`,
    `optimizer-result optimizer-structural-collation optimizer-structural-scalar optimizer-range-capability optimizer-compound-range-capability optimizer-compound-range-tightness optimizer-immutable-bound-sequence`,
    `db/tests/query/where-optimizer-result-oracle.ts`,
  ],
  [
    `db/tests/query/where-predicate-publication-oracle.property.test.ts`,
    `where-predicate`,
    `membership-boundary`,
    `db/tests/query/where-membership-boundary-oracle.ts`,
  ],
  [
    `db/tests/query/where-predicate-publication-oracle.property.test.ts`,
    `where-predicate`,
    `optimizer-mutable-capability`,
    `db/tests/query/where-mutable-capability-oracle.ts`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `eager-optimistic-boundary`,
    `db/tests/query/pagination-eager-boundary-overlay-oracle.ts`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `boundary-prefix-retirement-preservation`,
    `db/tests/query/pagination-eager-boundary-preservation-oracle.ts`,
  ],
  [
    `db/tests/query/where-predicate-publication-oracle.property.test.ts`,
    `where-predicate`,
    `exact-bucket-null-placement exact-bucket-operand-order range-null-placement-control compound-conjunct-membership`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `finite-snapshot-failure`,
    `db/tests/query/pagination-snapshot-failure-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-lifecycle-oracle.property.test.ts`,
    `ordered-work`,
    `lifecycle-tie-refinement`,
  ],
  [
    `browser-db-sqlite-persistence/tests/host-quiescence-oracle.test.ts`,
    `browser`,
    `host-quiescence`,
  ],
  ...[
    `query`,
    `electric`,
    `powersync`,
    `trailbase`,
    `convex`,
    `supabase`,
  ].flatMap((adapter) => [
    [
      `db-adapter-conformance/tests/persisted-demand-receiving-oracle.test.ts`,
      `adapter.${adapter}.persisted-demand`,
      `node-sqlite`,
    ] as const,
    [
      `browser-db-sqlite-persistence/e2e/adapter-persisted-demand-oracle.browser.test.ts`,
      `adapter.${adapter}.persisted-demand`,
      `chromium-opfs`,
    ] as const,
  ]),
  [
    `db-adapter-conformance/tests/persisted-demand-peer-oracle.test.ts`,
    `adapter.convex.persisted-demand-peer`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/adapter-persisted-demand-peer-oracle.browser.test.ts`,
    `adapter.convex.persisted-demand-peer`,
    `chromium-opfs`,
  ],
  [
    `db-adapter-conformance/tests/persisted-demand-peer-oracle.test.ts`,
    `adapter.supabase.persisted-demand-peer`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/adapter-persisted-demand-peer-oracle.browser.test.ts`,
    `adapter.supabase.persisted-demand-peer`,
    `chromium-opfs`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `adapter-conformance.eager-live-source.electric`,
    `chromium no-on-error.chromium`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `electric.sdk-snapshot-delivery`,
    `chromium`,
  ],
  [
    `electric-db-collection/tests/electric-sdk-delivery-oracle.property.test.ts`,
    `electric`,
    `sdk-decoder-delivery`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `electric.sdk-decoder-delivery`,
    `chromium`,
  ],
  [
    `rxdb-db-collection/tests/mutation-source-batch-oracle.property.test.ts`,
    `adapter.rxdb`,
    `mutation-source-batch`,
  ],
  [
    `rxdb-db-collection/tests/mutation-source-batch-oracle.browser.test.ts`,
    `adapter.rxdb.mutation-source-batch`,
    `chromium`,
  ],
  [
    `rxdb-db-collection/tests/persisted-initial-receipt-oracle.property.test.ts`,
    `adapter.rxdb.persisted-initial-receipt`,
    `controlled node-sqlite`,
  ],
  [
    `rxdb-db-collection/tests/persisted-initial-receipt-oracle.browser.test.ts`,
    `adapter.rxdb.persisted-initial-receipt`,
    `chromium-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/native-powersync-hooks-oracle.browser.test.ts`,
    `adapter.powersync.hook-lifecycle`,
    `chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/native-powersync-union-oracle.browser.test.ts`,
    `adapter.powersync.demand-union`,
    `chromium`,
  ],
  [
    `powersync-db-collection/tests/demand-union-conformance-oracle.property.test.ts`,
    `adapter.powersync`,
    `demand-union`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/native-powersync-batch-decode-oracle.browser.test.ts`,
    `adapter.powersync.batch-decode`,
    `chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/native-powersync-batch-decode-mutations-oracle.browser.test.ts`,
    `adapter.powersync.batch-decode`,
    `mutations.chromium`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receipt-oracle.property.test.ts`,
    `adapter.electric.initial-receipt.applied`,
    `controlled node-sqlite`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `adapter.electric.initial-receipt.applied`,
    `chromium`,
  ],
  [
    `powersync-db-collection/tests/batch-decode-conformance-oracle.property.test.ts`,
    `adapter.powersync`,
    `batch-decode`,
  ],
  [
    `powersync-db-collection/tests/batch-decode-mutation-refusal-oracle.property.test.ts`,
    `adapter.powersync`,
    `batch-decode.mutations`,
  ],
  [
    `db-adapter-conformance/tests/neon-sdk-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source.neon-sdk`,
    `ordered`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter-conformance.eager-live-source.neon-sdk`,
    `ordered.chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/trailbase-mutation-events-oracle.browser.test.ts`,
    `trailbase.mutation-events.sdk`,
    `chromium`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter-conformance.eager-live-source.neon-sdk`,
    `chromium`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter.neon.eager-reload.sdk`,
    `chromium`,
  ],
  [
    `powersync-db-collection/tests/hook-lifecycle-conformance-oracle.property.test.ts`,
    `adapter.powersync`,
    `hook-lifecycle`,
  ],
  [
    `db-adapter-conformance/tests/neon-sdk-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `neon-sdk`,
  ],
  [
    `db-adapter-conformance/tests/neon-reload-oracle.property.test.ts`,
    `adapter.neon.eager-reload`,
    `sdk`,
  ],
  [
    `db-adapter-conformance/tests/neon-initial-receipt-oracle.property.test.ts`,
    `adapter.neon.initial-receipt-cleanup`,
    `sdk`,
  ],
  [
    `db-adapter-conformance/tests/neon-shared-client-oracle.property.test.ts`,
    `adapter.neon.shared-client`,
    `sdk`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter.neon.initial-receipt-cleanup.sdk`,
    `chromium`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter.neon.shared-client.sdk`,
    `chromium`,
  ],
  [
    `db-adapter-conformance/tests/neon-idempotent-removal-oracle.property.test.ts`,
    `adapter.neon.idempotent-removal`,
    `sdk`,
  ],
  [
    `db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `adapter.neon.idempotent-removal.sdk`,
    `chromium`,
  ],
  [
    `rxdb-db-collection/tests/eager-gate-conformance-oracle.property.test.ts`,
    `adapter.rxdb`,
    `eager-gate`,
  ],
  [
    `rxdb-db-collection/tests/eager-gate-conformance-oracle.browser.test.ts`,
    `adapter.rxdb.eager-gate`,
    `chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/native-powersync-initial-receipt-oracle.browser.test.ts`,
    `adapter.powersync.initial-receipt-cleanup`,
    `persisted-opfs`,
  ],
  [
    `db/tests/local-storage-eager-reload-oracle.browser.test.ts`,
    `local-storage.write-order`,
    `chromium`,
  ],
  [
    `convex-db-collection/tests/snapshot-oracle.property.test.ts`,
    `convex.snapshot-projection`,
    `javascript react wrapped`,
  ],
  [
    `convex-db-collection/tests/lazy-persisted-acceptance-oracle.test.ts`,
    `convex.lazy-persisted-acceptance`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/adapter-persisted-demand-acceptance-oracle.browser.test.ts`,
    `convex.lazy-persisted-acceptance`,
    `chromium-opfs`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receipt-oracle.property.test.ts`,
    `adapter.electric.initial-receipt`,
    `controlled node-sqlite`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `adapter.electric`,
    `initial-receipt.chromium mutation-confirmation.chromium`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-mutation-oracle.property.test.ts`,
    `adapter.electric`,
    `mutation-confirmation`,
  ],
  [
    `powersync-db-collection/tests/initial-receipt-conformance-oracle.property.test.ts`,
    `adapter.powersync.initial-receipt-cleanup`,
    `persisted-controlled persisted-node-sqlite`,
  ],
  [
    `rxdb-db-collection/tests/initial-receipt-oracle.browser.test.ts`,
    `adapter.rxdb.initial-receipt-cleanup`,
    `chromium`,
  ],
  [
    `rxdb-db-collection/tests/shared-client-oracle.browser.test.ts`,
    `adapter.rxdb.shared-client`,
    `chromium`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-reload-oracle.property.test.ts`,
    `adapter.electric`,
    `eager-reload`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-gate-oracle.property.test.ts`,
    `adapter.electric`,
    `eager-gate-failure`,
  ],
  [
    `electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `adapter.electric`,
    `eager-reload.chromium eager-gate-failure.chromium`,
  ],
  [
    `db/tests/local-storage-eager-reload-oracle.property.test.ts`,
    `adapter.local-storage.eager-reload`,
    `node`,
  ],
  [
    `db/tests/local-storage-eager-reload-oracle.browser.test.ts`,
    `adapter.local-storage.eager-reload`,
    `chromium`,
  ],
  [
    `rxdb-db-collection/tests/initial-receipt-oracle.property.test.ts`,
    `adapter.rxdb`,
    `initial-receipt-cleanup`,
  ],
  [
    `rxdb-db-collection/tests/shared-client-oracle.property.test.ts`,
    `adapter.rxdb`,
    `shared-client`,
  ],
  [
    `powersync-direct-db-collection/tests/request-boundary-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `request-boundary`,
  ],
  [
    `powersync-direct-db-collection/tests/startup-ownership-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `construction`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-startup-ownership-oracle.browser.test.ts`,
    `adapter.powersync-direct.construction`,
    `chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-request-boundary-oracle.browser.test.ts`,
    `adapter.powersync-direct.request-boundary`,
    `chromium`,
  ],
  [
    `query-db-collection/tests/failing-queries-oracle.test.ts`,
    `query-db`,
    `select-failures select-failures.node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-cross-adapter-oracle.browser.test.ts`,
    `adapter.query`,
    `complete-result-reload.chromium initial-gate.chromium`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-cross-adapter-oracle.browser.test.ts`,
    `query-db.select-failures`,
    `chromium-opfs`,
  ],
  [
    `db/tests/local-only-direct-write-oracle.test.ts`,
    `local-only`,
    `handler-confirmation`,
  ],
  [
    `trailbase-db-collection/tests/mutation-events-sdk-oracle.property.test.ts`,
    `trailbase.mutation-events`,
    `sdk`,
  ],
  [
    `trailbase-db-collection/tests/sdk-eager-reload-conformance-oracle.property.test.ts`,
    `adapter.trailbase.eager-reload`,
    `sdk`,
  ],
  [
    `trailbase-db-collection/tests/sdk-eager-gate-conformance-oracle.property.test.ts`,
    `adapter.trailbase.eager-gate`,
    `sdk`,
  ],
  [
    `trailbase-db-collection/tests/sdk-persisted-startup-conformance-oracle.property.test.ts`,
    `adapter.trailbase.persisted-startup`,
    `sdk`,
  ],
  [
    `convex-db-collection/tests/eager-gate-conformance-oracle.property.test.ts`,
    `adapter.convex.eager-gate`,
    `javascript react wrapped`,
  ],
  [
    `convex-db-collection/tests/initial-receipt-conformance-oracle.property.test.ts`,
    `adapter.convex.initial-receipt`,
    `javascript react wrapped`,
  ],
  [
    `convex-db-collection/tests/eager-lifecycle-receiving-oracle.property.test.ts`,
    `adapter.convex.eager-lifecycle`,
    `javascript react wrapped`,
  ],
  [
    `convex-db-collection/tests/eager-reload-conformance-oracle.property.test.ts`,
    `adapter.convex.eager-reload`,
    `javascript react wrapped`,
  ],
  [
    `query-db-collection/tests/eager-reload-conformance-oracle.property.test.ts`,
    `adapter.query`,
    `complete-result-reload initial-gate`,
  ],
  [
    `trailbase-db-collection/tests/sdk-eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `trailbase-sdk`,
  ],
  [
    `powersync-direct-db-collection/tests/persisted-demand-conformance-oracle.test.ts`,
    `adapter.powersync-direct.persisted-demand`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-persisted-demand-oracle.browser.test.ts`,
    `adapter.powersync-direct.persisted-demand`,
    `chromium-opfs`,
  ],
  [
    `powersync-direct-db-collection/tests/cursor-persisted-demand-oracle.property.test.ts`,
    `adapter.powersync-direct.persisted-cursor`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-cursor-persisted-demand-oracle.browser.test.ts`,
    `adapter.powersync-direct.persisted-cursor`,
    `chromium-opfs`,
  ],
  [
    `powersync-direct-db-collection/tests/shared-client-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `shared-client`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-shared-client-oracle.browser.test.ts`,
    `adapter.powersync-direct.shared-client`,
    `chromium`,
  ],
  [
    `powersync-direct-db-collection/tests/eager-reload-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `eager-reload eager-gate-failure`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-eager-oracle.browser.test.ts`,
    `adapter.powersync-direct`,
    `eager-reload.chromium eager-gate-failure.chromium`,
  ],
  [
    `powersync-direct-db-collection/tests/initial-receipt-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `initial-receipt-cleanup`,
  ],
  [
    `powersync-direct-db-collection/tests/persisted-initial-receipt-oracle.property.test.ts`,
    `adapter.powersync-direct.initial-receipt-cleanup`,
    `persisted-controlled persisted-node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-persisted-receipt-oracle.browser.test.ts`,
    `adapter.powersync-direct.initial-receipt-cleanup`,
    `chromium-opfs`,
  ],
  [
    `powersync-direct-db-collection/tests/on-demand-streams-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `on-demand-streams`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-subsets-oracle.browser.test.ts`,
    `adapter.powersync-direct.on-demand-streams`,
    `chromium`,
  ],
  [
    `powersync-direct-db-collection/tests/on-demand-streams-persisted-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct.on-demand-streams`,
    `persisted-controlled persisted-node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-persisted-subsets-oracle.browser.test.ts`,
    `adapter.powersync-direct.on-demand-streams`,
    `persisted-chromium-opfs`,
  ],
  [
    `powersync-direct-db-collection/tests/persisted-startup-conformance-oracle.property.test.ts`,
    `adapter.powersync-direct`,
    `persisted-startup`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-startup-oracle.browser.test.ts`,
    `adapter.powersync-direct.persisted-startup`,
    `chromium-opfs`,
  ],
  [
    `powersync-direct-db-collection/tests/decode-refusal-oracle.property.test.ts`,
    `adapter-conformance.decode-refusal`,
    `powersync-direct`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-decode-oracle.browser.test.ts`,
    `adapter-conformance.decode-refusal.powersync-direct`,
    `chromium`,
  ],
  [
    `powersync-direct-db-collection/tests/mutation-confirmation-oracle.property.test.ts`,
    `powersync-direct`,
    `mutation-confirmation`,
  ],
  [
    `powersync-direct-db-collection/tests/mutation-confirmation-cancellation-oracle.property.test.ts`,
    `powersync-direct`,
    `mutation-confirmation-cancellation`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-mutation-oracle.browser.test.ts`,
    `powersync-direct`,
    `mutation-confirmation.chromium mutation-confirmation-cancellation.chromium`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-retained-cache-baselines refetch-full-source-serving refetch-held-full-binding refetch-held-full-wait-comparison`,
    `query-db-collection/tests/refetch-cache-baseline-histories-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-implicit-endpoint refetch-key-membership`,
    `query-db-collection/tests/refetch-implicit-endpoint-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-accepted-report`,
    `query-db-collection/tests/refetch-report-boundaries-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-report-turns`,
    `query-db-collection/tests/refetch-report-boundaries-oracle.ts`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `implicit-key-ties`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `pagination-implicit-key-ties`,
  ],

  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `secondary-mutation-publication`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `pagination-secondary-mutation-publication`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `mixed-leading`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `rejected-leading-tie`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `pagination-mixed-leading`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `pagination-rejected-leading-tie`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `capped-source-prefix`,
    `db/tests/query/pagination-source-prefix-oracle.ts`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `reverse-prefix-continuation`,
    `db/tests/query/pagination-reverse-prefix-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-boundary-histories refetch-marker-window refetch-shared-query-health`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-shared-eager-projection`,
    `query-db-collection/tests/refetch-shared-eager-projection-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-prefix-retirement`,
    `query-db-collection/tests/refetch-prefix-retirement-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-select-permutation refetch-select-array-permutation`,
    `query-db-collection/tests/refetch-select-permutation-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-retained-prefix`,
    `query-db-collection/tests/refetch-retained-prefix-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-read-scope`,
    `query-db-collection/tests/refetch-read-scope-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-retired-sync`,
    `query-db-collection/tests/refetch-retired-sync-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-endpoint-domain`,
    `query-db-collection/tests/refetch-endpoint-domain-oracle.ts`,
  ],
  [
    `db/tests/oracle-campaign-units.test.ts`,
    `oracle-campaign-units`,
    `contract`,
  ],
  [
    `query-db-collection/tests/documented-mutations-oracle.test.ts`,
    `documented-mutations`,
    `query`,
  ],
  [
    `electric-db-collection/tests/documented-mutations-oracle.test.ts`,
    `documented-mutations`,
    `electric`,
  ],
  [
    `query-db-collection/tests/reload-housekeeping-oracle.test.ts`,
    `query-db`,
    `reload-housekeeping`,
  ],
  [
    `query-db-collection/tests/failing-queries-oracle.test.ts`,
    `query-db`,
    `failing-queries`,
  ],
  [
    `electric-db-collection/e2e/collection-gc.e2e.test.ts`,
    `collection-lifecycle.gc-retention-boundaries`,
    `electric-postgres`,
  ],
  [
    `query-db-collection/tests/scope-omission-reacquisition-oracle.test.ts`,
    `query`,
    `scope-omission-reacquisition`,
    `query-db-collection/tests/scope-omission-reacquisition-oracle.ts`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-scope-omission-oracle.browser.test.ts`,
    `query`,
    `scope-omission-reacquisition.chromium-opfs`,
    `query-db-collection/tests/scope-omission-reacquisition-oracle.ts`,
  ],
  [
    `rxdb-db-collection/tests/persisted-baseline-lifecycle-oracle.test.ts`,
    `adapter-conformance.persisted-baseline-lifecycle.rxdb`,
    `controlled node-sqlite`,
  ],
  [
    `db-adapter-conformance/tests/persisted-baseline-checkpoint-oracle.test.ts`,
    `adapter-conformance.persisted-baseline-lifecycle`,
    `checkpoint`,
  ],
  [
    `powersync-db-collection/tests/persisted-baseline-lifecycle-oracle.test.ts`,
    `adapter-conformance.persisted-baseline-lifecycle.powersync`,
    `controlled node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/tests/persisted-baseline-lifecycle-oracle.test.ts`,
    `adapter-conformance.persisted-baseline-lifecycle`,
    `rxdb.chromium-opfs powersync.chromium-opfs`,
  ],
  [
    `query-db-collection/tests/persisted-rejected-write-cutoff-oracle.test.ts`,
    `query`,
    `persisted-rejected-write-cutoff`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-rejected-write-cutoff-oracle.browser.test.ts`,
    `query`,
    `persisted-rejected-write-cutoff.chromium-opfs`,
  ],
  [
    `query-db-collection/tests/persisted-direct-ownership-oracle.test.ts`,
    `query`,
    `persisted-direct-ownership`,
    `query-db-collection/tests/persisted-direct-ownership-oracle.ts`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-persisted-direct-ownership-oracle.browser.test.ts`,
    `query`,
    `persisted-direct-ownership.chromium-opfs`,
  ],
  [
    `query-db-collection/tests/immediate-eager-materialization-oracle.test.ts`,
    `query`,
    `immediate-eager-materialization`,
    `query-db-collection/tests/immediate-eager-materialization-oracle.ts`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/query-immediate-cache-oracle.browser.test.ts`,
    `query`,
    `immediate-eager-materialization.chromium-opfs`,
  ],
  [
    `trailbase-db-collection/tests/lifecycle-oracle.property.test.ts`,
    `trailbase.lifecycle`,
    `boundaries`,
  ],
  [
    `browser-db-sqlite-persistence/tests/trailbase-hydration-oracle.test.ts`,
    `trailbase.lifecycle.persisted-hydration`,
    `chromium-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/tests/trailbase-eager-live-source-oracle.test.ts`,
    `adapter-conformance.eager-live-source.trailbase`,
    `chromium`,
  ],
  [
    `electron-db-sqlite-persistence/tests/reload-sql-recording-oracle.test.ts`,
    `sqlite-reload.electron`,
    `sql-recording`,
  ],
  [
    `browser-db-sqlite-persistence/tests/native-browser-context-oracle.test.ts`,
    `adapter-browser`,
    `native-context`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `crossed-leadership-index`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-options.test.ts`,
    `persisted-options.types`,
    `core-fixed`,
    `db-sqlite-persistence-core/tests/persisted-options-type-oracle.ts`,
  ],
  [
    `browser-db-sqlite-persistence/tests/persisted-options.test.ts`,
    `persisted-options.types`,
    `browser-fixed`,
    `db-sqlite-persistence-core/tests/persisted-options-type-oracle.ts`,
  ],
  [
    `db-sqlite-persistence-core/tests/reserved-commit-sqlite-adapter-oracle.test.ts`,
    `sqlite`,
    `reserved-commit-hydration`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-boolean-arity-oracle.test.ts`,
    `sqlite-persistence`,
    `boolean-arity-fixed cold-received-predicate`,
  ],
  [
    `browser-db-sqlite-persistence/tests/opfs-page-lifecycle-oracle.test.ts`,
    `opfs`,
    `page-lifecycle-fixed mixed-execute-fixed terminal-event-fixed close-fixed failure-cleanup-fixed`,
  ],
  [
    `browser-db-sqlite-persistence/tests/opfs-request-order-oracle.test.ts`,
    `opfs`,
    `request-order-fixed`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/opfs-request-order-oracle.browser.test.ts`,
    `opfs`,
    `request-order-chromium`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-readiness-oracle.test.ts`,
    `persisted-readiness`,
    `history`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-sync-problem-oracle.test.ts`,
    `persisted-sync-problem`,
    `history`,
  ],
  [
    `browser-db-sqlite-persistence/tests/opfs-worker-diagnostics-oracle.test.ts`,
    `opfs-worker`,
    `diagnostics-fixed`,
  ],
  [
    `browser-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `class-fixed`,
  ],
  [
    `electron-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `class.electron-fixed`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-reload-replacement-oracle.test.ts`,
    `persisted-reload-replacement`,
    `history`,
  ],
  [
    `db-sqlite-persistence-core/tests/shared-logical-scheduling-oracle.test.ts`,
    `sqlite-persistence`,
    `logical-scheduling`,
  ],
  [
    `db-ivm/tests/murmur-stream-oracle.property.test.ts`,
    `ivm`,
    `murmur-stream`,
  ],
  [
    `db-ivm/tests/operators/reduce-fast-path-oracle.property.test.ts`,
    `ivm`,
    `reduce-fast-path`,
  ],
  [
    `solid-db/tests/row-materialization-oracle.test.tsx`,
    `solid`,
    `row-materialization native-parent-materialization descriptor-visibility live-getters shared-graph-calibration shared-graphs callable-fields reserved-fields array-methods`,
  ],
  [
    `svelte-db/tests/result-consumer-history-oracle.svelte.test.ts`,
    `svelte.result-consumer-history.list`,
    `callback getter config collection client`,
  ],
  [
    `svelte-db/tests/result-consumer-history-oracle.svelte.test.ts`,
    `svelte.result-consumer-history.single`,
    `callback getter config collection client`,
  ],
  [
    `svelte-db/tests/cache-options-oracle.svelte.test.ts`,
    `svelte`,
    `cache-options`,
  ],
  [
    `svelte-db/tests/descriptor-start-release-oracle.svelte.test.ts`,
    `svelte`,
    `descriptor-start-release`,
  ],
  [
    `query-db-collection/tests/optimistic-ordered-refetch-oracle.test.ts`,
    `query`,
    `ordered-mutation-outcome`,
  ],
  [
    `convex-db-collection/e2e/backend-oracle.test.ts`,
    `convex.backend`,
    `insert update delete`,
  ],
  [
    `convex-db-collection/tests/values-oracle.property.test.ts`,
    `convex`,
    `values`,
  ],
  [
    `convex-db-collection/e2e/lazy-app-write-oracle.test.ts`,
    `convex`,
    `lazy-app`,
  ],
  [
    `convex-db-collection/e2e/lazy-boundary-oracle.test.ts`,
    `convex`,
    `boundary`,
  ],
  [
    `convex-db-collection/e2e/lazy-concurrency-oracle.test.ts`,
    `convex`,
    `backend-concurrency`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-abort-replay-oracle.property.test.ts`,
    `convex`,
    `abort-replay`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-failure-history-oracle.property.test.ts`,
    `convex`,
    `lazy-failure-history`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-history-oracle.property.test.ts`,
    `convex`,
    `lazy-history lazy-suffix lazy-retention-calibration`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-interleaving-oracle.property.test.ts`,
    `convex`,
    `lazy-interleaving`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-load-outcome-oracle.property.test.ts`,
    `convex`,
    `load-outcome`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-native-receipt-oracle.property.test.ts`,
    `convex`,
    `lazy-native-receipt`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-oracle.property.test.ts`,
    `convex`,
    `lazy-values lazy-work lazy-publication lazy-lifecycle lazy-receipt`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-baseline-oracle.property.test.ts`,
    `convex`,
    `lazy-baseline lazy-deferred-baseline lazy-retained-omission lazy-late-baseline lazy-support-baseline`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-receipt-oracle.property.test.ts`,
    `convex`,
    `lazy-exact-receipt`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-revalidation-oracle.property.test.ts`,
    `convex`,
    `revalidation`,
  ],
  [
    `convex-db-collection/tests/lazy-paging-version-oracle.property.test.ts`,
    `convex`,
    `lazy-version`,
  ],
  [
    `convex-db-collection/tests/offline-oracle.property.test.ts`,
    `convex`,
    `offline offline-source offline-acceptance`,
  ],
  [
    `convex-db-collection/tests/pagination-oracle.property.test.ts`,
    `convex`,
    `pagination-rows pagination-work pagination-bound`,
  ],
  [
    `convex-db-collection/tests/snapshot-oracle.property.test.ts`,
    `convex`,
    `snapshot`,
  ],
  [
    `convex-db-collection/tests/ownership-oracle.property.test.ts`,
    `convex`,
    `ownership`,
  ],
  [
    `browser-db-sqlite-persistence/tests/browser-coordinator-oracle.test.ts`,
    `browser-coordinator`,
    `mutation-delivery adapter-routing disposal collection-release retry-retention`,
  ],
  [
    `browser-db-sqlite-persistence/tests/per-collection-coordinator-oracle.test.ts`,
    `browser-coordinator`,
    `remote-lease routing`,
  ],
  [
    `browser-db-sqlite-persistence/tests/shared-driver-fairness-oracle.test.ts`,
    `browser`,
    `shared-driver-fairness`,
  ],

  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `limit-admission-replay-pending-negative limit-admission-replay-pending-valid limit-admission-builder-negative limit-admission-builder-valid limit-admission-unstarted-negative limit-admission-unstarted-valid limit-admission-ready-negative limit-admission-ready-valid limit-admission-initial-pending-negative limit-admission-initial-pending-valid limit-admission-move-pending-negative limit-admission-move-pending-valid window-shape-admission window-reentrancy-admission window-context-deferral window-deferred-replay-ownership`,
    `db/tests/query/limit-admission-oracle.ts`,
  ],
  ...[
    [`react`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-dependency-list`, `react-db/tests/conformance-oracle.test.tsx`],
    [`preact`, `preact-db/tests/conformance-oracle.test.ts`],
    [`vue`, `vue-db/tests/conformance-oracle.test.ts`],
    [`solid`, `solid-db/tests/conformance-oracle.test.tsx`],
    [`angular`, `angular-db/tests/conformance-oracle.test.ts`],
    [`svelte`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
  ].map(
    ([driver, owner]) =>
      [
        owner!,
        `framework.${driver}`,
        `result-shape`,
        `db/tests/conformance/result-shape-oracle.ts`,
      ] as const,
  ),
  ...[
    [`react`, `react-db/tests/conformance-oracle.test.tsx`],
    [`preact`, `preact-db/tests/conformance-oracle.test.ts`],
    [`vue`, `vue-db/tests/conformance-oracle.test.ts`],
    [`solid`, `solid-db/tests/conformance-oracle.test.tsx`],
    [`angular`, `angular-db/tests/conformance-oracle.test.ts`],
    [`svelte`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
  ].map(
    ([driver, owner]) =>
      [
        owner!,
        `framework.${driver}`,
        `binding-retention.retention-policy binding-retention.release binding-retention.retirement binding-retention.no-publication-after-unmount`,
        `db/tests/conformance/binding-retention-oracle.ts`,
      ] as const,
  ),
  ...[
    [`react`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-dependency-list`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-DbClient`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-Suspense`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-Suspense-DbClient`, `react-db/tests/conformance-oracle.test.tsx`],
    [`preact`, `preact-db/tests/conformance-oracle.test.ts`],
    [`vue`, `vue-db/tests/conformance-oracle.test.ts`],
    [`solid`, `solid-db/tests/conformance-oracle.test.tsx`],
    [`angular`, `angular-db/tests/conformance-oracle.test.ts`],
    [`svelte`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
    [`svelte-DbClient`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
  ].map(
    ([driver, owner]) =>
      [
        owner!,
        `framework.${driver}`,
        `window-history pending-window-history publication-window-history peer-window-history`,
        `db/tests/conformance/window-history-oracle.ts`,
      ] as const,
  ),
  ...[
    [`react`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-dependency-list`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-DbClient`, `react-db/tests/conformance-oracle.test.tsx`],
    [`preact`, `preact-db/tests/conformance-oracle.test.ts`],
    [`svelte-DbClient`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
  ].map(
    ([driver, owner]) =>
      [
        owner!,
        `framework.${driver}`,
        `keyed-admission`,
        `db/tests/conformance/window-history-oracle.ts`,
      ] as const,
  ),
  [`react-db/tests/client-window-oracle.test.tsx`, `react`, `client-window`],
  [
    `angular-db/tests/inject-input-oracle.test.ts`,
    `angular`,
    `inject-input.injection-context inject-input.invalid-input`,
  ],
  ...[
    [`react`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-dependency-list`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-DbClient`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-Suspense`, `react-db/tests/conformance-oracle.test.tsx`],
    [`react-Suspense-DbClient`, `react-db/tests/conformance-oracle.test.tsx`],
    [`preact`, `preact-db/tests/conformance-oracle.test.ts`],
    [`svelte-DbClient`, `svelte-db/tests/conformance-oracle.svelte.test.ts`],
  ].map(
    ([driver, owner]) =>
      [
        owner!,
        `framework.${driver}`,
        `immutable-key-history`,
        `db/tests/conformance/window-history-oracle.ts`,
      ] as const,
  ),
  [
    `svelte-db/tests/client-window-oracle.svelte.test.ts`,
    `svelte`,
    `client-window client-window-recovery`,
  ],
  [
    `db/tests/live-query-observer-hydration-oracle.property.test.ts`,
    `live-query-observer`,
    `hydration-subset-handoff.granular hydration-subset-handoff.wholesale`,
  ],
  [
    `react-db/tests/window-render-oracle.test.tsx`,
    `react`,
    `window-render window-retry-ownership`,
  ],
  [
    `react-db/tests/suspense-lifecycle-oracle.test.tsx`,
    `react`,
    `suspense-retry-history suspense-replacement-history suspense-preload-restart-history suspense-siblings`,
  ],
  [
    `react-db/tests/bound-schema-options-oracle.test.tsx`,
    `react.bound-schema-options`,
    `live suspense`,
  ],
  [
    `react-db/tests/cache-options-oracle.test.tsx`,
    `react.cache-options`,
    `client-render suspense-render server-render`,
  ],
  [
    `react-db/tests/descriptor-start-release-oracle.test.tsx`,
    `react.descriptor-start-release`,
    `live infinite suspense`,
  ],
  [
    `react-db/tests/source-id-reuse-oracle.test.tsx`,
    `react`,
    `source-id-inline-options source-id-deferred-release`,
  ],
  [
    `react-db/tests/cache-first-registration-oracle.test.tsx`,
    `react`,
    `cache-first-registration`,
  ],
  [
    `react-db/tests/suspense-local-options-oracle.test.tsx`,
    `react`,
    `suspense-local-options`,
  ],
  [
    `react-db/tests/suspense-indexing-config-oracle.test.tsx`,
    `react`,
    `suspense-indexing-config`,
  ],
  [`preact-db/tests/bound-options-oracle.test.ts`, `preact`, `bound-options`],
  [
    `preact-db/tests/bound-schema-options-oracle.test.ts`,
    `preact`,
    `bound-schema-options`,
  ],
  [
    `preact-db/tests/window-render-oracle.test.tsx`,
    `preact`,
    [
      `window-render.eager-derived-offset`,
      `window-render.eager-derived-limit`,
      `window-render.eager-derived-both`,
      `window-render.eager-keyed-offset`,
      `window-render.eager-keyed-limit`,
      `window-render.eager-keyed-both`,
      `window-render.on-demand-derived-offset`,
      `window-render.on-demand-derived-limit`,
      `window-render.on-demand-derived-both`,
      `window-render.on-demand-keyed-offset`,
      `window-render.on-demand-keyed-limit`,
      `window-render.on-demand-keyed-both`,
    ].join(` `),
  ],
  [
    `react-db/tests/ssr-effects-oracle.test.ts`,
    `react`,
    [
      `ssr-effects-react18-ordinary-provider ssr-effects-react18-ordinary-explicit`,
      `ssr-effects-react18-suspense-provider ssr-effects-react18-suspense-explicit`,
      `ssr-effects-react18-standalone ssr-effects-react18-supplied`,
      `ssr-effects-current-ordinary-provider ssr-effects-current-ordinary-explicit`,
      `ssr-effects-current-suspense-provider ssr-effects-current-suspense-explicit`,
      `ssr-effects-current-standalone ssr-effects-current-supplied`,
      `ssr-effects-react18-disabled ssr-effects-current-disabled`,
    ].join(` `),
  ],
  [
    `../scripts/run-budget-oracle.property.test.js`,
    `scripts`,
    `run-budget run-budget-reexported run-budget-every-source run-budget-support-only`,
  ],
  [`../scripts/lint-scope-oracle.property.test.js`, `scripts`, `lint-scope`],
  [
    `../scripts/unit-test-ratchet-oracle.property.test.js`,
    `scripts`,
    `unit-test-ratchet`,
  ],
  [
    `../scripts/package-names-oracle.property.test.js`,
    `scripts`,
    `package-names`,
  ],
  [
    `../scripts/publish-history-oracle.property.test.js`,
    `scripts`,
    `publish-command`,
  ],
  [
    `../scripts/publish-http-oracle.property.test.js`,
    `scripts`,
    `publish-http`,
  ],
  [
    `../scripts/strip-oracle-probes-oracle.property.test.js`,
    `scripts`,
    `strip-oracle-probes`,
  ],
  [
    `../scripts/release-history-oracle.property.test.js`,
    `scripts`,
    `release-version release-seed-failure`,
  ],
  [
    `db/tests/ssr-stream-record-wait-oracle.test.ts`,
    `ssr`,
    `stream-record-lifetime`,
  ],
  [
    `db/tests/live-query-cache-lifecycle-oracle.test.ts`,
    `live-query`,
    `cache-claim-lifecycle`,
  ],
  [
    `db/tests/live-query-cache-options-oracle.test.ts`,
    `live-query`,
    `cache-option-admission`,
  ],
  [
    `db/tests/live-query-preload-indexing-oracle.test.ts`,
    `live-query`,
    `preload-indexing`,
  ],
  [
    `db/tests/live-query-deferred-acquisition-oracle.test.ts`,
    `live-query`,
    `start-handoff deferred-sibling`,
  ],
  [
    `db/tests/query/pooled-live-query-gc-oracle.test.ts`,
    `pooled-live-query`,
    `late-cleanup bootstrap-ownership cleanup-peers cleanup-admission`,
  ],
  [
    `react-db/tests/descriptor-query-binding-oracle.test.tsx`,
    `react`,
    `descriptor-error-surface descriptor-ownership ssr-ordinary ssr-infinite ssr-stream-cut`,
  ],
  [
    `react-db/tests/ssr-runtime-error-handoff-oracle.test.tsx`,
    `react`,
    `ssr-runtime-ordinary ssr-runtime-infinite ssr-runtime-ordinary.cases ssr-runtime-infinite.cases`,
  ],
  [
    `svelte-db/tests/ssr-snapshot-admission-oracle.svelte.test.ts`,
    `svelte`,
    `ssr-snapshot ssr-snapshot.cases`,
  ],
  [
    `svelte-db/tests/ssr-snapshot-handoff-oracle.svelte.test.ts`,
    `svelte`,
    `ssr-handoff ssr-handoff.cases ssr-receiving-reader ssr-receiving-reader.cases`,
  ],
  [
    `svelte-db/tests/ssr-runtime-error-oracle.svelte.test.ts`,
    `svelte`,
    `ssr-runtime-errors ssr-runtime-errors.cases`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-options.test.ts`,
    `persisted-options`,
    `types.core utilities.core`,
    `db-sqlite-persistence-core/tests/persisted-options-type-oracle.ts`,
  ],
  [
    `browser-db-sqlite-persistence/tests/persisted-options.test.ts`,
    `persisted-options`,
    `types.browser utilities.browser`,
    `db-sqlite-persistence-core/tests/persisted-options-type-oracle.ts`,
  ],
  [
    `db/tests/live-query-observer-snapshot-oracle.property.test.ts`,
    `live-query-observer`,
    `retained-snapshot snapshot-health row-container-sharing capture-paths record-shape sparse-array`,
  ],
  [
    `db/tests/cleanup-queue-oracle.property.test.ts`,
    `cleanup-queue`,
    `history`,
  ],
  [
    `db/tests/SortedMap-oracle.test.ts`,
    `sorted-map`,
    `key ascending descending regressions reach-calibration`,
  ],
  [
    `db/tests/replay-guard-calibration.fixture.test.ts`,
    `oracle-replay`,
    `calibration`,
  ],
  [
    `db/tests/replay-enumerated-oracle.fixture.test.ts`,
    `oracle-replay`,
    `enumerated-calibration enumerated-calibration-neighbor`,
  ],
  [`db/tests/oracle-replay-routes-oracle.test.ts`, `oracle-replay`, `routes`],
  [
    `db-ivm/tests/structural-identity-oracle.property.test.ts`,
    `structural-identity`,
    `equal-representations independent-values`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `sqlite-persistence`,
    `source-fifo-order abort-graph owner-isolation open-transaction-boundary`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-source-fifo-sqlite-oracle.test.ts`,
    `sqlite-persistence.source-fifo-order`,
    `node-sqlite`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `sqlite-persistence.source-publication`,
    `recording`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-source-fifo-sqlite-oracle.test.ts`,
    `sqlite-persistence.source-publication`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/persisted-source-fifo-oracle.browser.test.ts`,
    `sqlite-persistence.source-publication`,
    `chromium-opfs`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `sqlite-persistence.source-claim-boundary`,
    `recording`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-source-fifo-sqlite-oracle.test.ts`,
    `sqlite-persistence.source-claim-boundary`,
    `node-sqlite`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/persisted-source-fifo-oracle.browser.test.ts`,
    `sqlite-persistence.source-claim-boundary`,
    `chromium-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/persisted-source-fifo-oracle.browser.test.ts`,
    `sqlite-persistence.source-fifo-order`,
    `chromium-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/resume-row-projection-oracle.browser.test.ts`,
    `sqlite-resume.row-projection`,
    `chromium-opfs`,
  ],
  [
    `db/tests/optimistic-transaction-oracle.property.test.ts`,
    `collection-state`,
    `mixed-transaction same-key`,
  ],
  [
    `db/tests/index-update-oracle.property.test.ts`,
    `index-update`,
    `reference-model nullish-membership exact-identity custom-comparator`,
  ],
  [
    `db/tests/cursor-oracle.property.test.ts`,
    `cursor`,
    `scalar-continuation exact-width exact-local-order partial-width partial-local-order repeat-construction`,
  ],
  [
    `db/tests/optimistic-history-outcomes-oracle.test.ts`,
    `collection-state`,
    `optimistic-outcomes`,
  ],
  [
    `db/tests/query/ir-stable-identity-oracle.test.ts`,
    `ir-identity`,
    `canonical-expressions reference-expressions membership-set lexical-aliases projected-results output-denotation union-output-aliases reference-queries`,
  ],
  [
    `db/tests/query/identity-output-shape-oracle.test.ts`,
    `query-identity`,
    `compiled-output equality-partition`,
  ],
  [
    `trailbase-db-collection/tests/lifecycle-oracle.property.test.ts`,
    `trailbase`,
    `lifecycle lifecycle.persisted-hydration.controlled lifecycle.persisted-hydration.node-sqlite`,
  ],
  [
    `query-db-collection/tests/ownership-lifecycle.oracle.test.ts`,
    `query-db.ownership`,
    `reacquisition startup-retirement cold-startup-retirement published-owners direct-lifetime direct-order overlap`,
  ],
  [
    `query-db-collection/tests/ownership-settlement.oracle.test.ts`,
    `query-db.ownership`,
    `application-failure cold-refetch sync-start-refusal handler-failure empty-result reentrant-receipt invalid-result deferred-result deferred-cleanup recovered-result eager-recovery retained-invalid overlapping-deferral independent-result`,
  ],
  [
    `query-db-collection/tests/ownership-bottom.oracle.test.ts`,
    `query-db.ownership`,
    `older-fetch-merge retained-empty-work cold-owner-work superseded-result`,
  ],
  [
    `query-db-collection/tests/ownership-upper.oracle.test.ts`,
    `query-db.ownership`,
    `explicit-refetch refresh-overlap handler-identity work`,
  ],
  [
    `query-db-collection/tests/ownership-confirmation.oracle.test.ts`,
    `query-db.ownership`,
    `mutation-confirmation post-handler`,
  ],
  [
    `query-db-collection/tests/persisted-precedence-oracle.test.ts`,
    `query`,
    `persisted-write-precedence`,
  ],
  [
    `query-db-collection/tests/retained-scoped-hydration-oracle.test.ts`,
    `query`,
    `retained-scoped-hydration cached-peer-claim`,
  ],
  ...[`rxdb`, `powersync`].map(
    (adapter) =>
      [
        `${adapter}-db-collection/tests/eager-reload-conformance-oracle.property.test.ts`,
        `adapter.${adapter}`,
        `eager-reload`,
      ] as const,
  ),
  ...[`rxdb`, `powersync`].map(
    (adapter) =>
      [
        `${adapter}-db-collection/tests/persisted-capability-conformance-oracle.test.ts`,
        `adapter.${adapter}.capability`,
        `controlled node-sqlite`,
        `db-adapter-conformance/tests/persisted-capability-oracle-suite.ts`,
      ] as const,
  ),
  [
    `electric-db-collection/tests/electric-descriptor-isolation-oracle.test.ts`,
    `electric`,
    `persisted-tag-history bound-descriptor-history`,
  ],
  [
    `electric-db-collection/tests/electric-oracle.property.test.ts`,
    `electric`,
    `match-reentry publication-epoch-convergence persistence-interleaving`,
  ],
  [
    `electric-db-collection/e2e/sql-predicate-semantics-oracle.e2e.test.ts`,
    `electric`,
    `sql-predicate-semantics`,
  ],
  [
    `electric-db-collection/tests/electric-recovery-oracle.test.ts`,
    `electric-recovery`,
    `publication-stream-convergence`,
  ],
  [
    `electric-db-collection/tests/electric-sdk-delivery-oracle.property.test.ts`,
    `electric`,
    `sdk-snapshot-delivery sdk-dnf-membership sdk-source-release sdk-rotation-release`,
  ],
  [
    `db/tests/collection-sync-reentrancy-oracle.test.ts`,
    `collection-sync`,
    `reentrant-drain`,
  ],
  [
    `db/tests/collection-gc-transaction-oracle.property.test.ts`,
    `collection-lifecycle`,
    `gc-persisting-transaction`,
  ],
  [
    `db/tests/collection-gc-mutation-oracle.property.test.ts`,
    `collection-lifecycle`,
    `gc-mutation-shapes`,
  ],
  [
    `db/tests/collection-state-retention-oracle.property.test.ts`,
    `collection-state`,
    `retention optimistic-history optimistic-history-partial accepted-snapshot.before-delete accepted-snapshot.during-delete accepted-snapshot.after-rollback`,
  ],
  [
    `db/tests/change-event-history-oracle.test.ts`,
    `collection-state`,
    `change-event-history eager-index-history`,
  ],
  [
    `db/tests/collection-metadata-publication-oracle.property.test.ts`,
    `collection-publication`,
    `metadata-only metadata-cancellation`,
  ],
  [
    `db/tests/collection-subscription-lifecycle-publication-oracle.property.test.ts`,
    `subscription-lifecycle`,
    `publication-history restart-publication`,
  ],
  [
    `db/tests/collection-subscription-lifecycle-history-oracle.property.test.ts`,
    `subscription-lifecycle`,
    `history-statistics async-history constructed-history sync-history demand-change release-return callback-boundary restart-callback-demand loader-quiescence`,
  ],
  [
    `db/tests/source-health-oracle.test.ts`,
    `source-health`,
    `history required-history on-demand lazy-demand request-errors initial-load`,
  ],
  [
    `db/tests/source-health-initial-load-oracle.browser.test.ts`,
    `source-health`,
    `initial-load.chromium`,
  ],
  [
    `db/tests/query/live-query-dependency-publication-oracle.test.ts`,
    `live-query-dependency`,
    `atomic-publication`,
  ],
  [
    `db/tests/query/live-query-result-multiplicity-oracle.test.ts`,
    `live-query-result`,
    `multiplicity`,
  ],
  [
    `db/tests/collection-subscription-lifecycle-oracle.test.ts`,
    `subscription-lifecycle`,
    `async-statistics async-restart notification-error`,
  ],
  [
    `db/tests/collection-subscription-replay-oracle.property.test.ts`,
    `subscription-replay`,
    `completion sequential restart same-tick shared optimistic`,
  ],
  [
    `db/tests/d2-source-reconciliation-oracle.property.test.ts`,
    `d2-source`,
    `exact-retractions changed-restart disjoint-commutation`,
  ],
  [
    `db/tests/query/cold-join-reconciliation-oracle.test.ts`,
    `cold-join`,
    `reconciliation compound`,
  ],
  [
    `db/tests/live-query-observer-history-oracle.property.test.ts`,
    `live-query-observer`,
    `granular-history wholesale-history partial-attach release-failure hydration-error-timing`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-resume-snapshot-oracle.test.ts`,
    `sqlite-resume`,
    `startup-generation source-progress startup-corpus`,
  ],
  [
    `db/tests/query/compiler/group-by-pipeline-oracle.test.ts`,
    `compiler.group-by`,
    `batch`,
  ],
  [
    `db/tests/query/derived-delete-reconciliation-oracle.test.ts`,
    `derived-publication`,
    `membership-work membership-work-fixed`,
  ],
  [
    `db/tests/query/includes-collection-oracle.property.test.ts`,
    `includes-collection`,
    `relationship-history public-key-order layout-swap optimistic-child-history held-ordered-repair-hidden-winner held-ordered-repair-work`,
  ],
  [
    `db/tests/query/includes-cross-formulation-oracle.property.test.ts`,
    `includes-cross-formulation`,
    `reference-context reference-key symbol-group-route equivalence ordered-window`,
  ],
  [
    `db/tests/query/includes-optimistic-oracle.property.test.ts`,
    `includes-optimistic`,
    `rekey-detach rekey-rollback descendant-rollback ancestor-rollback confirm-same-route confirm-different-route sibling-route-rollback repeated-history`,
  ],
  [
    `db/tests/query/includes-oracle.property.test.ts`,
    `includes`,
    `scenario-statistics incremental-history nested-scalar-materialization alpha-renaming scoped-alpha-renaming optimistic-convergence bucket-collisions`,
  ],
  [
    `db/tests/query/includes-query-shape-oracle.test.ts`,
    `includes-query-shape`,
    `correlation multiplicity nullable`,
  ],
  [
    `db/tests/query/includes-work-counter-oracle.test.ts`,
    `includes-work`,
    `correlated-links join-free join-targets projection-payload`,
  ],
  [
    `db/tests/query/includes-publication-oracle.test.ts`,
    `includes-publication`,
    `child-scalar parent-route atomic-parent-replacement optimistic-rollback`,
  ],
  [
    `db/tests/query/includes-temporal-oracle.test.ts`,
    `includes-temporal`,
    `demand-scheduling release-reentry partial-values`,
  ],
  [
    `db/tests/query/load-subset-joint-replay-oracle.property.test.ts`,
    `load-subset`,
    `joint-replay joint-replay-raw-composition`,
  ],
  [
    `db/tests/query/load-subset-oracle.property.test.ts`,
    `load-subset`,
    `exact-completion exact-inflight rejected-waiter`,
  ],
  [
    `db/tests/query/ordered-lifecycle-oracle.property.test.ts`,
    `ordered-work`,
    `lifecycle nullable-lifecycle`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `consumer-parity joined-replay-refill preexisting-joined-window eager-indexed-window eager-joined-window eager-joined-gap eager-full-join eager-held-load eager-proven-report eager-unindexed-refetch source-predicate-exit-refill`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `ready-fallback-scan`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `date-accessor-distinct-demand date-accessor-exhaustion`,
    `db/tests/query/ordered-date-accessor-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `date-accessor-exhaustion`,
    `query-db-collection/tests/ordered-date-accessor-receiving-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `date-proven-report`,
    `db/tests/query/ordered-date-report-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `date-proven-report`,
    `query-db-collection/tests/ordered-date-report-receiving-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `date-leading-tie-move`,
    `query-db-collection/tests/ordered-date-move-receiving-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `date-indexed-boundary`,
    `db/tests/query/ordered-date-work-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `indexed-window-move leading-tie-move-offset`,
    `db/tests/query/ordered-window-move-work-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `source-prefix-transitions established-boundary-transitions`,
    `db/tests/query/ordered-prefix-transition-oracle.ts`,
  ],
  [
    `db/tests/query/ordered-work-oracle.property.test.ts`,
    `ordered-work`,
    `nullish-startup-window`,
    `db/tests/query/ordered-nullish-startup-oracle.ts`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db.nullish-startup-window`,
    `static function`,
  ],
  [
    `db/tests/query/load-subset-replay-refinement-oracle.test.ts`,
    `replay`,
    `ordered-window-faults ordered-failed-replay ordered-preload-recovery ordered-window-continuation release-error-publication keyed-request-failures subscription-demand-origin new-sibling-demand sibling-settlement-order subscription-error-order subscription-success-scope truncate-boundary-provenance`,
    `db/tests/query/load-subset-replay-refinement-oracle.ts`,
  ],
  [
    `db/tests/query/pagination-oracle.property.test.ts`,
    `pagination`,
    `multi-order nullable-cursor pending-mutation pending-history ordered-window window-transition async-cursor exhausted-forward-fixed-point`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `retained-demand`,
  ],
  // Owners of properties that a module names and a host file runs carry
  // that module as the fourth element.
  ...[`electric`, `trailbase`, `rxdb`, `powersync`].map(
    (adapter) =>
      [
        `${adapter}-db-collection/tests/persisted-startup-conformance-oracle.property.test.ts`,
        `adapter.${adapter}`,
        `persisted-startup`,
      ] as const,
  ),
  [
    `convex-db-collection/tests/persisted-startup-conformance-oracle.property.test.ts`,
    `adapter.convex`,
    `persisted-startup`,
  ],
  [
    `query-db-collection/tests/persisted-startup-conformance-oracle.test.ts`,
    `query`,
    `startup-ownership`,
  ],
  [
    `query-db-collection/tests/cursor-pagination.no-peek.test.ts`,
    `cursor-pagination`,
    `no-peek`,
  ],
  [
    `query-db-collection/tests/cursor-pagination.oracle.test.ts`,
    `cursor-pagination`,
    `history backend-ownership partition reset failure`,
  ],
  [
    `query-db-collection/tests/cursor-pagination.cache-oracle.test.ts`,
    `cursor-pagination`,
    `cache defaults cancellation`,
  ],
  [
    `query-db-collection/tests/cursor-pagination.boundary-oracle.test.ts`,
    `cursor-pagination`,
    `nested-cancellation reader-abort`,
  ],
  [
    `query-db-collection/tests/cursor-pagination-oracle.integration.test.ts`,
    `cursor-pagination`,
    `manual-write`,
  ],
  [
    `query-db-collection/tests/cursor-pagination.publication-oracle.test.ts`,
    `cursor-pagination`,
    `refresh-publication protocol-publication slice-work`,
  ],
  [
    `query-db-collection/tests/refetch-ordered-prefix-oracle.test.ts`,
    `query-db`,
    `refetch-ordered-prefix refetch-held-page-end refetch-held-report`,
  ],
  [
    `db/tests/query/ordered-source-loader-state-oracle.test.ts`,
    `ordered-loader`,
    `request-authority resumed-repair-failure ordinary-prefix-retirement pending-ordinary-successor pending-partial-window-successor stale-finite-release-error boundary-read-failure unproven-report replay-continuation replay-settlement replay-retirement retirement-invalidation retirement-receiver repair-completion-source-facts late-finite-retirement-receiver late-finite-failed-supersession late-finite-native-graph-supersession synchronous-start-failure synchronous-start-failure-publication synchronous-report-host-fault synchronous-start-failure-unhandled synchronous-start-failure-no-request replay-abort late-answer-after-abort truncate-during-start dispose-in-retry stale-abort-keeps-pending repair-completion-after-invalidation repair-completion-repeated-boundary covering-replay-transport-failure`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-core-adapter-cli-runtime.test.ts`,
    `sqlite-persistence`,
    `binding-capacity binding-capacity.corpus binding-capacity.transaction binding-capacity.root-limit binding-capacity.scalar-stress`,
    `db-sqlite-persistence-core/tests/sqlite-core-adapter-oracle.test.ts`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-core-adapter-cli-runtime.test.ts`,
    `sqlite-resume`,
    `baseline-lineage baseline-lineage.external-metadata baseline-lineage.calibration`,
    `db-sqlite-persistence-core/tests/sqlite-core-adapter-oracle.test.ts`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-resume-snapshot-oracle.test.ts`,
    `sqlite-ordinary`,
    `write-history independent-work`,
    `db-sqlite-persistence-core/tests/ordinary-transaction-work-oracle.ts`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `sqlite-persistence`,
    `request-local-failure-buffered-source`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `follower-remote-demand`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `generation-notice`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-oracle.test.ts`,
    `persistence`,
    `validation-seed-authority retired-validation-seed-authority`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-optimistic-history-oracle.property.test.ts`,
    `sqlite-persistence`,
    `optimistic-history`,
  ],
  [
    `db-sqlite-persistence-core/tests/collection-setup-reopen-oracle.test.ts`,
    `sqlite-persistence`,
    `setup-reopen`,
  ],
  [
    `db/tests/mutation-handler-types-oracle.test.ts`,
    `adapter`,
    `handler-types`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-resume-snapshot-oracle.test.ts`,
    `sqlite-resume`,
    `managed-claim-read managed-claim-read.cases retired-storage retired-storage.cases`,
  ],
  [
    `db-sqlite-persistence-core/tests/persisted-demand-coverage-campaign-oracle.test.ts`,
    `persisted-demand-coverage`,
    `history required`,
  ],
  [
    `trailbase-db-collection/tests/lifecycle-oracle.property.test.ts`,
    `trailbase`,
    `page-event`,
  ],
  [
    `browser-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `class`,
  ],
  [
    `browser-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `reconciliation.browser-node writer-wait.browser-node`,
  ],
  [
    `electron-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `reconciliation.electron-node writer-wait.electron-node`,
  ],
  [
    `electron-db-sqlite-persistence/tests/reload-class-oracle.electron.e2e.test.ts`,
    `sqlite-reload`,
    `reconciliation.electron-app writer-wait.electron-app`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/reload-reconciliation-oracle.browser.test.ts`,
    `sqlite-reload`,
    `reconciliation.chromium-opfs writer-wait.chromium-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/tests/electric-source-delivery-sdk-oracle.test.ts`,
    `browser`,
    `electric-source-delivery-sdk electric-reset-delivery-sdk`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk-oracle.browser.test.ts`,
    `browser`,
    `electric-source-delivery-sdk.opfs electric-reset-delivery-sdk.opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-covered-delivery-oracle.browser.test.ts`,
    `browser`,
    `electric-covered-delivery.postgres-opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-interleaved-delivery-oracle.browser.test.ts`,
    `browser`,
    `electric-interleaved-source-publication.opfs`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/electric-source-prefix-oracle.browser.test.ts`,
    `browser`,
    `electric-source-prefix.postgres-opfs`,
  ],
  [
    `db-sqlite-persistence-core/tests/eager-reload-peer-publication-oracle.test.ts`,
    `persistence`,
    `eager-reload-peer-publication`,
  ],
  [
    `db-sqlite-persistence-core/tests/scoped-recovery-peer-publication-oracle.test.ts`,
    `persistence`,
    `scoped-recovery-peer-publication`,
  ],
  [
    `browser-db-sqlite-persistence/tests/multi-tab-electric-oracle.test.ts`,
    `browser`,
    `multi-tab-reserved-history electric-source-prefix electric-interleaved-source-publication electric-overlap-recovery-baseline electric-recovery-notices electric-retired-fetch-health electric-resumed-partial-after-peer-delete`,
  ],
  [
    `electron-db-sqlite-persistence/tests/reload-class-oracle.test.ts`,
    `sqlite-reload`,
    `class.electron`,
  ],
  [
    `db/tests/query/where-predicate-publication-oracle.property.test.ts`,
    `where-predicate`,
    `publication manual-virtual-index`,
  ],
  [
    `db/tests/query/custom-index-order-selection-oracle.test.ts`,
    `live-query`,
    `output-indexing`,
  ],
  [
    `db/tests/query/join-result-key-oracle.property.test.ts`,
    `join-result-key`,
    `pairs whole-source whole-source-matrix`,
  ],
  [
    `db/tests/query/public-container-copy-oracle.test.ts`,
    `query`,
    `public-container-copy`,
  ],
  [
    `db/tests/query/group-result-key-oracle.property.test.ts`,
    `group-result-key`,
    `groups`,
  ],
  [
    `db/tests/query/pooled-live-query-oracle.property.test.ts`,
    `pooled-live-query`,
    `publication`,
  ],
  [
    `db/tests/flat-change-tracking-oracle.property.test.ts`,
    `flat-change-tracking`,
    `equivalence`,
  ],
  [
    `db/tests/local-storage-value-fidelity-oracle.property.test.ts`,
    `local-storage`,
    `value-fidelity`,
  ],
  [`db/tests/local-storage-peers-oracle.test.ts`, `local-storage`, `peers`],
  [
    `db/tests/local-storage-write-order-oracle.test.ts`,
    `local-storage`,
    `write-order`,
    `db/tests/local-storage-write-order-oracle.ts`,
  ],
  [
    `db/tests/query/bucket-facade-rollback-oracle.property.test.ts`,
    `bucket-facade`,
    `rollback-history`,
  ],
  [
    `db/tests/query/aggregate-select-oracle.property.test.ts`,
    `aggregate`,
    `select-shapes select-structural select-required`,
  ],
  [
    `db/tests/query/compiler/in-evaluator-oracle.property.test.ts`,
    `evaluators`,
    `in`,
  ],
  [
    `db/tests/transaction-ownership-oracle.property.test.ts`,
    `transaction-ownership`,
    `settlement-release`,
  ],
  [
    `db/tests/query/includes-work-counter-oracle.test.ts`,
    `includes-work`,
    `ordered-window`,
  ],
  [
    `db/tests/reverse-index-oracle.property.test.ts`,
    `reverse-index`,
    `reads requested-null-placement large-reads reader-routes range-capabilities table-range-capabilities`,
  ],
  [
    `db/tests/optimistic-history-oracle.property.test.ts`,
    `optimistic-history`,
    `core`,
  ],
  [
    `db/tests/live-query-observer-hydration-oracle.property.test.ts`,
    `live-query-observer`,
    `hydration-terminal`,
  ],
  [
    `db/tests/notification-laws-oracle.test.ts`,
    `notification-laws`,
    `query-publications publication-histories corrupt-prior-values`,
  ],
  [
    `db/tests/proxy-detachment-contract-oracle.test.ts`,
    `proxy`,
    `ordinary-field-copies json-data-keys`,
  ],
  [
    `db-ivm/tests/operators/topKWithFractionalIndex-oracle.test.ts`,
    `ivm`,
    `topk-cyclic-payloads-array topk-cyclic-payloads-grouped topk-outer-join-replacements-array topk-outer-join-replacements-grouped topk-fractional-keyed-array topk-fractional-keyed-grouped`,
  ],
  // Owners of the replays that moved to the shared variables.
  [
    `browser-db-sqlite-persistence/tests/opfs-worker-diagnostics-oracle.test.ts`,
    `opfs-worker`,
    `diagnostics`,
  ],
  [
    `db/tests/indexed-db/cross-tab-history-oracle.test.ts`,
    `indexeddb`,
    `cross-tab-history`,
  ],
  [`db/tests/proxy-oracle.test.ts`, `proxy`, `callback-history`],
  [
    `db/e2e/indexed-db/cross-tab-witness.spec.ts`,
    `indexeddb`,
    `browser-native-history`,
  ],
  [
    `db/tests/indexed-db/pending-history-oracle.test.ts`,
    `indexeddb`,
    `pending-history`,
  ],
  [
    `db/tests/proxy-revert-oracle.property.test.ts`,
    `proxy`,
    `revert-history revert-signed-zero revert-nested-round-trips revert-class-writes revert-partial-reverts revert-native-histories`,
  ],
  [
    `db/tests/proxy-native-methods-oracle.property.test.ts`,
    `proxy`,
    `native-array-methods native-typed-methods`,
    `db/tests/proxy-native-methods-fixture.ts`,
  ],
  [
    `db-ivm/tests/hash-identity-oracle.property.test.ts`,
    `ivm`,
    `hash-identity hash-identity-shared hash-caps hash-dense-array-sorts hash-reference-leaves`,
  ],
  [
    `db-ivm/tests/hash-identity-cycles-oracle.property.test.ts`,
    `ivm`,
    `hash-identity-cycles`,
  ],
  [
    `db-ivm/tests/hash-identity-hidden-oracle.property.test.ts`,
    `ivm`,
    `hash-identity-hidden`,
  ],
  [
    `db-ivm/tests/multiset-consolidate-oracle.property.test.ts`,
    `ivm`,
    `multiset-consolidate`,
  ],
  [
    `electric-db-collection/tests/electric-oracle.property.test.ts`,
    `electric`,
    `adapter-failure-policy design-convergence durable-prefix initial-tagged-move-outs invalid-resume-partition metadata-merge-complete-state process-grammar source-ledger-calibration publication-before-persistence queued-presence-order resume-metadata-merge retry-decision retry-renewed-hold subset-request-row-validity synthetic-batch-partition valid-batch-partition`,
  ],
  [
    `electric-db-collection/tests/pg-serializer-oracle.property.test.ts`,
    `pg-serializer`,
    `array-determinism bigint-round-trip bigint-text boolean-array-contents boolean-round-trip boolean-tokens date-iso date-round-trip double-round-trip integer-array-contents integer-array-format integer-round-trip integer-text mixed-array-contents nullish-array-contents scalar-determinism string-array-contents string-escaping string-idempotent string-passthrough`,
  ],
  [
    `electric-db-collection/tests/pg-serializer.test.ts`,
    `pg-serializer`,
    `nullish-empty`,
  ],
  [
    `db-ivm/tests/index-refinement-oracle.property.test.ts`,
    `ivm`,
    `index-refinement index-bucket-promotion index-update-work index-atomic-promotion index-hash-collision index-deep-cached-values index-get-snapshot index-append-rejection`,
  ],
  [
    `offline-transactions/tests/KeyScheduler-oracle.property.test.ts`,
    `offline`,
    `key-scheduler-fifo-ledger`,
  ],
  [
    `offline-transactions/tests/interruption-settlement-oracle.property.test.ts`,
    `offline`,
    `interruption-settlement`,
  ],
  [
    `offline-transactions/tests/interruption-settlement-oracle.property.test.ts`,
    `offline`,
    `disposal-handoff disposal-issued-handoff disposal-review-boundaries disposal-handoff-resources`,
    `offline-transactions/tests/interruption-handoff-oracle.ts`,
  ],
  [
    `offline-transactions/tests/interruption-settlement-oracle.property.test.ts`,
    `offline`,
    `settled-id-window`,
    `offline-transactions/tests/settled-id-window-oracle.ts`,
  ],
  [
    `offline-transactions/tests/interruption-settlement-oracle.property.test.ts`,
    `offline`,
    `executor-api executor-controls`,
    `offline-transactions/tests/executor-api-oracle.ts`,
  ],
  [
    `offline-transactions/tests/interruption-settlement-oracle.property.test.ts`,
    `offline`,
    `executor-coordination-lifecycle executor-connectivity-barrier`,
    `offline-transactions/tests/executor-lifecycle-oracle.ts`,
  ],
  [
    `query-db-collection/tests/offline-executor-refresh-oracle.test.ts`,
    `offline`,
    `executor-connectivity-query-db`,
  ],
  [
    `offline-transactions/tests/executor-environment-oracle.property.test.ts`,
    `offline`,
    `executor-environment`,
    `offline-transactions/tests/executor-environment-oracle.ts`,
  ],
  [
    `offline-transactions/tests/fifo-retry-oracle.property.test.ts`,
    `offline`,
    `fifo-retry`,
  ],
  [
    `offline-transactions/tests/leadership-replay-oracle.property.test.ts`,
    `offline`,
    `leadership.serial-work leadership.report leadership.delayed-read leadership.startup leadership.stale-read leadership.storage-failure`,
  ],
  [
    `offline-transactions/tests/transaction-serializer-oracle.property.test.ts`,
    `offline`,
    `serializer.mutation-wire serializer.date-marker serializer.version-two`,
    `offline-transactions/tests/transaction-serializer-oracle.ts`,
  ],
  [
    `offline-transactions/tests/transaction-serializer-oracle.property.test.ts`,
    `offline`,
    `serializer.malformed-object serializer.mutation-codec`,
  ],
  [
    `offline-transactions/tests/transaction-settlement-oracle.property.test.ts`,
    `offline`,
    `settlement.transaction settlement.retry-record settlement.admission settlement.retry-decision`,
  ],
  [
    `react-native-db-sqlite-persistence/tests/op-sqlite-driver-oracle.test.ts`,
    `op-sqlite`,
    `columnar-sql-aliases result-carrier-equivalence write-marker-aliases`,
  ],
  [
    `node-db-sqlite-persistence/tests/expression-index-oracle.test.ts`,
    `sqlite-persistence`,
    `expression-index bigint-roundtrip bigint-rejection expression-index.large-number expression-index.fixed-filter expression-index.native-identity expression-index.native-polarity`,
  ],
  [
    `browser-db-sqlite-persistence/tests/opfs-page-lifecycle-oracle.test.ts`,
    `opfs`,
    `page-lifecycle mixed-execute terminal-event close failure-cleanup`,
  ],
  [
    `browser-db-sqlite-persistence/tests/opfs-request-order-oracle.test.ts`,
    `opfs`,
    `request-order step-busy`,
  ],
  [
    `db-ivm/tests/hash-failure-retry-oracle.property.test.ts`,
    `ivm`,
    `hash-failure-retry`,
  ],
  [`db-ivm/tests/hash-graph-oracle.property.test.ts`, `ivm`, `hash-graph`],
  [
    `db-ivm/tests/hash-mixed-graph-oracle.property.test.ts`,
    `ivm`,
    `hash-mixed-graph`,
  ],
  [`db-ivm/tests/hash-oracle.property.test.ts`, `ivm`, `hash-value`],
  [
    `db-ivm/tests/incrementalization-law-oracle.property.test.ts`,
    `ivm`,
    `incrementalization-law`,
  ],
  [
    `db-ivm/tests/distinct-incrementalization-oracle.property.test.ts`,
    `ivm`,
    `distinct-collisions distinct-collisions-tuple`,
  ],
  [
    `db-ivm/tests/distinct-representative-oracle.property.test.ts`,
    `ivm`,
    `distinct-representatives distinct-representatives-unit-split`,
  ],
  [
    `db/tests/query/distinct-collision-oracle.test.ts`,
    `query`,
    `distinct-collisions distinct-collisions-ordered`,
  ],
  [
    `db-ivm/tests/operators/topk-batch-contract-oracle.test.ts`,
    `ivm`,
    `topk-batch-relations topk-batch-file-independent topk-batch-shared-subtrees topk-batch-unrelated-payloads topk-batch-long-cancellation`,
  ],
  [
    `db-ivm/tests/operators/fractional-index-oracle.test.ts`,
    `ivm`,
    `fractional-key-bounds`,
  ],
  [
    `db-ivm/tests/operators/topk-support-window-oracle.test.ts`,
    `ivm`,
    `topk-hook-pending-support topk-comparator-row-admission topk-support-window topk-default-support topk-numeric-window topk-negative-window-array topk-negative-window-grouped topk-negative-window-orderBy topk-small-flush-result-support topk-small-flush-native-return`,
  ],
  [
    `db-sqlite-persistence-core/tests/sqlite-boolean-arity-oracle.test.ts`,
    `sqlite-persistence`,
    `boolean-arity`,
  ],
  [`db/tests/btree-map-oracle.test.ts`, `btree-map`, `history`],
  [
    `db/tests/indexed-db/persistence-oracle.test.ts`,
    `indexeddb`,
    `settled-history`,
  ],
  [`db/tests/query/compiler/evaluators-oracle.test.ts`, `evaluators`, `like`],
  [
    `db/tests/db-client-hydration-authority-oracle.test.ts`,
    `db-client-hydration`,
    `held-metadata-authority queued-truncate-authority open-write-intent sync-write-admission`,
  ],
  [
    `db/tests/collection-index-value-oracle.test.ts`,
    `collection-index`,
    `runtime-metadata cursor-capability`,
  ],
  [
    `db/tests/query/subquery-user-value-oracle.test.ts`,
    `subquery`,
    `public-parent-routing include-payload-projection`,
  ],
  [
    `query-db-collection/tests/reload-housekeeping-oracle.test.ts`,
    `query-db.retention`,
    `startup-expiry-race startup-scan-refusal`,
  ],
  [
    `db/tests/query/ordered-runtime-startup-oracle.test.ts`,
    `ordered-runtime`,
    `startup initial-cut window-startup`,
  ],
  [
    `db/tests/query/compiler/cold-public-ir-oracle.test.ts`,
    `evaluators`,
    `cold-public-ir`,
  ],
  [
    `db/tests/sync-metadata-session-oracle.property.test.ts`,
    `sync-metadata-session`,
    [
      `flat nested seeds seeds-full nested-seeds nested-conflicts`,
      `flat.hold-invariance nested.hold-invariance seeds.hold-invariance`,
      `seeds-full.hold-invariance nested-seeds.hold-invariance`,
      `nested-conflicts.hold-invariance flat.key-independence`,
      `nested.key-independence seeds.key-independence`,
      `nested-seeds.key-independence nested-conflicts.key-independence`,
      `seeds.seed-order nested-seeds.seed-order seeds-full.seed-order`,
    ].join(` `),
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-session-persisted-oracle.test.ts`,
    `sync-metadata-session`,
    `persisted-flat persisted-nested persisted-seeds persisted-conflicts persisted-cached persisted-nested-seeds persisted-reads persisted-reads-seeds persisted-peers persisted-peers-full persisted-peers-on-demand persisted-seed-reinsert-reload persisted-kept-metadata-durability persisted-queued-metadata-repair persisted-staged-dependency persisted-read-hold-durability persisted-observed-peer-metadata persisted-restart-seed-metadata persisted-retired-demand-held-rows`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-session-sqlite-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-seed-reinsert-reload sqlite-kept-metadata-durability sqlite-read-hold-durability sqlite-observed-peer-metadata sqlite-fresh-restore-before-repair sqlite-coordinator-inline-metadata`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-recovery-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-recovery-schedules sqlite-notice-across-restart sqlite-retirement-during-metadata-read sqlite-baseline-acceptance sqlite-reload-object-authority sqlite-named-gap-trigger sqlite-named-metadata-alongside-row-reload sqlite-ordered-peer-metadata`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-missing-row-oracle.test.ts`,
    `sync-metadata-session`,
    `persisted-missing-row-metadata sqlite-missing-row-metadata persisted-stored-row-metadata-set`,
  ],
  [
    `db-sqlite-persistence-core/tests/sync-metadata-buffered-recovery-oracle.test.ts`,
    `sync-metadata-session`,
    `sqlite-buffered-source-after-silent-peer`,
  ],
  [
    `db-adapter-conformance/tests/reference-adapter-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    [
      `reference reference.per-change reference.outage`,
      `reference.ablation.snapshot.first-ready reference.ablation.changes.change-batch`,
      `reference.ablation.fail.failure-after-ready reference.ablation.restart.restart`,
      `reference.ablation.wait.wait-before-evidence-fulfilled reference.ablation.disconnect.reconnect`,
      `reference.ablation.reconnect.reconnect reference.ablation.renew.renewal`,
      `reference.ablation.transient-failure.transient-failure-reported reference.ablation.changes.change-before-ready`,
      `reference.ablation.notes reference.ablation.live-values reference.ablation.read-point`,
    ].join(` `),
  ],
  [
    `db-adapter-conformance/tests/neon-realtime-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `neon-realtime`,
  ],
  [
    `trailbase-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `trailbase`,
  ],
  [
    `rxdb-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `rxdb`,
  ],
  [
    `powersync-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `powersync`,
  ],
  [
    `powersync-direct-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `powersync-direct`,
  ],
  [
    `browser-db-sqlite-persistence/e2e/powersync-direct-eager-source-oracle.browser.test.ts`,
    `adapter-conformance.eager-live-source.powersync-direct`,
    `chromium`,
  ],
  [
    `electric-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `electric electric.no-on-error`,
  ],
  [
    `convex-db-collection/tests/eager-live-source-conformance-oracle.property.test.ts`,
    `adapter-conformance.eager-live-source`,
    `convex convex.react convex.wrapped`,
  ],
  ...convertedOwners,
]

const owners = new Map<string, string>()
const sources = new Map<string, string>()
for (const [file, prefix, suffixes, source] of ownerGroups) {
  for (const suffix of suffixes.split(` `)) {
    const property = `${prefix}.${suffix}`
    if (owners.has(property))
      throw new Error(`duplicate replay owner: ${property}`)
    owners.set(property, `packages/${file}`)
    if (source !== undefined) sources.set(property, `packages/${source}`)
  }
}

// The sole computed caller: four laws × two Q1 shapes × four Q2 shapes.
// Reconciled with includes-publication-oracle.test.ts, not a prefix grep.
for (const law of [
  `parent-scalar`,
  `parent-then-child`,
  `optimistic-before-confirm`,
]) {
  for (const q1 of [`direct`, `joined`]) {
    for (const q2 of [`passThrough`, `where`, `orderBy`, `select`]) {
      owners.set(
        `includes-publication.${law}.${q1}.${q2}`,
        `packages/db/tests/query/includes-publication-oracle.test.ts`,
      )
    }
  }
}

owners.set(
  `collection-lifecycle.gc-retention-boundaries`,
  `packages/db/tests/collection-gc-retention-oracle.property.test.ts`,
)

for (const property of [
  `adapter.supabase.eager-reload`,
  `adapter.supabase.eager-gate`,
  `adapter.supabase.initial-receipt`,
]) {
  owners.set(
    property,
    `packages/supabase-db-collection/tests/eager-reload-oracle.property.test.ts`,
  )
}
owners.set(
  `adapter-conformance.eager-live-source.supabase`,
  `packages/supabase-db-collection/tests/eager-live-source-oracle.property.test.ts`,
)
for (const property of [
  `adapter-conformance.eager-live-source.supabase.chromium`,
  `adapter.supabase.eager-reload.chromium`,
  `adapter.supabase.eager-gate.chromium`,
  `adapter.supabase.initial-receipt.chromium`,
]) {
  owners.set(
    property,
    `packages/supabase-db-collection/tests/eager-live-source-oracle.browser.test.ts`,
  )
}
owners.set(
  `supabase.query-once-aggregate`,
  `packages/supabase-db-collection/e2e/query-once-aggregate-oracle.e2e.test.ts`,
)
owners.set(
  `supabase.query-once-aggregate.controlled`,
  `packages/supabase-db-collection/tests/query-once-aggregate-oracle.property.test.ts`,
)
owners.set(
  `supabase.query-once-aggregate.foreign-source`,
  `packages/supabase-db-collection/tests/query-once-aggregate-oracle.property.test.ts`,
)
owners.set(
  `supabase.filtered-ordered-window.controlled`,
  `packages/supabase-db-collection/tests/query-once-aggregate-oracle.property.test.ts`,
)
owners.set(
  `supabase.filtered-ordered-window`,
  `packages/supabase-db-collection/e2e/query-once-aggregate-oracle.e2e.test.ts`,
)
owners.set(
  `supabase.realtime-filter-handoff.local-supabase`,
  `packages/supabase-db-collection/e2e/realtime-filter-handoff-oracle.e2e.test.ts`,
)

owners.set(
  `supabase.startup-ownership`,
  `packages/supabase-db-collection/tests/persisted-startup-oracle.property.test.ts`,
)

owners.set(
  `supabase.patch-concurrency`,
  `packages/supabase-db-collection/tests/patch-concurrency-oracle.property.test.ts`,
)

owners.set(
  `supabase.mutation-confirmation`,
  `packages/supabase-db-collection/tests/mutation-confirmation-oracle.property.test.ts`,
)

owners.set(
  `supabase.db-client-routing`,
  `packages/supabase-db-collection/tests/db-client-routing-oracle.property.test.ts`,
)
owners.set(
  `supabase.startup-resources`,
  `packages/supabase-db-collection/tests/db-client-routing-oracle.property.test.ts`,
)
owners.set(
  `query-db.startup-resources`,
  `packages/query-db-collection/tests/ownership-lifecycle.oracle.test.ts`,
)

owners.set(
  `supabase.query-client-ownership`,
  `packages/supabase-db-collection/tests/query-client-ownership-oracle.property.test.ts`,
)
owners.set(
  `supabase.realtime-filter-handoff`,
  `packages/supabase-db-collection/tests/query-client-ownership-oracle.property.test.ts`,
)
owners.set(
  `supabase.realtime-owner-replacement`,
  `packages/supabase-db-collection/tests/query-client-ownership-oracle.property.test.ts`,
)
owners.set(
  `supabase.realtime-receipt`,
  `packages/supabase-db-collection/tests/realtime-receipt-oracle.property.test.ts`,
)

for (const property of registeredOracleProperties) {
  if (property.startsWith(`includes.matrix.`)) {
    owners.set(
      property,
      `packages/db/tests/query/includes-oracle.property.test.ts`,
    )
  }
  if (property.startsWith(`utils.`)) {
    owners.set(property, `packages/db/tests/utils-oracle.property.test.ts`)
  }
  if (property.startsWith(`comparison.`)) {
    owners.set(property, `packages/db/tests/comparison-oracle.property.test.ts`)
  }
  if (property.startsWith(`pagination.matrix.`)) {
    owners.set(
      property,
      `packages/db/tests/query/pagination-oracle.property.test.ts`,
    )
  }
  if (property.startsWith(`electric.sdk-resume-checkpoint.`)) {
    owners.set(
      property,
      `packages/electric-db-collection/tests/electric-sdk-delivery-oracle.property.test.ts`,
    )
  }
}

export type OracleReplayManifestEntry = {
  property: string
  /**
   * `browser-replay` names a Playwright owner. The guarded Vitest runner
   * cannot witness it, so it rejects the target. Replay it with `command`.
   * `reseeded-campaign` names a property whose generator has no shrink path. A
   * seed alone reproduces its history: `command` runs the owner directly
   * with TANSTACK_DB_ORACLE_SEED, which reseeds its random campaign. The
   * guarded runner, which witnesses a seed and path, rejects it.
   * `enumerated-campaign` names an oracleProperty with finite histories. Its
   * direct command selects that property's cases, calibrations and determinism
   * check. It takes no replay coordinates; the guarded runner rejects it.
   */
  status:
    | `assertion`
    | `statistics-only`
    | `browser-replay`
    | `reseeded-campaign`
    | `enumerated-campaign`
    | `no-named-owner`
  file?: string
  /** The module that names the property, when the owner file imports it. */
  source?: string
  cwd?: string
  command?: string
  testNamePattern?: string
  /** UNIT applies to generated oracleProperty sources; use its printed value. */
  environment: ReadonlyArray<string>
}

// These patterns name the random/replay campaign, never its fixed-seed sibling.
// Pagination cells carry their property name in the test title so the guard
// can select one cell without running the rest of the matrix.
const replayTestNames = new Map([
  [`load-subset.joint-replay`, `load-subset\\.joint-replay > random seed`],
  [`evaluators.like`, `evaluators\\.like > random seed`],
  [`evaluators.in`, `evaluators\\.in > random seed`],
  ...[
    `ordered-loader.prefix-release-scope`,
    `ordered-loader.report-current-end`,
    `ordered-loader.successor-page-ties`,
    `ordered-work.lifecycle-prefix-release-scope`,
    `ordered-work.report-current-end`,
    `ordered-work.fixed-source-provider-entry`,
    `ordered-work.fixed-source-joined-continuation`,
    `ordered-work.initial-tie-prefix`,

    `aggregate.select-shapes`,
    `aggregate.select-required`,
    `pooled-live-query.bootstrap-ownership`,
    `pooled-live-query.cleanup-peers`,
    `pooled-live-query.late-cleanup`,
    `pooled-live-query.cleanup-admission`,
    `pooled-live-query.publication`,
    `join-result-key.pairs`,
    `join-result-key.whole-source`,
    `load-subset.exact-completion`,
    `load-subset.exact-inflight`,
    `load-subset.rejected-waiter`,
    `bucket-facade.rollback-history`,
    `where-predicate.publication`,
    `where-predicate.manual-virtual-index`,
    `cold-join.reconciliation`,
    `cold-join.compound`,
    `ir-identity.canonical-expressions`,
    `ir-identity.reference-expressions`,
    `ir-identity.membership-set`,
    `ir-identity.lexical-aliases`,
    `ir-identity.projected-results`,
    `ir-identity.output-denotation`,
    `ir-identity.union-output-aliases`,
    `ir-identity.reference-queries`,
    `query.public-container-copy`,
    `query-identity.compiled-output`,
    `query-identity.equality-partition`,
    `derived-publication.membership-work`,
    `derived-publication.membership-work-fixed`,
    `query.distinct-collisions-ordered`,
  ].map(
    (property) =>
      [property, `${property.replaceAll(`.`, `\\.`)} > random seed`] as const,
  ),
  ...[
    `async-history`,
    `constructed-history`,
    `demand-change`,
    `sync-history`,
    `publication-history`,
    `restart-publication`,
  ].map(
    (name) =>
      [
        `subscription-lifecycle.${name}`,
        `subscription-lifecycle\\.${name} > random seed`,
      ] as const,
  ),
  [
    `electric.sql-predicate-semantics`,
    `electric\\.sql-predicate-semantics > random seed`,
  ],
  [`trailbase.lifecycle`, `trailbase\\.lifecycle > random seed`],
  [`trailbase.page-event`, `trailbase\\.page-event > random seed`],
  ...[...registeredOracleProperties]
    .filter((property) => property.startsWith(`electric.sdk-`))
    .map(
      (property) =>
        [property, `${property.replaceAll(`.`, `\\.`)} > random seed`] as const,
    ),
  [
    `electric-recovery.publication-stream-convergence`,
    `electric-recovery\\.publication-stream-convergence > random seed`,
  ],
  ...ownerGroups
    .filter(
      ([file]) =>
        file ===
        `electric-db-collection/tests/electric-oracle.property.test.ts`,
    )
    .flatMap(([, prefix, suffixes]) =>
      suffixes.split(` `).map((suffix) => {
        const property = `${prefix}.${suffix}`
        return [
          property,
          `${property.replaceAll(`.`, `\\.`)} > random seed`,
        ] as const
      }),
    ),
  ...ownerGroups
    .filter(([, prefix]) => prefix === `pg-serializer`)
    .flatMap(([, prefix, suffixes]) =>
      suffixes.split(` `).map((suffix) => {
        const property = `${prefix}.${suffix}`
        return [
          property,
          `${property.replaceAll(`.`, `\\.`)} > random seed`,
        ] as const
      }),
    ),
  ...[
    `electric.persisted-tag-history`,
    `electric.bound-descriptor-history`,
  ].map(
    (property) =>
      [property, `${property.replaceAll(`.`, `\\.`)} > random seed`] as const,
  ),
  [
    `query-db.ownership.mutation-confirmation`,
    `query-db\\.ownership\\.mutation-confirmation.*random seed`,
  ],
  [
    `query-db.ownership.post-handler`,
    `query-db\\.ownership\\.post-handler.*random seed`,
  ],
  [
    `query.persisted-write-precedence`,
    `query\\.persisted-write-precedence.*random seed`,
  ],
  [
    `query.retained-scoped-hydration`,
    `query\\.retained-scoped-hydration.*random seed`,
  ],
  [`query.cached-peer-claim`, `query\\.cached-peer-claim.*random seed`],
  ...[`controlled`, `node-sqlite`].map(
    (host) =>
      [
        `trailbase.lifecycle.persisted-hydration.${host}`,
        `retires generated persisted hydration through ${host} with random seed`,
      ] as const,
  ),
  ...[`rxdb`, `powersync`].map(
    (adapter) =>
      [
        `adapter.${adapter}.eager-reload`,
        `adapter\\.${adapter}\\.eager-reload.*random seed`,
      ] as const,
  ),
  ...[
    `query.startup-ownership`,
    ...[`convex`, `electric`, `trailbase`, `rxdb`, `powersync`].map(
      (adapter) => `adapter.${adapter}.persisted-startup`,
    ),
  ].map(
    (property) =>
      [property, `${property.replaceAll(`.`, `\\.`)}.*random seed`] as const,
  ),
  [
    `sqlite-persistence.expression-index`,
    `sqlite-persistence\\.expression-index > random seed`,
  ],
  [
    `sqlite-persistence.bigint-roundtrip`,
    `sqlite-persistence\\.bigint-roundtrip > random seed`,
  ],
  [
    `sqlite-persistence.bigint-rejection`,
    `sqlite-persistence\\.bigint-rejection > random seed`,
  ],
  [
    `sqlite-resume.retired-storage`,
    `sqlite-resume\\.retired-storage > random seed`,
  ],
  [
    `sqlite-resume.managed-claim-read`,
    `sqlite-resume\\.managed-claim-read > random seed`,
  ],
  [
    `sqlite-resume.startup-generation`,
    `sqlite-resume\\.startup-generation > random seed`,
  ],
  [
    `sqlite-resume.baseline-lineage`,
    `sqlite-resume\\.baseline-lineage > random seed`,
  ],
  [
    `sqlite-persistence.binding-capacity`,
    `sqlite-persistence\\.binding-capacity > random seed`,
  ],
  ...ownerGroups
    .filter(([, prefix]) => prefix === `adapter-conformance.eager-live-source`)
    .flatMap(([, prefix, suffixes]) =>
      suffixes.split(` `).map((suffix) => {
        const property = `${prefix}.${suffix}`
        return [
          property,
          `${property.replaceAll(`.`, `\\.`)} > random seed`,
        ] as const
      }),
    ),
  [
    `query-db.refetch-held-page-end`,
    `query-db\\.refetch-held-page-end > random seed`,
  ],
  [
    `query-db.refetch-ordered-prefix`,
    `query-db\\.refetch-ordered-prefix > random seed`,
  ],
  [
    `query-db.refetch-retained-cache-baselines`,
    `query-db\\.refetch-retained-cache-baselines(?: | > )random seed`,
  ],
  [
    `query-db.refetch-full-source-serving`,
    `query-db\\.refetch-full-source-serving(?: | > )random seed`,
  ],
  [
    `query-db.refetch-held-full-binding`,
    `query-db\\.refetch-held-full-binding(?: | > )random seed`,
  ],
  [
    `query-db.refetch-held-full-wait-comparison`,
    `query-db\\.refetch-held-full-wait-comparison > random seed`,
  ],
  [
    `query-db.refetch-held-report`,
    `query-db\\.refetch-held-report > random seed`,
  ],
  [`svelte.client-window`, `svelte\\.client-window > random seed`],
  [
    `svelte.client-window-recovery`,
    `svelte\\.client-window-recovery > random seed`,
  ],
  [
    `preact.window-render.eager-derived-offset`,
    `preact\\.window-render\\.eager-derived-offset > random seed`,
  ],
  [
    `preact.window-render.eager-derived-limit`,
    `preact\\.window-render\\.eager-derived-limit > random seed`,
  ],
  [
    `preact.window-render.eager-derived-both`,
    `preact\\.window-render\\.eager-derived-both > random seed`,
  ],
  [
    `preact.window-render.eager-keyed-offset`,
    `preact\\.window-render\\.eager-keyed-offset > random seed`,
  ],
  [
    `preact.window-render.eager-keyed-limit`,
    `preact\\.window-render\\.eager-keyed-limit > random seed`,
  ],
  [
    `preact.window-render.eager-keyed-both`,
    `preact\\.window-render\\.eager-keyed-both > random seed`,
  ],
  [
    `preact.window-render.on-demand-derived-offset`,
    `preact\\.window-render\\.on-demand-derived-offset > random seed`,
  ],
  [
    `preact.window-render.on-demand-derived-limit`,
    `preact\\.window-render\\.on-demand-derived-limit > random seed`,
  ],
  [
    `preact.window-render.on-demand-derived-both`,
    `preact\\.window-render\\.on-demand-derived-both > random seed`,
  ],
  [
    `preact.window-render.on-demand-keyed-offset`,
    `preact\\.window-render\\.on-demand-keyed-offset > random seed`,
  ],
  [
    `preact.window-render.on-demand-keyed-limit`,
    `preact\\.window-render\\.on-demand-keyed-limit > random seed`,
  ],
  [
    `preact.window-render.on-demand-keyed-both`,
    `preact\\.window-render\\.on-demand-keyed-both > random seed`,
  ],
  [`ivm.distinct-collisions`, `ivm\\.distinct-collisions > random seed`],
  [
    `ivm.distinct-representatives`,
    `ivm\\.distinct-representatives > random seed`,
  ],
  [
    `ivm.distinct-collisions-tuple`,
    `ivm\\.distinct-collisions-tuple > random seed`,
  ],
  [
    `ivm.distinct-representatives-unit-split`,
    `ivm\\.distinct-representatives-unit-split > random seed`,
  ],
  [`query.distinct-collisions`, `query\\.distinct-collisions > random seed`],
  [
    `sqlite-resume.source-progress`,
    `sqlite-resume\\.source-progress > random seed`,
  ],
  [
    `browser.electric-source-prefix`,
    `converges after interleaved source prefixes.*random or replayed`,
  ],
  [
    `collection-lifecycle.gc-mutation-shapes`,
    `retains every touched Collection across mutation shapes.*seed undefined`,
  ],
  [
    `collection-lifecycle.gc-retention-boundaries`,
    `preserves retention across transaction phases.*seed undefined`,
  ],
  [
    `subscription-lifecycle.notification-error`,
    `acquires retained demand after replacement readiness.*random`,
  ],
  [`svelte.ssr-snapshot`, `svelte\\.ssr-snapshot > random seed`],
  [`svelte.ssr-handoff`, `svelte\\.ssr-handoff > random seed`],
  [
    `svelte.ssr-receiving-reader`,
    `svelte\\.ssr-receiving-reader > random seed`,
  ],
  [`svelte.ssr-runtime-errors`, `svelte\\.ssr-runtime-errors > random seed`],
  [
    `structural-identity.equal-representations`,
    `structural-identity\\.equal-representations > random seed`,
  ],
  [
    `structural-identity.independent-values`,
    `structural-identity\\.independent-values > random seed`,
  ],
  [
    `index-update.reference-model`,
    `index-update\\.reference-model > random seed`,
  ],
  [
    `index-update.nullish-membership`,
    `index-update\\.nullish-membership > random seed`,
  ],
  [
    `index-update.exact-identity`,
    `index-update\\.exact-identity > random seed`,
  ],
  [
    `index-update.custom-comparator`,
    `index-update\\.custom-comparator > random seed`,
  ],
  [`ivm.hash-identity`, `ivm\\.hash-identity > random seed`],
  [`ivm.hash-identity-cycles`, `ivm\\.hash-identity-cycles > random seed`],
  [`ivm.hash-identity-hidden`, `ivm\\.hash-identity-hidden > random seed`],
  [`ivm.hash-identity-shared`, `ivm\\.hash-identity-shared > random seed`],
  [`ivm.hash-caps`, `ivm\\.hash-caps > random seed`],
  [`ivm.hash-dense-array-sorts`, `ivm\\.hash-dense-array-sorts > random seed`],
  [`ivm.hash-reference-leaves`, `ivm\\.hash-reference-leaves > random seed`],
  [`ivm.hash-value`, `ivm\\.hash-value > random seed`],
  [`ivm.incrementalization-law`, `ivm\\.incrementalization-law > random seed`],
  [
    `ivm.topk-comparator-row-admission`,
    `ivm\\.topk-comparator-row-admission > random seed`,
  ],
  [
    `ivm.topk-hook-pending-support`,
    `ivm\\.topk-hook-pending-support > random seed`,
  ],
  [
    `ivm.topk-small-flush-result-support`,
    `ivm\\.topk-small-flush-result-support > random seed`,
  ],
  [
    `ivm.topk-small-flush-native-return`,
    `ivm\\.topk-small-flush-native-return > random seed`,
  ],
  [`ivm.topk-support-window`, `ivm\\.topk-support-window > random seed`],
  [`ivm.topk-default-support`, `ivm\\.topk-default-support > random seed`],
  [`ivm.topk-numeric-window`, `ivm\\.topk-numeric-window > random seed`],
  [
    `ivm.topk-negative-window-array`,
    `ivm\\.topk-negative-window-array > random seed`,
  ],
  [
    `ivm.topk-negative-window-grouped`,
    `ivm\\.topk-negative-window-grouped > random seed`,
  ],
  [
    `ivm.topk-negative-window-orderBy`,
    `ivm\\.topk-negative-window-orderBy > random seed`,
  ],
  [
    `ivm.topk-cyclic-payloads-array`,
    `ivm\\.topk-cyclic-payloads-array > random seed`,
  ],
  [
    `ivm.topk-cyclic-payloads-grouped`,
    `ivm\\.topk-cyclic-payloads-grouped > random seed`,
  ],
  [
    `ivm.topk-outer-join-replacements-array`,
    `ivm\\.topk-outer-join-replacements-array > random seed`,
  ],
  [
    `ivm.topk-outer-join-replacements-grouped`,
    `ivm\\.topk-outer-join-replacements-grouped > random seed`,
  ],
  [
    `ivm.topk-fractional-keyed-array`,
    `ivm\\.topk-fractional-keyed-array > random seed`,
  ],
  [
    `ivm.topk-fractional-keyed-grouped`,
    `ivm\\.topk-fractional-keyed-grouped > random seed`,
  ],
  [`ivm.index-refinement`, `ivm\\.index-refinement > random seed`],
  [`ivm.index-bucket-promotion`, `ivm\\.index-bucket-promotion > random seed`],
  [`ivm.index-update-work`, `ivm\\.index-update-work > random seed`],
  [`ivm.index-atomic-promotion`, `ivm\\.index-atomic-promotion > random seed`],
  [`ivm.index-hash-collision`, `ivm\\.index-hash-collision > random seed`],
  [
    `ivm.index-deep-cached-values`,
    `ivm\\.index-deep-cached-values > random seed`,
  ],
  [`ivm.index-get-snapshot`, `ivm\\.index-get-snapshot > random seed`],
  [`ivm.index-append-rejection`, `ivm\\.index-append-rejection > random seed`],
  [`ivm.murmur-stream`, `ivm\\.murmur-stream > random seed`],
  [`ivm.reduce-fast-path`, `ivm\\.reduce-fast-path > random seed`],
  [`group-result-key.groups`, `group-result-key\\.groups > random seed`],
])

// Properties whose own seeded generator replaces fast-check, so they have no
// shrink path.
const reseededProperties = new Set<string>()

// Enumerated oracleProperty sources have no random campaign or shrink path.
// Keep their literal registry names here; the owner groups still supply their
// receiving files and any shared source module.
const enumeratedProperties = new Set([
  `subscription-lifecycle.diagnostic-fidelity`,
  `query-db.collection-publication-receipt-diagnostics`,
  `persistence.raw-replay-diagnostic-fidelity`,
  `persistence.persisted-read-failure-teardown`,
  `persistence.scoped-recovery-scan-barrier-probe`,
  `browser.electric-source-prefix.postgres-opfs`,
  `query-db.refetch-held-full-wait-comparison`,
  `adapter.supabase.persisted-demand-peer.node-sqlite`,
  `adapter.supabase.persisted-demand-peer.chromium-opfs`,
  `evaluators.cold-public-ir`,
  `sqlite-persistence.cold-received-predicate`,
  `query-db.ownership.sync-start-refusal`,
  `ordered-runtime.startup`,
  `ordered-runtime.initial-cut`,
  `ordered-runtime.window-startup`,
  `query-db.retention.startup-expiry-race`,
  `query-db.retention.startup-scan-refusal`,
  `subquery.public-parent-routing`,
  `subquery.include-payload-projection`,
  `collection-index.runtime-metadata`,
  `collection-index.cursor-capability`,
  `ivm.fractional-key-bounds`,
  `adapter.convex.persisted-demand-peer.node-sqlite`,
  `adapter.convex.persisted-demand-peer.chromium-opfs`,
  ...[
    `query`,
    `electric`,
    `powersync`,
    `trailbase`,
    `convex`,
    `supabase`,
  ].flatMap((adapter) => [
    `adapter.${adapter}.persisted-demand.node-sqlite`,
    `adapter.${adapter}.persisted-demand.chromium-opfs`,
  ]),
  `adapter.electric.mutation-confirmation`,
  `adapter.electric.mutation-confirmation.chromium`,
  `local-storage.write-order.chromium`,
  `adapter.powersync-direct.persisted-startup.chromium-opfs`,
  ...convertedEnumeratedProperties,
  ...[`rxdb`, `powersync`].flatMap((adapter) =>
    [`controlled`, `node-sqlite`].map(
      (host) => `adapter.${adapter}.capability.${host}`,
    ),
  ),
  `trailbase.lifecycle.boundaries`,
  `documented-mutations.query`,
  `documented-mutations.electric`,
  `query-db.reload-housekeeping`,
  `query-db.failing-queries`,
  `collection-lifecycle.gc-retention-boundaries.electric-postgres`,
  `query-db.ownership.reacquisition`,
  `query-db.ownership.published-owners`,
  `query-db.ownership.direct-lifetime`,
  `query-db.ownership.direct-order`,
  `query-db.ownership.overlap`,
  `query-db.ownership.application-failure`,
  `query-db.ownership.cold-startup-retirement`,
  `query-db.ownership.cold-refetch`,
  `query-db.ownership.handler-failure`,
  `query-db.ownership.empty-result`,
  `query-db.ownership.reentrant-receipt`,
  `query-db.ownership.invalid-result`,
  `query-db.ownership.deferred-result`,
  `query-db.ownership.deferred-cleanup`,
  `query-db.ownership.recovered-result`,
  `query-db.ownership.eager-recovery`,
  `query-db.ownership.retained-invalid`,
  `query-db.ownership.overlapping-deferral`,
  `query-db.ownership.independent-result`,
  `query-db.ownership.older-fetch-merge`,
  `query-db.ownership.retained-empty-work`,
  `query-db.ownership.cold-owner-work`,
  `query-db.ownership.superseded-result`,
  `query-db.ownership.explicit-refetch`,
  `query-db.ownership.refresh-overlap`,
  `query-db.ownership.handler-identity`,
  `query-db.ownership.work`,
  `sqlite-persistence.expression-index.large-number`,
  `sqlite-persistence.expression-index.fixed-filter`,
  `sqlite-persistence.expression-index.native-identity`,
  `sqlite-persistence.expression-index.native-polarity`,
  `sqlite-resume.retired-storage.cases`,
  `sqlite-resume.managed-claim-read.cases`,
  `sqlite-resume.startup-corpus`,
  `sqlite-resume.baseline-lineage.external-metadata`,
  `sqlite-resume.baseline-lineage.calibration`,
  `sqlite-persistence.binding-capacity.corpus`,
  `sqlite-persistence.binding-capacity.transaction`,
  `sqlite-persistence.binding-capacity.root-limit`,
  `sqlite-persistence.binding-capacity.scalar-stress`,
  `solid.row-materialization`,
  `solid.native-parent-materialization`,
  `solid.descriptor-visibility`,
  `solid.live-getters`,
  `solid.shared-graph-calibration`,
  `solid.shared-graphs`,
  `solid.callable-fields`,
  `solid.reserved-fields`,
  `solid.array-methods`,
  `svelte.ssr-handoff.cases`,
  `svelte.ssr-receiving-reader.cases`,
  `svelte.ssr-snapshot.cases`,
  `svelte.ssr-runtime-errors.cases`,
  `svelte.cache-options`,
  `svelte.descriptor-start-release`,
  `query.ordered-mutation-outcome`,
  `sorted-map.regressions`,
  `sorted-map.reach-calibration`,
  `scripts.release-version`,
  `scripts.release-seed-failure`,
  `scripts.publish-command`,
  `scripts.publish-http`,
  `reverse-index.large-reads`,
  `react.suspense-local-options`,
  `react.suspense-indexing-config`,
  `react.cache-first-registration`,
  `react.source-id-inline-options`,
  `react.source-id-deferred-release`,
  `react.ssr-effects-react18-disabled`,
  `react.ssr-effects-current-disabled`,
  `react.ssr-runtime-ordinary.cases`,
  `react.ssr-runtime-infinite.cases`,
  `react.descriptor-start-release.live`,
  `react.descriptor-start-release.infinite`,
  `react.descriptor-start-release.suspense`,
  `react.bound-schema-options.live`,
  `react.bound-schema-options.suspense`,
  `react.cache-options.client-render`,
  `react.cache-options.suspense-render`,
  `react.cache-options.server-render`,
  `preact.bound-options`,
  `preact.bound-schema-options`,
  `live-query.cache-claim-lifecycle`,
  `live-query.cache-option-admission`,
  `live-query.preload-indexing`,
  `live-query.deferred-sibling`,
  `oracle-replay.enumerated-calibration`,
  `oracle-replay.enumerated-calibration-neighbor`,
  `oracle-replay.routes`,
])

// These converted receivers register the framework's native campaign names.
// Their old hand-written campaign titles no longer select the random replay.
const nativeReactProperties = new Set([
  `react.client-window`,
  `react.window-render`,
  `react.window-retry-ownership`,
  `react.suspense-retry-history`,
  `react.suspense-replacement-history`,
  `react.suspense-preload-restart-history`,
  `react.suspense-siblings`,
  `react.descriptor-error-surface`,
  `react.descriptor-ownership`,
  `react.ssr-ordinary`,
  `react.ssr-infinite`,
  `react.ssr-stream-cut`,
  `react.ssr-runtime-ordinary`,
  `react.ssr-runtime-infinite`,
])

// The SQLite package's converted sync metadata session properties. Their
// random campaigns carry the framework's native name.
const nativeSyncMetadataProperties = new Set(
  [
    `persisted-missing-row-metadata`,
    `sqlite-missing-row-metadata`,
    `persisted-stored-row-metadata-set`,
    `sqlite-recovery-schedules`,
    `sqlite-seed-reinsert-reload`,
    `sqlite-kept-metadata-durability`,
    `persisted-seed-reinsert-reload`,
    `persisted-kept-metadata-durability`,
    `persisted-queued-metadata-repair`,
    `persisted-staged-dependency`,
    `persisted-nested`,
    `persisted-seeds`,
    `persisted-cached`,
    `persisted-conflicts`,
    `persisted-reads`,
    `persisted-reads-seeds`,
    `persisted-peers`,
    `persisted-peers-full`,
    `persisted-peers-on-demand`,
    `persisted-nested-seeds`,
  ].map((suffix) => `sync-metadata-session.${suffix}`),
)

function directReplayTestName(property: string): string | undefined {
  if (property === `query-db.refetch-held-full-wait-comparison`)
    return `query-db\\.refetch-held-full-wait-comparison(?: | > )`
  // An enumerated source registers one test per history and no random
  // campaign, so its direct replay selects every test of the property, before
  // any prefix rule below can name a campaign it does not have.
  if (enumeratedProperties.has(property))
    return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > `
  if (
    property === `persistence.eager-reload-peer-publication` ||
    property === `persistence.scoped-recovery-peer-publication`
  )
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (
    property.startsWith(`sqlite-persistence.source-publication.`) ||
    property.startsWith(`sqlite-persistence.source-claim-boundary.`) ||
    property === `sqlite-persistence.source-fifo-order.node-sqlite` ||
    property === `sqlite-persistence.source-fifo-order.chromium-opfs` ||
    property === `sqlite-resume.row-projection.chromium-opfs` ||
    property === `sqlite-resume.guarded-source-slot.opfs` ||
    property.startsWith(`adapter.powersync-direct.`) ||
    property.startsWith(`adapter.convex.eager-`) ||
    property.startsWith(`adapter.convex.initial-receipt.`) ||
    property.startsWith(`adapter.local-storage.eager-reload.`) ||
    property.startsWith(`adapter.rxdb.initial-receipt-cleanup`) ||
    property.startsWith(`adapter.rxdb.shared-client`) ||
    property.startsWith(`adapter.rxdb.eager-gate`) ||
    property.startsWith(`adapter.rxdb.persisted-initial-receipt.`) ||
    property.startsWith(`adapter.rxdb.mutation-source-batch`) ||
    property.startsWith(`adapter.powersync.initial-receipt-cleanup.`) ||
    property.startsWith(`adapter.powersync.hook-lifecycle`) ||
    property.startsWith(`adapter.powersync.demand-union`) ||
    property.startsWith(`adapter.powersync.batch-decode`) ||
    property.startsWith(`adapter.electric.initial-receipt.`) ||
    property.startsWith(`adapter.electric.mutation-confirmation`) ||
    property.startsWith(`electric.sdk-decoder-delivery`) ||
    property === `electric.sdk-snapshot-delivery.chromium` ||
    property === `adapter-conformance.eager-live-source.electric.chromium` ||
    property ===
      `adapter-conformance.eager-live-source.electric.no-on-error.chromium` ||
    property.startsWith(`query-db.select-failures`) ||
    property === `local-only.handler-confirmation` ||
    property.startsWith(`convex.snapshot-projection.`) ||
    property.startsWith(`convex.lazy-persisted-acceptance.`) ||
    property.startsWith(`trailbase.mutation-events.sdk`) ||
    property.startsWith(`adapter.electric.eager-`) ||
    property.startsWith(`adapter.query.complete-result-reload`) ||
    property.startsWith(`adapter.query.initial-gate`) ||
    property.startsWith(`adapter.trailbase.eager-`) ||
    property.startsWith(`adapter.neon.eager-reload.sdk`) ||
    property.startsWith(`adapter.neon.initial-receipt-cleanup.sdk`) ||
    property.startsWith(`adapter.neon.shared-client.sdk`) ||
    property.startsWith(`adapter.neon.idempotent-removal.sdk`) ||
    property.startsWith(`adapter-conformance.eager-live-source.neon-sdk`) ||
    property === `adapter.trailbase.persisted-startup.sdk` ||
    property === `adapter-conformance.eager-live-source.trailbase-sdk` ||
    property.startsWith(`powersync-direct.`) ||
    property.startsWith(
      `adapter-conformance.decode-refusal.powersync-direct`,
    ) ||
    property === `adapter-conformance.eager-live-source.powersync-direct` ||
    property ===
      `adapter-conformance.eager-live-source.powersync-direct.chromium`
  )
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (nativeSyncMetadataProperties.has(property))
    return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`
  if (property.startsWith(`adapter-conformance.persisted-baseline-lifecycle.`))
    return `${property.replaceAll(`.`, `\\.`)}.*random seed`
  if (
    property.startsWith(`browser-coordinator.`) ||
    [
      `browser.shared-driver-fairness`,
      `browser.electric-source-prefix`,
      `browser.electric-interleaved-source-publication`,
      `browser.electric-interleaved-source-publication.opfs`,
      `browser.electric-overlap-recovery-baseline`,
      `browser.electric-source-delivery-sdk`,
      `browser.electric-source-delivery-sdk.opfs`,
      `browser.electric-reset-delivery-sdk`,
      `browser.electric-reset-delivery-sdk.opfs`,
      `browser.electric-covered-delivery.postgres-opfs`,
      `browser.electric-recovery-notices`,
      `browser.electric-retired-fetch-health`,
      `browser.electric-resumed-partial-after-peer-delete`,
      `browser.multi-tab-reserved-history`,
    ].includes(property)
  )
    return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`

  // Includes registrations now use the framework's canonical campaign name.
  if (
    property.startsWith(`includes.matrix.`) ||
    property.startsWith(`includes-collection.`) ||
    property.startsWith(`includes-cross-formulation.`) ||
    property.startsWith(`includes-optimistic.`) ||
    property.startsWith(`includes-publication.`) ||
    property.startsWith(`includes-query-shape.`) ||
    property.startsWith(`includes-work.`) ||
    [
      `includes.alpha-renaming`,
      `includes.scoped-alpha-renaming`,
      `includes.incremental-history`,
      `includes.nested-scalar-materialization`,
      `includes.optimistic-convergence`,
      `includes.bucket-collisions`,
    ].includes(property)
  )
    return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`
  if (
    [
      `query.persisted-direct-ownership`,
      `query.persisted-direct-ownership.chromium-opfs`,
      `query.immediate-eager-materialization`,
      `query.immediate-eager-materialization.chromium-opfs`,
      `query.persisted-rejected-write-cutoff`,
      `query.persisted-rejected-write-cutoff.chromium-opfs`,
      `query.scope-omission-reacquisition`,
      `query.scope-omission-reacquisition.chromium-opfs`,
      `trailbase.lifecycle`,
      `trailbase.page-event`,
      `trailbase.lifecycle.persisted-hydration.controlled`,
      `trailbase.lifecycle.persisted-hydration.node-sqlite`,
      `trailbase.lifecycle.persisted-hydration.chromium-opfs`,
      `adapter-conformance.eager-live-source.trailbase`,
      `adapter-conformance.eager-live-source.trailbase.chromium`,
      `adapter-conformance.eager-live-source.powersync`,
      `adapter-conformance.eager-live-source.rxdb`,
    ].includes(property)
  )
    return `${property.replaceAll(`.`, `\\.`)}.*random seed`
  if (property.startsWith(`pagination.numeric-`))
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (
    property.startsWith(`pagination.limit-admission-`) ||
    property.startsWith(`pagination.offset-admission-`) ||
    property === `pagination.window-shape-admission` ||
    property === `pagination.window-reentrancy-admission`
  )
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (property.startsWith(`framework.`)) {
    if (property.includes(`.binding-retention.`))
      return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`
    switch (property.split(`.`).at(-1)) {
      case `result-shape`:
        return `result-shape > random seed`
      case `window-history`:
      case `pending-window-history`:
      case `publication-window-history`:
      case `peer-window-history`:
      case `keyed-admission`:
      case `immutable-key-history`:
        return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`
    }
  }
  if (
    property.startsWith(`svelte.result-consumer-history.`) ||
    nativeReactProperties.has(property) ||
    property.startsWith(`react.ssr-effects-`)
  )
    return `${property.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)} > random seed`
  if (
    [
      `replay.ordered-window-faults`,
      `replay.ordered-failed-replay`,
      `replay.ordered-preload-recovery`,
      `replay.ordered-window-continuation`,
      `replay.release-error-publication`,
      `replay.keyed-request-failures`,
      `replay.subscription-demand-origin`,
      `replay.truncate-boundary-provenance`,
    ].includes(property)
  )
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (property === `ordered-work.lifecycle-tie-refinement`)
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (property === `oracle-replay.calibration`)
    return `executes the replay calibration property`
  if (property.startsWith(`pagination.matrix.`))
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  if (
    [
      `query-db.refetch-shared-query-health`,
      `query-db.refetch-shared-eager-projection`,
      `ordered-work.ready-fallback-scan`,
      `ordered-work.stale-cursor-after-replacement`,
      `ordered-work.date-accessor-distinct-demand`,
      `ordered-work.date-accessor-exhaustion`,
      `query-db.date-accessor-exhaustion`,
      `ordered-work.date-proven-report`,
      `query-db.date-proven-report`,
      `ordered-work.date-indexed-boundary`,
      `ordered-work.indexed-window-move`,
      `ordered-work.leading-tie-move-offset`,
      `ordered-work.source-prefix-transitions`,
      `ordered-work.established-boundary-transitions`,
      `ordered-work.nullish-startup-window`,
      `ordered-work.source-predicate-exit-refill`,
      `pagination.eager-window-direct-return`,
      `pagination.eager-window-settlement`,
      `ordered-loader.native-replay-result-order`,
      `ordered-loader.native-read-turnover`,
      `ordered-loader.ready-ordinary-repair-retry`,
      `ordered-loader.ready-ordinary-repair-retry-publication`,
      `ordered-loader.native-window-cleanup-restart`,
      `source-health.initial-load`,
      `source-health.initial-load.chromium`,
      `query-db.nullish-startup-window.static`,
      `query-db.nullish-startup-window.function`,
      `query-db.date-leading-tie-move`,
      `where-predicate.exact-bucket-null-placement`,
      `where-predicate.exact-bucket-operand-order`,
      `where-predicate.range-null-placement-control`,
      `where-predicate.membership-boundary`,
      `where-predicate.optimizer-result`,
      `where-predicate.optimizer-structural-collation`,
      `where-predicate.optimizer-structural-scalar`,
      `where-predicate.optimizer-range-capability`,
      `where-predicate.optimizer-compound-range-capability`,
      `where-predicate.optimizer-compound-range-tightness`,
      `where-predicate.optimizer-immutable-bound-sequence`,
      `where-predicate.optimizer-mutable-capability`,
      `query-db.refetch-select-permutation`,
      `query-db.refetch-select-array-permutation`,
      `query-db.refetch-retained-prefix`,
      `query-db.refetch-prefix-retirement`,
      `query-db.refetch-read-scope`,
      `query-db.refetch-retired-sync`,
      `query-db.refetch-endpoint-domain`,
      `query-db.refetch-implicit-endpoint`,
      `query-db.refetch-key-membership`,
      `query-db.refetch-accepted-report`,
      `query-db.refetch-report-turns`,
      `pagination.mixed-leading`,
      `pagination.rejected-leading-tie`,
      `pagination.implicit-key-ties`,
      `query-db.pagination-implicit-key-ties`,
      `query-db.pagination-mixed-leading`,
      `query-db.pagination-rejected-leading-tie`,
      `pagination.secondary-mutation-publication`,
      `pagination.finite-snapshot-failure`,
      `query-db.pagination-secondary-mutation-publication`,
    ].includes(property)
  )
    return `${property.replaceAll(`.`, `\\.`)} > random seed`
  return replayTestNames.get(property)
}

/**
 * The Vitest config for a directory outside packages/ whose config does not
 * have a default name. Its owners replay with `--config`.
 */
const outsideReplayConfigs = new Map([
  [`scripts`, `oracle-scripts.vitest.config.mjs`],
])

/**
 * An owner inside packages/ that its package's default config excludes, with
 * the config that runs it. The Neon receiving driver is expected RED, so it
 * runs only under its own config.
 */
const ownerReplayConfigs = new Map([
  [
    `packages/browser-db-sqlite-persistence/e2e/opfs-request-order-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/electric-covered-delivery-oracle.browser.test.ts`,
    `vitest.electric-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/electric-interleaved-delivery-oracle.browser.test.ts`,
    `vitest.electric-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/electric-source-prefix-oracle.browser.test.ts`,
    `vitest.electric-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/electric-resume-authority-sdk-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/sync-metadata-session-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/sync-metadata-session-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/sync-metadata-recreation-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/sync-metadata-schema-factory-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/sync-metadata-cleanup-lineage-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/sync-metadata-schema-factory-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/sync-metadata-cache-lineage-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/sync-metadata-cleanup-lineage-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/sync-metadata-recreation-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/rxdb-db-collection/tests/mutation-source-batch-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/rxdb-db-collection/tests/persisted-initial-receipt-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-receiving-oracle.browser.test.ts`,
    `vitest.neon-browser.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-sdk-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-reload-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-initial-receipt-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-shared-client-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-idempotent-removal-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
  [
    `packages/db/tests/local-storage-eager-reload-oracle.browser.test.ts`,
    `vitest.local-stores.config.ts`,
  ],
  [
    `packages/db/tests/source-health-initial-load-oracle.browser.test.ts`,
    `vitest.source-health-browser.config.ts`,
  ],
  ...[
    `native-powersync-hooks-oracle.browser.test.ts`,
    `native-powersync-union-oracle.browser.test.ts`,
    `adapter-persisted-demand-oracle.browser.test.ts`,
    `adapter-persisted-demand-peer-oracle.browser.test.ts`,
    `adapter-persisted-demand-acceptance-oracle.browser.test.ts`,
    `persisted-source-fifo-oracle.browser.test.ts`,
    `reload-class-oracle.browser.test.ts`,
    `resume-row-projection-oracle.browser.test.ts`,
    `native-powersync-batch-decode-oracle.browser.test.ts`,
    `native-powersync-batch-decode-mutations-oracle.browser.test.ts`,
    `trailbase-mutation-events-oracle.browser.test.ts`,
    `native-powersync-initial-receipt-oracle.browser.test.ts`,
    `query-cross-adapter-oracle.browser.test.ts`,
    `powersync-direct-shared-client-oracle.browser.test.ts`,
    `powersync-direct-request-boundary-oracle.browser.test.ts`,
    `powersync-direct-startup-ownership-oracle.browser.test.ts`,
    `powersync-direct-eager-oracle.browser.test.ts`,
    `powersync-direct-eager-source-oracle.browser.test.ts`,
    `powersync-direct-persisted-receipt-oracle.browser.test.ts`,
    `powersync-direct-subsets-oracle.browser.test.ts`,
    `powersync-direct-persisted-subsets-oracle.browser.test.ts`,
    `powersync-direct-startup-oracle.browser.test.ts`,
    `powersync-direct-decode-oracle.browser.test.ts`,
    `powersync-direct-mutation-oracle.browser.test.ts`,
    `powersync-direct-persisted-demand-oracle.browser.test.ts`,
    `powersync-direct-cursor-persisted-demand-oracle.browser.test.ts`,
  ].map(
    (file) =>
      [
        `packages/browser-db-sqlite-persistence/e2e/${file}`,
        `vitest.adapter-oracles.config.ts`,
      ] as const,
  ),
  [
    `packages/electric-db-collection/tests/cross-adapter-receiving-oracle.browser.test.ts`,
    `vitest.cross-adapter.config.ts`,
  ],
  [
    `packages/rxdb-db-collection/tests/initial-receipt-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/rxdb-db-collection/tests/shared-client-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/rxdb-db-collection/tests/eager-gate-conformance-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/auth-app-oracle.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/public-pagination-oracle.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/lazy-paging-oracle.test.ts`,
    `vitest.lazy.e2e.config.ts`,
  ],
  [
    `packages/electric-db-collection/e2e/electric.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/reload-class-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electron-db-sqlite-persistence/tests/atomic-subset-reload-oracle.electron.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/tests/follower-rotation-opfs-oracle.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/atomic-subset-reload-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/reload-reconciliation-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/query-scope-omission-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/tests/persisted-baseline-lifecycle-oracle.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/query-rejected-write-cutoff-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/query-persisted-direct-ownership-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/e2e/query-immediate-cache-oracle.browser.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/tests/trailbase-hydration-oracle.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/tests/trailbase-eager-live-source-oracle.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/browser-db-sqlite-persistence/tests/native-browser-context-oracle.test.ts`,
    `vitest.adapter-oracles.config.ts`,
  ],
  [
    `packages/supabase-db-collection/tests/eager-live-source-oracle.browser.test.ts`,
    `vitest.browser-oracles.config.ts`,
  ],
  [
    `packages/supabase-db-collection/e2e/query-once-aggregate-oracle.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/supabase-db-collection/e2e/realtime-filter-handoff-oracle.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/backend-oracle.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/lazy-app-write-oracle.test.ts`,
    `vitest.lazy.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/lazy-boundary-oracle.test.ts`,
    `vitest.lazy.e2e.config.ts`,
  ],
  [
    `packages/convex-db-collection/e2e/lazy-concurrency-oracle.test.ts`,
    `vitest.lazy.e2e.config.ts`,
  ],
  [
    `packages/electric-db-collection/e2e/sql-predicate-semantics-oracle.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/electric-db-collection/e2e/collection-gc.e2e.test.ts`,
    `vitest.e2e.config.ts`,
  ],
  [
    `packages/db-adapter-conformance/tests/neon-realtime-oracle.property.test.ts`,
    `vitest.neon.config.ts`,
  ],
])

export const oracleReplayManifest: ReadonlyArray<OracleReplayManifestEntry> = [
  ...registeredOracleProperties,
].map((property) => {
  const file = owners.get(property)
  const status =
    file === undefined
      ? `no-named-owner`
      : file.endsWith(`.spec.ts`)
        ? `browser-replay`
        : reseededProperties.has(property)
          ? `reseeded-campaign`
          : enumeratedProperties.has(property)
            ? `enumerated-campaign`
            : property.endsWith(`-statistics`) ||
                property.endsWith(`.scenario-statistics`)
              ? `statistics-only`
              : `assertion`
  const outsidePackages = file?.startsWith(`packages/../`) === true
  // An owner outside packages/ replays from its own directory, with the
  // Vitest config that includes it there.
  const outsidePath = file?.slice(`packages/../`.length)
  const cwd = outsidePackages
    ? outsidePath!.slice(0, outsidePath!.lastIndexOf(`/`))
    : file?.split(`/`).slice(0, 2).join(`/`)
  const outsideConfig =
    cwd === undefined ? undefined : outsideReplayConfigs.get(cwd)
  const testNamePattern = directReplayTestName(property)
  const config = outsidePackages
    ? outsideConfig
    : file === undefined
      ? undefined
      : ownerReplayConfigs.get(file)
  return {
    property,
    status,
    file,
    ...(sources.has(property) ? { source: sources.get(property) } : {}),
    cwd,
    testNamePattern,
    command:
      file === undefined
        ? undefined
        : status === `browser-replay`
          ? `pnpm exec playwright test --config playwright.indexed-db.config.ts ${file.split(`/`).slice(2).join(`/`)}`
          : status === `reseeded-campaign`
            ? `pnpm exec vitest run ${file.split(`/`).slice(2).join(`/`)}`
            : status === `enumerated-campaign`
              ? `env -u TANSTACK_DB_ORACLE_SEED -u TANSTACK_DB_ORACLE_PATH -u TANSTACK_DB_ORACLE_PROPERTY -u TANSTACK_DB_ORACLE_UNIT pnpm exec vitest run ${config === undefined ? `` : `--config ${config} `}-t '${testNamePattern!.replaceAll(`'`, `'\\''`)}' ${outsidePackages ? file.split(`/`).pop() : file.split(`/`).slice(2).join(`/`)}`
              : outsidePackages
                ? `node --import tsx ${`../`.repeat(cwd!.split(`/`).length)}packages/db/tests/oracle-replay.ts ${outsideConfig === undefined ? `` : `--config ${outsideConfig} `}${file.split(`/`).pop()}`
                : `node --import tsx ${cwd === `packages/db` ? `tests` : `../db/tests`}/oracle-replay.ts ${ownerReplayConfigs.has(file) ? `--config ${ownerReplayConfigs.get(file)} ` : ``}${file.split(`/`).slice(2).join(`/`)}`,
    environment:
      status === `statistics-only`
        ? [
            `TANSTACK_DB_ORACLE_STATISTICS=1 (sampling only; no exact assertion replay)`,
          ]
        : status === `reseeded-campaign`
          ? [`TANSTACK_DB_ORACLE_SEED`]
          : status === `enumerated-campaign`
            ? []
            : [
                `TANSTACK_DB_ORACLE_SEED`,
                `TANSTACK_DB_ORACLE_PATH`,
                `TANSTACK_DB_ORACLE_PROPERTY`,
                `TANSTACK_DB_ORACLE_UNIT`,
              ],
  }
})

for (const property of owners.keys()) {
  if (!registeredOracleProperties.has(property)) {
    throw new Error(`replay owner missing from registry: ${property}`)
  }
}
