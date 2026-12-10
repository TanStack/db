/**
 * Checker calibration only. No Collection, provider or SQLite path runs here.
 * Row/metadata observations come from the shared session model. Explicit synthetic
 * claims, clocks and journals let the full shared checker qualify each account.
 * D21 permits abandonment before handoff; issue-2056 permits terminal failure
 * after publication. One observed trace must have one complete account.
 * Each cut carries its own exact claim catalogue. A renewal extends R0 only
 * after the held cut; at the latest deadline, that exact claim is expired.
 */
import { absentMarker } from '../../db/tests/sync-metadata-session-oracle'
import { metadataLineageAccounts } from './sync-metadata-cache-lineage-oracle'
import type {
  LineageRead,
  MetadataLineageCut,
  MetadataLineageResult,
} from './sync-metadata-cache-lineage-driver'
import type {
  LineageDurableProjection,
  MetadataLineageHistory,
} from './sync-metadata-cache-lineage-oracle'
import type {
  PersistedCacheGenerationClaim,
  PersistedStorageTarget,
  PersistedTx,
} from '../src'

const target = (
  claim: PersistedCacheGenerationClaim,
): PersistedStorageTarget => ({
  kind: 'managed',
  storageCollectionId: claim.storageCollectionId,
  claimId: claim.claimId,
})
const claim = (
  storageCollectionId: string,
  claimId: string,
  expiresAtMs: number,
) => ({ storageCollectionId, claimId, expiresAtMs })
type Snapshot = Extract<LineageRead, { kind: 'fulfilled' }>['snapshot']
const snapshot = (projection: LineageDurableProjection, seq = 1): Snapshot => ({
  rows: Object.entries(projection.rows)
    .filter(([, value]) => value !== absentMarker)
    .map(([key, value]) => ({
      key: Number(key),
      value: value as Record<string, unknown>,
      ...(projection.rowMetadata[key] === absentMarker
        ? {}
        : { metadata: projection.rowMetadata[key] }),
    })),
  collectionMetadata: projection.collection.map(([key, value]) => ({
    key,
    value,
  })),
  latestTerm: 1,
  latestSeq: seq,
  latestRowVersion: seq,
  resetEpoch: 0,
  keySet: { status: 'consistent' },
  sourceProgressCompatible: true,
})
const transaction = (
  txId: string,
  authority: PersistedCacheGenerationClaim,
  projection: LineageDurableProjection,
  seq: number,
): PersistedTx => ({
  txId,
  term: 1,
  seq,
  rowVersion: seq,
  cacheGenerationClaimId: authority.claimId,
  mutations: snapshot(projection).rows.map(({ key, value }) => ({
    type: 'insert',
    key,
    value,
  })),
  rowMetadataMutations: snapshot(projection)
    .rows.filter((row) => row.metadata !== undefined)
    .map((row) => ({ type: 'set', key: row.key, value: row.metadata })),
  collectionMetadataMutations: projection.collection.map(([key, value]) => ({
    type: 'set',
    key,
    value,
  })),
})

