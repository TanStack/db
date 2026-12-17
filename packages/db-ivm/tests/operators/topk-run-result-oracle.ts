/**
 * Shared definitions for the existing top-K support-window owner's graph-result
 * receiver. Full graph cuts compare positive effective keyed support, selected
 * size and opaque indices across uninterrupted support. Native return cuts
 * compare only the authored commands and overlap accounts that the existing
 * law permits. The registering owner keeps its law, grammar and campaigns.
 *
 * These definitions retain the owner's finite numeric keys, scalar Row payloads
 * and bounded callback histories. They add no mixed-value order, deeper nesting
 * or provider-scheduling guarantee, and register no tests.
 */
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import { rethrowOracleFailure } from '../../../db/tests/oracle-assertion-adapter.js'
import {
  GroupedTopKWithFractionalIndexOperator,
  TopKWithFractionalIndexOperator,
} from '../../src/operators/topKWithFractionalIndex.js'
import { differs, pass } from '../../../db/tests/oracle-property.js'
import { checkTopKComparisons, topKReferences } from './topk-property-oracle.js'
import { TopKRelation } from './topk-relation-oracle.js'
import { createNativeSetup } from './topk-native-setup.js'
import type { NativeSetupMethod } from './topk-native-setup.js'
import type { Observation, Verdict } from '../../../db/tests/oracle-property.js'

type Row = { id: number; value: string }

/**
 * This conditional receiver extends the original properties' bounded grammar
 * to authored native calls, ordinary replacement, drain and following use.
 * The older opening limits continue to describe those original properties.
 *
 * operator.processElement(key, row, 2, changes) // selects one row at a visible rank
 * operator.processElement(key, row, -2, changes) // retires that support immediately
 *
 * Hook selection remains free within a run. Once a custom hook is selected,
 * its ordinary four-argument native calls retain their signed-support meaning.
 * The model below judges graph inputs minus actual validated interceptions plus
 * the hook's authored native commands. It never predicts a getter read count.
 * An isolated native insert/withdraw pair precedes the other authored commands
 * in each full-window hook. Its key is absent from every graph command. Its
 * before/between/after sort rank varies, but the full window always selects it.
 * The model therefore knows this row's support at each native return without
 * assuming a default admission order. Other return-time rows remain unclaimed
 * here; the original static receiver retains its five-key immediate check.
 * Ordinary caller-result receivers reenter from the first real array append;
 * changed-readmission profiles choose the first positive append instead.
 * Signed support commits before that notification. Their independent
 * command model checks callback size, nested return output, per-group rows,
 * reopening, drain and following use. Separate and shared result arrays obey
 * the same signed-output law; nested deltas remain present at outer return.
 * An outside-window call can stay silent.
 * Rich payload identity, deeper callback nesting and provider scheduling remain
 * outside this bounded receiving grammar; other properties keep their scope.
 */
// A raw hook may replace a graph input with ordinary native calls. This model
// abstraction calls their sum the effective commands: graph commands, less
// actual validated interceptions, plus the test-authored native commands. It
// does not prescribe how often an accessor is read or which hook is selected.
// The native support/selection law and the four-argument immediate-call promise
// in 2026-12-01-topk-main-integration.md govern the chosen calls' consequences.
type HookCommand = { key: number; id: number; value: string; weight: number }

type HookHistory = {
  occupied: number
  pending: number
  initialSupport: number
  retire: number
  forward: boolean
  grouped: boolean
  routing: `native first` | `custom first` | `native only`
  offset: number
  limit: number | null
  nonce: number
  replacementSupport: number
  resultReentry?: ResultReentry
  runResult?: RunResult
}

type HookDelta = Array<[[number, [Row, string]], number]>

// The result receiver uses the same independent signed-command selection as
// the original hook receiver. It recomputes each group's complete selected
// relation; it has no installed-row, pending-admission or support-cache state.
function selectedHookRows(
  commands: ReadonlyArray<HookCommand>,
  window: { offset: number; limit: number | null },
  groups = 1,
): Array<Array<[number, number, string]>> {
  const masses = new Map<string, HookCommand>()
  for (const command of commands) {
    const identity = JSON.stringify([command.key, command.id, command.value])
    masses.set(identity, {
      ...command,
      weight: (masses.get(identity)?.weight ?? 0) + command.weight,
    })
  }
  return Array.from({ length: groups }, (_, group) =>
    [...masses.values()]
      .filter((row) => row.weight > 0 && row.key % groups === group)
      .sort((a, b) => a.id - b.id || a.key - b.key)
      .slice(window.offset, window.offset + (window.limit ?? Infinity))
      .map((row) => [row.key, row.id, row.value] as [number, number, string]),
  )
}

type ResultReentry = {
  outer: `insert` | `retire`
  target: `same` | `peer` | `other`
  nested: -1 | 1
  window: `before` | `inside` | `after`
  anchors: number
  position: number
  priorNegative: number
  beyond: number
  peerPresent: boolean
  prefilled: boolean
  sink?: `separate` | `shared`
  // A changed payload is admitted only after an exact same-key retirement.
  changedReadmission?: boolean
}

type ResultRows = Array<Array<[number, number, string]>>

// An own property on the public native function may expose a graph run's result
// while preserving function identity. The implementation may bypass that
// property. Only commands the receiver actually issues join the signed history;
// neither interception nor a private dispatch strategy is promised here.
type RunResult = {
  count: number
  mode: `replace` | `withdraw` | `admit`
  window: `full` | `finite` | `hidden`
  late: boolean
  interleave?: boolean
  compareMove?: boolean
  earlier?: boolean
  targetGroup?: `zero` | `one` | `split`
  extractor?:
    | `same withdraw`
    | `same admit`
    | `same replace`
    | `same readmit`
    | `earlier withdraw`
    | `earlier replace`
    | `peer withdraw`
    | `peer admit`
    | `peer retain`
    | `other withdraw`
  extractorBatch?: boolean
  extractorMove?: boolean
  extractorShared?: boolean
  extractorCrossGroup?: boolean
  extractorReplacement?: boolean
  extractorAnchors?: boolean
  resultDetachment?: `roundtrip` | `neutral`
  // Extra small-flush histories use the same signed-command model and check.
  // The original 16..24 grammar never sets this receiving dimension.
  smallFlush?: {
    nested: number
    arrayPrototype: boolean
    counts: boolean
    retireGroup: boolean
    direct?: boolean
    retention?: `continuous` | `window move` | `retire readmit`
  }
}

