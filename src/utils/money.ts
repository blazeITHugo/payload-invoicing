import type { InvoiceLine, InvoiceVatSummaryRow } from '../types/provider'

/**
 * How the host stores order money.
 *
 * `minor` — integer cents.
 * `major` — whole currency units, `40` meaning €40.
 *
 * Pass the unit explicitly to toMinor to avoid a 100× conversion error.
 */
export type AmountUnit = 'minor' | 'major'

/** Normalises a stored amount to minor units. */
export function toMinor(value: number | null | undefined, unit: AmountUnit): number {
  const n = value ?? 0
  return unit === 'major' ? Math.round(n * 100) : Math.round(n)
}

/**
 * Splits a VAT-inclusive gross amount into base + VAT.
 *
 * VAT is always *extracted*, never added: the gross is what the customer was
 * charged, so it is the fixed quantity and the base absorbs the rounding.
 * `vatMinor` is computed as the remainder rather than rounded independently,
 * which guarantees `base + vat === gross` exactly.
 */
export function splitVat(
  grossMinor: number,
  vatRate: number,
): { baseMinor: number; vatMinor: number } {
  // Exact integer arithmetic for rates with up to four decimals. A floating
  // point division rounds an exact half either way, depending on magnitude.
  const scale = 10_000
  const rate = Math.round(vatRate * scale)
  if (!Number.isSafeInteger(grossMinor) || !Number.isSafeInteger(rate) || rate < 0) {
    const baseMinor = Math.round(grossMinor / (1 + vatRate / 100))
    return { baseMinor, vatMinor: grossMinor - baseMinor }
  }
  const den = BigInt(100 * scale + rate)
  const abs = BigInt(Math.abs(grossMinor)) * BigInt(100 * scale)
  // Half a minor unit rounds away from zero.
  const base = Number((BigInt(2) * abs + den) / (BigInt(2) * den))
  const baseMinor = grossMinor < 0 ? -base : base
  return { baseMinor, vatMinor: grossMinor - baseMinor }
}

/** Builds a fully-computed invoice line from a VAT-inclusive unit price. */
export function buildLine(args: {
  name: string
  quantity: number
  unitPriceMinor: number
  vatRate: number
  description?: string | null
  sku?: string | null
  unit?: string | null
}): InvoiceLine {
  const grossMinor = args.unitPriceMinor * args.quantity
  const { baseMinor, vatMinor } = splitVat(grossMinor, args.vatRate)
  return {
    name: args.name,
    description: args.description ?? null,
    sku: args.sku ?? null,
    unit: args.unit ?? null,
    quantity: args.quantity,
    unitPriceMinor: args.unitPriceMinor,
    vatRate: args.vatRate,
    grossMinor,
    baseMinor,
    vatMinor,
  }
}

/** Groups lines by VAT rate, ascending. */
export function buildVatSummary(lines: InvoiceLine[]): InvoiceVatSummaryRow[] {
  const byRate = new Map<number, InvoiceVatSummaryRow>()
  for (const line of lines) {
    const row = byRate.get(line.vatRate) ?? {
      vatRate: line.vatRate,
      baseMinor: 0,
      vatMinor: 0,
      grossMinor: 0,
    }
    row.baseMinor += line.baseMinor
    row.vatMinor += line.vatMinor
    row.grossMinor += line.grossMinor
    byRate.set(line.vatRate, row)
  }
  return [...byRate.values()].sort((a, b) => a.vatRate - b.vatRate)
}

/** Totals over lines. `totalVatMinor` is a remainder so the three stay consistent. */
export function totalsOf(lines: InvoiceLine[]): {
  totalBaseMinor: number
  totalVatMinor: number
  totalGrossMinor: number
} {
  const totalGrossMinor = lines.reduce((sum, l) => sum + l.grossMinor, 0)
  const totalBaseMinor = lines.reduce((sum, l) => sum + l.baseMinor, 0)
  return { totalBaseMinor, totalVatMinor: totalGrossMinor - totalBaseMinor, totalGrossMinor }
}

/** `YYYY-MM-DD` in UTC — the format every provider here expects. */
export function isoDate(value?: string | Date | null): string {
  const d = value ? new Date(value) : new Date()
  return d.toISOString().slice(0, 10)
}

/** Digits only, for use as a bank variable symbol. */
export function variableSymbolFrom(orderNumber: string, fallback: string | number): string {
  return orderNumber.replace(/\D/g, '') || String(fallback)
}
