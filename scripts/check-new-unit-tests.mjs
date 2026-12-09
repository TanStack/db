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
 * of the `describe` or `test.describe` blocks around it, and by its source
 * text with whitespace runs collapsed. In a test file (`.test.`, `.spec.`, or
 * `.test-d.`), the names count however they are bound, so Vitest globals and
 * a local fixture module count. In any other module, only names imported from
 * `vitest` or `@playwright/test` count. An import under another name, and a
 * variable made with `test.extend(...)`, count too.
 *
 * The pool is every registration in every changed file, at the merge-base and
 * now. A test is matched by its identity in its own file, then by its source
 * text alone in any file, so a test moved unchanged to another file or under
 * a renamed `describe` block is not new. A test that is
 * left unmatched is changed when a leftover test at the merge-base has its
 * identity, and added otherwise.
 *
 * AGENTS.md ("Name Oracle Files for Discovery") supplies the exemptions. An
 * oracle file is judged here too: `oracle/no-unit-test` does not see a test
 * name imported from a local fixture module. A `*-witness.*` file that imports
 * a module whose specifier contains `oracle` compares production with that
 * oracle's check, so its tests are not judged. A `*-known-defects.*` file that
 * imports one may gain `.fails` witnesses.
 *
 * scripts/agent-lint-feedback.mjs reports the edited, named, or changed files
 * through `unitTestReports`. Run directly (`pnpm lint:oracles` runs it), this
 * script judges every file that the branch changed:
 *
 *   node scripts/check-new-unit-tests.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from '@typescript-eslint/parser'
import { mergeBase } from './check-oracle-run-counts.mjs'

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

function git(root, args) {
  return execFileSync(`git`, args, {
    cwd: root,
    encoding: `utf8`,
    maxBuffer: Infinity,
    stdio: [`ignore`, `pipe`, `ignore`],
  })
}

function textAt(root, revision, file) {
  try {
    return git(root, [`show`, `${revision}:${file}`])
  } catch {
    return undefined
  }
}

/** Every file that differs from `base`, deleted and untracked files included. */
function changedPaths(root, base) {
  const names = (args) => git(root, args).split(`\0`).filter(Boolean)
  return [
    ...names([`diff`, `--name-only`, `--no-renames`, `-z`, base]),
    ...names([`ls-files`, `--others`, `--exclude-standard`, `-z`]),
  ]
}

const isFunction = (node) =>
  node?.type === `ArrowFunctionExpression` ||
  node?.type === `FunctionExpression`

const unwrap = (node) =>
  node?.type === `TSAsExpression` ||
  node?.type === `TSNonNullExpression` ||
  node?.type === `TSSatisfiesExpression`
    ? unwrap(node.expression)
    : node

function titleOf(argument, text) {
  if (argument?.type === `Literal` && typeof argument.value === `string`)
    return argument.value
  if (argument?.type === `TemplateLiteral` && argument.expressions.length === 0)
    return argument.quasis[0].value.cooked
  if (argument === undefined || isFunction(argument)) return ``
  return text.slice(...argument.range)
}

/** Every node of a tree, depth first, without the parser's bookkeeping. */
function* nodes(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* nodes(child)
    return
  }
  if (
    node === null ||
    typeof node !== `object` ||
    typeof node.type !== `string`
  )
    return
  yield node
  for (const [field, child] of Object.entries(node)) {
    if (field !== `parent` && field !== `loc` && field !== `range`)
      yield* nodes(child)
  }
}

/**
 * The test registrations of a module, as `{ key, source, line, fails }`, and
 * whether the module imports an oracle module. A test's body is not searched
 * for more tests.
 */
