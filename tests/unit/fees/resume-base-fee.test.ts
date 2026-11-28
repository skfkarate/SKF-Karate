import { describe, expect, it } from 'vitest'

import { resolveResumeBaseFee } from '@/src/server/services/fee-resume'

describe('resolveResumeBaseFee', () => {
  it('keeps the existing base when the caller sends a month-specific manual edit', () => {
    expect(resolveResumeBaseFee({
      requestedFee: 1100,
      existingFee: 2500,
      manualEditAmount: 1100,
    })).toBe(2500)
  })

  it('keeps the existing base when the caller sends a temporary exam override', () => {
    expect(resolveResumeBaseFee({
      requestedFee: 2000,
      existingFee: 2500,
      overrideAmount: 2000,
    })).toBe(2500)
  })

  it('accepts an explicit new base fee', () => {
    expect(resolveResumeBaseFee({
      requestedFee: 3000,
      existingFee: 2500,
      manualEditAmount: 1100,
      overrideAmount: 2000,
    })).toBe(3000)
  })

  it('falls back to the existing base when no fee is requested', () => {
    expect(resolveResumeBaseFee({
      requestedFee: 0,
      existingFee: 2500,
    })).toBe(2500)
  })

  it('keeps the existing base when the month amount equals the base', () => {
    expect(resolveResumeBaseFee({
      requestedFee: 2000,
      existingFee: 2000,
      manualEditAmount: 2000,
    })).toBe(2000)
  })
})
