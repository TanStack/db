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
 * #   when a witness file gains a test that calls `oracleRoute` → no report
 * ```
 *
 * The plausible ratchet diffs each `*.test.ts` file's titles against the
 * merge-base. It misses `packages/db-collection-e2e/src/suites/mutations.suite.ts`,
 * which registers tests through `import { it } from 'vitest'` under no test
 * file name, and a rewritten body under an old title. It also reports a test
 * that a file split moved unchanged into a new file, which is not new.
 *
 * Three parts make the reports necessary. The identity of a test is its title
 * under the titles of its `describe` blocks, and its text as a sequence of
 * tokens and comments, so a change inside a literal changes it and a change
 * of layout does not; a computed title is its expression's source text, a
 * title or test function in a constant is read from the declaration that the
 * call sees (the innermost one in scope, through a cast), and a named title's
 * value and a named test function's declaration are part of the text. The
 * pool is every registration, at the merge-base and now, in every file that
 * the branch changed, so a test that leaves one file and arrives in another
 * unchanged is matched. The scope is the files a path judges: the edited file
 * for the edit hook, under whatever spelling of its path the harness passes,
 * the files that the repository's lint-staged configuration gives the
 * pre-commit hook, judged as the commit stages them, and every changed file for `pnpm lint:changed`, the stop
 * hook, CI (`pnpm lint:oracles`, the command in package.json), and the check
 * run on its own. Git names a changed file with a character outside ASCII as
 * it is.
 *
 * The merge-base is the one that the commit being judged gives the branch: while
 * a merge of main is staged, it counts main's side, so a test that the merge
 * brings in from main is not the branch's and owes nothing.
 *
 * The law (ratchet): for every branch, each test registration in a scope file
 * that the pool does not match, by identity in its own file, then by source
 * text in its own file, then by source text in any file, is reported on that
 * path as changed when a leftover test at the merge-base has its identity,
 * and as added otherwise. A test that stayed in its own file is therefore the
 * original, and its copy elsewhere is added. When several files gain a test
 * that left its own file, the first by path holds it and the others are
 * added. Every path matches the whole pool this way, so a path reports for its
 * scope files exactly what CI reports for them. Every report points to
 * docs/contributing/oracle-coverage.md, where the author finds the oracle to
 * extend. A file in scope that does not parse is reported, and its tests are
 * not judged; whether it still holds a merge-base test is unknown, also under
 * a new name, so while a changed file does not parse no match across files is
 * evidence that a test moved. A path with a report fails: the edit hook and the stop hook exit
 * 2, and the other paths exit 1; a stop hook that already continued the turn
 * lets it end. A registration is a call of `it` or `test`, with a modifier
 * such as `.each(table)`, a template table, or `.skip`, inside any `describe`
 * or `test.describe`, with a literal title, or a title and a test function;
 * `test.skip(condition, reason)` is not one. In a test
 * file (`.test.`, `.spec.`, or `.test-d.`) the names count however they are
 * bound, Vitest globals included; in any other module only names imported
 * from `vitest` or `@playwright/test` count. An import under another name, a
 * namespace import, a cast callee, and `test.extend(...)` count too. A
 * checkout without an install judges nothing, and each path says so in one
 * line instead of crashing (maintainer decision, 2026-11-10): a hook hands
 * that line to the agent as JSON on stdout. CI's command lints every oracle
 * file first, so a new oracle file that registers a test fails it there,
 * through `oracle/no-unit-test`, before the ratchet runs.
 *
 * Authority: decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no new
 * unit tests anywhere in the repository, and a branch that adds or edits one
 * gets a lint failure that sends its author to the oracle instead. AGENTS.md
 * ("Name Oracle Files for Discovery") supplies the exemptions. A file whose
 * name contains `oracle` is judged here as well as by `oracle/no-unit-test`,
 * which does not see a test name imported from a local fixture module. A
 * `*-witness.*` file compares production with its oracle owner's shared check,
 * and a `*-known-defects.*` file holds `it.fails` witnesses that reuse the
 * oracle's driver and check. Lint cannot see reuse, so the maintainer decided
 * its syntactic form on 2026-12-09: a witness's test is exempt when its body
 * calls `oracleRoute`, the framework's marker for a receiving witness, whatever
 * the file imports, also through a cast of its name (a call among the
 * registration's other arguments, or in a function that the body declares,
 * does not count); a known-defects file that imports a local oracle module,
 * other than the oracle configuration, may gain `.fails` registrations. A
 * routed test in any other file is judged.
 *
 * The model reads the draws, never the files: each test's fate and form, each
 * file's kind, and the path's scope. The driver writes the base and head into
 * a temporary git repository with copies of the scripts under test and of the
 * lint-staged configuration, runs the six paths there, and reads each report back as its verb, file, identity,
 * and whether it points to the coverage map. The check compares every path's
 * reports and exit status with the model.
 *
 * Limits. The grammar builds one existing test file of one to three tests, one
 * new file of one of eleven kinds, and the file that moved or copied tests go to.
 * It does not generate tests registered through a helper's parameter, or a
 * merge-base file that does not parse, which throws: the repository's lint
 * parses every committed file. A module that is not a test file and takes
 * `it` from a local fixture module, or from Vitest globals, is not judged:
 * only its framework imports are visible to a syntactic check. Edits to
 * hooks and helpers that tests call are not judged, only registrations; a
 * named test function is read only from a declaration in the same module.
 * Windows path separators are converted to git's; the oracle does not run on
 * Windows, and a focused run on a Windows 11 VM (2026-12-09) showed the check
 * before that conversion reporting a comment-only edit as an added test. Reports from the oracle lint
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
import { fileURLToPath, pathToFileURL } from 'node:url'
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
  `scripts/check-registration-exceptions.mjs`,
]
const SHELL = `/bin/sh`
// The pre-commit hook's configuration, copied into each repository.
const LINT_STAGED = `lint-staged.config.js`
// The command that CI runs (`pnpm lint:oracles`), as the repository defines it.
const CI_COMMAND = JSON.parse(
  readFileSync(join(repoRoot, `package.json`), `utf8`),
).scripts[`lint:oracles`]
const COVERAGE_MAP = `docs/contributing/oracle-coverage.md`

const rowsFile = (ext) => `packages/app/tests/rows.test.${ext}`
const renamedRowsFile = (ext) => `packages/app/tests/rows-moved.test.${ext}`
const splitFile = (ext) => `packages/app/tests/rows-split.test.${ext}`
const ORACLE_MODULE = `packages/app/tests/rows-oracle.ts`
// The test file that main changes after the merge-base.
const MAIN_FILE = `packages/app/tests/main-side.test.ts`
const mainText = (mainMerge, merged) =>
  `import { it } from 'vitest'\n` +
  `it('main kept', () => {${merged && mainMerge === `changed` ? ` void 0 ` : ``}})\n` +
  (merged && mainMerge === `added` ? `it('main added', () => {})\n` : ``)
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
  // Imports only the oracle configuration, which holds no oracle's check.
  knownDefectsConfig: {
    file: `packages/app/tests/fresh-known-defects.test.ts`,
    module: `vitest`,
    linked: `../../db/tests/oracle-config`,
  },
  knownDefectsUnlinked: {
    file: `packages/app/tests/fresh-known-defects.test.ts`,
    module: `vitest`,
  },
  oracle: { file: `packages/app/tests/fresh-oracle.test.ts`, module: `vitest` },
}

/** The new file's path, with a character that git quotes when drawn. */
const freshFileOf = (history) =>
  history.freshName === `unicode`
    ? KINDS[history.fresh.kind].file.replace(`/fresh`, `/frésh`)
    : KINDS[history.fresh.kind].file

// -- 1. Grammar ---------------------------------------------------------------
//
// The existing test file, rows, holds one to three tests. Each has a fate at
// head: kept, changed (its body), removed, renamed (a new title), duplicated
// (a copy beside it), moved unchanged to the split file, or copied there and
// kept. Its `describe` block can be renamed, the file can gain tests at the
// top level, in that block, or in a new one, and the file itself can be
// edited, renamed, or deleted, or left in a state that does not parse. It is
// written in TypeScript, TSX, or JavaScript with JSX in its bodies, for Vitest
// or Playwright, and takes its test names from the framework, through a
// namespace import, from Vitest globals, or from a local fixture module; the
// split file is written the same way. A registration is a plain call, a
// modifier, a `.each` with an array or a template table, a cast callee, an
// aliased import, or a `test.extend` variable, under a literal or a computed
// title; a conditional `test.skip(condition, reason)` registers nothing.
// A new file of one kind may gain tests as well. The pre-commit hook may stage
// rows or leave it out, the edit hook reports after an edit to rows, the new
// file, or the split file, under the checkout's real path or a symlink to it,
// and the stop hook runs on a turn that a stop hook has or has not continued.
// The checkout may lack its install.
// No draw is mapped, so fixed and constructed histories shrink like generated
// ones.

const WORDS = [`alpha`, `beta`, `reads rows`, `say "hi"`]
// `named` keeps the title and the test function in constants of the module,
// and `namedCast` passes that function through a TypeScript cast.
const quote = fc.constantFrom(
  `single`,
  `template`,
  `computed`,
  `named`,
  `namedCast`,
)
const word = fc.constantFrom(...WORDS)
const importStyle = fc.constantFrom(`named`, `namespace`, `globals`, `local`)
const weighted = (...choices) =>
  fc.oneof(
    ...choices.map(([weight, value]) => ({
      weight,
      arbitrary: fc.constant(value),
    })),
  )

const baseTest = fc.record({
  form: fc.constantFrom(`it`, `test`, `each`, `table`, `skip`, `cast`),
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
    [1, `copy`],
    // Only the whitespace inside a string literal of its body changes.
    [1, `respace`],
    // Only its indentation and line breaks change.
    [1, `reformat`],
  ),
})

const addition = fc.record({
  form: fc.constantFrom(
    `it`,
    `test`,
    `each`,
    `table`,
    `skip`,
    `fails`,
    `alias`,
    `extended`,
    `cast`,
    `condition`,
  ),
  quote,
  word,
  where: fc.constantFrom(`top`, `describe`, `new-describe`),
  // Whether the test's body calls `oracleRoute`, a witness's marker; the
  // registration passes the call as another argument; or a helper in the body
  // that the test never calls holds it.
  // `cast` calls it in the body through a TypeScript cast of its name.
  routed: weighted(
    [3, false],
    [1, true],
    [1, `cast`],
    [1, `argument`],
    [1, `nested`],
  ),
})

const arbitrary = fc.record({
  rows: fc.record({
    ext: fc.constantFrom(`ts`, `tsx`, `mts`, `js`, `jsx`),
    module: fc.constantFrom(`vitest`, `playwright`),
    imports: importStyle,
    tests: fc.array(baseTest, { minLength: 1, maxLength: 3 }),
    groupRenamed: weighted([4, false], [1, true]),
    additions: fc.array(addition, { maxLength: 2 }),
    fate: weighted([6, `edited`], [1, `renamed`], [1, `deleted`]),
    broken: weighted([9, false], [1, true]),
  }),
  fresh: fc.record({
    kind: fc.constantFrom(...Object.keys(KINDS)),
    imports: importStyle,
    additions: fc.array(addition, { maxLength: 2 }),
  }),
  stagedRows: fc.boolean(),
  // Whether the commit stages the new file, or leaves it untracked.
  stagedFresh: weighted([3, true], [1, false]),
  hookTarget: weighted([3, `rows`], [2, `fresh`], [1, `split`]),
  // The spelling of the checkout's path that the edit hook and the
  // pre-commit hook pass.
  hookSpelling: weighted([3, `real`], [1, `link`]),
  // Whether the new file's name holds a character that git quotes.
  freshName: weighted([3, `ascii`], [1, `unicode`]),
  stopActive: weighted([3, false], [1, true]),
  installed: weighted([9, true], [1, false]),
  // Whether main, after the merge-base, adds or changes a test in a file of
  // its own, and the branch has that merge staged but not yet committed.
  mainMerge: weighted([4, `none`], [1, `added`], [1, `changed`]),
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
// A copied test stays in rows and gains an unchanged copy in the split file.
// The test that stayed in its own file is the original, even under a renamed
// `describe`, so the copy is added, on every path that judges the split file.
// When rows is renamed, the renamed file holds the original: of the files
// that gain a test that left its own file, the first by path holds it, and
// `rows-moved` comes before `rows-split`. When rows is deleted, the split file
// holds the only copy, which moved.
//
// A file that does not parse owes one report that says so, and none for its
// tests. Whether it still holds a merge-base test is unknown, also when it was
// renamed and its merge-base tests sit under the old name, so while it does
// not parse no match across files counts: a test that the split file gains
// from rows is unmatched, and rows' merge-base test of its identity, left
// over, makes it changed.
//
// A test's text is its sequence of tokens and comments, so a change inside a
// literal changes the test, and a change of layout does not.
//
// A computed title's identity is the title expression's source text. A
// conditional `test.skip(condition, reason)` registers nothing, so it owes
// nothing anywhere.
//
// In the new file, every new test is added, except where the exemptions apply
// (maintainer decision, 2026-12-09): a test in a witness file whose body calls
// `oracleRoute` owes nothing, whatever the file imports; a known-defects file
// that imports a local oracle module, other than the oracle configuration,
// owes nothing for a `.fails` test; and a module that is not a test file owes
// nothing unless it imports its names from the framework. A routed test in
// any other file is added.
//
// The edit hook judges the edited file under either spelling of its path. The
// stop hook judges every changed file, and lets a turn end that a stop hook
// already continued.
//
// A checkout without an install judges nothing, and every path says so in one
// line instead of crashing (maintainer decision, 2026-11-10: the lint "should
// never just crash"). A command-line path writes the line and exits 1; a hook
// hands it to the agent on its JSON channel and exits 0, so its stderr is
// empty.

const keyOf = (inDescribe, title, group) =>
  inDescribe ? `${group} > ${title}` : title

const additionKey = (added, title, group) =>
  added.where === `top`
    ? title
    : `${added.where === `describe` ? group : EXTRA} > ${title}`

/** A title as its registration writes it; a computed one is its source. */
function titleText(title, style) {
  if (style === `computed`) return `\`\${'${title}'}\``
  return style === `template` ? `\`${title}\`` : `'${title}'`
}

