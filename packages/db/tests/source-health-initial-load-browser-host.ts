/** Static exact-byte host; the browser fixture imports no oracle framework. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import ts from 'typescript'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from './oracle-cleanup.js'
import type { Response } from '@playwright/test'
import type { InitialLoadHistory } from './source-health-initial-load-oracle.js'
import type { InitialLoadTrace } from './source-health-initial-load-driver.js'
import type {} from '../e2e/source-health-initial-load.js'

const root = resolve(import.meta.dirname, `../../..`)
const target = resolve(
  root,
  `packages/db/src/query/live/collection-config-builder.ts`,
)
const hash = (value: string | Uint8Array) =>
  createHash(`sha256`).update(value).digest(`hex`)

export type InitialLoadSourceOverlay = {
  path: string
  originalSHA256: string
  position: number
  original: string
  replacement: string
}

/** Explicit authored source overlay; it is not a framework mutation channel. */
export async function readInitialLoadOverlay(
  path: string,
): Promise<InitialLoadSourceOverlay> {
  const value: unknown = JSON.parse(await readFile(path, `utf8`))
  if (
    value === null ||
    typeof value !== `object` ||
    !(`path` in value) ||
    typeof value.path !== `string` ||
    !(`originalSHA256` in value) ||
    typeof value.originalSHA256 !== `string` ||
    !(`position` in value) ||
    typeof value.position !== `number` ||
    !Number.isInteger(value.position) ||
    !(`original` in value) ||
    typeof value.original !== `string` ||
    !(`replacement` in value) ||
    typeof value.replacement !== `string`
  )
    throw new Error(`Invalid authored initial-load source overlay`)
  return value as InitialLoadSourceOverlay
}

/**
 * Apparatus premise, not a product judgment: the emitted native branch must
 * retain its real runtime access and helper, with no lexical process shim.
 */
