export function shouldWarnInDevelopment(disableEnvVar: string): boolean {
  try {
    if (process.env.NODE_ENV === `production`) return false
  } catch {
    return false
  }
  // A page may supply a `process` shim without `env`; nothing disabled it.
  try {
    return process.env[disableEnvVar] !== `1`
  } catch {
    return true
  }
}
