/**
 * Bound oracle observation without changing provider semantics.
 *
 * A deadline reports a missing semantic checkpoint. It does not cancel work;
 * callers still own and release their SDK stream and HTTP provider. Cleanup is
 * exhaustive: every registered resource gets one attempt. A primary test error
 * remains primary, while cleanup failures stay visible as warnings; without a
 * primary error, the first cleanup failure rejects after later releases run.
 */
type Warn = (...details: Array<unknown>) => void

/** Suppress the expected preload warning without hiding cleanup diagnostics. */
export function ignorePreloadWarning(warn: Warn): Warn {
  return (...details) => {
    const [message] = details
    if (
      typeof message === `string` &&
      message.includes(
        `Calling .preload() on a collection with syncMode "on-demand" is a no-op.`,
      )
    ) {
      return
    }
    warn(...details)
  }
}

/**
 * Starts an `awaitTxId` and an `awaitMatch` that no evidence satisfies, and
 * returns how they have settled: both `pending` or both `rejected`. A split
 * outcome is returned as itself, so a comparison rejects it.
 */
export function startUnmetWaits(utils: {
  awaitTxId: (txid: number, timeout?: number) => Promise<boolean>
  awaitMatch: (match: () => boolean, timeout?: number) => Promise<boolean>
}): () => `pending` | `rejected` {
  let rejected = 0
  for (const wait of [
    utils.awaitTxId(2_000_000_000, 2_000_000_000),
    utils.awaitMatch(() => false, 2_000_000_000),
  ]) {
    void wait.then(
      () => undefined,
      () => rejected++,
    )
  }
  return () =>
    rejected === 2
      ? `rejected`
      : rejected === 0
        ? `pending`
        : (`one of two rejected` as never)
}

export function atCheckpoint<T>(
  promise: Promise<T>,
  label: string,
): Promise<T> {
  return waitAtCheckpoint(promise, label, 2000)
}

/**
 * The first provider request waits for worker schema and metadata setup. The
 * setup-only probe observed that work still progressing after two seconds.
 * Later source, acceptance, application and comparison cuts keep atCheckpoint.
 */
export function atSetupCheckpoint<T>(
  promise: Promise<T>,
  label: string,
): Promise<T> {
  return waitAtCheckpoint(promise, label, 10_000)
}

async function waitAtCheckpoint<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Electric oracle checkpoint timed out: ${label}`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

type Cleanup =
  | (() => void | Promise<void>)
  | { label: string; release: () => void | Promise<void> }

// A constructor can fail after its caller has acquired other resources. The
// caller retains those resources on success and releases them on failure.
export async function withElectricSetup<T>(
  setup: () => T,
  partialCleanups: Array<Cleanup>,
): Promise<T> {
  try {
    return setup()
  } catch (error) {
    return withElectricCleanup(() => {
      throw error
    }, partialCleanups)
  }
}

export async function withElectricCleanup<T>(
  run: () => T | Promise<T>,
  cleanups: Array<Cleanup>,
  observeCleanupFailure?: (label: string | undefined, error: unknown) => void,
): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown }
  try {
    outcome = { ok: true, value: await run() }
  } catch (error) {
    outcome = { ok: false, error }
  }
  const failures: Array<{ label?: string; error: unknown }> = []
  for (const cleanup of cleanups) {
    const label = typeof cleanup === `function` ? undefined : cleanup.label
    const release = typeof cleanup === `function` ? cleanup : cleanup.release
    try {
      await atCheckpoint(
        Promise.resolve().then(release),
        label === undefined ? `cleanup` : `cleanup: ${label}`,
      )
    } catch (error) {
      failures.push({ label, error })
      observeCleanupFailure?.(label, error)
    }
  }
  if (!outcome.ok) {
    for (const { label, error } of failures)
      console.warn(
        `Electric oracle cleanup failed after a primary error${label === undefined ? `` : `: ${label}`}`,
        error,
      )
    throw outcome.error
  }
  if (failures.length) {
    for (const { label, error } of failures.slice(1))
      console.warn(
        `Electric oracle secondary cleanup failure${label === undefined ? `` : `: ${label}`}`,
        error,
      )
    throw failures[0]!.error
  }
  return outcome.value
}
