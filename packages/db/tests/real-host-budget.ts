/**
 * The budget of a real-host receiver: an oracle that Node already runs at its
 * full budget, run again against a real Chromium OPFS or Electron host. Every
 * unit launches real host work (a fresh browser context or Electron window, an
 * OPFS worker, SQLite WASM), so these receivers cost hours at a Node owner's
 * full state matrix and five bases per construction.
 *
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-22: each pull
 * request runs every real-host receiver with a small budget, and a nightly
 * workflow runs the full campaigns. A pull request runs one base per
 * constructed history; the nightly workflow sets
 * TANSTACK_DB_ORACLE_RUNS_MULTIPLIER=5, which restores the default five bases
 * (and runs five times the generated budget).
 *
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: the real-host
 * receivers may declare a reduced set of states and calibrations; some tests
 * are better than no tests, they just have to be fast. The Node owners keep
 * their full state matrices and calibrations. `withRealHost` applies that
 * reduction to a receiver's `oracleProperty` options, at pull-request size
 * only: under the nightly multiplier a receiver keeps its full matrix.
 *
 * The reduction is a covering design over the constructed histories. Each
 * construction is described by its dimensions: the segments of its name (the
 * shared grammars name a construction by its choices, `path: …, successor
 * keep, after the read none; tab 0 elected`) and the primitive leaves of the
 * history it builds. A greedy pairwise cover keeps constructions until every
 * value of every dimension, and every pair of values that occurs together,
 * appears in one kept construction. A dimension with more than
 * `maxDimensionValues` values (a unique required-state label, say) is not a
 * dimension. Every construction that a single calibration is bound to stays,
 * so each calibration law keeps its premise; a calibration repeated once per
 * construction keeps one instance. A dropped construction's states move to
 * `measured`, so a generated history may still enter them, and its reach is
 * still counted.
 */
import fc from 'fast-check'
import { oracleRuns } from './oracle-config'

export const fullRealHostBases = 5

export function realHostBases(): number {
  return Math.min(fullRealHostBases, oracleRuns(1))
}

/** What a real-host receiver passes to its registration wrapper. */
export type RealHostBudget = {
  readonly bases: number
  /** Whether the receiver runs a covering subset of its constructions. */
  readonly cover: boolean
}

export function realHostBudget(): RealHostBudget {
  const bases = realHostBases()
  return { bases, cover: bases < fullRealHostBases }
}

const maxDimensionValues = 12

type Construction = {
  name: string
  enters: ReadonlyArray<string>
  build: (generated: never) => unknown
}
type Calibration = {
  name: string
  history?: { constructed?: string }
}
type Histories = {
  arbitrary?: fc.Arbitrary<unknown>
  states?: ReadonlyArray<string | { name: string }>
  measured?: ReadonlyArray<string | { name: string }>
  constructed?: ReadonlyArray<Construction>
  bases?: number
}
type Options = {
  law?: { limits?: string }
  histories?: Histories
  calibrations?: ReadonlyArray<Calibration>
}

/**
 * A registration that applies a real-host receiver's budget to its
 * `oracleProperty` options: the bases, and at pull-request size the covering
 * subset of constructions and calibrations. Without a budget, as for every
 * Node owner, it registers the options unchanged. Call it as
 * `withRealHost(realHost, oracleProperty)({ ... })`, so the options keep
 * `oracleProperty`'s contextual types.
 */
export function withRealHost<
  TRegister extends (options: never, ...rest: Array<never>) => unknown,
>(realHost: RealHostBudget | undefined, register: TRegister): TRegister {
  if (!realHost) return register
  return ((options: Parameters<TRegister>[0]) =>
    register(budgeted(realHost, options))) as TRegister
}