export function testRegistrations(text, file) {
  const ast = parse(text, {
    range: true,
    loc: true,
    jsx: /x$/.test(file),
    sourceType: `module`,
  })
  const testFile = isTestFile(file)
  // The role of each local name: `test`, `suite`, or `namespace`.
  const roles = new Map(testFile ? Object.entries(ROLES) : [])
  let linked = false
  for (const node of ast.body) {
    const source = node.source?.value
    if (typeof source !== `string`) continue
    if (source.includes(`oracle`)) linked = true
    if (node.type !== `ImportDeclaration`) continue
    const framework = FRAMEWORKS.has(source)
    for (const specifier of node.specifiers) {
      if (specifier.type === `ImportSpecifier` && (framework || testFile)) {
        const role = ROLES[specifier.imported.name ?? specifier.imported.value]
        if (role !== undefined) roles.set(specifier.local.name, role)
      } else if (specifier.type === `ImportNamespaceSpecifier` && framework)
        roles.set(specifier.local.name, `namespace`)
    }
  }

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
  for (let changed = true; changed;) {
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
    // A test has a title, or a title expression and then a function;
    // `test.skip(condition, reason)` has neither.
    const [first, ...rest] = call.arguments
    const titled =
      (first?.type === `Literal` && typeof first.value === `string`) ||
      first?.type === `TemplateLiteral`
    if (
      titled ||
      (first !== undefined && !isFunction(first) && rest.some(isFunction))
    )
      return `test`
    return undefined
  }

  const tests = []
  const visit = (node, path, parent) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, path, parent)
      return
    }
    if (
      node === null ||
      typeof node !== `object` ||
      typeof node.type !== `string`
    )
      return
    // `it.each(table)` is the callee of the registration, not one itself.
    if (node.type === `CallExpression` && parent?.callee !== node) {
      const kind = kindOf(node)
      if (kind === `suite`) {
        visit(node.arguments, [...path, titleOf(node.arguments[0], text)], node)
        return
      }
      if (kind === `test`) {
        tests.push({
          key: [...path, titleOf(node.arguments[0], text)].join(` > `),
          source: text.slice(...node.range).replace(/\s+/g, ` `),
          line: node.loc.start.line,
          fails: chainOf(node.callee).names.includes(`fails`),
        })
        return
      }
    }
    for (const [field, child] of Object.entries(node)) {
      if (field !== `parent` && field !== `loc` && field !== `range`)
        visit(child, path, node)
    }
  }
  visit(ast.body, [], undefined)
  return { tests, linked }
}

/** Whether a registration in `file` is exempt from the ratchet. */
function exempt(file, linked, test) {
  if (!linked) return false
  const name = basename(file)
  if (name.includes(`-witness.`)) return true
  return name.includes(`-known-defects.`) && test.fails
}

/**
 * A file's registrations at the merge-base and now. A merge-base version that
 * does not parse has none; a current one that does not parse is reported.
 */
function loadFile(root, base, file) {
  const before = textAt(root, base, file)
  const path = resolve(root, file)
  const after = existsSync(path) ? readFileSync(path, `utf8`) : undefined
  const read = (text) =>
    text !== undefined && mayRegister(file, text)
      ? testRegistrations(text, file)
      : { tests: [], linked: false }
  let baseTests = []
  try {
    baseTests = read(before).tests
  } catch {
    // Committed code that does not parse registers nothing to compare with.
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

/**
 * The current registrations that the pool does not match, each with the verb
 * `changes` when a leftover merge-base test has its identity, and `adds`
 * otherwise. Exempt registrations take part in matching and are not returned.
 */
function unmatched(entries) {
  let heads = entries.flatMap(({ file, head }) =>
    head.map((test) => ({ ...test, file })),
  )
  let bases = entries.flatMap(({ file, base }) =>
    base.map((test) => ({ ...test, file })),
  )
  const signatures = [
    (test) => `${test.file}\0${test.key}\0${test.source}`,
    (test) => test.source,
  ]
  for (const signature of signatures) {
    const waiting = new Map()
    for (const test of bases) {
      const queue = waiting.get(signature(test)) ?? []
      queue.push(test)
      waiting.set(signature(test), queue)
    }
    const matched = new Set()
    heads = heads.filter((test) => {
      const match = waiting.get(signature(test))?.pop()
      if (match === undefined) return true
      matched.add(match)
      return false
    })
    bases = bases.filter((test) => !matched.has(test))
  }
  const changeable = new Map()
  for (const test of bases)
    changeable.set(test.key, (changeable.get(test.key) ?? 0) + 1)
  return heads
    .filter((test) => !test.exempt)
    .map((test) => {
      const count = changeable.get(test.key) ?? 0
      if (count > 0) changeable.set(test.key, count - 1)
      return { ...test, verb: count > 0 ? `changes` : `adds` }
    })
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
            options.files.map((file) => relative(root, resolve(file))),
          ),
        ].filter(judgedPath)
  if (scope?.length === 0) return []
  const base = mergeBase(root)
  const changed = changedPaths(root, base).filter(judgedPath)
  const judged = new Set(scope ?? changed)
  const entries = [...judged].map((file) => loadFile(root, base, file))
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
  let found = unmatched(entries)
  if (found.length > 0 && scope !== undefined) {
    const others = changed
      .filter((file) => !judged.has(file))
      .map((file) => loadFile(root, base, file))
    found = unmatched([...entries, ...others])
  }
  for (const test of found) {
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

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  const root = resolve(fileURLToPath(new URL(`..`, import.meta.url)))
  const reports = unitTestReports(root)
  if (reports.length > 0) {
    console.error(reports.map(unitTestReportLine).join(`\n`))
    process.exitCode = 1
  } else console.log(`unit-test ratchet: no added or changed tests`)
}
