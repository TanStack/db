/**
 * This oracle owns the unit-test ratchet: a branch adds no unit test to the
 * repository and changes none, checked on the reports and exit status of each
 * lint path over the branch's files. It owns
 * scripts/check-new-unit-tests.mjs and its wiring in
 * scripts/agent-lint-feedback.mjs.
 *
 * ```sh
 * agent-lint-feedback --event=edit   # → exit 2: `adds test "group > reads rows"` for each test the edited file gains
 * agent-lint-feedback, check-new-unit-tests  # → exit 1: the same report, over every file the branch changed
 * #   when a test's body changes under its old title → `changes test "…"`
 * #   when a test is removed, or moved unchanged to another file or describe block → no report
 * #   when a known-defects file that imports its oracle gains `it.fails` → no report
 * ```
 *
 * The plausible ratchet diffs each `*.test.ts` file's titles against the
 * merge-base. It misses `packages/db-collection-e2e/src/suites/mutations.suite.ts`,
 * which registers tests through `import { it } from 'vitest'` under no test
 * file name, and a rewritten body under an old title. It also reports a test
 * that a file split moved unchanged into a new file, which is not new.
 *
 * Three parts make the reports necessary. The identity of a test is its title
 * under the titles of its `describe` blocks, and its source text with
 * whitespace collapsed. The pool is every registration, at the merge-base and
 * now, in every file that the branch changed, so a test that leaves one file
 * and arrives in another unchanged is matched. The scope is the files a path
 * judges: the edited file for the edit hook, the named files for the
 * pre-commit hook, and every changed file for `pnpm lint:changed`, the stop
 * hook, and CI (`pnpm lint:oracles`).
 *
 * The law (ratchet): for every branch, each test registration in a scope file
 * that the pool does not match, by identity in its own file, then by source
 * text alone in any file, is reported on that path as changed when a
 * leftover test at the merge-base has its identity, and as added otherwise.
 * Every report points to docs/contributing/oracle-coverage.md, where the
 * author finds the oracle to extend. A path with a report fails: the edit hook
 * exits 2, and the other paths exit 1. A registration is a call of `it` or
 * `test`, with a modifier such as `.each(table)` or `.skip`, inside any
 * `describe` or `test.describe`. In a test file (`.test.`, `.spec.`, or
 * `.test-d.`) the names count however they are bound, Vitest globals included;
 * in any other module only names imported from `vitest` or `@playwright/test`
 * count. An import under another name, and `test.extend(...)`, count too.
 *
 * Authority: decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no new
 * unit tests anywhere in the repository, and a branch that adds or edits one
 * gets a lint failure that sends its author to the oracle instead. AGENTS.md
 * ("Name Oracle Files for Discovery") supplies the exemptions. A file whose
 * name contains `oracle` is judged here as well as by `oracle/no-unit-test`,
 * which does not see a test name imported from a local fixture module. A
 * `*-witness.*` file compares production with its oracle owner's shared check,
 * and a `*-known-defects.*` file holds `it.fails` witnesses that reuse the
 * oracle's driver and check. The ratchet reads "reuses the oracle" as "imports
 * a module whose specifier contains `oracle`" (a rule added here, since lint
 * cannot see reuse). Such a witness file is exempt, and such a known-defects
 * file may gain `.fails` registrations.
 *
 * The model reads the draws, never the files: each test's fate and form, each
 * file's kind, and the path's scope. The driver writes the base and head into
 * a temporary git repository with copies of the scripts under test, runs the
 * four paths there, and reads each report back as its verb, file, identity,
 * and whether it points to the coverage map. The check compares every path's
 * reports and exit status with the model.
 *
 * Limits. The grammar builds one existing test file of one to three tests, one
 * new file of one of ten kinds, and the file that moved tests go to, with
 * literal titles. It does not generate titles computed at run time, tests
 * registered through a helper's parameter, namespace imports, or a file that
 * does not parse. A module that is not a test file and takes `it` from a local
 * fixture module, or from Vitest globals, is not judged: only its framework
 * imports are visible to a syntactic check. Edits to hooks and helpers that
 * tests call are not judged, only registrations. The pre-commit path judges
 * the named files as they are in the working tree. Reports from the oracle lint
 * rules on oracle files are set aside; the lint-scope oracle owns them.
 * The model does not predict a report's line or wording beyond the pointer.
 */
import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import fc from 'fast-check'
import { afterAll, beforeAll } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
} from '../packages/db/tests/oracle-config.js'

const repoRoot = fileURLToPath(new URL(`../`, import.meta.url))
const SETTINGS = `scripts/oracle-lint-settings.mjs`
const CHECK = `scripts/check-new-unit-tests.mjs`
const FEEDBACK = `scripts/agent-lint-feedback.mjs`
// The scripts that the four paths load, copied into each repository.
const SCRIPTS = [
  CHECK,
  FEEDBACK,
  `scripts/check-oracle-run-counts.mjs`,
  `scripts/lint-load-failure.mjs`,
]
const COVERAGE_MAP = `docs/contributing/oracle-coverage.md`

const rowsFile = (ext) => `packages/app/tests/rows.test.${ext}`
const renamedRowsFile = (ext) => `packages/app/tests/rows-moved.test.${ext}`
const SPLIT = `packages/app/tests/rows-split.test.ts`
const ORACLE_MODULE = `packages/app/tests/rows-oracle.ts`
const FIXTURES = {
  vitest: `packages/app/tests/fixtures.ts`,
  playwright: `packages/app/e2e/fixtures.ts`,
}