/** A title as the ratchet identifies it: a constant's title is its string. */
const shown = (title, style) =>
  style === `computed` ? titleText(title, style) : title

// Only a call of `oracleRoute` in the test's own body marks a witness's test.
const routedBody = (added) => added.routed === true || added.routed === `cast`

const registers = (added) => added.form !== `condition`

const report = (verb, file, key) => `${verb}|${file}|${key}|guided`

const rowsHeadFile = (rows) =>
  rows.fate === `renamed` ? renamedRowsFile(rows.ext) : rowsFile(rows.ext)

/** The reports that rows owes, as `verb|file|key|guided`. */
function rowsReports(history) {
  const { rows } = history
  if (rows.fate === `deleted`) return []
  const file = rowsHeadFile(rows)
  if (rows.broken) return [`unparsed|${file}`]
  const group = rows.groupRenamed ? RENAMED_GROUP : GROUP
  const lines = []
  rows.tests.forEach((test, index) => {
    const key = keyOf(
      test.inDescribe,
      shown(baseTitle(test, index), test.quote),
      group,
    )
    const identityLost = test.inDescribe && rows.groupRenamed
    // A changed literal changes the test; a change of layout does not.
    if (test.fate === `change` || test.fate === `respace`)
      lines.push(report(identityLost ? `adds` : `changes`, file, key))
    if (test.fate === `duplicate`) lines.push(report(`adds`, file, key))
    if (test.fate === `rename`)
      lines.push(
        report(
          `adds`,
          file,
          keyOf(
            test.inDescribe,
            shown(renamedTitle(test, index), test.quote),
            group,
          ),
        ),
      )
  })
  rows.additions.forEach((added, index) => {
    if (registers(added))
      lines.push(
        report(
          `adds`,
          file,
          additionKey(
            added,
            shown(rowsAddedTitle(added, index), added.quote),
            group,
          ),
        ),
      )
  })
  return lines
}

/**
 * The reports that the split file owes: one for each copy. When rows does not
 * parse, its merge-base tests are no evidence of a move, so each moved test is
 * added too, and so it is when `asCopies` says that rows keeps its merge-base
 * text, as the index does when its changes are not staged.
 */
function splitReports(history, asCopies = false) {
  const { rows } = history
  // Without rows, a test in the split file moved there, whatever it was.
  if (!asCopies && rows.fate === `deleted`) return []
  const moved = asCopies || rows.broken
  const verb = rows.broken && !asCopies ? `changes` : `adds`
  return rows.tests.flatMap((test, index) =>
    test.fate === `copy` || (moved && test.fate === `move`)
      ? [
          report(
            verb,
            splitFile(rows.ext),
            keyOf(
              test.inDescribe,
              shown(baseTitle(test, index), test.quote),
              GROUP,
            ),
          ),
        ]
      : [],
  )
}

// Which of a new file's tests the ratchet judges, by the file's kind.
const judgedTest = {
  none: () => false,
  ordinary: () => true,
  typeTest: () => true,
  spec: () => true,
  helper: () => true,
  unrelated: () => false,
  witnessLinked: (added) => !routedBody(added),
  witnessUnlinked: (added) => !routedBody(added),
  knownDefectsLinked: (added) => added.form !== `fails`,
  knownDefectsConfig: () => true,
  knownDefectsUnlinked: () => true,
  oracle: () => true,
}

