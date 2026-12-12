import {
  initialLoadEnvironment,
  receiveInitialLoad,
} from '../tests/source-health-initial-load-driver.js'
import type {
  InitialLoadTrace,
  NativeInitialLoadError,
} from '../tests/source-health-initial-load-driver.js'
import type { InitialLoadHistory } from '../tests/source-health-initial-load-oracle.js'

declare global {
  interface Window {
    sourceHealthInitialEnvironment: typeof initialLoadEnvironment
    runSourceHealthInitialLoad: (
      history: InitialLoadHistory,
      probe: boolean,
    ) => Promise<InitialLoadTrace>
  }
}

// Each history receives a fresh document. Keep native failures append-only and
// let the browser report them normally; they are diagnostics, not a text law.
const nativeErrors: Array<NativeInitialLoadError> = []
function record(kind: NativeInitialLoadError[`kind`], error: unknown) {
  nativeErrors.push({
    kind,
    cause: `unknown`,
    name: error instanceof Error ? error.name : null,
    message: error instanceof Error ? error.message : null,
  })
}
addEventListener(`error`, (event) => record(`error`, event.error))
addEventListener(`unhandledrejection`, (event) =>
  record(`unhandledrejection`, event.reason),
)
window.sourceHealthInitialEnvironment = initialLoadEnvironment
window.runSourceHealthInitialLoad = (history, probe) =>
  receiveInitialLoad(history, { probeFatalEntry: probe, nativeErrors })