export function inspectInitialLoadArtifact(code: string) {
  const file = ts.createSourceFile(
    `initial-load.js`,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const methods: Array<ts.MethodDeclaration> = []
  const functions: Array<ts.FunctionDeclaration> = []
  const processBindings: Array<string> = []
  const walk = (node: ts.Node) => {
    if (
      ts.isMethodDeclaration(node) &&
      node.name.getText(file) === `recordSubsetError`
    )
      methods.push(node)
    if (ts.isFunctionDeclaration(node)) functions.push(node)
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isBindingElement(node) ||
        ts.isImportClause(node) ||
        ts.isImportSpecifier(node) ||
        ts.isNamespaceImport(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === `process`
    )
      processBindings.push(node.getText(file))
    ts.forEachChild(node, walk)
  }
  walk(file)
  const method = methods.length === 1 ? methods[0] : undefined
  if (!method?.body)
    throw new Error(
      `The emitted initial subset-error method is absent or ambiguous`,
    )
  const fatal = method.body.statements.find(
    (node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.expression.getText(file) === `fatalBeforeReady`,
  )
  if (!fatal || !ts.isBlock(fatal.thenStatement))
    throw new Error(`The emitted fatal-initial branch is absent`)
  const statement = fatal.thenStatement.statements.find(
    (node): node is ts.ExpressionStatement =>
      ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      node.expression.expression.getText(file) === `this.failQuery`,
  )
  const conditional =
    statement && ts.isCallExpression(statement.expression)
      ? statement.expression.arguments[0]
      : undefined
  if (
    !conditional ||
    !ts.isConditionalExpression(conditional) ||
    !ts.isBinaryExpression(conditional.condition)
  )
    throw new Error(`The emitted initial environment guard changed shape`)
  const guard = conditional.condition
  const operator = guard.operatorToken.getText(file)
  if (operator !== `&&` && operator !== `||`)
    throw new Error(`The emitted initial environment operator is absent`)
  const readsRuntimeEnvironment = (node: ts.Node): boolean =>
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
    ts.isPropertyAccessExpression(node.left) &&
    node.left.name.text === `NODE_ENV` &&
    ts.isPropertyAccessExpression(node.left.expression) &&
    node.left.expression.name.text === `env` &&
    ts.isIdentifier(node.left.expression.expression) &&
    node.left.expression.expression.text === `process` &&
    (ts.isStringLiteral(node.right) ||
      ts.isNoSubstitutionTemplateLiteral(node.right)) &&
    node.right.text === `production`
  if (
    !ts.isCallExpression(guard.left) ||
    !ts.isIdentifier(guard.left.expression) ||
    !readsRuntimeEnvironment(guard.right)
  )
    throw new Error(`The emitted runtime environment access was replaced`)
  const helper = functions.find(
    (node) =>
      node.name?.getText(file) === guard.left.getChildAt(0, file).getText(file),
  )
  if (
    !helper?.body ||
    !helper.body.statements.some(
      (node) =>
        ts.isTryStatement(node) &&
        node.catchClause &&
        node.tryBlock.statements.some(
          (returned) =>
            ts.isReturnStatement(returned) &&
            returned.expression &&
            readsRuntimeEnvironment(returned.expression),
        ) &&
        node.catchClause.block.statements.some(
          (returned) =>
            ts.isReturnStatement(returned) &&
            returned.expression?.kind === ts.SyntaxKind.FalseKeyword,
        ),
    )
  )
    throw new Error(`The emitted no-process helper was replaced`)
  if (processBindings.length)
    throw new Error(`The emitted artifact supplies a lexical process binding`)
  return {
    operator,
    processBindings,
    targetMethodSHA256: hash(method.getText(file)),
    artifactSHA256: hash(code),
  }
}

export function requireAbsentProcess(environment: {
  typeofProcess: string
  processInGlobal: boolean
  processOwn: boolean
  descriptorPresent: boolean
}) {
  if (
    environment.typeofProcess !== `undefined` ||
    environment.processInGlobal ||
    environment.processOwn ||
    environment.descriptorPresent
  )
    throw new Error(`The receiving browser supplies process`)
}

export function requireExactInitialLoadDelivery(
  artifact: string,
  received: string,
  executed: string,
) {
  if (artifact !== received)
    throw new Error(`HTTP source differs from the sealed initial-load artifact`)
  if (artifact !== executed)
    throw new Error(
      `Executed source differs from the sealed initial-load artifact`,
    )
  return {
    artifactSHA256: hash(artifact),
    servedSHA256: hash(received),
    executedSHA256: hash(executed),
  }
}

export async function startInitialLoadChromium(
  options: {
    overlay?: InitialLoadSourceOverlay
    evidence?: string
  } = {},
) {
  const evidence =
    options.evidence ??
    (await mkdtemp(join(tmpdir(), `tanstack-source-health-initial-`)))
  await mkdir(evidence, { recursive: true })
  process.stdout.write(`SOURCE_HEALTH_BROWSER_EVIDENCE=${evidence}\n`)
  const save = async (path: string, value: unknown) =>
    writeFile(join(evidence, path), `${JSON.stringify(value, null, 2)}\n`)
  const inputs: Record<
    string,
    { physicalSHA256: string; loadedSHA256: string }
  > = {}
  let server: ReturnType<typeof createServer> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    const overlay = options.overlay
    if (overlay && resolve(root, overlay.path) !== target)
      throw new Error(`The authored overlay names another target`)
    const result = await build({
      absWorkingDir: root,
      entryPoints: [
        resolve(root, `packages/db/e2e/source-health-initial-load.ts`),
      ],
      bundle: true,
      write: false,
      platform: `browser`,
      format: `iife`,
      target: `es2020`,
      define: { process: `process` },
      minify: false,
      treeShaking: false,
      sourcemap: false,
      metafile: true,
      logLevel: `silent`,
      alias: {
        '@tanstack/db-ivm': resolve(root, `packages/db-ivm/src/index.ts`),
      },
      plugins: [
        {
          name: `record-initial-load-source-inputs`,
          setup(builder) {
            builder.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
              const physical = await readFile(path, `utf8`)
              let contents = physical
              if (overlay && path === target) {
                if (
                  hash(physical) !== overlay.originalSHA256 ||
                  physical.slice(
                    overlay.position,
                    overlay.position + overlay.original.length,
                  ) !== overlay.original
                )
                  throw new Error(
                    `The authored overlay no longer matches current source`,
                  )
                contents =
                  physical.slice(0, overlay.position) +
                  overlay.replacement +
                  physical.slice(overlay.position + overlay.original.length)
              }
              inputs[path] = {
                physicalSHA256: hash(physical),
                loadedSHA256: hash(contents),
              }
              return {
                contents,
                loader: extname(path).endsWith(`ts`) ? `ts` : `js`,
                resolveDir: dirname(path),
              }
            })
          },
        },
      ],
    })
    const artifact = result.outputFiles[0]!.text
    // Retain build output before apparatus checks, including a setup failure.
    await writeFile(join(evidence, `artifact.js`), artifact)
    await save(`build-inputs.json`, {
      inputs,
      overlay: overlay ?? null,
      metafile: result.metafile,
    })
    const facts = inspectInitialLoadArtifact(artifact)
    if (facts.operator !== (overlay?.replacement ?? `&&`))
      throw new Error(
        `The delivered guard is not the requested original/overlay`,
      )
    await save(`build.json`, {
      facts,
      inputs,
      overlay: overlay ?? null,
      metafile: result.metafile,
    })
    const artifactPath = `/initial-${facts.artifactSHA256}.js`
    server = createServer((request, response) => {
      if (request.url === artifactPath) {
        response.writeHead(200, {
          'content-type': `application/javascript; charset=utf-8`,
          'cache-control': `no-store`,
        })
        response.end(artifact)
      } else if (request.url === `/`) {
        response.writeHead(200, {
          'content-type': `text/html; charset=utf-8`,
          'cache-control': `no-store`,
        })
        response.end(
          `<!doctype html><meta charset="utf-8"><script src="${artifactPath}"></script>`,
        )
      } else {
        response.writeHead(404)
        response.end()
      }
    })
    await new Promise<void>((yes, no) => {
      server!.once(`error`, no)
      server!.listen(0, `127.0.0.1`, yes)
    })
    const address = server.address()
    if (!address || typeof address === `string`)
      throw new Error(`The initial-load static server has no port`)
    const origin = `http://127.0.0.1:${address.port}`
    browser = await chromium.launch({ headless: true })
    await save(`runtime.json`, {
      node: process.version,
      chromium: browser.version(),
      executable: chromium.executablePath(),
    })
    let sequence = 0
    return {
      evidence,
      async receive(
        history: InitialLoadHistory,
        probe = true,
      ): Promise<InitialLoadTrace> {
        const folder = `history-${String(++sequence).padStart(4, `0`)}`
        await mkdir(join(evidence, folder))
        const context = await browser!.newContext({ serviceWorkers: `block` })
        const diagnostics: Array<{ name: string; message: string }> = []
        return retainOracleCleanupObservation<InitialLoadTrace>(async () => {
          try {
            const page = await context.newPage()
            page.on(`pageerror`, (error) =>
              diagnostics.push({ name: error.name, message: error.message }),
            )
            const session = await context.newCDPSession(page)
            const scripts: Array<{ url: string; scriptId: string }> = []
            session.on(`Debugger.scriptParsed`, (event) =>
              scripts.push({ url: event.url, scriptId: event.scriptId }),
            )
            await session.send(`Debugger.enable`)
            await session.send(`Network.enable`)
            await session.send(`Network.setCacheDisabled`, {
              cacheDisabled: true,
            })
            let response: Response | undefined
            page.on(`response`, (next) => {
              if (next.url() === origin + artifactPath) response = next
            })
            await page.goto(origin, { waitUntil: `load` })
            if (diagnostics.length)
              throw new Error(
                `The initial-load browser entry failed before its history`,
              )
            const environment = await page.evaluate(() =>
              window.sourceHealthInitialEnvironment(),
            )
            requireAbsentProcess(environment)
            const received = await response?.text()
            const script = scripts.find(
              (entry) => entry.url === origin + artifactPath,
            )
            if (received === undefined || !script)
              throw new Error(
                `The receiving artifact was not delivered and executed`,
              )
            const executed = (
              await session.send(`Debugger.getScriptSource`, {
                scriptId: script.scriptId,
              })
            ).scriptSource
            const delivery = requireExactInitialLoadDelivery(
              artifact,
              received,
              executed,
            )
            await save(`${folder}/delivery.json`, {
              ...delivery,
              environment,
              scriptId: script.scriptId,
              facts,
            })
            const trace = await page.evaluate(
              ({ history: input, probe: expose }) =>
                window.runSourceHealthInitialLoad(input, expose),
              { history, probe },
            )
            await save(`${folder}/public-trace.json`, trace)
            return trace
          } catch (error) {
            await save(`${folder}/setup-or-driver-failure.json`, {
              name: error instanceof Error ? error.name : null,
              message: String(error),
            })
            throw error
          } finally {
            await save(`${folder}/browser-diagnostics.json`, diagnostics)
          }
        }, [() => context.close()])
      },
      async close() {
        await withOracleCleanup(
          () => browser!.close(),
          [
            () =>
              new Promise<void>((yes, no) =>
                server!.close((error) => (error ? no(error) : yes())),
              ),
            async () => {
              const mismatches: Array<string> = []
              for (const [path, input] of Object.entries(inputs))
                if (hash(await readFile(path)) !== input.physicalSHA256)
                  mismatches.push(path)
              await save(`final-input-correspondence.json`, {
                inputs: Object.keys(inputs).length,
                mismatches,
              })
              if (mismatches.length)
                throw new Error(
                  `Initial-load build inputs changed during the run`,
                )
            },
          ],
        )
      },
    }
  } catch (error) {
    await save(`host-setup-failure.json`, {
      name: error instanceof Error ? error.name : null,
      message: String(error),
    })
    return withOracleCleanup(() => {
      throw error
    }, [
      () => browser?.close(),
      () =>
        server?.listening
          ? new Promise<void>((yes) => server!.close(() => yes()))
          : undefined,
    ])
  }
}