/** The reports that the new file owes. */
function freshReports(history) {
  const { kind, additions } = history.fresh
  return additions.flatMap((added, index) =>
    registers(added) && judgedTest[kind](added)
      ? [
          report(
            `adds`,
            freshFileOf(history),
            additionKey(
              added,
              shown(freshAddedTitle(added, index), added.quote),
              GROUP,
            ),
          ),
        ]
      : [],
  )
}

function predict(history) {
  const rows = rowsReports(history)
  const split = splitReports(history)
  const fresh = freshReports(history)
  const all = [...rows, ...split, ...fresh]
  const outcome = (lines, failing) => ({
    exit: lines.length > 0 ? failing : 0,
    reports: [...lines].sort(),
  })
  const hook = (lines, notice = `none`) => ({ ...outcome(lines, 2), notice })
  if (!history.installed) {
    const skipped = outcome([`skipped`], 1)
    return {
      edit: hook([], `skipped`),
      changed: skipped,
      named: skipped,
      ci: skipped,
      direct: skipped,
      stop: hook([], history.stopActive ? `none` : `skipped`),
    }
  }
  const edited = { rows, fresh, split }[history.hookTarget]
  // A new oracle file that calls `it` or `test` outside `oracleProperty`
  // gets an `oracle/no-unit-test` report (maintainer decision, 2026-11-11;
  // the plugin reports a conditional `test.skip` there too). Every path that
  // lints the file fails for that report, beside the ratchet's own; its lines
  // are set aside here. CI runs `pnpm lint:oracles`, whose first command
  // lints every oracle file, so it fails there before the ratchet runs.
  const oracleFails =
    history.fresh.kind === `oracle` && history.fresh.additions.length > 0
  const linted = (lines, failing, lints = oracleFails) => ({
    exit: lines.length > 0 || lints ? failing : 0,
    reports: [...lines].sort(),
  })
  return {
    edit: {
      ...linted(edited, 2, oracleFails && history.hookTarget === `fresh`),
      notice: `none`,
    },
    changed: linted(all, 1),
    // The pre-commit hook judges the index. When rows' changes are not
    // staged, the index holds rows as at the merge-base, so a test in the
    // split file is a copy of it.
    named: linted(
      [
        ...(history.stagedFresh ? fresh : []),
        ...(history.stagedRows ? split : splitReports(history, true)),
        ...(history.stagedRows ? rows : []),
      ],
      1,
      // The lint reports every oracle file that a staged module reaches
      // (scripts.lint-scope), so the new oracle file is linted when it is
      // staged, or when it imports the fixture module that every commit here
      // stages.
      oracleFails && (history.stagedFresh || history.fresh.imports === `local`),
    ),
    ci: oracleFails ? { exit: 1, reports: [] } : outcome(all, 1),
    direct: outcome(all, 1),
    stop: history.stopActive ? hook([]) : { ...linted(all, 2), notice: `none` },
  }
}

// -- 3. Driver ----------------------------------------------------------------
//
// The driver renders every file at base and at head, commits the base, writes
// the head into the working tree, and runs the five paths concurrently. Each
// path's stderr lines are read back into the model's form. A line from an
// oracle lint rule is set aside, and a line that is neither a report nor known
// framing is kept as `unexpected`, so a crash or a new kind of report fails.

const CALLEE = {
  it: `it`,
  test: `test`,
  skip: `it.skip`,
  fails: `it.fails`,
}

const isTypeScript = (ext) => /^[cm]?tsx?$/.test(ext)

/**
 * How a module writes its registrations: `prefix` is a namespace import's
 * name and dot, `jsx` puts JSX in each body, and `types` allows a TypeScript
 * cast.
 */
function styleOf({ module, imports, ext = `ts` }) {
  const prefix =
    imports === `namespace` && module !== `local`
      ? module === `playwright`
        ? `pw.`
        : `vt.`
      : ``
  // TypeScript's own extensions forbid JSX; JavaScript's forbid casts.
  return { prefix, jsx: !/^[cm]?ts$/.test(ext), types: isTypeScript(ext) }
}

/**
 * A registration's text. `routed` is how its test reaches `oracleRoute`, as
 * the grammar's `routed` draws it.
 *
 * @param {boolean | string} [routed]
 */
function registration(
  form,
  title,
  quoting,
  body,
  style,
  routed = false,
  look = `plain`,
) {
  const { prefix } = style
  // A condition that is not a literal, as `test.skip(isWebKit, reason)` has.
  if (form === `condition`) return `${prefix}test.skip(1 > 0, 'not here')`
  // A constant's name comes from the test's position, the title's first word,
  // so a renamed test keeps its constants and changes their value.
  const id = title.split(` `)[0]
  const constants = quoting === `named` || quoting === `namedCast`
  const named = constants ? `${id}Title` : titleText(title, quoting)
  const statements = [
    ...(routed === true || (routed === `cast` && !style.types)
      ? [`oracleRoute('fixed history')`]
      : []),
    ...(routed === `cast` && style.types
      ? [`;(oracleRoute as typeof oracleRoute)('fixed history')`]
      : []),
    ...(routed === `nested`
      ? [`const unusedRoute = () => oracleRoute('fixed history')`]
      : []),
    ...(form === `each` || form === `table` ? [] : [`const value = 1`]),
    `const label = '${look === `respace` ? `a  b` : `a b`}'`,
    // JSX where the file may hold it, and otherwise a TypeScript cast that a
    // JSX parser rejects.
    ...(style.jsx ? [`const node = <b />`] : [`const typed = <number>value`]),
    `expect(value).toBe(${body})`,
  ]
  const block =
    look === `reformat`
      ? statements.map((line) => `\n      ${line}\n`).join(``)
      : statements.map((line) => `  ${line}\n`).join(``)
  const parameter =
    form === `each` ? `(value)` : form === `table` ? `({ value })` : `()`
  const testFunction = `${parameter} => {\n${block}}`
  // The test function, inline or in a constant, and any argument after it.
  const tail = [
    !constants
      ? testFunction
      : quoting === `namedCast` && style.types
        ? `${id}Check as typeof ${id}Check`
        : `${id}Check`,
    ...(routed === `argument` ? [`oracleRoute('fixed history')`] : []),
  ].join(`, `)
  const declarations = constants
    ? `const ${id}Title = '${title}'\nconst ${id}Check = ${testFunction}\n`
    : ``
  // Another function's declaration of the same name, after the test.
  const shadow = constants
    ? `\nfunction ${id}Shadow() {\n  const ${id}Check = () => {}\n}`
    : ``
  if (form === `each`)
    return `${declarations}${prefix}it.each([1, 2])(${named}, ${tail})${shadow}`
  if (form === `table`)
    return `${declarations}${prefix}it.each\`\n  value\n  \${1}\n  \${2}\n\`(${named}, ${tail})${shadow}`
  const callee =
    form === `alias`
      ? `check`
      : form === `extended`
        ? `checked`
        : // A leading semicolon keeps a cast from calling the line before it.
          form === `cast`
          ? style.types
            ? `;(${prefix}it as typeof ${prefix}it)`
            : `;(${prefix}it)`
          : `${prefix}${CALLEE[form]}`
  return `${declarations}${callee}(${named}, ${tail})${shadow}`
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
function moduleText({
  module,
  imports,
  linked,
  top,
  groups,
  forms,
  style,
  routed = false,
  trailing = [],
}) {
  const header = routed
    ? [`import { oracleRoute } from '@tanstack/oracles/route'`]
    : []
  const framework = module === `playwright` ? `@playwright/test` : `vitest`
  const source = imports === `local` ? `./fixtures` : framework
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
    if (imports === `namespace`)
      header.push(
        `import * as ${style.prefix.slice(0, -1)} from '${framework}'`,
      )
    else if (imports !== `globals`)
      header.push(
        module === `playwright`
          ? `import { expect, it, test } from '${source}'`
          : `import { describe, expect, it, test } from '${source}'`,
      )
    if (forms.has(`alias`))
      header.push(
        `import { it as check } from '${imports === `local` ? source : framework}'`,
      )
    if (linked !== undefined)
      header.push(`import { rowsCheck } from '${linked}'`)
    if (forms.has(`extended`))
      header.push(`const checked = ${style.prefix}test.extend({})`)
  }
  const describe = `${style.prefix}${module === `playwright` ? `test.describe` : `describe`}`
  const blocks = groups
    .filter(({ tests, always }) => always || tests.length > 0)
    .map(
      ({ name, tests }) =>
        `${describe}('${name}', () => {\n${tests.map(indent).join(`\n\n`)}\n})`,
    )
  return [...header, ...top, ...blocks, ...trailing].join(`\n\n`) + `\n`
}

