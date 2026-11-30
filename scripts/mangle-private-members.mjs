// Keeps packages/db/mangle-cache.json safe. The db build renames every
// property whose name is a cache key, anywhere in its output, so each key must
// be a name that is only ever a TypeScript `private` class member.
//
// A name is safe when:
// - every property-name use of it in packages/db/src, including constructor
//   parameter properties, resolves through the type checker to a `private`
//   member declared in packages/db/src;
// - it never appears as a string literal in packages/db/src;
// - no other package's src or tests reads `.name` or a quoted `'name'`.
//
// Each cache value must be unique and must not be an identifier anywhere in
// db or db-ivm src, so a renamed member cannot collide with a real property.
//
//   node scripts/mangle-private-members.mjs          check the cache (CI)
//   node scripts/mangle-private-members.mjs --write  update the cache
//
// --write keeps existing assignments, drops names that are no longer safe,
// and gives new safe names the next free short names, most-used first.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { distTestFiles } from '../packages/db/scripts/dist-test-files.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cachePath = path.join(root, 'packages/db/mangle-cache.json')
const write = process.argv.includes('--write')

const walk = (dir, exts) =>
  readdirSync(dir).flatMap((entry) => {
    const file = path.join(dir, entry)
    if (entry === 'node_modules' || entry === 'dist') return []
    if (statSync(file).isDirectory()) return walk(file, exts)
    return exts.some((ext) => file.endsWith(ext)) ? [file] : []
  })
const dbSrc = path.join(root, 'packages/db/src')
const dbFiles = walk(dbSrc, ['.ts'])
const ivmFiles = walk(path.join(root, 'packages/db-ivm/src'), ['.ts'])

const config = ts.getParsedCommandLineOfConfigFile(
  path.join(root, 'packages/db/tsconfig.json'),
  {},
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
)
const program = ts.createProgram({
  rootNames: dbFiles,
  options: { ...config.options, noEmit: true },
})
const checker = program.getTypeChecker()
const inDbSrc = (file) => path.resolve(file).startsWith(dbSrc + path.sep)
const hasModifier = (node, kind) =>
  Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind))

const isClassMemberDecl = (decl) =>
  (ts.isPropertyDeclaration(decl) ||
    ts.isMethodDeclaration(decl) ||
    ts.isGetAccessorDeclaration(decl) ||
    ts.isSetAccessorDeclaration(decl) ||
    (ts.isParameter(decl) &&
      ts.isParameterPropertyDeclaration(decl, decl.parent))) &&
  !hasModifier(decl, ts.SyntaxKind.DeclareKeyword) &&
  inDbSrc(decl.getSourceFile().fileName)

const isPrivateMember = (decl) =>
  isClassMemberDecl(decl) && hasModifier(decl, ts.SyntaxKind.PrivateKeyword)

