// @vitest-environment node
import { fc } from '@fast-check/vitest'
import { expect, it } from 'vitest'
import {
  missingRowMetadataHistoriesArbitrary,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  queuedMetadataRepairHistoriesArbitrary,
  readHoldDurabilityHistoriesArbitrary,
  retiredDemandHeldRowBatch,
  retiredDemandReached,
  runSessionHistory,
  seedReinsertReloadReplay,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  recoveryPhases,
  recoverySchedulesArbitrary,
  runRecoverySchedule,
} from '../../db/tests/sync-metadata-recovery-oracle'
import { createPersistedDriver } from './sync-metadata-session-persisted-driver'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import type {
  SessionAction,
  SessionDriver,
} from '../../db/tests/sync-metadata-session-oracle'
import type { RecoveryPhase } from '../../db/tests/sync-metadata-recovery-oracle'

it(`credits a retired-demand delete only while the peer can delete the held row`, async () => {
  const name = `core-held row deleted by peer reload`
  for (const repeats of [1, 3]) {
    const { history } = retiredDemandHeldRowBatch(repeats).find(
      (entry) => entry.name === name,
    )!
    const prefix = history.slice(0, -3)
    const suffix = history.slice(-3)
    const remove = { type: `remove`, key: 2 } as const
    const cases: Array<[Array<SessionAction>, string | undefined]> = [
      [history, name],
      [[...prefix, remove, ...suffix], undefined],
      [
        [
          ...prefix,
          remove,
          { type: `upsert`, key: 2, metadata: true },
          ...suffix,
        ],
        name,
      ],
    ]
    for (const [actions, reached] of cases) {
      const result = await runSessionHistory(
        persistedPeerOnDemandGrammar,
        actions,
        () => createPersistedDriver(true, true, false, true, false, true, true),
      )
      expect(result.mismatch).toBeUndefined()
      expect(result.steps).toBe(actions.length)
      expect(retiredDemandReached(actions)).toBe(reached)
    }
  }
})

it(`retains missing-row metadata boundaries in every generated batch`, () => {
  const required = new Set([
    `immediate: kept`,
    `immediate: explicit`,
    `core held: kept`,
    `core held: explicit`,
    `committed sets dropped before recreation: immediate`,
    `committed sets dropped before recreation: core held`,
    `after source truncate: immediate`,
    `after source truncate: core held`,
    `peer row replaces metadata`,
    `peer row update keeps metadata`,
    `peer metadata replaces metadata`,
    `unknown writes replace metadata`,
    `peer delete clears metadata`,
    `source delete clears metadata`,
    `source truncate clears metadata`,
  ])
  for (const batch of fc.sample(missingRowMetadataHistoriesArbitrary, {
    seed: 2220037,
    numRuns: 8,
  })) {
    expect(batch).toHaveLength(required.size)
    expect(new Set(batch.map(({ name }) => name))).toEqual(required)
  }
})

it(`rejects a recovery schedule whose boundary the driver cannot hold`, async () => {
  await expect(
    runRecoverySchedule(
      {
        phase: `after-application` as RecoveryPhase,
        interruption: `seed`,
        bare: false,
        value: 0,
      },
      () => createSQLiteDriver(persistedPeerOnDemandGrammar),
    ),
  ).rejects.toThrow(`commit completed without reaching after-application`)
})

it(`retains every recovery boundary and interruption in each generated batch`, () => {
  const required = new Set(
    [`response`, `read`, `application`].flatMap((phase) =>
      [`seed`, `peer`, `cleanup`].flatMap((interruption) =>
        [false, true].map((bare) => `${phase}/${interruption}/${bare}`),
      ),
    ),
  )
  for (const batch of fc.sample(recoverySchedulesArbitrary, {
    seed: 2220035,
    numRuns: 8,
  })) {
    expect(batch).toHaveLength(18)
    expect(
      new Set(
        batch.map(
          ({ phase, interruption, bare }) => `${phase}/${interruption}/${bare}`,
        ),
      ),
    ).toEqual(required)
  }
})

