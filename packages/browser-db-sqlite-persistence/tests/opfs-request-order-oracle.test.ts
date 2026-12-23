/**
 * This oracle owns the OPFS connection's request order through the real worker
 * module, checked on settlement values and order and on the rows a fresh
 * connection reads after close. It owns
 * `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`.
 *
 * ```ts
 * database.execute(sql) // → settles in acceptance order, with the result a sequential connection gives, also when an earlier request waits for the access handle
 *                       // → is refused at once, when close has started
 * database.close()      // → settles after every earlier request; answered writes survive a reopen
 * ```
 *
 * Node driver for the OPFS request-order oracle in `opfs-request-order-oracle.ts`.
 *
 * The public connection talks to the real worker module through a bridge
 * `Worker` that delivers each message in its own task, as a real Worker does.
 * The worker runs the real wa-sqlite WASM build. Only the VFS is replaced: an
 * in-memory VFS with OPFSCoopSyncVFS's lock protocol, whose files outlive a
 * connection so that a reopen reads them. "Taking the handle" makes the next
 * lock queue its reacquisition on retryOps and return SQLITE_BUSY, which is
 * what OPFSCoopSyncVFS does after it hands the handle to another connection.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll, expect, vi } from 'vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import {
  findRequestOrderViolation,
  observeRequestOrder,
  requestOrderExamples,
} from './opfs-request-order-oracle'
import type * as WaSQLite from '@journeyapps/wa-sqlite'
import type {
  AccessHandleControl,
  ExecuteKind,
  RequestOrderHistory,
} from './opfs-request-order-oracle'
import type {
  BrowserOPFSWorkerRequest,
  BrowserOPFSWorkerResponse,
} from '../src/opfs-worker-protocol'

type CoopVFSHandle = {
  takeHandle: () => void
  returnHandle: () => void
  isWaiting: () => boolean
  missNextLocks: (count: number) => void
  observedMisses: () => number
  releaseSecondHandoff: () => void
}

type StepFailure = {
  kind: `handoff` | `exhausted` | `after row` | `rollback` | `other`
  reached: boolean
  firstRow: boolean
}
// The compiled WASM, the shared VFS files, and the current VFS survive module
// re-evaluation.
const harness = vi.hoisted(() => ({
  compiled: undefined as Promise<WebAssembly.Module> | undefined,
  files: new Map<string, unknown>(),
  vfs: undefined as CoopVFSHandle | undefined,
  stepFailure: undefined as StepFailure | undefined,
}))
// Arm the VFS at a prepared statement's step, after compilation and binding.
// Only the rollback and late-error controls inject an error. The handoffs
// below let real SQLite and wa-sqlite exhaust their existing lock retries.
vi.mock(`@journeyapps/wa-sqlite`, async (importOriginal) => {
  const sqlite = await importOriginal<typeof WaSQLite>()
  return {
    ...sqlite,
    Factory: (...args: Parameters<typeof sqlite.Factory>) => {
      const api = sqlite.Factory(...args)
      const open = api.open_v2.bind(api)
      const step = api.step.bind(api)
      let handle: number
      api.open_v2 = async (...options) => (handle = await open(...options))
      api.step = async (statement) => {
        const failure = harness.stepFailure
        if (
          !failure ||
          failure.reached ||
          !api.sql(statement).includes(`/* lock handoff */`)
        )
          return step(statement)
        if (failure.kind === `after row` && !failure.firstRow) {
          const result = await step(statement)
          failure.firstRow = result === sqlite.SQLITE_ROW
          return result
        }
        failure.reached = true
        if (failure.kind === `handoff` || failure.kind === `exhausted`) {
          harness.vfs!.missNextLocks(failure.kind === `handoff` ? 2 : Infinity)
          return step(statement)
        }
        if (failure.kind === `rollback`) {
          if (api.get_autocommit(handle) !== 0)
            throw new Error(`the fault must interrupt an explicit transaction`)
          await api.exec(handle, `ROLLBACK`)
        }
        if (failure.kind === `other`)
          throw new sqlite.SQLiteError(`step failed`, sqlite.SQLITE_IOERR)
        throw new sqlite.SQLiteError(`database is locked`, sqlite.SQLITE_BUSY)
      }
      return api
    },
  }
})
vi.mock(`@journeyapps/wa-sqlite/dist/wa-sqlite.mjs`, async (importOriginal) => {
  const real = await importOriginal<{
    default: (options: object) => Promise<unknown>
  }>()
  const require = createRequire(import.meta.url)
  harness.compiled ??= WebAssembly.compile(
    readFileSync(require.resolve(`@journeyapps/wa-sqlite/dist/wa-sqlite.wasm`)),
  )
  const compiled = harness.compiled
  return {
    default: () =>
      real.default({
        instantiateWasm(
          imports: WebAssembly.Imports,
          receive: (
            instance: WebAssembly.Instance,
            module: WebAssembly.Module,
          ) => void,
        ) {
          void compiled.then(async (module) =>
            receive(await WebAssembly.instantiate(module, imports), module),
          )
          return {}
        },
      }),
  }
})
// OPFSCoopSyncVFS's lock protocol over MemoryVFS storage. While another
// connection holds the handle, the first lock queues its reacquisition on
// retryOps and returns SQLITE_BUSY. A lock while that request is in progress
// returns SQLITE_BUSY without queuing more work.
vi.mock(`@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js`, async () => {
  const { MemoryVFS } = (await import(
    `@journeyapps/wa-sqlite/src/examples/MemoryVFS.js`
  )) as unknown as {
    MemoryVFS: new (
      name: string,
      module: unknown,
    ) => {
      isReady: () => Promise<void>
      mapNameToFile: Map<string, unknown>
      _module: {
        retryOps: Array<Promise<void>>
      }
    }
  }
  const SQLITE_OK = 0
  const SQLITE_BUSY = 5
  class CoopMemoryVFS extends MemoryVFS implements CoopVFSHandle {
    private handleTaken = false
    private reacquisition: undefined | (() => void)
    private missedLocks = 0
    private observedLockMisses = 0
    private releaseHandoff: (() => void) | undefined
    static async create(name: string, module: unknown) {
      const vfs = new CoopMemoryVFS(name, module)
      await vfs.isReady()
      vfs.mapNameToFile = harness.files
      harness.vfs = vfs
      return vfs
    }
    takeHandle(): void {
      this.handleTaken = true
    }
    returnHandle(): void {
      this.handleTaken = false
      this.reacquisition?.()
      this.reacquisition = undefined
    }
    isWaiting(): boolean {
      return this.reacquisition !== undefined
    }
    missNextLocks(count: number): void {
      this.missedLocks = count
    }
    observedMisses(): number {
      return this.observedLockMisses
    }
    releaseSecondHandoff(): void {
      this.releaseHandoff?.()
    }
    jLock(): number {
      if (this.missedLocks > 0) {
        this.missedLocks--
        this.observedLockMisses++
        // Another connection wins this acquisition. That wait resolves
        // before SQLite tries the lock again.
        this._module.retryOps.push(
          this.observedLockMisses === 2
            ? new Promise<void>((resolve) => {
                this.releaseHandoff = resolve
              })
            : this.missedLocks === Infinity
              ? new Promise<void>((resolve) => setTimeout(resolve, 0))
              : Promise.resolve(),
        )
        return SQLITE_BUSY
      }
      if (!this.handleTaken) return SQLITE_OK
      if (this.reacquisition === undefined) {
        this._module.retryOps.push(
          new Promise<void>((resolve) => {
            this.reacquisition = resolve
          }),
        )
      }
      return SQLITE_BUSY
    }
  }
  return { OPFSCoopSyncVFS: CoopMemoryVFS }
})
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0))
// The worker module listens on this global. Each request and each response
// crosses the bridge in its own task, and a terminated bridge delivers nothing.
let deliverToWorker: (request: BrowserOPFSWorkerRequest) => void
let closeDeliveries = 0
const requestOwners = new Map<string, BridgeWorker>()
class BridgeWorker {
  private readonly listeners = new Set<(event: Event) => void>()
  private terminated = false
  addEventListener(type: string, listener: (event: Event) => void): void {
    if (type === `message`) this.listeners.add(listener)
  }
  removeEventListener(type: string, listener: (event: Event) => void): void {
    if (type === `message`) this.listeners.delete(listener)
  }
  postMessage(request: BrowserOPFSWorkerRequest): void {
    if (this.terminated) return
    requestOwners.set(request.requestId, this)
    setTimeout(() => {
      if (this.terminated) return
      if (request.type === `close`) closeDeliveries++
      deliverToWorker(request)
    }, 0)
  }
  receive(response: BrowserOPFSWorkerResponse): void {
    setTimeout(() => {
      if (this.terminated) return
      for (const listener of [...this.listeners]) {
        listener({ data: response } as MessageEvent<BrowserOPFSWorkerResponse>)
      }
    }, 0)
  }
  terminate(): void {
    this.terminated = true
  }
}
const nodeHandleControl: AccessHandleControl = {
  take: () => {
    harness.vfs!.takeHandle()
    return Promise.resolve()
  },
  untilWaiting: async () => {
    for (let task = 0; task < 200; task++) {
      if (harness.vfs!.isWaiting()) return true
      await nextTask()
    }
    return false
  },
  // The bridge delivers a message in one task; a few tasks cover the
  // connection's microtasks before it posts.
  untilDelivered: async () => {
    for (let task = 0; task < 5; task++) await nextTask()
  },
  give: () => {
    harness.vfs!.returnHandle()
    return Promise.resolve()
  },
}
beforeAll(async () => {
  vi.stubGlobal(`Worker`, BridgeWorker)
  vi.stubGlobal(`navigator`, {
    storage: { getDirectory: () => Promise.resolve({}) },
  })
  vi.stubGlobal(`FileSystemFileHandle`, {
    prototype: { createSyncAccessHandle: () => {} },
  })
  vi.stubGlobal(`location`, { href: `https://example.test/` })
  // The connection registers pagehide here; the worker registers message.
  vi.stubGlobal(
    `addEventListener`,
    (type: string, listener: (event: MessageEvent) => void) => {
      if (type === `message`) {
        deliverToWorker = (data) => listener({ data } as MessageEvent)
      }
    },
  )
  vi.stubGlobal(`removeEventListener`, () => {})
  vi.stubGlobal(`postMessage`, (response: BrowserOPFSWorkerResponse) => {
    const owner = requestOwners.get(response.requestId)
    requestOwners.delete(response.requestId)
    owner?.receive(response)
  })
  await import(`../src/opfs-worker`)
})
afterAll(() => {
  vi.unstubAllGlobals()
})
let databaseSequence = 0
async function runRequestOrderHistory(
  history: RequestOrderHistory,
): Promise<void> {
  databaseSequence++
  const observation = await observeRequestOrder(
    (databaseName) => openBrowserWASQLiteOPFSDatabase({ databaseName }),
    nodeHandleControl,
    history,
    `order-${databaseSequence}.sqlite`,
  )
  oracleAssertion('existing comparison at 245', () =>
    expect(findRequestOrderViolation(history, observation)).toBeUndefined(),
  )
}
const requestOrderHistory = fc
  .array(fc.constantFrom<ExecuteKind>(`insert`, `select`), {
    minLength: 1,
    maxLength: 3,
  })
  .chain((executes) =>
    fc.record({
      executes: fc.constant(executes),
      handleTakenBefore: fc.option(
        fc.integer({ min: 0, max: executes.length - 1 }),
        { nil: undefined },
      ),
      handleReturns: fc.constantFrom<RequestOrderHistory[`handleReturns`]>(
        `before-close`,
        `after-close`,
      ),
      executeAfterClose: fc.boolean(),
    }),
  )
