import fc from 'fast-check'
import { D2 } from '@tanstack/db-ivm'
import { createCollection } from '../../src/collection/index.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import { eq, toArray } from '../../src/query/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A deferred window follows every replay it already awaits. Same-run demand
 * retirement discards one replay without deciding that move. A genuine
 * provider failure from another replay still decides it, even if a health
 * listener replaces the failed replay before the move's continuation runs.
 * An eager source reload with no captured replay does not change the verdict
 * of a different source's same-run demand retirement. See ARCHITECTURE.md,
 * "Atomic window publication" and "Replay participants and failure".
 * Removing the last key starts no asynchronous demand. It can release a
 * replay from reload without asking the graph to yield for a backend answer.
 * A replay starting while a move waits holds the same publication and joins
 * that move, including a failure that its own health listener replaces.
 * Partial requests inherit omitted fields from the latest requested window
 * while a replay holds publication. Repeated failed moves do not accumulate
 * observation work on an independently held replay (law 13).
 */
export const replayRaceLaw =
  'A window follows the verdicts of the replays it awaits. Retirement alone does not pause the graph.'
const settledWindowWorkLaw =
  'A settled window adds no reaction to a later replay in the same sync run.'
export const partialWindowLaw =
  'A partial request inherits omitted fields from the latest requested window.'
export const heldReplayWorkLaw =
  'A held replay retains work for current windows, independent of settled moves.'

const partialWindowCases = [
  'deferred limit inherits the preceding offset',
  'deferred offset inherits the preceding limit',
  'an explicit deferred window overrides both fields',
  'a partial request inherits an already settled window',
] as const
const repeatedFailureCases = [
  'successive rejected windows share one held replay',
  'successive rejected windows without a held peer',
] as const

export const replayRaceCases = [
  'retire peer and replace failure',
  'keep peer and replace failure',
  'retire peer and keep failure',
  'retire peer with successful replay',
  'retire peer after reload with successful replay',
  'retire peer across an unrelated reload',
  'reload an awaited source',
  'later replay fails and is replaced',
  'later replay settles before the first',
  'later replay holds after the first settles',
  'later replay retires with its source',
  ...partialWindowCases,
  ...repeatedFailureCases,
] as const

export type ReplayRaceHistory = {
  id: number
  limit: number
  failures: number
  abortError: boolean
  scenario: (typeof replayRaceCases)[number]
}

const fulfilledWindowBeforeReplay = 'later replay after a fulfilled window'
const rejectedWindowBeforeReplay = 'later replay after a rejected window'

export const replayRaceStates = [
  ...replayRaceCases,
  fulfilledWindowBeforeReplay,
  rejectedWindowBeforeReplay,
]

export function settledWindowWorkState({
  scenario,
}: Pick<ReplayRaceHistory, 'scenario'>) {
  if (scenario === 'later replay settles before the first')
    return fulfilledWindowBeforeReplay
  if (scenario === 'later replay fails and is replaced')
    return rejectedWindowBeforeReplay
  return undefined
}

export function replayRaceArbitrary() {
  return fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    limit: fc.integer({ min: 2, max: 4 }),
    failures: fc.integer({ min: 2, max: 5 }),
    abortError: fc.boolean(),
    scenario: fc.constantFrom(...replayRaceCases),
  })
}

type VerdictState =
  'pending' | 'fulfilled' | 'provider-rejected' | 'core-abort' | 'wrong-error'
type Capture = {
  pendingMove: boolean
  firstPending: boolean
  secondPending: boolean
  liveSignals: boolean
  limit: number | undefined
}
type Retirement = {
  discarded: boolean
  aborted: boolean
  providerStillPending: boolean
  sameRuns: boolean
  reloadReplay: boolean
  graphWork: boolean
  paused: boolean
}
type ProviderVerdict = {
  exactError: boolean
  activeSignal: boolean
  failedReplay: boolean
  replacementPending: boolean
  sameRuns: boolean
}
type UnrelatedReload = {
  rootRestarted: boolean
  childRunsUnchanged: boolean
  providerStillPending: boolean
}
type AwaitedReload = {
  sourceRestarted: boolean
  capturedAborted: boolean
  replacementPending: boolean
  otherStillPending: boolean
}
type LaterReplay = {
  firstStillPending: boolean
  secondPending: boolean
  liveSignals: boolean
  sameRuns: boolean
}
type HeldSettlement = {
  verdict: VerdictState
  limit: number | undefined
  firstHeld: boolean
  secondHeld: boolean
}
type ReplayWork = {
  controlReactions: number
  laterReactions: number
  controlHeld: boolean
  laterHeld: boolean
  sameRun: boolean
  settledWindow: boolean
}
type PartialWindowCut = { replayHeld: boolean; bothPending: boolean }
type RepeatedFailureCut = {
  shortAcquisitions: number
  exactErrors: number
  priorWindows: number
  heldPeerBeforeRelease: boolean
  additionalReactions: number
}

