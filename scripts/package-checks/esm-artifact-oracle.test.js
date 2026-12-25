/**
 * This oracle owns the packed-artifact check's validation pipeline: reject
 * CommonJS distributions and broken declarations, preserve pack failures and
 * their diagnostics, and remove the command's temporary output directory.
 *
 * ```ts
 * pnpm test:build // → accepts an ESM-only package, including JSON asset exports
 * pnpm test:build // → rejects CommonJS output or a JavaScript require export
 * pnpm test:build // → rejects broken declarations and failed pack commands
 * ```
 * Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: remove CJS
 * support. The existing check-built-package.test.mjs also requires rejection
 * of broken declarations. AGENTS.md requires failure fidelity and cleanup.
 * The independent model judges the authored format and tool outcome;
 * it never reads the manifest or classifies filenames to predict acceptance.
 * A dual-format package is the distinguishing case: successful ESM import
 * alone says nothing about whether the package still distributes CommonJS.
 *
 * Histories vary public root/subpath exports, nested conditions, JSON assets,
 * array fallbacks, blocked subpaths, declaration faults, pack outcomes and
 * three kinds of stray CommonJS output. The production driver delivers a real
 * archive through a controlled packer and invokes the real publint/ATTW tools.
 * It records the manifest and files that reached packing, and the child exit
 * status. The check compares acceptance at process exit. Constructions vary
 * incidental names and values while forcing each distribution boundary.
 * When faults overlap, any applicable validation error is allowed. Isolated
 * constructions still require each validator's distinct rejection. This keeps
 * validator order free instead of copying the production short circuit.
 *
 * Limits: POSIX Node, JavaScript export targets, the current publint/ATTW
 * tools, and JSON assets. Workspace package checks receive real pnpm packing;
 * these generated histories control that collaborator's archive and failures.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
} from '../../packages/db/tests/oracle-config.js'

/** @typedef {{ format: string, asset: boolean, nested: boolean, subpath: boolean, array: boolean, exportMap: boolean, pack: string, brokenTypes: boolean, brokenModule: boolean, suffix: number, value: number }} History */

const command = fileURLToPath(
  new URL('../check-built-package.mjs', import.meta.url),
)
const formats = [
  'runtime require',
  'CJS file',
  'CJS declarations',
  'CJS directory',
  'ESM only',
]
const states = [
  ...formats,
  'JSON asset',
  'nested conditions',
  'public subpath',
  'array fallback',
  'broken declarations',
  'failed pack',
  'signaled pack',
  'missing packer',
  'main without export map',
  'broken module field',
  'overlapping package defects',
]
// The complete input is small enough to report directly. Disabling shrinking
// preserves the grammar and all run budgets while keeping process-startup work
// inside oracle-gaps' ten-second per-mutant limit.
const arbitrary = fc.noShrink(
  fc.record({
    format: fc.constantFrom(...formats),
    asset: fc.boolean(),
    nested: fc.boolean(),
    subpath: fc.boolean(),
    array: fc.boolean(),
    exportMap: fc.boolean(),
    pack: fc.constantFrom('success', 'failure', 'signal', 'missing'),
    brokenTypes: fc.boolean(),
    brokenModule: fc.boolean(),
    suffix: fc.integer({ min: 0, max: 99 }),
    value: fc.integer({ min: -100, max: 100 }),
  }),
)

// Validation owns its temporary output, not the package being inspected.
// Compare file bytes and names, ignoring filesystem timestamps.
/** @param {string} directory */
function packageSnapshot(directory) {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((name) => statSync(join(directory, name)).isFile())
    .sort()
    .map((name) => [
      name,
      readFileSync(join(directory, name)).toString('base64'),
    ])
}

/**
 * @param {History} history
 * @param {(checkpoint: string, value: unknown) => void} observe
 */
