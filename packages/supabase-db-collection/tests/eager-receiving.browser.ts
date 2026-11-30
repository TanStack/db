import {
  ConformanceViolation,
  checkEagerLiveSourceHistory,
  resolveEagerLiveSourceHistory,
} from '../../db-adapter-conformance/src'
import { observeEagerGateFailure } from '../../db-adapter-conformance/tests/eager-reload-driver'
import {
  observeSupabaseReload,
  supabaseGateAdapter,
} from './eager-reload-receiving-driver'
import { supabaseEagerDriver } from './eager-receiving-driver'
import { observeSupabaseInitialReceipt } from './initial-receipt-receiving-driver'
import type { EagerLiveSourceHistory } from '../../db-adapter-conformance/src'


export async function runSupabaseEager(history: EagerLiveSourceHistory) {
  const reached: Array<string> = []
  try {
    await checkEagerLiveSourceHistory(
      supabaseEagerDriver,
      resolveEagerLiveSourceHistory(history),
      { reach: (state) => reached.push(state) },
    )
    return { reached }
  } catch (error) {
    if (!(error instanceof ConformanceViolation)) throw error
    return {
      reached,
      violation: { law: error.law, step: error.step, message: error.message },
    }
  }
}

export const runSupabaseReload = observeSupabaseReload

export const runSupabaseGate = (
  history: Parameters<typeof observeEagerGateFailure>[1],
  id: string,
) => observeEagerGateFailure(supabaseGateAdapter, history, id)

export async function runSupabaseInitialReceipt(
  history: Parameters<typeof observeSupabaseInitialReceipt>[0],
) {
  const detached: Array<string> = []
  const record = (event: PromiseRejectionEvent) =>
    detached.push(String(event.reason))
  window.addEventListener(`unhandledrejection`, record)
  try {
    return await observeSupabaseInitialReceipt(history, detached)
  } finally {
    window.removeEventListener(`unhandledrejection`, record)
  }
}

Object.assign(window, {
  runSupabaseEager,
  runSupabaseReload,
  runSupabaseGate,
  runSupabaseInitialReceipt,
})
