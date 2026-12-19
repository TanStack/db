/**
 * A released exact Query may keep its authored baseline.
 * Reacquisition projects it under Infinity staleTime/gcTime (Query guide1219–
 * 1224). A fresh exact acquisition instead owes a provider read. Neither fact
 * proves a complete window. The independent prefix judgment therefore retains
 * current rows outside each demonstrably older cached exact-demand extent.
 *
 * The reference source is model-only: current authored backend rows, with older
 * exact cached extents substituted, then active baseline values projected.
 * It is not a claim about production's internal source/freshness state.
 * The cached-extent argument uses this fixture’s complete cursor+offset key
 * identity, including for offset transport. Valid custom endpoint keys that
 * omit unused cursor hints remain outside that argument. Refresh cuts always
 * retain the independent complete backend window/prefix judgment.
 */
import { rejectAt } from '../../db/tests/query/ordered-comparison-oracle.js'
import type { LoadSubsetOptions } from '@tanstack/db'
import type {
  Command,
  Item,
  Run,
  Scenario,
} from './refetch-ordered-prefix-driver-oracle'

type Expression = {
  type?: string
  name?: string
  args?: Array<Expression>
  path?: Array<string>
  value?: unknown
}
type Baseline = {
  options: LoadSubsetOptions
  snapshot: Array<Item>
  rows: Array<Item>
  encoding: Scenario['encoding']
  stale: boolean
  applied: boolean
}
type RequiredRead = { key: string; leaseId?: number; reason: string }
type AcquisitionLease = {
  exactDemand: string
  baseline: string
  provisionalFullChoice: boolean
}
const copy = (rows: Iterable<Item>): Array<Item> =>
  [...rows].map((row) => ({ ...row }))
const equal = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

// This interpreter uses only the authored numeric/string request grammar.
// It imports no production IR evaluator, comparator, cursor or demand key.
function value(e: Expression | undefined, row: Item): unknown {
  if (e === undefined) return true
  if (e.type === 'val') return e.value
  if (e.type === 'ref') {
    let result: unknown = row
    for (const key of e.path ?? [])
      result = (result as Record<string, unknown>)[key]
    return result
  }
  const args = (e.args ?? []).map((arg) => value(arg, row))
  switch (e.name) {
    case 'eq':
      return args[0] === args[1]
    case 'lt':
      return (args[0] as number) < (args[1] as number)
    case 'lte':
      return (args[0] as number) <= (args[1] as number)
    case 'gt':
      return (args[0] as number) > (args[1] as number)
    case 'gte':
      return (args[0] as number) >= (args[1] as number)
    case 'and':
      return args.every((arg) => arg === true)
    case 'or':
      return args.some((arg) => arg === true)
    case 'not':
      return !args[0]
    case 'isUndefined':
      return args[0] === undefined
    default:
      throw new Error(`Unmodeled request expression ${e.name ?? e.type}`)
  }
}
function canonical(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonical)
  if (input && typeof input === 'object') {
    return Object.fromEntries(
      Object.entries(input)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    )
  }
  return input
}
function demandKey(options: LoadSubsetOptions): string {
  return JSON.stringify(
    canonical({
      where: options.where,
      orderBy: options.orderBy,
      limit: options.limit,
      offset: options.offset ?? 0,
      cursor: options.cursor,
    }),
  )
}
function compare(a: Item, b: Item, options: LoadSubsetOptions): number {
  for (const term of options.orderBy ?? []) {
    const left = value(term.expression as Expression, a)
    const right = value(term.expression as Expression, b)
    let c = 0
    if (left == null || right == null)
      c = left == null && right == null ? 0 : left == null ? -1 : 1
    else if (typeof left === 'number' && typeof right === 'number')
      c = Math.sign(left - right)
    else if (typeof left === 'string' && typeof right === 'string') {
      const opts = term.compareOptions
      c =
        opts.stringSort === 'lexical'
          ? left < right
            ? -1
            : left > right
              ? 1
              : 0
          : opts.stringSort === 'custom'
            ? opts.compare(left, right)
            : new Intl.Collator(
                'locale' in opts ? opts.locale : undefined,
                'localeOptions' in opts ? opts.localeOptions : undefined,
              ).compare(left, right)
    } else throw new Error('Unmodeled mixed request domain')
    if (left == null || right == null) {
      if (term.compareOptions.nulls !== 'first') c = -c
    } else if (term.compareOptions.direction === 'desc') c = -c
    if (c) return c
  }
  return 0
}
function matching(
  snapshot: Array<Item>,
  options: LoadSubsetOptions,
  encoding: Scenario['encoding'],
): Array<Item> {
  const rows = snapshot.filter(
    (row) =>
      value(options.where as Expression | undefined, row) === true &&
      (encoding !== 'cursor' ||
        !options.cursor ||
        value(options.cursor.whereFrom as Expression, row) === true),
  )
  if (options.orderBy?.length) rows.sort((a, b) => compare(a, b, options))
  return rows
}
function answer(
  snapshot: Array<Item>,
  options: LoadSubsetOptions,
  encoding: Scenario['encoding'],
): Array<Item> {
  const offset =
    encoding === 'ignore' || (encoding === 'cursor' && options.cursor)
      ? 0
      : (options.offset ?? 0)
  return copy(
    matching(snapshot, options, encoding).slice(
      offset,
      options.limit === undefined ? undefined : offset + options.limit,
    ),
  )
}

