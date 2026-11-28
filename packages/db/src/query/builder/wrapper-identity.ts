export type IncludeWrapperKind =
  | `include`
  | `toArray`
  | `concatToArray`
  | `materialize`

export interface IncludeWrapperBuilderRuntime {
  builder: {
    buildIncludeWrapper: (
      entry: IncludeWrapperEntry,
      parentScope: {
        aliases: Array<string>
        bindingIds: ReadonlySet<string>
      },
      fieldName: string | undefined,
      inConditionalBranch: boolean,
      isQueryBuilder: (value: unknown) => boolean,
    ) => unknown
  }
}

export interface IncludeWrapperEntry {
  kind: IncludeWrapperKind
  query: unknown
  runtime: IncludeWrapperBuilderRuntime
}

const wrapperNames = new WeakMap<object, string>()
const includeWrappers = new WeakMap<object, IncludeWrapperEntry>()
const caseWhenWrappers = new WeakMap<object, Array<unknown>>()

export function registerWrapper(value: object, name: string): void {
  wrapperNames.set(value, name)
}

export function registerIncludeWrapper(
  value: object,
  name: string,
  kind: IncludeWrapperKind,
  query: unknown,
  runtime: IncludeWrapperBuilderRuntime,
): void {
  wrapperNames.set(value, name)
  includeWrappers.set(value, { kind, query, runtime })
}

export function registerCaseWhenWrapper(
  value: object,
  args: Array<unknown>,
): void {
  wrapperNames.set(value, `caseWhen()`)
  caseWhenWrappers.set(value, args)
}

export function getWrapperExpressionName(value: unknown): string | undefined {
  return value !== null && typeof value === `object`
    ? wrapperNames.get(value)
    : undefined
}

export function getIncludeWrapper(
  value: unknown,
): IncludeWrapperEntry | undefined {
  return value !== null && typeof value === `object`
    ? includeWrappers.get(value)
    : undefined
}

export function getCaseWhenWrapperArgs(
  value: unknown,
): Array<unknown> | undefined {
  return value !== null && typeof value === `object`
    ? caseWhenWrappers.get(value)
    : undefined
}
