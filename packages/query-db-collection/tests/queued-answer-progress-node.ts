import { Worker } from 'node:worker_threads'
import {
  bundleQueuedAnswerReceiver,
  observeQueuedAnswer,
} from './queued-answer-progress-receiver.js'
import type { ProgressHistory } from './queued-answer-progress-history.js'
import type { ReplayVerdictHistory } from './queued-answer-replay-verdict-receiving-oracle.js'

export function nodeQueuedAnswerReceiver() {
  const bundle = bundleQueuedAnswerReceiver()
  return (
    history: ProgressHistory,
    observe: Parameters<typeof observeQueuedAnswer>[1],
  ) => receiveInWorker(bundle, history, observe)
}

export function nodeQueuedAnswerReplayVerdictReceiver() {
  const bundle = bundleQueuedAnswerReceiver('replay verdict')
  return (
    history: ReplayVerdictHistory,
    observe: Parameters<typeof observeQueuedAnswer>[1],
  ) => receiveInWorker(bundle, history, observe)
}

async function receiveInWorker(
  bundle: Promise<string>,
  history: ProgressHistory | ReplayVerdictHistory,
  observe: Parameters<typeof observeQueuedAnswer>[1],
) {
  const script = await bundle
  return observeQueuedAnswer(
    (send, fail) => {
      const worker = new Worker(
        `
        const { parentPort } = require('node:worker_threads');
        globalThis.postMessage = (value) => parentPort.postMessage(value);
        ${script}
        parentPort.on('message', (data) => globalThis.onmessage({ data }));
      `,
        { eval: true, resourceLimits: { maxOldGenerationSizeMb: 384 } },
      )
      worker.on('message', send)
      worker.once('error', fail)
      worker.postMessage(history)
      return () => {
        worker.off('message', send)
        void worker.terminate()
      }
    },
    observe,
    'route' in history ? history : undefined,
  )
}
