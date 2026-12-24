/**
 * This oracle owns the run-budget report, checked on the lines that
 * `node scripts/check-oracle-run-counts.mjs --format=text` prints for a branch
 * against its merge-base. It owns `scripts/check-oracle-run-counts.mjs` and
 * `scripts/lint-load-failure.mjs`.
 *
 * ```ts
 * pnpm lint:run-budgets // → reports each tracked run budget that the branch lowered, with its base and head values
 *                       // → reports a budget as removed, when its key is in no tracked oracle file at head
 *                       // → no report, for a budget moved into a test module that an oracle file imports or into another tracked oracle file
 *                       // → no report, when a literal id becomes `oracleCellId(id, ...)` or a fixed seed changes between its object and declared forms
 * ```
 *
 * Law (L5): every run budget that an oracle property uses is tracked by
 * scripts/check-oracle-run-counts.mjs, wherever it is written. A budget is the
 * numRuns of a fixed-seed campaign, or the run count of a registered property,
 * whether the property passes it to `oraclePropertyOptions` or declares it as
 * `oracleProperty({ id, histories: { runs } })`; a fixed seed in that
 * definition's `fixedSeeds` runs `runs` histories. A definition registered
 * once per cell of a table writes its id as `oracleCellId(id, ...cells)`:
 * that call site's one budget is the budget of property `id`, so an edit
 * that turns a literal id into a cell id keeps the budget it had. A fixed seed is written as
 * an object, `{ seed, numRuns }`, or declared, `oracleFixedSeed(seed, {
 * numRuns })`, and an edit may change one form into the other.
 * When the branch lowers a budget, or removes it from every tracked oracle
 * file, the script reports it, so the change is visible to the reviewer.
 *
 * A budget belongs to the oracle file that uses it: its own campaigns, and the
 * campaigns and constants in the test modules that it imports or re-exports.
 * Moving a budget between those places keeps it tracked. So does moving it to
 * another tracked oracle file. A budget is removed when its key is in no
 * tracked oracle file at head: it was deleted, or moved into an ordinary test
 * file that no oracle file imports.
 *
 * Authority: AGENTS.md "Lint feedback while you work" names a lowered budget
 * as a shortcut that the oracle pass hides, and the run-count script is the
 * tripwire for it. docs/contributing/oracle-rubric.md ORC-007 requires the same
 * property, generators, and budget in each campaign. The removal rule is the
 * maintainer's decision of 2026-10-27: a key present in a tracked oracle file
 * at base and in no tracked oracle file at head is reported as removed, and a
 * move into an imported support module is not a removal. The script's header
 * states the key and value forms that it reads.
 *
 * Limits. The grammar builds one oracle file, up to two support modules, an
 * ordinary test file, and a second oracle file, with at most three budgets. A
 * key is unique to its budget, except that a fixed seed can be shared with an
 * unrelated campaign in the second oracle file. Then the removal law treats
 * the seed as still present, and the model follows it. Star re-exports are not
 * generated. A JavaScript module may hold JSX, and then each TypeScript
 * module holds an angle-bracket cast. A count may be wrapped in oracleRuns,
 * except in `oracleProperty`, whose framework scales `runs` itself. An
 * `oracleProperty` call is generated with inline `histories`; a `histories` object held in a constant, and an id
 * built by a template with expressions, are not. A cell id has one cell, a
 * loop variable, and is not generated for a definition keyed by a fixed seed. The model judges the
 * reported budget, its base value, and its head value or removal; it does not
 * predict the wording of a line.
 *
 * Structure:
 *   1. The grammar draws budgets: their form, the places their count and key
 *      are written, where the campaign is at base, and where it is at head.
 *   2. The model predicts the lowered and removed budgets from those draws.
 *   3. The driver writes both versions into a temporary git repository and runs
 *      the script's command-line report there, with a copy of the script under
 *      test. A crashed script is a failure, not an empty report.
 *   4. The comparison checks that the report equals the prediction.
 */
