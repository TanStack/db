#!/usr/bin/env node
/**
 * The unit-test ratchet: reports each test that a branch adds or changes,
 * anywhere in the repository.
 *
 * No new unit tests are accepted (maintainer decision, 2026-12-08). An
 * existing test may stay as it is, or be removed; behavior that needs a new
 * case gets it from an oracle. This check compares the test registrations of
 * every file that the branch changed with the merge-base.
 *
 * A registration is a call of `it` or `test`, with modifiers such as
 * `.each(table)` or `.skip`, and is identified by its title under the titles
 * of the `describe` or `test.describe` blocks around it, and by its text as a
 * sequence of tokens and comments: a change inside a literal changes the
 * test, and a change of layout does not. In a test file (`.test.`, `.spec.`, or
 * `.test-d.`), the names count however they are bound, so Vitest globals and
 * a local fixture module count. In any other module, only names imported from
 * `vitest` or `@playwright/test` count. An import under another name, and a
 * variable made with `test.extend(...)`, count too.
 *
 * A computed title is identified by its source text. A title or a test
 * function held in a constant is read from the declaration that the call
 * sees, the innermost one in scope, also through a cast, and a named title's
 * value and a named test function's declaration are part of the test's text. A call with
 * a literal title, or with a title and a test function, registers a test;
 * `test.skip(condition, reason)` marks the test that it runs in, and does not.
 *
 * The pool is every registration in every changed file, at the merge-base and
 * now. A test is matched by its identity in its own file, then by its source
 * text in its own file, then by its source text alone in any file, so a test
 * moved unchanged to another file or under a renamed `describe` block is not
 * new, and a copy of a test that stayed is. A test that is left unmatched is
 * changed when a leftover test at the merge-base has its identity, and added
 * otherwise. Every path matches the whole pool the same way, so a path that
 * judges some of the files reports what CI reports for them.
 *
 * AGENTS.md ("Name Oracle Files for Discovery") supplies the exemptions. An
 * oracle file is judged here too: `oracle/no-unit-test` does not see a test
 * name imported from a local fixture module. In a `*-witness.*` file, a test
 * whose own test function calls `oracleRoute`, the framework's marker for a
 * receiving witness, is not judged; a call in a function that the body
 * declares does not count. A `*-known-defects.*` file that imports a local
 * oracle module, other than the oracle configuration, may gain `.fails`
 * witnesses (maintainer decision, 2026-12-09).
 *
 * A file that does not parse is reported, and its tests are not judged.
 * Whether it still holds a merge-base test is unknown, also under another
 * name when it was renamed, so while a changed file does not parse no match
 * across files is evidence that a test moved.
 *
 * scripts/agent-lint-feedback.mjs reports the edited, named, or changed files
 * through `unitTestReports`; the named files are the pre-commit hook's, judged
 * as the commit stages them. Run directly (`pnpm lint:oracles` runs it), this
 * script judges every file that the branch changed:
 *
 *   node scripts/check-new-unit-tests.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { failureLine, loadFailureLine } from './lint-load-failure.mjs'

const checkoutRoot = resolve(fileURLToPath(new URL(`..`, import.meta.url)))
// Importing this module, as the lint script does, must not run the check.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

/** Writes one line in place of the reports, and fails the run. */
function fail(line) {
  process.stderr.write(`${line}\n`)
  process.exitCode = 1
}

// A checkout without an install gets one line, not a stack trace (maintainer
// decision, 2026-11-10: the lint "should never just crash"). An importer
// reports the failure itself.
let parse
let mergeBase
try {
  ;({ parse } = await import(`@typescript-eslint/parser`))
  ;({ mergeBase } = await import(`./check-oracle-run-counts.mjs`))
} catch (error) {
  if (!isMain) throw error
  fail(loadFailureLine(error, realpathSync(checkoutRoot)))
}