const retiresPeer = ({ scenario }: ReplayRaceHistory) =>
  scenario.startsWith('retire peer')
const retiresReloadedPeer = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'retire peer after reload with successful replay'
const replacesFailure = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'retire peer and replace failure' ||
  scenario === 'keep peer and replace failure' ||
  scenario === 'later replay fails and is replaced'
const joinsLater = ({ scenario }: ReplayRaceHistory) =>
  scenario.startsWith('later replay')
const laterReplayOutlastsFirst = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'later replay holds after the first settles'
const reloadsUnrelatedSource = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'retire peer across an unrelated reload'
const reloadsAwaitedSource = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'reload an awaited source' ||
  scenario === 'later replay retires with its source'
const succeeds = (history: ReplayRaceHistory) =>
  history.scenario === 'retire peer with successful replay' ||
  retiresReloadedPeer(history) ||
  reloadsUnrelatedSource(history) ||
  history.scenario === 'later replay settles before the first' ||
  laterReplayOutlastsFirst(history)

const partialWindow = ({ scenario }: ReplayRaceHistory) =>
  partialWindowCases.some((name) => name === scenario)
const repeatedFailure = ({ scenario }: ReplayRaceHistory) =>
  repeatedFailureCases.some((name) => name === scenario)
const deferredPartial = ({ scenario }: ReplayRaceHistory) =>
  scenario !== 'a partial request inherits an already settled window'
const limitFirst = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'deferred offset inherits the preceding limit'
const explicitOverride = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'an explicit deferred window overrides both fields'
const heldPeer = ({ scenario }: ReplayRaceHistory) =>
  scenario === 'successive rejected windows share one held replay'

export const replayRaceHasFailure = (history: ReplayRaceHistory) =>
  !partialWindow(history) &&
  !repeatedFailure(history) &&
  !succeeds(history) &&
  !reloadsAwaitedSource(history)

// The partial histories write one field per request, except for the explicit
// override. Their complete result is a slice of the unchanged eager root.
function modelPartialWindow(history: ReplayRaceHistory) {
  const offset = explicitOverride(history) ? 2 : 0
  const limit = history.limit
  const final = {
    window: { offset, limit },
    ids: Array.from(
      { length: limit },
      (_, index) => history.id + offset + index,
    ),
  }
  return [
    {
      checkpoint: 'partial window admission',
      value: {
        replayHeld: deferredPartial(history),
        bothPending: deferredPartial(history),
        window: deferredPartial(history)
          ? { offset: 1, limit: 1 }
          : { offset: 0, limit: 1 },
        ids: [history.id + Number(deferredPartial(history))],
      },
    },
    {
      checkpoint: 'partial window settlement',
      value: {
        verdicts: ['fulfilled', 'fulfilled'],
        atReceiptSettlement: [
          deferredPartial(history)
            ? final
            : { window: { offset: 0, limit: 1 }, ids: [history.id] },
          final,
        ],
        ...final,
      },
    },
  ]
}

// Only the independent short replay rejects each move. The same held peer
// can still supply a successful replacement window after those moves end.
// The successful move supplies only a limit. It inherits the settled offset
// because every earlier request for a new offset already rejected.
function modelRepeatedFailures(history: ReplayRaceHistory) {
  return [
    {
      checkpoint: 'same replay across window failures',
      value: {
        shortAcquisitions: history.failures,
        exactErrors: history.failures,
        priorWindows: history.failures,
        heldPeerBeforeRelease: heldPeer(history),
        boundedReactions: true,
      },
    },
    {
      checkpoint: 'window after repeated failures',
      value: {
        pendingBeforeRelease: heldPeer(history),
        verdict: 'fulfilled',
        window: { offset: 1, limit: history.limit },
        ids: Array.from(
          { length: history.limit },
          (_, index) => history.id + 1 + index,
        ),
      },
    },
  ]
}

