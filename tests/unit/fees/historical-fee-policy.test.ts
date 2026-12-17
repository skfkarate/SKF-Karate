import { describe, expect, it } from 'vitest'
import { isHistoricalInstallment, suppressHistoricalMonthlyReceipt } from '@/lib/server/historical-fee-policy'
import { resolveResumeBaseFee } from '@/src/server/services/fee-resume'

describe('stored historical installment evidence', () => {
  it('recognizes stored obligations without athlete or calendar rules', () => {
    expect(isHistoricalInstallment({metadata:{temporaryOverride:'black_belt_exam_installment_2026'}})).toBe(true)
    expect(isHistoricalInstallment({metadata:{blackBeltInstallmentPartialPayment:true}})).toBe(true)
    expect(isHistoricalInstallment({source_type:'black_belt_installment_balance'})).toBe(true)
    expect(isHistoricalInstallment({source_label:'Black Belt Exam Installment'})).toBe(true)
    expect(isHistoricalInstallment({metadata:{}})).toBe(false)
  })
  it('does not automatically backfill monthly installment receipts, including partial payments', () => {
    expect(suppressHistoricalMonthlyReceipt({fee_type:'monthly',metadata:{temporaryOverride:'black_belt_exam_installment_2026'}})).toBe(true)
    expect(suppressHistoricalMonthlyReceipt({fee_type:'monthly',metadata:{blackBeltInstallmentPartialPayment:true}})).toBe(true)
    expect(suppressHistoricalMonthlyReceipt({fee_type:'other',source_type:'black_belt_installment_balance'})).toBe(false)
    expect(suppressHistoricalMonthlyReceipt({fee_type:'monthly'})).toBe(false)
  })
  it('does not turn a stored installment amount into the base fee on resumption', () => {
    expect(resolveResumeBaseFee({requestedFee:2000,existingFee:400,overrideAmount:2000})).toBe(400)
  })
})
