import { differs, pass, violation } from '../oracle-config.js'
import type { Observation } from '../oracle-config.js'

/**
 * Partial judgment, not a callback lifetime policy. A negative selected result
 * must cancel the same value/reference that positive output supplied. At each
 * whole graph drain, retained weights are nonnegative. Empty input leaves no
 * result. Independent source facts constrain current meanings and the result
 * multiplicity where ordinary weighted/grouped/limit rules determine it.
 *
 * A partial retirement may preserve or lawfully refresh survivors. We do not
 * predict which result function is allocated, or its exact allocation count,
 * including compressed duplicate input under DISTINCT. Known source support
 * still bounds every DISTINCT result. Exact allocation count remains unresolved
 * within that bound. This partial judgment still checks exact negative support,
 * known meanings, full removal/reentry and old snapshots remain checked.
 *
 * Each rejection names its obligation as the violation's difference. The
 * owners' calibrations require that reason, so a wrong answer cannot pass by
 * failing a neighboring obligation. The freedom it leaves open is measured as
 * reach states below, from actual production output, never authored traces.
 */
type Meaning = number | null
type Kind = `record` | `scalar` | `null` | `reference` | `id`
type Operator = `plain` | `distinct` | `selected-order`
type Rule = {
  checkpoint: string
  values: ReadonlyArray<Meaning>
  minimum: number
  maximum: number
  unchanged?: boolean
  distinct?: boolean
}
type CutObservation = {
  error: unknown
  deltas: Array<{ value: unknown; weight: number }>
  functions?: Array<{ reference: number; value?: unknown; error?: string }>
}
type Entry = { key: string; value: Meaning; reference?: number; weight: number }
const exactNumber = (value: number) =>
  Object.is(value, -0) ? `-0` : String(value)

function selectedValue(
  value: unknown,
  kind: Kind,
  field: `group` | `count`,
): Omit<Entry, `weight`> | undefined {
  if (kind === `null`)
    return value === null ? { key: `null`, value: null } : undefined
  if (kind === `scalar` || kind === `id`) {
    return typeof value === `number` && Number.isFinite(value)
      ? { key: `number:${exactNumber(value)}`, value }
      : undefined
  }
  if (value === null || typeof value !== `object`) return undefined
  const row = value as Record<string, unknown>
  const descriptor = Object.getOwnPropertyDescriptor(
    row,
    kind === `reference` ? field : `count`,
  )
  if (
    !descriptor ||
    !(`value` in descriptor) ||
    typeof descriptor.value !== `number` ||
    !Number.isFinite(descriptor.value)
  )
    return undefined
  const meaning = descriptor.value
  if (kind === `record`) {
    if (Object.keys(row).join(`|`) !== `count`) return undefined
    return { key: `record:${exactNumber(meaning)}`, value: meaning }
  }
  const reference = row.reference
  if (
    typeof reference !== `number` ||
    !Number.isInteger(reference) ||
    reference < 0
  )
    return undefined
  return {
    key: `function:${reference}:${exactNumber(meaning)}`,
    reference,
    value: meaning,
  }
}

/**
 * Reference numbers are alpha-names supplied by the observer, not expected
 * values. The ledger below only reconstructs observed signed output. Its
 * obligations (values/bounds/empty cuts) come from the independent model.
 * It checks after an entire cut, allowing same-cut cancellation in either order.
 */
