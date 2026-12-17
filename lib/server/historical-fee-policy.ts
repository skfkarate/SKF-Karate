/** Interpret stored historical evidence only. Never selects athletes/dates or creates obligations. */
type HistoricalFee = {
  fee_type?: string | null
  feeType?: string | null
  source_label?: string | null
  sourceLabel?: string | null
  source_type?: string | null
  metadata?: Record<string, unknown> | null
}

export function isHistoricalInstallment(row?: HistoricalFee | null): boolean {
  const metadata = row?.metadata || {}
  return metadata.temporaryOverride === 'black_belt_exam_installment_2026'
    || metadata.blackBeltInstallmentPartialPayment === true
    || row?.source_type === 'black_belt_installment_balance'
    || ['Black Belt Exam Installment', 'Black Belt Exam Installment Balance'].includes(row?.source_label || row?.sourceLabel || '')
}

/** Missing historical receipts need reconciliation, never automatic backfill. Existing receipts survive. */
export function suppressHistoricalMonthlyReceipt(row: HistoricalFee): boolean {
  return (row.fee_type || row.feeType) === 'monthly' && isHistoricalInstallment(row)
}