// Deliberately wrong observations calibrate the real shared comparison. These
// are sensitivity tests, not additional product models or production mutants.
it(`rejects a wrong durable write even when a later queued write repairs it`, async () => {
  const cases = fc.sample(queuedMetadataRepairHistoriesArbitrary, {
    seed: 2220031,
    numRuns: 1,
  })[0]!
  for (const { history, bare, held } of cases) {
    const baseline = await runSessionHistory(
      persistedPeerGrammar,
      history,
      () => createPersistedDriver(true, true, false, true),
    )
    expect(baseline.mismatch).toBeUndefined()
    let injected = false
    const mutant = await runSessionHistory(
      persistedPeerGrammar,
      history,
      async () => {
        const driver = await createPersistedDriver(true, true, false, true)
        const trace = driver.storedMetadataTrace!
        const commit = driver.commit
        let commits = 0
        driver.commit = async () => {
          await commit()
          commits++
        }
        driver.storedMetadataTrace = () => {
          const snapshots = trace()
          if (commits < 2 || snapshots.length < 2) return snapshots
          injected = true
          // The final snapshot remains correct. Preserve a wrong intermediate
          // value at the durable transaction cut where a later repair hid it.
          return [
            snapshots[0]!,
            { ...snapshots[0], 1: { corrupt: `kept seed became durable` } },
            ...snapshots.slice(1),
          ]
        }
        return driver
      },
    )
    expect(injected, `${bare}/${held}`).toBe(true)
    expect(mutant.mismatch?.law).toContain(`keeping metadata does not write`)
    expect(mutant.mismatch?.action).not.toBe(`settle`)
  }
}, 30_000)

// Issue #2341 calibration: a wrong intermediate durable write followed by
// repair during a read hold (including buffered-commit abandonment) must fail
// at the release durable-trace cut even when the final durable snapshot agrees.
it(`rejects a wrong intermediate durable write followed by repair during a read hold and abandonment`, async () => {
  const cases = fc
    .sample(readHoldDurabilityHistoriesArbitrary, {
      seed: 2220039,
      numRuns: 1,
    })[0]!
    .filter(({ preloadDemand }) => preloadDemand)
  expect(cases).toHaveLength(6)
  for (const { name, grammar, history: actions } of cases) {
    const repairsKeep = name.startsWith(`applied keep then explicit repair`)
    const history = [...actions]
    if (repairsKeep) {
      // A second row's metadata distinguishes the keep snapshot from the
      // initial snapshot, even after the comparison removes duplicates.
      const firstCommit = history.findIndex(
        (action) => action.type === `commit`,
      )
      history.splice(firstCommit, 0, {
        type: `upsert`,
        key: 2,
        metadata: true,
      })
    }
    const baseline = await runSessionHistory(grammar, history, () =>
      createPersistedDriver(true, true, true, false, false, true, true),
    )
    expect(baseline.mismatch, name).toBeUndefined()
    let injected = false
    const mutant = await runSessionHistory(grammar, history, async () => {
      const driver = await createPersistedDriver(
        true,
        true,
        true,
        false,
        false,
        true,
        true,
      )
      const trace = driver.storedMetadataTrace!
      let released = false
      const release = driver.release
      driver.release = async () => {
        await release()
        released = true
      }
      driver.storedMetadataTrace = () => {
        const snapshots = trace()
        if (!released) return snapshots
        injected = true
        const last = snapshots.at(-1)!
        const wrong = { corrupt: `transient read-hold durable write` }
        if (repairsKeep) {
          const first = snapshots[0]!
          const beforeRepair = snapshots.findIndex(
            (snapshot) =>
              JSON.stringify(snapshot[2]) !== JSON.stringify(first[2]),
          )
          const afterRepair = snapshots.findIndex(
            (snapshot) =>
              JSON.stringify(snapshot[1]) === JSON.stringify(last[1]),
          )
          expect(beforeRepair, name).toBeGreaterThan(0)
          expect(afterRepair, name).toBeGreaterThan(beforeRepair)
          return snapshots.map((snapshot, index) =>
            index >= beforeRepair && index < afterRepair
              ? { ...snapshot, 1: wrong }
              : snapshot,
          )
        }
        // An abandoned transaction must not add a durable write at all.
        return [...snapshots.slice(0, -1), { ...last, 1: wrong }, last]
      }
      return driver
    })
    expect(injected, name).toBe(true)
    expect(mutant.mismatch?.law, name).toContain(
      `keeping metadata does not write`,
    )
    expect(mutant.mismatch?.action, name).toEqual({ type: `release` })
  }
}, 30_000)