type RunResultInput = {
  kind: `graph` | `native`
  phase: string
  commands: Array<HookCommand>
}

const runResultState = (groupedReceiver: boolean, choice: RunResult) =>
  `graph result receiving attempted ${groupedReceiver ? `grouped` : `raw`} ${choice.mode} ${choice.window}`

const runResultRequirements = (groupedReceiver: boolean, choice: RunResult) => [
  runResultState(groupedReceiver, choice),
  ...(groupedReceiver && choice.targetGroup && choice.targetGroup !== `zero`
    ? [`graph result authored ${choice.targetGroup} group receiving attempted`]
    : []),
  ...([`interleave`, `compareMove`, `earlier`] as const).flatMap((axis) =>
    choice[axis]
      ? [
          `graph result ${axis} receiving attempted ${groupedReceiver ? `grouped` : `raw`}`,
        ]
      : [],
  ),
]

// These are receiving states, not private Map/array observations. A callback
// records them only after its authored native calls and nested graph complete.
function smallFlushRequirements(groupedReceiver: boolean, choice: RunResult) {
  const small = choice.smallFlush
  if (!small) return []
  const receiver = groupedReceiver ? `grouped` : `raw`
  return [
    `small command result callback ${receiver}`,
    ...(choice.mode !== `withdraw` ? [`fresh native return ${receiver}`] : []),
    ...(choice.count === 1
      ? [`singleton command result callback ${receiver}`]
      : []),
    ...(choice.count === 15
      ? [`fifteen-row command result callback ${receiver}`]
      : []),
    ...(choice.count > 1 && choice.mode !== `admit`
      ? [`small command ${choice.mode} during result callback ${receiver}`]
      : []),
    ...(choice.mode !== `withdraw` && small.retention === `retire readmit`
      ? [`native command key retired and readmitted ${receiver}`]
      : []),
    ...(choice.mode !== `withdraw` && small.retention === `window move`
      ? [`native return window hidden and reopened ${receiver}`]
      : []),
    ...(small.arrayPrototype
      ? [`Array.prototype result setter ${receiver}`]
      : []),
    ...(small.counts ? [`counts predicate native reentry ${receiver}`] : []),
    ...(small.nested
      ? [
          `nested ${small.nested < 16 ? `small` : `bulk`} graph completed ${receiver}`,
        ]
      : []),
    ...(small.retireGroup
      ? [`sole support retired before nested graph ${receiver}`]
      : []),
  ]
}

// Required states name authored command turns and completed public cuts.
// Intercepting a property on Function.call is only optional receiving reach.
function smallCommandRequirements(groupedReceiver: boolean, choice: RunResult) {
  const receiver = groupedReceiver ? `grouped` : `raw`
  return [
    `small command turn completed ${receiver}`,
    ...(choice.count === 1
      ? [`singleton command turn completed ${receiver}`]
      : []),
    ...(choice.count === 15
      ? [`fifteen-row command turn completed ${receiver}`]
      : []),
  ]
}

const extractorState = (groupedReceiver: boolean, choice: RunResult) =>
  `extractor ${groupedReceiver ? `grouped` : `raw`} ${choice.extractorBatch ? `batch` : `direct`} ${choice.extractor}`

const extractorRequirements = (groupedReceiver: boolean, choice: RunResult) => [
  extractorState(groupedReceiver, choice),
  ...(choice.extractorMove
    ? [
        `extractor ${groupedReceiver ? `grouped` : `raw`} ${choice.extractorBatch ? `batch` : `direct`} window move`,
      ]
    : []),
  ...(choice.extractorShared && !choice.extractorBatch
    ? [`extractor ${groupedReceiver ? `grouped` : `raw`} direct shared result`]
    : []),
  ...(groupedReceiver &&
  choice.extractorCrossGroup &&
  choice.extractor?.startsWith(`earlier`)
    ? [
        `extractor grouped ${choice.extractorBatch ? `batch earlier row` : `direct installed peer`} cross group`,
      ]
    : []),
  ...(choice.extractorReplacement && choice.extractor === `earlier replace`
    ? [
        `extractor ${groupedReceiver ? `grouped` : `raw`} ${choice.extractorBatch ? `batch` : `direct`} replacement payload`,
      ]
    : []),
  ...(groupedReceiver &&
  choice.extractorBatch &&
  choice.extractorCrossGroup &&
  choice.extractorReplacement &&
  choice.extractor === `earlier replace`
    ? [
        `extractor grouped batch earlier replace cross group replacement payload`,
      ]
    : []),
]

const detachState = (
  groupedReceiver: boolean,
  mode: NonNullable<RunResult[`resultDetachment`]>,
) => `caller result detach ${groupedReceiver ? `grouped` : `raw`} ${mode}`

const peerPairState = (groupedReceiver: boolean) =>
  `extractor ${groupedReceiver ? `grouped` : `raw`} direct peer separates outer accounts`

const extractorNoPeerState = (groupedReceiver: boolean, batch: boolean) =>
  `extractor ${groupedReceiver ? `grouped` : `raw`} ${batch ? `batch` : `direct`} same key without peers`

