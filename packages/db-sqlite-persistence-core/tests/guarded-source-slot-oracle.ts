/**
 * # Does a guarded receipt tell the truth about durable source acceptance?
 *
 * RFC #1659 invariant 7, source-token identity/idempotence, and AGENTS.md's
 * contradictory-collaborator rule require a guarded successor that SQLite
 * skipped to fail before candidate acceptance, rather than report success.
 * Correct durable application is also allowed. Exact immutable-ID replay and
 * another ID for the same complete source position stay idempotent.
 *
 * The original independent-coordinator histories remain diagnostic for distinct
 * successors: this law establishes no support for two independent allocators.
 * The new coordinatorFault field instead names an explicit malformed input at
 * the allocation boundary of one normal source history. Tokens are opaque;
 * the authored sequence defines Q then R, with matching or outdated predecessor.
 * Same-token/different-complete-materialization contradictions remain excluded.
 *
 * Limits: eager Collections, a serialized real SQLite driver, one slot reuse,
 * complete same-key/new-key or metadata-only successor, exact replay, and a
 * later lawful source commit observed after fresh restore. No provider SDK,
 * elected-writer collision, transport, optimism, or allocator recovery promise.
 */
import fc from 'fast-check'

export type GuardCollisionHistory = {
  sameKey: boolean
  sameEndpoint: boolean
  value: number
  /** A fault at allocation, separate from the legal authored source history. */
  coordinatorFault?: {
    predecessor: `matching` | `outdated`
    metadataOnly: boolean
  }
}
export const guardCollisionHistory: fc.Arbitrary<GuardCollisionHistory> =
  fc.record(
    {
      sameKey: fc.boolean(),
      sameEndpoint: fc.boolean(),
      value: fc.integer(),
      coordinatorFault: fc.option(
        fc.record({
          predecessor: fc.constantFrom(
            `matching` as const,
            `outdated` as const,
          ),
          metadataOnly: fc.boolean(),
        }),
        { nil: undefined },
      ),
    },
    { requiredKeys: [`sameKey`, `sameEndpoint`, `value`] },
  )
export const guardCollisionState = (history: GuardCollisionHistory) =>
  history.coordinatorFault
    ? `coordinator slot reuse: ${history.sameEndpoint ? `same complete position` : history.coordinatorFault.metadataOnly ? `metadata-only successor` : history.sameKey ? `same-key successor` : `new-key successor`} with ${history.coordinatorFault.predecessor} predecessor`
    : history.sameEndpoint
      ? `same materialization under a different transaction ID`
      : `${history.sameKey ? `same-key` : `new-key`} successor at an occupied slot`
export const guardCollisionConstructions = [
  { sameKey: true, sameEndpoint: true },
  { sameKey: true, sameEndpoint: false },
  { sameKey: false, sameEndpoint: false },
].map(({ sameKey, sameEndpoint }) => ({
  name: guardCollisionState({ sameKey, sameEndpoint, value: 0 }),
  enters: [guardCollisionState({ sameKey, sameEndpoint, value: 0 })],
  build: (history: GuardCollisionHistory): GuardCollisionHistory => ({
    ...history,
    sameKey,
    sameEndpoint,
    coordinatorFault: undefined,
  }),
}))
// These are not two supported allocators. A normal source first establishes
// Q; the next source callback is legal, and only the coordinator's allocated
// position is deliberately replaced with the already occupied position.
for (const predecessor of [`matching`, `outdated`] as const) {
  for (const profile of [
    `same-key`,
    `new-key`,
    `metadata-only`,
    `duplicate`,
  ] as const) {
    const values = {
      sameKey: profile !== `new-key`,
      sameEndpoint: profile === `duplicate`,
      coordinatorFault: {
        predecessor,
        metadataOnly: profile === `metadata-only`,
      },
    }
    const name = guardCollisionState({ ...values, value: 0 })
    guardCollisionConstructions.push({
      name,
      enters: [name],
      build: (history: GuardCollisionHistory): GuardCollisionHistory => ({
        ...history,
        ...values,
        coordinatorFault: { ...values.coordinatorFault },
      }),
    })
  }
}

export type GuardRow = { id: string; value: number }
export type GuardCollisionResult = {
  cleanupErrors?: ReadonlyArray<string>
  firstRows: Array<GuardRow>
  conflictingRows: Array<GuardRow>
  conflictingPublications: Array<Array<GuardRow>>
  durableAtConflict: Array<GuardRow>
  durableToken: unknown
  receipt: `fulfilled` | `rejected`
  refusalCode?: string
  sameSlot: boolean
  differentId: boolean
  exactReplay: boolean
  laterReceipt: boolean
  reopenedRows: Array<GuardRow>
  successorDiagnostic?: {
    receipt: `fulfilled` | `rejected`
    publicRows: Array<GuardRow>
    durableRows: Array<GuardRow>
  }
  allocationFault?: {
    injected: boolean
    inputHadFreshPosition: boolean
    durableVersionBefore: number
    durableVersionAfter: number
    journalCountBefore: number
    journalCountAfter: number
    candidateIdPresent: boolean
    firstIdPresent: boolean
    laterToken: unknown
  }
  reached: string
}

/**
 * Fold the authored provider inputs, independently of slot allocation. A receipt
 * may truthfully accept the complete successor or refuse it before acceptance.
 * The comparison selects that allowed branch from the receipt, never from rows
 * or token data produced by SQLite. Identical rows at a new provider position
 * still require the new durable token; token equality is not row equality.
 */
export function guardedSlotModel(history: GuardCollisionHistory) {
  const first = { id: `first`, value: history.value }
  const successor =
    history.sameEndpoint || history.coordinatorFault?.metadataOnly
      ? [first]
      : history.sameKey
        ? [{ id: `first`, value: history.value + 1 }]
        : [first, { id: `second`, value: history.value + 1 }]
  return {
    first,
    later: { id: `later`, value: history.value + 2 },
    successor,
    nextToken: history.sameEndpoint ? `head` : `other-head`,
    duplicate: history.sameEndpoint,
  }
}
