/**
 * Resume must not promote a month-specific amount into the student's base fee.
 *
 * FeeTrack sends the fee it has on screen. That value can be a manual edit for
 * the selected month or a temporary exam-installment override, neither of
 * which should become the student's ongoing monthly fee.
 */
export function resolveResumeBaseFee(input: {
  requestedFee: number
  existingFee: number
  manualEditAmount?: number | null
  overrideAmount?: number | null
}): number {
  const requested = Number(input.requestedFee || 0)
  const existing = Number(input.existingFee || 0)
  const manualEdit = Number(input.manualEditAmount || 0)
  const override = Number(input.overrideAmount || 0)
  const requestedIsMonthAmount =
    (manualEdit > 0 && requested === manualEdit) ||
    (override > 0 && requested === override)

  return requested > 0 && !requestedIsMonthAmount ? requested : existing
}