import { execFile } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import fc from 'fast-check'
import { afterAll, beforeAll, expect } from 'vitest'
import {
  differs,
  isOracleDeterminismUnit,
  oracleProperty,
  oracleReplayRequested,
  pass,
} from '../packages/db/tests/oracle-config.js'

const PROPERTY = `scripts.run-budget`
const FIXED_SEED = 2234
const BASE_RUNS = 20
const repoRoot = fileURLToPath(new URL(`../`, import.meta.url))
const OTHER_ORACLE = `tests/other-oracle.test.ts`
const ORDINARY = `tests/ordinary.test.ts`
// A base oracle file above the default 1 MiB child-process buffer. Reading it
// at the base commit must not be mistaken for a missing file.
const LARGE_PADDING = 1_100_000

// -- 1. Grammar ---------------------------------------------------------------
//
// A property budget is written through `oraclePropertyOptions` or as an
// `oracleProperty` definition, and a property budget may migrate from the
// first form at base to the second at head, as a port onto the framework does.
// A fixed-seed campaign writes its seed in an object or declares it with
// `oracleFixedSeed`, at base and at head independently, as the move onto
// declared seeds does. A budget's count is written inline, in support module A, or in A and passed
// on by support module B's re-export. Its key is inline or imported from A. A
// change edits the count where it is defined, or writes a literal at the call.
// The campaign itself is in the oracle file or in A at base (`callAt`). At
// head it stays, moves between the oracle file and A, moves to the ordinary
// file or the second oracle file, or is deleted (`fate`). The oracle file and
// A are `.ts` or `.js`; an import names A with or without the `.js` suffix.

const budgetSkeleton = fc.record({
  form: fc.constantFrom(`property`, `framework`, `seed`),
  migrates: fc.boolean(),
  source: fc.constantFrom(`inline`, `imported`, `reexported`),
  keySource: fc.constantFrom(`inline`, `imported`),
  wrapped: fc.boolean(),
  base: fc.nat({ max: 398 }).map((n) => n + 2),
  // Lowering, and editing the definition, are the cases that the law is about,
  // so the grammar draws them more often.
  change: fc.oneof(
    { weight: 3, arbitrary: fc.constant(`lower`) },
    { weight: 1, arbitrary: fc.constant(`raise`) },
    { weight: 1, arbitrary: fc.constant(`keep`) },
  ),
  delta: fc.nat({ max: 50 }).map((n) => n + 1),
  editAt: fc.oneof(
    { weight: 3, arbitrary: fc.constant(`definition`) },
    { weight: 1, arbitrary: fc.constant(`call`) },
  ),
  callAt: fc.oneof(
    { weight: 2, arbitrary: fc.constant(`oracle`) },
    { weight: 1, arbitrary: fc.constant(`support`) },
  ),
  fate: fc.oneof(
    { weight: 4, arbitrary: fc.constant(`stay`) },
    { weight: 1, arbitrary: fc.constant(`swap`) },
    { weight: 2, arbitrary: fc.constant(`remove`) },
    { weight: 2, arbitrary: fc.constant(`ordinary`) },
    { weight: 2, arbitrary: fc.constant(`other-oracle`) },
  ),
  sharedSeed: fc.boolean(),
  // Whether a fixed seed is declared with oracleFixedSeed at base and at head.
  declaredAtBase: fc.boolean(),
  declaredAtHead: fc.boolean(),
  // Whether a framework definition registers once per cell, its id written
  // `oracleCellId(id, cell)`, at base and at head.
  cellAtBase: fc.boolean(),
  cellAtHead: fc.boolean(),
})

