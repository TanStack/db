/** Node-side campaign and replay receipts. Shrinking may retain a candidate only
 * if it reaches the original premises and fails the same law/checkpoint. Other
 * failures remain evidence, but cannot replace the captured counterexample.
 * No value observed here supplies expected Collection data.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import fc from 'fast-check'
import { OracleMismatch, equal } from './cross-tab-oracle'

export type CampaignReceipt = { reach: Set<string> }
export function campaignFailure(error: unknown): {
  law: string
  checkpoint: string
  detail: string
  expected?: unknown
  actual?: unknown
} {
  if (error instanceof AggregateError && error.cause !== undefined)
    return campaignFailure(error.cause)
  if (error instanceof OracleMismatch)
    return {
      law: error.law,
      checkpoint: error.checkpoint,
      detail: error.message,
      expected: error.expected,
      actual: error.actual,
    }
  return {
    law: error instanceof Error ? error.name : 'unknown failure',
    checkpoint: String(error).split('\n')[0]!,
    detail: String(error),
    ...(error instanceof Error && 'expected' in error
      ? { expected: error.expected }
      : {}),
    ...(error instanceof Error && 'actual' in error
      ? { actual: error.actual }
      : {}),
  }
}
export function createCampaignRecorder<T>(
  name: string,
  arbitrary: fc.Arbitrary<T>,
  run: (history: T, receipt: CampaignReceipt) => Promise<void>,
) {
  type Failed = ReturnType<typeof campaignFailure> & {
    history: T
    reach: Array<string>
  }
  const failures: Array<Failed> = []
  let original: Failed | undefined
  // Every execution's input and reached premises, passing or failing, so a
  // replay that does not fail again still reports what it ran and reached.
  let executions = 0
  let latest: { history: T; reach: Array<string> } | undefined
  const record = async (history: T): Promise<void> => {
    const receipt: CampaignReceipt = { reach: new Set() }
    executions++
    latest = { history: structuredClone(history), reach: [] }
    const execution = latest
    try {
      await run(history, receipt)
      execution.reach = [...receipt.reach]
    } catch (error) {
      execution.reach = [...receipt.reach]
      const captured = {
        ...campaignFailure(error),
        history: structuredClone(history),
        reach: [...receipt.reach],
      }
      failures.push(captured)
      original ??= captured
      if (
        captured.law === original.law &&
        captured.checkpoint === original.checkpoint &&
        original.reach.every((premise) => receipt.reach.has(premise))
      )
        throw error
    }
  }
  const property = fc.asyncProperty(arbitrary, record)
  // A direct replay checks its selected input as a synthetic example. Its
  // original stream had only the caller's examples, so a reproduction check
  // must sample that stream, not one with the selected input prepended.
  const streamExamples = new WeakMap<
    fc.RunDetails<[T]>,
    Array<[T]> | undefined
  >()
  async function replayOnce(
    seed: number | undefined,
    path: string,
    unitExamples?: Array<[T]>,
  ) {
    if (seed === undefined) throw new Error('Replay requires an explicit seed')
    // check() can visit the remaining shrink siblings after a repaired input
    // passes. sample() selects exactly one value at the requested coordinates;
    // the one-example check invokes the same recorder and refinement check.
    const examples = fc.sample(fc.tuple(arbitrary), {
      seed,
      path,
      numRuns: 1,
      examples: unitExamples,
    })
    if (examples.length !== 1) throw new Error('Replay selected no history')
    const details = await fc.check(property, {
      seed,
      examples,
      numRuns: 1,
      endOnFailure: true,
    })
    streamExamples.set(details, unitExamples)
    return details
  }
  return {
    run: record,
    async complete(result: fc.RunDetails<[T]>, options: CampaignOptions) {
      const selectedPath = options.path ?? result.counterexamplePath
      const executedRuns = options.executedRuns ?? result.numRuns
      let reproduction:
        | {
            inputReconstructed: boolean
            premiseReached: boolean
            sameFailure: boolean
          }
        | undefined
      if (result.failed) {
        const replayOffset = failures.length
        const executionsBefore = executions
        // A native constructed unit supplies its authored bases as examples.
        // Its path indexes that same stream before it reaches generated draws.
        const replay = await replayOnce(
          result.seed,
          selectedPath!,
          streamExamples.has(result)
            ? streamExamples.get(result)
            : result.runConfiguration.examples,
        )
        const replayFailure = failures[replayOffset]
        const replayed = executions > executionsBefore ? latest : undefined
        reproduction = {
          inputReconstructed:
            replayed !== undefined &&
            equal(result.counterexample?.[0], replayed.history),
          premiseReached:
            replayed !== undefined &&
            original!.reach.every((premise) =>
              replayed.reach.includes(premise),
            ),
          sameFailure:
            replay.failed &&
            replayFailure?.law === original!.law &&
            replayFailure.checkpoint === original!.checkpoint,
        }
      }
      let head = 'unknown'
      let headError: string | undefined
      try {
        head = execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
      } catch (error) {
        headError = String(error)
      }
      const report = {
        name,
        head,
        headError,
        fastCheck: fc.__version,
        environment:
          options.environment ?? 'fake-indexeddb + controlled Channel',
        seed: result.seed,
        path: selectedPath,
        runs: executedRuns,
        ...(options.executedRuns === undefined
          ? {}
          : { predicateRuns: result.numRuns }),
        failed: result.failed,
        original,
        reduced: result.counterexample,
        reproduction,
        failures,
      }
      await mkdir('test-results/oracles', { recursive: true })
      await writeFile(
        `test-results/oracles/${name}-${result.seed}-${crypto.randomUUID()}.json`,
        JSON.stringify(report, null, 2),
      )
      if (result.failed)
        throw new Error(
          `${name} failed: seed=${result.seed} path=${selectedPath}; replay=${JSON.stringify(reproduction)}\n${String(result.errorInstance)}`,
        )
      if (executedRuns !== (options.path === undefined ? options.runs : 1))
        throw new Error('Campaign did not execute its declared budget')
    },
    replayOnce,
  }
}

type CampaignOptions = {
  runs: number
  seed?: number
  path?: string
  environment?: string
  // Native path replay admits one driver execution even when fast-check
  // visits more candidates after the selected history passes.
  executedRuns?: number
}

export async function runCampaign<T>(
  name: string,
  arbitrary: fc.Arbitrary<T>,
  run: (history: T, receipt: CampaignReceipt) => Promise<void>,
  options: CampaignOptions,
) {
  const recorder = createCampaignRecorder(name, arbitrary, run)
  const property = fc.asyncProperty(arbitrary, recorder.run)
  const result =
    options.path === undefined
      ? await fc.check(property, {
          numRuns: options.runs,
          ...(options.seed === undefined ? {} : { seed: options.seed }),
        })
      : await recorder.replayOnce(options.seed, options.path)
  await recorder.complete(result, options)
}
