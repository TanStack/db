/**
 * Choose the time zone of an e2e run. A date that a harness or an adapter
 * reads as local time, or sends as UTC, goes wrong only off UTC, and CI runs
 * in UTC, so each run picks one zone at random unless `TZ` is set, and prints
 * it: rerun with that `TZ` to reproduce. The zones include half-hour and
 * quarter-hour offsets and both sides of the date line. Call it in the e2e
 * Vitest config, before the workers start, so they inherit it.
 */
const zones = [
  `UTC`,
  `America/Los_Angeles`,
  `America/St_Johns`,
  `Europe/Berlin`,
  `Asia/Kolkata`,
  `Asia/Kathmandu`,
  `Pacific/Auckland`,
  `Pacific/Pago_Pago`,
]

export function chooseTimeZone(): string {
  process.env.TZ ??= zones[Math.floor(Math.random() * zones.length)]!
  console.log(`[e2e] TZ=${process.env.TZ} (set TZ to rerun in this zone)`)
  return process.env.TZ
}