function rowsText(history, isHead) {
  const { rows } = history
  const style = styleOf(rows)
  const top = []
  const group = []
  const extra = []
  const forms = new Set()
  rows.tests.forEach((test, index) => {
    const into = test.inDescribe ? group : top
    const title = baseTitle(test, index)
    if (!isHead) {
      into.push(registration(test.form, title, test.quote, 1, style))
      return
    }
    if (test.fate === `remove` || test.fate === `move`) return
    if (test.fate === `rename`) {
      into.push(
        registration(
          test.form,
          renamedTitle(test, index),
          test.quote,
          1,
          style,
        ),
      )
      return
    }
    into.push(
      registration(
        test.form,
        title,
        test.quote,
        test.fate === `change` ? 2 : 1,
        style,
        false,
        test.fate === `respace` || test.fate === `reformat`
          ? test.fate
          : `plain`,
      ),
    )
    if (test.fate === `duplicate`)
      into.push(registration(test.form, title, test.quote, 1, style))
  })
  if (isHead) {
    rows.additions.forEach((added, index) => {
      forms.add(added.form)
      const into =
        added.where === `top` ? top : added.where === `describe` ? group : extra
      into.push(
        registration(
          added.form,
          rowsAddedTitle(added, index),
          added.quote,
          3,
          style,
          added.routed,
        ),
      )
    })
  }
  const text = moduleText({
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
    style,
    routed: isHead && rows.additions.some((added) => added.routed),
    // A module-level constant with a describe-local test function's name,
    // after the block, which the test does not use.
    trailing: rows.tests
      .map((test, index) => ({ test, id: `t${index}` }))
      .filter(
        ({ test }) =>
          test.inDescribe &&
          (test.quote === `named` || test.quote === `namedCast`),
      )
      .map(({ id }) => `const ${id}Check = () => {}`),
  })
  // An unclosed call, which no parser accepts.
  return isHead && rows.broken ? `${text}\nconst unfinished = (\n` : text
}

/**
 * The split file, which holds the tests that rows moved out or copied,
 * unchanged, written as rows is.
 */
function splitText(history) {
  const { rows } = history
  const style = styleOf(rows)
  const top = []
  const group = []
  rows.tests.forEach((test, index) => {
    if (test.fate !== `move` && test.fate !== `copy`) return
    ;(test.inDescribe ? group : top).push(
      registration(test.form, baseTitle(test, index), test.quote, 1, style),
    )
  })
  if (top.length + group.length === 0) return undefined
  return moduleText({
    module: rows.module,
    imports: rows.imports,
    top,
    groups: [{ name: GROUP, tests: group }],
    forms: new Set(),
    style,
  })
}

function freshText(history) {
  const { kind, imports: drawn, additions } = history.fresh
  const spec = KINDS[kind]
  if (spec === undefined) return undefined
  // A module that is not a test file takes its names from the framework.
  const imports = spec.framework ? `named` : drawn
  const style = styleOf({ module: spec.module, imports })
  const top = []
  const group = []
  const extra = []
  const forms = new Set()
  additions.forEach((added, index) => {
    forms.add(added.form)
    const into =
      added.where === `top` ? top : added.where === `describe` ? group : extra
    into.push(
      registration(
        added.form,
        freshAddedTitle(added, index),
        added.quote,
        3,
        style,
        added.routed,
      ),
    )
  })
  return moduleText({
    module: spec.module,
    imports,
    linked: spec.linked,
    top,
    groups: [
      { name: GROUP, tests: group },
      { name: EXTRA, tests: extra },
    ],
    forms,
    style,
    routed: additions.some((added) => added.routed),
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
    rows.broken ||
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
const skippedLine =
  /^oracle lint skipped: dependencies are not installed in <repo>; run pnpm install$/
const unparsedLine =
  /^(\S+?): could not be parsed, so its tests were not judged \(.*\) \(unit-test-ratchet\)$/
const ruleLine = / \(oracle\/[\w-]+\)$/
// The lines that frame a report: the hook's header and footer, and the line
// that names a plugin installed outside the checkout.
const framing = [
  /^Oracle lint reports /,
  /^See "Changing behavior in an oracle-owned area" in AGENTS\.md\.$/,
  /^oracle lint used the plugin installed at /,
]

/**
 * A path's stderr as model lines. The repository's paths are replaced, so an
 * unexpected line, such as a crash, reads the same in every run.
 */
function reportsOf(stderr, directory) {
  return stderr
    .split(`${directory}-link`)
    .join(`<repo>`)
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
      if (skippedLine.test(line)) return `skipped`
      const unparsed = unparsedLine.exec(line)
      if (unparsed !== null) return `unparsed|${unparsed[1]}`
      const test = testLine.exec(line)
      if (test === null) return `unexpected|${line}`
      const [, file, verb, key, guidance] = test
      const guided = guidance.includes(COVERAGE_MAP) ? `guided` : `unguided`
      return `${verb}|${file}|${JSON.parse(key)}|${guided}`
    })
    .sort()
}

/**
 * The ratchet's commands that the repository's lint-staged configuration
 * gives for `files`, matched by lint-staged's own matcher.
 */
async function preCommitCommands(directory, files, configFile) {
  const [{ default: config }, { generateTasks }] = await Promise.all([
    import(pathToFileURL(configFile).href),
    import(
      pathToFileURL(
        join(repoRoot, `node_modules/lint-staged/lib/generateTasks.js`),
      ).href
    ),
  ])
  return generateTasks({ config, cwd: directory, files })
    .filter(({ fileList }) => fileList.length > 0)
    .flatMap(({ commands, fileList }) => [commands(fileList)].flat())
    .filter((command) => command.startsWith(`node ${FEEDBACK} `))
}

/**
 * Runs the five paths in a fresh repository. `mutant` names a script and a
 * replacement that must match exactly once; the copy under test carries it.
 */
async function observePaths(history, mutant) {
  const directory = mkdtempSync(join(work, `r`))
  // Another spelling of the checkout's path, which a harness can pass.
  const link = `${directory}-link`
  const git = (...args) =>
    run(
      `git`,
      [
        `-c`,
        `user.name=oracle`,
        `-c`,
        `user.email=oracle@example.invalid`,
        // The user's own hooks do not belong to the experiment.
        `-c`,
        `core.hooksPath=/dev/null`,
        ...args,
      ],
      { cwd: directory, encoding: `utf8` },
    )
  const write = (file, text) => {
    mkdirSync(join(directory, file, `..`), { recursive: true })
    writeFileSync(join(directory, file), text)
  }
  const { rows } = history
  const split = splitFile(rows.ext)
  // A file's text, with the mutant's replacement when it names the file.
  const mutated = (file, text) => {
    if (mutant?.file !== file) return text
    if (text.split(mutant.find).length !== 2)
      throw new Error(`mutant ${mutant.id} must match exactly once`)
    return text.replace(mutant.find, mutant.replace)
  }
  try {
    symlinkSync(directory, link)
    await git(`init`, `-q`, `-b`, `main`)
    write(
      `package.json`,
      JSON.stringify({
        name: `root`,
        type: `module`,
        scripts: { 'lint:oracles': mutated(`package.json`, CI_COMMAND) },
      }),
    )
    write(`.gitignore`, `node_modules\n`)
    for (const script of SCRIPTS) {
      const source = join(repoRoot, script)
      // Before the check exists, its paths observe its absence.
      if (!existsSync(source)) continue
      write(script, mutated(script, readFileSync(source, `utf8`)))
    }
    write(
      LINT_STAGED,
      mutated(LINT_STAGED, readFileSync(join(repoRoot, LINT_STAGED), `utf8`)),
    )
    write(SETTINGS, SETTINGS_TEXT)
    write(
      ORACLE_MODULE,
      `export function rowsCheck(value) {\n  return value\n}\n`,
    )
    for (const module of [`vitest`, `playwright`])
      write(FIXTURES[module], FIXTURE_TEXT[module])
    write(rowsFile(rows.ext), rowsText(history, false))
    if (history.mainMerge !== `none`)
      write(MAIN_FILE, mainText(history.mainMerge, false))
    await git(`add`, `-A`)
    await git(`commit`, `-q`, `-m`, `base`)
    if (history.installed)
      symlinkSync(
        join(repoRoot, `node_modules`),
        join(directory, `node_modules`),
      )
    // Main moves on with its own test change, and the branch merges it
    // without committing: the merge stages main's file.
    if (history.mainMerge !== `none`) {
      await git(`checkout`, `-q`, `-b`, `topic`)
      await git(`checkout`, `-q`, `main`)
      write(MAIN_FILE, mainText(history.mainMerge, true))
      await git(`add`, `-A`)
      await git(`commit`, `-q`, `-m`, `main`)
      await git(`checkout`, `-q`, `topic`)
      await git(`merge`, `-q`, `--no-commit`, `--no-ff`, `main`)
    }

    if (rows.fate !== `edited`) rmSync(join(directory, rowsFile(rows.ext)))
    if (rows.fate !== `deleted`)
      write(rowsHeadFile(rows), rowsText(history, true))
    const splitHead = splitText(history)
    if (splitHead !== undefined) write(split, splitHead)
    const fresh = freshText(history)
    const freshFile =
      KINDS[history.fresh.kind] === undefined
        ? KINDS.ordinary.file
        : freshFileOf(history)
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
      split,
    }[history.hookTarget]
    const hookRoot = history.hookSpelling === `link` ? link : directory
    // The files that a commit stages: an unchanged fixture module, so the
    // list is never empty, and the changed files that still exist, with rows
    // left out unless the history stages it. The pre-commit hook passes them
    // through the repository's lint-staged configuration, under the spelling
    // of the checkout's path that the history draws.
    const stagedFiles = [
      FIXTURES.vitest,
      history.mainMerge === `none` ? undefined : MAIN_FILE,
      fresh !== undefined && history.stagedFresh ? freshFile : undefined,
      splitHead !== undefined ? split : undefined,
      history.stagedRows && rows.fate !== `deleted` && changesRows(rows)
        ? rowsHeadFile(rows)
        : undefined,
    ].filter((file) => file !== undefined)
    // The commit stages those files, and rows' deletion or rename when it
    // stages rows; any other change stays in the working tree only.
    await git(
      `add`,
      `-A`,
      `--`,
      ...stagedFiles,
      ...(history.stagedRows && changesRows(rows) ? [rowsFile(rows.ext)] : []),
    )
    const staged = stagedFiles.map((file) => join(hookRoot, file))
    // lint-staged names files under its own directory, so a pre-commit hook
    // that runs under the symlink passes that spelling.
    const preCommit = await preCommitCommands(
      hookRoot,
      staged,
      join(directory, LINT_STAGED),
    )
    const shell = (command) =>
      new Promise((resolve, reject) => {
        execFile(
          SHELL,
          [`-c`, command],
          { cwd: directory, encoding: `utf8`, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error !== null && typeof error.code !== `number`) reject(error)
            else resolve({ code: error?.code ?? 0, stdout, stderr })
          },
        )
      })
    const [edit, changed, named, ci, stop, direct] = await Promise.all([
      node(
        [FEEDBACK, `--format=claude`, `--event=edit`],
        JSON.stringify({
          cwd: hookRoot,
          tool_input: { file_path: join(hookRoot, hookFile) },
        }),
      ),
      node([FEEDBACK, `--format=text`]),
      // Each command that lint-staged would run, in order; a failure stops it.
      preCommit.reduce(
        async (previous, command) => {
          const result = await previous
          return result.code === 0 ? shell(command) : result
        },
        Promise.resolve({ code: 0, stdout: ``, stderr: `` }),
      ),
      shell(mutated(`package.json`, CI_COMMAND)),
      node(
        [FEEDBACK, `--format=claude`, `--event=stop`],
        JSON.stringify({
          cwd: directory,
          stop_hook_active: history.stopActive,
        }),
      ),
      // The check run on its own, as its header documents.
      node([CHECK]),
    ])
    const observed = ({ code, stderr }) => ({
      exit: code,
      reports: reportsOf(stderr, directory),
    })
    // A hook hands a line that it cannot act on to the agent as JSON on
    // stdout, beside its exit status and stderr.
    const hooked = (result) => ({
      ...observed(result),
      notice: result.stdout.includes(`oracle lint skipped: dependencies`)
        ? `skipped`
        : `none`,
    })
    return {
      edit: hooked(edit),
      changed: observed(changed),
      named: observed(named),
      ci: observed(ci),
      stop: hooked(stop),
      direct: observed(direct),
    }
  } finally {
    rmSync(link, { force: true })
    rmSync(directory, { recursive: true, force: true })
  }
}

