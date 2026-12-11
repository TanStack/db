/** The host observation adds a listener; existing error reporters stay active. */
type RejectionHost = {
  on: (
    event: 'unhandledRejection',
    receive: (reason: unknown) => void,
  ) => unknown
  removeListener: (
    event: 'unhandledRejection',
    receive: (reason: unknown) => void,
  ) => unknown
}

/**
 * Observe production-operation rejections without suppressing the host. An
 * early driver failure therefore keeps the original host's diagnostic. Restore
 * before fixture cleanup so cleanup failures remain outside this observation.
 */
export function captureHostRejections(host: RejectionHost = process) {
  const errors: Array<unknown> = []
  const receive = (reason: unknown) => errors.push(reason)
  host.on('unhandledRejection', receive)
  return {
    errors,
    restore() {
      host.removeListener('unhandledRejection', receive)
    },
  }
}
