// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { Func, PropRef, Value } from '../src/query/ir.js'
import {
  initialLoadProviderRows,
  selectInitialLoadProjection,
  trackInitialPreload,
} from './source-health-initial-load-driver.js'
import {
  checkInitialLoadSnapshot,
  modelInitialLoad,
} from './source-health-initial-load-oracle.js'
import {
  inspectInitialLoadArtifact,
  requireAbsentProcess,
  requireExactInitialLoadDelivery,
} from './source-health-initial-load-browser-host.js'
import type {
  InitialLoadProjectionPremise,
  InitialLoadSnapshot,
} from './source-health-initial-load-driver.js'
import type { InitialLoadHistory } from './source-health-initial-load-oracle.js'

// These ordinary controls judge the recorder/host premises. Product outcomes
// are judged only by the shared source-health oracle and its calibrations.
const artifact = `
function devBuild() { try { return process.env.NODE_ENV !== 'production'; } catch { return false; } }
class Builder { recordSubsetError(error, fatalBeforeReady) {
  if (fatalBeforeReady) { this.failQuery(devBuild() && process.env.NODE_ENV !== 'production' ? 'full' : 'coded', error); }
} }
`

describe(`initial-load receiving apparatus`, () => {
  const healthy = { status: `ready`, error: null, failureReason: null }
  const premise: InitialLoadProjectionPremise = {
    query: {
      status: `loading`,
      preload: { kind: `pending` },
      health: { ...healthy, status: `loading` },
      sourceStatus: `ready`,
      sourceHealth: healthy,
      querySourceHealth: healthy,
    },
    replay: false,
    pending: [{ token: 42, current: true, relevant: true, aborted: false }],
  }

  it(`binds the narrow projection to its selected load token`, () => {
    const selected = selectInitialLoadProjection(premise)
    expect(selected).toEqual({ applicable: true, token: 42 })
    if (!selected.applicable)
      throw new Error(`The positive projection premise was not selected`)
    const history: InitialLoadHistory = {
      outcome: `reject`,
      width: 1,
      firstId: 0,
      extraRows: 0,
      message: ``,
      construction: `random`,
    }
    const actual: InitialLoadSnapshot = {
      ...premise.query,
      status: `error`,
      preload: { kind: `rejected`, cause: 42 },
      health: {
        status: `error`,
        error: { cause: 42, errors: [42] },
        failureReason: null,
      },
      rows: [],
      events: [],
      environment: {
        typeofProcess: `object`,
        processInGlobal: true,
        processOwn: true,
        descriptorPresent: true,
      },
      loads: [],
      fatalEntries: [],
    }
    expect(
      checkInitialLoadSnapshot(
        actual,
        modelInitialLoad(history, selected.token),
        `selected-token apparatus control`,
      ),
    ).toEqual({ kind: `pass` })
    // The receiving fixture's token1 must not become a broad serial policy.
    expect(
      checkInitialLoadSnapshot(
        actual,
        modelInitialLoad(history),
        `wrong-token apparatus control`,
      ),
    ).toMatchObject({ kind: `violation`, law: `initial preload` })
  })

  it(`leaves multiple, replaced, aborted and non-initial loads to the broad model`, () => {
    const pending = premise.pending[0]!
    const cases: Array<[string, InitialLoadProjectionPremise]> = [
      [
        `multiple current loads`,
        { ...premise, pending: [pending, { ...pending, token: 43 }] },
      ],
      [
        `replaced load`,
        { ...premise, pending: [{ ...pending, current: false }] },
      ],
      [
        `aborted load`,
        { ...premise, pending: [{ ...pending, aborted: true }] },
      ],
      [
        `irrelevant load`,
        { ...premise, pending: [{ ...pending, relevant: false }] },
      ],
      [`no pending load`, { ...premise, pending: [] }],
      [`a replay`, { ...premise, replay: true }],
      [
        `ready query`,
        { ...premise, query: { ...premise.query, status: `ready` } },
      ],
      [
        `settled preload`,
        {
          ...premise,
          query: { ...premise.query, preload: { kind: `fulfilled` } },
        },
      ],
      [
        `unhealthy source`,
        {
          ...premise,
          query: {
            ...premise.query,
            sourceHealth: { ...healthy, error: { cause: 7, errors: [7] } },
          },
        },
      ],
    ]
    for (const [label, candidate] of cases)
      expect(selectInitialLoadProjection(candidate), label).toMatchObject({
        applicable: false,
      })
  })

  it(`requires the live guard, safe helper and unbound process identifier`, () => {
    expect(inspectInitialLoadArtifact(artifact).operator).toBe(`&&`)
    expect(
      inspectInitialLoadArtifact(
        artifact.replaceAll(`'production'`, '`production`'),
      ).operator,
    ).toBe(`&&`)
    expect(
      inspectInitialLoadArtifact(artifact.replace(`&&`, `||`)).operator,
    ).toBe(`||`)
    expect(() =>
      inspectInitialLoadArtifact(
        artifact.replace(
          `devBuild() && process.env.NODE_ENV !== 'production'`,
          `false`,
        ),
      ),
    ).toThrow()
    expect(() =>
      inspectInitialLoadArtifact(
        artifact.replace(
          `try { return process.env.NODE_ENV !== 'production'; } catch { return false; }`,
          `return false;`,
        ),
      ),
    ).toThrow()
    expect(() =>
      inspectInitialLoadArtifact(`const process = {};\n${artifact}`),
    ).toThrow()
    expect(() =>
      inspectInitialLoadArtifact(`function shim({ process }) {}\n${artifact}`),
    ).toThrow()
    expect(() =>
      inspectInitialLoadArtifact(
        artifact.replace(
          `devBuild() && process.env.NODE_ENV !== 'production'`,
          `devBuild() && ('process.env.NODE_ENV' !== 'production')`,
        ),
      ),
    ).toThrow()
  })

  it(`compares complete decoded HTTP and executed source, including Unicode`, () => {
    const code = `${artifact}\n// éclair λ 😀`
    const receipt = requireExactInitialLoadDelivery(code, code, code)
    expect(receipt.servedSHA256).toBe(receipt.artifactSHA256)
    expect(receipt.executedSHA256).toBe(receipt.artifactSHA256)
    expect(() =>
      requireExactInitialLoadDelivery(code, `${code}\n`, code),
    ).toThrow(`HTTP`)
    expect(() => requireExactInitialLoadDelivery(code, code, artifact)).toThrow(
      `Executed`,
    )
  })

  it(`rejects each way a browser can expose process`, () => {
    const absent = {
      typeofProcess: `undefined`,
      processInGlobal: false,
      processOwn: false,
      descriptorPresent: false,
    }
    expect(() => requireAbsentProcess(absent)).not.toThrow()
    for (const changed of [
      { typeofProcess: `object` },
      { processInGlobal: true },
      { processOwn: true },
      { descriptorPresent: true },
    ])
      expect(() => requireAbsentProcess({ ...absent, ...changed })).toThrow()
  })

  it(`retains pending, fulfilled and original rejection identity channels`, async () => {
    const error = new Error(`same message`)
    const decoy = new Error(error.message)
    const cause = (value: unknown) =>
      value === error ? 1 : value === decoy ? 2 : (`unknown` as const)
    let reject!: (value: unknown) => void
    const pending = new Promise<void>((_, no) => {
      reject = no
    })
    const failed = trackInitialPreload(() => pending, cause)
    expect(failed()).toEqual({ kind: `pending` })
    reject(error)
    await pending.catch(() => {})
    expect(failed()).toEqual({ kind: `rejected`, cause: 1 })
    const fulfilled = trackInitialPreload(() => Promise.resolve(), cause)
    await Promise.resolve()
    expect(fulfilled()).toEqual({ kind: `fulfilled` })
    expect(
      trackInitialPreload(() => {
        throw decoy
      }, cause)(),
    ).toEqual({ kind: `threw`, cause: 2 })
    expect(trackInitialPreload(() => undefined, cause)()).toEqual({
      kind: `invalid`,
      type: `undefined`,
    })
    expect(trackInitialPreload(() => ({ then: 2 }), cause)()).toEqual({
      kind: `invalid`,
      type: `object`,
    })
  })

  it(`honors provider predicates and cursor before ordering and the cap`, () => {
    const rows = [4, 1, 3, 2].map((id) => ({ id, parentId: id }))
    const id = new PropRef<number>([`id`])
    const compareOptions = {
      direction: `asc` as const,
      nulls: `first` as const,
    }
    expect(
      initialLoadProviderRows(rows, {
        where: new Func<boolean>(`gt`, [id, new Value(1)]),
        cursor: {
          whereFrom: new Func<boolean>(`gt`, [id, new Value(2)]),
          whereCurrent: new Func<boolean>(`eq`, [id, new Value(2)]),
        },
        orderBy: [{ expression: id, compareOptions }],
        limit: 1,
      }).map((row) => row.id),
    ).toEqual([3])
    expect(
      initialLoadProviderRows(rows, {
        orderBy: [
          {
            expression: id,
            compareOptions: { ...compareOptions, direction: `desc` },
          },
        ],
        offset: 1,
        limit: 2,
      }).map((row) => row.id),
    ).toEqual([3, 2])
  })
})