// Publication waits for both replay verdicts, even when one replay starts
// after the move. A later repair can help future callers. An error already
// owed to this move remains its verdict.
export function modelReplayRace(history: ReplayRaceHistory) {
  if (partialWindow(history)) return modelPartialWindow(history)
  if (repeatedFailure(history)) return modelRepeatedFailures(history)
  const fails = replayRaceHasFailure(history)
  const reloadAborts = reloadsAwaitedSource(history)
  const retire = retiresPeer(history)
  const late = joinsLater(history)
  const lateHeld = laterReplayOutlastsFirst(history)
  return [
    {
      checkpoint: 'captured replays',
      value: {
        pendingMove: true,
        firstPending: true,
        secondPending: !late,
        liveSignals: true,
        limit: 1,
      },
    },
    {
      checkpoint: 'captured replays still hold the move',
      value: { verdict: 'pending', limit: 1, rows: [history.id] },
    },
    ...(late
      ? [
          {
            checkpoint: 'later replay joins',
            value: {
              firstStillPending: true,
              secondPending: true,
              liveSignals: true,
              sameRuns: true,
            },
          },
        ]
      : []),
    ...(retire
      ? [
          {
            checkpoint: 'peer retirement',
            value: {
              discarded: true,
              aborted: true,
              providerStillPending: true,
              sameRuns: true,
              reloadReplay: retiresReloadedPeer(history),
              graphWork: true,
              paused: false,
            },
          },
        ]
      : []),
    ...(reloadsUnrelatedSource(history)
      ? [
          {
            checkpoint: 'unrelated source reload',
            value: {
              rootRestarted: true,
              childRunsUnchanged: true,
              providerStillPending: true,
            },
          },
        ]
      : []),
    ...(reloadAborts
      ? [
          {
            checkpoint: 'awaited source reload',
            value: {
              sourceRestarted: true,
              capturedAborted: true,
              replacementPending: true,
              otherStillPending: true,
            },
          },
        ]
      : []),
    ...(fails
      ? [
          {
            checkpoint: 'provider verdict',
            value: {
              exactError: true,
              activeSignal: true,
              failedReplay: true,
              replacementPending: replacesFailure(history),
              sameRuns: true,
            },
          },
        ]
      : []),
    ...(late
      ? [
          {
            checkpoint: 'one replay still held',
            value: {
              verdict: fails
                ? 'provider-rejected'
                : reloadAborts
                  ? 'core-abort'
                  : 'pending',
              limit: 1,
              firstHeld: !lateHeld,
              secondHeld: lateHeld || reloadAborts,
            },
          },
        ]
      : []),
    {
      checkpoint: 'move settlement',
      value: {
        verdict: fails
          ? 'provider-rejected'
          : reloadAborts
            ? 'core-abort'
            : 'fulfilled',
        limit: succeeds(history) ? history.limit : 1,
        ids: [history.id],
        peerStillHeld: !retire && !late,
      },
    },
    ...(settledWindowWorkState(history)
      ? [
          {
            checkpoint: 'later replay observer work',
            value: {
              controlHeld: true,
              laterHeld: true,
              sameRun: true,
              settledWindow: true,
              noAdditionalReactions: true,
            },
          },
        ]
      : []),
  ]
}

export function checkReplayRace(
  history: ReplayRaceHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelReplayRace>,
): Verdict {
  const supplementalLaw = partialWindow(history)
    ? partialWindowLaw
    : repeatedFailure(history)
      ? heldReplayWorkLaw
      : undefined
  if (
    supplementalLaw &&
    !reachedReplayRace(history, trace).includes(history.scenario)
  ) {
    return {
      kind: 'violation',
      law: supplementalLaw,
      checkpoint: 'replay race reach',
      difference:
        'The generated history did not reach its declared window state.',
    }
  }
  for (const [index, outcome] of expected.entries()) {
    const entry = trace[index]
    const work =
      entry?.checkpoint === 'later replay observer work'
        ? (entry.value as ReplayWork)
        : undefined
    const reactions =
      entry?.checkpoint === 'same replay across window failures'
        ? (entry.value as RepeatedFailureCut)
        : undefined
    const observed = reactions
      ? {
          checkpoint: entry!.checkpoint,
          value: {
            shortAcquisitions: reactions.shortAcquisitions,
            exactErrors: reactions.exactErrors,
            priorWindows: reactions.priorWindows,
            heldPeerBeforeRelease: reactions.heldPeerBeforeRelease,
            boundedReactions: reactions.additionalReactions <= 1,
          },
        }
      : work && entry
        ? {
            checkpoint: entry.checkpoint,
            value: {
              controlHeld: work.controlHeld,
              laterHeld: work.laterHeld,
              sameRun: work.sameRun,
              settledWindow: work.settledWindow,
              noAdditionalReactions:
                work.laterReactions === work.controlReactions,
            },
          }
        : entry
    if (JSON.stringify(observed) !== JSON.stringify(outcome)) {
      return {
        kind: 'violation',
        law:
          outcome.checkpoint === 'later replay observer work'
            ? settledWindowWorkLaw
            : (supplementalLaw ?? replayRaceLaw),
        checkpoint: outcome.checkpoint,
        difference:
          'observed ' +
          JSON.stringify(entry) +
          ', expected ' +
          JSON.stringify(outcome),
      }
    }
  }
  return { kind: 'pass' }
}