export function checkSignedConservation(
  trace: ReadonlyArray<Observation>,
  rules: ReadonlyArray<Rule>,
  law: string,
  kind: Kind,
  field: `group` | `count` = `count`,
) {
  const observed = new Map<string, Entry>()
  const priorFunctions = new Map<number, Meaning>()
  const signature = () =>
    JSON.stringify(
      [...observed].map(([key, { weight }]) => [key, weight]).sort(),
    )
  for (const rule of rules) {
    const raw = trace.find(
      ({ checkpoint }) => checkpoint === rule.checkpoint,
    )?.value
    const cut = raw as CutObservation | undefined
    const before = signature()
    const reject = (reason: string) =>
      differs(
        rule.checkpoint,
        law,
        { reason, observation: raw, residual: [...observed.values()] },
        {
          error: null,
          permittedValues: rule.values,
          minimum: rule.minimum,
          maximum: rule.maximum,
          unchanged: rule.unchanged ?? false,
          exactRetirement: true,
        },
        // The reason is the difference text, so a calibration can require the
        // exact obligation that rejects its wrong answer.
        reason,
      )!
    if (!cut || cut.error !== null || !Array.isArray(cut.deltas))
      return reject(`missing or failed cut`)
    for (const delta of cut.deltas) {
      if (!Number.isInteger(delta.weight))
        return reject(`invalid signed multiplicity`)
      if (delta.weight === 0) continue
      const value = selectedValue(delta.value, kind, field)
      if (!value)
        return reject(`output left the fixture's selected value domain`)
      if (value.reference !== undefined) {
        const previous = priorFunctions.get(value.reference)
        if (
          priorFunctions.has(value.reference) &&
          !Object.is(previous, value.value)
        )
          return reject(`one old function changed its captured result`)
        priorFunctions.set(value.reference, value.value)
      }
      const weight = (observed.get(value.key)?.weight ?? 0) + delta.weight
      if (weight === 0) observed.delete(value.key)
      else observed.set(value.key, { ...value, weight })
    }
    if ([...observed.values()].some(({ weight }) => weight < 0))
      return reject(`unmatched exact retirement`)
    const total = [...observed.values()].reduce(
      (sum, { weight }) => sum + weight,
      0,
    )
    if (total < rule.minimum || total > rule.maximum)
      return reject(`wrong known result multiplicity`)
    if (
      rule.distinct &&
      [...observed.values()].some(({ weight }) => weight !== 1)
    )
      return reject(`repeated support for one DISTINCT selected value`)
    if (
      [...observed.values()].some(
        ({ value }) =>
          !rule.values.some((permitted) => Object.is(value, permitted)),
      )
    )
      return reject(`wrong current selected meaning`)
    if (rule.unchanged && signature() !== before)
      return reject(`hidden child-only dependency`)
    // These fixture functions close over an immutable numeric local. Recheck
    // every observed function, including retired and same-cut zero-net ones. This
    // does not make arbitrary application-authored live getters immutable.
    for (const [reference, value] of priorFunctions) {
      const current = cut.functions?.find(
        (item) => item.reference === reference,
      )
      if (
        !current ||
        current.error !== undefined ||
        !Object.is(current.value, value)
      )
        return reject(`prior function snapshot changed or was not observed`)
    }
  }
  return pass
}

/**
 * The partial judgment leaves two implementation choices open, and generated
 * histories must show it accepting each one. These reach states are read from
 * observed signed output alone. The model never predicts which one production
 * chooses, and a state credits nothing unless the history's own receiving
 * premise was reached.
 *
 * - Partial retirement removes one source occurrence. **Survivor preservation**
 *   retracts at most that occurrence's output and adds nothing. **Survivor
 *   refresh** retracts surviving output too, or supplies new output, in the
 *   same cut. The raw compiler refreshes survivors; an actual Effect over
 *   separate source keys preserves them.
 * - Compressed duplicate input under DISTINCT may allocate **one** selected
 *   function or **several**, within source support. The raw compiler receives
 *   one compressed occurrence; an actual Effect receives one per source key.
 */
export const survivorRefresh = `survivor refresh`
export const survivorPreservation = `survivor preservation`
export const distinctAllocationOne = `DISTINCT function allocation one`
export const distinctAllocationSeveral = `DISTINCT function allocation several`
export const conservationFreedomStates = [
  survivorRefresh,
  survivorPreservation,
  distinctAllocationOne,
  distinctAllocationSeveral,
] as const

function observedCut(trace: ReadonlyArray<Observation>, checkpoint: string) {
  const cut = trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    CutObservation | undefined
  return cut && cut.error === null && Array.isArray(cut.deltas)
    ? cut.deltas
    : undefined
}

export function conservationReach(
  trace: ReadonlyArray<Observation>,
  partialCut: string,
  allocationCut?: string,
): Array<string> {
  const declared = trace
    .filter(({ checkpoint }) => checkpoint === `reach`)
    .map(({ value }) => String(value))
  if (declared.length === 0) return declared
  const partial = observedCut(trace, partialCut)
  if (partial) {
    const retired = partial
      .filter(({ weight }) => weight < 0)
      .reduce((sum, { weight }) => sum - weight, 0)
    declared.push(
      partial.some(({ weight }) => weight > 0) || retired > 1
        ? survivorRefresh
        : survivorPreservation,
    )
  }
  const allocation =
    allocationCut === undefined ? undefined : observedCut(trace, allocationCut)
  if (allocation) {
    const functions = new Map<unknown, number>()
    for (const { value, weight } of allocation) {
      const reference = (value as { reference?: unknown } | null)?.reference
      functions.set(reference, (functions.get(reference) ?? 0) + weight)
    }
    const allocated = [...functions.values()].filter((net) => net > 0).length
    if (allocated > 0)
      declared.push(
        allocated === 1 ? distinctAllocationOne : distinctAllocationSeveral,
      )
  }
  return declared
}

