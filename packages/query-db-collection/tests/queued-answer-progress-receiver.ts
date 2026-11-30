import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { ProgressHistory } from './queued-answer-progress-history.js'

export type Receipt = { checkpoint: string; value: unknown }
export type Receive = (
  send: (receipt: Receipt) => void,
  fail: (error: Error) => void,
) => () => void

export async function bundleQueuedAnswerReceiver(
  driver: 'progress' | 'replay verdict' = 'progress',
) {
  const path = (relative: string) =>
    fileURLToPath(new URL(relative, import.meta.url))
  const importDriver =
    driver === 'progress'
      ? "import { driveQueuedAnswer as drive } from './queued-answer-progress-driver.ts'"
      : "import { driveReplayVerdict as drive } from './queued-answer-replay-verdict-driver.ts'"
  const bundle = await build({
    stdin: {
      contents: `
        ${importDriver}
        globalThis.onmessage = ({ data }) => {
          const observe = (checkpoint, value) => postMessage({ checkpoint, value });
          drive(data, observe).then(
            () => observe('returned', null),
            (error) => observe('driver-error', error.stack ?? String(error)),
          );
        };`,
      resolveDir: path('./'),
    },
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    alias: {
      '@tanstack/db': path('../../db/src/index.ts'),
      '@tanstack/db-ivm': path('../../db-ivm/src/index.ts'),
    },
    define: { 'process.env.NODE_ENV': JSON.stringify('test') },
  })
  return bundle.outputFiles[0]!.text
}

/**
 * Only an external observer can keep recording when the host processing the
 * query is starved. A wall guard bounds this experiment. A reached failure
 * still needs a matching queue/answer premise and observed repeated work.
 */
export function observeQueuedAnswer(
  receive: Receive,
  observe: (checkpoint: string, value: unknown) => void,
  history?: Pick<ProgressHistory, 'route' | 'truncateDuringReload'>,
) {
  return new Promise<void>((resolve, reject) => {
    let finished = false
    const receiver: { stop?: () => void } = {}
    let afterQueue: ReturnType<typeof setTimeout> | undefined
    let afterAnswer: ReturnType<typeof setTimeout> | undefined
    function finish(error?: Error) {
      if (finished) return
      finished = true
      clearTimeout(total)
      clearTimeout(afterQueue)
      clearTimeout(afterAnswer)
      receiver.stop?.()
      if (error) reject(error)
      else resolve()
    }
    const total = setTimeout(
      () => finish(new Error('receiver did not finish')),
      8000,
    )
    receiver.stop = receive(({ checkpoint, value }) => {
      if (finished) return
      observe(checkpoint, value)
      switch (checkpoint) {
        case 'answer-enqueued':
          afterQueue = setTimeout(() => {
            observe('guard', 'awaiting callback')
            finish()
          }, 900)
          break
        case 'answer-executed':
          clearTimeout(afterQueue)
          if (history?.route === 'peer' || history?.truncateDuringReload) {
            afterAnswer = setTimeout(() => {
              observe('guard', 'awaiting application')
              finish()
            }, 900)
          }
          break
        case 'final':
          clearTimeout(afterAnswer)
          break
        case 'driver-error':
          finish(new Error(String(value)))
          break
        case 'returned':
          finish()
      }
    }, finish)
  })
}