// -- 4. Comparison ------------------------------------------------------------

const LAW = `ratchet`

function compare(actual, expected) {
  for (const path of [`edit`, `changed`, `named`, `ci`, `stop`, `direct`]) {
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
  // Without an install, nothing is judged.
  if (!history.installed) return new Set([`not-installed`])
  const states = new Set()
  const live = rows.fate !== `deleted` && !rows.broken
  const { tests, additions } = rows
  const rowsOwe = live && rowsReports(history).length > 0
  const owed = [
    ...rowsReports(history),
    ...splitReports(history),
    ...freshReports(history),
  ]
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
  const freshTests = fresh.additions.filter(registers)
  add(
    `linked-witness`,
    fresh.kind === `witnessLinked` && freshTests.some(routedBody),
  )
  add(
    `unlinked-witness`,
    fresh.kind === `witnessUnlinked` &&
      freshTests.some((added) => !routedBody(added)),
  )
  add(
    `unrouted-linked-witness`,
    fresh.kind === `witnessLinked` &&
      freshTests.some((added) => !routedBody(added)),
  )
  add(
    `config-only-known-defect`,
    fresh.kind === `knownDefectsConfig` &&
      fresh.additions.some((added) => added.form === `fails`),
  )
  add(
    `routed-outside-witness`,
    live && additions.some((added) => routedBody(added) && registers(added)),
  )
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
  add(`copied-test`, live && tests.some((test) => test.fate === `copy`))
  add(
    `copied-beside-renamed-group`,
    live &&
      rows.groupRenamed &&
      history.hookTarget === `split` &&
      tests.some((test) => test.inDescribe && test.fate === `copy`),
  )
  add(
    `copied-from-renamed-file`,
    rows.fate === `renamed` &&
      !rows.broken &&
      history.hookTarget === `split` &&
      tests.some((test) => test.fate === `copy`),
  )
  add(
    `table-registration`,
    live && additions.some((added) => added.form === `table`),
  )
  add(
    `cast-callee`,
    live &&
      isTypeScript(rows.ext) &&
      additions.some((added) => added.form === `cast`),
  )
  add(
    `conditional-skip`,
    live && additions.some((added) => added.form === `condition`),
  )
  add(
    `computed-title`,
    live &&
      additions.some((added) => added.quote === `computed` && registers(added)),
  )
  add(`namespace-import`, rowsOwe && rows.imports === `namespace`)
  add(`jsx-in-javascript`, rowsOwe && rows.ext === `js`)
  add(`unparsed-file`, rows.fate !== `deleted` && rows.broken)
  add(
    `moved-out-of-unparsed-file`,
    rows.fate !== `deleted` &&
      rows.broken &&
      tests.some((test) => test.fate === `move`),
  )
  add(
    `moved-out-of-renamed-unparsed-file`,
    rows.fate === `renamed` &&
      rows.broken &&
      tests.some((test) => test.fate === `move`),
  )
  add(
    `respaced-literal`,
    live && !rows.groupRenamed && tests.some((test) => test.fate === `respace`),
  )
  add(
    `reformatted-test`,
    live && tests.some((test) => test.fate === `reformat`),
  )
  add(
    `unstaged-move`,
    !history.stagedRows &&
      rows.fate !== `deleted` &&
      tests.some((test) => test.fate === `move`),
  )
  add(
    `linked-hook-path`,
    history.hookSpelling === `link` && predict(history).edit.exit !== 0,
  )
  add(`stop-blocks`, !history.stopActive && owed.length > 0)
  add(`stop-released`, history.stopActive && owed.length > 0)
  add(
    `named-test-function`,
    live &&
      additions.some((added) => added.quote === `named` && registers(added)),
  )
  add(
    `named-function-changed`,
    live &&
      !rows.groupRenamed &&
      tests.some((test) => test.quote === `named` && test.fate === `change`),
  )
  add(
    `retitled-constant`,
    live &&
      tests.some(
        (test) =>
          (test.quote === `named` || test.quote === `namedCast`) &&
          test.fate === `rename`,
      ),
  )
  add(
    `cast-named-function`,
    live &&
      isTypeScript(rows.ext) &&
      !rows.groupRenamed &&
      tests.some(
        (test) => test.quote === `namedCast` && test.fate === `change`,
      ),
  )
  add(
    `cast-route-in-witness`,
    (fresh.kind === `witnessLinked` || fresh.kind === `witnessUnlinked`) &&
      freshTests.some((added) => added.routed === `cast`),
  )
  add(
    `nested-route-in-witness`,
    (fresh.kind === `witnessLinked` || fresh.kind === `witnessUnlinked`) &&
      freshTests.some((added) => added.routed === `nested`),
  )
  add(
    `route-outside-the-body`,
    (fresh.kind === `witnessLinked` || fresh.kind === `witnessUnlinked`) &&
      freshTests.some((added) => added.routed === `argument`),
  )
  add(
    `quoted-file-name`,
    history.freshName === `unicode` &&
      history.stagedFresh &&
      freshReports(history).length > 0,
  )
  add(
    `quoted-untracked-name`,
    history.freshName === `unicode` &&
      !history.stagedFresh &&
      freshReports(history).length > 0,
  )
  add(
    `linked-pre-commit-path`,
    history.hookSpelling === `link` && predict(history).named.exit !== 0,
  )
  add(
    `jsx-or-mts-file`,
    history.stagedRows && rowsOwe && [`jsx`, `mts`].includes(rows.ext),
  )
  add(
    `oracle-fails-first`,
    fresh.kind === `oracle` && fresh.additions.some(registers),
  )
  add(`main-merge-added`, history.mainMerge === `added`)
  add(`main-merge-changed`, history.mainMerge === `changed`)
  add(
    `oracle-lint-without-a-test`,
    fresh.kind === `oracle` &&
      fresh.additions.length > 0 &&
      !fresh.additions.some(registers),
  )
  return states
}

const ADDED = {
  form: `it`,
  quote: `single`,
  word: `alpha`,
  where: `top`,
  routed: false,
}

const withRows = (history, changes) => ({
  ...history,
  installed: true,
  rows: {
    ...history.rows,
    fate: history.rows.fate === `deleted` ? `edited` : history.rows.fate,
    broken: false,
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
  installed: true,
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
    // A literal title and an inline test function, so the call's own text is
    // the only text that changes.
    build: (history) =>
      withFirstTest(
        history,
        { inDescribe: true, fate: `change`, quote: `single` },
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
    // The whole branch only removes a test, so no path owes a report.
    build: (history) => ({
      ...withRows(history, {
        fate: `edited`,
        groupRenamed: false,
        additions: [],
        tests: history.rows.tests.map((test, index) => ({
          ...test,
          fate: index === 0 ? `remove` : `keep`,
        })),
      }),
      fresh: { ...history.fresh, kind: `none` },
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
    build: (history) =>
      withFresh(history, `witnessLinked`, { form: `test`, routed: true }),
  },
  {
    name: `unrouted-linked-witness`,
    build: (history) => withFresh(history, `witnessLinked`, { form: `test` }),
  },
  {
    name: `config-only-known-defect`,
    build: (history) =>
      withFresh(history, `knownDefectsConfig`, { form: `fails` }),
  },
  {
    name: `routed-outside-witness`,
    build: (history) => withAddition(history, { routed: true }),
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
  {
    name: `copied-test`,
    build: (history) => ({
      ...withFirstTest(history, { fate: `copy` }),
      hookTarget: `split`,
    }),
  },
  {
    name: `copied-beside-renamed-group`,
    build: (history) => ({
      // Rows stays at its path, so the copy's only rival is its own file.
      ...withFirstTest(
        history,
        { inDescribe: true, fate: `copy` },
        { groupRenamed: true, fate: `edited` },
      ),
      hookTarget: `split`,
    }),
  },
  {
    name: `copied-from-renamed-file`,
    build: (history) => ({
      ...withFirstTest(history, { fate: `copy` }, { fate: `renamed` }),
      hookTarget: `split`,
    }),
  },
  {
    name: `table-registration`,
    build: (history) => withAddition(history, { form: `table` }),
  },
  {
    name: `cast-callee`,
    build: (history) =>
      withAddition(
        history,
        { form: `cast` },
        { ext: isTypeScript(history.rows.ext) ? history.rows.ext : `ts` },
      ),
  },
  {
    name: `conditional-skip`,
    build: (history) => withAddition(history, { form: `condition` }),
  },
  {
    name: `computed-title`,
    build: (history) => withAddition(history, { quote: `computed` }),
  },
  {
    name: `namespace-import`,
    build: (history) => withAddition(history, {}, { imports: `namespace` }),
  },
  {
    name: `jsx-in-javascript`,
    build: (history) => withAddition(history, {}, { ext: `js` }),
  },
  {
    name: `unparsed-file`,
    build: (history) => ({
      ...withRows(history, { broken: true }),
      hookTarget: `rows`,
    }),
  },
  {
    name: `linked-hook-path`,
    build: (history) => ({
      ...withAddition(history, {}),
      hookTarget: `rows`,
      hookSpelling: `link`,
    }),
  },
  {
    name: `stop-blocks`,
    build: (history) => ({ ...withAddition(history, {}), stopActive: false }),
  },
  {
    name: `stop-released`,
    build: (history) => ({ ...withAddition(history, {}), stopActive: true }),
  },
  {
    name: `named-test-function`,
    build: (history) => withAddition(history, { quote: `named` }),
  },
  {
    name: `named-function-changed`,
    // Inside the describe block, beside a module-level constant of the same
    // name that the module declares after it.
    build: (history) =>
      withFirstTest(
        history,
        { quote: `named`, fate: `change`, inDescribe: true },
        { groupRenamed: false },
      ),
  },
  {
    name: `moved-out-of-unparsed-file`,
    // Rows keeps its path, so the file that does not parse holds its tests.
    build: (history) => ({
      ...withFirstTest(
        history,
        { fate: `move` },
        { broken: true, fate: `edited` },
      ),
      hookTarget: `split`,
    }),
  },
  {
    // Its merge-base tests stay under the old path, which reads as deleted.
    name: `moved-out-of-renamed-unparsed-file`,
    build: (history) => ({
      ...withFirstTest(
        history,
        { fate: `move` },
        { broken: true, fate: `renamed` },
      ),
      hookTarget: `split`,
    }),
  },
  {
    name: `respaced-literal`,
    build: (history) =>
      withFirstTest(history, { fate: `respace` }, { groupRenamed: false }),
  },
  {
    name: `reformatted-test`,
    build: (history) => withFirstTest(history, { fate: `reformat` }),
  },
  {
    name: `unstaged-move`,
    build: (history) => ({
      ...withFirstTest(history, { fate: `move` }),
      stagedRows: false,
    }),
  },
  {
    name: `retitled-constant`,
    build: (history) =>
      withFirstTest(history, { quote: `named`, fate: `rename` }),
  },
  {
    name: `cast-named-function`,
    build: (history) =>
      withFirstTest(
        history,
        { quote: `namedCast`, fate: `change` },
        {
          groupRenamed: false,
          ext: isTypeScript(history.rows.ext) ? history.rows.ext : `ts`,
        },
      ),
  },
  {
    name: `cast-route-in-witness`,
    build: (history) =>
      withFresh(history, `witnessLinked`, { form: `test`, routed: `cast` }),
  },
  {
    name: `nested-route-in-witness`,
    build: (history) =>
      withFresh(history, `witnessLinked`, { form: `test`, routed: `nested` }),
  },
  {
    name: `route-outside-the-body`,
    build: (history) =>
      withFresh(history, `witnessLinked`, {
        form: `test`,
        routed: `argument`,
      }),
  },
  {
    name: `quoted-file-name`,
    build: (history) => ({
      ...withFresh(history, `ordinary`, {}),
      freshName: `unicode`,
      stagedFresh: true,
    }),
  },
  {
    name: `quoted-untracked-name`,
    build: (history) => ({
      ...withFresh(history, `ordinary`, {}),
      freshName: `unicode`,
      stagedFresh: false,
    }),
  },
  {
    name: `linked-pre-commit-path`,
    build: (history) => ({
      ...withAddition(history, {}),
      stagedRows: true,
      hookSpelling: `link`,
    }),
  },
  {
    name: `jsx-or-mts-file`,
    build: (history) => ({
      ...withAddition(
        history,
        {},
        { ext: history.rows.ext === `jsx` ? `jsx` : `mts` },
      ),
      stagedRows: true,
    }),
  },
  {
    name: `oracle-lint-without-a-test`,
    build: (history) => ({
      ...withFresh(history, `oracle`, { form: `condition` }),
      hookTarget: `fresh`,
    }),
  },
  {
    name: `oracle-fails-first`,
    build: (history) => withFresh(history, `oracle`, {}),
  },
  // A merge of main in progress, beside a test that the branch adds.
  ...[`added`, `changed`].map((mainMerge) => ({
    name: `main-merge-${mainMerge}`,
    build: (history) => ({
      ...withAddition(history, {}),
      stagedRows: true,
      mainMerge,
    }),
  })),
  {
    name: `not-installed`,
    build: (history) => ({ ...withAddition(history, {}), installed: false }),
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
      {
        form: `it`,
        quote: `template`,
        word: `alpha`,
        where: `new-describe`,
        routed: false,
      },
      {
        form: `it`,
        quote: `template`,
        word: `beta`,
        where: `new-describe`,
        routed: false,
      },
    ],
    fate: `edited`,
    broken: false,
  },
  fresh: { kind: `none`, imports: `named`, additions: [] },
  stagedRows: true,
  hookTarget: `rows`,
  hookSpelling: `real`,
  freshName: `ascii`,
  stagedFresh: true,
  stopActive: false,
  installed: true,
  mainMerge: `none`,
}

// The histories that the review of 2026-12-09 reported, in this grammar. Each
// failed on the check before its repair, and each stays as a regression.
const reviewed = {
  rows: { ...reportedPullRequest.rows, additions: [], tests: [] },
  fresh: { kind: `none`, imports: `named`, additions: [] },
  stagedRows: true,
  hookTarget: `rows`,
  hookSpelling: `real`,
  freshName: `ascii`,
  stagedFresh: true,
  stopActive: false,
  installed: true,
  mainMerge: `none`,
}
const reviewedTest = {
  form: `it`,
  quote: `single`,
  word: `alpha`,
  inDescribe: true,
  fate: `keep`,
}
const reviewedAddition = {
  form: `it`,
  quote: `single`,
  word: `alpha`,
  where: `top`,
  routed: false,
}
const reviewedHistories = [
  {
    name: `a copy in a new file beside a test whose describe was renamed`,
    history: {
      ...reviewed,
      rows: {
        ...reviewed.rows,
        tests: [{ ...reviewedTest, fate: `copy` }],
        groupRenamed: true,
      },
      hookTarget: `split`,
    },
  },
  {
    name: `an it.each template table added`,
    history: {
      ...reviewed,
      rows: {
        ...reviewed.rows,
        tests: [reviewedTest],
        additions: [{ ...reviewedAddition, form: `table` }],
      },
    },
  },
  {
    name: `a test added through a symlinked hook path`,
    history: {
      ...reviewed,
      rows: {
        ...reviewed.rows,
        tests: [reviewedTest],
        additions: [reviewedAddition],
      },
      hookSpelling: `link`,
    },
  },
  {
    name: `a test added to a JavaScript test file with JSX`,
    history: {
      ...reviewed,
      rows: {
        ...reviewed.rows,
        ext: `js`,
        tests: [reviewedTest],
        additions: [reviewedAddition],
      },
    },
  },
  {
    name: `a test added in a checkout without an install`,
    history: {
      ...reviewed,
      rows: {
        ...reviewed.rows,
        tests: [reviewedTest],
        additions: [reviewedAddition],
      },
      installed: false,
    },
  },
  {
    name: `an unrouted test beside a routed one in a witness file`,
    history: {
      ...reviewed,
      rows: { ...reviewed.rows, tests: [reviewedTest] },
      fresh: {
        kind: `witnessUnlinked`,
        imports: `named`,
        additions: [
          { ...reviewedAddition, form: `test`, routed: true },
          { ...reviewedAddition, form: `test`, word: `beta` },
        ],
      },
      hookTarget: `fresh`,
    },
  },
]

// Source mutants run a copy of the scripts under test, with one find replaced,
// through the same driver and comparison. A find must match exactly once, so a
// stale mutant fails instead of passing. Each one is a plausible wrong design,
// bound to the constructed history where it differs from the law.
const mutants = [
  {
    id: `identity-without-source`,
    history: { constructed: `changed-nested` },
    file: CHECK,
    find: `          source: [
            node,`,
    replace: `          source: [`,
  },
  {
    id: `top-level-tests-only`,
    history: { constructed: `added-in-describe` },
    file: CHECK,
    find: `        visit(
          node.arguments,`,
    replace: `        void (
          node.arguments,`,
  },
  {
    id: `copies-match-one-base-test`,
    history: { constructed: `duplicated` },
    file: CHECK,
    find: `waiting.get(signature(test))?.shift()`,
    replace: `waiting.get(signature(test))?.at(0)`,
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
    find: `const role = ROLES[imported]`,
    replace: `const role = ROLES[specifier.local.name]`,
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
    find: `if (name.includes(\`-witness.\`)) return test.routed`,
    replace: `if (name.includes(\`-witness.\`)) return true`,
  },
  {
    id: `witness-exempt-by-import`,
    history: { constructed: `unrouted-linked-witness` },
    file: CHECK,
    find: `if (name.includes(\`-witness.\`)) return test.routed`,
    replace: `if (name.includes(\`-witness.\`)) return linked || test.routed`,
  },
  {
    id: `witness-never-exempt`,
    history: { constructed: `linked-witness` },
    file: CHECK,
    find: `if (name.includes(\`-witness.\`)) return test.routed`,
    replace: `if (name.includes(\`-witness.\`)) return false`,
  },
  {
    id: `route-exempts-anywhere`,
    history: { constructed: `routed-outside-witness` },
    file: CHECK,
    find: `  const name = basename(file)
`,
    replace: `  const name = basename(file)
  if (test.routed) return true
`,
  },
  {
    id: `every-known-defect-exempt`,
    history: { constructed: `known-defect-plain` },
    file: CHECK,
    find: `name.includes(\`-known-defects.\`) && linked && test.fails`,
    replace: `name.includes(\`-known-defects.\`) && linked`,
  },
  {
    id: `known-defects-exempt-unlinked`,
    history: { constructed: `unlinked-known-defect` },
    file: CHECK,
    find: `name.includes(\`-known-defects.\`) && linked && test.fails`,
    replace: `name.includes(\`-known-defects.\`) && test.fails`,
  },
  {
    id: `fails-never-exempt`,
    history: { constructed: `known-defect-fails` },
    file: CHECK,
    find: `name.includes(\`-known-defects.\`) && linked && test.fails`,
    replace: `false`,
  },
  {
    id: `oracle-configuration-links`,
    history: { constructed: `config-only-known-defect` },
    file: CHECK,
    find: `!/^oracle-config(?:\\.|$)/.test(basename(source))`,
    replace: `true`,
  },
  {
    id: `moves-within-a-file-only`,
    history: { constructed: `moved-test` },
    file: CHECK,
    find: `const PASSES = [...LOCAL_PASSES, (test) => test.source]`,
    replace: `const PASSES = LOCAL_PASSES`,
  },
  {
    id: `identity-only`,
    history: { constructed: `renamed-group` },
    file: CHECK,
    find: `const PASSES = [...LOCAL_PASSES, (test) => test.source]`,
    replace: `const PASSES = LOCAL_PASSES.slice(0, 1)`,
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
    find: `changeable.get(test.key)?.pop() === undefined ? \`adds\` : \`changes\``,
    replace: `\`adds\``,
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
    // The edit hook names rows, which gains a test.
    history: { constructed: `linked-hook-path` },
    file: FEEDBACK,
    find: `if (scope === \`all\`) return { text: \`\`, failed: false }`,
    replace: `if (scope !== \`changed\`) return { text: \`\`, failed: false }`,
  },
  {
    id: `edit-judges-every-changed-file`,
    history: { constructed: `edit-beside-other-reports` },
    file: FEEDBACK,
    find: `        files: touched,
`,
    replace: ``,
  },
  {
    id: `copy-matches-across-files-first`,
    history: { constructed: `copied-beside-renamed-group` },
    file: CHECK,
    find: `  (test) => \`\${test.file}\\0\${test.source}\`,
`,
    replace: ``,
  },
  {
    id: `pool-in-load-order`,
    history: { constructed: `copied-from-renamed-file` },
    file: CHECK,
    find: `const files = [...entries].sort(byPath)`,
    replace: `const files = [...entries]`,
  },
  {
    id: `scoped-pool-is-the-scope`,
    history: { constructed: `edit-beside-other-reports` },
    file: CHECK,
    find: `scope !== undefined && unmatched(entries, LOCAL_PASSES).length > 0`,
    replace: `false`,
  },
  {
    id: `template-tables-not-followed`,
    history: { constructed: `table-registration` },
    file: CHECK,
    find: `else if (node.type === \`TaggedTemplateExpression\`) node = unwrap(node.tag)`,
    replace: `else if (false) node = unwrap(node.tag)`,
  },
  {
    id: `casts-not-unwrapped`,
    history: { constructed: `cast-callee` },
    file: CHECK,
    find: `let node = unwrap(callee)`,
    replace: `let node = callee`,
  },
  {
    id: `conditional-skip-registers`,
    history: { constructed: `conditional-skip` },
    file: CHECK,
    find: `if (second === undefined || (conditional && isTitle(second)))`,
    replace: `if (second === undefined)`,
  },
  {
    id: `computed-titles-blank`,
    history: { constructed: `computed-title` },
    file: CHECK,
    find: `  return text.slice(...argument.range)
`,
    replace: `  return \`\`
`,
  },
  {
    id: `namespace-imports-ignored`,
    history: { constructed: `namespace-import` },
    file: CHECK,
    find: `roles.set(specifier.local.name, \`namespace\`)`,
    replace: `void specifier`,
  },
  {
    id: `jsx-in-every-file`,
    history: { constructed: `new-test-file` },
    file: CHECK,
    find: `jsx: !/\\.[cm]?ts$/.test(file),`,
    replace: `jsx: true,`,
  },
  {
    id: `jsx-only-in-x-files`,
    history: { constructed: `jsx-in-javascript` },
    file: CHECK,
    find: `jsx: !/\\.[cm]?ts$/.test(file),`,
    replace: `jsx: /x$/.test(file),`,
  },
  {
    id: `parse-failures-silent`,
    history: { constructed: `unparsed-file` },
    file: CHECK,
    find: `return { file, base: baseTests, head: [], error }`,
    replace: `return { file, base: baseTests, head: [] }`,
  },
  {
    id: `cli-crashes-without-install`,
    history: { constructed: `not-installed` },
    file: CHECK,
    find: `  if (!isMain) throw error
`,
    replace: `  throw error
`,
  },
  {
    id: `hook-path-spelling-kept`,
    history: { constructed: `linked-hook-path` },
    file: FEEDBACK,
    find: `realSpelling(isAbsolute(file) ? file : resolve(base, file)),`,
    replace: `isAbsolute(file) ? file : resolve(base, file),`,
  },
  {
    id: `stop-skips-the-ratchet`,
    history: { constructed: `stop-blocks` },
    file: FEEDBACK,
    find: `if (scope === \`all\`) return { text: \`\`, failed: false }`,
    replace: `if (scope === \`all\` || options.event === \`stop\`) return { text: \`\`, failed: false }`,
  },
  {
    id: `stop-never-released`,
    history: { constructed: `stop-released` },
    file: FEEDBACK,
    find: `(event === \`stop\` && input.stop_hook_active === true)`,
    replace: `false`,
  },
  {
    id: `registration-needs-a-function`,
    history: { constructed: `named-test-function` },
    file: CHECK,
    find: `if (isTitle(first)) return \`test\``,
    replace: `if (isTitle(first)) return \`test\`
    if (!isFunction(second)) return undefined`,
  },
  {
    id: `named-functions-unread`,
    history: { constructed: `named-function-changed` },
    file: CHECK,
    find: `.map((argument) => bound(argument, call))`,
    replace: `.map((argument) => argument)`,
  },
  {
    id: `named-titles-unread`,
    history: { constructed: `named-test-function` },
    file: CHECK,
    find: `  const value = bound(argument)
`,
    replace: `  const value = argument
`,
  },
  {
    // The defect before the repair: a staged merge of main is judged against
    // the old merge-base, so main's own test changes read as the branch's.
    id: `merge-judged-against-old-base`,
    history: { constructed: `main-merge-changed` },
    file: CHECK,
    find: `  const base = judgedBase(root)
`,
    replace: `  const base = mergeBase(root)
`,
  },
  {
    id: `route-anywhere-in-the-call`,
    history: { constructed: `route-outside-the-body` },
    file: CHECK,
    find: `return run !== undefined && callsRoute(run.body)`,
    replace: `return callsRoute(call.arguments)`,
  },
  {
    id: `named-path-spelling-kept`,
    history: { constructed: `linked-pre-commit-path` },
    file: FEEDBACK,
    find: `positionals.map((file) => realSpelling(resolve(file))),`,
    replace: `positionals.map((file) => resolve(file)),`,
  },
  {
    id: `quoted-git-diff-paths`,
    history: { constructed: `quoted-file-name` },
    file: FEEDBACK,
    find: `git(\`diff\`, \`--name-only\`, \`-z\`, \`--diff-filter=ACMR\`, base),`,
    replace: `git(\`diff\`, \`--name-only\`, \`--diff-filter=ACMR\`, base),`,
  },
  {
    id: `quoted-git-paths`,
    history: { constructed: `quoted-untracked-name` },
    file: FEEDBACK,
    find: `git(\`ls-files\`, \`-z\`, \`--others\`, \`--exclude-standard\`),`,
    replace: `git(\`ls-files\`, \`--others\`, \`--exclude-standard\`),`,
  },
  {
    id: `hook-notice-dropped`,
    history: { constructed: `not-installed` },
    file: FEEDBACK,
    find: `    tellAgent(withNotice(report), input, false)
`,
    replace: `    void input
`,
  },
  {
    id: `ci-command-skips-the-ratchet`,
    // A new ordinary test file, so no oracle file fails CI's first command.
    history: { constructed: `new-test-file` },
    file: `package.json`,
    find: ` && node scripts/check-new-unit-tests.mjs`,
    replace: ``,
  },
  {
    id: `pre-commit-skips-jsx-and-mts`,
    history: { constructed: `jsx-or-mts-file` },
    file: `lint-staged.config.js`,
    find: `'*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'`,
    replace: `'*.{ts,tsx,js,mjs}'`,
  },
  {
    id: `route-in-nested-functions`,
    history: { constructed: `nested-route-in-witness` },
    file: CHECK,
    find: `        !isFunction(value) &&
`,
    replace: ``,
  },
  {
    id: `bindings-without-scopes`,
    history: { constructed: `named-function-changed` },
    file: CHECK,
    find: `(found === undefined || start >= found.scope[0])`,
    replace: `true`,
  },
  {
    id: `bindings-from-other-functions`,
    history: { constructed: `named-function-changed` },
    file: CHECK,
    find: `        start <= at.range[0] &&
        at.range[1] <= end &&
`,
    replace: ``,
  },
  {
    id: `casts-around-named-functions`,
    history: { constructed: `cast-named-function` },
    file: CHECK,
    find: `    const value = unwrap(node)
    if (value?.type !== \`Identifier\`) return value`,
    replace: `    const value = node
    if (value?.type !== \`Identifier\`) return value`,
  },
  {
    id: `title-value-unread`,
    history: { constructed: `retitled-constant` },
    file: CHECK,
    find: `            ...(namedTitle ? [title] : []),
`,
    replace: ``,
  },
  {
    id: `identity-from-collapsed-text`,
    history: { constructed: `respaced-literal` },
    file: CHECK,
    find: `            .map(textOf)`,
    replace: `            .map((part) => text.slice(...part.range).replace(/\\s+/g, \` \`))`,
  },
  {
    id: `identity-from-raw-text`,
    history: { constructed: `reformatted-test` },
    file: CHECK,
    find: `            .map(textOf)`,
    replace: `            .map((part) => text.slice(...part.range))`,
  },
  {
    id: `unparsed-files-lose-their-tests`,
    history: { constructed: `moved-out-of-unparsed-file` },
    file: CHECK,
    find: `return { file, base: baseTests, head: [], error }`,
    replace: `return { file, base: [], head: [], error }`,
  },
  {
    id: `pre-commit-reads-working-tree`,
    history: { constructed: `unstaged-move` },
    file: FEEDBACK,
    find: `staged: scope === \`named\`,`,
    replace: `staged: false,`,
  },
  {
    id: `cast-routes-unread`,
    history: { constructed: `cast-route-in-witness` },
    file: CHECK,
    find: `          unwrap(value.callee).type === \`Identifier\` &&
          routes.has(unwrap(value.callee).name)) ||`,
    replace: `          value.callee.type === \`Identifier\` &&
          routes.has(value.callee.name)) ||`,
  },
  {
    id: `cross-file-matches-beside-unparsed-files`,
    history: { constructed: `moved-out-of-renamed-unparsed-file` },
    file: CHECK,
    find: `  const passes = pool.some(({ error }) => error !== undefined)
    ? LOCAL_PASSES
    : PASSES`,
    replace: `  const passes = PASSES`,
  },
  {
    id: `command-line-always-fails`,
    history: { constructed: `removed-only` },
    file: FEEDBACK,
    find: `    if (report !== \`\`) process.exitCode = 1
`,
    replace: `    process.exitCode = 1
`,
  },
]

async function drive(history, observe, mutant) {
  for (const state of statesOf(history)) observe(`reach`, state)
  observe(`paths completed`, await observePaths(history, mutant))
}

oracleProperty({
  id: `scripts.unit-test-ratchet`,
  owns: [CHECK, FEEDBACK],
  law: {
    statement: `Every test registration that a branch adds or changes, in a file that a lint path judges, is reported on that path with a pointer to the coverage map, and fails it, as CI reports it for that file; a removed or unchanged moved test, a witness's test that calls oracleRoute, and the it.fails of a known-defects file that imports a local oracle module are not reported; a test that stayed in its own file is the original of its copies.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-08: no new unit tests anywhere in the repository; a branch that adds or edits one gets a lint failure that sends it to the oracle. Exemptions: AGENTS.md, Name Oracle Files for Discovery, in the syntactic form decided 2026-12-09 (oracleRoute in a witness test; a local oracle module, not the configuration, for known defects).`,
    limits: `The bounded file grammar above, with main's own test change merged but not committed in one file of its own (a merge that conflicts in a judged file is not generated); registrations only, not helpers or hooks; a non-test module that takes it from a local fixture module or from globals is not judged; a merge-base file that does not parse is not generated; report lines and wording beyond the coverage-map pointer are not judged.`,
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
      ...reviewedHistories,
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
