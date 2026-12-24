/**
 * The three persisted production paths that every session grammar host
 * drives: partial updates, full-row updates, and on-demand loading. Hosts
 * select a path by name, so a request crosses page and renderer boundaries
 * as data.
 */
import {
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
} from '../../db/tests/sync-metadata-session-oracle'

export const sessionGrammarPaths = {
  partial: persistedPeerGrammar,
  full: persistedPeerFullGrammar,
  'on-demand': persistedPeerOnDemandGrammar,
}

/** The path a host drives and the tab elected writer, if any. */
export type SessionHostChoice = {
  path: keyof typeof sessionGrammarPaths
  role: 0 | 1 | undefined
}
