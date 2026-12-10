/** Portable receiving failures retain causal detail across JSON and IPC. */
export type MetadataDiagnosticError = {
  name: string
  message: string
  cause?: MetadataDiagnosticError
  errors?: Array<MetadataDiagnosticError>
}

export function captureMetadataDiagnosticError(
  reason: unknown,
): MetadataDiagnosticError {
  const ancestors = new Set<unknown>()
  const capture = (value: unknown, depth: number): MetadataDiagnosticError => {
    if (depth >= 32)
      return { name: `DiagnosticLimit`, message: `diagnostic depth limit` }
    if (ancestors.has(value))
      return { name: `DiagnosticCycle`, message: `circular diagnostic` }
    const stringify = () => {
      try {
        return String(value)
      } catch {
        return `[unprintable diagnostic]`
      }
    }
    if (value === null || typeof value !== `object`)
      return { name: `ThrownValue`, message: stringify() }
    ancestors.add(value)
    try {
      const record = value as Record<string, unknown>
      return {
        name: typeof record.name === `string` ? record.name : `ThrownValue`,
        message:
          typeof record.message === `string` ? record.message : stringify(),
        ...(`cause` in record
          ? { cause: capture(record.cause, depth + 1) }
          : {}),
        ...(Array.isArray(record.errors)
          ? {
              errors: record.errors.map((error: unknown) =>
                capture(error, depth + 1),
              ),
            }
          : {}),
      }
    } catch {
      return { name: `ThrownValue`, message: stringify() }
    } finally {
      ancestors.delete(value)
    }
  }
  return capture(reason, 0)
}