// The kinds of file that a branch can add, with where each one lives, the
// framework it is written for, and whether it imports the oracle module.
const KINDS = {
  none: undefined,
  ordinary: { file: `packages/app/tests/fresh.test.ts`, module: `vitest` },
  typeTest: { file: `packages/app/tests/fresh.test-d.ts`, module: `vitest` },
  spec: { file: `packages/app/e2e/fresh.spec.ts`, module: `playwright` },
  helper: {
    file: `packages/app/tests/fresh-cases.ts`,
    module: `vitest`,
    framework: true,
  },
  unrelated: { file: `packages/app/src/fresh.ts`, module: `local` },
  witnessLinked: {
    file: `packages/app/e2e/fresh-witness.spec.ts`,
    module: `playwright`,
    linked: `../tests/rows-oracle`,
  },
  witnessUnlinked: {
    file: `packages/app/e2e/fresh-witness.spec.ts`,
    module: `playwright`,
  },
  knownDefectsLinked: {
    file: `packages/app/tests/fresh-known-defects.test.ts`,
    module: `vitest`,
    linked: `./rows-oracle`,
  },
  knownDefectsUnlinked: {
    file: `packages/app/tests/fresh-known-defects.test.ts`,
    module: `vitest`,
  },
  oracle: { file: `packages/app/tests/fresh-oracle.test.ts`, module: `vitest` },
}

// -- 1. Grammar ---------------------------------------------------------------
//
// The existing test file, rows, holds one to three tests. Each has a fate at
// head: kept, changed (its body), removed, renamed (a new title), duplicated
// (a copy beside it), or moved unchanged to the split file. Its `describe`
// block can be renamed, the file can gain tests at the top level, in that
// block, or in a new one, and the file itself can be edited, renamed, or
// deleted. It is written for Vitest or Playwright, and takes its test names
// from the framework, from Vitest globals, or from a local fixture module.
// A new file of one kind may gain tests as well. The pre-commit hook may stage
// rows or leave it out, and the edit hook reports after an edit to rows, the
// new file, or the split file. No draw is mapped, so fixed and constructed
// histories shrink like generated ones.

const WORDS = [`alpha`, `beta`, `reads rows`, `say "hi"`]
const quote = fc.constantFrom(`single`, `template`)
const word = fc.constantFrom(...WORDS)
const importStyle = fc.constantFrom(`named`, `globals`, `local`)
const weighted = (...choices) =>
  fc.oneof(
    ...choices.map(([weight, value]) => ({
      weight,
      arbitrary: fc.constant(value),
    })),
  )

const baseTest = fc.record({
  form: fc.constantFrom(`it`, `test`, `each`, `skip`),
  quote,
  word,
  inDescribe: fc.boolean(),
  fate: weighted(
    [3, `keep`],
    [2, `change`],
    [1, `remove`],
    [1, `rename`],
    [1, `duplicate`],
    [1, `move`],
  ),
})

const addition = fc.record({
  form: fc.constantFrom(
    `it`,
    `test`,
    `each`,
    `skip`,
    `fails`,
    `alias`,
    `extended`,
  ),
  quote,
  word,
  where: fc.constantFrom(`top`, `describe`, `new-describe`),
})

const arbitrary = fc.record({
  rows: fc.record({
    ext: fc.constantFrom(`ts`, `tsx`),
    module: fc.constantFrom(`vitest`, `playwright`),
    imports: importStyle,
    tests: fc.array(baseTest, { minLength: 1, maxLength: 3 }),
    groupRenamed: weighted([4, false], [1, true]),
    additions: fc.array(addition, { maxLength: 2 }),
    fate: weighted([6, `edited`], [1, `renamed`], [1, `deleted`]),
  }),
  fresh: fc.record({
    kind: fc.constantFrom(...Object.keys(KINDS)),
    imports: importStyle,
    additions: fc.array(addition, { maxLength: 2 }),
  }),
  stagedRows: fc.boolean(),
  hookTarget: weighted([3, `rows`], [2, `fresh`], [1, `split`]),
})

// Titles come from a test's position, so every test has its own identity.
const baseTitle = (test, index) => `t${index} ${test.word}`
const renamedTitle = (test, index) => `t${index} ${test.word} renamed`
const rowsAddedTitle = (added, index) => `a${index} ${added.word}`
const freshAddedTitle = (added, index) => `f${index} ${added.word}`
const GROUP = `group`
const RENAMED_GROUP = `group renamed`
const EXTRA = `extra`

// -- 2. Model -----------------------------------------------------------------
//
// A kept, removed, or moved test owes nothing: the pool matches a moved test
// in the split file, and a kept test under a renamed `describe` by its source.
// A changed test keeps its identity with new text, so it is changed, unless
// its `describe` was renamed too: then nothing at base has its identity, and
// it is added. A renamed test has a new title, so it is added. A duplicated
// test is kept, and its copy is added. Every new test is added, under the
// `describe` it went into. A deleted file owes nothing.
//
// In the new file, every new test is added, except where the exemptions apply:
// a linked witness owes nothing, a linked known-defects file
// owes nothing for a `.fails` test, and a module that is not a test file owes
// nothing unless it imports its names from the framework.

const keyOf = (inDescribe, title, group) =>
  inDescribe ? `${group} > ${title}` : title

const additionKey = (added, title, group) =>
  added.where === `top`
    ? title
    : `${added.where === `describe` ? group : EXTRA} > ${title}`