const fileForms = fc.record({
  oracleExtension: fc.oneof(
    { weight: 2, arbitrary: fc.constant(`ts`) },
    { weight: 1, arbitrary: fc.constant(`js`) },
  ),
  supportExtension: fc.oneof(
    { weight: 2, arbitrary: fc.constant(`ts`) },
    { weight: 1, arbitrary: fc.constant(`js`) },
  ),
  jsSpecifier: fc.boolean(),
  // Whether each JavaScript module holds JSX, which a JavaScript file may.
  jsx: fc.boolean(),
  large: fc.oneof(
    { weight: 2, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  // The second oracle file exists at base, or is new and untracked at head.
  otherNew: fc.boolean(),
})

/** Feature gates: which count sources a campaign may draw. */
const ALL = [`inline`, `imported`, `reexported`]

function programArbitrary(sources, supportOnly = false) {
  return fc
    .record({
      budgets: fc.array(budgetSkeleton, { minLength: 1, maxLength: 3 }),
      files: fileForms,
    })
    .map(({ budgets, files }) => ({
      files: resolveFiles(files),
      budgets: budgets.map((budget, index) =>
        resolveBudget(
          supportOnly ? supportOnlyBudget(budget) : budget,
          index,
          sources,
          files,
        ),
      ),
    }))
}

/**
 * A budget whose only edit lives in a support module: its count is imported
 * or re-exported, its campaign stays in the oracle file, and the edit is at
 * the count's definition, so the oracle file stays the same.
 */
function supportOnlyBudget(skeleton) {
  return {
    ...skeleton,
    source: skeleton.source === `inline` ? `reexported` : skeleton.source,
    editAt: `definition`,
    callAt: `oracle`,
    fate: `stay`,
  }
}

function resolveFiles(files) {
  return {
    ...files,
    oracle: `tests/case-oracle.test.${files.oracleExtension}`,
    support: `tests/support-a.${files.supportExtension}`,
    reexport: `tests/support-b.ts`,
  }
}

/**
 * A budget with its index, its values before and after the change, and the
 * places the grammar drew, restricted to the allowed count sources.
 */
function resolveBudget(skeleton, index, sources, files) {
  const source = sources.includes(skeleton.source) ? skeleton.source : `inline`
  const headValue =
    skeleton.change === `lower`
      ? Math.max(1, skeleton.base - skeleton.delta)
      : skeleton.change === `raise`
        ? skeleton.base + skeleton.delta
        : skeleton.base
  return {
    index,
    form: skeleton.form,
    // A property budget written through `oraclePropertyOptions`, or a
    // fixed-seed campaign, at base that is an `oracleProperty` definition at
    // head: the property's `runs`, or a seed in its `fixedSeeds`.
    migrates: skeleton.form !== `framework` && skeleton.migrates,
    source,
    keySource: skeleton.keySource,
    wrapped: skeleton.form !== `framework` && skeleton.wrapped,
    declaredAtBase: skeleton.form === `seed` && skeleton.declaredAtBase,
    declaredAtHead: skeleton.form === `seed` && skeleton.declaredAtHead,
    // A cell id is written only where the budget is a framework definition
    // keyed by its id: always for that form, and at head for a property
    // budget that migrates onto the framework.
    cellAtBase: skeleton.form === `framework` && skeleton.cellAtBase,
    cellAtHead:
      (skeleton.form === `framework` ||
        (skeleton.form === `property` && skeleton.migrates)) &&
      skeleton.cellAtHead,
    before: skeleton.base,
    after: headValue,
    changed: headValue !== skeleton.base,
    // An inline count is always written at the call, so it changes there.
    // An imported count changes at its definition, or as a literal at the call.
    changedAt: source === `inline` ? `call` : skeleton.editAt,
    callAt: skeleton.callAt,
    fate: skeleton.fate,
    // A shared seed is an unrelated campaign in the second oracle file, at
    // base and at head. The budget's own campaign never moves there, and the
    // file is not new: a campaign that appears with the key at head is a move.
    sharedSeed:
      skeleton.form === `seed` &&
      skeleton.sharedSeed &&
      skeleton.fate !== `other-oracle` &&
      !files.otherNew,
    key:
      skeleton.form !== `seed`
        ? `property budget.${skeleton.keySource === `imported` ? `q` : `p`}${index}`
        : `fixed seed ${1000 + index}`,
  }
}

// -- 2. Model -----------------------------------------------------------------
//
// The model reads the draws, not the files. Every budget starts in the oracle
// file's scope: its campaign is in the oracle file or in a module that the
// oracle file imports. A budget that is deleted, or moved into the ordinary
// file, leaves every tracked oracle file, so it is reported as removed, unless
// its fixed seed is still written in the second oracle file. A budget that
// stays, moves between the oracle file and its support module, or moves to the
// second oracle file is still tracked, and it is reported when its count went
// down. Each line names the oracle file that used the budget at base.

/** The reported budgets, as sorted `file|key|before|after-or-removed` strings. */
function predictReport(program) {
  const lines = []
  for (const budget of program.budgets) {
    const leaves = budget.fate === `remove` || budget.fate === `ordinary`
    if (leaves) {
      if (!budget.sharedSeed) {
        lines.push(
          `${program.files.oracle}|${budget.key}|${budget.before}|removed`,
        )
      }
    } else if (budget.after < budget.before) {
      lines.push(
        `${program.files.oracle}|${budget.key}|${budget.before}|${budget.after}`,
      )
    }
  }
  return lines.sort()
}

// -- 3. Driver ----------------------------------------------------------------
//
// The driver renders every file at base and at head, commits the base files,
// and writes the head files into the working tree, as an edit leaves them. A
// second oracle file that is new at head stays untracked. It runs the script's
// command-line report with a copy of the script under test, and reads the
// report lines back into the model's form.

/** Where a budget's campaign is at a revision, or undefined when it is gone. */
function campaignFile(program, budget, revision) {
  const { files } = program
  const atBase = budget.callAt === `oracle` ? files.oracle : files.support
  if (revision === `base`) return atBase
  switch (budget.fate) {
    case `stay`:
      return atBase
    case `swap`:
      return atBase === files.oracle ? files.support : files.oracle
    case `ordinary`:
      return ORDINARY
    case `other-oracle`:
      return OTHER_ORACLE
    default:
      return undefined
  }
}

/** A module's source text, collected as imports, then body lines. */
class ModuleText {
  #imports = new Map()
  #lines = []

  import(specifier, name) {
    if (!this.#imports.has(specifier)) this.#imports.set(specifier, new Set())
    this.#imports.get(specifier).add(name)
  }

  line(text) {
    this.#lines.push(text)
  }

  render(padding = 0) {
    const imports = [...this.#imports].map(
      ([specifier, names]) =>
        `import { ${[...names].join(`, `)} } from '${specifier}'`,
    )
    const pad = padding > 0 ? [`// ${`x`.repeat(padding)}`] : []
    return `${[...imports, ...this.#lines, ...pad].join(`\n`)}\n`
  }
}

/** The base or head text of every file in a program. */
function renderFiles(program, revision) {
  const { files } = program
  const isHead = revision === `head`
  const supportSpecifier = files.jsSpecifier ? `./support-a.js` : `./support-a`
  const modules = new Map(
    [files.oracle, files.support, files.reexport, ORDINARY].map((file) => [
      file,
      new ModuleText(),
    ]),
  )
  const otherPresent = !files.otherNew || isHead
  if (otherPresent) modules.set(OTHER_ORACLE, new ModuleText())
  const support = modules.get(files.support)
  const reexported = []

  for (const budget of program.budgets) {
    const i = budget.index
    const host = campaignFile(program, budget, revision)
    const count = isHead ? budget.after : budget.before
    const seed = 1000 + i
    // The definition of an imported key and count lives in support module A.
    // The form a budget is written in at this revision.
    const form =
      isHead && budget.migrates
        ? budget.form === `seed`
          ? `framework-seed`
          : `framework`
        : budget.form
    if (budget.keySource === `imported`) {
      support.line(
        budget.form !== `seed`
          ? `export const PROP_${i} = 'budget.q${i}'`
          : `export const SEED_${i} = ${seed}`,
      )
    }
    const literalAtCall =
      budget.source === `inline` ||
      (isHead && budget.changed && budget.changedAt === `call`)
    if (!literalAtCall) {
      const defined =
        isHead && budget.changed && budget.changedAt === `definition`
          ? budget.after
          : budget.before
      support.line(`export const RUNS_${i} = ${defined}`)
      if (budget.source === `reexported`) reexported.push(`RUNS_${i}`)
    }
    // An unrelated campaign in the second oracle file that shares the seed.
    if (budget.sharedSeed) {
      modules
        .get(OTHER_ORACLE)
        .line(
          `fc.assert(fc.property(fc.integer(), () => undefined), { numRuns: 7, seed: ${seed} })`,
        )
    }
    if (host === undefined) continue
    const hostText = modules.get(host)
    const inSupport = host === files.support
    const fromHost = (file) =>
      file === files.support ? supportSpecifier : `./support-b`
    // A campaign in A reads A's own constants; elsewhere it imports them.
    const use = (name, file) => {
      if (!inSupport) hostText.import(fromHost(file), name)
      return name
    }
    const countText = literalAtCall
      ? `${count}`
      : budget.source === `reexported` && !inSupport
        ? use(`RUNS_${i}`, files.reexport)
        : use(`RUNS_${i}`, files.support)
    // A migrated budget drops its oracleRuns wrapper, as the framework scales.
    const runs =
      budget.wrapped && !form.startsWith(`framework`)
        ? `oracleRuns(${countText})`
        : countText
    const keyText =
      budget.keySource === `imported`
        ? use(budget.form !== `seed` ? `PROP_${i}` : `SEED_${i}`, files.support)
        : budget.form !== `seed`
          ? `'budget.p${i}'`
          : `${seed}`
    // A cell id registers the one call site once per cell of its table.
    const cell = isHead ? budget.cellAtHead : budget.cellAtBase
    const call =
      form === `property`
        ? `export const opts${i} = oraclePropertyOptions(${runs}, ${keyText})`
        : form === `framework`
          ? cell
            ? `export const opts${i} = [\`a\`, \`b\`].map((cell) => oracleProperty({ id: oracleCellId(${keyText}, cell), law: {}, histories: { arbitrary: fc.integer(), runs: ${runs} } }))`
            : `export const opts${i} = oracleProperty({ id: ${keyText}, law: {}, histories: { arbitrary: fc.integer(), runs: ${runs} } })`
          : form === `framework-seed`
            ? `export const opts${i} = oracleProperty({ id: 'seeded.${i}', law: {}, histories: { arbitrary: fc.integer(), runs: ${runs}, fixedSeeds: [${keyText}] } })`
            : (isHead ? budget.declaredAtHead : budget.declaredAtBase)
              ? `export function campaign${i}() { fc.assert(fc.property(fc.integer(), () => undefined), oracleFixedSeed(${keyText}, { numRuns: ${runs} })) }`
              : `export function campaign${i}() { fc.assert(fc.property(fc.integer(), () => undefined), { numRuns: ${runs}, seed: ${keyText} }) }`
    hostText.line(call)
    // The oracle file uses a campaign in A by importing it.
    if (inSupport) {
      modules
        .get(files.oracle)
        .import(
          supportSpecifier,
          budget.form !== `seed` || (isHead && budget.migrates)
            ? `opts${i}`
            : `campaign${i}`,
        )
    }
  }
  if (reexported.length > 0) {
    modules
      .get(files.reexport)
      .line(`export { ${reexported.join(`, `)} } from '${supportSpecifier}'`)
  }
  const rendered = new Map()
  for (const [file, text] of modules) {
    // JSX in a JavaScript module, and beside it a TypeScript cast, which a
    // JSX parser rejects.
    if (files.jsx)
      text.line(
        file.endsWith(`.js`)
          ? `export const view = <b />`
          : `export const typed = <number>1`,
      )
    rendered.set(
      file,
      text.render(file === files.oracle && files.large ? LARGE_PADDING : 0),
    )
  }
  return rendered
}

let work
let scriptText
let loadFailureText

beforeAll(() => {
  // Each run has its own directory, so concurrent runs cannot remove each
  // other's repositories.
  work = mkdtempSync(join(tmpdir(), `run-budget-oracle-`))
  // A mutant is run from a copy: RUN_BUDGET_SCRIPT names the copy under test.
  scriptText = readFileSync(
    process.env.RUN_BUDGET_SCRIPT ??
      join(repoRoot, `scripts`, `check-oracle-run-counts.mjs`),
    `utf8`,
  )
  loadFailureText = readFileSync(
    join(repoRoot, `scripts`, `lint-load-failure.mjs`),
    `utf8`,
  )
})

afterAll(() => {
  rmSync(work, { recursive: true, force: true })
})

// Child processes run asynchronously so a long campaign never blocks the
// test worker's event loop.
const run = promisify(execFile)

const loweredLine = /^(.+?): (.+): run budget lowered from (\d+) to (\d+)$/
const removedLine = /^(.+?): (.+): run budget removed \(was (\d+)\)$/

/**
 * The script's report as model lines. The script exits 0 with no output when
 * it reports nothing, and 1 with one line per budget when it reports. Any
 * other outcome, including a crash, which also exits 1, fails the driver.
 */
function reportLines({ code, stdout, stderr }) {
  if (stderr !== `` || (code !== 0 && code !== 1)) {
    throw new Error(`script failed (exit ${code}):\n${stderr}`)
  }
  const lines = stdout.split(`\n`).filter(Boolean)
  if ((code === 1) !== lines.length > 0) {
    throw new Error(`exit ${code} does not match report:\n${stdout}`)
  }
  return lines
    .map((line) => {
      const lowered = loweredLine.exec(line)
      if (lowered !== null) {
        const [, file, key, was, now] = lowered
        return `${file}|${key}|${was}|${now}`
      }
      const removed = removedLine.exec(line)
      if (removed !== null) {
        const [, file, key, was] = removed
        return `${file}|${key}|${was}|removed`
      }
      throw new Error(`unexpected report line: ${line}`)
    })
    .sort()
}

/**
 * Runs the script in a fresh repository whose base commit holds the base files
 * and whose working tree holds the head files. Returns the reported budgets.
 */
async function reportOf(program) {
  const directory = mkdtempSync(join(work, `r`))
  const git = (...args) =>
    run(
      `git`,
      [
        `-c`,
        `user.name=oracle`,
        `-c`,
        `user.email=oracle@example.invalid`,
        ...args,
      ],
      { cwd: directory, encoding: `utf8` },
    )
  const write = (files) => {
    for (const [file, text] of files) {
      mkdirSync(join(directory, file, `..`), { recursive: true })
      writeFileSync(join(directory, file), text)
    }
  }
  try {
    await git(`init`, `-q`, `-b`, `main`)
    mkdirSync(join(directory, `scripts`))
    writeFileSync(
      join(directory, `scripts`, `check-oracle-run-counts.mjs`),
      scriptText,
    )
    // The script imports the module that words its failure line.
    writeFileSync(
      join(directory, `scripts`, `lint-load-failure.mjs`),
      loadFailureText,
    )
    write(renderFiles(program, `base`))
    await git(`add`, `-A`)
    await git(`commit`, `-q`, `-m`, `base`)
    // The dependencies are linked after the commit, so they are not tracked.
    symlinkSync(join(repoRoot, `node_modules`), join(directory, `node_modules`))
    write(renderFiles(program, `head`))
    const result = await run(
      process.execPath,
      [`scripts/check-oracle-run-counts.mjs`, `--format=text`],
      { cwd: directory, encoding: `utf8`, maxBuffer: 64 * 1024 * 1024 },
    ).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error) => {
        if (typeof error.code !== `number`) throw error
        return { code: error.code, stdout: error.stdout, stderr: error.stderr }
      },
    )
    return reportLines(result)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// -- 4. Comparison ------------------------------------------------------------

/** The script's report equals the model's prediction, as sorted lists. */
function compareReport(actual, expected) {
  return (
    differs(`completed report`, `tracked budgets`, actual, expected) ?? pass
  )
}

// -- 5. Reach -----------------------------------------------------------------
//
// The states that the laws above depend on. A state counts once per history.

const STATES = [
  `imported-count`,
  `re-exported-count`,
  `imported-key`,
  `framework-definition`,
  `migrated-to-framework`,
  `seed-migrated-to-framework`,
  `support-only-change`,
  `oracle-and-support-change`,
  `lowered-budget`,
  `campaign-in-support`,
  `moved-into-support`,
  `removed-budget`,
  `moved-to-ordinary`,
  `moved-to-oracle`,
  `moved-to-untracked-oracle`,
  `shared-seed-kept`,
  `declared-seed`,
  `seed-declared-at-head`,
  `cell-id`,
  `id-became-cell`,
  `large-base-file`,
  `js-oracle`,
  `js-support`,
  `jsx-in-javascript`,
]
const counts = new Map(STATES.map((state) => [state, 0]))

/**
 * Whether the script reads support module A at either revision: an oracle
 * file imports it, or imports support module B, which re-exports it. Only a
 * module that the script reads has its JSX parsed.
 */
function supportIsRead(program) {
  const { files } = program
  return [`base`, `head`].some((revision) => {
    const texts = renderFiles(program, revision)
    const oracles = [files.oracle, OTHER_ORACLE].map(
      (file) => texts.get(file) ?? ``,
    )
    return (
      oracles.some((text) => text.includes(`support-a`)) ||
      (oracles.some((text) => text.includes(`support-b`)) &&
        (texts.get(files.reexport) ?? ``).includes(`support-a`))
    )
  })
}

/** Marks the states that the program enters. */
function recordStates(program, observe) {
  const states = new Set()
  const { files } = program
  for (const budget of program.budgets) {
    if (budget.source === `imported`) states.add(`imported-count`)
    if (budget.source === `reexported`) states.add(`re-exported-count`)
    if (budget.keySource === `imported`) states.add(`imported-key`)
    if (budget.form === `framework`) states.add(`framework-definition`)
    if (budget.migrates)
      states.add(
        budget.form === `seed`
          ? `seed-migrated-to-framework`
          : `migrated-to-framework`,
      )
    if (budget.after < budget.before) states.add(`lowered-budget`)
    if (budget.form === `seed` && !budget.migrates) {
      if (budget.declaredAtBase && budget.declaredAtHead)
        states.add(`declared-seed`)
      if (!budget.declaredAtBase && budget.declaredAtHead)
        states.add(`seed-declared-at-head`)
    }
    // A head cell id counts only where the checker reads it: a campaign that
    // is deleted or moved into the ordinary file writes no tracked cell id.
    const cellAtTrackedHead =
      budget.cellAtHead &&
      [`stay`, `swap`, `other-oracle`].includes(budget.fate)
    if (budget.cellAtBase || cellAtTrackedHead) states.add(`cell-id`)
    if (!budget.cellAtBase && cellAtTrackedHead) states.add(`id-became-cell`)
    if (budget.callAt === `support`) states.add(`campaign-in-support`)
    if (budget.callAt === `oracle` && budget.fate === `swap`) {
      states.add(`moved-into-support`)
    }
    if (budget.fate === `remove`) states.add(`removed-budget`)
    if (budget.fate === `ordinary`) states.add(`moved-to-ordinary`)
    if (budget.fate === `other-oracle`) {
      states.add(
        files.otherNew ? `moved-to-untracked-oracle` : `moved-to-oracle`,
      )
    }
    if (
      budget.sharedSeed &&
      (budget.fate === `remove` || budget.fate === `ordinary`)
    ) {
      states.add(`shared-seed-kept`)
    }
  }
  const atCall = program.budgets.some(
    (budget) => budget.changed && budget.changedAt === `call`,
  )
  const atDefinition = program.budgets.some(
    (budget) => budget.changed && budget.changedAt === `definition`,
  )
  if (atDefinition && !atCall) states.add(`support-only-change`)
  if (atDefinition && atCall) states.add(`oracle-and-support-change`)
  if (files.large) states.add(`large-base-file`)
  if (files.oracleExtension === `js`) states.add(`js-oracle`)
  if (files.supportExtension === `js`) states.add(`js-support`)
  if (
    files.jsx &&
    (files.oracleExtension === `js` ||
      (files.supportExtension === `js` && supportIsRead(program)))
  )
    states.add(`jsx-in-javascript`)
  for (const state of states) {
    observe(`reach`, state)
    if (!isOracleDeterminismUnit(expect.getState().currentTestName))
      counts.set(state, counts.get(state) + 1)
  }
}

// Each source keeps its own original fixed seed and full base budget. Explicit
// ids make each source independently replayable under the native selector.
const budgetOracle = {
  law: {
    statement: `Every lowered or removed tracked oracle run budget is reported with its exact before and after values.`,
    authority: `AGENTS.md: Lint feedback while you work; oracle rubric ORC-007; maintainer removal decision 2026-10-27.`,
    limits: `The unchanged bounded source grammar and report normalization described above.`,
  },
  model: predictReport,
  driver: async (program, observe) => {
    recordStates(program, observe)
    observe(`completed report`, await reportOf(program))
  },
  check: (_program, trace, expected) => {
    const completed = trace.find(
      ({ checkpoint }) => checkpoint === `completed report`,
    )
    return compareReport(completed?.value, expected)
  },
  timeout: 900_000,
}

// Keep counts and seeds literal at registration so the run-budget report can
// still track the same four original fixed campaigns.
oracleProperty({
  ...budgetOracle,
  id: PROPERTY,
  owns: [
    `scripts/check-oracle-run-counts.mjs`,
    `scripts/lint-load-failure.mjs`,
  ],
  histories: {
    arbitrary: programArbitrary([`inline`, `imported`]),
    runs: BASE_RUNS,
    fixedSeeds: [FIXED_SEED],
    measured: STATES,
  },
})
oracleProperty({
  ...budgetOracle,
  id: `scripts.run-budget-reexported`,
  owns: [
    `scripts/check-oracle-run-counts.mjs`,
    `scripts/lint-load-failure.mjs`,
  ],
  histories: {
    arbitrary: programArbitrary([`reexported`]),
    runs: BASE_RUNS,
    fixedSeeds: [2235],
    measured: STATES,
  },
})
oracleProperty({
  ...budgetOracle,
  id: `scripts.run-budget-every-source`,
  owns: [
    `scripts/check-oracle-run-counts.mjs`,
    `scripts/lint-load-failure.mjs`,
  ],
  histories: {
    arbitrary: programArbitrary(ALL),
    runs: BASE_RUNS,
    fixedSeeds: [2236],
    measured: STATES,
  },
})
oracleProperty({
  ...budgetOracle,
  id: `scripts.run-budget-support-only`,
  owns: [
    `scripts/check-oracle-run-counts.mjs`,
    `scripts/lint-load-failure.mjs`,
  ],
  histories: {
    arbitrary: programArbitrary([`imported`, `reexported`], true),
    runs: BASE_RUNS,
    fixedSeeds: [2237],
    measured: STATES,
  },
})

// Native measured reach retains the original aggregate minimum across these
// four campaigns. Determinism executions do not contribute to that minimum.
afterAll(() => {
  if (process.env.TANSTACK_DB_ORACLE_REACH_REPORT)
    console.log(`REACH`, JSON.stringify([...counts]))
  if (!oracleReplayRequested())
    expect([...counts].filter(([, count]) => count < 1)).toEqual([])
})
