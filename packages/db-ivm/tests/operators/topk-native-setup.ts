import type { HookCommand, HookDelta, Row } from './topk-run-result-oracle.js'

export type NativeSetupMethod = (
  key: number,
  value: Row,
  weight: number,
  result: HookDelta,
) => void

// Public setup needs only the four-argument native API. The optional legacy
// adapter can expose the current implementation's flush handles for diagnostics;
// neither that parameter nor those handles belong to the law being checked.
export function createNativeSetup(
  mode: `public` | `legacy handles` = `public`,
) {
  const handles = new Set<{ flush: (result: HookDelta) => void }>()
  return {
    handles,
    apply(
      native: NativeSetupMethod,
      receiver: object,
      command: HookCommand,
      result: HookDelta,
    ) {
      const args: Array<unknown> = [
        command.key,
        { id: command.id, value: command.value },
        command.weight,
        result,
      ]
      if (mode === `legacy handles`) args.push(handles)
      Reflect.apply(native, receiver, args)
    },
    flush(result: HookDelta) {
      for (const handle of handles) handle.flush(result)
    },
  }
}