const RULE = `unit-test-ratchet`
const FRAMEWORKS = new Set([`vitest`, `@playwright/test`])
// The names that make a call a test or a suite registration.
const ROLES = { it: `test`, test: `test`, describe: `suite`, suite: `suite` }
const MODIFIERS = new Set([
  `concurrent`,
  `each`,
  `fail`,
  `fails`,
  `fixme`,
  `for`,
  `only`,
  `parallel`,
  `runIf`,
  `sequential`,
  `serial`,
  `skip`,
  `skipIf`,
  `slow`,
  `todo`,
])

const isModule = (file) => /\.[cm]?[jt]sx?$/.test(file)
const isTestFile = (file) =>
  /\.(?:test|spec|test-d)\.[cm]?[jt]sx?$/.test(basename(file))
const judgedPath = (file) =>
  isModule(file) &&
  !file.startsWith(`..`) &&
  !file.split(`/`).includes(`node_modules`)
// A module that may register tests: a test file, or one that imports a
// framework.
const mayRegister = (file, text) =>
  isTestFile(file) || /['"](?:vitest|@playwright\/test)['"]/.test(text)

/**
 * The merge-base that the commit being judged gives the branch. During a
 * merge, that commit also has MERGE_HEAD as a parent, so a test that the
 * merge brings in from main is the base's, not the branch's.
 */
function judgedBase(root) {
  try {
    git(root, [`rev-parse`, `-q`, `--verify`, `MERGE_HEAD`])
  } catch {
    return mergeBase(root)
  }
  for (const branch of [`origin/main`, `main`]) {
    try {
      return git(root, [`merge-base`, branch, `HEAD`, `MERGE_HEAD`]).trim()
    } catch {
      // Try the next branch.
    }
  }
  return mergeBase(root)
}

function git(root, args) {
  return execFileSync(`git`, args, {
    cwd: root,
    encoding: `utf8`,
    maxBuffer: Infinity,
    stdio: [`ignore`, `pipe`, `ignore`],
  })
}

/**
 * The text of each file at `revision`, the index when it is empty, or
 * undefined for a file that does not exist there. One `git cat-file` process reads them all, and any other answer for a
 * file throws, so a test is never judged against a file that only seemed to be
 * missing.
 */
function textsAt(root, revision, files) {
  if (files.length === 0) return []
  const output = execFileSync(`git`, [`cat-file`, `--batch`, `-z`], {
    cwd: root,
    input: files.map((file) => `${revision}:${file}\0`).join(``),
    maxBuffer: Infinity,
    stdio: [`pipe`, `pipe`, `ignore`],
  })
  let at = 0
  return files.map((file) => {
    const end = output.indexOf(`\n`, at)
    const header = output.toString(`utf8`, at, end)
    at = end + 1
    if (header === `${revision}:${file} missing`) return undefined
    const blob = /^[0-9a-f]+ blob (\d+)$/.exec(header)
    if (blob === null)
      throw new Error(`git cat-file answered "${header}" for ${file}`)
    const size = Number(blob[1])
    const text = output.toString(`utf8`, at, at + size)
    at += size + 1
    return text
  })
}

/** Every file that differs from `base`, deleted and untracked files included. */
function changedPaths(root, base, staged) {
  const names = (args) => git(root, args).split(`\0`).filter(Boolean)
  if (staged)
    return names([
      `diff`,
      `--cached`,
      `--name-only`,
      `--no-renames`,
      `-z`,
      base,
    ])
  return [
    ...names([`diff`, `--name-only`, `--no-renames`, `-z`, base]),
    ...names([`ls-files`, `--others`, `--exclude-standard`, `-z`]),
  ]
}

const isFunction = (node) =>
  node?.type === `ArrowFunctionExpression` ||
  node?.type === `FunctionExpression` ||
  node?.type === `FunctionDeclaration`

// A string or template literal, which only a title is.
const isTitle = (node) =>
  (node?.type === `Literal` && typeof node.value === `string`) ||
  node?.type === `TemplateLiteral`

// The modifiers with which `test.skip(condition, reason)` and its kind mark
// the test that they run in.
const CONDITIONS = new Set([`fail`, `fixme`, `skip`, `slow`])

const unwrap = (node) =>
  node?.type === `TSAsExpression` ||
  node?.type === `TSNonNullExpression` ||
  node?.type === `TSSatisfiesExpression`
    ? unwrap(node.expression)
    : node

/**
 * A registration's title: a literal's string, also through a constant of the
 * module, and otherwise the title expression's source text.
 */
function titleOf(argument, text, bound = (node) => node) {
  const value = bound(argument)
  if (value?.type === `Literal` && typeof value.value === `string`)
    return value.value
  if (value?.type === `TemplateLiteral` && value.expressions.length === 0)
    return value.quasis[0].value.cooked
  if (argument === undefined || isFunction(value)) return ``
  return text.slice(...argument.range)
}

const isNode = (value) =>
  value !== null && typeof value === `object` && typeof value.type === `string`

/** A node's child values, without the parser's bookkeeping. */
const children = (node) =>
  Object.entries(node)
    .filter(
      ([field]) => field !== `parent` && field !== `loc` && field !== `range`,
    )
    .map(([, child]) => child)

/** Every node of a tree, depth first. */
function* nodes(value) {
  if (Array.isArray(value)) {
    for (const child of value) yield* nodes(child)
  } else if (isNode(value)) {
    yield value
    for (const child of children(value)) yield* nodes(child)
  }
}

/**
 * The test registrations of a module, as `{ key, source, line, fails, routed }`,
 * and whether the module imports a local oracle module. A test's body is not searched
 * for more tests.
 */
function testRegistrations(text, file) {
  const ast = parse(text, {
    range: true,
    loc: true,
    tokens: true,
    comment: true,
    // TypeScript's own extensions forbid JSX, so `<T>value` stays a cast.
    jsx: !/\.[cm]?ts$/.test(file),
    sourceType: `module`,
  })
  const testFile = isTestFile(file)
  // The role of each local name: `test`, `suite`, or `namespace`.
  const roles = new Map(testFile ? Object.entries(ROLES) : [])
  // The local names of `oracleRoute`, a receiving witness's marker.
  const routes = new Set()
  let linked = false
  for (const node of ast.body) {
    const source = node.source?.value
    if (typeof source !== `string`) continue
    if (isOracleModule(source)) linked = true
    if (node.type !== `ImportDeclaration`) continue
    const framework = FRAMEWORKS.has(source)
    for (const specifier of node.specifiers) {
      const imported = specifier.imported?.name ?? specifier.imported?.value
      if (specifier.type === `ImportSpecifier` && imported === `oracleRoute`)
        routes.add(specifier.local.name)
      if (specifier.type === `ImportSpecifier` && (framework || testFile)) {
        const role = ROLES[imported]
        if (role !== undefined) roles.set(specifier.local.name, role)
      } else if (specifier.type === `ImportNamespaceSpecifier` && framework)
        roles.set(specifier.local.name, `namespace`)
    }
  }
  // Only a call in the test function's own body marks a witness's test, not
  // one in a function that the body declares.
  const callsRoute = (value) =>
    Array.isArray(value)
      ? value.some(callsRoute)
      : isNode(value) &&
        !isFunction(value) &&
        ((value.type === `CallExpression` &&
          unwrap(value.callee).type === `Identifier` &&
          routes.has(unwrap(value.callee).name)) ||
          children(value).some(callsRoute))
  const routed = (call) => {
    const run = testFunction(call)
    return run !== undefined && callsRoute(run.body)
  }

  // The module's named values, each with the range of the scope that declares
  // it, so that `it(title, check)` reads the title and the test function from
  // the declarations that the call sees.
  const declarations = []
  const declare = (value, scope) => {
    if (Array.isArray(value)) {
      for (const child of value) declare(child, scope)
      return
    }
    if (!isNode(value)) return
    if (value.type === `VariableDeclarator` && value.id.type === `Identifier`)
      declarations.push({
        name: value.id.name,
        value: unwrap(value.init),
        scope,
      })
    if (value.type === `FunctionDeclaration` && value.id !== null)
      declarations.push({ name: value.id.name, value, scope })
    const inner =
      value.type === `BlockStatement` || isFunction(value) ? value.range : scope
    for (const child of children(value)) declare(child, inner)
  }
  declare(ast.body, ast.range)
  /** What `node` names where `at` stands: the innermost declaration in scope. */
  const bound = (node, at = node) => {
    const value = unwrap(node)
    if (value?.type !== `Identifier`) return value
    let found
    for (const declaration of declarations) {
      const [start, end] = declaration.scope
      if (
        declaration.name === value.name &&
        start <= at.range[0] &&
        at.range[1] <= end &&
        (found === undefined || start >= found.scope[0])
      )
        found = declaration
    }
    return found?.value ?? value
  }
  // A registration's test function, inline or named.
  const testFunction = (call) =>
    call.arguments
      .map((argument) => bound(argument, call))
      .find((argument) => isFunction(argument))

  /** The role and modifier names of a callee such as `it.skip.each(table)`. */
  const chainOf = (callee) => {
    const names = []
    let node = unwrap(callee)
    for (;;) {
      if (
        node.type === `MemberExpression` &&
        !node.computed &&
        node.property.type === `Identifier`
      ) {
        names.unshift(node.property.name)
        node = unwrap(node.object)
      } else if (node.type === `CallExpression`) node = unwrap(node.callee)
      // `it.each` with a template table: it.each`a | b`(title, fn).
      else if (node.type === `TaggedTemplateExpression`) node = unwrap(node.tag)
      else break
    }
    const role = node.type === `Identifier` ? roles.get(node.name) : undefined
    if (role === `namespace`)
      return { role: ROLES[names[0]], names: names.slice(1) }
    return { role, names }
  }

  // Variables made from a test name: `const check = it`,
  // `const test = base.extend({})`, and `const describe = test.describe`.
  const declarators = [...nodes(ast.body)].filter(
    (node) =>
      node.type === `VariableDeclarator` && node.id.type === `Identifier`,
  )
  let changed = true
  while (changed) {
    changed = false
    for (const { id, init } of declarators) {
      const value = unwrap(init)
      if (value === null || value === undefined || roles.has(id.name)) continue
      let role
      if (value.type === `Identifier`) role = roles.get(value.name)
      else if (value.type === `CallExpression`) {
        const chain = chainOf(value.callee)
        if (chain.role === `test` && chain.names.at(-1) === `extend`)
          role = `test`
      } else if (value.type === `MemberExpression`) {
        const chain = chainOf(value)
        if (chain.role === `test` && chain.names.join() === `describe`)
          role = `suite`
      }
      if (role !== undefined) {
        roles.set(id.name, role)
        changed = true
      }
    }
  }

  /** `suite`, `test`, or undefined for a call that registers neither. */
  const kindOf = (call) => {
    const { role, names } = chainOf(call.callee)
    if (role === undefined) return undefined
    if (!names.every((name) => MODIFIERS.has(name) || name === `describe`))
      return undefined
    if (role === `suite` || names.includes(`describe`)) return `suite`
    // A test has a title and a test function, either of them named, or a
    // literal title alone. `test.skip(condition, reason)` marks the test that
    // it runs in: it has a reason, or nothing, after its condition.
    const [first, second] = call.arguments
    if (isTitle(first)) return `test`
    const conditional = names.some((name) => CONDITIONS.has(name))
    if (second === undefined || (conditional && isTitle(second)))
      return undefined
    return `test`
  }

  // A part's tokens and comments, so that a change of layout leaves its text
  // as it was, and a change inside a literal does not.
  const pieces = [...ast.tokens, ...ast.comments].sort(
    (a, b) => a.range[0] - b.range[0],
  )
  const textOf = (part) => {
    let low = 0
    let high = pieces.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (pieces[middle].range[0] < part.range[0]) low = middle + 1
      else high = middle
    }
    const words = []
    for (let at = low; at < pieces.length; at++) {
      const piece = pieces[at]
      if (piece.range[1] > part.range[1]) break
      words.push(
        piece.type === `Line` || piece.type === `Block`
          ? text.slice(...piece.range).replace(/\s+/g, ` `)
          : piece.value,
      )
    }
    return words.join(` `)
  }

  const tests = []
  const visit = (node, path, parent) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, path, parent)
      return
    }
    if (!isNode(node)) return
    // `it.each(table)` is the callee of the registration, not one itself.
    if (node.type === `CallExpression` && parent?.callee !== node) {
      const kind = kindOf(node)
      if (kind === `suite`) {
        visit(
          node.arguments,
          [...path, titleOf(node.arguments[0], text, bound)],
          node,
        )
        return
      }
      if (kind === `test`) {
        // A named title's value and a named test function's declaration are
        // part of the test's text.
        const run = testFunction(node)
        const named = run !== undefined && !node.arguments.includes(run)
        const title = bound(node.arguments[0], node)
        const namedTitle =
          title !== undefined && !node.arguments.includes(title)
        tests.push({
          key: [...path, titleOf(node.arguments[0], text, bound)].join(` > `),
          source: [
            node,
            ...(namedTitle ? [title] : []),
            ...(named ? [run] : []),
          ]
            .map(textOf)
            .join(` `),
          line: node.loc.start.line,
          fails: chainOf(node.callee).names.includes(`fails`),
          routed: routed(node),
        })
        return
      }
    }
    for (const child of children(node)) visit(child, path, node)
  }
  visit(ast.body, [], undefined)
  return { tests, linked }
}