export type GroupedProjectionHistory = {
  shape: `nested` | `conditional` | `array`
  depth: 1 | 2
  support: number
  first: number
  step: number
}
export const groupedProjectionState = ({
  shape,
  depth,
}: GroupedProjectionHistory) => `${shape}/QueryRef depth=${depth}`
export const groupedProjectionCuts = [
  `initial group`,
  `partial group support retirement`,
  `full group support retirement`,
  `group support restoration`,
  `selected group replacement`,
  `replacement group retirement`,
] as const
export const groupedProjectionLaw = `Grouped functional output conserves exact signed values: one current group has one selected result, balanced refresh may replace its reference, and full retirement leaves no result.`
export function groupedProjectionModel({
  first,
  step,
}: GroupedProjectionHistory): Array<Rule> {
  return [first, first, null, first, first + step, null].map(
    (value, index) => ({
      checkpoint: groupedProjectionCuts[index]!,
      values: value === null ? [] : [value],
      minimum: value === null ? 0 : 1,
      maximum: value === null ? 0 : 1,
    }),
  )
}
export function checkGroupedProjection(
  history: GroupedProjectionHistory,
  trace: ReadonlyArray<Observation>,
  rules: ReturnType<typeof groupedProjectionModel>,
) {
  const checked = checkSignedConservation(
    trace,
    rules,
    groupedProjectionLaw,
    `reference`,
    `group`,
  )
  if (checked.kind !== `pass`) return checked
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === `reach` && value === groupedProjectionState(history),
  )
    ? pass
    : violation(
        `grouped projection reach`,
        `The declared grouped source path did not run.`,
        groupedProjectionLaw,
      )
}

export type WeightedFacadeHistory = {
  operator: Operator
  kind: `record` | `scalar` | `null` | `reference`
  readsFacade: boolean
  having: boolean
  initial: number
  added: number
  removed: number
  support: number
}
export const weightedFacadeState = ({
  operator,
  kind,
  readsFacade,
  having,
}: WeightedFacadeHistory) =>
  `${operator}/${kind}/reads=${readsFacade}/having=${having}`
export const weightedFacadeCuts = [
  `initial`,
  `child growth`,
  `partial support retirement`,
  `same-key replacement`,
  `full support retirement`,
  `support restoration`,
  `child shrink`,
  `second support retirement`,
  `second support restoration`,
] as const
export const weightedFacadeLaw = `Weighted functional output retires exact prior values, preserves known multiplicity, adds no child-only dependency, empties on full retirement, and reads current truth at new entry; lawful survivor refresh remains permitted.`