export function reachedReplayRace(
  history: ReplayRaceHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const observed = (name: string) =>
    trace.find((entry) => entry.checkpoint === name)?.value
  if (partialWindow(history)) {
    const admission = observed('partial window admission') as
      PartialWindowCut | undefined
    return admission?.replayHeld === deferredPartial(history) &&
      admission.bothPending === deferredPartial(history)
      ? [history.scenario]
      : []
  }
  if (repeatedFailure(history)) {
    const failures = observed('same replay across window failures') as
      RepeatedFailureCut | undefined
    return failures?.shortAcquisitions === history.failures &&
      failures.heldPeerBeforeRelease === heldPeer(history)
      ? [history.scenario]
      : []
  }
  const capture = observed('captured replays') as Capture | undefined
  const late = joinsLater(history)
  if (
    !capture?.pendingMove ||
    !capture.firstPending ||
    capture.secondPending === late ||
    !capture.liveSignals
  )
    return []
  if (late) {
    const joined = observed('later replay joins') as LaterReplay | undefined
    const held = observed('one replay still held') as HeldSettlement | undefined
    const lateHeld = laterReplayOutlastsFirst(history)
    if (
      !joined?.firstStillPending ||
      !joined.secondPending ||
      !joined.liveSignals ||
      !joined.sameRuns ||
      held?.firstHeld !== !lateHeld ||
      held.secondHeld !== (lateHeld || reloadsAwaitedSource(history))
    )
      return []
  }
  if (retiresPeer(history)) {
    const retirement = observed('peer retirement') as Retirement | undefined
    if (
      !retirement?.discarded ||
      !retirement.aborted ||
      !retirement.providerStillPending ||
      !retirement.sameRuns ||
      !retirement.graphWork ||
      retirement.reloadReplay !== retiresReloadedPeer(history)
    )
      return []
  }
  if (replayRaceHasFailure(history)) {
    const failure = observed('provider verdict') as ProviderVerdict | undefined
    if (
      !failure?.exactError ||
      !failure.activeSignal ||
      !failure.failedReplay ||
      !failure.sameRuns ||
      failure.replacementPending !== replacesFailure(history)
    )
      return []
  }
  if (reloadsUnrelatedSource(history)) {
    const reload = observed('unrelated source reload') as
      UnrelatedReload | undefined
    if (
      !reload?.rootRestarted ||
      !reload.childRunsUnchanged ||
      !reload.providerStillPending
    )
      return []
  }
  if (reloadsAwaitedSource(history)) {
    const reload = observed('awaited source reload') as
      AwaitedReload | undefined
    if (
      !reload?.sourceRestarted ||
      !reload.capturedAborted ||
      !reload.replacementPending ||
      !reload.otherStillPending
    )
      return []
  }
  const workState = settledWindowWorkState(history)
  if (workState) {
    const work = observed('later replay observer work') as
      ReplayWork | undefined
    if (
      work?.controlHeld &&
      work.laterHeld &&
      work.sameRun &&
      work.settledWindow
    )
      return [history.scenario, workState]
  }
  return [history.scenario]
}

type Child = { id: number }
type Root = { id: number; peerKey?: number }
type Acquisition = {
  signal: AbortSignal | undefined
  finish: (error?: Error) => void
}

function replaySource() {
  let operations!: Parameters<SyncConfig<Child>['sync']>[0]
  let holding = false
  let subscription: CollectionSubscription | undefined
  const acquisitions: Array<Acquisition> = []
  const source = createCollection<Child>({
    getKey: ({ id }) => id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (next) => {
        operations = next
        next.markReady()
        return {
          loadSubset: ({ signal, subscription: owner }: LoadSubsetOptions) => {
            subscription ??= owner as CollectionSubscription | undefined
            if (!holding) return true
            return new Promise<void>((resolve, reject) => {
              acquisitions.push({
                signal,
                finish: (error) => (error ? reject(error) : resolve()),
              })
            })
          },
        }
      },
    },
  })
  return {
    source,
    acquisitions,
    get subscription() {
      return subscription
    },
    reload() {
      holding = true
      return source.reload()
    },
    release() {
      holding = false
      for (const acquisition of acquisitions) acquisition.finish()
    },
    truncate(hold: boolean) {
      holding = hold
      operations.begin()
      operations.truncate({ markReady: false })
      operations.commit()
    },
  }
}