/**
 * Whether a module specifier names a local oracle module: a relative path
 * whose file name contains `oracle`, other than the oracle configuration,
 * which holds no oracle's check.
 */
const isOracleModule = (source) =>
  source.startsWith(`.`) &&
  /oracle/.test(basename(source)) &&
  !/^oracle-config(?:\.|$)/.test(basename(source))

/**
 * Whether a registration in `file` is exempt from the ratchet (maintainer
 * decision, 2026-12-09): a witness's test that calls `oracleRoute`, and an
 * `it.fails` in a known-defects file that imports a local oracle module.
 */
function exempt(file, linked, test) {
  const name = basename(file)
  if (name.includes(`-witness.`)) return test.routed
  return name.includes(`-known-defects.`) && linked && test.fails
}

/**
 * Each file's registrations at the merge-base and now. A current version that
 * does not parse is reported. A merge-base version that does not parse throws:
 * the repository's lint parses every committed file, so this parser's options
 * disagree with the repository's, and no comparison would be right.
 */
function loadFiles(root, base, files, staged) {
  const before = textsAt(root, base, files)
  const after = staged
    ? textsAt(root, ``, files)
    : files.map((file) => {
        const path = resolve(root, file)
        return existsSync(path) ? readFileSync(path, `utf8`) : undefined
      })
  return files.map((file, index) => loadFile(file, before[index], after[index]))
}

