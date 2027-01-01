import { describe, expect, it } from 'vitest'

import {
  buildLine,
  buildVatSummary,
  isoDate,
  splitVat,
  toMinor,
  totalsOf,
  variableSymbolFrom,
} from '../utils/money'

describe('toMinor', () => {
  it('passes minor units through', () => {
    expect(toMinor(1290, 'minor')).toBe(1290)
  })

  it('scales major units', () => {
    expect(toMinor(12.9, 'major')).toBe(1290)
    expect(toMinor(40, 'major')).toBe(4000)
  })

  it('does not accumulate float error on major units', () => {
    // 8.7 * 100 is 869.9999... in IEEE-754; a truncating conversion would
    // lose a cent on every line of every invoice.
    expect(toMinor(8.7, 'major')).toBe(870)
    expect(toMinor(1.1, 'major')).toBe(110)
    expect(toMinor(29.29, 'major')).toBe(2929)
  })

  it('treats null/undefined as zero', () => {
    expect(toMinor(null, 'major')).toBe(0)
    expect(toMinor(undefined, 'minor')).toBe(0)
  })
})

describe('splitVat', () => {
  it('extracts VAT from a gross amount', () => {
    expect(splitVat(1190, 19)).toEqual({ baseMinor: 1000, vatMinor: 190 })
  })

  it('always reconstitutes the gross exactly', () => {
    for (const rate of [0, 5, 10, 19, 20, 21, 23, 27]) {
      for (const gross of [1, 7, 99, 1290, 3333, 100_000, 999_999]) {
        const { baseMinor, vatMinor } = splitVat(gross, rate)
        expect(baseMinor + vatMinor).toBe(gross)
      }
    }
  })

  it('rounds an exact half of a minor unit away from zero at any magnitude', () => {
    expect(splitVat(490, 12)).toEqual({ baseMinor: 438, vatMinor: 52 })
    expect(splitVat(3990, 12)).toEqual({ baseMinor: 3563, vatMinor: 427 })
    expect(splitVat(117082, 12)).toEqual({ baseMinor: 104538, vatMinor: 12544 })
    expect(splitVat(-490, 12)).toEqual({ baseMinor: -438, vatMinor: -52 })
  })

  it('matches exact rational rounding for the rates in use', () => {
    for (const rate of [0, 5, 12, 19, 21, 23]) {
      for (let gross = 1; gross <= 20_000; gross++) {
        const den = BigInt(100 + rate)
        const exact = Number((BigInt(2) * BigInt(gross) * BigInt(100) + den) / (BigInt(2) * den))
        expect(splitVat(gross, rate).baseMinor).toBe(exact)
      }
    }
  })

  it('is a no-op at 0%', () => {
    expect(splitVat(1290, 0)).toEqual({ baseMinor: 1290, vatMinor: 0 })
  })

  it('handles a single cent', () => {
    const { baseMinor, vatMinor } = splitVat(1, 19)
    expect(baseMinor + vatMinor).toBe(1)
  })
})

describe('buildLine', () => {
  it('computes gross from unit price and quantity', () => {
    const line = buildLine({ name: 'Olive oil', quantity: 3, unitPriceMinor: 1290, vatRate: 19 })
    expect(line.grossMinor).toBe(3870)
    expect(line.baseMinor + line.vatMinor).toBe(3870)
  })

  it('nulls optional text fields rather than leaving them undefined', () => {
    const line = buildLine({ name: 'X', quantity: 1, unitPriceMinor: 100, vatRate: 20 })
    expect(line.description).toBeNull()
    expect(line.sku).toBeNull()
    expect(line.unit).toBeNull()
  })
})

describe('buildVatSummary', () => {
  it('groups by rate, ascending', () => {
    const lines = [
      buildLine({ name: 'a', quantity: 1, unitPriceMinor: 1190, vatRate: 19 }),
      buildLine({ name: 'b', quantity: 2, unitPriceMinor: 1200, vatRate: 20 }),
      buildLine({ name: 'c', quantity: 1, unitPriceMinor: 1190, vatRate: 19 }),
    ]
    const summary = buildVatSummary(lines)

    expect(summary.map((r) => r.vatRate)).toEqual([19, 20])
    expect(summary[0].grossMinor).toBe(2380)
    expect(summary[1].grossMinor).toBe(2400)
  })

  it('returns an empty summary for no lines', () => {
    expect(buildVatSummary([])).toEqual([])
  })
})

describe('totalsOf', () => {
  it('keeps base + vat === gross across mixed rates', () => {
    const lines = [
      buildLine({ name: 'a', quantity: 3, unitPriceMinor: 1290, vatRate: 19 }),
      buildLine({ name: 'b', quantity: 1, unitPriceMinor: 499, vatRate: 20 }),
      buildLine({ name: 'shipping', quantity: 1, unitPriceMinor: 390, vatRate: 19 }),
    ]
    const totals = totalsOf(lines)

    expect(totals.totalGrossMinor).toBe(3870 + 499 + 390)
    expect(totals.totalBaseMinor + totals.totalVatMinor).toBe(totals.totalGrossMinor)
  })
})

describe('variableSymbolFrom', () => {
  it('keeps only digits', () => {
    expect(variableSymbolFrom('ORD-000123', 7)).toBe('000123')
    expect(variableSymbolFrom('THK-000042', 42)).toBe('000042')
  })

  it('falls back to the order id when there are no digits', () => {
    expect(variableSymbolFrom('NO-DIGITS', 42)).toBe('42')
  })
})

describe('isoDate', () => {
  it('formats to YYYY-MM-DD', () => {
    expect(isoDate('2026-07-25T14:32:11.000Z')).toBe('2026-07-25')
  })

  it('accepts a Date', () => {
    expect(isoDate(new Date('2026-01-02T00:00:00Z'))).toBe('2026-01-02')
  })
})
