/**
 * The shared complete-result and terminal-gate models judge Supabase's
 * production Collection options with a fresh QueryClient and controlled
 * PostgREST responses. Both the first sync run and a public reload must honor
 * the new source result. The SDK and QueryObserver stay in the receiving path.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import {
  registerEagerGateFailureConformance,
  registerEagerReloadConformance,
} from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { observeSupabaseInitialReceipt } from './initial-receipt-receiving-driver'
import {
  observeSupabaseReload,
  supabaseGateAdapter,
  supabaseReloadAdapter,
} from './eager-reload-receiving-driver'

registerEagerReloadConformance(
  `adapter.supabase.eager-reload`,
  supabaseReloadAdapter,
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    replacement: `snapshot-and-sweep`,
    receive: observeSupabaseReload,
  },
)

registerEagerGateFailureConformance(
  `adapter.supabase.eager-gate`,
  supabaseGateAdapter,
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    entries: [`fresh`, `reload`],
  },
)

registerInitialReceiptConformance(
  `adapter.supabase.initial-receipt`,
  async (history) => {
    const detached: Array<string> = []
    const record = (error: unknown) => detached.push(String(error))
    process.on(`unhandledRejection`, record)
    try {
      return await observeSupabaseInitialReceipt(history, detached)
    } finally {
      process.off(`unhandledRejection`, record)
    }
  },
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    limits: `Node, controlled PostgREST transport and initial applied receipt; no durable-storage claim.`,
  },
)
