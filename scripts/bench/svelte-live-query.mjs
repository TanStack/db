/**
 * Production-browser comparison for issue #2490. This measures a full-result
 * lookup in a Svelte effect/derived value, not DOM rendering or remote sync.
 * Both variants use the same current DB and Svelte sources. Only the old hook
 * comes from --base. Every timed mutation must publish the expected checksum.
 *
 * pnpm exec node scripts/bench/svelte-live-query.mjs --base 191f411cd
 * Requires workspace dependencies, DB build dependencies and Playwright Chromium.
 * Timing is reported as data; it is never a CI pass/fail threshold.
 */
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { arch, cpus, platform, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(import.meta.url)
const { build, transform } = require('esbuild')
const svelteRequire = createRequire(
  join(root, 'packages/svelte-db/package.json'),
)
const { compileModule } = svelteRequire('svelte/compiler')
const { chromium } = createRequire(join(root, 'packages/db/package.json'))(
  '@playwright/test',
)
const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  return at < 0 ? fallback : process.argv[at + 1]
}
const base = option('base', 'origin/main')
const output = option('output', join(tmpdir(), 'svelte-live-query-speed.json'))
const rounds = Number(option('rounds', '3'))
const warmup = Number(option('warmup', '5'))
const samples = Number(option('samples', '15'))
const sizes = option('sizes', '100,1000,13000').split(',').map(Number)
const consumers = ['data-effect', 'data-derived', 'state-effect']
const hook = join(root, 'packages/svelte-db/src/useLiveQuery.svelte.ts')
const old = execFileSync(
  'git',
  ['show', `${base}:packages/svelte-db/src/useLiveQuery.svelte.ts`],
  { cwd: root, encoding: 'utf8' },
)
if (!old.includes('let internalData = $state<Array<any>>'))
  throw new Error('--base must name the deep-state implementation')
if (
  !readFileSync(hook, 'utf8').includes(
    'let internalData = $state.raw<Array<any>>',
  )
)
  throw new Error('current hook must use raw state')