const report = (verb, file, key) => `${verb}|${file}|${key}|guided`

const rowsHeadFile = (rows) =>
  rows.fate === `renamed` ? renamedRowsFile(rows.ext) : rowsFile(rows.ext)

/** The reports that rows owes, as `verb|file|key|guided`. */
function rowsReports(history) {
  const { rows } = history
  if (rows.fate === `deleted`) return []
  const file = rowsHeadFile(rows)
  const group = rows.groupRenamed ? RENAMED_GROUP : GROUP
  const lines = []
  rows.tests.forEach((test, index) => {
    const key = keyOf(test.inDescribe, baseTitle(test, index), group)
    const identityLost = test.inDescribe && rows.groupRenamed
    if (test.fate === `change`)
      lines.push(report(identityLost ? `adds` : `changes`, file, key))
    if (test.fate === `duplicate`) lines.push(report(`adds`, file, key))
    if (test.fate === `rename`)
      lines.push(
        report(
          `adds`,
          file,
          keyOf(test.inDescribe, renamedTitle(test, index), group),
        ),
      )
  })
  rows.additions.forEach((added, index) =>
    lines.push(
      report(
        `adds`,
        file,
        additionKey(added, rowsAddedTitle(added, index), group),
      ),
    ),
  )
  return lines
}

// Which of a new file's tests the ratchet judges, by the file's kind.
const judgedForm = {
  none: () => false,
  ordinary: () => true,
  typeTest: () => true,
  spec: () => true,
  helper: () => true,
  unrelated: () => false,
  witnessLinked: () => false,
  witnessUnlinked: () => true,
  knownDefectsLinked: (form) => form !== `fails`,
  knownDefectsUnlinked: () => true,
  oracle: () => true,
}

/** The reports that the new file owes. */
function freshReports(history) {
  const { kind, additions } = history.fresh
  return additions.flatMap((added, index) =>
    judgedForm[kind](added.form)
      ? [
          report(
            `adds`,
            KINDS[kind].file,
            additionKey(added, freshAddedTitle(added, index), GROUP),
          ),
        ]
      : [],
  )
}

function predict(history) {
  const rows = rowsReports(history)
  const fresh = freshReports(history)
  const outcome = (lines, failing) => ({
    exit: lines.length > 0 ? failing : 0,
    reports: [...lines].sort(),
  })
  const edited = { rows, fresh, split: [] }[history.hookTarget]
  return {
    edit: outcome(edited, 2),
    changed: outcome([...rows, ...fresh], 1),
    named: outcome([...fresh, ...(history.stagedRows ? rows : [])], 1),
    ci: outcome([...rows, ...fresh], 1),
  }
}

// -- 3. Driver ----------------------------------------------------------------
//
// The driver renders every file at base and at head, commits the base, writes
// the head into the working tree, and runs the four paths concurrently. Each
// path's stderr lines are read back into the model's form. A line from an
// oracle lint rule is set aside, and a line that is neither a report nor known
// framing is kept as `unexpected`, so a crash or a new kind of report fails.

function titleText(title, style) {
  return style === `template` ? `\`${title}\`` : `'${title}'`
}

const CALLEE = {
  it: `it`,
  test: `test`,
  skip: `it.skip`,
  fails: `it.fails`,
  alias: `check`,
  extended: `checked`,
}

function registration(form, title, style, body) {
  const named = titleText(title, style)
  const assertion = `expect(value).toBe(${body})`
  if (form === `each`)
    return `it.each([1, 2])(${named}, (value) => {\n  ${assertion}\n})`
  return `${CALLEE[form]}(${named}, () => {\n  const value = 1\n  ${assertion}\n})`
}

const indent = (text) =>
  text
    .split(`\n`)
    .map((line) => `  ${line}`)
    .join(`\n`)

/**
 * A module's text: its header, its top-level tests, and its `describe`
 * blocks. `module` is the framework, `imports` how the module takes its test
 * names, and `linked` the specifier of an oracle module that it imports.
 */
function moduleText({ module, imports, linked, top, groups, forms }) {
  const header = []
  const source =
    imports === `local`
      ? `./fixtures`
      : module === `playwright`
        ? `@playwright/test`
        : `vitest`
  if (module === `local`) {
    // A test utility with test names of its own, which are not the
    // framework's, beside a framework import of another name.
    header.push(
      `import { expect } from 'vitest'`,
      `const test = (name, run) => run()`,
      `const it = test`,
      `const describe = (name, run) => run()`,
      `const check = test`,
    )
    if (forms.has(`extended`)) header.push(`const checked = test.extend({})`)
  } else {
    if (imports !== `globals`)
      header.push(
        module === `playwright`
          ? `import { expect, it, test } from '${source}'`
          : `import { describe, expect, it, test } from '${source}'`,
      )
    if (forms.has(`alias`))
      header.push(
        `import { it as check } from '${imports === `local` ? source : module === `playwright` ? `@playwright/test` : `vitest`}'`,
      )
    if (linked !== undefined)
      header.push(`import { rowsCheck } from '${linked}'`)
    if (forms.has(`extended`)) header.push(`const checked = test.extend({})`)
  }
  const describe = module === `playwright` ? `test.describe` : `describe`
  const blocks = groups
    .filter(({ tests, always }) => always || tests.length > 0)
    .map(
      ({ name, tests }) =>
        `${describe}('${name}', () => {\n${tests.map(indent).join(`\n\n`)}\n})`,
    )
  return [...header, ...top, ...blocks].join(`\n\n`) + `\n`
}

