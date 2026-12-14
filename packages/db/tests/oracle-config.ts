// TanStack DB's oracle configuration. The oracle framework lives in
// @tanstack/oracles. This module supplies what is specific to TanStack DB: the
// replay variables that earlier versions read and that now fail, and the
// TANSTACK_DB_ORACLE prefix of its environment variables. Importing this
// module configures the framework, so every shim that re-exports the
// framework imports it first.
//
// It names no property ids. Every oracle file loads this module, so a list of
// ids here changed an input of every stored gap-report result whenever a law
// was added. The framework's `oracle-replay` command makes the list
// unnecessary: a replay passes only when the named law ran in the named file
// and passed, so a mistyped, renamed, or moved id fails as `never ran`.
import { configureOracles } from '@tanstack/oracles'

export * from '@tanstack/oracles'

// Aggregate reach belongs to complete generated campaigns. Constructed and
// determinism units execute individual histories and cannot meet those minima.
export function isFixedOracleCampaign(name: string): boolean {
  return /^fixed seed -?\d+: generated$/.test(name)
}

export function isGeneratedOracleCampaign(name: string): boolean {
  return name === `random seed: generated` || isFixedOracleCampaign(name)
}

/**
 * The reach hooks in the oracle files run only for the units that
 * `isGeneratedOracleCampaign` names, so a rename of the framework's campaign
 * units would skip every aggregate reach check without a failure. Given the
 * test names that a generated property registered, this throws unless its
 * random campaign and at least one fixed-seed campaign are among them.
 * oracle-campaign-units.test.ts runs it against a real generated property
 * of the pinned framework, so the check fails closed for every hook.
 */
export function assertGeneratedCampaignUnits(
  names: ReadonlyArray<string>,
): void {
  const random = names.some(
    (name) => isGeneratedOracleCampaign(name) && !isFixedOracleCampaign(name),
  )
  const fixed = names.some(isFixedOracleCampaign)
  if (!random || !fixed)
    throw new Error(
      `a generated oracleProperty registered ${JSON.stringify(names)}, but isGeneratedOracleCampaign names ${random ? `no fixed-seed campaign` : `no random campaign`}; the reach hooks that it gates would run for none of them`,
    )
}

// Vitest's currentTestName includes the enclosing suites.
export function isOracleDeterminismUnit(name: string | undefined): boolean {
  return /\bdeterminism(?:: .*)?$/.test(name ?? ``)
}

/**
 * The id of one cell of a law that a file registers once per cell, such as a
 * `describe.each` row or a named case of a registration helper. An
 * `oracleProperty` id names one law in its file, so a cell's id appends each
 * cell name, in kebab case, to the law's base id:
 * `oracleCellId('index-update.reference-model', 'BTreeIndex')` is
 * `index-update.reference-model.btree-index`. A printed replay line then
 * names the cell that failed. Two cells whose names agree in kebab case get
 * one id, and the framework rejects that file at load.
 */
export function oracleCellId(
  base: string,
  ...cells: ReadonlyArray<string | number | boolean>
): string {
  return [
    base,
    ...cells.map((cell) =>
      String(cell)
        .replace(/([a-z0-9])([A-Z])/g, `$1-$2`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, `-`)
        .replace(/^-|-$/g, ``),
    ),
  ].join(`.`)
}

/**
 * Replay variables that oracles read before they moved to the shared
 * TANSTACK_DB_ORACLE_* variables. Nothing reads them now, so a command that
 * still sets one would run the full campaigns and appear to pass. Reading the
 * config rejects them instead.
 */