const benchmarkSource = `import { createCollection, localOnlyCollectionOptions } from '@tanstack/db'
import { flushSync } from 'svelte'
import { useLiveQuery } from '__HOOK__'

function work(input) {
  const byId = new Map()
  let total = 0
  for (const row of input) {
    byId.set(row.id, row)
    total += row.name.length + row.kind.length + row.settings.min + row.settings.max
    for (const parent of row.parents) total += parent.length
    for (const tag of row.tags) total += tag.length
  }
  return total + byId.size
}
window.runBenchmark = async ({count, consumer, warmup, samples}) => {
  const rows = Array.from({length: count}, (_, index) => ({
    id: \`row-\${index}\`, name: \`Row \${index}\`, kind: index % 2 ? 'a' : 'b',
    parents: [\`row-\${(index*7)%count}\`, \`row-\${(index*13)%count}\`],
    tags: ['x','y'], settings: {min:index,max:index+10},
  }))
  const expected = work(rows)
  const measures = []
  let stage = -1
  let current
  let query
  let collection
  const startMount = performance.now()
  const dispose = $effect.root(() => {
    collection = createCollection(localOnlyCollectionOptions({getKey: row => row.id, initialData:rows}))
    query = useLiveQuery(q => q.from({row:collection}))
    const measure = () => {
      const start = performance.now()
      const value = work(consumer === 'state-effect' ? [...query.state.values()] : query.data)
      measures.push({stage, ms: performance.now()-start, value})
      return value
    }
    if (consumer === 'data-derived') {
      const computed = $derived(measure())
      $effect(() => { current = computed })
    } else {
      $effect(() => { current = measure() })
    }
  })
  try {
    flushSync()
    const mountMs = performance.now()-startMount
    if (current !== expected || query.data.length !== count || query.state.size !== count) throw new Error('initial correctness mismatch')
    const results = []
    for (let index=0; index<warmup+samples; index++) {
      stage=index
      const start = performance.now()
      const tx=collection.update('row-0', draft => {draft.name += '!'})
      flushSync()
      await tx.when('settled')
      flushSync()
      const updateMs=performance.now()-start
      if (current !== expected+index+1) throw new Error(\`stale \${consumer} at \${index}: \${current} versus \${expected+index+1}\`)
      const recorded=measures.filter(value=>value.stage===index)
      if (!recorded.length || recorded.some(value=>value.value!==current)) throw new Error('consumer failed to run or showed wrong rows')
      if(index>=warmup) results.push({updateMs, readMs:recorded.reduce((sum,value)=>sum+value.ms,0)/recorded.length, runs:recorded.length})
    }
    return {count,consumer,mountMs,initialReadMs:measures.filter(value=>value.stage===-1).map(value=>value.ms),results,checksum:current,crossOriginIsolated}
  } finally {
    dispose()
    await collection.cleanup({dependents:true})
  }
}
`
const compiled = compileModule(benchmarkSource.replace('__HOOK__', hook), {
  filename: join(root, 'packages/svelte-db/bench.svelte.js'),
  generate: 'client',
  dev: false,
}).js.code
const bundles = new Map()
for (const variant of ['deep', 'raw']) {
  const built = await build({
    stdin: { contents: compiled, resolveDir: join(root, 'packages/svelte-db') },
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    conditions: ['browser', 'production', 'svelte'],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'error',
    write: false,
    plugins: [
      {
        name: 'svelte',
        setup(builder) {
          builder.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
            const source =
              args.path === hook && variant === 'deep'
                ? old
                : readFileSync(args.path, 'utf8')
            const stripped = await transform(source, {
              loader: 'ts',
              format: 'esm',
            })
            return {
              contents: compileModule(stripped.code, {
                filename: args.path,
                generate: 'client',
                dev: false,
              }).js.code,
              loader: 'js',
              resolveDir: args.path.slice(0, args.path.lastIndexOf('/')),
            }
          })
        },
      },
    ],
  })
  bundles.set(`/${variant}.js`, built.outputFiles[0].contents)
}
// Local test server only. Cross-origin isolation enables precise browser clocks.
const server = createServer((req, res) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
  const bundle = bundles.get(req.url)
  res.setHeader('Content-Type', bundle ? 'text/javascript' : 'text/html')
  res.end(bundle ?? '<!doctype html><html><body></body></html>')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
let browser
const records = []
try {
  browser = await chromium.launch({ headless: true })
  const metadata = {
    base: execFileSync('git', ['rev-parse', base], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
    head: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
    browser: await browser.version(),
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0].model,
    svelte: svelteRequire('svelte/package.json').version,
    rounds,
    warmup,
    samples,
  }
  const url = `http://127.0.0.1:${server.address().port}`
  for (let round = 0; round < rounds; round++)
    for (const count of sizes)
      for (const consumer of consumers)
        for (const variant of round % 2 ? ['raw', 'deep'] : ['deep', 'raw']) {
          const page = await browser.newPage()
          try {
            await page.goto(url)
            await page.addScriptTag({ url: `${url}/${variant}.js` })
            const value = await page.evaluate(
              (config) => window.runBenchmark(config),
              { count, consumer, warmup, samples },
            )
            records.push({ round, variant, ...value })
            writeFileSync(
              output,
              JSON.stringify({ ...metadata, records }, null, 2),
            )
            const median = (values) =>
              values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
            console.log(
              JSON.stringify({
                round,
                variant,
                count,
                consumer,
                readMs: median(value.results.map((r) => r.readMs)),
                updateMs: median(value.results.map((r) => r.updateMs)),
              }),
            )
          } finally {
            await page.close()
          }
        }
  console.log(`Raw observations: ${output}`)
} finally {
  if (browser) await browser.close()
  await new Promise((resolve) => server.close(resolve))
}