// Architecture law 13 bounds space by current work. The same source and
// subscription start one replay before the app requests any move and another
// after the original move settles. Count reactions attached to each exact
// completion during the real truncate, without reading the window's registry
// or requiring an absolute count. Only this synchronous observation wraps
// native Promise.then, and every call goes through unchanged.
function startMeasuredReplay(provider: ReturnType<typeof replaySource>) {
  const nativeThen = Promise.prototype.then
  const reactions = new Map<Promise<unknown>, number>()
  Promise.prototype.then = new Proxy(nativeThen, {
    apply(target, receiver: Promise<unknown>, args) {
      reactions.set(receiver, (reactions.get(receiver) ?? 0) + 1)
      return Reflect.apply(target, receiver, args)
    },
  })
  try {
    provider.truncate(true)
  } finally {
    Promise.prototype.then = nativeThen
  }
  const completion = provider.subscription?.pendingTruncateReplacement
  return {
    completion,
    reactions: completion ? (reactions.get(completion) ?? 0) : 0,
  }
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type WindowRead = {
  readonly utils: {
    setWindow: (options: {
      offset?: number
      limit?: number
    }) => true | Promise<void>
    getWindow: () => { offset: number; limit: number } | undefined
  }
  readonly toArray: ReadonlyArray<{ id: number }>
}
type Observe = (checkpoint: string, value: unknown) => void

function watchWindow(
  move: true | Promise<void>,
  readPublication?: () => unknown,
) {
  let verdict: 'pending' | 'fulfilled' | 'rejected' =
    move === true ? 'fulfilled' : 'pending'
  let failure: unknown
  let publication = move === true ? readPublication?.() : undefined
  const done =
    move === true
      ? undefined
      : move.then(
          () => {
            verdict = 'fulfilled'
            publication = readPublication?.()
          },
          (error: unknown) => {
            verdict = 'rejected'
            failure = error
          },
        )
  return {
    verdict: () => verdict,
    failure: () => failure,
    publication: () => publication,
    done,
  }
}

// Keep the provider's replay and its acquisition live while both partial
// requests are admitted. In the settled control only the first move applies
// before the second call. Observe the public window and its ordered rows.
async function drivePartialWindow(
  history: ReplayRaceHistory,
  live: WindowRead,
  provider: ReturnType<typeof replaySource>,
  observe: Observe,
) {
  const deferred = deferredPartial(history)
  if (deferred) provider.truncate(true)
  await nextTask()
  const replay = provider.subscription?.pendingTruncateReplacement
  const load = provider.acquisitions.at(-1)
  const readPublication = () => ({
    window: live.utils.getWindow(),
    ids: live.toArray.map(({ id }) => id),
  })
  const first = watchWindow(
    live.utils.setWindow(
      limitFirst(history) ? { limit: history.limit } : { offset: 0 },
    ),
    readPublication,
  )
  if (!deferred) await first.done
  const priorWindow = live.utils.getWindow()
  const priorIds = live.toArray.map(({ id }) => id)
  const second = watchWindow(
    live.utils.setWindow(
      explicitOverride(history)
        ? { offset: 2, limit: history.limit }
        : limitFirst(history)
          ? { offset: 0 }
          : { limit: history.limit },
    ),
    readPublication,
  )
  observe('partial window admission', {
    replayHeld:
      replay !== undefined &&
      provider.subscription?.pendingTruncateReplacement === replay &&
      load?.signal?.aborted === false,
    bothPending:
      first.verdict() === 'pending' && second.verdict() === 'pending',
    window: deferred ? live.utils.getWindow() : priorWindow,
    ids: deferred ? live.toArray.map(({ id }) => id) : priorIds,
  })
  provider.release()
  await nextTask()
  observe('partial window settlement', {
    verdicts: [first.verdict(), second.verdict()],
    atReceiptSettlement: [first.publication(), second.publication()],
    ...readPublication(),
  })
}

// Observe native reactions to the exact held replay completion, including
// reactions installed in a later task. Delegate each call without changing
// handlers. The no-peer control uses the same short failures and repairs.
async function driveRepeatedFailures(
  history: ReplayRaceHistory,
  live: WindowRead,
  peer: ReturnType<typeof replaySource>,
  provider: ReturnType<typeof replaySource>,
  observe: Observe,
) {
  const nativeThen = Promise.prototype.then
  const reactions = new WeakMap<Promise<unknown>, number>()
  Promise.prototype.then = new Proxy(nativeThen, {
    apply(target, receiver: Promise<unknown>, args) {
      reactions.set(receiver, (reactions.get(receiver) ?? 0) + 1)
      return Reflect.apply(target, receiver, args)
    },
  })
  try {
    if (heldPeer(history)) peer.truncate(true)
    await nextTask()
    const completion = peer.subscription?.pendingTruncateReplacement
    const peerLoad = peer.acquisitions.at(-1)
    const initialReactions = completion ? (reactions.get(completion) ?? 0) : 0
    const peerStillHeld = () =>
      completion !== undefined &&
      peer.subscription?.pendingTruncateReplacement === completion &&
      peerLoad?.signal?.aborted === false
    let heldAcrossFailures = peerStillHeld()
    let shortAcquisitions = 0
    let exactErrors = 0
    let priorWindows = 0
    for (let attempt = 0; attempt < history.failures; attempt++) {
      provider.truncate(true)
      await nextTask()
      const shortReplay = provider.subscription?.pendingTruncateReplacement
      const load = provider.acquisitions.at(-1)
      const move = watchWindow(live.utils.setWindow({ offset: 0 }))
      if (
        shortReplay &&
        load?.signal?.aborted === false &&
        move.verdict() === 'pending'
      )
        shortAcquisitions++
      const error = history.abortError
        ? new LoadSubsetOperationAbortedError()
        : new Error('the short provider replay failed')
      load?.finish(error)
      await nextTask()
      if (move.failure() === error) exactErrors++
      if (
        live.utils.getWindow()?.offset === 1 &&
        live.utils.getWindow()?.limit === 1 &&
        live.toArray.length === 1 &&
        live.toArray[0]?.id === history.id + 1
      )
        priorWindows++
      provider.truncate(false)
      await nextTask()
      heldAcrossFailures &&= peerStillHeld()
    }
    observe('same replay across window failures', {
      shortAcquisitions,
      exactErrors,
      priorWindows,
      heldPeerBeforeRelease: heldAcrossFailures,
      additionalReactions: completion
        ? (reactions.get(completion) ?? 0) - initialReactions
        : 0,
    })
    const next = watchWindow(live.utils.setWindow({ limit: history.limit }))
    await nextTask()
    const pendingBeforeRelease = next.verdict() === 'pending'
    peer.release()
    await nextTask()
    observe('window after repeated failures', {
      pendingBeforeRelease,
      verdict: next.verdict(),
      window: live.utils.getWindow(),
      ids: live.toArray.map(({ id }) => id),
    })
  } finally {
    Promise.prototype.then = nativeThen
  }
}

// The provider's subscription error event commits a legal root change. Its
// optional key disappears, so only the first source loses its demand. The
// second source still owns its replay when that replay judges the rejection.
// The live query health listener then commits a same-run replacement of that
// verdict. Signals and replay completions from the adapter-facing subscription
// observe these boundaries.
export async function driveReplayRace(
  history: ReplayRaceHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { id, limit } = history
  const observesPartialOptions =
    partialWindow(history) || repeatedFailure(history)
  let operations!: Parameters<SyncConfig<Root>['sync']>[0]
  let initialSnapshot = true
  const root = createCollection<Root>({
    getKey: (row) => row.id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (next) => {
        operations = next
        if (initialSnapshot) {
          initialSnapshot = false
          next.begin()
          const rowCount = observesPartialOptions ? history.limit + 2 : 1
          for (let index = 0; index < rowCount; index++) {
            const key = id + index
            next.write({ type: 'insert', value: { id: key, peerKey: key } })
          }
          next.commit()
        }
        next.markReady()
      },
    },
  })
  const peer = replaySource()
  const provider = replaySource()
  const live = createLiveQueryCollection((q) => {
    const first = q
      .from({ row: root })
      .orderBy(({ row }) => row.id, 'asc')
      .limit(1)
    const window = observesPartialOptions ? first.offset(1) : first
    return window.select(({ row }) => ({
      id: row.id,
      peer: toArray(
        q
          .from({ child: peer.source })
          .where(({ child }) => eq(child.id, row.peerKey))
          .select(({ child }) => child.id),
      ),
      provider: toArray(
        q
          .from({ child: provider.source })
          .where(({ child }) => eq(child.id, row.id))
          .select(({ child }) => child.id),
      ),
    }))
  })
  const failure = history.abortError
    ? new LoadSubsetOperationAbortedError()
    : new Error('live provider failed its replay')
  const runs = () =>
    [
      peer.source._sync.getSyncRunGeneration(),
      provider.source._sync.getSyncRunGeneration(),
    ].join(':')
  let stopError: (() => void) | undefined
  let stopHealth: (() => void) | undefined
  try {
    await live.preload()
    if (partialWindow(history)) {
      await drivePartialWindow(history, live, provider, observe)
      return
    }
    if (repeatedFailure(history)) {
      await driveRepeatedFailures(history, live, peer, provider, observe)
      return
    }
    const workScope = () =>
      [live._sync.getSyncRunGeneration(), runs()].join(':')
    const controlRun = workScope()
    const control = settledWindowWorkState(history)
      ? startMeasuredReplay(provider)
      : undefined
    let controlHeld = false
    if (control) {
      await nextTask()
      const load = provider.acquisitions.at(-1)
      controlHeld = Boolean(
        control.completion &&
        provider.subscription?.pendingTruncateReplacement ===
          control.completion &&
        load?.signal?.aborted === false,
      )
      load?.finish()
      await nextTask()
    }
    const late = joinsLater(history)
    const lateHeld = laterReplayOutlastsFirst(history)
    if (retiresReloadedPeer(history)) await peer.reload()
    else peer.truncate(true)
    if (!late) provider.truncate(true)
    await nextTask()

    const peerLoad = peer.acquisitions.at(-1)
    let providerLoad = provider.acquisitions.at(-1)
    const peerReplay = peer.subscription?.pendingTruncateReplacement
    let providerReplay = provider.subscription?.pendingTruncateReplacement
    const capturedRuns = runs()
    const move = live.utils.setWindow({ limit })
    const receipt: { verdict: VerdictState } = { verdict: 'pending' }
    void Promise.resolve(move).then(
      () => {
        receipt.verdict = 'fulfilled'
      },
      (error) => {
        if (error === failure) receipt.verdict = 'provider-rejected'
        else if (error instanceof LoadSubsetOperationAbortedError)
          receipt.verdict = 'core-abort'
        else receipt.verdict = 'wrong-error'
      },
    )
    observe('captured replays', {
      pendingMove: move !== true,
      firstPending: Boolean(peerReplay),
      secondPending: Boolean(providerReplay),
      liveSignals:
        peerLoad?.signal?.aborted === false &&
        (late || providerLoad?.signal?.aborted === false),
      limit: live.utils.getWindow()?.limit,
    } satisfies Capture)
    await nextTask()
    observe('captured replays still hold the move', {
      verdict: receipt.verdict,
      limit: live.utils.getWindow()?.limit,
      rows: live.toArray.map((row) => row.id),
    })
    if (late) {
      provider.truncate(true)
      await nextTask()
      providerLoad = provider.acquisitions.at(-1)
      providerReplay = provider.subscription?.pendingTruncateReplacement
      observe('later replay joins', {
        firstStillPending:
          peer.subscription?.pendingTruncateReplacement === peerReplay,
        secondPending: Boolean(providerReplay),
        liveSignals:
          peerLoad?.signal?.aborted === false &&
          providerLoad?.signal?.aborted === false,
        sameRuns: runs() === capturedRuns,
      } satisfies LaterReplay)
    }

    const observeHeldSettlement = () =>
      observe('one replay still held', {
        verdict: receipt.verdict,
        limit: live.utils.getWindow()?.limit,
        firstHeld: Boolean(peer.subscription?.pendingTruncateReplacement),
        secondHeld: Boolean(provider.subscription?.pendingTruncateReplacement),
      } satisfies HeldSettlement)

    const retirePeer = () => {
      const reloadReplay = peer.subscription?.hasPendingReloadReplay === true
      let graphWork = false
      let paused = false
      const run = D2.prototype.run
      D2.prototype.run = function (shouldPause) {
        graphWork ||= this.pendingWork()
        return run.call(
          this,
          shouldPause &&
            (() => {
              const pause = shouldPause()
              paused ||= pause
              return pause
            }),
        )
      }
      try {
        operations.begin()
        operations.write({ type: 'update', value: { id, peerKey: undefined } })
        operations.commit()
      } finally {
        D2.prototype.run = run
      }
      observe('peer retirement', {
        discarded: !peer.subscription?.pendingTruncateReplacement,
        aborted: peerLoad?.signal?.aborted === true,
        providerStillPending:
          provider.subscription?.pendingTruncateReplacement === providerReplay,
        sameRuns: runs() === capturedRuns,
        reloadReplay,
        graphWork,
        paused,
      } satisfies Retirement)
    }
    let sawProviderError = false
    if (reloadsAwaitedSource(history)) {
      const restarting = late ? provider : peer
      const other = late ? peer : provider
      const retired = late ? providerReplay : peerReplay
      const retiredLoad = late ? providerLoad : peerLoad
      const otherReplay = late ? peerReplay : providerReplay
      const sourceRun = restarting.source._sync.getSyncRunGeneration()
      await restarting.source.reload()
      const replacement = restarting.subscription?.pendingTruncateReplacement
      observe('awaited source reload', {
        sourceRestarted:
          restarting.source._sync.getSyncRunGeneration() !== sourceRun,
        capturedAborted: retiredLoad?.signal?.aborted === true,
        replacementPending: Boolean(replacement && replacement !== retired),
        otherStillPending:
          other.subscription?.pendingTruncateReplacement === otherReplay,
      } satisfies AwaitedReload)
    } else if (succeeds(history)) {
      if (retiresPeer(history)) retirePeer()
      if (reloadsUnrelatedSource(history)) {
        const rootRun = root._sync.getSyncRunGeneration()
        const reload = root.reload()
        observe('unrelated source reload', {
          rootRestarted: root._sync.getSyncRunGeneration() !== rootRun,
          childRunsUnchanged: runs() === capturedRuns,
          providerStillPending:
            provider.subscription?.pendingTruncateReplacement ===
            providerReplay,
        } satisfies UnrelatedReload)
        await reload
      }
    } else {
      stopError = provider.subscription?.on('loadSubset:error', ({ error }) => {
        if (error !== failure || sawProviderError) return
        sawProviderError = true
        if (retiresPeer(history)) retirePeer()
      })
      let judged = false
      stopHealth = live.on('health:change', () => {
        const failedReplay = Boolean(
          provider.subscription?.failedTruncateReplacement,
        )
        if (judged || !failedReplay || live.health.error?.cause !== failure)
          return
        judged = true
        const activeSignal = providerLoad?.signal?.aborted === false
        if (replacesFailure(history)) provider.truncate(false)
        observe('provider verdict', {
          exactError: sawProviderError,
          activeSignal,
          failedReplay,
          replacementPending: Boolean(
            provider.subscription?.pendingTruncateReplacement,
          ),
          sameRuns: runs() === capturedRuns,
        } satisfies ProviderVerdict)
      })
    }
    if (lateHeld) {
      peerLoad?.finish()
      await nextTask()
      observeHeldSettlement()
    }
    if (!reloadsAwaitedSource(history))
      providerLoad?.finish(succeeds(history) ? undefined : failure)
    await nextTask()
    if (late && !lateHeld) {
      observeHeldSettlement()
      peerLoad?.finish()
      if (reloadsAwaitedSource(history)) provider.acquisitions.at(-1)?.finish()
      await nextTask()
    }
    observe('move settlement', {
      verdict: receipt.verdict,
      limit: live.utils.getWindow()?.limit,
      ids: live.toArray.map((row) => row.id),
      peerStillHeld: Boolean(peer.subscription?.pendingTruncateReplacement),
    })
    if (control) {
      const later = startMeasuredReplay(provider)
      await nextTask()
      const load = provider.acquisitions.at(-1)
      observe('later replay observer work', {
        controlReactions: control.reactions,
        laterReactions: later.reactions,
        controlHeld,
        laterHeld: Boolean(
          later.completion &&
          later.completion !== control.completion &&
          provider.subscription?.pendingTruncateReplacement ===
            later.completion &&
          load?.signal?.aborted === false,
        ),
        sameRun: workScope() === controlRun,
        settledWindow: receipt.verdict !== 'pending',
      } satisfies ReplayWork)
      load?.finish()
      await nextTask()
    }
  } finally {
    stopError?.()
    stopHealth?.()
    await live.cleanup()
    for (const child of [peer, provider]) {
      for (const acquisition of child.acquisitions) acquisition.finish()
      await child.source.cleanup()
    }
    await root.cleanup()
  }
}