function rowsText(history, isHead) {
  const { rows } = history
  const top = []
  const group = []
  const extra = []
  const forms = new Set()
  rows.tests.forEach((test, index) => {
    const into = test.inDescribe ? group : top
    const title = baseTitle(test, index)
    if (!isHead) {
      into.push(registration(test.form, title, test.quote, 1))
      return
    }
    if (test.fate === `remove` || test.fate === `move`) return
    if (test.fate === `rename`) {
      into.push(
        registration(test.form, renamedTitle(test, index), test.quote, 1),
      )
      return
    }
    into.push(
      registration(
        test.form,
        title,
        test.quote,
        test.fate === `change` ? 2 : 1,
      ),
    )
    if (test.fate === `duplicate`)
      into.push(registration(test.form, title, test.quote, 1))
  })
  if (isHead) {
    rows.additions.forEach((added, index) => {
      forms.add(added.form)
      const into =
        added.where === `top` ? top : added.where === `describe` ? group : extra
      into.push(
        registration(added.form, rowsAddedTitle(added, index), added.quote, 3),
      )
    })
  }
  return moduleText({
    module: rows.module,
    imports: rows.imports,
    top,
    groups: [
      {
        name: isHead && rows.groupRenamed ? RENAMED_GROUP : GROUP,
        tests: group,
        always: true,
      },
      { name: EXTRA, tests: extra },
    ],
    forms,
  })
}

/** The split file, which holds the tests that rows moved out, unchanged. */
function splitText(history) {
  const top = []
  const group = []
  history.rows.tests.forEach((test, index) => {
    if (test.fate !== `move`) return
    ;(test.inDescribe ? group : top).push(
      registration(test.form, baseTitle(test, index), test.quote, 1),
    )
  })
  if (top.length + group.length === 0) return undefined
  return moduleText({
    module: `vitest`,
    imports: `named`,
    top,
    groups: [{ name: GROUP, tests: group }],
    forms: new Set(),
  })
}

function freshText(history) {
  const { kind, imports: drawn, additions } = history.fresh
  const spec = KINDS[kind]
  if (spec === undefined) return undefined
  const top = []
  const group = []
  const extra = []
  const forms = new Set()
  additions.forEach((added, index) => {
    forms.add(added.form)
    const into =
      added.where === `top` ? top : added.where === `describe` ? group : extra
    into.push(
      registration(added.form, freshAddedTitle(added, index), added.quote, 3),
    )
  })
  return moduleText({
    module: spec.module,
    // A module that is not a test file takes its names from the framework.
    imports: spec.framework ? `named` : drawn,
    linked: spec.linked,
    top,
    groups: [
      { name: GROUP, tests: group },
      { name: EXTRA, tests: extra },
    ],
    forms,
  })
}

const FIXTURE_TEXT = {
  vitest: `export { describe, expect, it, test } from 'vitest'\n`,
  playwright: [
    `import { expect, test as base } from '@playwright/test'`,
    ``,
    `export const test = base.extend({})`,
    `export const it = test`,
    `export { expect }`,
    ``,
  ].join(`\n`),
}

// The other exports are the ones agent-lint-feedback.mjs imports.
const SETTINGS_TEXT = [
  `export const oracleLintSettings = { oracles: { envPrefix: 'UNIT_TEST_RATCHET_ORACLE', implementationModules: [], replayWitnessModules: [], nonTestPackages: [] } }`,
  `export const registrationExceptions = []`,
  `export const registrationExceptionConfig = { name: 'none', files: ['**/__none__'], rules: {} }`,
  ``,
].join(`\n`)

/** Whether the branch changes rows' text or path. */
function changesRows(rows) {
  return (
    rows.fate !== `edited` ||
    rows.groupRenamed ||
    rows.additions.length > 0 ||
    rows.tests.some((test) => test.fate !== `keep`)
  )
}

let work
const run = promisify(execFile)

beforeAll(() => {
  // The real path keeps the hook's file names in the spelling that the
  // script's repository root uses.
  work = realpathSync(mkdtempSync(join(tmpdir(), `unit-test-ratchet-oracle-`)))
})

afterAll(() => {
  rmSync(work, { recursive: true, force: true })
})

const testLine =
  /^(\S+?):\d+:\d+ (adds|changes) test ("(?:[^"\\]|\\.)*")\. (.*) \(unit-test-ratchet\)$/
const ruleLine = / \(oracle\/[\w-]+\)$/
// The lines that frame a report: the hook's header and footer, and the line
// that names a plugin installed outside the checkout.
const framing = [
  /^Oracle lint reports /,
  /^See "How oracle work is scored" in AGENTS\.md\.$/,
  /^oracle lint used the plugin installed at /,
]

/**
 * A path's stderr as model lines. The repository's path is replaced, so an
 * unexpected line, such as a crash, reads the same in every run.
 */
function reportsOf(stderr, directory) {
  return stderr
    .split(directory)
    .join(`<repo>`)
    .split(`\n`)
    .filter(
      (line) =>
        line !== `` &&
        !ruleLine.test(line) &&
        !framing.some((frame) => frame.test(line)),
    )
    .map((line) => {
      const test = testLine.exec(line)
      if (test === null) return `unexpected|${line}`
      const [, file, verb, key, guidance] = test
      const guided = guidance.includes(COVERAGE_MAP) ? `guided` : `unguided`
      return `${verb}|${file}|${JSON.parse(key)}|${guided}`
    })
    .sort()
}