const retiredReplayVariables = [
  `CONVEX_ABORT_REPLAY_ORACLE_SEED`,
  `CONVEX_ABORT_REPLAY_ORACLE_PATH`,
  `CONVEX_BACKEND_CONCURRENCY_ORACLE_SEED`,
  `CONVEX_BACKEND_CONCURRENCY_ORACLE_PATH`,
  `CONVEX_BACKEND_DELETE_ORACLE_SEED`,
  `CONVEX_BACKEND_DELETE_ORACLE_PATH`,
  `CONVEX_BACKEND_INSERT_ORACLE_SEED`,
  `CONVEX_BACKEND_INSERT_ORACLE_PATH`,
  `CONVEX_BACKEND_UPDATE_ORACLE_SEED`,
  `CONVEX_BACKEND_UPDATE_ORACLE_PATH`,
  `CONVEX_BOUNDARY_ORACLE_SEED`,
  `CONVEX_BOUNDARY_ORACLE_PATH`,
  `CONVEX_LAZY_APP_ORACLE_SEED`,
  `CONVEX_LAZY_APP_ORACLE_PATH`,
  `CONVEX_LAZY_EXACT_RECEIPT_ORACLE_SEED`,
  `CONVEX_LAZY_EXACT_RECEIPT_ORACLE_PATH`,
  `CONVEX_LAZY_FAILURE_HISTORY_ORACLE_SEED`,
  `CONVEX_LAZY_FAILURE_HISTORY_ORACLE_PATH`,
  `CONVEX_LAZY_HISTORY_ORACLE_SEED`,
  `CONVEX_LAZY_HISTORY_ORACLE_PATH`,
  `CONVEX_LAZY_INTERLEAVING_ORACLE_SEED`,
  `CONVEX_LAZY_INTERLEAVING_ORACLE_PATH`,
  `CONVEX_LAZY_LIFECYCLE_ORACLE_SEED`,
  `CONVEX_LAZY_LIFECYCLE_ORACLE_PATH`,
  `CONVEX_LAZY_NATIVE_RECEIPT_ORACLE_SEED`,
  `CONVEX_LAZY_NATIVE_RECEIPT_ORACLE_PATH`,
  `CONVEX_LAZY_PUBLICATION_ORACLE_SEED`,
  `CONVEX_LAZY_PUBLICATION_ORACLE_PATH`,
  `CONVEX_LAZY_RECEIPT_ORACLE_SEED`,
  `CONVEX_LAZY_RECEIPT_ORACLE_PATH`,
  `CONVEX_LAZY_SUFFIX_ORACLE_SEED`,
  `CONVEX_LAZY_SUFFIX_ORACLE_PATH`,
  `CONVEX_LAZY_VALUES_ORACLE_SEED`,
  `CONVEX_LAZY_VALUES_ORACLE_PATH`,
  `CONVEX_LAZY_VERSION_ORACLE_SEED`,
  `CONVEX_LAZY_VERSION_ORACLE_PATH`,
  `CONVEX_LAZY_WORK_ORACLE_SEED`,
  `CONVEX_LAZY_WORK_ORACLE_PATH`,
  `CONVEX_LOAD_OUTCOME_ORACLE_SEED`,
  `CONVEX_LOAD_OUTCOME_ORACLE_PATH`,
  `CONVEX_OFFLINE_ACCEPTANCE_ORACLE_SEED`,
  `CONVEX_OFFLINE_ACCEPTANCE_ORACLE_PATH`,
  `CONVEX_OFFLINE_ORACLE_SEED`,
  `CONVEX_OFFLINE_ORACLE_PATH`,
  `CONVEX_OFFLINE_SOURCE_ORACLE_SEED`,
  `CONVEX_OFFLINE_SOURCE_ORACLE_PATH`,
  `CONVEX_PAGINATION_BOUND_SEED`,
  `CONVEX_PAGINATION_BOUND_PATH`,
  `CONVEX_PAGINATION_ROWS_SEED`,
  `CONVEX_PAGINATION_ROWS_PATH`,
  `CONVEX_PAGINATION_WORK_SEED`,
  `CONVEX_PAGINATION_WORK_PATH`,
  `CONVEX_REVALIDATION_ORACLE_SEED`,
  `CONVEX_REVALIDATION_ORACLE_PATH`,
  `CONVEX_SNAPSHOT_ORACLE_SEED`,
  `CONVEX_SNAPSHOT_ORACLE_PATH`,
  `CONVEX_VALUES_ORACLE_SEED`,
  `CONVEX_VALUES_ORACLE_PATH`,
  `JOINT_REPLAY_ORACLE_SEED`,
  `JOINT_REPLAY_ORACLE_PATH`,
  `UTILS_ORACLE_PROPERTY`,
  `UTILS_ORACLE_SEED`,
  `UTILS_ORACLE_PATH`,
  `COMPARISON_ORACLE_PROPERTY`,
  `COMPARISON_ORACLE_SEED`,
  `COMPARISON_ORACLE_PATH`,
  `PG_SERIALIZER_ORACLE_PROPERTY`,
  `PG_SERIALIZER_ORACLE_SEED`,
  `PG_SERIALIZER_ORACLE_PATH`,
  `PG_SERIALIZER_ORACLE_RUNS`,
  `TANSTACK_DB_ELECTRIC_ORACLE_PROPERTY`,
  `TANSTACK_DB_ELECTRIC_HISTORY_PROPERTY`,
  `TANSTACK_DB_ELECTRIC_HISTORY_SEED`,
  `TANSTACK_DB_ELECTRIC_HISTORY_PATH`,
  `TANSTACK_DB_ELECTRIC_DURABILITY_SEED`,
  `TANSTACK_DB_ELECTRIC_DURABILITY_PATH`,
  `TANSTACK_DB_ELECTRIC_PERSISTENCE_POLICY_SEED`,
  `TANSTACK_DB_ELECTRIC_PERSISTENCE_POLICY_PATH`,
  `TANSTACK_DB_IVM_INDEX_SEED`,
  `TANSTACK_DB_IVM_INDEX_PATH`,
  `TANSTACK_DB_SQLITE_BINDING_SEED`,
  `TANSTACK_DB_SQLITE_BINDING_PATH`,
  `TANSTACK_DB_SQLITE_ORACLE_SEED`,
  `TANSTACK_DB_SQLITE_ORACLE_PATH`,
  `TANSTACK_DB_SQLITE_ORACLE_RUNS`,
  `TANSTACK_DB_WS5A_PROPERTY`,
  `TANSTACK_DB_WS5A_SEED`,
  `TANSTACK_DB_WS5A_PATH`,
  `TANSTACK_INDEXEDDB_ORACLE_SEED`,
  `TANSTACK_INDEXEDDB_ORACLE_PATH`,
  `TANSTACK_INDEXEDDB_BROWSER_SEED`,
  `TANSTACK_INDEXEDDB_BROWSER_PATH`,
  `TANSTACK_DB_PROXY_CALLBACK_SEED`,
  `TANSTACK_DB_PROXY_CALLBACK_PATH`,
  `TANSTACK_DB_PROXY_REVERT_SEED`,
  `TANSTACK_DB_PROXY_REVERT_PATH`,
  `TANSTACK_DB_PROXY_NATIVE_SEED`,
  `TANSTACK_DB_PROXY_NATIVE_PATH`,
  `TANSTACK_DB_IVM_HASH_IDENTITY_SEED`,
  `TANSTACK_DB_IVM_HASH_IDENTITY_PATH`,
  `TANSTACK_DB_IVM_CONSOLIDATE_SEED`,
  `TANSTACK_DB_IVM_CONSOLIDATE_PATH`,
  `TANSTACK_INDEXEDDB_PENDING_SEED`,
  `TANSTACK_INDEXEDDB_PENDING_PATH`,
  `TANSTACK_DB_OFFLINE_ORACLE_SEED`,
  `TANSTACK_DB_OFFLINE_ORACLE_PATH`,
  `TANSTACK_DB_OFFLINE_ORACLE_RUNS`,
  `OFFLINE_ORACLE_SEED`,
  `OFFLINE_ORACLE_PATH`,
  `OFFLINE_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_LIFECYCLE_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_LIFECYCLE_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_LIFECYCLE_ORACLE_PATH`,
  `TANSTACK_DB_OPFS_MIXED_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_MIXED_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_MIXED_ORACLE_PATH`,
  `TANSTACK_DB_OPFS_FAILURE_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_FAILURE_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_FAILURE_ORACLE_PATH`,
  `TANSTACK_DB_OPFS_TERMINAL_EVENT_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_TERMINAL_EVENT_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_TERMINAL_EVENT_ORACLE_PATH`,
  `TANSTACK_DB_OPFS_CLOSE_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_CLOSE_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_CLOSE_ORACLE_PATH`,
  `TANSTACK_DB_OPFS_REQUEST_ORDER_ORACLE_SEED`,
  `TANSTACK_DB_OPFS_REQUEST_ORDER_ORACLE_RUNS`,
  `TANSTACK_DB_OPFS_REQUEST_ORDER_ORACLE_PATH`,
  `TANSTACK_DB_IVM_HASH_RETRY_SEED`,
  `TANSTACK_DB_IVM_HASH_RETRY_PATH`,
  `TANSTACK_DB_IVM_HASH_GRAPH_SEED`,
  `TANSTACK_DB_IVM_HASH_GRAPH_PATH`,
  `TANSTACK_DB_IVM_MIXED_GRAPH_SEED`,
  `TANSTACK_DB_IVM_MIXED_GRAPH_PATH`,
  `TANSTACK_DB_IVM_MIXED_GRAPH_FAULT`,
  `TANSTACK_DB_IVM_HASH_SEED`,
  `TANSTACK_DB_IVM_HASH_PATH`,
  `TANSTACK_DB_IVM_ORACLE_SEED`,
  `TANSTACK_DB_IVM_ORACLE_RUNS`,
  `TANSTACK_DB_IVM_ORACLE_PATH`,
  `TANSTACK_DB_IVM_TOPK_SUPPORT_SEED`,
  `TANSTACK_DB_IVM_TOPK_SUPPORT_PATH`,
  `TANSTACK_DB_IVM_TOPK_SUPPORT_RUNS`,
  `TANSTACK_DB_SQLITE_BOOLEAN_ORACLE_RUNS`,
  `TANSTACK_DB_SQLITE_BOOLEAN_ORACLE_SEED`,
  `TANSTACK_DB_SQLITE_BOOLEAN_ORACLE_PATH`,
  `BTREE_MAP_ORACLE_SEED`,
  `BTREE_MAP_ORACLE_PATH`,
  `INDEXEDDB_ORACLE_SEED`,
  `INDEXEDDB_ORACLE_PATH`,
  `TANSTACK_DB_LIKE_ORACLE_SEED`,
  `TANSTACK_DB_LIKE_ORACLE_RUNS`,
] as const

/** A legacy replay adapter calls this before any oracle reads its selection. */
export function configureDbOracles(): void {
  configureOracles({
    envPrefix: `TANSTACK_DB_ORACLE`,
    retiredVariables: retiredReplayVariables,
  })
}

configureDbOracles()