function loadFile(file, before, after) {
  const read = (text) =>
    text !== undefined && mayRegister(file, text)
      ? testRegistrations(text, file)
      : { tests: [], linked: false }
  let baseTests
  try {
    baseTests = read(before).tests
  } catch (error) {
    throw new Error(
      `${file} could not be parsed at the merge-base (${error.message})`,
    )
  }
  try {
    const { tests, linked } = read(after)
    return {
      file,
      base: baseTests,
      head: tests.map((test) => ({
        ...test,
        exempt: exempt(file, linked, test),
      })),
    }
  } catch (error) {
    return { file, base: baseTests, head: [], error }
  }
}

// A test is matched by its identity in its own file, then by its source text
// in its own file, then by its source text in any file. A test that stayed in
// its own file is the original, so a copy of it elsewhere is new. The first
// two passes judge each file alone.
const LOCAL_PASSES = [
  (test) => `${test.file}\0${test.key}\0${test.source}`,
  (test) => `${test.file}\0${test.source}`,
]
const PASSES = [...LOCAL_PASSES, (test) => test.source]

const byPath = (a, b) => (a.file < b.file ? -1 : 1)

/**
 * The current registrations that the pool does not match, each with the verb
 * `changes` when a leftover merge-base test has its identity, and `adds`
 * otherwise. Exempt registrations take part in matching and are not returned.
 * Files are matched in path order, so when several files gain a test that
 * left its own file, the first holds it, whichever files a path judges.
 */
