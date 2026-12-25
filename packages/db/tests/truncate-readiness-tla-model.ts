// The model is prepared before registration and never reads production. This
// adapter only names observation cuts and decodes the formal ALIAS record.
// TruncateObservations.tla owns the expected status, row and receipt behavior.
// TruncateValidation.tla checks those rules before the graph can be used.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tlaModel } from '@tanstack/oracles/tla'
import type { PreparedTlaModel, TlaState } from '@tanstack/oracles/tla'

const checkpoints: Readonly<Record<string, string>> = {
  Replace: 'replacement status',
  ReadReplacementRows: 'replacement rows',
  ObserveHeldRow: 'held optimistic row',
  ReleaseHandler: 'settled status',
  LaterReplacement: 'later replacement status',
  ReadEmptyReplacement: 'later replacement rows',
  Reentrant: 'reentrant entry',
  ReadReentrantStatuses: 'reentrant batch status',
  ReadReentrantKeys: 'reentrant batch rows',
}

function project(state: TlaState): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(state).map(([key, raw]) => {
      const value: unknown = JSON.parse(
        raw
          .replaceAll('<<', '[')
          .replaceAll('>>', ']')
          .replaceAll('TRUE', 'true')
          .replaceAll('FALSE', 'false'),
      )
      if (key !== 'rows') return [key, value]
      if (!Array.isArray(value)) throw new Error('TLA rows must be a sequence')
      const rows = value.map((row: unknown) => {
        if (
          !Array.isArray(row) ||
          row.length !== 2 ||
          typeof row[0] !== 'number' ||
          typeof row[1] !== 'string'
        )
          throw new Error('TLA rows must contain id/value pairs')
        return { id: row[0], value: row[1] }
      })
      return [key, rows]
    }),
  )
}

export async function prepareTruncateModel<TPlan>(
  family: 'replacement' | 'reentrant',
  held: boolean,
  law: string,
  actions: (plan: TPlan) => Array<string>,
): Promise<PreparedTlaModel<TPlan, Record<string, unknown>>> {
  const work = mkdtempSync(join(tmpdir(), 'truncate-readiness-tla-'))
  try {
    const configFile = join(work, 'boundary.cfg')
    const constants = {
      HoldTruncate: false,
      WaitForVisibility: false,
      EarlyDemandSuccess: false,
      DelayAcceptanceSignal: false,
      FaultEarlyAcceptanceSignal: false,
      FaultRetainPreOnTruncate: false,
      FaultSkipFreshApply: false,
      InitiallyPersisting: held,
      DemandCaller: 'external',
      Family: family,
    }
    writeFileSync(
      configFile,
      [
        'INIT BoundaryInit',
        'NEXT BoundaryNext',
        'ALIAS Observation',
        'CHECK_DEADLOCK FALSE',
        'CONSTANTS',
        ...Object.entries(constants).map(
          ([key, value]) =>
            `${key} = ${typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : JSON.stringify(value)}`,
        ),
        'INVARIANTS',
        'TypeOK',
        'AcceptedSignalFollowsAcceptance',
        'AppliedReceiptsFollowVisibility',
        'TruncateVisibleOnAcceptance',
        'RecoveryCanFinishAfterTruncate',
        'DemandSuccessHasAppliedEvidence',
        'QueuedPreDrainedByTruncate',
        'VisibleBaseFollowsLatest',
        'BoundaryTypeOK',
        'ReplacementRowsApply',
        'HeldOptimisticRowSurvives',
        'LaterReplacementIsEmpty',
        'ReplacementPublicationsAgree',
        'ReentrantEntered',
        'ReentrantStatusSequence',
        'ReentrantFinalRows',
        'PROPERTIES',
        'FailedRunRemainsError',
        'PreserveIntentKeepsStatus',
        'ReadyIntentMakesReady',
        'ReentrantFinalIntent',
        'ErrorIsTerminal',
      ].join('\n'),
    )
    return await tlaModel({
      file: resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../review-evidence/cache-receipt-tla/TruncateValidation.tla',
      ),
      configFile,
      limits: { timeoutMs: 5000, maxStates: 100, maxTransitions: 200 },
      law,
      actions,
      checkpoint: (action) => {
        const checkpoint = checkpoints[action.split('(')[0]!]
        if (!checkpoint) throw new Error(`Unmapped TLA action ${action}`)
        return checkpoint
      },
      project,
    })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