function runResultPlan(history: HookHistory) {
  const choice = history.runResult
  if (!choice) return null
  const groups = history.grouped ? 2 : 1
  const row = (key: number, weight: number): HookCommand => ({
    key,
    id: key + history.nonce,
    value: `graph result:${key}:${history.nonce}`,
    weight,
  })
  const prefix: Array<HookCommand> = [],
    batch: Array<HookCommand> = []
  for (let group = 0; group < groups; group++) {
    for (let rank = 0; rank < history.occupied; rank++)
      prefix.push(
        row(
          (choice.interleave ? rank * 2 + 1 : rank) * groups + group,
          history.initialSupport,
        ),
      )
    for (let rank = 0; rank < choice.count; rank++)
      batch.push(
        row(
          (choice.interleave ? rank * 2 : history.occupied + rank) * groups +
            group,
          history.initialSupport,
        ),
      )
  }
  const targetRank = choice.late ? choice.count - 1 : 1
  const otherGroup = groups === 2 ? 1 : 0
  const target =
    (choice.interleave ? targetRank * 2 : history.occupied + targetRank) *
      groups +
    (choice.targetGroup === `one` ? otherGroup : 0)
  const replacement =
    (history.occupied + choice.count * 2 + 5) * groups +
    (choice.targetGroup === `one` || choice.targetGroup === `split`
      ? otherGroup
      : 0)
  const nested: Array<HookCommand> = []
  if (choice.mode !== `admit`) nested.push(row(target, -history.initialSupport))
  if (choice.mode !== `withdraw`)
    nested.push(row(replacement, history.replacementSupport))
  if (
    choice.smallFlush?.retention === `retire readmit` &&
    choice.mode !== `withdraw`
  ) {
    const admitted = nested[nested.length - 1]!
    // This true source retirement ends the old index lifetime. The new peer
    // changes the admission context without prescribing an opaque index value.
    nested.push(
      { ...admitted, weight: -admitted.weight },
      {
        key: admitted.key + groups,
        id: admitted.id - 1,
        value: `peer before readmission:${history.nonce}`,
        weight: history.initialSupport,
      },
      { ...admitted },
    )
  }
  const window = {
    offset: choice.window === `full` ? 0 : history.offset,
    limit:
      choice.window === `hidden`
        ? 0
        : choice.window === `full`
          ? null
          : 2 + (history.limit ?? 0),
  }
  // Extractor receiving keys are disjoint from the ordinary bulk. Earlier
  // admissions are fresh in that batch; installed peer anchors have no future
  // graph command whose weight could mask a temporary support retirement.
  const extractorKey = (history.occupied + choice.count * 2 + 20) * groups
  if (choice.extractor && choice.extractorAnchors !== false)
    for (let group = 0; group < groups; group++) {
      prefix.push(
        row(extractorKey - 10 * groups + group, history.initialSupport),
      )
      prefix.push(
        row(extractorKey + 10 * groups + group, history.initialSupport),
      )
    }
  const extractorOuter = row(
    extractorKey,
    choice.extractor === `same readmit`
      ? -history.initialSupport
      : history.initialSupport,
  )
  const extractorTarget = choice.extractor?.startsWith(`earlier`)
    ? extractorKey - groups + (choice.extractorCrossGroup ? groups - 1 : 0)
    : choice.extractor?.startsWith(`peer`)
      ? extractorKey + groups
      : choice.extractor === `other withdraw`
        ? extractorKey + groups + (groups - 1)
        : extractorKey
  const extractorNested: Array<HookCommand> = []
  if (choice.extractor) {
    if (choice.extractor === `same readmit`)
      prefix.push(row(extractorKey, history.initialSupport))
    if (choice.extractor.startsWith(`earlier`)) {
      const admission = row(extractorTarget, history.initialSupport)
      if (choice.extractorBatch) batch.unshift(admission)
      else prefix.push(admission)
    }
    if (
      choice.extractor === `peer withdraw` ||
      choice.extractor === `other withdraw`
    )
      prefix.push(row(extractorTarget, history.initialSupport))
    if (choice.extractor === `peer retain`)
      prefix.push(row(extractorTarget, history.initialSupport * 2))
    if (
      choice.extractor.endsWith(`withdraw`) ||
      choice.extractor.endsWith(`replace`) ||
      choice.extractor === `peer retain`
    )
      extractorNested.push(row(extractorTarget, -history.initialSupport))
    if (!choice.extractor.endsWith(`withdraw`))
      extractorNested.push({
        ...row(
          extractorTarget,
          choice.extractor === `peer retain`
            ? history.initialSupport
            : history.replacementSupport,
        ),
        ...(choice.extractor.startsWith(`earlier`) &&
        choice.extractorReplacement
          ? {
              id: extractorTarget + history.nonce + 10000,
              value: `extractor replacement:${extractorTarget}:${history.nonce}`,
            }
          : {}),
      })
    if (choice.extractorBatch)
      batch.splice(
        choice.extractor.startsWith(`earlier`) ? 1 : 0,
        0,
        extractorOuter,
      )
  }
  const detachKey = (history.occupied + choice.count * 2 + 50) * groups
  const detachOuter = row(detachKey, -history.initialSupport)
  const detachNested =
    choice.resultDetachment === `neutral`
      ? [
          row(detachKey + groups, 0),
          row(detachKey + groups * 2, history.replacementSupport),
        ]
      : [
          row(detachKey + groups, history.initialSupport),
          row(detachKey + groups, -history.initialSupport),
          row(detachKey + groups * 2, history.replacementSupport),
        ]
  const nestedGraph: Array<HookCommand> = []
  for (let group = 0; group < groups; group++)
    for (let rank = 0; rank < (choice.smallFlush?.nested ?? 0); rank++)
      nestedGraph.push(
        row(
          (history.occupied + choice.count * 2 + 200 + history.nonce + rank) *
            groups +
            group,
          history.initialSupport,
        ),
      )
  const detachedPrefix = choice.resultDetachment
    ? prefix.filter((command) => command.key % groups === 0)
    : []
  if (choice.resultDetachment)
    prefix.splice(
      0,
      prefix.length,
      ...prefix.filter((command) => command.key % groups !== 0),
      row(detachKey, history.initialSupport),
    )
  return {
    choice,
    groups,
    prefix,
    batch,
    nested,
    window,
    extractorOuter,
    extractorNested,
    detachOuter,
    detachNested,
    detachedPrefix,
    nestedGraph,
    comparisonWindow: { offset: history.offset, limit: history.limit ?? 3 },
    next: choice.extractor
      ? row(extractorTarget, 1)
      : row(replacement + groups, 1),
  }
}

