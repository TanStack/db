/**
 * The construction budget of a real-host receiver: an oracle that Node
 * already runs at its full budget, run again against a real Chromium OPFS or
 * Electron host. Every base of a constructed history launches real host work
 * (a fresh browser context or Electron window, an OPFS worker, SQLite WASM),
 * so these receivers cost hours at the framework's default of five bases.
 *
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-22: each pull
 * request runs every real-host receiver with a small budget inside the
 * existing E2E jobs, and a nightly workflow runs the full campaigns. A pull
 * request therefore runs one base per constructed history, which still enters
 * every declared state in both campaigns; the nightly workflow sets
 * TANSTACK_DB_ORACLE_RUNS_MULTIPLIER=5, which restores the default five bases
 * (and runs five times the generated budget). Fixed histories, calibrations
 * and determinism units are unchanged.
 */
import { oracleRuns } from './oracle-config'

export const fullRealHostBases = 5

export function realHostBases(): number {
  return Math.min(fullRealHostBases, oracleRuns(1))
}