const requestOrderProperty = `opfs.request-order`
const requestOrderLaw = {
  statement: `The existing request-order model judges ordered request completion, close, and late execute behavior through the real worker module.`,
  authority: `The shared opfs-request-order-oracle.ts contract and worker protocol.`,
  limits: `The existing in-process WASM driver and VFS access-handle control; no native browser lock-manager claim.`,
}
oracleProperty({
  id: requestOrderProperty,
  law: requestOrderLaw,
  owns: [`src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`],
  histories: { arbitrary: requestOrderHistory, runs: 24, fixedSeeds: [1849] },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`OPFS request order`, plan, observe, () =>
      runRequestOrderHistory(plan.history),
    ),
  check: forwardAssertionJudgment,
})

/**
 * SQLite permits retrying a statement that meets a transient BUSY in
 * autocommit. The worker answers the request once, preserves earlier
 * statements, and lets queued close follow the answer. A failure after rows
 * have accumulated or a rollback of an explicit transaction cannot restart
 * the statement as a new operation. The native Chromium owner supplies the
 * actual multi-connection handoff. This driver controls the lock collision
 * and observes request results, settlement order, and a fresh reopen.
 * Authority: https://www.sqlite.org/c3ref/step.html and get_autocommit.html.
 */
const stepCases = [
  `prior statements`,
  `bound values`,
  `insert returning`,
  `retry exhausted`,
  `after first row`,
  `explicit rollback`,
  `other error`,
] as const
type StepHistory = { kind: (typeof stepCases)[number]; value: number }
const stepArbitrary: fc.Arbitrary<StepHistory> = fc.record({
  kind: fc.constantFrom(...stepCases),
  value: fc.integer({ min: -100, max: 100 }),
})
const stepReachLaw = `the authored lock or error reached the worker`
oracleProperty({
  id: `opfs.step-busy`,
  law: {
    statement: `A transient SQLite lock during the first autocommit step preserves the result, bindings, prior statements and close order. An exhausted collision or a failed explicit transaction surfaces an error without publishing partial or repeated work.`,
    authority: `SQLite sqlite3_step and sqlite3_get_autocommit contracts; the OPFS worker request-order contract.`,
    limits: `Real SQLite WASM, a controlled VFS, one worker request and a following close and reopen. The generated payload varies within SQLite's integer domain.`,
  },
  owns: [`src/opfs-worker.ts#executeSqlInWorker`],
  histories: {
    arbitrary: stepArbitrary,
    fixedSeeds: [1849],
    runs: 24,
    states: stepCases,
    constructed: stepCases.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (input: StepHistory) => ({ ...input, kind }),
    })),
  },
  resolve: (input: StepHistory) => input,
  model: ({ kind, value }) => ({
    reached: true,
    result:
      kind === `prior statements`
        ? [{ x: value + 1 }, { x: value }]
        : kind === `bound values` || kind === `insert returning`
          ? [{ x: value }]
          : {
              error:
                kind === `other error` ? `step failed` : `database is locked`,
            },
    order: [`execute`, `close`],
    durable:
      kind === `explicit rollback` || kind === `bound values`
        ? []
        : [{ x: value }],
  }),
  driver: async ({ kind, value }, observe) => {
    const name = `opfs-busy-${++databaseSequence}.sqlite`
    const open = () => openBrowserWASQLiteOPFSDatabase({ databaseName: name })
    const database = await open()
    try {
      await database.execute(`CREATE TABLE t(x INTEGER)`)
    } catch (error) {
      await withOracleCleanup(() => {
        throw error
      }, [() => database.close!()])
    }
    const insert = `INSERT INTO t VALUES (${value})`
    const select = `SELECT /* lock handoff */ x FROM t ORDER BY x`
    const failure: StepFailure = {
      kind:
        kind === `retry exhausted`
          ? `exhausted`
          : kind === `after first row`
            ? `after row`
            : kind === `explicit rollback`
              ? `rollback`
              : kind === `other error`
                ? `other`
                : `handoff`,
      firstRow: false,
      reached: false,
    }
    const markedInsert = `INSERT /* lock handoff */ INTO t VALUES (${value})`
    const statements = {
      'explicit rollback': `BEGIN IMMEDIATE; ${markedInsert}; COMMIT`,
      'bound values': `SELECT /* lock handoff */ CAST(? AS INTEGER) AS x FROM sqlite_master WHERE name = 't'`,
      'insert returning': `${markedInsert} RETURNING x`,
    }
    const sql =
      kind in statements
        ? statements[kind as keyof typeof statements]
        : `${insert}; SELECT x + 1 AS x FROM t; ${select}`
    harness.stepFailure = failure
    const order: Array<string> = []
    let result: unknown
    let closeError: string | undefined
    let closeOverlapped = false
    const priorCloseDeliveries = closeDeliveries
    const vfs = harness.vfs!
    const handoff = failure.kind === `handoff` || failure.kind === `exhausted`
    try {
      const execute = database
        .execute(sql, kind === `bound values` ? [value] : [])
        .then(
          (rows) => {
            result = rows
          },
          (error: unknown) => {
            result = { error: (error as Error).message }
          },
        )
        .then(() => {
          order.push(`execute`)
        })
      const close = Promise.resolve(database.close!()).then(
        () => {
          order.push(`close`)
        },
        (error: unknown) => {
          closeError = String(error)
        },
      )
      if (handoff) {
        for (let task = 0; task < 200; task++) {
          if (
            vfs.observedMisses() >= 2 &&
            closeDeliveries > priorCloseDeliveries
          ) {
            closeOverlapped = true
            break
          }
          await nextTask()
        }
        vfs.releaseSecondHandoff()
      }
      await Promise.all([execute, close])
    } finally {
      vfs.releaseSecondHandoff()
      harness.stepFailure = undefined
    }
    const reached = failure.reached && (!handoff || closeOverlapped)
    let durable: unknown
    let reopenError: string | undefined
    try {
      const reopened = await open()
      await withOracleCleanup(async () => {
        durable = await reopened.execute(`SELECT x FROM t ORDER BY x`)
      }, [() => reopened.close!()])
    } catch (error) {
      reopenError = String(error)
    }
    observe(kind, { reached, result, order, durable, closeError, reopenError })
  },
  check: ({ kind }, trace, expected) => {
    const observed = trace[0]?.value as { reached?: boolean } | undefined
    if (observed?.reached !== true)
      return violation(
        kind,
        `the receiving boundary was not observed`,
        stepReachLaw,
      )
    return JSON.stringify(observed) === JSON.stringify(expected)
      ? pass
      : violation(
          kind,
          `request result, order, or durable rows differed`,
          undefined,
          {
            actual: observed,
            expected,
          },
        )
  },
  reached: (_plan, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      (value as { reached?: boolean }).reached === true ? [checkpoint] : [],
    ),
  calibrations: [
    {
      name: `missing worker handoff`,
      law: stepReachLaw,
      history: { constructed: `retry exhausted` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `retry exhausted`),
    },
  ],
})
oracleProperty({
  id: `opfs.request-order-fixed`,
  law: requestOrderLaw,
  owns: [`src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`],
  histories: requestOrderExamples.map((history, index) => ({ history, index })),
  label: (entry) => String(entry.index),
  resolve: (entry) => ({ history: entry.history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`OPFS request order`, plan, observe, () =>
      runRequestOrderHistory(plan.history),
    ),
  check: forwardAssertionJudgment,
})