// Recompute from authored inputs recorded at the public call sites. In
// particular, no callback means no nested input; private handles and publication
// positions never enter this reference. Every observed row can become a retained
// anchor. A real support retirement ends that index promise, even if re-admission
// happens before the next cut; hiding alone does not. Native-return and graph-cut
// observations share one chronological retention stream. A return can establish
// an opaque anchor before the graph publishes it, without adding its delta twice.
function runResultModel(
  history: HookHistory,
  trace: ReadonlyArray<Observation>,
) {
  const plan = runResultPlan(history)
  if (!plan) return null
  const commands: Array<HookCommand> = [],
    cuts: Array<{
      name: string
      rows: ResultRows
      size: number
    }> = []
  const retention: Array<{
    rows: Array<[number, number, string]>
    retired: Array<number>
  }> = []
  const extractorSizes: Array<
    Array<{ size: number; peer: Array<[number, number, string]> }>
  > = []
  // A fresh disjoint positive native command must publish one unit row at
  // its return in a full window, even while unrelated graph rows are pending.
  // Source facts establish freshness; no installed/pending classifier is copied.
  const nativeReturnRows: Array<Array<
    [number, number, string, number]
  > | null> = []
  let freshNative: HookCommand | undefined
  const detachSizes: Array<number> = []
  const detachReturns: Array<Array<string>> = []
  let supported = new Set<number>()
  const retired = new Set<number>()
  let window = plan.window
  for (const item of trace) {
    if (item.checkpoint === `graph result window`)
      window = (item.value as { window: typeof window }).window
    if (item.checkpoint === `graph result input`) {
      const fact = item.value as RunResultInput
      if (fact.phase === `receiver`) {
        const command = fact.commands[0]!
        freshNative =
          fact.commands.length === 1 &&
          command.weight > 0 &&
          commands.every((prior) => prior.key !== command.key)
            ? command
            : undefined
      }
      commands.push(...fact.commands)
      if (fact.phase === `detach receiver`) {
        // Support has committed before caller-result notification. Each nested
        // ordinary call owes the selected signed difference at its return.
        // Order among independent deltas is free; payloads/weights remain exact.
        const before = selectedHookRows(
          commands.slice(0, -fact.commands.length),
          window,
          plan.groups,
        ).flat()
        const after = selectedHookRows(commands, window, plan.groups).flat()
        detachReturns.push(
          [
            ...before
              .filter(
                (row) =>
                  !after.some(
                    (candidate) =>
                      JSON.stringify(candidate) === JSON.stringify(row),
                  ),
              )
              .map((row) => JSON.stringify([...row, -1])),
            ...after
              .filter(
                (row) =>
                  !before.some(
                    (candidate) =>
                      JSON.stringify(candidate) === JSON.stringify(row),
                  ),
              )
              .map((row) => JSON.stringify([...row, 1])),
          ].sort(),
        )
      }
      const next = new Set(
        selectedHookRows(commands, { offset: 0, limit: null }, plan.groups)
          .flat()
          .map(([key]) => key),
      )
      for (const key of supported) if (!next.has(key)) retired.add(key)
      supported = next
    }
    if (item.checkpoint === `graph result native return`) {
      nativeReturnRows.push(
        freshNative && window.offset === 0 && window.limit === null
          ? [[freshNative.key, freshNative.id, freshNative.value, 1]]
          : null,
      )
      freshNative = undefined
    }
    if (
      item.checkpoint === `graph result native return` ||
      item.checkpoint === `graph result cut`
    ) {
      retention.push({
        rows: selectedHookRows(
          commands,
          { offset: 0, limit: null },
          plan.groups,
        ).flat(),
        retired: [...retired],
      })
      retired.clear()
    }
    if (item.checkpoint === `graph result extractor size`) {
      // Extraction does not prescribe whether its overlapping outer call has
      // admitted yet. This direct path has an installed prefix and exactly one
      // size observation. Both permitted signed selections are independent of
      // production. Batch receiving makes no intermediate size claim.
      const withoutOuter = commands.slice()
      // Remove the first authored outer input; all later commands at that key
      // belong to its nested receiver, even when their payloads are the same.
      const at = withoutOuter.findIndex(
        (command) =>
          command.key === plan.extractorOuter.key &&
          command.id === plan.extractorOuter.id &&
          command.value === plan.extractorOuter.value &&
          command.weight === plan.extractorOuter.weight,
      )
      withoutOuter.splice(at, 1)
      extractorSizes.push(
        [commands, withoutOuter].map((inputs) => {
          const rows = selectedHookRows(inputs, window, plan.groups)
          const peer = rows
            .flat()
            .filter(([key]) => key === plan.extractorNested[0]?.key)
          return {
            size: rows.reduce((size, group) => size + group.length, 0),
            peer,
          }
        }),
      )
    }
    if (item.checkpoint === `graph result detach size`)
      detachSizes.push(
        selectedHookRows(commands, window, plan.groups).reduce(
          (size, group) => size + group.length,
          0,
        ),
      )
    if (item.checkpoint !== `graph result cut`) continue
    const { name } = item.value as { name: string }
    const rows = selectedHookRows(commands, window, plan.groups)
    cuts.push({
      name,
      rows,
      size: rows.reduce((size, group) => size + group.length, 0),
    })
  }
  return {
    cuts,
    retention,
    extractorSizes,
    detachSizes,
    detachReturns,
    nativeReturnRows,
  }
}

