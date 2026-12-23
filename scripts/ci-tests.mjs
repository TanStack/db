import { execFileSync, spawn } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Keep package selection in one place for both builds and tests. A new package
// with a test script must be assigned here before CI can pass.
//
// Each package job runs its entries as separate Vitest processes with one
// worker each, at most four at a time on the four-core runner, in the order
// listed: list the longest entries first. An entry is one of
//
// - `{ package }`: the package's test files that no other entry names;
// - `{ package, file }`: one test file;
// - `{ package, file, part }`: one part of an oracle file, by unit kind:
//   `fixed` runs its fixed-seed units, `random` its random-seed units, and
//   `other` every other test (determinism, calibrations, fixed and
//   enumerated histories). An oracle file whose units alone outlast a job is
//   split this way, in all three parts.
//
// An entry with `config` in place of `package` runs that Vitest config from
// the repository root: the repository scripts' oracles, or the adapter oracle
// browser receivers of the E2E workflow's `adapter-browser` jobs.
//
// Every package with a test script, and every config, has exactly one entry
// without a file, so a new test file runs without an edit here. Each test runs
// exactly once. The times beside the entries are their seconds on CI beside
// their neighbours, from the runs that each job's comment names; they vary
// with what runs beside them. `scripts/ci-partition.py` proposes the
// partition from those seconds (`docs/contributing/ci.md`).
const testParts = {
  fixed: `fixed seed `,
  random: `^(?!.*fixed seed ).*random seed`,
  other: `^(?!.*(?:fixed seed |random seed))`,
}
// A file whose `other` part alone outlasts a job runs that part in two
// pieces: its calibrations, and its other histories (fixed, constructed, and
// determinism).
const otherParts = {
  calibrations: `^(?!.*(?:fixed seed |random seed)).*calibration: `,
  histories: `^(?!.*(?:fixed seed |random seed|calibration: ))`,
}
const partPatterns = { ...testParts, ...otherParts }
// The ways to run a file in parts, each test in exactly one.
const partitions = [
  Object.keys(testParts),
  [`fixed`, `random`, ...Object.keys(otherParts)],
]
const pkg = (name, file, part) => ({ package: name, file, part })
const parts = (name, file) =>
  Object.keys(testParts).map((part) => pkg(name, file, part))