export class CacheAccount {
  readonly baselines = new Map<string, Baseline>()
  readonly acquisitions = new Map<number, AcquisitionLease>()
  readonly projected = new Map<number, Item>()
  readonly events: Array<unknown> = []
  private required: Array<RequiredRead> = []
  private nextLease = 0
  private currentBackendCut = true
  constructor(readonly scenario: Scenario) {}

  private activeBaselines(): Set<string> {
    return new Set(
      [...this.acquisitions.values()].map((lease) => lease.baseline),
    )
  }

  private reconcile(): void {
    const owed = new Map<number, Item>()
    for (const k of this.activeBaselines())
      for (const row of this.baselines.get(k)?.rows ?? []) owed.set(row.id, row)
    for (const id of this.projected.keys())
      if (!owed.has(id)) this.projected.delete(id)
    for (const [id, row] of owed)
      if (!this.projected.has(id)) this.projected.set(id, { ...row })
  }

  acquire(options: LoadSubsetOptions): void {
    const id = this.nextLease++
    const exact = demandKey(options)
    // A retained logical demand keeps its serving Query until final release,
    // including while a newer full-source response awaits application.
    const retained = !options.refetch
      ? [...this.acquisitions.values()].find(
          (lease) => lease.exactDemand === exact,
        )
      : undefined
    // ARCHITECTURE External boundaries/Query-db ownership: only a static
    // ordinary acquisition may use an active full baseline after application.
    // Until then it may wait for that baseline or establish its own exact one;
    // the public comparison still requires the selected baseline to apply.
    const full =
      !this.scenario.functionKey && !options.refetch
        ? [...this.activeBaselines()].find((candidate) => {
            const d = this.baselines.get(candidate)
            const o = d?.options
            return (
              d &&
              o &&
              o.where === undefined &&
              o.orderBy === undefined &&
              o.limit === undefined &&
              o.cursor === undefined &&
              (o.offset ?? 0) === 0
            )
          })
        : undefined
    const k = retained?.baseline ?? full ?? exact
    this.acquisitions.set(id, {
      exactDemand: exact,
      baseline: k,
      provisionalFullChoice:
        retained?.provisionalFullChoice ??
        (full !== undefined && full !== exact),
    })
    const demand = this.baselines.get(k)
    if (options.refetch || !demand || demand.stale)
      this.required.push({
        key: k,
        leaseId: id,
        reason: options.refetch
          ? 'refetch:true'
          : demand
            ? 'invalidated cache'
            : 'cache miss',
      })
    this.events.push({
      type: 'acquire',
      lease: id,
      key: k,
      exactDemand: exact,
      coveredByAppliedFullSource:
        retained === undefined &&
        full !== undefined &&
        this.baselines.get(full)?.applied === true,
      eligiblePendingFullSource:
        retained === undefined &&
        full !== undefined &&
        this.baselines.get(full)?.applied !== true,
      retainedFullBinding:
        retained !== undefined && retained.baseline !== exact,
      cached: !!demand,
      refetch: options.refetch === true,
    })
    this.reconcile()
    options.signal?.addEventListener(
      'abort',
      () => {
        this.acquisitions.delete(id)
        this.required = this.required.filter((r) => r.leaseId !== id)
        this.events.push({ type: 'release', lease: id, key: k })
        this.reconcile()
      },
      { once: true },
    )
  }

