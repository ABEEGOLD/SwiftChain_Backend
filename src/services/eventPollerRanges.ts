export function ledgerRange(
  from: number,
  to: number,
  head: number,
  cap: number,
): { fromLedger: number; toLedger: number } | null {
  if (![from, to, head, cap].every((n) => Number.isSafeInteger(n) && n > 0)) return null;
  const end = Math.min(to, head, from + cap - 1);
  return end < from ? null : { fromLedger: from, toLedger: end };
}