function runArtifact(history, observe) {
  const root = mkdtempSync(join(tmpdir(), 'esm-artifact-oracle-'))
  const directory = join(root, 'package')
  const bin = join(root, 'bin')
  const scratch = join(root, 'scratch')
  mkdirSync(bin)
  mkdirSync(scratch)
  symlinkSync(process.execPath, join(bin, 'node'))
  symlinkSync('/usr/bin/tar', join(bin, 'tar'))
  symlinkSync('/usr/bin/gzip', join(bin, 'gzip'))
  /** @param {string} file @param {string} text */
  const write = (file, text) => {
    const path = join(directory, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  try {
    write('dist/esm/index.js', `export const value = ${history.value}\n`)
    write(
      'dist/esm/index.d.ts',
      'export declare const value: number\n' +
        (history.brokenTypes ? "export * from './missing.js'\n" : ''),
    )
    /** @type {{ import: { types: string, default: string }, require?: string | string[] }} */
    const entry = {
      import: {
        types: './dist/esm/index.d.ts',
        default: './dist/esm/index.js',
      },
    }
    if (history.format === 'runtime require')
      entry.require = history.array
        ? ['./dist/esm/index.js']
        : './dist/esm/index.js'
    if (history.format === 'CJS file')
      write('dist/legacy.cjs', `exports.value = ${history.value}\n`)
    if (history.format === 'CJS declarations')
      write('dist/legacy.d.cts', 'export declare const value: number\n')
    if (history.format === 'CJS directory')
      write('dist/cjs/index.js', `export const value = ${history.value}\n`)
    /** @type {Record<string, unknown>} */
    const entrypoints = {
      '.': history.nested ? { node: entry, default: entry } : entry,
      './blocked': null,
    }
    if (history.subpath)
      entrypoints[`./feature${history.suffix}`] = history.nested
        ? { node: entry, default: entry }
        : entry
    if (history.asset) {
      write('dist/data.json', JSON.stringify({ value: history.value }))
      entrypoints['./data.json'] = {
        import: './dist/data.json',
        require: './dist/data.json',
      }
    }
    write(
      'package.json',
      JSON.stringify({
        name: `@tanstack/format-probe-${history.suffix}`,
        version: '0.0.0',
        type: 'module',
        main: './dist/esm/index.js',
        module: history.brokenModule
          ? './dist/esm/missing-module.js'
          : './dist/esm/index.js',
        types: './dist/esm/index.d.ts',
        exports:
          history.exportMap || history.format === 'runtime require'
            ? entrypoints
            : undefined,
        files: ['dist'],
      }),
    )
    // Read the materialized producer inputs, rather than emitting the history's
    // labels. The receipt records which artifact regime actually reached pack.
    const manifest = JSON.parse(
      readFileSync(join(directory, 'package.json'), 'utf8'),
    )
    const files = readdirSync(join(directory, 'dist'), {
      recursive: true,
      encoding: 'utf8',
    })
    const hasRequire =
      manifest.exports !== undefined &&
      JSON.stringify(manifest.exports['.']).includes('"require"')
    const format = hasRequire
      ? 'runtime require'
      : files.includes('legacy.cjs')
        ? 'CJS file'
        : files.includes('legacy.d.cts')
          ? 'CJS declarations'
          : files.includes('cjs/index.js')
            ? 'CJS directory'
            : 'ESM only'
    // The controlled packer delivers an actual archive through pnpm's --out
    // protocol. It avoids resolving pnpm's own modules per generated history.
    // Separate workspace checks receive this premise through real pnpm pack.
    const archive = join(root, 'input.tgz')
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', root, 'package'])
    if (history.pack !== 'missing')
      writeFileSync(
        join(bin, 'pnpm'),
        `#!/usr/bin/env node
const fs = require('node:fs')
console.error('artifact-producer-received')
const mode = process.env.ARTIFACT_PACK_MODE
if (mode === 'failure') { console.log('artifact-pack-failed'); process.exit(17) }
if (mode === 'signal') process.kill(process.pid, 'SIGTERM')
else fs.copyFileSync(process.env.ARTIFACT_ARCHIVE, process.argv[process.argv.indexOf('--out') + 1])
`,
        { mode: 0o755 },
      )
    const before = packageSnapshot(directory)
    const result = spawnSync(
      process.execPath,
      [command, '--profile', 'esm-only'],
      {
        cwd: directory,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...process.env,
          // Supply tar's gzip helper too; pnpm exists only when authored.
          PATH: bin,
          TMPDIR: scratch,
          TMP: scratch,
          TEMP: scratch,
          ARTIFACT_PACK_MODE: history.pack,
          ARTIFACT_ARCHIVE: archive,
        },
      },
    )
    observe('artifact check', {
      status: result.status,
      cleanup: readdirSync(scratch).length === 0,
      inputPreserved:
        JSON.stringify(packageSnapshot(directory)) === JSON.stringify(before),
      producer: result.stderr.includes('artifact-producer-received'),
      failedPackOutput:
        result.stdout.includes('artifact-pack-failed') ||
        result.stderr.includes('artifact-pack-failed'),
      launchError: result.stderr.includes('ENOENT'),
      signalError: result.stderr.includes('was terminated by'),
      formatError: result.stderr.includes('ESM-only package'),
      typeError: /internal resolution error/i.test(result.stdout),
      metadataError: result.stdout.includes('missing-module.js'),
    })
    if (history.pack === 'success') {
      observe('reach', format)
      if (files.includes('data.json')) observe('reach', 'JSON asset')
      if (manifest.exports?.['.'].node) observe('reach', 'nested conditions')
      if (
        Object.keys(manifest.exports ?? {}).some((name) =>
          name.startsWith('./feature'),
        )
      )
        observe('reach', 'public subpath')
      if (
        Array.isArray(manifest.exports?.['.']?.require) ||
        Array.isArray(manifest.exports?.['.']?.node?.require)
      )
        observe('reach', 'array fallback')
      if (/internal resolution error/i.test(result.stdout))
        observe('reach', 'broken declarations')
      if (result.stdout.includes('missing-module.js'))
        observe('reach', 'broken module field')
      if (
        manifest.module.endsWith('missing-module.js') &&
        readFileSync(join(directory, 'dist/esm/index.d.ts'), 'utf8').includes(
          "from './missing.js'",
        )
      )
        observe('reach', 'overlapping package defects')
      if (manifest.exports === undefined)
        observe('reach', 'main without export map')
    } else if (result.stderr.includes('ENOENT'))
      observe('reach', 'missing packer')
    else if (result.stderr.includes('SIGTERM'))
      observe('reach', 'signaled pack')
    else if ((result.stdout + result.stderr).includes('artifact-pack-failed'))
      observe('reach', 'failed pack')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const law = 'ESM-only distribution'
oracleProperty({
  id: 'package-tests.esm-artifact',
  law: {
    statement:
      'For every delivered package archive and pack outcome, the build check accepts exactly valid ESM-only distributions, preserves failure status and diagnostics, and removes its temporary output directory.',
    authority:
      'Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: remove CJS support; docs/installation.md; scripts/check-built-package.test.mjs; AGENTS.md failure fidelity and cleanup.',
    limits:
      'POSIX Node, controlled pnpm archive/failure protocol, actual publint/ATTW, JavaScript targets and JSON assets; workspace checks separately use real pnpm.',
  },
  owns: ['scripts/check-built-package.mjs'],
  histories: {
    arbitrary,
    runs: 25,
    fixedSeeds: [20261223],
    states,
    constructed: [
      ...formats.map((format) => ({
        name: format,
        enters: [format],
        build: (/** @type {History} */ base) => ({
          ...base,
          format,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      })),
      {
        name: 'ESM with JSON asset',
        enters: ['ESM only', 'JSON asset'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          asset: true,
          exportMap: true,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      },
      {
        name: 'nested ESM export',
        enters: ['ESM only', 'nested conditions'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          nested: true,
          exportMap: true,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      },
      {
        name: 'ESM public subpath',
        enters: ['ESM only', 'public subpath'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          subpath: true,
          exportMap: true,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      },
      {
        name: 'array runtime require',
        enters: ['runtime require', 'array fallback'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'runtime require',
          array: true,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      },
      {
        name: 'main without export map',
        enters: ['ESM only', 'main without export map'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          exportMap: false,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
        }),
      },
      {
        name: 'broken declarations',
        enters: ['ESM only', 'broken declarations'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          pack: 'success',
          brokenTypes: true,
          brokenModule: false,
          exportMap: true,
        }),
      },
      {
        name: 'broken module field',
        enters: ['ESM only', 'broken module field'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          exportMap: false,
          pack: 'success',
          brokenTypes: false,
          brokenModule: true,
        }),
      },
      {
        name: 'overlapping package defects',
        enters: ['ESM only', 'overlapping package defects'],
        build: (/** @type {History} */ base) => ({
          ...base,
          format: 'ESM only',
          pack: 'success',
          brokenTypes: true,
          brokenModule: true,
        }),
      },
      ...['failure', 'signal', 'missing'].map((pack) => ({
        name: `${pack} pack`,
        enters: [
          pack === 'failure'
            ? 'failed pack'
            : pack === 'signal'
              ? 'signaled pack'
              : 'missing packer',
        ],
        build: (/** @type {History} */ base) => ({ ...base, pack }),
      })),
    ].sort((a, b) => {
      // Try each validator's distinguishing witness before overlapping valid
      // packages, so a missing stage is judged within the mutant time limit.
      const priority = [
        'broken module field',
        'broken declarations',
        'runtime require',
        'missing pack',
        'failure pack',
        'signal pack',
      ]
      const left = priority.indexOf(a.name)
      const right = priority.indexOf(b.name)
      return (
        (left < 0 ? priority.length : left) -
        (right < 0 ? priority.length : right)
      )
    }),
    fixed: [
      {
        // A single receiving history reaches the installed validators before
        // the scheduler spends its mutant limit on cheaper rejection paths.
        // Constructed campaigns still provide the required generated reach.
        name: 'module metadata reaches the installed validator',
        history: {
          format: 'ESM only',
          asset: false,
          nested: false,
          subpath: false,
          array: false,
          exportMap: false,
          pack: 'success',
          brokenTypes: false,
          brokenModule: true,
          suffix: 0,
          value: 17,
        },
      },
      {
        name: 'stray CommonJS alongside valid ESM',
        history: {
          format: 'CJS file',
          asset: false,
          nested: false,
          subpath: false,
          array: false,
          exportMap: true,
          pack: 'success',
          brokenTypes: false,
          brokenModule: false,
          suffix: 0,
          value: 17,
        },
      },
    ],
  },
  model: (history) => ({
    accepted: {
      status:
        history.pack === 'failure'
          ? 17
          : history.pack !== 'success' ||
              history.format !== 'ESM only' ||
              history.brokenModule ||
              history.brokenTypes
            ? 1
            : 0,
      cleanup: true,
      inputPreserved: true,
      producer: history.pack !== 'missing',
      failedPackOutput: history.pack === 'failure',
      launchError: history.pack === 'missing',
      signalError: history.pack === 'signal',
    },
    allowedReasons:
      history.pack === 'success'
        ? [
            ...(history.format !== 'ESM only' ? ['format'] : []),
            ...(history.brokenTypes ? ['types'] : []),
            ...(history.brokenModule ? ['metadata'] : []),
          ]
        : [],
    reach: [
      ...(history.pack === 'success'
        ? [
            history.format,
            ...(history.asset ? ['JSON asset'] : []),
            ...(history.nested &&
            (history.exportMap || history.format === 'runtime require')
              ? ['nested conditions']
              : []),
            ...(history.subpath &&
            (history.exportMap || history.format === 'runtime require')
              ? ['public subpath']
              : []),
            ...(history.format === 'runtime require' && history.array
              ? ['array fallback']
              : []),
            ...(history.brokenModule && history.brokenTypes
              ? ['overlapping package defects']
              : []),
            ...(!history.exportMap && history.format !== 'runtime require'
              ? ['main without export map']
              : []),
          ]
        : [
            history.pack === 'failure'
              ? 'failed pack'
              : history.pack === 'signal'
                ? 'signaled pack'
                : 'missing packer',
          ]),
    ].sort(),
  }),
  driver: runArtifact,
  check: (_history, trace, expected) => {
    const values = trace
      .filter((entry) => entry.checkpoint === 'artifact check')
      .map((entry) => entry.value)
    const value = values[0]
    if (
      values.length !== 1 ||
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value)
    )
      return differs('artifact check', law, values, [expected.accepted]) ?? pass
    const { formatError, typeError, metadataError, ...receipt } =
      /** @type {Record<string, unknown>} */ (value)
    const reasons = [
      ...(formatError === true ? ['format'] : []),
      ...(typeError === true ? ['types'] : []),
      ...(metadataError === true ? ['metadata'] : []),
    ]
    const applicable =
      [formatError, typeError, metadataError].every(
        (flag) => typeof flag === 'boolean',
      ) &&
      reasons.every((reason) => expected.allowedReasons.includes(reason)) &&
      reasons.length > 0 === expected.allowedReasons.length > 0
    // The independent model judges which causes apply. The trace then names
    // which allowed validator actually supplied the receiving observation.
    const receiving = [
      ...expected.reach,
      ...(typeError === true ? ['broken declarations'] : []),
      ...(metadataError === true ? ['broken module field'] : []),
    ].sort()
    return (
      differs('artifact check', law, [receipt], [expected.accepted]) ??
      differs('validation cause', law, applicable, true) ??
      differs(
        'receiving reach',
        'artifact receiving reach',
        trace
          .filter((entry) => entry.checkpoint === 'reach')
          .map((entry) => entry.value)
          .sort(),
        receiving,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'an unrelated error cannot prove format rejection',
      law,
      history: { constructed: 'CJS file' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'artifact check'
            ? {
                ...entry,
                value: {
                  .../** @type {object} */ (entry.value),
                  formatError: false,
                  typeError: true,
                },
              }
            : entry,
        ),
    },
    ...states.map((state) => ({
      name: `missing ${state} reach is rejected`,
      law: 'artifact receiving reach',
      history: {
        constructed: formats.includes(state)
          ? state
          : state === 'JSON asset'
            ? 'ESM with JSON asset'
            : state === 'nested conditions'
              ? 'nested ESM export'
              : state === 'public subpath'
                ? 'ESM public subpath'
                : state === 'array fallback'
                  ? 'array runtime require'
                  : state === 'broken declarations'
                    ? state
                    : state === 'failed pack'
                      ? 'failure pack'
                      : state === 'signaled pack'
                        ? 'signal pack'
                        : state === 'missing packer'
                          ? 'missing pack'
                          : state,
      },
      corrupt: (
        /** @type {ReadonlyArray<import('@tanstack/oracles').Observation>} */ trace,
      ) =>
        trace.filter(
          (entry) => entry.checkpoint !== 'reach' || entry.value !== state,
        ),
    })),
    {
      name: 'CommonJS accepted alongside ESM',
      law,
      history: { constructed: 'CJS file' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'artifact check'
            ? {
                ...entry,
                value: { .../** @type {object} */ (entry.value), status: 0 },
              }
            : entry,
        ),
    },
    {
      name: 'JSON asset rejected as CommonJS',
      law,
      history: { constructed: 'ESM with JSON asset' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'artifact check'
            ? {
                ...entry,
                value: { .../** @type {object} */ (entry.value), status: 1 },
              }
            : entry,
        ),
    },
  ],
})