const scripts = (file, part) => ({
  config: `scripts/oracle-scripts.vitest.config.mjs`,
  file,
  part,
})
// A receiver drives real Chromium through Playwright, so its config runs one
// file at a time and its jobs run one entry at a time (`familySlots`).
const receiver = (file, part) => ({
  config: `packages/browser-db-sqlite-persistence/vitest.adapter-oracles.config.ts`,
  file,
  part,
})
// TrailBase's Chromium receiver is the only file in its own config, so the
// config's entry without a file runs it.
const trailBaseReceiver = {
  config: `packages/trailbase-db-collection/vitest.browser-oracles.config.ts`,
}
// Query's Chromium receiver is likewise the only file in its own config.
const queryReceiver = {
  config: `packages/query-db-collection/vitest.browser-oracles.config.ts`,
}
const powersync = `@tanstack/powersync-db-collection`
const direct = `@tanstack/powersync-direct-db-collection`
const electric = `@tanstack/electric-db-collection`
const conformance = `@tanstack/db-adapter-conformance`
const query = `@tanstack/query-db-collection`
const convex = `@tanstack/convex-db-collection`
const rxdb = `@tanstack/rxdb-db-collection`
const sqliteCore = `@tanstack/db-sqlite-persistence-core`
const browserSqlite = `@tanstack/browser-db-sqlite-persistence`
const reload = `tests/eager-reload-conformance-oracle.property.test.ts`
const baseline = `tests/persisted-baseline-lifecycle-oracle.test.ts`
const liveSource = `tests/eager-live-source-conformance-oracle.property.test.ts`
const startup = `tests/persisted-startup-conformance-oracle.property.test.ts`
const reference = `tests/reference-adapter-oracle.property.test.ts`
const batchDecode = `tests/batch-decode-conformance-oracle.property.test.ts`
const batchDecodeMutations = `tests/batch-decode-mutation-refusal-oracle.property.test.ts`
const initialReceipt = `tests/initial-receipt-conformance-oracle.property.test.ts`
const hookLifecycle = `tests/hook-lifecycle-conformance-oracle.property.test.ts`
const lintScope = `lint-scope-oracle.property.test.js`
const ratchet = `unit-test-ratchet-oracle.property.test.js`
const packageJobs = {
  'ivm-offline': [
    pkg(`@tanstack/offline-transactions`),
    pkg(`@tanstack/db-ivm`),
  ],
  'sqlite-core': [
    ...parts(
      sqliteCore,
      `tests/sync-metadata-session-persisted-oracle.test.ts`,
    ),
    pkg(sqliteCore, `tests/persisted-demand-coverage-campaign-oracle.test.ts`),
    pkg(sqliteCore),
    pkg(sqliteCore, `tests/sync-metadata-missing-row-oracle.test.ts`),
    pkg(sqliteCore, `tests/persisted-options.test.ts`),
  ],
  'sqlite-adapters': [
    pkg(browserSqlite, `tests/multi-tab-electric-oracle.test.ts`),
    pkg(browserSqlite, `tests/persisted-options.test.ts`),
    pkg(browserSqlite),
    pkg(`@tanstack/electron-db-sqlite-persistence`),
    pkg(`@tanstack/tauri-db-sqlite-persistence`),
    pkg(`@tanstack/node-db-sqlite-persistence`),
    pkg(`@tanstack/capacitor-db-sqlite-persistence`),
    pkg(`@tanstack/react-native-db-sqlite-persistence`),
    pkg(`@tanstack/expo-db-sqlite-persistence`),
    pkg(`@tanstack/cloudflare-durable-objects-db-sqlite-persistence`),
  ],
  frameworks: [
    pkg(`@tanstack/react-db`),
    pkg(`@tanstack/angular-db`),
    pkg(`@tanstack/svelte-db`),
    pkg(`@tanstack/solid-db`),
    pkg(`@tanstack/vue-db`),
    pkg(`@tanstack/preact-db`),
    pkg(`@tanstack/react-router-with-db`),
  ],
  // The collection jobs are the partition that `scripts/ci-partition.py`
  // proposed from the seconds in `scripts/ci-partition.json`: each entry's
  // worse time in TanStack/db runs 46671298841 and 46706089577 (the
  // measurements file also holds run 46719044453's). About 1,750
  // entry-seconds per job, so about 440 seconds of tests with four at a
  // time, with at most five native PowerSync entries in one job (they ran up
  // to twice as long when four shared a runner). Four jobs are bound by one
  // entry: batch-decode `random` and `other`, startup `other`, and
  // initial-receipt whole.
  'collections-1': [
    pkg(powersync, batchDecode, `fixed`), // 431
    pkg(conformance), // 348
    pkg(powersync, hookLifecycle, `fixed`), // 258
    pkg(rxdb, `tests/persisted-initial-receipt-oracle.property.test.ts`), // 256
    pkg(powersync, batchDecodeMutations, `other`), // 188
    pkg(powersync, startup, `fixed`), // 166
    pkg(powersync, baseline, `fixed`), // 81
  ],
  'collections-2': [
    pkg(powersync, startup, `other`), // 535
    pkg(electric, `tests/cross-adapter-receipt-oracle.property.test.ts`), // 434
    pkg(powersync, liveSource, `fixed`), // 307
    pkg(query, `tests/refetch-ordered-prefix-oracle.test.ts`), // 193
    pkg(powersync, batchDecodeMutations, `random`), // 130
    pkg(powersync, hookLifecycle, `random`), // 129
  ],
  'collections-3': [
    pkg(convex), // 442
    pkg(conformance, reference, `fixed`), // 358
    pkg(powersync, baseline, `other`), // 310
    pkg(electric, liveSource, `fixed`), // 177
    pkg(powersync, batchDecodeMutations, `fixed`), // 157
    pkg(direct, `tests/cursor-persisted-demand-oracle.property.test.ts`), // 105
    pkg(direct, `tests/persisted-initial-receipt-oracle.property.test.ts`), // 97
    pkg(powersync, baseline, `random`), // 82
    // Supabase landed after the solve: 152 seconds on main, in the job with
    // the most room.
    pkg(`@tanstack/supabase-db-collection`), // 152
  ],
  'collections-4': [
    pkg(powersync, batchDecode, `other`), // 438
    pkg(direct), // 422
    pkg(powersync, reload, `other`), // 332
    pkg(powersync), // 200
    pkg(electric, liveSource, `random`), // 182
    pkg(powersync, reload, `fixed`), // 154
  ],
  'collections-5': [
    pkg(query), // 467
    pkg(conformance, reference, `other`), // 371
    pkg(convex, liveSource), // 262
    pkg(electric), // 260
    pkg(powersync, `tests/demand-union-conformance-oracle.property.test.ts`), // 205
    pkg(direct, liveSource, `other`), // 92
    pkg(electric, liveSource, `other`), // 36
    pkg(direct, liveSource, `random`), // 35
  ],
  'collections-6': [
    pkg(powersync, initialReceipt), // 543
    pkg(conformance, reference, `random`), // 359
    pkg(powersync, liveSource, `random`), // 354
    pkg(rxdb), // 314
    pkg(powersync, reload, `random`), // 119
    pkg(direct, liveSource, `fixed`), // 39
  ],
  'collections-7': [
    pkg(powersync, batchDecode, `random`), // 594
    pkg(`@tanstack/trailbase-db-collection`), // 355
    pkg(powersync, hookLifecycle, `other`), // 258
    pkg(powersync, liveSource, `other`), // 223
    pkg(
      direct,
      `tests/on-demand-streams-persisted-conformance-oracle.property.test.ts`,
    ), // 151
    pkg(powersync, startup, `random`), // 146
    pkg(`@tanstack/db-collection-e2e`), // 1
  ],
  // The repository scripts' oracles, which the lint job ran before. Their
  // histories run ESLint and Node in child processes. lint-scope runs whole
  // in a job of its own: its file-wide reach ledger (an afterAll minimum over
  // both campaigns) counts only the histories of its own process.
  'lint-rules': [scripts(`publish-http-oracle.property.test.js`), scripts()],
  'lint-scope': [scripts(lintScope)],
  // The unit-test ratchet runs six lint paths in a fresh repository per
  // history. Its three parts at once took 1,124 s for `other` (calibrations
  // 657 s, determinism 420 s) and about 550 s each for `fixed` and `random`
  // in TanStack/db run 48444170802, so it runs in three jobs.
  'unit-test-ratchet': [scripts(ratchet, `random`), scripts(ratchet, `fixed`)],
  'unit-test-ratchet-calibrations': [scripts(ratchet, `calibrations`)],
  'unit-test-ratchet-histories': [scripts(ratchet, `histories`)],
  // The E2E workflow's adapter oracle browser receivers, one Chromium at a
  // time, from the same solver: about 1,700 seconds each (the worst time in
  // TanStack/db runs 46558374659, 46706089328 and 46719044453). The
  // remainder entry runs seven light receivers and every new one; a receiver
  // that joins the config lands there until the next rebalance. The two
  // heaviest receivers run in their parts.
  'adapter-browser-1': [
    receiver(
      `e2e/powersync-direct-cursor-persisted-demand-oracle.browser.test.ts`,
    ), // 478
    receiver(`e2e/powersync-direct-eager-source-oracle.browser.test.ts`), // 341
    receiver(
      `e2e/native-powersync-batch-decode-mutations-oracle.browser.test.ts`,
      `fixed`,
    ), // 277
    receiver(
      `e2e/native-powersync-batch-decode-mutations-oracle.browser.test.ts`,
      `other`,
    ), // 168
    receiver(`tests/native-browser-context-oracle.test.ts`), // 136
    trailBaseReceiver, // 106
    receiver(`e2e/powersync-direct-subsets-oracle.browser.test.ts`), // 99
    receiver(`e2e/powersync-direct-decode-oracle.browser.test.ts`), // 92
  ],
  'adapter-browser-2': [
    receiver(`e2e/powersync-direct-persisted-subsets-oracle.browser.test.ts`), // 971
    receiver(
      `e2e/native-powersync-batch-decode-oracle.browser.test.ts`,
      `fixed`,
    ), // 632
    receiver(`e2e/powersync-direct-eager-oracle.browser.test.ts`), // 45
    receiver(`e2e/powersync-direct-startup-oracle.browser.test.ts`), // 23
    receiver(`tests/opfs-fixture-cleanup.test.ts`), // 17
    receiver(`tests/trailbase-browser-fidelity.test.ts`), // 6
    queryReceiver, // 3
  ],
  'adapter-browser-3': [
    receiver(`e2e/persisted-source-fifo-oracle.browser.test.ts`, `random`), // 695
    receiver(
      `e2e/native-powersync-batch-decode-oracle.browser.test.ts`,
      `other`,
    ), // 386
    receiver(), // 616: seven receivers of 11 to 137 seconds
  ],
  'adapter-browser-4': [
    receiver(`e2e/persisted-source-fifo-oracle.browser.test.ts`, `fixed`), // 699
    receiver(`e2e/adapter-persisted-demand-oracle.browser.test.ts`), // 382
    receiver(`tests/persisted-baseline-lifecycle-oracle.test.ts`), // 317
    receiver(
      `e2e/native-powersync-batch-decode-mutations-oracle.browser.test.ts`,
      `random`,
    ), // 275
    receiver(`e2e/powersync-direct-startup-ownership-oracle.browser.test.ts`), // 19
    receiver(`e2e/powersync-direct-mutation-oracle.browser.test.ts`), // 5
  ],
  'adapter-browser-5': [
    receiver(
      `e2e/native-powersync-batch-decode-oracle.browser.test.ts`,
      `random`,
    ), // 745
    receiver(`e2e/native-powersync-hooks-oracle.browser.test.ts`), // 744
    receiver(`e2e/powersync-direct-persisted-demand-oracle.browser.test.ts`), // 77
    receiver(`e2e/resume-row-projection-oracle.browser.test.ts`), // 48
    receiver(`e2e/query-cross-adapter-oracle.browser.test.ts`), // 48
    receiver(`e2e/powersync-direct-request-boundary-oracle.browser.test.ts`), // 35
  ],
  'adapter-browser-6': [
    receiver(`e2e/persisted-source-fifo-oracle.browser.test.ts`, `other`), // 776
    receiver(`e2e/query-persisted-direct-ownership-oracle.browser.test.ts`), // 374
    receiver(`e2e/native-powersync-union-oracle.browser.test.ts`), // 265
    receiver(`tests/trailbase-hydration-oracle.test.ts`), // 161
    receiver(`e2e/query-rejected-write-cutoff-oracle.browser.test.ts`), // 91
    receiver(`e2e/adapter-persisted-demand-acceptance-oracle.browser.test.ts`), // 29
  ],
  // The follower-composition receivers, at their PR budget of one base per
  // constructed history (packages/db/tests/real-host-budget.ts; the nightly
  // workflow runs these groups with the full budget). Seconds are one at a
  // time on an Arca Arclet with prebuilt pages, packed to about 1,750 each.
  'adapter-browser-7': [
    receiver(`e2e/sync-metadata-session-oracle.browser.test.ts`, `histories`), // 840
    receiver(`e2e/sync-metadata-session-oracle.browser.test.ts`, `fixed`), // 449
    receiver(
      `e2e/sync-metadata-session-oracle.browser.test.ts`,
      `calibrations`,
    ), // 332
    receiver(`e2e/sync-metadata-schema-local-mutation-oracle.browser.test.ts`), // 46
    receiver(`e2e/opfs-request-order-oracle.browser.test.ts`), // 35
  ],
  'adapter-browser-8': [
    receiver(
      `e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
      `calibrations`,
    ), // 896
    receiver(`e2e/sync-metadata-session-oracle.browser.test.ts`, `random`), // 445
    receiver(
      `e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
      `histories`,
    ), // 285
    receiver(`e2e/electric-resume-authority-sdk-oracle.browser.test.ts`), // 141
  ],
  'adapter-browser-9': [
    receiver(`e2e/sync-metadata-recreation-oracle.browser.test.ts`), // 781
    receiver(`tests/follower-rotation-opfs-oracle.test.ts`), // 644
    receiver(`e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`, `fixed`), // 148
    receiver(
      `e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
      `random`,
    ), // 147
  ],
  'adapter-browser-10': [
    receiver(`e2e/reload-reconciliation-oracle.browser.test.ts`), // 631
    receiver(`e2e/atomic-subset-reload-oracle.browser.test.ts`), // 371
    receiver(`e2e/sync-metadata-schema-factory-oracle.browser.test.ts`), // 258
    receiver(`e2e/electric-source-delivery-sdk-oracle.browser.test.ts`), // 249
    receiver(`e2e/sync-metadata-cleanup-lineage-oracle.browser.test.ts`), // 247
  ],
}

const root = fileURLToPath(new URL(`../`, import.meta.url))
// A function, not patterns: the E2E workflow's Node 22 `globSync` accepts
// only a function here.
const outsideBuilds = (entry) =>
  /(^|\/)(node_modules|dist)(\/|$)/.test(
    typeof entry === `string` ? entry : entry.name,
  )
const manifests = new Map(
  globSync(`packages/**/package.json`, {
    cwd: root,
    exclude: outsideBuilds,
  }).map((file) => {
    const manifest = JSON.parse(readFileSync(join(root, file), `utf8`))
    return [manifest.name, { manifest, directory: dirname(file) }]
  }),
)
const testPackages = [...manifests.values()]
  .map(({ manifest }) => manifest)
  .filter((manifest) => manifest.scripts?.test)
const entries = Object.values(packageJobs).flat()
// An entry's owner: its package, or the scripts config that it runs under.
const owner = (entry) => entry.package ?? entry.config
const assigned = [
  `@tanstack/db`,
  ...entries.filter((entry) => entry.package).map((entry) => entry.package),
]
for (const name of [
  ...testPackages.map((manifest) => manifest.name),
  ...new Set(entries.filter((entry) => entry.config).map(owner)),
]) {
  if (
    name !== `@tanstack/db` &&
    !entries.some((entry) => owner(entry) === name)
  )
    throw new Error(`Assign ${name} to a CI test group`)
  const rest = entries.filter(
    (entry) => owner(entry) === name && entry.file === undefined,
  )
  if (name !== `@tanstack/db` && rest.length !== 1)
    throw new Error(
      `${name} needs exactly one CI entry for the test files that no other entry names`,
    )
}
for (const name of new Set(assigned)) {
  if (!testPackages.some((manifest) => manifest.name === name)) {
    throw new Error(
      `CI test group names a package without a test script: ${name}`,
    )
  }
}
// The directory whose files an entry names: its package, or its config's.
const entryDirectory = (entry) =>
  entry.package === undefined
    ? dirname(entry.config)
    : manifests.get(entry.package).directory
// A named file is excluded from its owner's other entry by its own name, so
// that name must be unique there. A file runs whole once, or in each of the
// three parts once. A named file is never a type-test file (`*.test-d.ts`):
// those stay with the entry that runs Vitest's typecheck.
for (const entry of entries.filter((candidate) => candidate.file)) {
  const named = globSync(`**/${basename(entry.file)}`, {
    cwd: join(root, entryDirectory(entry)),
    exclude: outsideBuilds,
  })
  if (
    named.length !== 1 ||
    named[0] !== join(entry.file) ||
    /\.test-d\./.test(entry.file)
  )
    throw new Error(
      `CI entry ${owner(entry)} ${entry.file} must name exactly one runtime test file, by a name no other file there has`,
    )
  const same = entries.filter(
    (other) => owner(other) === owner(entry) && other.file === entry.file,
  )
  const whole = same.length === 1 && same[0].part === undefined
  const split = partitions.some(
    (partition) =>
      same.length === partition.length &&
      partition.every((part) => same.some((other) => other.part === part)),
  )
  if (!whole && !split)
    throw new Error(
      `CI entries for ${owner(entry)} ${entry.file} must run it whole once, or once in each part of one partition (${partitions.map((partition) => partition.join(`, `)).join(`; or `)})`,
    )
}

// The DB package's type-level oracles each compile generated consumers, and
// the framework's determinism test compiles its replayed histories again, so
// one of them alone outlasts a shard's other files. They run in their own
// group, db-3, and the two file shards run every other test file, so the
// groups run each DB test file exactly once.
const dbTypeOracles = [`tests/query/virtual-row-fields-types-oracle.test.ts`]

// A listed file that no longer exists would leave db-3 short while its
// renamed successor fell back into a file shard, so every run checks them.
const missingTypeOracles = dbTypeOracles.filter(
  (file) => !existsSync(join(root, `packages/db`, file)),
)
if (missingTypeOracles.length > 0)
  throw new Error(
    `db-3 names missing test files: ${missingTypeOracles.join(`, `)}`,
  )

const entryLabel = (entry) =>
  [
    (entry.package ?? `scripts`).replace(`@tanstack/`, ``),
    entry.file && basename(entry.file),
    entry.part,
  ]
    .filter(Boolean)
    .join(` `)

/** The pnpm arguments that run one package-job entry. */
function entryArgs(entry) {
  const named = entries
    .filter((other) => owner(other) === owner(entry) && other.file)
    .map((other) => other.file)
  const selection =
    entry.file === undefined
      ? // Vitest matches an exclusion by the file's own name; the check above
        // keeps each named file's name unique in its package.
        [...new Set(named)].map((file) => `--exclude=**/${basename(file)}`)
      : [
          entry.file,
          ...(entry.part === undefined
            ? []
            : [`--testNamePattern=${partPatterns[entry.part]}`]),
          // Vitest's typecheck writes one temporary tsconfig beside the
          // package's tsconfig, so two processes of one package that both
          // typecheck overwrite each other's. It checks the package's type
          // tests, which a named file never is, so only the entry without a
          // file runs it.
          `--typecheck.enabled=false`,
        ]
  if (entry.config !== undefined)
    return [
      `exec`,
      `vitest`,
      `run`,
      `--config`,
      entry.config,
      ...selection,
      `--maxWorkers=1`,
    ]
  // Concurrent entries of one package must not share a coverage directory:
  // Vitest refuses a directory that another process holds.
  const coverage = entryLabel(entry).replace(/[^a-z0-9]+/gi, `-`)
  return [
    `--filter`,
    entry.package,
    `run`,
    `test`,
    ...selection,
    `--maxWorkers=1`,
    `--coverage.reportsDirectory=coverage/ci-${coverage}`,
  ]
}

/**
 * Run one entry, prefixing each output line with its label so that the
 * concurrent entries' logs stay readable. Resolves with its exit code.
 */
function runEntry(entry) {
  const label = entryLabel(entry)
  const start = Date.now()
  console.log(`[${label}] start: pnpm ${entryArgs(entry).join(` `)}`)
  const child = spawn(`pnpm`, entryArgs(entry), {
    cwd: root,
    stdio: [`ignore`, `pipe`, `pipe`],
  })
  for (const stream of [child.stdout, child.stderr])
    createInterface({ input: stream }).on(`line`, (line) =>
      console.log(`[${label}] ${line}`),
    )
  return new Promise((resolve) => {
    child.on(`close`, (code, signal) => {
      const seconds = Math.round((Date.now() - start) / 1000)
      console.log(
        `[${label}] end: ${signal ?? `exit ${code}`} after ${seconds}s`,
      )
      resolve({ label, ok: code === 0, seconds })
    })
  })
}

/** Run a job's entries in their listed order, at most `slots` at a time. */
async function runEntries(jobEntries, slots) {
  const queue = [...jobEntries]
  const results = []
  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (queue.length > 0) results.push(await runEntry(queue.shift()))
    }),
  )
  for (const { label, ok, seconds } of results)
    console.log(`${ok ? `pass` : `FAIL`} ${seconds}s ${label}`)
  if (results.some(({ ok }) => !ok)) process.exitCode = 1
}

const [command, group] = process.argv.slice(2)
const family = group?.replace(/-\d+$/, ``)
const familySlots = { 'adapter-browser': 1 }
const dbShards = {
  'db-1': `1/2`,
  'db-2': `2/2`,
  'db-3': undefined,
}
const isDb = Object.hasOwn(dbShards, group)
if (command === `check`) {
  console.log(`CI groups cover all ${testPackages.length} package test scripts`)
} else if (
  ![`build`, `test`].includes(command) ||
  !(isDb || Object.hasOwn(packageJobs, group))
) {
  throw new Error(`Usage: node scripts/ci-tests.mjs <check|build|test> [group]`)
} else if (command === `build`) {
  // pnpm skips packages without a build script, but still builds their
  // dependencies. Keep its topological order for all selected packages.
  //
  // The jobs of one family (`collections-1` to `collections-7`) build every
  // package of the family. A test type-checks against its workspace
  // dependencies' built declarations, including those of a package that it
  // reaches only through another package's test helpers.
  const packages = isDb
    ? [`@tanstack/db`]
    : [
        ...new Set(
          Object.entries(packageJobs)
            .filter(([name]) => name.replace(/-\d+$/, ``) === family)
            .flatMap(([, jobEntries]) =>
              jobEntries.flatMap((entry) => entry.package ?? []),
            ),
        ),
      ]
  // A job of scripts' oracles alone builds nothing: pnpm with no filter
  // would build every package.
  if (packages.length > 0)
    execFileSync(
      `pnpm`,
      [
        ...packages.flatMap((name) => [`--filter`, `${name}...`]),
        `run`,
        `build`,
      ],
      { cwd: root, stdio: `inherit` },
    )
} else if (isDb) {
  const selection =
    group === `db-3`
      ? dbTypeOracles
      : [
          // Vitest matches an exclusion by the file's own name; the names
          // are unique in the package.
          ...dbTypeOracles.map(
            (file) => `--exclude=**/${file.split(`/`).pop()}`,
          ),
          `--shard=${dbShards[group]}`,
        ]
  execFileSync(
    `pnpm`,
    [
      `--filter`,
      `@tanstack/db`,
      `run`,
      `test`,
      ...selection,
      `--maxWorkers=2`,
      `--reporter=default`,
      `--reporter=blob`,
      `--outputFile.blob=.vitest-reports/${group}.json`,
    ],
    { cwd: root, stdio: `inherit` },
  )
  if (group === `db-1`) {
    // The group build is complete. Verify published declarations after runtime
    // suites finish, without rebuilding a dependency they could still read.
    execFileSync(
      `pnpm`,
      [
        `--filter`,
        `@tanstack/db`,
        `exec`,
        `vitest`,
        `run`,
        `--config`,
        `vitest.indexed-db.package.config.ts`,
        `--maxWorkers=2`,
      ],
      { cwd: root, stdio: `inherit` },
    )
  }
} else {
  // Builds are complete: test suites need not wait for dependency suites.
  // Four one-worker processes bound Vitest to the four-core CI runner. A
  // browser receiver job runs one at a time: each entry drives a Chromium.
  await runEntries(packageJobs[group], familySlots[family] ?? 4)
}
