/**
 * Runs one shared session grammar history on a receiving host (session
 * receiving grammar R4 and R5). A request names the production path, the
 * elected tab, the host's journal retention and the actions; each host
 * supplies only its receiving driver. Native SQLite, OPFS pages and Electron
 * renderers all execute the same `runSessionHistory`, so a model or
 * legality change reaches every host at once.
 */
import { runSessionHistory } from '../../db/tests/sync-metadata-session-oracle'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import type {
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import type { MetadataReceivingDriver } from './sync-metadata-session-receiving-driver'

export type SessionGrammarPath = keyof typeof sessionGrammarPaths

export type SessionGrammarRequest = {
  family: `session-grammar`
  path: SessionGrammarPath
  role: 0 | 1
  /**
   * The host's journal retention. With 0 every recovery is an unknown read;
   * otherwise the host may answer from a retained journal, which the driver
   * reports as a named-journal recovery input.
   */
  reloadThreshold?: number
  /** Whether the host admits source-progress guards (grammar P5). */
  sourceProgress?: boolean
  actions: ReadonlyArray<SessionAction>
}

export type SessionGrammarResult = Awaited<ReturnType<typeof runSessionHistory>>

/** The receiving grammar on one production path. */
export function sessionGrammarFor(path: SessionGrammarPath): SessionGrammar {
  return { ...sessionGrammarPaths[path], peerTransactions: true }
}

export function runSessionGrammarRequest(
  request: SessionGrammarRequest,
  createDriver: (grammar: SessionGrammar) => Promise<MetadataReceivingDriver>,
): Promise<SessionGrammarResult> {
  const grammar = sessionGrammarFor(request.path)
  return runSessionHistory(grammar, request.actions, () =>
    createDriver(grammar),
  )
}