function driveRunResult(
  history: HookHistory,
  observe: (checkpoint: string, value: unknown) => void,
  adaptNative?: (
    native: NativeSetupMethod,
    receiver: object,
  ) => NativeSetupMethod,
) {
  const plan = runResultPlan(history)
  if (!plan) return
  const graph = new D2(),
    input = graph.newInput<[number, Row]>()
  const writer = graph.newInput<[number, [Row, string]]>().writer,
    reader = writer.newReader()
  let size!: (counts?: (row: unknown) => boolean) => number
  let move!: (window: { offset?: number | null; limit?: number | null }) => void
  const options = {
    ...plan.window,
    valueExtractor: (row: Row) => {
      receiveExtraction(row)
      return row.id
    },
    setSizeCallback: (fn: typeof size) => {
      size = fn
    },
    setWindowFn: (fn: typeof move) => {
      move = fn
    },
  }
  let armed = false,
    moved = false
  const requestWindow = (
    phase: string,
    window: { offset: number; limit: number | null },
  ) => {
    observe(`graph result window`, { phase, window: { ...window } })
    move(window)
  }
  const compare = (a: number, b: number) => {
    if (armed && plan.choice.compareMove && !moved) {
      moved = true
      requestWindow(`comparator`, plan.comparisonWindow)
      observe(`reach`, `graph result comparator move executed`)
    }
    return a - b
  }
  const operator = history.grouped
    ? new GroupedTopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        compare,
        { ...options, groupKeyFn: (key) => key % 2 },
      )
    : new TopKWithFractionalIndexOperator<number, Row, number>(
        input.connectReader(),
        writer,
        compare,
        options,
      )
  graph.addOperator(operator)
  graph.finalize()
  const native = adaptNative
      ? adaptNative(operator.processElement, operator)
      : operator.processElement,
    descriptor = Object.getOwnPropertyDescriptor(native, `call`)
  const hookDescriptor = Object.getOwnPropertyDescriptor(
    operator,
    `processElement`,
  )
  let earlierResult: HookDelta | undefined
  const issued: Array<HookCommand> = []
  const fact = (
    kind: RunResultInput[`kind`],
    phase: string,
    commands: Array<HookCommand>,
  ) => {
    issued.push(...commands.map((command) => ({ ...command })))
    observe(`graph result input`, {
      kind,
      phase,
      commands: commands.map((command) => ({ ...command })),
    })
  }
  const cut = (name: string) => {
    graph.run()
    for (const message of reader.drain())
      observe(
        `graph result output`,
        message
          .getInner()
          .map(([[key, [row, index]], weight]) => [
            [key, [{ ...row }, index]],
            weight,
          ]),
      )
    observe(`graph result cut`, { name, size: size() })
  }
  const send = (phase: string, commands: Array<HookCommand>) => {
    fact(`graph`, phase, commands)
    input.sendData(
      new MultiSet(
        commands.map((command) => [
          [command.key, { id: command.id, value: command.value }],
          command.weight,
        ]),
      ),
    )
  }
  let extractorFired = false
  let extractorResult: HookDelta | undefined
  const receiveExtraction = (row: Row) => {
    if (
      !armed ||
      !plan.choice.extractor ||
      extractorFired ||
      row.id !== plan.extractorOuter.id
    )
      return
    extractorFired = true
    observe(`graph result extractor callback`, `entered`)
    if (
      history.occupied === 0 &&
      !plan.choice.resultDetachment &&
      plan.choice.extractorAnchors === false &&
      plan.choice.extractor.startsWith(`same`)
    )
      observe(
        `reach`,
        extractorNoPeerState(history.grouped, !!plan.choice.extractorBatch),
      )
    for (const state of extractorRequirements(history.grouped, plan.choice))
      observe(`reach`, state)
    const shared = !plan.choice.extractorBatch && plan.choice.extractorShared
    const changes: HookDelta = shared ? extractorResult! : []
    for (const command of plan.extractorNested) {
      fact(`native`, `extractor receiver`, [command])
      const before = changes.length
      Reflect.apply(native, operator, [
        command.key,
        { id: command.id, value: command.value },
        command.weight,
        changes,
      ])
      observe(`graph result extractor return`, {
        command: { ...command },
        changes: changes
          .slice(before)
          .map(([[key, [payloadRow, index]], weight]) => [
            [key, [{ ...payloadRow }, index]],
            weight,
          ]),
      })
    }
    if (!shared && changes.length) writer.sendData(changes)
    if (!plan.choice.extractorBatch) {
      observe(`graph result extractor size`, size())
      if (
        plan.choice.extractor === `peer admit` &&
        !plan.choice.compareMove &&
        !plan.choice.resultDetachment &&
        plan.choice.extractorAnchors !== false &&
        history.occupied === 1 &&
        plan.window.offset === 3 &&
        plan.window.limit === 2
      )
        observe(`reach`, peerPairState(history.grouped))
    }
    if (plan.choice.extractorMove)
      requestWindow(`extractor`, plan.comparisonWindow)
  }
  const receiving = { installed: false, fired: false }
  const restoreHook = () => {
    if (hookDescriptor)
      Object.defineProperty(operator, `processElement`, hookDescriptor)
    else Reflect.deleteProperty(operator, `processElement`)
  }
  let restoreResultPrototype: (() => void) | undefined
  const restore = () => {
    restoreResultPrototype?.()
    restoreHook()
    if (descriptor) Object.defineProperty(native, `call`, descriptor)
    else Reflect.deleteProperty(native, `call`)
  }
  const install = (
    result: HookDelta,
    receiver: typeof operator,
    program = plan.nested,
    phase = `receiver`,
    status = receiving,
  ) => {
    if (status.installed) return
    status.installed = true
    const originalPrototype = Object.getPrototypeOf(result),
      property = String(result.length)
    const globalSetter = !!plan.choice.smallFlush?.arrayPrototype
    const localPrototype = globalSetter
      ? Array.prototype
      : Object.create(originalPrototype)
    if (globalSetter) {
      const previous = Object.getOwnPropertyDescriptor(
        Array.prototype,
        property,
      )
      restoreResultPrototype = () => {
        if (previous) Object.defineProperty(Array.prototype, property, previous)
        else Reflect.deleteProperty(Array.prototype, property)
        restoreResultPrototype = undefined
      }
    }
    Object.defineProperty(localPrototype, property, {
      configurable: true,
      set(this: HookDelta, delta: HookDelta[number]) {
        Object.defineProperty(this, property, {
          value: delta,
          writable: true,
          enumerable: true,
          configurable: true,
        })
        // Global numeric setters delegate every unrelated array write exactly.
        // Only the captured public result triggers the receiving program.
        if (this !== result) return
        if (globalSetter) restoreResultPrototype?.()
        else Object.setPrototypeOf(this, originalPrototype)
        if (!status.fired) {
          status.fired = true
          observe(
            phase === `receiver`
              ? `graph result callback`
              : `graph result detach callback`,
            `entered`,
          )
          if (phase === `detach receiver`)
            observe(
              `reach`,
              detachState(history.grouped, plan.choice.resultDetachment!),
            )
          if (
            plan.groups === 2 &&
            program.some(
              (command) =>
                command.key % plan.groups !== delta[0][0] % plan.groups,
            )
          )
            observe(`reach`, `graph result other-group callback executed`)
          const receive = () => {
            let receivedFresh = false
            let firstPositive: { key: number; index: string } | undefined
            for (const command of program) {
              fact(`native`, phase, [command])
              const before = this.length
              Reflect.apply(native, receiver, [
                command.key,
                { id: command.id, value: command.value },
                command.weight,
                this,
              ])
              if (phase === `receiver`) {
                // Copy this public slice before any following native command or
                // nested graph can repair a delayed result.
                const returned: HookDelta = this.slice(before).map(
                  ([[key, [row, index]], weight]) => [
                    [key, [{ ...row }, index]],
                    weight,
                  ],
                )
                observe(`graph result native return`, {
                  command: { ...command },
                  changes: returned,
                })
                if (
                  plan.choice.smallFlush &&
                  command.weight > 0 &&
                  !receivedFresh
                ) {
                  receivedFresh = true
                  observe(
                    `reach`,
                    `fresh native return ${history.grouped ? `grouped` : `raw`}`,
                  )
                }
                if (
                  plan.choice.smallFlush?.retention === `retire readmit` &&
                  command.weight > 0
                ) {
                  const index = returned.find(
                    ([[key], weight]) => key === command.key && weight > 0,
                  )?.[0][1][1]
                  if (index !== undefined) {
                    if (
                      firstPositive?.key === command.key &&
                      firstPositive.index !== index
                    )
                      observe(
                        `reach`,
                        `changed index after authored retirement ${history.grouped ? `grouped` : `raw`}`,
                      )
                    firstPositive ??= { key: command.key, index }
                  }
                }
                if (
                  plan.choice.smallFlush?.retention === `window move` &&
                  command.weight > 0
                ) {
                  requestWindow(`native return hidden`, { offset: 0, limit: 0 })
                  requestWindow(`native return reopened`, {
                    offset: 0,
                    limit: null,
                  })
                  observe(
                    `reach`,
                    `native return window hidden and reopened ${history.grouped ? `grouped` : `raw`}`,
                  )
                }
              }
              if (phase === `detach receiver`)
                observe(`graph result detach return`, {
                  command: { ...command },
                  changes: this.slice(before).map(
                    ([[key, [row, index]], weight]) => [
                      [key, [{ ...row }, index]],
                      weight,
                    ],
                  ),
                })
            }
            if (plan.nestedGraph.length) {
              send(`nested graph`, plan.nestedGraph)
              graph.run()
            }
            for (const state of smallFlushRequirements(
              history.grouped,
              plan.choice,
            ))
              if (
                !state.startsWith(`fresh native return `) &&
                !state.startsWith(`native return window hidden `)
              )
                observe(`reach`, state)
          }
          if (plan.choice.smallFlush?.counts) {
            let called = false
            size(() => {
              if (!called) {
                called = true
                receive()
              }
              // This legal false prefix stops the size traversal after reentry;
              // no freshness promise is invented for a mutating predicate.
              return false
            })
          } else receive()
          if (phase === `detach receiver`)
            observe(`graph result detach size`, size())
        }
      },
    })
    if (!globalSetter) Object.setPrototypeOf(result, localPrototype)
  }
  try {
    if (plan.choice.earlier)
      Object.defineProperty(operator, `processElement`, {
        configurable: true,
        writable: true,
        value(this: typeof operator, ...args: Parameters<typeof native>) {
          earlierResult = args[3]
          return Reflect.apply(native, this, args)
        },
      })
    send(`prefix`, plan.prefix)
    cut(`prefix`)
    restoreHook()
    if (plan.choice.resultDetachment) {
      // Only A occupies this group at this call. The callback detaches its
      // empty group and admits C into a new one; other-group anchors survive.
      requestWindow(`detach full window`, { offset: 0, limit: null })
      const changes: HookDelta = []
      install(changes, operator, plan.detachNested, `detach receiver`, {
        installed: false,
        fired: false,
      })
      const detachCommand = plan.detachOuter
      fact(`native`, `detach outer`, [detachCommand])
      Reflect.apply(native, operator, [
        detachCommand.key,
        { id: detachCommand.id, value: detachCommand.value },
        detachCommand.weight,
        changes,
      ])
      if (changes.length) writer.sendData(changes)
      requestWindow(`detach restore window`, plan.window)
      for (const command of plan.detachedPrefix) {
        const restored: HookDelta = []
        fact(`native`, `detach prefix restored`, [command])
        Reflect.apply(native, operator, [
          command.key,
          { id: command.id, value: command.value },
          command.weight,
          restored,
        ])
        if (restored.length) writer.sendData(restored)
      }
    }
    if (plan.choice.earlier) {
      if (earlierResult && !plan.choice.extractor)
        install(earlierResult, operator)
    } else if (!plan.choice.extractor && !plan.choice.smallFlush?.direct)
      Object.defineProperty(native, `call`, {
        configurable: true,
        writable: true,
        value(receiver: typeof operator, ...args: Parameters<typeof native>) {
          if (Array.isArray(args[3])) install(args[3], receiver)
          return Reflect.apply(native, receiver, args)
        },
      })
    armed = true
    for (const state of runResultRequirements(history.grouped, plan.choice))
      observe(`reach`, state)
    if (plan.choice.extractor && !plan.choice.extractorBatch) {
      extractorResult = []
      const command = plan.extractorOuter
      fact(`native`, `extractor outer`, [command])
      Reflect.apply(native, operator, [
        command.key,
        { id: command.id, value: command.value },
        command.weight,
        extractorResult,
      ])
      if (extractorResult.length) writer.sendData(extractorResult)
    }
    if (plan.choice.smallFlush?.direct) {
      // Own and arm the result before setup. Deferred or same-semantics
      // immediate staging can trigger this controlled four-argument receiver.
      // No fifth-argument return value or intermediate size is prescribed.
      const changes: HookDelta = []
      const setup = createNativeSetup()
      install(changes, operator)
      fact(`native`, `pending setup`, plan.batch)
      for (const command of plan.batch)
        setup.apply(native, operator, command, changes)
      setup.flush(changes)
      if (changes.length) writer.sendData(changes)
    } else send(`bulk`, plan.batch)
    cut(`bulk`)
    if (plan.choice.smallFlush)
      for (const state of smallCommandRequirements(
        history.grouped,
        plan.choice,
      ))
        observe(`reach`, state)
    restore()
    observe(`graph result interception`, {
      installed: receiving.installed,
      fired: receiving.fired,
    })
    if (receiving.fired)
      observe(
        `reach`,
        `graph result callback executed ${history.grouped ? `grouped` : `raw`}`,
      )
    requestWindow(`hidden`, { offset: 0, limit: 0 })
    cut(`hidden`)
    requestWindow(`reopened`, { offset: 0, limit: null })
    cut(`reopened`)
    const effective = [...issued]
    for (const command of effective) {
      const withdrawal = { ...command, weight: -command.weight },
        changes: HookDelta = []
      fact(`native`, `drain`, [withdrawal])
      Reflect.apply(native, operator, [
        withdrawal.key,
        { id: withdrawal.id, value: withdrawal.value },
        withdrawal.weight,
        changes,
      ])
      if (changes.length) writer.sendData(changes)
    }
    cut(`drain`)
    for (const [phase, command] of [
      [`next use`, plan.next],
      [`final drain`, { ...plan.next, weight: -1 }],
    ] as const) {
      const changes: HookDelta = []
      fact(`native`, phase, [{ ...command }])
      Reflect.apply(native, operator, [
        command.key,
        { id: command.id, value: command.value },
        command.weight,
        changes,
      ])
      if (changes.length) writer.sendData(changes)
      cut(phase)
    }
    observe(`graph result completion`, `completed`)
  } catch (error) {
    rethrowOracleFailure(error)
    observe(
      `graph result completion`,
      error instanceof Error
        ? { name: error.name, message: error.message }
        : String(error),
    )
  } finally {
    restore()
  }
}