function unmatched(entries, passes = PASSES) {
  const files = [...entries].sort(byPath)
  let heads = files.flatMap(({ file, head }) =>
    head.map((test) => ({ ...test, file })),
  )
  let bases = files.flatMap(({ file, base }) =>
    base.map((test) => ({ ...test, file })),
  )
  for (const signature of passes) {
    const waiting = Map.groupBy(bases, signature)
    const matched = new Set()
    heads = heads.filter((test) => {
      const match = waiting.get(signature(test))?.shift()
      if (match === undefined) return true
      matched.add(match)
      return false
    })
    bases = bases.filter((test) => !matched.has(test))
  }
  const changeable = Map.groupBy(bases, (test) => test.key)
  return heads
    .filter((test) => !test.exempt)
    .map((test) => ({
      ...test,
      verb: changeable.get(test.key)?.pop() === undefined ? `adds` : `changes`,
    }))
}

const GUIDANCE =
  `No new unit tests are accepted in this repository: an existing test may stay as it is, or be removed, but a branch may not add or change one. ` +
  `Put this case in an oracle instead. Find the oracle that owns the behavior in docs/contributing/oracle-coverage.md, state the law, add the model rule, history dimension, or observation it needs, ` +
  `and replay this case as a fixed history through its check; if no oracle owns the behavior, write one. ` +
  `A test moved unchanged to another file or describe block is not new: finish the move, and this report clears. ` +
  `See "Require Applicable Oracle Coverage" in AGENTS.md`