// At fresh entries the callback's constant numeric meaning is known from source
// truth. Partial retirement may leave old/current meanings, including mixtures.
// Source support bounds DISTINCT cardinality without choosing allocation granularity.
export function weightedFacadeModel({
  operator,
  kind,
  readsFacade,
  having,
  initial,
  added,
  removed,
  support,
}: WeightedFacadeHistory) {
  const grown = readsFacade ? initial + added : initial
  const shrunk = readsFacade ? initial + added - removed : initial
  const visible = (count: Meaning) =>
    !having || count === null || count !== initial
  const asValue = (count: number): Meaning => (kind === `null` ? null : count)
  const counts: Array<ReadonlyArray<Meaning>> = [
    [asValue(initial)],
    [asValue(initial)],
    [asValue(initial), asValue(grown)],
    [asValue(grown + 1)],
    [],
    [asValue(grown)],
    [asValue(grown)],
    [],
    [asValue(shrunk)],
  ]
  const sourceWeights = [
    support,
    support,
    support - 1,
    support - 1,
    0,
    support,
    support,
    0,
    support,
  ]
  return {
    facade: { same: true, valid: true, ready: true, count: initial + added },
    rules: counts.map((candidates, index): Rule => {
      const permitted = candidates
        .filter(visible)
        .filter(
          (value, at, all) =>
            all.findIndex((other) => Object.is(value, other)) === at,
        )
      const canReject = candidates.some((count) => !visible(count))
      const weight = sourceWeights[index]!
      const nonempty = permitted.length > 0 && weight > 0
      const ordinaryMaximum =
        operator === `plain`
          ? weight
          : operator === `selected-order`
            ? 1
            : kind === `reference`
              ? weight
              : Math.min(weight, permitted.length)
      return {
        checkpoint: weightedFacadeCuts[index]!,
        values: permitted,
        minimum: !nonempty || canReject ? 0 : operator === `plain` ? weight : 1,
        maximum: !nonempty ? 0 : ordinaryMaximum,
        unchanged: index === 1 || index === 6,
        distinct: operator === `distinct`,
      }
    }),
  }
}
export function checkWeightedFacade(
  history: WeightedFacadeHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof weightedFacadeModel>,
) {
  const premise = trace.find(
    ({ checkpoint }) => checkpoint === `changed weighted facade`,
  )?.value
  const mismatch = differs(
    `changed weighted facade`,
    weightedFacadeLaw,
    premise,
    model.facade,
  )
  if (mismatch) return mismatch
  const checked = checkSignedConservation(
    trace,
    model.rules,
    weightedFacadeLaw,
    history.kind,
  )
  if (checked.kind !== `pass`) return checked
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === `reach` && value === weightedFacadeState(history),
  )
    ? pass
    : violation(
        `weighted facade reach`,
        `The changed public facade did not reach this input path.`,
        weightedFacadeLaw,
      )
}

export type PredicateIntervalHistory = {
  mode: `where` | `having` | `grouped having`
  operator: `plain` | `distinct` | `ordered`
  initialVisible: boolean
  support: number
  initial: number
  added: number
}
export const predicateIntervalState = ({
  mode,
  operator,
  initialVisible,
}: PredicateIntervalHistory) =>
  `${mode}/${operator}/initial-visible=${initialVisible}`
export const predicateIntervalCuts = [
  `initial predicate`,
  `predicate child growth`,
  `predicate partial retirement`,
  `predicate full retirement`,
  `predicate reentry`,
  `predicate child shrink`,
  `predicate second retirement`,
  `predicate second reentry`,
] as const
export const predicateIntervalLaw = `Functional predicates conserve exact selected support: no negative may retire absent output, child-only writes add no dependency, full retirement is empty, and fresh entry judges current truth; surviving decisions may lawfully refresh.`
export function predicateIntervalModel({
  mode,
  operator,
  initialVisible,
  support,
  initial,
  added,
}: PredicateIntervalHistory) {
  const amount = mode === `grouped having` || operator !== `plain` ? 1 : support
  const remaining =
    mode === `grouped having` || operator !== `plain` ? 1 : support - 1
  const amounts = [
    initialVisible ? amount : 0,
    initialVisible ? amount : 0,
    undefined,
    0,
    initialVisible ? 0 : amount,
    initialVisible ? 0 : amount,
    0,
    initialVisible ? amount : 0,
  ]
  return {
    facade: { same: true, valid: true, ready: true, count: initial + added },
    rules: amounts.map((amountAtCut, index): Rule => ({
      checkpoint: predicateIntervalCuts[index]!,
      values: [1],
      minimum: amountAtCut ?? 0,
      maximum: amountAtCut ?? remaining,
      unchanged: index === 1 || index === 5,
      distinct: operator === `distinct`,
    })),
  }
}
export function checkPredicateInterval(
  history: PredicateIntervalHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof predicateIntervalModel>,
) {
  const premise = trace.find(
    ({ checkpoint }) => checkpoint === `predicate changed facade`,
  )?.value
  const mismatch = differs(
    `predicate changed facade`,
    predicateIntervalLaw,
    premise,
    model.facade,
  )
  if (mismatch) return mismatch
  const checked = checkSignedConservation(
    trace,
    model.rules,
    predicateIntervalLaw,
    `id`,
  )
  if (checked.kind !== `pass`) return checked
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === `reach` && value === predicateIntervalState(history),
  )
    ? pass
    : violation(
        `predicate interval reach`,
        `The changed public facade did not reach its predicate path.`,
        predicateIntervalLaw,
      )
}