// Collect every class exported from packages/db/src/index.ts and every
// interface/type reachable from packages/db/src/index.ts, so package-internal
// mangling can never rename any public or subclass-visible member.
const publicExportedClasses = new Set()
const publicApiNames = new Set()
{
  const indexFile = program.getSourceFile(path.join(dbSrc, 'index.ts'))
  const indexSymbol = indexFile && checker.getSymbolAtLocation(indexFile)
  const addPublicClassChain = (decl) => {
    if (
      !decl ||
      !ts.isClassDeclaration(decl) ||
      publicExportedClasses.has(decl)
    )
      return
    publicExportedClasses.add(decl)
    for (const clause of decl.heritageClauses ?? []) {
      for (const type of clause.types) {
        const sym = checker.getSymbolAtLocation(type.expression)
        const target =
          sym && (sym.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getAliasedSymbol(sym)
            : sym
        for (const d of target?.declarations ?? []) {
          if (inDbSrc(d.getSourceFile().fileName)) addPublicClassChain(d)
        }
      }
    }
  }
  if (indexSymbol) {
    for (const exp of checker.getExportsOfModule(indexSymbol)) {
      const target =
        (exp.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(exp)
          : exp
      for (const decl of target.declarations ?? []) {
        if (
          ts.isClassDeclaration(decl) &&
          inDbSrc(decl.getSourceFile().fileName)
        )
          addPublicClassChain(decl)
      }
    }
  }

  const visitedDecls = new Set()
  const visitPublicDecl = (decl) => {
    if (!decl || visitedDecls.has(decl)) return
    if (ts.isClassDeclaration(decl) && !publicExportedClasses.has(decl)) return
    visitedDecls.add(decl)

    const walkTypeNode = (node) => {
      if (
        (ts.isPropertySignature(node) ||
          ts.isMethodSignature(node) ||
          ((ts.isPropertyDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node)) &&
            !hasModifier(node, ts.SyntaxKind.PrivateKeyword)) ||
          (ts.isParameter(node) &&
            ts.isParameterPropertyDeclaration(node, node.parent) &&
            !hasModifier(node, ts.SyntaxKind.PrivateKeyword))) &&
        node.name &&
        ts.isIdentifier(node.name)
      ) {
        publicApiNames.add(node.name.text)
      }
      if (ts.isTypeReferenceNode(node)) {
        const sym = checker.getSymbolAtLocation(node.typeName)
        const target =
          sym && (sym.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getAliasedSymbol(sym)
            : sym
        for (const d of target?.declarations ?? []) {
          if (inDbSrc(d.getSourceFile().fileName)) visitPublicDecl(d)
        }
      } else if (ts.isExpressionWithTypeArguments(node)) {
        const sym = checker.getSymbolAtLocation(node.expression)
        const target =
          sym && (sym.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getAliasedSymbol(sym)
            : sym
        for (const d of target?.declarations ?? []) {
          if (inDbSrc(d.getSourceFile().fileName)) visitPublicDecl(d)
        }
      }
      // Do not walk into function/method bodies of public functions, and do
      // not follow internal `_`-prefixed manager properties (e.g. `_state`,
      // `_sync`, `_lifecycle`) into their private manager classes.
      if (ts.isBlock(node)) return
      if (
        (ts.isPropertyDeclaration(node) ||
          ts.isPropertySignature(node) ||
          ts.isGetAccessorDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        node.name.text.startsWith('_')
      ) {
        return
      }
      ts.forEachChild(node, walkTypeNode)
    }
    walkTypeNode(decl)
  }

  if (indexSymbol) {
    for (const exp of checker.getExportsOfModule(indexSymbol)) {
      const target =
        (exp.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(exp)
          : exp
      for (const decl of target.declarations ?? []) {
        if (inDbSrc(decl.getSourceFile().fileName)) visitPublicDecl(decl)
      }
    }
  }
}

// Files whose plain object shapes may be serialized (JSON.stringify / storage /
// wire metadata) or inspected publicly; do not mangle interface properties from
// these files.
const serializedOrPublicShapeFiles = new Set([
  'query/ir-stable-identity.ts',
  'local-storage.ts',
  'indexed-db.ts',
  'errors.ts',
  'error-message.ts',
  'sync-persistence.ts',
  'utils/cursor.ts',
  'utils/browser-polyfills.ts',
  'indexes/index-metadata.ts',
  'collection/events.ts',
])

const isNonPublicClassMember = (decl) => {
  if (!isClassMemberDecl(decl)) return false
  if (hasModifier(decl, ts.SyntaxKind.ProtectedKeyword)) return false
  let owner = decl.parent
  while (owner && !ts.isClassLike(owner)) owner = owner.parent
  if (!owner || publicExportedClasses.has(owner)) return false
  return true
}

const isInternalTypeMember = (decl) => {
  if (!(
    ts.isPropertySignature(decl) ||
    ts.isMethodSignature(decl) ||
    ts.isPropertyAssignment(decl) ||
    ts.isShorthandPropertyAssignment(decl)
  ))
    return false
  const fileName = decl.getSourceFile().fileName
  if (!inDbSrc(fileName)) return false
  const rel = path.relative(dbSrc, fileName).replace(/\\/g, '/')
  if (serializedOrPublicShapeFiles.has(rel)) return false
  return true
}

const isEligibleInternalName = (name) =>
  name.length >= 4 && !name.startsWith('$') && !name.startsWith('__')

const privateCandidates = new Set()
const candidates = new Set()
const useCounts = new Map()
for (const file of dbFiles) {
  const visit = (node) => {
    if (isClassMemberDecl(node) && node.name && ts.isIdentifier(node.name)) {
      const name = node.name.text
      if (isPrivateMember(node)) {
        privateCandidates.add(name)
        candidates.add(name)
      } else if (
        isNonPublicClassMember(node) &&
        !publicApiNames.has(name) &&
        isEligibleInternalName(name)
      ) {
        candidates.add(name)
      }
    } else if (
      isInternalTypeMember(node) &&
      (ts.isPropertySignature(node) || ts.isMethodSignature(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      const name = node.name.text
      if (!publicApiNames.has(name) && isEligibleInternalName(name)) {
        candidates.add(name)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(program.getSourceFile(file))
}

const nonPrivateUsed = new Set()
const isAllowedInternalDecl = (name, decl) => {
  if (isPrivateMember(decl)) return true
  if (publicApiNames.has(name)) return false
  if (isNonPublicClassMember(decl)) {
    nonPrivateUsed.add(name)
    return true
  }
  if (isInternalTypeMember(decl)) {
    nonPrivateUsed.add(name)
    return true
  }
  return false
}

const unsafe = new Map()
const mark = (name, reason) => {
  if (candidates.has(name) && !unsafe.has(name)) unsafe.set(name, reason)
}
for (const file of dbFiles) {
  const sourceFile = program.getSourceFile(file)
  const where = (node) =>
    `${path.relative(root, file)}:${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`
  const checkDecls = (name, declarations, node) => {
    if (declarations.length === 0)
      return mark(name, `unresolved use at ${where(node)}`)
    const other = declarations.find(
      (decl) => !isAllowedInternalDecl(name, decl),
    )
    if (other)
      mark(
        name,
        `${ts.SyntaxKind[other.kind]} in ${path.relative(root, other.getSourceFile().fileName)}, used at ${where(node)}`,
      )
  }
  const checkName = (nameNode) => {
    const name = nameNode.text
    if (!candidates.has(name)) return
    useCounts.set(name, (useCounts.get(name) ?? 0) + 1)
    const symbol = checker.getSymbolAtLocation(nameNode)
    checkDecls(name, symbol?.declarations ?? [], nameNode)
  }
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name))
      checkName(node.name)
    else if (
      (ts.isPropertyAssignment(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isMethodSignature(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    )
      checkName(node.name)
    // A constructor parameter with a modifier also declares a property.
    else if (
      ts.isParameter(node) &&
      ts.isParameterPropertyDeclaration(node, node.parent) &&
      ts.isIdentifier(node.name)
    )
      checkName(node.name)
    else if (ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.text
      if (candidates.has(name)) {
        useCounts.set(name, (useCounts.get(name) ?? 0) + 1)
        const ctxProp = checker
          .getContextualType(node.parent)
          ?.getProperty(name)
        const decls = ctxProp?.declarations ?? [node]
        checkDecls(name, decls, node)
      }
    } else if (ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name
      if (ts.isIdentifier(key)) {
        const name = key.text
        if (candidates.has(name)) {
          useCounts.set(name, (useCounts.get(name) ?? 0) + 1)
          const parentType = checker.getTypeAtLocation(node.parent)
          const prop = parentType.getProperty(name)
          checkDecls(name, prop?.declarations ?? [], node)
        }
      }
    } else if (ts.isStringLiteralLike(node))
      mark(node.text, `string literal at ${where(node)}`)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
}

const otherFiles = readdirSync(path.join(root, 'packages'))
  .filter((pkg) => pkg !== 'db')
  .flatMap((pkg) =>
    ['src', 'tests', 'test', 'e2e'].flatMap((sub) => {
      const dir = path.join(root, 'packages', pkg, sub)
      try {
        return walk(dir, ['.ts', '.tsx', '.js', '.mjs', '.svelte', '.vue'])
      } catch {
        return []
      }
    }),
  )
  .map((file) => [file, readFileSync(file, 'utf8')])

// Protect every test/script that imports the built packages/db/dist output.
const distFacingRoots = [
  ...distTestFiles.map((file) => `packages/db/tests/${file}`),
  'packages/db/tests/test-setup.ts',
  'scripts/test-minified-db.mjs',
  'scripts/test-production-errors.mjs',
  'scripts/ssr-bundle-oracle.mjs',
].map((rel) => path.join(root, rel))

// A distribution receiver can construct its inputs in an imported fixture.
// Follow test imports as well as the entry files before declaring a property
// safe. Production imports already belong to the type-checked source scan.
const distFacingSources = new Map()
const dbTests = path.join(root, 'packages/db/tests') + path.sep
function addDistFacingSource(file) {
  if (distFacingSources.has(file)) return
  const source = readFileSync(file, 'utf8')
  distFacingSources.set(file, source)
  for (const imported of ts.preProcessFile(source, true).importedFiles) {
    const resolved = ts.resolveModuleName(
      imported.fileName,
      file,
      config.options,
      ts.sys,
    ).resolvedModule?.resolvedFileName
    if (resolved?.startsWith(dbTests)) addDistFacingSource(resolved)
  }
}
for (const file of distFacingRoots) addDistFacingSource(file)
const distFacingFiles = [...distFacingSources]

for (const name of candidates) {
  if (unsafe.has(name)) continue
  // For any name with non-private declarations (internal class or interface
  // members), block any word-boundary mention in other packages or dist-facing
  // tests so object-literal option keys like `{ activeBuckets }` cannot drift.
  const use = nonPrivateUsed.has(name)
    ? new RegExp(`\\b${name}\\b`)
    : new RegExp(`\\.${name}\\b|[\`'"]${name}[\`'"]`)
  const hit = otherFiles.find(([, text]) => use.test(text))
  if (hit) mark(name, `used in ${path.relative(root, hit[0])}`)
  if (!unsafe.has(name)) {
    const distHit = distFacingFiles.find(([, text]) => use.test(text))
    if (distHit) mark(name, `used in ${path.relative(root, distHit[0])}`)
  }
}

const safe = new Set([...candidates].filter((name) => !unsafe.has(name)))
const identifiers = new Set(
  [...dbFiles, ...ivmFiles]
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')
    .match(/[A-Za-z_$][\w$]*/g),
)
const cache = JSON.parse(readFileSync(cachePath, 'utf8'))

if (write) {
  const next = {}
  const taken = new Set()
  for (const [name, short] of Object.entries(cache))
    if (safe.has(name) && !identifiers.has(short) && !taken.has(short)) {
      next[name] = short
      taken.add(short)
    }
  const first = `abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$`
  const rest = `${first}0123456789`
  function* shortNames() {
    for (const a of first) yield a
    for (const a of first) for (const b of rest) yield a + b
    for (const a of first)
      for (const b of rest) for (const c of rest) yield a + b + c
  }
  const free = shortNames()
  const added = [...safe]
    .filter((name) => !(name in next))
    .sort(
      (a, b) =>
        (useCounts.get(b) ?? 0) * b.length -
          (useCounts.get(a) ?? 0) * a.length || a.localeCompare(b),
    )
  for (const name of added) {
    let short
    do short = free.next().value
    while (identifiers.has(short) || taken.has(short) || safe.has(short))
    next[name] = short
    taken.add(short)
  }
  writeFileSync(cachePath, `${JSON.stringify(next, null, 2)}\n`)
  const dropped = Object.keys(cache).filter((name) => !(name in next))
  console.log(
    `mangle cache: ${Object.keys(next).length} names (${added.length} added, ${dropped.length} dropped)`,
  )
} else {
  const problems = []
  const shorts = new Map()
  for (const [name, short] of Object.entries(cache)) {
    if (!candidates.has(name))
      problems.push(`${name}: no longer a private member (run --write)`)
    else if (unsafe.has(name)) problems.push(`${name}: ${unsafe.get(name)}`)
    if (identifiers.has(short))
      problems.push(`${name} -> ${short}: ${short} is an identifier in src`)
    if (shorts.has(short))
      problems.push(`${name} -> ${short}: also used for ${shorts.get(short)}`)
    shorts.set(short, name)
  }
  if (problems.length > 0) {
    console.error(`Unsafe entries in packages/db/mangle-cache.json:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exit(1)
  }
  const missing = [...safe].filter((name) => !(name in cache)).length
  console.log(
    `mangle cache OK: ${Object.keys(cache).length} names` +
      (missing > 0 ? ` (${missing} more safe names; --write adds them)` : ``),
  )
}