function checkRunResult(
  history: HookHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof runResultModel>,
): Verdict {
  if (!expected) return pass
  const plan = runResultPlan(history)!
  const values = (checkpoint: string) =>
    trace
      .filter((item) => item.checkpoint === checkpoint)
      .map((item) => item.value)
  const facts = values(`graph result input`) as Array<RunResultInput>
  const callbacks = values(`graph result callback`)
  const extractorCallbacks = values(`graph result extractor callback`)
  const nativeReturns = values(`graph result native return`) as Array<{
    command: HookCommand
    changes: HookDelta
  }>
  const direct =
    differs(
      `graph result extractor`,
      `authored direct outer observed`,
      facts
        .filter((fact) => fact.phase === `extractor outer`)
        .flatMap((fact) => fact.commands),
      plan.choice.extractor && !plan.choice.extractorBatch
        ? [plan.extractorOuter]
        : [],
    ) ??
    differs(
      `graph result detach`,
      `detach receiver entered`,
      values(`graph result detach callback`).length,
      plan.choice.resultDetachment ? 1 : 0,
    ) ??
    differs(
      `graph result detach`,
      `authored detach receiver commands observed`,
      facts
        .filter((fact) => fact.phase === `detach receiver`)
        .flatMap((fact) => fact.commands),
      plan.choice.resultDetachment ? plan.detachNested : [],
    ) ??
    differs(
      `graph result detach`,
      `callback size cut observed`,
      values(`graph result detach size`).length,
      plan.choice.resultDetachment ? 1 : 0,
    ) ??
    differs(
      `graph result detach`,
      `native returns observed`,
      values(`graph result detach return`).length,
      expected.detachReturns.length,
    ) ??
    differs(
      `graph result detach`,
      `detach native result immediate`,
      (
        values(`graph result detach return`) as Array<{ changes: HookDelta }>
      ).map((returned) =>
        returned.changes
          .map(([[key, [row]], weight]) =>
            JSON.stringify([key, row.id, row.value, weight]),
          )
          .sort(),
      ),
      expected.detachReturns,
    ) ??
    differs(
      `graph result detach`,
      `native result index strings`,
      (
        values(`graph result detach return`) as Array<{ changes: HookDelta }>
      ).every((returned) =>
        returned.changes.every(([[, [, index]]]) => typeof index === `string`),
      ),
      true,
    ) ??
    differs(
      `graph result detach`,
      `selected callback size`,
      values(`graph result detach size`),
      expected.detachSizes,
    ) ??
    differs(
      `graph result extractor`,
      `required extraction callback entered`,
      extractorCallbacks.length,
      plan.choice.extractor ? 1 : 0,
    ) ??
    differs(
      `graph result extractor`,
      `actual extractor commands observed`,
      facts
        .filter((fact) => fact.phase === `extractor receiver`)
        .flatMap((fact) => fact.commands),
      plan.choice.extractor ? plan.extractorNested : [],
    ) ??
    differs(
      `graph result receiving`,
      `authored graph prefix observed`,
      facts
        .filter((fact) => fact.kind === `graph`)
        .map((fact) => fact.commands),
      [
        plan.prefix,
        ...(!plan.choice.smallFlush?.direct ? [plan.batch] : []),
        ...(callbacks.length && plan.nestedGraph.length
          ? [plan.nestedGraph]
          : []),
      ],
    ) ??
    differs(
      `graph result receiving`,
      `authored pending setup commands observed`,
      facts
        .filter((fact) => fact.phase === `pending setup`)
        .map((fact) => fact.commands),
      plan.choice.smallFlush?.direct ? [plan.batch] : [],
    ) ??
    differs(
      `graph result receiving`,
      `actual receiver commands observed`,
      facts
        .filter((fact) => fact.phase === `receiver`)
        .flatMap((fact) => fact.commands),
      callbacks.length ? plan.nested : [],
    ) ??
    differs(
      `graph result native return`,
      `every authored native return observed`,
      nativeReturns.map((returned) => returned.command),
      callbacks.length ? plan.nested : [],
    ) ??
    differs(
      `graph result receiving`,
      `legal graph result receiver completed`,
      values(`graph result completion`),
      [`completed`],
    )
  if (direct) return direct
  const extractorSizes = values(`graph result extractor size`) as Array<number>
  const sizeCount = differs(
    `graph result extractor`,
    `extractor size cut observed`,
    extractorSizes.length,
    plan.choice.extractor && !plan.choice.extractorBatch ? 1 : 0,
  )
  if (sizeCount) return sizeCount
  for (let at = 0; at < extractorSizes.length; at++) {
    const mismatch = differs(
      `graph result extractor`,
      `selected size from an admissible overlapping call order`,
      expected.extractorSizes[at]!.some(
        (account) => account.size === extractorSizes[at]!,
      ),
      true,
    )
    if (mismatch) return mismatch
  }
  const comparisons: Array<Observation> = []
  let checkpoint = `graph result receiving`,
    at = 0,
    retentionAt = 0
  const record = (
    law: string,
    actual: unknown,
    wanted: unknown,
    structural = false,
  ) =>
    comparisons.push({
      checkpoint,
      value: {
        law: `${law} at ${checkpoint}`,
        actual,
        expected: wanted,
        structural,
      },
    })
  const verdict = () =>
    checkTopKComparisons(
      history,
      comparisons,
      topKReferences(history, comparisons),
    )
  const relations = Array.from(
    { length: plan.groups },
    () => new TopKRelation<number>(record),
  )
  const remembered = new Map<number, string>()
  try {
    for (
      let returned = 0;
      returned < expected.nativeReturnRows.length;
      returned++
    ) {
      const wanted = expected.nativeReturnRows[returned]
      if (!wanted) continue
      checkpoint = `graph result native return`
      const changes = nativeReturns[returned]!.changes.filter(
        ([[key]]) => key === wanted[0]![0],
      )
      record(
        `fresh native row`,
        changes.map(([[key, [row]], weight]) => [
          key,
          row.id,
          row.value,
          weight,
        ]),
        wanted,
        true,
      )
      record(
        `fresh native index string`,
        changes.every(([[, [, index]]]) => typeof index === `string`),
        true,
      )
      const mismatch = verdict()
      if (mismatch.kind !== `pass`) return mismatch
    }
    // A fresh peer's return and the later size read are distinct checkpoints.
    // Outer admission may progress pending→admitted between them, but cannot
    // reverse. Comparator-authored inputs select the current requested window;
    // a peer outside it correctly returns an empty slice.
    if (plan.choice.extractor === `peer admit` && !plan.choice.extractorBatch) {
      checkpoint = `graph result extractor native return`
      const returns = values(`graph result extractor return`) as Array<{
        command: HookCommand
        changes: HookDelta
      }>
      record(
        `extractor native return observed`,
        returns.length,
        plan.extractorNested.length,
      )
      for (const returned of returns) {
        const changes = returned.changes.filter(
          ([[key]]) => key === returned.command.key,
        )
        const observed = changes.map(([[key, [row]], weight]) => [
          key,
          row.id,
          row.value,
          weight,
        ])
        const accounts = expected.extractorSizes[0]!
        const account = (
          [
            [1, 1],
            [1, 0],
            [0, 0],
          ] as const
        )
          .map(([returnedAccount, sized]) => ({
            peer: accounts[returnedAccount]!.peer,
            size: accounts[sized]!.size,
          }))
          .find(
            (candidate) =>
              candidate.size === extractorSizes[0] &&
              JSON.stringify(candidate.peer.map((row) => [...row, 1])) ===
                JSON.stringify(observed),
          )
        record(`selected rows`, account !== undefined, true)
        const mismatch = verdict()
        if (mismatch.kind !== `pass`) return mismatch
        const marker = new TopKRelation<number>(record)
        marker.add(changes)
        marker.expectRows(account!.peer)
      }
      const mismatch = verdict()
      if (mismatch.kind !== `pass`) return mismatch
    }
    for (const item of trace) {
      if (item.checkpoint === `graph result output`)
        for (const change of item.value as HookDelta)
          relations[change[0][0] % plan.groups]!.add([change])
      if (
        item.checkpoint !== `graph result native return` &&
        item.checkpoint !== `graph result cut`
      )
        continue
      const anchors = expected.retention[retentionAt++]!
      for (const key of anchors.retired) remembered.delete(key)
      if (item.checkpoint === `graph result native return`) {
        checkpoint = `graph result native return`
        // Authored support decides which positive returned rows are anchors.
        // Native deltas already enter the graph relation through output events;
        // this observation learns only the index at the public return boundary.
        for (const [[key, [row, index]], weight] of (
          item.value as { changes: HookDelta }
        ).changes) {
          if (
            weight <= 0 ||
            !anchors.rows.some(
              ([supportedKey, id, value]) =>
                supportedKey === key && id === row.id && value === row.value,
            )
          )
            continue
          if (remembered.has(key))
            record(`continuously supported index`, index, remembered.get(key))
          else remembered.set(key, index)
        }
        const mismatch = verdict()
        if (mismatch.kind !== `pass`) return mismatch
        continue
      }
      const wanted = expected.cuts[at++]!
      checkpoint = `graph result ${wanted.name}`
      record(
        `selected size`,
        (item.value as { size: number }).size,
        wanted.size,
      )
      for (let group = 0; group < plan.groups; group++) {
        relations[group]!.expectRows(wanted.rows[group]!)
        const indices = relations[group]!.indicesByKey()
        for (const [key, index] of remembered)
          if (!anchors.rows.some(([supportedKey]) => supportedKey === key))
            remembered.delete(key)
          else if (indices.has(key))
            record(`continuously supported index`, indices.get(key), index)
        for (const [key] of anchors.rows)
          if (indices.has(key) && !remembered.has(key))
            remembered.set(key, indices.get(key)!)
      }
      const mismatch = verdict()
      if (mismatch.kind !== `pass`) return mismatch
    }
  } catch (error) {
    rethrowOracleFailure(error)
    const mismatch = verdict()
    if (mismatch.kind !== `pass`) return mismatch
    return (
      differs(
        checkpoint,
        `signed graph result comparison completed`,
        String(error),
        `completed`,
      ) ?? pass
    )
  }
  return (
    differs(`graph result receiving`, `every graph cut observed`, at, 7) ?? pass
  )
}

export {
  driveRunResult,
  runResultModel,
  checkRunResult,
  selectedHookRows,
  extractorNoPeerState,
  extractorRequirements,
  peerPairState,
  detachState,
  runResultRequirements,
  runResultState,
  smallFlushRequirements,
  smallCommandRequirements,
}
export type {
  HookHistory,
  HookDelta,
  HookCommand,
  Row,
  ResultReentry,
  RunResult,
  ResultRows,
}
