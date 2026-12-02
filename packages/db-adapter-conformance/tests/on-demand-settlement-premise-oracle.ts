// This comparison judges the receiving premise, independently of the product
// result. The IDs name actual objects in one history. The selected receipt
// belongs to the authored success checkpoint that established that lease's rows.
export type EstablishingScope = { lease: number; receipt: number }
export type SettlementScopeCut = {
  establishing: EstablishingScope
  currentLeases: Array<number>
  synchronizedLeases: Array<number>
  pendingReceipts: Array<number>
}
export type SettlementPremise = {
  held: SettlementScopeCut
  error: SettlementScopeCut & { receivingLease: number }
}

export function settlementPremiseViolations({
  held,
  error,
}: SettlementPremise): Array<string> {
  const { lease, receipt } = held.establishing
  const failures: Array<string> = []
  if (error.establishing.lease !== lease || error.receivingLease !== lease)
    failures.push(`the failed checkpoint belongs to a different lease`)
  if (error.establishing.receipt !== receipt)
    failures.push(`the error cut names a different establishing receipt`)
  for (const [name, cut] of [
    [`before error`, held],
    [`at error`, error],
  ] as const) {
    if (!cut.currentLeases.includes(lease))
      failures.push(`${name}: establishing lease is retired`)
    if (!cut.synchronizedLeases.includes(lease))
      failures.push(`${name}: this lease has not synchronized`)
    if (!cut.pendingReceipts.includes(receipt))
      failures.push(`${name}: establishing receipt is settled`)
  }
  return failures
}