  // The driver records the authored backend before invoking its response
  // interpreter. Actual returned rows are intentionally absent here.
  read(
    options: LoadSubsetOptions,
    backend: ReadonlyMap<number, Item>,
    encoding: Scenario['encoding'],
  ): void {
    const k = demandKey(options)
    const snapshot = copy(backend.values())
    const rows = answer(snapshot, options, encoding)
    // Ordinary new demand may select its own exact Query even when a full
    // baseline could serve it. Provider invocation resolves that allowed
    // choice; it never rewrites a previously established full-serving pin.
    for (const lease of this.acquisitions.values()) {
      if (lease.exactDemand === k && lease.provisionalFullChoice) {
        lease.baseline = k
        lease.provisionalFullChoice = false
      }
    }
    this.baselines.set(k, {
      options,
      snapshot,
      rows,
      encoding,
      stale: false,
      applied: false,
    })
    this.required = this.required.filter((r) => r.key !== k)
    this.reconcile()
    if (this.activeBaselines().has(k))
      for (const row of rows) this.projected.set(row.id, { ...row })
    this.events.push({ type: 'read', key: k, expectedRows: copy(rows) })
  }

  // An external fixture event, after awaited preload/source action and its
  // existing graph settle, establishes application in this complete synchronous
  // provider grammar. A held optimistic transaction supplies no such event.
  // This marker uses no actual source row or Query status to form an answer.
  appliedSourceCheckpoint(held: boolean, checkpoint: string): void {
    if (held) return
    for (const d of this.baselines.values()) d.applied = true
    for (const lease of this.acquisitions.values())
      lease.provisionalFullChoice = false
    this.events.push({ type: 'applied source checkpoint', checkpoint })
  }

  before(command: Command): void {
    if (
      command.type === 'flip' ||
      command.type === 'upsert' ||
      command.type === 'delete' ||
      command.type === 'label'
    )
      this.currentBackendCut = false
    if (
      command.type === 'refetch' ||
      command.type === 'invalidate' ||
      command.type === 'shared-refetch'
    )
      this.currentBackendCut = true
    if (command.type === 'invalidate')
      for (const demand of this.baselines.values()) demand.stale = true
    if (
      command.type === 'refetch' ||
      command.type === 'invalidate' ||
      command.type === 'shared-refetch'
    )
      for (const k of this.activeBaselines())
        this.required.push({ key: k, reason: command.type })
  }

  // The extent is exactly the answered request interval in its authored
  // snapshot. It cannot excuse a fresh gap between unrelated pages.
  private inside(row: Item, demand: Baseline): boolean {
    const { options, encoding, snapshot, rows } = demand
    if (value(options.where as Expression | undefined, row) !== true)
      return false
    if (
      encoding === 'cursor' &&
      options.cursor &&
      value(options.cursor.whereFrom as Expression, row) !== true
    )
      return false
    const offset =
      encoding === 'cursor' && options.cursor ? 0 : (options.offset ?? 0)
    const preceding = matching(snapshot, options, encoding)[offset - 1]
    if (preceding && compare(row, preceding, options) <= 0) return false
    return (
      options.limit === undefined ||
      rows.length < options.limit ||
      (rows.length > 0 && compare(row, rows.at(-1)!, options) <= 0)
    )
  }