/** Fabricated recording; its only authority is as input to checker calibration. */
export function metadataLineageBranchControl(
  history: MetadataLineageHistory,
  branch: 'terminal' | 'abandoned',
): MetadataLineageResult {
  if (history.profile !== 'expired-receiver-write')
    throw new Error('whole-account controls require receiver write expiry')
  const accounts = metadataLineageAccounts(history)
  const account = accounts[branch === 'terminal' ? 0 : 1]!
  const originalReceiverExpiry = 1_101_000
  const receiverExpiry = history.renewBeforeExpiry
    ? 1_201_000
    : originalReceiverExpiry
  const beforeNow = 201_002
  const expiredNow = receiverExpiry + (history.expiryOffset ?? 1)
  const roles = {
    S0: claim('g0', 's0', 1_001_000),
    R0: claim('g0', 'r0', originalReceiverExpiry),
    P0: claim('g0', 'p0', 3_001_000),
    W1: claim('g1', 'w1', 3_001_000),
    private: claim('g2', 'r-private', 4_001_000),
  }
  const catalogueClaims = (
    authorities: Record<string, ReturnType<typeof claim>>,
  ) =>
    Object.values(authorities).map((authority) => ({
      claim_id: authority.claimId,
      physical_id: authority.storageCollectionId,
      expires_at_ms: authority.expiresAtMs,
    }))
  const origin = account[0]!.origin
  const head = account[1]!.head!
  const published = accounts[0]![2]!.source![0]!
  const publishedDurable = {
    rows: published.base,
    rowMetadata: published.rowMetadata,
    collection: published.list,
  }
  const old = transaction('calibration-original', roles.R0, publishedDurable, 2)
  const seed = transaction('calibration-seed', roles.S0, origin, 1)
  const headSeed = transaction('calibration-head-seed', roles.W1, head, 1)
  const headCollision = transaction(
    'calibration-head-collision',
    roles.W1,
    head,
    2,
  )
  const fresh = transaction(
    'calibration-fresh',
    roles.private,
    account.at(-1)!.receiver ?? publishedDurable,
    1,
  )
  const app = (
    tx: PersistedTx,
    authority: PersistedCacheGenerationClaim,
    state: 'fulfilled' | 'rejected',
    adapter = 0,
  ) => ({ tx, target: target(authority), state, adapter })
  const applications: MetadataLineageResult['applications'] = [
    app(seed, roles.S0, 'fulfilled'),
    app(headSeed, roles.W1, 'fulfilled'),
    app(headCollision, roles.W1, 'fulfilled'),
    branch === 'terminal'
      ? app(old, roles.R0, 'rejected', 1)
      : app(fresh, roles.private, 'fulfilled', 1),
  ]
  const committed = applications.slice(0, 3).map((entry) => ({
    collection_id:
      entry.target.kind === 'managed' ? entry.target.storageCollectionId : '',
    tx_id: entry.tx.txId,
    term: entry.tx.term,
    seq: entry.tx.seq,
  }))
  const result: MetadataLineageResult = {
    cuts: [],
    requests: [
      {
        tx: old,
        collectionId: 'g0',
        callbackIndex: 0,
        coreRun: 0,
        admittingTarget: target(roles.R0),
        receiptState: 'rejected',
      },
    ],
    callbacks: [
      { coreRun: 0, cleanup: branch === 'abandoned', target: target(roles.R0) },
    ],
    applications,
    operations: [
      {
        method: 'resume snapshot',
        target: target(roles.R0),
        coreRun: 0,
        callbackIndex: 0,
      },
    ],
    lateAttempts: [],
    initialLeadership: history.role === 0 ? [true, false] : [false, true],
    collision: { source: old, head: snapshot(head, 2) },
    diagnostics: [],
    cleanupErrors: [],
    completed: true,
    renewals: history.renewBeforeExpiry
      ? [
          {
            adapter: 1,
            storageCollectionId: roles.R0.storageCollectionId,
            claimId: roles.R0.claimId,
            atNow: 201_001,
            expiresAtMs: receiverExpiry,
          },
        ]
      : [],
    expiry: {
      role: 'R0',
      claimId: roles.R0.claimId,
      storageCollectionId: roles.R0.storageCollectionId,
      expiresAtMs: receiverExpiry,
      ...(history.renewBeforeExpiry
        ? { renewedFromExpiresAtMs: originalReceiverExpiry }
        : {}),
      beforeNow,
      now: expiredNow,
      before: catalogueClaims({
        S0: roles.S0,
        R0: { ...roles.R0, expiresAtMs: receiverExpiry },
        P0: roles.P0,
        W1: roles.W1,
      }),
    },
  }
  if (branch === 'abandoned') {
    result.callbacks.push({
      coreRun: 0,
      cleanup: false,
      target: target(roles.private),
    })
    result.requests.push({
      tx: fresh,
      collectionId: 'g2',
      callbackIndex: 1,
      coreRun: 0,
      admittingTarget: target(roles.private),
      receiptState: 'applied',
    })
  } else
    result.terminalAdmission = { before: 4, after: 4, publicRow: absentMarker }
  result.cuts = account.map((expected, index): MetadataLineageCut => {
    const recovered = branch === 'abandoned' && index >= 3
    const now = index < 3 ? 101_000 + index * 50_000 : expiredNow
    // A renewal happens after the held cut. Earlier catalogue rows and role
    // descriptors retain their earlier deadline; no final authority leaks back.
    const currentRoles = {
      S0: roles.S0,
      R0: {
        ...roles.R0,
        expiresAtMs: index < 3 ? originalReceiverExpiry : receiverExpiry,
      },
      P0: roles.P0,
      ...(index > 0 ? { W1: roles.W1 } : {}),
      ...(recovered ? { private: roles.private } : {}),
    }
    const claimsAtCut = catalogueClaims(currentRoles)
    const receiver = target(recovered ? roles.private : roles.R0)
    const reads: Array<LineageRead> = []
    for (const name of ['S0', 'R0', 'P0', 'W1'] as const) {
      if (name === 'W1' && !expected.head) continue
      const authority = currentRoles[name]!
      reads.push(
        now >= authority.expiresAtMs
          ? {
              role: name,
              target: target(authority),
              kind: 'rejected',
              error: {
                name: 'SyntheticExpiredClaim',
                message: 'checker calibration',
              },
            }
          : {
              role: name,
              target: target(authority),
              kind: 'fulfilled',
              snapshot: snapshot(
                name === 'W1' ? head : origin,
                index >= 2 && name === 'W1' ? 2 : 1,
              ),
            },
      )
    }
    reads.push(
      expected.receiver
        ? {
            role: 'receiver',
            target: receiver,
            kind: 'fulfilled',
            snapshot: snapshot(expected.receiver),
          }
        : {
            role: 'receiver',
            target: receiver,
            kind: 'rejected',
            error: {
              name: 'SyntheticExpiredClaim',
              message: 'checker calibration',
            },
          },
    )
    const requestStates: MetadataLineageCut['requestStates'] =
      index < 2
        ? []
        : index === 2
          ? ['pending']
          : recovered && index === 4
            ? ['rejected', 'applied']
            : ['rejected']
    const applicationStates: MetadataLineageCut['applicationStates'] =
      index < 3
        ? Array.from({ length: index + 1 }, () => 'fulfilled' as const)
        : branch === 'terminal'
          ? ['fulfilled', 'fulfilled', 'fulfilled', 'rejected']
          : index === 3
            ? ['fulfilled', 'fulfilled', 'fulfilled']
            : ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']
    return {
      name: expected.name,
      now,
      source: structuredClone(
        expected.source?.[index === 2 && branch === 'terminal' ? 1 : 0],
      ),
      status: branch === 'terminal' && index >= 3 ? 'crashed' : 'ready',
      coreRun: 0,
      callbackIndex: recovered ? 1 : 0,
      callbacks: result.callbacks
        .slice(0, recovered ? 2 : 1)
        .map((entry, callbackIndex) => ({
          ...structuredClone(entry),
          cleanup: recovered && callbackIndex === 0,
        })),
      claimsAtCut: structuredClone(claimsAtCut),
      receiver,
      roles: structuredClone(currentRoles),
      reads,
      requestCount: requestStates.length,
      applicationCount: applicationStates.length,
      requestStates,
      applicationStates,
      catalogue: {
        claims: structuredClone(claimsAtCut),
        committed: [
          ...committed.slice(0, Math.min(index + 1, 3)),
          ...(recovered && index === 4
            ? [{ collection_id: 'g2', tx_id: fresh.txId, term: 1, seq: 1 }]
            : []),
        ],
      },
      ...(expected.receipt
        ? {
            receipt: {
              state: expected.receipt,
              ...(index === 3 || (branch === 'terminal' && index === 4)
                ? branch === 'terminal'
                  ? { isDurabilityError: true }
                  : { isCancellation: true }
                : {}),
            },
          }
        : {}),
    }
  })
  if (branch === 'abandoned')
    result.lateAttempts.push({
      checkpoint: result.cuts[3]!.name,
      callbackIndex: 0,
      source: structuredClone(result.cuts[3]!.source!),
      status: 'ready',
      outcome: 'rejected',
    })
  return result
}
