/**
 * Observe the host boundary immediately after a D2 run gives up its turn.
 * The driver arms the observation from the real operator checkpoint; the
 * next timer belongs to that turn. Native timers still choose when to run it.
 */
export function observePausedHost() {
  const nativeSetTimeout = globalThis.setTimeout
  const nativeClearTimeout = globalThis.clearTimeout
  type Handle = ReturnType<typeof setTimeout>
  const scheduled = new Set<Handle>()
  let armed = false
  let retiring = false
  let pendingAtCleanup = 0
  let enteredAfterCleanup = 0
  let completion: Promise<unknown> | undefined
  let unhandledCompletions = 0

  globalThis.setTimeout = new Proxy(nativeSetTimeout, {
    apply(target, receiver, args) {
      if (!armed) return Reflect.apply(target, receiver, args)
      armed = false
      const callback = args[0]
      args[0] = function (this: unknown, ...callbackArgs: Array<unknown>) {
        scheduled.delete(handle)
        if (retiring) enteredAfterCleanup++
        try {
          Reflect.apply(callback, this, callbackArgs)
        } catch (error) {
          // Record an abandoned callback before its exception can stop the
          // receiver. The post-cleanup callback entry itself breaks the law.
          if (!retiring) throw error
        }
      }
      const handle: Handle = Reflect.apply(target, receiver, args)
      scheduled.add(handle)
      return handle
    },
  })
  globalThis.clearTimeout = new Proxy(nativeClearTimeout, {
    apply(target, receiver, args) {
      scheduled.delete(args[0])
      return Reflect.apply(target, receiver, args)
    },
  })

  const record = (promise: Promise<unknown>) => {
    if (!retiring || promise !== completion) return false
    unhandledCompletions++
    return true
  }
  const stopRejectionObservation =
    typeof process === 'object' && typeof process.on === 'function'
      ? observeNodeRejections(record)
      : observeBrowserRejections(record)

  return {
    captureCompletion(receipt: Promise<unknown>) {
      completion = receipt
    },
    arm() {
      armed = true
      queueMicrotask(() => {
        armed = false
      })
    },
    retire() {
      pendingAtCleanup = scheduled.size
      retiring = true
    },
    read() {
      return {
        pendingAtCleanup,
        outstandingAfterCleanup: scheduled.size,
        enteredAfterCleanup,
        completionObserved: completion !== undefined,
        unhandledCompletions,
      }
    },
    stop() {
      for (const handle of scheduled) nativeClearTimeout(handle)
      globalThis.setTimeout = nativeSetTimeout
      globalThis.clearTimeout = nativeClearTimeout
      stopRejectionObservation()
    },
  }
}

function observeNodeRejections(record: (promise: Promise<unknown>) => boolean) {
  const runner = process
    .listeners('unhandledRejection')
    .find((listener) => listener.name === 'vitestUnhandledRejectionHandler')
  const listener = (reason: unknown, promise: Promise<unknown>) => {
    if (!record(promise)) {
      if (runner) runner(reason, promise)
      else throw reason
    }
  }
  if (runner) process.off('unhandledRejection', runner)
  process.on('unhandledRejection', listener)
  return () => {
    process.off('unhandledRejection', listener)
    if (runner) process.on('unhandledRejection', runner)
  }
}

function observeBrowserRejections(
  record: (promise: Promise<unknown>) => boolean,
) {
  const listener = (event: PromiseRejectionEvent) => {
    if (record(event.promise)) event.preventDefault()
  }
  globalThis.addEventListener('unhandledrejection', listener)
  return () => globalThis.removeEventListener('unhandledrejection', listener)
}