  reference(backend: ReadonlyMap<number, Item>): {
    rows: Map<number, Item>
    stale: number
  } {
    const rows = new Map(copy(backend.values()).map((row) => [row.id, row]))
    let stale = 0
    for (const k of this.activeBaselines()) {
      const d = this.baselines.get(k)
      if (
        !d ||
        equal(d.rows, answer(copy(backend.values()), d.options, d.encoding))
      )
        continue
      stale++
      for (const [id, row] of rows) if (this.inside(row, d)) rows.delete(id)
    }
    for (const [id, row] of this.projected) rows.set(id, { ...row })
    return { rows, stale }
  }

  checkSource(run: Run, checkpoint: string): void {
    const active = this.activeBaselines()
    const missing = this.required.filter((r) => active.has(r.key))
    if (missing.length)
      rejectAt(
        `cache required read ${checkpoint}`,
        new Error(
          `cache required read ${checkpoint}: ${JSON.stringify(missing)}`,
        ),
        `exact-demand revalidation`,
      )
    const unapplied = [...active].filter((k) => !this.baselines.get(k)?.applied)
    if (unapplied.length)
      rejectAt(
        `baseline application ${checkpoint}`,
        new Error(
          `baseline application ${checkpoint}: serving baselines have not applied ${JSON.stringify(unapplied)}`,
        ),
        `applied settlement`,
      )
    const actual = run.loadedRows()
    for (const [id, row] of this.projected)
      if (!equal(actual.get(id), row))
        rejectAt(
          `cached source fidelity ${checkpoint}`,
          new Error(
            `cached source fidelity ${checkpoint}: owed ${JSON.stringify(row)}, got ${JSON.stringify(actual.get(id))}`,
          ),
          `cached source fidelity`,
        )
    const unowned = [...actual.keys()].filter((id) => !this.projected.has(id))
    if (unowned.length)
      rejectAt(
        `cached source absence ${checkpoint}`,
        new Error(
          `cached source absence ${checkpoint}: unowned source keys ${JSON.stringify(unowned)}`,
        ),
        `cached source fidelity`,
      )
  }

  check(run: Run, checkpoint: string): void {
    this.checkSource(run, checkpoint)
    const actual = run.loadedRows()
    // Refresh cuts retain the original full-backend judgment independently
    // of each exact page's currentness or cached interval explanation.
    const rows = this.currentBackendCut
      ? new Map(copy(run.backend.values()).map((row) => [row.id, row]))
      : this.reference(run.backend).rows
    const compareAuthored = (a: Item, b: Item): number =>
      (this.scenario.orderKey === 'rank'
        ? b.rank - a.rank
        : b.label.localeCompare(a.label)) ||
      (this.scenario.terms === 2 ? a.id - b.id : 0)
    const ordered = [...rows.values()].sort(compareAuthored)
    const window = ordered
      .filter((row) => run.markers.has(row.id))
      .slice(this.scenario.offset, this.scenario.offset + this.scenario.limit)
    const ids = window.map((row) => row.id)
    if (!equal(run.windowIds(), ids))
      rejectAt(
        `ordered cache window ${checkpoint}`,
        new Error(
          `ordered cache window ${checkpoint}: ${JSON.stringify(run.windowIds())}; expected ${JSON.stringify(ids)}`,
        ),
        `ordered window`,
      )
    // The minimum prefix follows the complete authored order through the
    // window end. Any larger acquired leading tie is owed by checkSource.
    const end = window.at(-1)
    const prefix =
      window.length < this.scenario.limit || !end
        ? ordered
        : ordered.filter((row) => compareAuthored(row, end) <= 0)
    for (const row of prefix)
      if (!equal(actual.get(row.id), row))
        rejectAt(
          `source cache prefix ${checkpoint}`,
          new Error(
            `source cache prefix ${checkpoint}: owed ${JSON.stringify(row)}, got ${JSON.stringify(actual.get(row.id))}`,
          ),
          `source prefix`,
        )
  }
}