/**
 * Runs the four paths in a fresh repository. `mutant` names a script and a
 * replacement that must match exactly once; the copy under test carries it.
 */
async function observe4(history, mutant) {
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
  const write = (file, text) => {
    mkdirSync(join(directory, file, `..`), { recursive: true })
    writeFileSync(join(directory, file), text)
  }
  const { rows } = history
  try {
    await git(`init`, `-q`, `-b`, `main`)
    write(`package.json`, JSON.stringify({ name: `root`, type: `module` }))
    write(`.gitignore`, `node_modules\n`)
    for (const script of SCRIPTS) {
      const source = join(repoRoot, script)
      // Before the check exists, its paths observe its absence.
      if (!existsSync(source)) continue
      let text = readFileSync(source, `utf8`)
      if (mutant?.file === script) {
        if (text.split(mutant.find).length !== 2)
          throw new Error(`mutant ${mutant.id} must match exactly once`)
        text = text.replace(mutant.find, mutant.replace)
      }
      write(script, text)
    }
    write(SETTINGS, SETTINGS_TEXT)
    write(
      ORACLE_MODULE,
      `export function rowsCheck(value) {\n  return value\n}\n`,
    )
    for (const module of [`vitest`, `playwright`])
      write(FIXTURES[module], FIXTURE_TEXT[module])
    write(rowsFile(rows.ext), rowsText(history, false))
    await git(`add`, `-A`)
    await git(`commit`, `-q`, `-m`, `base`)
    symlinkSync(join(repoRoot, `node_modules`), join(directory, `node_modules`))

    if (rows.fate !== `edited`) rmSync(join(directory, rowsFile(rows.ext)))
    if (rows.fate !== `deleted`)
      write(rowsHeadFile(rows), rowsText(history, true))
    const split = splitText(history)
    if (split !== undefined) write(SPLIT, split)
    const fresh = freshText(history)
    const freshFile = KINDS[history.fresh.kind]?.file ?? KINDS.ordinary.file
    if (fresh !== undefined) write(freshFile, fresh)

    // A path's exit status and output. Only a failure to start it throws: an
    // exit status of its own, crash included, is an observation.
    const node = (args, input) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          args,
          { cwd: directory, encoding: `utf8`, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error !== null && typeof error.code !== `number`) reject(error)
            else resolve({ code: error?.code ?? 0, stdout, stderr })
          },
        )
        child.stdin.end(input ?? ``)
      })
    const hookFile = {
      rows: rowsHeadFile(rows),
      fresh: freshFile,
      split: SPLIT,
    }[history.hookTarget]
    // The files a pre-commit hook passes: an unchanged fixture module, so the
    // list is never empty, and the changed files that still exist, with rows
    // left out unless the history stages it.
    const staged = [
      FIXTURES.vitest,
      fresh !== undefined ? freshFile : undefined,
      split !== undefined ? SPLIT : undefined,
      history.stagedRows && rows.fate !== `deleted` && changesRows(rows)
        ? rowsHeadFile(rows)
        : undefined,
    ].filter((file) => file !== undefined)
    const [edit, changed, named, ci] = await Promise.all([
      node(
        [FEEDBACK, `--format=claude`, `--event=edit`],
        JSON.stringify({
          cwd: directory,
          tool_input: { file_path: join(directory, hookFile) },
        }),
      ),
      node([FEEDBACK, `--format=text`]),
      node([FEEDBACK, `--format=text`, ...staged]),
      node([CHECK]),
    ])
    const observed = ({ code, stderr }) => ({
      exit: code,
      reports: reportsOf(stderr, directory),
    })
    return {
      edit: observed(edit),
      changed: observed(changed),
      named: observed(named),
      ci: observed(ci),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// -- 4. Comparison ------------------------------------------------------------

const LAW = `ratchet`

function compare(actual, expected) {
  for (const path of [`edit`, `changed`, `named`, `ci`]) {
    const verdict = differs(
      `paths completed`,
      LAW,
      actual?.[path],
      expected[path],
    )
    if (verdict !== undefined) return verdict
  }
  return pass
}

// -- 5. Reach -----------------------------------------------------------------
//
// The states the law depends on, read from the draws. Each has a constructed
// history, so every campaign enters it.

function statesOf(history) {
  const { rows, fresh } = history
  const states = new Set()
  const live = rows.fate !== `deleted`
  const { tests, additions } = rows
  const rowsOwe = rowsReports(history).length > 0
  const add = (state, reached) => {
    if (reached) states.add(state)
  }
  add(`added-top`, live && additions.some((added) => added.where === `top`))
  add(
    `added-in-describe`,
    live && additions.some((added) => added.where !== `top`),
  )
  add(
    `changed-nested`,
    live &&
      !rows.groupRenamed &&
      tests.some((test) => test.inDescribe && test.fate === `change`),
  )
  add(`renamed-test`, live && tests.some((test) => test.fate === `rename`))
  add(`duplicated`, live && tests.some((test) => test.fate === `duplicate`))
  add(
    `each-changed`,
    live &&
      tests.some((test) => test.form === `each` && test.fate === `change`),
  )
  add(
    `removed-only`,
    rows.fate === `edited` &&
      additions.length === 0 &&
      !rows.groupRenamed &&
      tests.some((test) => test.fate === `remove`) &&
      tests.every((test) => test.fate === `remove` || test.fate === `keep`),
  )
  add(
    `moved-test`,
    tests.some((test) => test.fate === `move`),
  )
  add(
    `renamed-file`,
    rows.fate === `renamed` && tests.some((test) => test.fate === `keep`),
  )
  add(
    `renamed-group`,
    live &&
      rows.groupRenamed &&
      tests.some((test) => test.inDescribe && test.fate === `keep`),
  )
  add(
    `moved-from-deleted-file`,
    rows.fate === `deleted` && tests.some((test) => test.fate === `move`),
  )
  add(
    `aliased-import`,
    live && additions.some((added) => added.form === `alias`),
  )
  add(
    `extended-test`,
    live && additions.some((added) => added.form === `extended`),
  )
  add(`globals`, live && rows.imports === `globals` && rowsOwe)
  add(`local-fixtures`, live && rows.imports === `local` && rowsOwe)
  add(
    `playwright-describe`,
    live &&
      rows.module === `playwright` &&
      additions.some((added) => added.where !== `top`),
  )
  const freshGains = fresh.additions.length > 0
  add(`new-test-file`, fresh.kind === `ordinary` && freshGains)
  add(
    `type-test-file`,
    fresh.kind === `typeTest` && fresh.imports !== `named` && freshGains,
  )
  add(
    `spec-file`,
    fresh.kind === `spec` &&
      fresh.imports === `local` &&
      fresh.additions.some((added) => added.where !== `top`),
  )
  add(`helper-module`, fresh.kind === `helper` && freshGains)
  add(`unrelated-module`, fresh.kind === `unrelated` && freshGains)
  add(`linked-witness`, fresh.kind === `witnessLinked` && freshGains)
  add(`unlinked-witness`, fresh.kind === `witnessUnlinked` && freshGains)
  const freshForms = new Set(fresh.additions.map((added) => added.form))
  add(
    `known-defect-fails`,
    fresh.kind === `knownDefectsLinked` && freshForms.has(`fails`),
  )
  add(
    `known-defect-plain`,
    fresh.kind === `knownDefectsLinked` &&
      fresh.additions.some((added) => added.form !== `fails`),
  )
  add(
    `unlinked-known-defect`,
    fresh.kind === `knownDefectsUnlinked` && freshForms.has(`fails`),
  )
  add(
    `oracle-file`,
    fresh.kind === `oracle` && fresh.imports === `local` && freshGains,
  )
  add(
    `edit-beside-other-reports`,
    history.hookTarget === `split` &&
      tests.some((test) => test.fate === `move`) &&
      rowsOwe,
  )
  add(`partial-stage`, !history.stagedRows && rowsOwe)
  return states
}

const ADDED = { form: `it`, quote: `single`, word: `alpha`, where: `top` }

const withRows = (history, changes) => ({
  ...history,
  rows: {
    ...history.rows,
    fate: history.rows.fate === `deleted` ? `edited` : history.rows.fate,
    ...changes,
  },
})
const withFirstTest = (history, changes, rowsChanges = {}) => {
  const [first, ...rest] = history.rows.tests
  return withRows(history, {
    tests: [{ ...first, ...changes }, ...rest],
    ...rowsChanges,
  })
}
const withAddition = (history, added, rowsChanges = {}) =>
  withRows(history, { additions: [{ ...ADDED, ...added }], ...rowsChanges })
const withFresh = (history, kind, added, imports = history.fresh.imports) => ({
  ...history,
  fresh: { kind, imports, additions: [{ ...ADDED, ...added }] },
})

const constructions = [
  { name: `added-top`, build: (history) => withAddition(history, {}) },
  {
    name: `added-in-describe`,
    build: (history) => withAddition(history, { where: `describe` }),
  },
  {
    name: `changed-nested`,
    build: (history) =>
      withFirstTest(
        history,
        { inDescribe: true, fate: `change` },
        { groupRenamed: false },
      ),
  },
  {
    name: `renamed-test`,
    build: (history) => withFirstTest(history, { fate: `rename` }),
  },
  {
    name: `duplicated`,
    build: (history) => withFirstTest(history, { fate: `duplicate` }),
  },
  {
    name: `each-changed`,
    build: (history) =>
      withFirstTest(history, { form: `each`, fate: `change` }),
  },
  {
    name: `removed-only`,
    build: (history) =>
      withRows(history, {
        fate: `edited`,
        groupRenamed: false,
        additions: [],
        tests: history.rows.tests.map((test, index) => ({
          ...test,
          fate: index === 0 ? `remove` : `keep`,
        })),
      }),
  },
  {
    name: `moved-test`,
    build: (history) => withFirstTest(history, { fate: `move` }),
  },
  {
    name: `renamed-file`,
    build: (history) =>
      withFirstTest(history, { fate: `keep` }, { fate: `renamed` }),
  },
  {
    name: `renamed-group`,
    build: (history) =>
      withFirstTest(
        history,
        { inDescribe: true, fate: `keep` },
        { groupRenamed: true },
      ),
  },
  {
    name: `moved-from-deleted-file`,
    build: (history) => {
      const moved = withFirstTest(history, { fate: `move` })
      return { ...moved, rows: { ...moved.rows, fate: `deleted` } }
    },
  },
  {
    name: `aliased-import`,
    build: (history) => withAddition(history, { form: `alias` }),
  },
  {
    name: `extended-test`,
    build: (history) => withAddition(history, { form: `extended` }),
  },
  {
    name: `globals`,
    build: (history) => withAddition(history, {}, { imports: `globals` }),
  },
  {
    name: `local-fixtures`,
    build: (history) => withAddition(history, {}, { imports: `local` }),
  },
  {
    name: `playwright-describe`,
    build: (history) =>
      withAddition(history, { where: `describe` }, { module: `playwright` }),
  },
  {
    name: `new-test-file`,
    build: (history) => withFresh(history, `ordinary`, {}),
  },
  {
    name: `type-test-file`,
    build: (history) =>
      withFresh(history, `typeTest`, { form: `test` }, `globals`),
  },
  {
    name: `spec-file`,
    build: (history) =>
      withFresh(history, `spec`, { form: `test`, where: `describe` }, `local`),
  },
  {
    name: `helper-module`,
    build: (history) => withFresh(history, `helper`, {}),
  },
  {
    name: `unrelated-module`,
    build: (history) => withFresh(history, `unrelated`, { form: `test` }),
  },
  {
    name: `linked-witness`,
    build: (history) => withFresh(history, `witnessLinked`, { form: `test` }),
  },
  {
    name: `unlinked-witness`,
    build: (history) => withFresh(history, `witnessUnlinked`, { form: `test` }),
  },
  {
    name: `known-defect-fails`,
    build: (history) =>
      withFresh(history, `knownDefectsLinked`, { form: `fails` }),
  },
  {
    name: `known-defect-plain`,
    build: (history) => withFresh(history, `knownDefectsLinked`, {}),
  },
  {
    name: `unlinked-known-defect`,
    build: (history) =>
      withFresh(history, `knownDefectsUnlinked`, { form: `fails` }),
  },
  {
    name: `oracle-file`,
    // A local fixture import, which `oracle/no-unit-test` does not see.
    build: (history) => withFresh(history, `oracle`, {}, `local`),
  },
  {
    name: `edit-beside-other-reports`,
    build: (history) => ({
      ...withAddition(withFirstTest(history, { fate: `move` }), {}),
      hookTarget: `split`,
    }),
  },
  {
    name: `partial-stage`,
    build: (history) => ({ ...withAddition(history, {}), stagedRows: false }),
  },
]

// The trace of #2514: an existing test file gains tests inside a new describe
// block, and the edit hook sees that file.
const reportedPullRequest = {
  rows: {
    ext: `ts`,
    module: `vitest`,
    imports: `named`,
    tests: [
      {
        form: `it`,
        quote: `template`,
        word: `reads rows`,
        inDescribe: true,
        fate: `keep`,
      },
    ],
    groupRenamed: false,
    additions: [
      { form: `it`, quote: `template`, word: `alpha`, where: `new-describe` },
      { form: `it`, quote: `template`, word: `beta`, where: `new-describe` },
    ],
    fate: `edited`,
  },
  fresh: { kind: `none`, imports: `named`, additions: [] },
  stagedRows: true,
  hookTarget: `rows`,
}

// Source mutants run a copy of the scripts under test, with one find replaced,
// through the same driver and comparison. A find must match exactly once, so a
// stale mutant fails instead of passing. Each one is a plausible wrong design,
// bound to the constructed history where it differs from the law.
const mutants = [
  {
    id: `identity-without-source`,
    history: { constructed: `changed-nested` },
    file: CHECK,
    find: `source: text.slice(...node.range).replace(/\\s+/g, \` \`),`,
    replace: `source: \`\`,`,
  },
  {
    id: `top-level-tests-only`,
    history: { constructed: `added-in-describe` },
    file: CHECK,
    find: `        visit(node.arguments, [...path, titleOf(node.arguments[0], text)], node)
`,
    replace: ``,
  },
  {
    id: `copies-match-one-base-test`,
    history: { constructed: `duplicated` },
    file: CHECK,
    find: `?.pop()`,
    replace: `?.at(-1)`,
  },
  {
    id: `test-files-only`,
    history: { constructed: `helper-module` },
    file: CHECK,
    find: `isTestFile(file) || /['"](?:vitest|@playwright\\/test)['"]/.test(text)`,
    replace: `isTestFile(file)`,
  },
  {
    id: `type-tests-are-not-test-files`,
    history: { constructed: `type-test-file` },
    file: CHECK,
    find: `/\\.(?:test|spec|test-d)\\.[cm]?[jt]sx?$/`,
    replace: `/\\.(?:test|spec)\\.[cm]?[jt]sx?$/`,
  },
  {
    id: `specs-are-not-test-files`,
    history: { constructed: `spec-file` },
    file: CHECK,
    find: `/\\.(?:test|spec|test-d)\\.[cm]?[jt]sx?$/`,
    replace: `/\\.(?:test|test-d)\\.[cm]?[jt]sx?$/`,
  },
  {
    id: `imports-by-local-name`,
    history: { constructed: `aliased-import` },
    file: CHECK,
    find: `ROLES[specifier.imported.name ?? specifier.imported.value]`,
    replace: `ROLES[specifier.local.name]`,
  },
  {
    id: `extend-not-followed`,
    history: { constructed: `extended-test` },
    file: CHECK,
    find: `chain.role === \`test\` && chain.names.at(-1) === \`extend\``,
    replace: `false`,
  },
  {
    id: `framework-imports-only`,
    history: { constructed: `globals` },
    file: CHECK,
    find: `new Map(testFile ? Object.entries(ROLES) : [])`,
    replace: `new Map([])`,
  },
  {
    id: `names-count-everywhere`,
    history: { constructed: `unrelated-module` },
    file: CHECK,
    find: `new Map(testFile ? Object.entries(ROLES) : [])`,
    replace: `new Map(Object.entries(ROLES))`,
  },
  {
    id: `witness-exempt-by-name`,
    history: { constructed: `unlinked-witness` },
    file: CHECK,
    find: `  if (!linked) return false
`,
    replace: ``,
  },
  {
    id: `witness-never-exempt`,
    history: { constructed: `linked-witness` },
    file: CHECK,
    find: `  if (name.includes(\`-witness.\`)) return true
`,
    replace: ``,
  },
  {
    id: `every-known-defect-exempt`,
    history: { constructed: `known-defect-plain` },
    file: CHECK,
    find: `name.includes(\`-known-defects.\`) && test.fails`,
    replace: `name.includes(\`-known-defects.\`)`,
  },
  {
    id: `fails-never-exempt`,
    history: { constructed: `known-defect-fails` },
    file: CHECK,
    find: `name.includes(\`-known-defects.\`) && test.fails`,
    replace: `false`,
  },
  {
    id: `moves-within-a-file-only`,
    history: { constructed: `moved-test` },
    file: CHECK,
    find: `    (test) => test.source,
`,
    replace: `    (test) => \`\${test.file}\\0\${test.source}\`,
`,
  },
  {
    id: `identity-only`,
    history: { constructed: `renamed-group` },
    file: CHECK,
    find: `    (test) => test.source,
`,
    replace: ``,
  },
  {
    id: `deleted-files-left-out`,
    history: { constructed: `moved-from-deleted-file` },
    file: CHECK,
    find: `[\`diff\`, \`--name-only\`, \`--no-renames\`, \`-z\`, base]`,
    replace: `[\`diff\`, \`--name-only\`, \`--no-renames\`, \`--diff-filter=ACMR\`, \`-z\`, base]`,
  },
  {
    id: `every-test-added`,
    history: { constructed: `changed-nested` },
    file: CHECK,
    find: `verb: count > 0 ? \`changes\` : \`adds\``,
    replace: `verb: \`adds\``,
  },
  {
    id: `test-describe-is-a-test`,
    history: { constructed: `playwright-describe` },
    file: CHECK,
    find: `role === \`suite\` || names.includes(\`describe\`)`,
    replace: `role === \`suite\``,
  },
  {
    id: `oracle-files-skipped`,
    history: { constructed: `oracle-file` },
    file: CHECK,
    find: `  isModule(file) &&
`,
    replace: `  isModule(file) &&
  !/oracle[^/]*\\.(?:ts|tsx|js|mjs|jsx)$/.test(basename(file)) &&
`,
  },
  {
    id: `no-coverage-map-pointer`,
    history: { constructed: `added-top` },
    file: CHECK,
    find: `Find the oracle that owns the behavior in docs/contributing/oracle-coverage.md, `,
    replace: `Find the oracle that owns the behavior, `,
  },
  {
    id: `edit-hook-skips-the-ratchet`,
    history: { constructed: `added-top` },
    file: FEEDBACK,
    find: `if (scope === \`all\`) return \`\``,
    replace: `if (scope !== \`changed\`) return \`\``,
  },
  {
    id: `edit-judges-every-changed-file`,
    history: { constructed: `edit-beside-other-reports` },
    file: FEEDBACK,
    find: `unitTestReports(root, { files: touched })`,
    replace: `unitTestReports(root, {})`,
  },
  {
    id: `pre-commit-judges-every-changed-file`,
    history: { constructed: `partial-stage` },
    file: FEEDBACK,
    find: `? [\`named\`, positionals.map((file) => resolve(file))]`,
    replace: `? [\`named\`, changedFiles()]`,
  },
]

async function drive(history, observe, mutant) {
  for (const state of statesOf(history)) observe(`reach`, state)
  observe(`paths completed`, await observe4(history, mutant))
}

oracleProperty({
  id: `scripts.unit-test-ratchet`,
  owns: [CHECK, FEEDBACK],
  law: {
    statement: `Every test registration that a branch adds or changes, in a file that a lint path judges, is reported on that path with a pointer to the coverage map, and fails it; a removed or unchanged moved test, a linked witness, and a linked known-defects file's it.fails are not reported.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no new unit tests anywhere in the repository; a branch that adds or edits one gets a lint failure that sends it to the oracle. Exemptions: AGENTS.md, Name Oracle Files for Discovery.`,
    limits: `The bounded file grammar above; literal titles; registrations only, not helpers or hooks; a non-test module that takes it from a local fixture module or from globals is not judged; report lines and wording beyond the coverage-map pointer are not judged.`,
  },
  histories: {
    arbitrary,
    runs: 12,
    fixedSeeds: [8122026],
    bases: 1,
    states: constructions.map(({ name }) => name),
    constructed: constructions.map(({ name, build }) => ({
      name,
      enters: [name],
      build,
    })),
    fixed: [
      {
        name: `tests added in a new describe block`,
        history: reportedPullRequest,
      },
    ],
  },
  model: predict,
  driver: (history, observe) => drive(history, observe),
  check: (_history, trace, expected) =>
    compare(
      trace.find(({ checkpoint }) => checkpoint === `paths completed`)?.value,
      expected,
    ),
  calibrations: mutants.map((mutant) => ({
    name: mutant.id,
    law: LAW,
    history: mutant.history,
    driver: (history, observe) => drive(history, observe, mutant),
  })),
})
