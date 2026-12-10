/**
 * # Exact declared ancestor inputs at functional receiving boundaries
 *
 * ARCHITECTURE Identity and Route-context transport preserve the exact runtime
 * leaf of an inspectable ancestor expression in a declared QueryRef field.
 * The model judges current values, empty full retirement and immutable prior
 * results; reentry permits held-B reuse or a new non-A result. It imposes no
 * callback-allocation or global lifetime policy.
 *
 * Twelve generated kind/placement states use controlled eager Collections,
 * public construction/preload admission, source application/delivery premises,
 * callback-input receipts, public status/health and synchronous result cuts.
 * Callback wrong-leaf and actual held-function controls share the same driver,
 * model and check. A graph crash is distinct from an operation throw and from
 * a healthy stale result. This definition supplies no old R10 RED, provider
 * or framework handoff claim. Native type/lint/reach and controls remain future
 * evidence. The primary test entry registers this definition exactly once.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import {
  Query,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../../src/query/index.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import {
  cleanupAfterOracle,
  noPrimaryFailure,
} from './includes-functional-projection-support.js'
import type { HealthNode, HealthProblem } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'

// A structured child projection captures an inspectable ancestor value into a
// declared local field. A NEW QueryRef then gives that typed field to fn.select;
// no implicit ancestor callback namespace is assumed. A source revision proves
// delivery of equal-content Date/record replacements without becoming a selected
// dependency. The old dynamic-namespace R10 trace remains an unresolved design
// experiment in the private review; it is not proof for this new receiving path.
type AncestorProjectionHistory = {
  kind: `Date reference` | `signed zero` | `record reference`
  placement:
    `nested FROM QueryRef` | `FROM QueryRef` | `JOIN QueryRef` | `direct JOIN`
  instant: number
}
const ancestorProjectionKinds = [
  `Date reference`,
  `signed zero`,
  `record reference`,
] as const
const ancestorProjectionPlacements = [
  `nested FROM QueryRef`,
  `FROM QueryRef`,
  `JOIN QueryRef`,
  `direct JOIN`,
] as const
const ancestorProjectionStates = ancestorProjectionKinds.flatMap((kind) =>
  ancestorProjectionPlacements.map((placement) => ({
    kind,
    placement,
    name: `${kind}/${placement}`,
  })),
)
const ancestorProjectionState = ({
  kind,
  placement,
}: AncestorProjectionHistory) => `${kind}/${placement}`
const ancestorProjectionLaw = `A structured child projection preserves an exact captured ancestor value in its declared output field. A functional callback in a new QueryRef receives that field across recursive and joined sources; replacement, full retirement and reentry preserve current values and prior snapshots.`
const ancestorProjectionAdmissionLaw = `The receiving history must complete public query construction and preload before it supplies product comparison evidence.`
const ancestorProjectionCuts = [
  `initial ancestor`,
  `exact ancestor replacement`,
  `child retirement`,
  `child reentry`,
] as const

type AncestorProjectionCut = (typeof ancestorProjectionCuts)[number]
type AncestorFailureObservation = {
  name: string
  message: string
  code: string | undefined
  cause: unknown
  causeToken: number
}
type AncestorProblemObservation = AncestorFailureObservation & {
  errors: Array<AncestorFailureObservation>
}
type AncestorHealthObservation = {
  alias: string
  kind: HealthNode[`kind`]
  status: HealthNode[`status`]
  hasErrors: boolean
  reloading: boolean
  failureReason: AncestorProblemObservation | null
  error: AncestorProblemObservation | null
  sources: Array<AncestorHealthObservation>
}
type AncestorOperationError = {
  phase: `synchronous throw` | `promise rejection`
  failure: AncestorFailureObservation
}
type AncestorPublicHealthObservation = {
  cut: AncestorProjectionCut
  status: HealthNode[`status`]
  health: AncestorHealthObservation
  operationError: AncestorOperationError | null
}

// Normal histories and wrong-leaf calibrations use this same production
// driver, callback classifier, retained functions and public observations.
async function driveAncestorProjection(
  history: AncestorProjectionHistory,
  observe: (checkpoint: string, value: unknown) => void,
  fault?:
    | `unrelated replacement`
    | `undefined replacement`
    | `throw exact B callback`,
  resultControl?:
    `reuse replacement result` | `stale first result` | `mutated first result`,
) {
  type Parent = { id: number; value: unknown; revision: number }
  const firstValue: unknown =
    history.kind === `signed zero`
      ? 0
      : history.kind === `Date reference`
        ? new Date(history.instant)
        : { value: history.instant }
  const replacementValue: unknown =
    history.kind === `signed zero`
      ? -0
      : history.kind === `Date reference`
        ? new Date(history.instant)
        : { value: history.instant }
  const parents = createControlledCollection<Parent>(
    `ancestor-projection-parent`,
    [{ id: 1, value: firstValue, revision: 0 }],
  )
  const child = { id: 10, parentId: 1 }
  const children = createControlledCollection(`ancestor-projection-child`, [
    child,
  ])
  const anchors = createControlledCollection(`ancestor-projection-anchor`, [
    { id: 1 },
  ])
  let primaryFailure: unknown = noPrimaryFailure
  let live: ReturnType<typeof build> | undefined
  let retained: (() => number) | undefined
  let replacement: (() => number) | undefined
  let mutateRetained = false
  // The fault changes the real callback input before the shared classifier.
  // C has B's content but neither authored reference; signed zero uses 1.
  const unrelatedValue: unknown =
    fault === `unrelated replacement`
      ? history.kind === `signed zero`
        ? 1
        : history.kind === `Date reference`
          ? new Date(history.instant)
          : { value: history.instant }
      : undefined
  let wrongLeafInjected = false
  const graphFailureCause =
    fault === `throw exact B callback`
      ? new Error(`Injected exact-B ancestor callback failure`)
      : undefined
  let graphFailureInjected = false
  let callbackCut: AncestorProjectionCut | `query construction` | `cleanup` =
    `query construction`
  // These labels describe recorder timing, not additional subsystem states.
  let callbackPhase:
    | `query construction`
    | `operation call`
    | `operation settlement`
    | `public cut`
    | `after public cut`
    | `cleanup` = `query construction`
  const classifyInput = (value: unknown) =>
    Object.is(value, firstValue)
      ? `A`
      : Object.is(value, replacementValue)
        ? `B`
        : `invalid`
  // Tokens preserve relations between original causes within this driver run.
  // Observation snapshots preserve cause data/brands, not original === identity.
  const causes: Array<unknown> = []
  const keepCause = (cause: unknown) => {
    let causeToken = causes.findIndex((known) => Object.is(known, cause))
    if (causeToken === -1) {
      causeToken = causes.length
      causes.push(cause)
    }
    return { cause, causeToken }
  }
  const operationFailure = (cause: unknown): AncestorFailureObservation => ({
    name: cause instanceof Error ? cause.name : typeof cause,
    message: cause instanceof Error ? cause.message : String(cause),
    code: undefined,
    ...keepCause(cause),
  })
  const recordProblem = (
    problem: HealthProblem | null,
  ): AncestorProblemObservation | null =>
    problem === null
      ? null
      : {
          name: problem.name,
          message: problem.message,
          code: problem.code,
          ...keepCause(problem.cause),
          errors: problem.errors.map((failure) => ({
            name: failure.name,
            message: failure.message,
            code: failure.code,
            ...keepCause(failure.cause),
          })),
        }
  // HealthProblem.cause is non-enumerable. Copy it explicitly at every node
  // and failure entry. Omit only clock times and random Collection IDs.
  // An unsupported cause is an observation-data error, never a lossy summary.
  const recordHealth = (node: HealthNode): AncestorHealthObservation => ({
    alias: node.alias,
    kind: node.kind,
    status: node.status,
    hasErrors: node.hasErrors,
    reloading: node.reloading,
    failureReason: recordProblem(node.failureReason),
    error: recordProblem(node.error),
    sources: node.sources.map(recordHealth),
  })
  const project = (value: unknown) => {
    let received = value
    if (
      (fault === `unrelated replacement` ||
        fault === `undefined replacement`) &&
      Object.is(value, replacementValue)
    ) {
      received = fault === `undefined replacement` ? undefined : unrelatedValue
      wrongLeafInjected ||=
        !Object.is(received, firstValue) &&
        !Object.is(received, replacementValue)
    }
    // Record the actual callback argument separately from a control's input.
    // A callback during replacement may retract A before inserting B; this
    // recorder neither demands one invocation nor infers input from output.
    observe(`ancestor callback input`, {
      cut: callbackCut,
      phase: callbackPhase,
      input: classifyInput(value),
      classifiedInput: classifyInput(received),
    })
    if (
      graphFailureCause !== undefined &&
      callbackCut === `exact ancestor replacement` &&
      Object.is(value, replacementValue)
    ) {
      graphFailureInjected = true
      observe(`ancestor graph-failure control injection`, {
        cut: callbackCut,
        failure: operationFailure(graphFailureCause),
      })
      throw graphFailureCause
    }
    // Equality-key semantics must not erase exact callback arguments.
    // In particular, +0 is A, -0 is B, and every other leaf is invalid.
    const captured = Object.is(received, firstValue)
      ? 1
      : Object.is(received, replacementValue)
        ? 2
        : 0
    // Only the negative control changes the actual retained first closure.
    // Ordinary callbacks, including every F1 control, still return captured.
    const result: () => number = () =>
      resultControl === `mutated first result` &&
      mutateRetained &&
      result === retained
        ? 2
        : captured
    return result
  }
  function build() {
    return createLiveQueryCollection((q) =>
      q.from({ parent: parents.collection }).select(({ parent }) => {
        const correlated = new Query()
          .from({ child: children.collection })
          .where(({ child: row }) => eq(row.parentId, parent.id))
          .orderBy(() => parent.value)
        // Capture the inspectable parent ref before the functional boundary.
        // The callback reads a declared local QueryRef field, not scope.parent.
        const captured = correlated.select(({ child: row }) => ({
          parentId: row.parentId,
          ancestorValue: parent.value,
        }))
        const values =
          history.placement === `nested FROM QueryRef`
            ? toArray(
                new Query()
                  .from({
                    captured: new Query()
                      .from({ nested: captured })
                      .select(({ nested }) => ({
                        parentId: nested.parentId,
                        ancestorValue: nested.ancestorValue,
                      })),
                  })
                  .where(({ captured: row }) => eq(row.parentId, parent.id))
                  .fn.select(({ captured: row }) => project(row.ancestorValue)),
              )
            : history.placement === `FROM QueryRef`
              ? toArray(
                  new Query()
                    .from({ derived: captured })
                    .where(({ derived }) => eq(derived.parentId, parent.id))
                    .fn.select(({ derived }) => project(derived.ancestorValue)),
                )
              : history.placement === `JOIN QueryRef`
                ? toArray(
                    new Query()
                      .from({ anchor: anchors.collection })
                      .where(({ anchor }) => eq(anchor.id, parent.id))
                      .join(
                        { derived: captured },
                        ({ anchor, derived }) =>
                          eq(anchor.id, derived.parentId),
                        `inner`,
                      )
                      .fn.select(({ derived }) =>
                        project(derived.ancestorValue),
                      ),
                  )
                : toArray(
                    new Query()
                      .from({
                        captured: new Query()
                          .from({ anchor: anchors.collection })
                          .where(({ anchor }) => eq(anchor.id, parent.id))
                          .join(
                            { child: children.collection },
                            ({ child: row }) => eq(row.parentId, parent.id),
                            `inner`,
                          )
                          .orderBy(() => parent.value)
                          .select(({ child: row }) => ({
                            parentId: row.parentId,
                            ancestorValue: parent.value,
                          })),
                      })
                      .where(({ captured: row }) => eq(row.parentId, parent.id))
                      .fn.select(({ captured: row }) =>
                        project(row.ancestorValue),
                      ),
                  )
        return { id: parent.id, values }
      }),
    )
  }
  // This wrapper observes the query's real source callback, then forwards the
  // same message synchronously. It changes no query field or dependency.
  // Public application alone would not prove that this callback received it.
  let replacingAncestor = false
  let deliveredReplacement = false
  const subscribe = parents.collection.subscribeChanges.bind(parents.collection)
  const sourceDelivery = vi
    .spyOn(parents.collection, `subscribeChanges`)
    .mockImplementation((callback, options) =>
      subscribe((changes) => {
        if (replacingAncestor) {
          const receipt = {
            query: live !== undefined && options?.owner?.collection === live,
            changes: changes.map(({ key, type, value }) => ({
              key,
              type,
              id: value.id,
              revision: value.revision,
              exact: Object.is(value.value, replacementValue),
            })),
          }
          deliveredReplacement ||=
            receipt.query &&
            receipt.changes.some(
              (change) =>
                change.key === 1 &&
                change.type === `update` &&
                change.id === 1 &&
                change.revision === 1 &&
                change.exact,
            )
          observe(`ancestor replacement source delivery`, receipt)
        }
        return callback(changes)
      }, options),
    )
  try {
    // Public admission is a premise with its own law. Invalid setup cannot
    // reach the product result comparison or count as a product RED.
    try {
      live = build()
      observe(`ancestor query construction`, { admitted: true })
    } catch (cause) {
      observe(`ancestor query construction`, {
        admitted: false,
        failure: operationFailure(cause),
      })
      return
    }
    const references = new WeakMap<() => number, number>()
    let nextReference = 0
    const drain = async (
      checkpoint: (typeof ancestorProjectionCuts)[number],
      action: () => void | Promise<void>,
    ) => {
      callbackCut = checkpoint
      callbackPhase = `operation call`
      let operationError: AncestorOperationError | null = null
      let completion: void | Promise<void> = undefined
      try {
        completion = action()
      } catch (cause) {
        operationError = {
          phase: `synchronous throw`,
          failure: operationFailure(cause),
        }
      }
      if (completion !== undefined) {
        callbackPhase = `operation settlement`
        try {
          await completion
        } catch (cause) {
          operationError = {
            phase: `promise rejection`,
            failure: operationFailure(cause),
          }
        }
      }
      callbackPhase = `public cut`
      if (checkpoint === `initial ancestor`)
        observe(`ancestor preload`, {
          admitted: operationError === null,
          failure: operationError,
        })
      if (checkpoint === `exact ancestor replacement`) {
        const sourceRows = parents.collection.toArray
        const parent = sourceRows[0]
        const receipt = {
          rows: sourceRows.length,
          id: parent?.id,
          revision: parent?.revision,
          exact: Object.is(parent?.value, replacementValue),
        }
        observe(`ancestor replacement source application`, receipt)
        if (
          fault === `unrelated replacement` ||
          fault === `undefined replacement`
        )
          observe(`ancestor wrong-leaf callback control`, {
            injected: wrongLeafInjected,
          })
        if (
          receipt.rows === 1 &&
          receipt.id === 1 &&
          receipt.revision === 1 &&
          receipt.exact &&
          deliveredReplacement
        )
          observe(`reach`, ancestorProjectionState(history))
      }
      // At this same cut, status/health can expose a graph failure even when
      // action() returned normally and the last coherent rows remain visible.
      const publicTree = live!.health
      observe(`ancestor public health`, {
        cut: checkpoint,
        status: live!.status,
        health: recordHealth(publicTree),
        operationError,
      } satisfies AncestorPublicHealthObservation)
      if (
        graphFailureCause !== undefined &&
        checkpoint === `exact ancestor replacement`
      )
        observe(`ancestor graph-failure control receipt`, {
          cut: checkpoint,
          injected: graphFailureInjected,
          exactCause: Object.is(publicTree.error?.cause, graphFailureCause),
          failure: recordProblem(publicTree.error),
        })
      const rows = live!.toArray
      const values = rows.flatMap((row) =>
        row.values.map((value) => {
          if (checkpoint === `exact ancestor replacement`) replacement ??= value
          // Select actual held functions at the public receiving recorder.
          // This supplies the rival without assuming callback re-evaluation.
          const selected =
            checkpoint === `child reentry` &&
            resultControl === `reuse replacement result`
              ? replacement
              : checkpoint === `child reentry` &&
                  resultControl === `stale first result`
                ? retained
                : value
          if (selected === undefined)
            throw new Error(`The reentry control requires a held function.`)
          retained ??= selected
          if (checkpoint === `child reentry` && resultControl !== undefined)
            observe(`ancestor reentry result control`, {
              mode: resultControl,
              reusedReplacement: selected === replacement,
              reusedFirst: selected === retained,
            })
          let reference = references.get(selected)
          if (reference === undefined)
            references.set(selected, (reference = nextReference++))
          return { reference, value: selected() }
        }),
      )
      observe(checkpoint, {
        rows: rows.length,
        values,
        retained: retained?.(),
      })
      callbackPhase = `after public cut`
      return operationError === null
    }
    if (!(await drain(`initial ancestor`, () => live!.preload()))) return
    if (
      !(await drain(`exact ancestor replacement`, () => {
        replacingAncestor = true
        try {
          parents.write(`update`, {
            id: 1,
            value: replacementValue,
            revision: 1,
          })
        } finally {
          replacingAncestor = false
        }
      }))
    )
      return
    if (
      !(await drain(`child retirement`, () => children.write(`delete`, child)))
    )
      return
    await drain(`child reentry`, () => {
      mutateRetained = resultControl === `mutated first result`
      children.write(`insert`, child)
    })
  } catch (failure) {
    primaryFailure = failure
    throw failure
  } finally {
    callbackCut = `cleanup`
    callbackPhase = `cleanup`
    await cleanupAfterOracle(primaryFailure, [
      () => live?.cleanup(),
      () => parents.collection.cleanup(),
      () => children.collection.cleanup(),
      () => anchors.collection.cleanup(),
      () => {
        sourceDelivery.mockRestore()
      },
    ])
  }
}

type AncestorProjectionSnapshot = {
  rows: number
  values: Array<{ reference: number; value: number }>
  retained: number | undefined
}

// The legal grammar has healthy eager sources, no held acquisition, and a
// total callback. Laws 2/5/9/10/16/17 therefore owe ready, healthy progress at
// each cut, not a graph failure followed by a retained old public snapshot.
// A/B markers and retained A stay exact. At reentry, the check replaces only
// a non-A function token by undefined after enforcing the identity relation.
function modelAncestorProjection() {
  return [
    [{ reference: 0, value: 1 }],
    [{ reference: 1, value: 2 }],
    [],
    [{ reference: undefined, value: 2 }],
  ].map((values) => ({ rows: 1, values, retained: 1 }))
}

function checkAncestorProjection(
  history: AncestorProjectionHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelAncestorProjection>,
) {
  const construction = trace.findIndex(
    (entry) => entry.checkpoint === `ancestor query construction`,
  )
  const preload = trace.findIndex(
    (entry) => entry.checkpoint === `ancestor preload`,
  )
  const initial = trace.findIndex(
    (entry) => entry.checkpoint === `initial ancestor`,
  )
  const admission = [construction, preload].map(
    (index) =>
      trace[index]?.value as
        | {
            admitted: boolean
            failure?: AncestorFailureObservation | AncestorOperationError | null
          }
        | undefined,
  )
  if (
    construction < 0 ||
    preload <= construction ||
    initial <= preload ||
    admission.some((receipt) => receipt?.admitted !== true)
  )
    return violation(
      `ancestor receiving admission`,
      `Public query construction and preload did not establish the receiving premise.`,
      ancestorProjectionAdmissionLaw,
      { actual: admission, expected: `construction and preload admitted` },
    )
  const healthy = (node: AncestorHealthObservation): boolean =>
    node.status === `ready` &&
    !node.hasErrors &&
    !node.reloading &&
    node.error === null &&
    node.failureReason === null &&
    node.sources.every(healthy)
  const firstProblem = (
    node: AncestorHealthObservation,
  ): AncestorProblemObservation | undefined =>
    node.error ??
    node.failureReason ??
    node.sources.map(firstProblem).find((problem) => problem !== undefined)
  for (const [index, checkpoint] of ancestorProjectionCuts.entries()) {
    if (checkpoint === `exact ancestor replacement`) {
      const initialResultIndex = trace.findIndex(
        (entry) => entry.checkpoint === `initial ancestor`,
      )
      const result = trace.findIndex((entry) => entry.checkpoint === checkpoint)
      const application = trace.findIndex(
        (entry) =>
          entry.checkpoint === `ancestor replacement source application`,
      )
      const applied = trace[application]?.value as
        | {
            rows: number
            id: number
            revision: number
            exact: boolean
          }
        | undefined
      const delivery = trace.findIndex((entry) => {
        if (entry.checkpoint !== `ancestor replacement source delivery`)
          return false
        const receipt = entry.value as {
          query: boolean
          changes: Array<{
            key: string | number
            type: string
            id: number
            revision: number
            exact: boolean
          }>
        }
        return (
          receipt.query &&
          receipt.changes.some(
            (change) =>
              change.key === 1 &&
              change.type === `update` &&
              change.id === 1 &&
              change.revision === 1 &&
              change.exact,
          )
        )
      })
      if (
        application <= initialResultIndex ||
        application >= result ||
        delivery <= initialResultIndex ||
        delivery >= application ||
        applied?.rows !== 1 ||
        applied.id !== 1 ||
        applied.revision !== 1 ||
        !applied.exact
      )
        return violation(
          `ancestor replacement source receipt`,
          `The exact replacement was not applied and delivered to this query before its public result observation.`,
          ancestorProjectionLaw,
        )
      const control = trace.find(
        (entry) => entry.checkpoint === `ancestor wrong-leaf callback control`,
      )
      if (control && !(control.value as { injected: boolean }).injected)
        return violation(
          `ancestor wrong-leaf callback control`,
          `The control did not replace exact B at the callback classifier.`,
          ancestorProjectionLaw,
        )
    }
    const resultIndex = trace.findIndex(
      (entry) => entry.checkpoint === checkpoint,
    )
    const publicHealthIndex = trace.findIndex(
      (entry) =>
        entry.checkpoint === `ancestor public health` &&
        (entry.value as AncestorPublicHealthObservation).cut === checkpoint,
    )
    const publicHealth = trace[publicHealthIndex]?.value as
      AncestorPublicHealthObservation | undefined
    if (
      publicHealthIndex < 0 ||
      publicHealthIndex >= resultIndex ||
      publicHealth === undefined
    )
      return violation(
        checkpoint,
        `The public result has no preceding status and health observation at its cut.`,
        ancestorProjectionLaw,
      )
    if (checkpoint === `exact ancestor replacement`) {
      const receipt = trace.find(
        (entry) =>
          entry.checkpoint === `ancestor graph-failure control receipt`,
      )?.value as
        | {
            injected: boolean
            exactCause: boolean
            failure: AncestorProblemObservation | null
          }
        | undefined
      if (receipt) {
        const injection = trace.find(
          (entry) =>
            entry.checkpoint === `ancestor graph-failure control injection`,
        )?.value as { failure: AncestorFailureObservation } | undefined
        if (
          !receipt.injected ||
          !receipt.exactCause ||
          receipt.failure === null ||
          injection === undefined ||
          receipt.failure.causeToken !== injection.failure.causeToken ||
          publicHealth.status !== `crashed` ||
          publicHealth.health.error?.causeToken !== injection.failure.causeToken
        )
          return violation(
            `ancestor graph-failure control premise`,
            `The exact-B callback throw was not received as the public crashed query's original cause.`,
            ancestorProjectionLaw,
            {
              actual: { receipt, injection, publicHealth },
              expected: `the injected cause on the crashed root`,
            },
          )
      }
    }
    if (publicHealth.status !== `ready` || !healthy(publicHealth.health))
      return {
        ...violation(
          checkpoint,
          `The admitted ancestor query failed to remain ready and healthy at ${checkpoint}.`,
          ancestorProjectionLaw,
          {
            actual: publicHealth,
            expected: `ready with every public health node ready and problem-free`,
          },
        ),
        cause: firstProblem(publicHealth.health)?.cause,
      }
    if (publicHealth.operationError !== null)
      return {
        ...violation(
          checkpoint,
          `The admitted ancestor operation failed at ${checkpoint}.`,
          ancestorProjectionLaw,
          { actual: publicHealth.operationError, expected: null },
        ),
        cause: publicHealth.operationError.failure.cause,
      }
    const previousResultIndex =
      index === 0
        ? -1
        : trace.findIndex(
            (entry) => entry.checkpoint === ancestorProjectionCuts[index - 1],
          )
    const invalidInput = trace.find(
      (entry, position) =>
        position > previousResultIndex &&
        position < publicHealthIndex &&
        entry.checkpoint === `ancestor callback input` &&
        (entry.value as { input: string }).input === `invalid`,
    )
    if (invalidInput)
      return violation(
        `ancestor callback input`,
        `The actual ancestor callback input was neither exact A nor exact B.`,
        ancestorProjectionLaw,
        { actual: invalidInput.value, expected: `A or B` },
      )
    const actual = trace[resultIndex]?.value as
      AncestorProjectionSnapshot | undefined
    let comparable: unknown = actual
    if (checkpoint === `child reentry`) {
      const current = actual
      if (current?.retained !== expected[index]?.retained)
        return violation(
          checkpoint,
          `The retained first ancestor result changed.`,
          ancestorProjectionLaw,
        )
      if (
        current &&
        Array.isArray(current.values) &&
        current.values.length === 1
      ) {
        const initialRetainedSnapshot = trace.find(
          (entry) => entry.checkpoint === `initial ancestor`,
        )?.value as AncestorProjectionSnapshot | undefined
        const reference = current.values[0]?.reference
        if (
          typeof reference !== `number` ||
          !Number.isInteger(reference) ||
          reference < 0 ||
          reference === initialRetainedSnapshot?.values[0]?.reference
        )
          return violation(
            checkpoint,
            `A reentered ancestor result must differ from the immutable first result.`,
            ancestorProjectionLaw,
          )
        // Keep every field/value comparison. Only the permitted function
        // token is replaced after its relation to the first was checked.
        comparable = {
          ...current,
          values: current.values.map((value) => ({
            ...value,
            reference: undefined,
          })),
        }
      }
    }
    const mismatch = differs(
      checkpoint,
      ancestorProjectionLaw,
      comparable,
      expected[index],
      `The ancestor projection differs at ${checkpoint}.`,
    )
    if (mismatch) return mismatch
  }
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === `reach` && value === ancestorProjectionState(history),
  )
    ? pass
    : violation(
        `ancestor projection reach`,
        `The exact ancestor did not reach its declared child receiver.`,
        ancestorProjectionLaw,
      )
}

// Each negative calibration first requires the lawful rival to pass this
// same model/check. It uses held function objects, not invented trace numbers.
async function driveAncestorReentryControl(
  history: AncestorProjectionHistory,
  observe: (checkpoint: string, value: unknown) => void,
  control: `stale first result` | `mutated first result`,
) {
  const lawful: Array<Observation> = []
  await driveAncestorProjection(
    history,
    (checkpoint, value) => lawful.push({ checkpoint, value }),
    undefined,
    `reuse replacement result`,
  )
  const reused = lawful.find(
    (entry) => entry.checkpoint === `ancestor reentry result control`,
  )?.value as { reusedReplacement: boolean } | undefined
  const judgment = checkAncestorProjection(
    history,
    lawful,
    modelAncestorProjection(),
  )
  if (judgment.kind !== `pass` || reused?.reusedReplacement !== true)
    throw new Error(
      `The shared check did not accept the exact held-B reuse control.`,
    )
  observe(`lawful ancestor reentry reuse control`, { accepted: true })
  await driveAncestorProjection(history, observe, undefined, control)
}

export function registerTypedAncestorInputOracle() {
  oracleProperty({
    id: `includes-functional-projection.ancestor-input-identity`,
    law: {
      statement: ancestorProjectionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, Identity and Route-context transport: declared parent-dependent projections retain their lexical binding and evaluated value, and arbitrary JavaScript arguments keep exact runtime identity. docs/guides/live-queries.md, Subqueries, Includes and Functional Select: structured selected fields are inputs to a later QueryRef callback.`,
      limits: `Controlled eager source Collections, one parent and one child, Date/record reference and signed-zero replacements, typed captured fields through nested FROM QueryRef/FROM QueryRef/JOIN QueryRef/direct INNER JOIN child paths followed by a new QueryRef callback, and per-cut callback input, status, health and public inline-array snapshots after synchronous source writes. Public construction/preload admission is required before result evidence. Graph cause data and per-driver cause relations are retained; original cause reference identity across framework snapshots is not claimed. No implicit ancestor callback namespace, union, unmatched outer join, provider or framework scheduling claim.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/index.ts#projectParentContext`,
      `src/query/compiler/index.ts#parameterizeByParentRoutes`,
      `src/query/compiler/joins.ts#parameterizeJoinInputByParentRoutes`,
      `src/query/compiler/route-metadata.ts#attachRouteMetadataToResult`,
      `src/query/compiler/route-metadata.ts#wrapInputRow`,
    ],
    histories: {
      arbitrary: fc.record({
        kind: fc.constantFrom(...ancestorProjectionKinds),
        placement: fc.constantFrom(...ancestorProjectionPlacements),
        instant: fc.integer({ min: -100, max: 100 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      fixed: [
        {
          name: `Date reference through admitted FROM QueryRef`,
          history: {
            kind: `Date reference`,
            placement: `FROM QueryRef`,
            instant: 0,
          },
        },
        // Fixed receiving witnesses preserve each cell when shrinking crosses cells.
        // They share the model/driver/check and do not count toward generated reach.
        {
          name: `Date reference through admitted nested FROM QueryRef`,
          history: {
            kind: `Date reference`,
            placement: `nested FROM QueryRef`,
            instant: 0,
          },
        },
        {
          name: `Date reference through admitted JOIN QueryRef`,
          history: {
            kind: `Date reference`,
            placement: `JOIN QueryRef`,
            instant: 0,
          },
        },
        {
          name: `Date reference through admitted direct JOIN`,
          history: {
            kind: `Date reference`,
            placement: `direct JOIN`,
            instant: 0,
          },
        },
        {
          name: `signed zero through admitted nested FROM QueryRef`,
          history: {
            kind: `signed zero`,
            placement: `nested FROM QueryRef`,
            instant: 0,
          },
        },
        {
          name: `signed zero through admitted FROM QueryRef`,
          history: {
            kind: `signed zero`,
            placement: `FROM QueryRef`,
            instant: 0,
          },
        },
        {
          name: `signed zero through admitted JOIN QueryRef`,
          history: {
            kind: `signed zero`,
            placement: `JOIN QueryRef`,
            instant: 0,
          },
        },
        {
          name: `signed zero through admitted direct JOIN`,
          history: {
            kind: `signed zero`,
            placement: `direct JOIN`,
            instant: 0,
          },
        },
        {
          name: `record reference through admitted nested FROM QueryRef`,
          history: {
            kind: `record reference`,
            placement: `nested FROM QueryRef`,
            instant: 0,
          },
        },
        {
          name: `record reference through admitted FROM QueryRef`,
          history: {
            kind: `record reference`,
            placement: `FROM QueryRef`,
            instant: 0,
          },
        },
        {
          name: `record reference through admitted JOIN QueryRef`,
          history: {
            kind: `record reference`,
            placement: `JOIN QueryRef`,
            instant: 0,
          },
        },
        {
          name: `record reference through admitted direct JOIN`,
          history: {
            kind: `record reference`,
            placement: `direct JOIN`,
            instant: 0,
          },
        },
      ],
      states: ancestorProjectionStates.map(({ name }) => name),
      constructed: ancestorProjectionStates.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${state.name}/${index}`,
          enters: [state.name],
          build: (
            sample: AncestorProjectionHistory,
          ): AncestorProjectionHistory => ({
            ...sample,
            kind: state.kind,
            placement: state.placement,
          }),
        })),
      ),
    },
    resolve: (history) => history,
    // One current child projects the declared field's exact marker. The source
    // replacement changes that marker; full child retirement removes it and
    // reentry reads current truth. Prior functions retain their captured value.
    // Reentry owes B's value and an unchanged first result, not a fresh
    // allocation. The shared model/check permits the held B function or a new
    // function, and excludes the immutable first-A function in either case.
    model: modelAncestorProjection,
    driver: driveAncestorProjection,
    check: checkAncestorProjection,
    calibrations: [
      // Admission mutations must fail the premise, before any product rows.
      ...[`ancestor query construction`, `ancestor preload`].flatMap(
        (checkpoint) => [
          {
            name: `requires ${checkpoint} admission observation`,
            law: ancestorProjectionAdmissionLaw,
            difference: `Public query construction and preload did not establish the receiving premise.`,
            history: { fixed: `Date reference through admitted FROM QueryRef` },
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.filter((entry) => entry.checkpoint !== checkpoint),
          },
          {
            name: `rejects false ${checkpoint} admission`,
            law: ancestorProjectionAdmissionLaw,
            difference: `Public query construction and preload did not establish the receiving premise.`,
            history: { fixed: `Date reference through admitted FROM QueryRef` },
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.map((entry) =>
                entry.checkpoint === checkpoint
                  ? { ...entry, value: { admitted: false } }
                  : entry,
              ),
          },
        ],
      ),
      {
        name: `requires status and health before replacement result`,
        law: ancestorProjectionLaw,
        difference: `The public result has no preceding status and health observation at its cut.`,
        history: { fixed: `Date reference through admitted FROM QueryRef` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) =>
              entry.checkpoint !== `ancestor public health` ||
              (entry.value as AncestorPublicHealthObservation).cut !==
                `exact ancestor replacement`,
          ),
      },
      {
        name: `rejects crashed status despite a correct public result`,
        law: ancestorProjectionLaw,
        difference: `The admitted ancestor query failed to remain ready and healthy at exact ancestor replacement.`,
        history: { fixed: `Date reference through admitted FROM QueryRef` },
        corrupt: (trace: ReadonlyArray<Observation>) => {
          const cause = new Error(`Corrupted ancestor graph status control`)
          const failure: AncestorFailureObservation = {
            name: cause.name,
            message: cause.message,
            code: undefined,
            cause,
            causeToken: 0,
          }
          return trace.map((entry) => {
            if (entry.checkpoint !== `ancestor public health`) return entry
            const value = entry.value as AncestorPublicHealthObservation
            return value.cut === `exact ancestor replacement`
              ? {
                  ...entry,
                  value: {
                    ...value,
                    status: `crashed`,
                    health: {
                      ...value.health,
                      status: `crashed`,
                      hasErrors: true,
                      error: { ...failure, errors: [failure] },
                    },
                  },
                }
              : entry
          })
        },
      },
      {
        name: `receives an exact-B callback throw as a graph failure and original cause`,
        law: ancestorProjectionLaw,
        difference: `The admitted ancestor query failed to remain ready and healthy at exact ancestor replacement.`,
        history: { fixed: `Date reference through admitted FROM QueryRef` },
        driver: (
          history: AncestorProjectionHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          driveAncestorProjection(history, observe, `throw exact B callback`),
      },
      {
        name: `requires exact cause receipt for the native graph-failure control`,
        law: ancestorProjectionLaw,
        difference: `The exact-B callback throw was not received as the public crashed query's original cause.`,
        history: { fixed: `Date reference through admitted FROM QueryRef` },
        driver: (
          history: AncestorProjectionHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          driveAncestorProjection(
            history,
            (checkpoint, value) =>
              observe(
                checkpoint,
                checkpoint === `ancestor graph-failure control receipt`
                  ? { ...(value as object), exactCause: false }
                  : value,
              ),
            `throw exact B callback`,
          ),
      },
      // Positive lawful-reuse premise, then an independently wrong result.
      ...ancestorProjectionStates.flatMap((state) =>
        ([`stale first result`, `mutated first result`] as const).map(
          (control) => ({
            name: `rejects ${control} at reentry for ${state.name}`,
            law: ancestorProjectionLaw,
            difference:
              control === `stale first result`
                ? `A reentered ancestor result must differ from the immutable first result.`
                : `The retained first ancestor result changed.`,
            history: { constructed: `${state.name}/0` },
            driver: (
              history: AncestorProjectionHistory,
              observe: (checkpoint: string, value: unknown) => void,
            ) => driveAncestorReentryControl(history, observe, control),
          }),
        ),
      ),
      // A bound clean history must pass first. Then a wrong leaf traverses the
      // actual callback classifier and retained closure, not a fabricated trace.
      // The required difference excludes source-premise and open F2 failures.
      ...ancestorProjectionStates.flatMap((state) =>
        ([`unrelated replacement`, `undefined replacement`] as const).map(
          (fault) => ({
            name: `rejects ${fault} callback leaf for ${state.name}`,
            law: ancestorProjectionLaw,
            difference: `The ancestor projection differs at exact ancestor replacement.`,
            history: { constructed: `${state.name}/0` },
            driver: (
              history: AncestorProjectionHistory,
              observe: (checkpoint: string, value: unknown) => void,
            ) => driveAncestorProjection(history, observe, fault),
          }),
        ),
      ),
      ...[
        `ancestor replacement source application`,
        `ancestor replacement source delivery`,
      ].flatMap((checkpoint) => [
        {
          name: `requires ${checkpoint}`,
          law: ancestorProjectionLaw,
          history: { constructed: `Date reference/nested FROM QueryRef/0` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== checkpoint),
        },
        {
          name: `rejects late ${checkpoint}`,
          law: ancestorProjectionLaw,
          history: { constructed: `Date reference/nested FROM QueryRef/0` },
          corrupt: (trace: ReadonlyArray<Observation>) => [
            ...trace.filter((entry) => entry.checkpoint !== checkpoint),
            ...trace.filter((entry) => entry.checkpoint === checkpoint),
          ],
        },
      ]),
      {
        name: `rejects a retained old ancestor result`,
        law: ancestorProjectionLaw,
        history: { constructed: `Date reference/nested FROM QueryRef/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `exact ancestor replacement`
              ? {
                  ...entry,
                  value: {
                    rows: 1,
                    values: [{ reference: 0, value: 1 }],
                    retained: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })
}