function budgeted<TOptions>(
  realHost: RealHostBudget,
  options: TOptions,
): TOptions {
  const { histories, calibrations } = options as Options
  if (!histories) return options
  const budgeted = { ...histories, bases: realHost.bases }
  const constructed = histories.constructed
  if (!realHost.cover || !constructed || constructed.length < 3)
    return { ...options, histories: budgeted }

  // A calibration that names its own construction is one member of a family
  // repeated per construction: `required profile survives …: <state>`,
  // `a receiver cannot omit <state>`.
  const familyOf = (calibration: Calibration, bound: string) =>
    calibration.name.includes(bound)
      ? calibration.name.replace(bound, `<construction>`)
      : calibration.name
  const forced = new Set<string>()
  const families = new Map<string, Array<Calibration>>()
  for (const calibration of calibrations ?? []) {
    const bound = calibration.history?.constructed
    if (bound === undefined) continue
    const family = familyOf(calibration, bound)
    families.set(family, [...(families.get(family) ?? []), calibration])
  }
  for (const members of families.values())
    if (members.length === 1) forced.add(members[0]!.history!.constructed!)

  const kept = coveringNames(constructed, histories.arbitrary, forced)
  for (const members of families.values())
    if (
      members.length > 1 &&
      members.every((member) => !kept.has(member.history!.constructed!))
    )
      kept.add(members[0]!.history!.constructed!)

  const keptConstructions = constructed.filter(({ name }) => kept.has(name))
  const entered = new Set(keptConstructions.flatMap(({ enters }) => enters))
  const enteredByAny = new Set(constructed.flatMap(({ enters }) => enters))
  const stateName = (state: string | { name: string }) =>
    typeof state === `string` ? state : state.name
  const keepState = (state: string | { name: string }) =>
    entered.has(stateName(state)) || !enteredByAny.has(stateName(state))
  const states = histories.states?.filter(keepState)
  const dropped = histories.states?.filter((state) => !keepState(state)) ?? []

  const keptCalibrations = (calibrations ?? []).filter((calibration) => {
    const bound = calibration.history?.constructed
    if (bound === undefined) return true
    if (!kept.has(bound)) return false
    const members = families.get(familyOf(calibration, bound))!
    const first = members.find((member) =>
      kept.has(member.history!.constructed!),
    )
    return first === calibration
  })

  const law = (options as Options).law
  const keptCalibrationCount = keptCalibrations.length
  const note = `At pull-request size this real-host receiver runs ${keptConstructions.length} of its ${constructed.length} constructions, a pairwise cover of their choices, and ${keptCalibrationCount} of its ${(calibrations ?? []).length} calibrations (decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: real-host receivers may declare a reduced set of states and calibrations; they have to be fast). The nightly run and the Node owner run all of them.`
  return {
    ...options,
    ...(law
      ? { law: { ...law, limits: `${law.limits ?? ``} ${note}`.trim() } }
      : {}),
    histories: {
      ...budgeted,
      constructed: keptConstructions,
      ...(states ? { states } : {}),
      measured: [...(histories.measured ?? []), ...dropped],
    },
    ...(calibrations ? { calibrations: keptCalibrations } : {}),
  }
}

/** The dimensions of one construction: its name's segments and its history's primitive leaves. */
function dimensionsOf(
  construction: Construction,
  generated: unknown,
): Map<string, string> {
  const dimensions = new Map<string, string>()
  construction.name
    .split(/[:;,]/)
    .map((segment) => segment.trim())
    .forEach((segment, index) => dimensions.set(`name ${index}`, segment))
  let history: unknown
  try {
    history = construction.build(generated as never)
  } catch {
    return dimensions
  }
  const visit = (value: unknown, path: string, depth: number) => {
    if (value === null || typeof value !== `object`) {
      if (typeof value !== `function`) dimensions.set(path, String(value))
      return
    }
    if (depth >= 4 || Array.isArray(value)) return
    for (const [key, child] of Object.entries(value))
      visit(child, `${path}.${key}`, depth + 1)
  }
  visit(history, `history`, 0)
  return dimensions
}

/**
 * A greedy pairwise cover of the constructions, after the forced ones:
 * repeatedly keep the construction that covers the most uncovered values and
 * value pairs. Deterministic: ties keep the earlier construction.
 */
function coveringNames(
  constructed: ReadonlyArray<Construction>,
  arbitrary: fc.Arbitrary<unknown> | undefined,
  forced: ReadonlySet<string>,
): Set<string> {
  const generated = arbitrary
    ? fc.sample(arbitrary, { seed: 20261223, numRuns: 1 })[0]
    : undefined
  const described = constructed.map((construction) =>
    dimensionsOf(construction, generated),
  )
  const values = new Map<string, Set<string>>()
  for (const dimensions of described)
    for (const [dimension, value] of dimensions)
      values.set(dimension, (values.get(dimension) ?? new Set()).add(value))
  const dimensions = [...values]
    .filter(([, seen]) => seen.size >= 2 && seen.size <= maxDimensionValues)
    .map(([dimension]) => dimension)
  const covers = described.map((described) => {
    const singles = dimensions.map(
      (dimension) => `${dimension}=${described.get(dimension)}`,
    )
    const pairs: Array<string> = []
    for (let a = 0; a < singles.length; a++)
      for (let b = a + 1; b < singles.length; b++)
        pairs.push(`${singles[a]}&${singles[b]}`)
    return [...singles, ...pairs]
  })
  const uncovered = new Set(covers.flat())
  const kept = new Set<string>()
  const keep = (index: number) => {
    kept.add(constructed[index]!.name)
    for (const item of covers[index]!) uncovered.delete(item)
  }
  constructed.forEach(({ name }, index) => {
    if (forced.has(name)) keep(index)
  })
  while (uncovered.size > 0) {
    let best = -1
    let bestGain = 0
    covers.forEach((items, index) => {
      if (kept.has(constructed[index]!.name)) return
      const gain = items.filter((item) => uncovered.has(item)).length
      if (gain > bestGain) {
        best = index
        bestGain = gain
      }
    })
    if (best < 0) break
    keep(best)
  }
  return kept
}