/**
 * The ratchet's reports for a branch, as `{ file, line, message }`.
 * `files` holds the absolute paths to judge, or is undefined to judge every
 * file that the branch changed. Files outside the scope are read only when a
 * scope file has a test that its own merge-base version does not match.
 */
export function unitTestReports(root, options = {}) {
  const scope =
    options.files === undefined
      ? undefined
      : [
          ...new Set(
            // Git names files with `/` on every platform.
            options.files.map((file) =>
              relative(root, resolve(file)).split(sep).join(`/`),
            ),
          ),
        ].filter(judgedPath)
  if (scope?.length === 0) return []
  const base = judgedBase(root)
  // The pre-commit hook judges the commit: the staged files, as staged.
  const staged = options.staged === true
  const changed = changedPaths(root, base, staged).filter(judgedPath)
  const judged = new Set(scope ?? changed)
  const entries = loadFiles(root, base, [...judged], staged)
  const reports = entries.flatMap(({ file, error }) =>
    error === undefined
      ? []
      : [
          {
            file,
            message: `could not be parsed, so its tests were not judged (${error.message})`,
          },
        ],
  )
  // A test that its own file matches is matched on every path; any other
  // needs the whole pool, so that each path matches as CI does.
  const pool =
    scope !== undefined && unmatched(entries, LOCAL_PASSES).length > 0
      ? [
          ...entries,
          ...loadFiles(
            root,
            base,
            changed.filter((file) => !judged.has(file)),
            staged,
          ),
        ]
      : entries
  // While a changed file does not parse, whether it still holds a test is
  // unknown, so no match across files is evidence that a test moved.
  const passes = pool.some(({ error }) => error !== undefined)
    ? LOCAL_PASSES
    : PASSES
  for (const test of unmatched(pool, passes)) {
    if (!judged.has(test.file)) continue
    reports.push({
      file: test.file,
      line: test.line,
      message: `${test.verb} test ${JSON.stringify(test.key)}. ${GUIDANCE}`,
    })
  }
  return reports
}

/**
 * A report as one line: `file:line:1 message (unit-test-ratchet)`, as
 * agent-lint-feedback.mjs prints a lint report, or `file: message (...)` for a
 * file that could not be read.
 */
export function unitTestReportLine({ file, line, message }) {
  const where = line === undefined ? `${file}:` : `${file}:${line}:1`
  return `${where} ${message} (${RULE})`
}

if (isMain && parse !== undefined) {
  try {
    const reports = unitTestReports(checkoutRoot)
    if (reports.length > 0) fail(reports.map(unitTestReportLine).join(`\n`))
    else console.log(`unit-test ratchet: no added or changed tests`)
  } catch (error) {
    fail(failureLine(error))
  }
}