const hosts: Array<{ name: string; create: () => Promise<SessionDriver> }> = [
  {
    name: `controlled`,
    create: () => createPersistedDriver(true, true, false, true),
  },
  {
    name: `SQLite`,
    create: () => createSQLiteDriver(persistedPeerOnDemandGrammar),
  },
]
it.each(hosts)(
  `rejects wrong source metadata that appears only after reload ($name)`,
  async ({ create, name }) => {
    const productionPath =
      name === `SQLite` ? persistedPeerOnDemandGrammar : persistedPeerGrammar
    expect(
      (
        await runSessionHistory(
          productionPath,
          seedReinsertReloadReplay,
          create,
        )
      ).mismatch,
    ).toBeUndefined()
    let reached = false
    const result = await runSessionHistory(
      productionPath,
      seedReinsertReloadReplay,
      async () => {
        const driver = await create()
        const peer = driver.peer!
        const observe = driver.observe
        driver.peer = async (...args) => {
          await peer(...args)
          if (args[1] === `reload`) reached = true
        }
        driver.observe = () => {
          const actual = observe()
          return reached
            ? {
                ...actual,
                rowMetadata: {
                  ...actual.rowMetadata,
                  1: { corrupt: `reload` },
                },
              }
            : actual
        }
        return driver
      },
    )
    expect(reached).toBe(true)
    expect(result.mismatch?.law).toBe(
      `source reads its row metadata (metadata.row.get)`,
    )
    expect(result.mismatch?.action).toMatchObject({
      type: `peer`,
      notice: `reload`,
    })
  },
)

it.each(recoveryPhases)(
  `compares source metadata while recovery is held at %s`,
  async (phase) => {
    let injected = false
    await expect(
      runRecoverySchedule(
        { phase, interruption: `seed`, bare: false, value: 7 },
        async () => {
          const driver = await createSQLiteDriver(
            persistedPeerOnDemandGrammar,
            undefined,
            0,
          )
          const hold = driver.holdRecovery
          let holding = false
          driver.holdRecovery = (selected) => {
            const gate = hold(selected)
            return {
              reached: gate.reached.then(() => {
                holding = true
              }),
              release: () => {
                holding = false
                gate.release()
              },
            }
          }
          const observe = driver.observe
          driver.observe = () => {
            const actual = observe()
            if (!holding) return actual
            injected = true
            return {
              ...actual,
              rowMetadata: {
                ...actual.rowMetadata,
                1: { corrupt: `before application` },
              },
            }
          }
          return driver
        },
      ),
    ).rejects.toThrow(`held ${phase}`)
    expect(injected).toBe(true)
  },
)

it.each(recoveryPhases)(
  `compares stale source reads when cleanup interrupts %s`,
  async (phase) => {
    let injected = false
    await expect(
      runRecoverySchedule(
        { phase, interruption: `cleanup`, bare: true, value: 7 },
        async () => {
          const driver = await createSQLiteDriver(
            persistedPeerOnDemandGrammar,
            undefined,
            0,
          )
          const stop = driver.stopSource
          const observe = driver.observe
          let ended = false
          driver.stopSource = () => {
            const pending = stop()
            ended = true
            return pending
          }
          driver.observe = () => {
            const actual = observe()
            if (!ended) return actual
            injected = true
            return {
              ...actual,
              rowMetadata: {
                ...actual.rowMetadata,
                1: { corrupt: `stale recovery` },
              },
            }
          }
          return driver
        },
      ),
    ).rejects.toThrow(`cleanup started`)
    expect(injected).toBe(true)
  },
)
